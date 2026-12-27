import { basename, dirname } from "node:path/posix";
import { buffer } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { pack } from "tar-stream";
import { DOCKER_DEFAULT_IMAGE } from "./docker-api.ts";
import { parseDockerDurableVolume } from "./docker-durable-volume.ts";
import { type DockerEngineClient, DockerEngineError, dockerContainerPath } from "./docker-engine-client.ts";
import type { DockerHostJob } from "./docker-host-job.ts";
import { type DockerHostTimings, MAX_DOCKER_EXIT_CODE, MAX_DOCKER_HOST_PHASE_MS } from "./docker-host-wire.ts";
import {
  DOCKER_LOCAL_IMAGE_LABELS,
  type DockerSnapshotBinding,
  isDockerImageReference,
  parseDockerSnapshotBinding,
} from "./docker-image.ts";
import { DOCKER_OUTPUT_ARCHIVE } from "./docker-output-archive.ts";
import {
  type DockerSandboxLimits,
  dockerHostResources,
  dockerResourceArgs,
  dockerResourceLimits,
} from "./docker-resources.ts";
import { buildDockerSnapshot, type ReportSnapshotBuildProgress } from "./docker-snapshot-build.ts";
import { officialSandboxImage } from "./official-sandbox-image.ts";
import { SHARED_ARTIFACT_CACHE_PATH } from "./shared-artifact-cache.ts";

/** Direct argv execution only; adapters must never invoke a shell or log stdin/output. */
export interface DockerMachineCli {
  /** `timeoutMs` lengthens the CLI's default bound for a slow command (an image pull). */
  run(
    argv: readonly string[],
    stdin?: string | Uint8Array,
    options?: { timeoutMs?: number; githubBuildToken?: string; onBuildStderr?: (chunk: string) => void },
  ): Promise<{ exitCode: number; stdout: string; stderr?: string }>;
}

/**
 * How long a host may take to fetch an image it does not have yet: half the launch's 10-minute deadline, leaving the
 * rest for the container and the runtime. The pull blocks only its own sandbox; the daemon keeps taking other jobs.
 */
export const DOCKER_IMAGE_PULL_TIMEOUT_MS = 5 * 60_000;

export interface DockerMachineRequest {
  sandboxId: string;
  generation: string;
  /** Host-approved digest-pinned image, not a remote caller's arbitrary image. */
  image: string;
  ttlSeconds: number;
  /** Frozen absolute UTC deadline; omitted requests retain relative TTL behavior. */
  expiresAt?: number;
  snapshot?: DockerSnapshotBinding;
  durableVolume?: { actorId: string; mountPath: string; initialize: boolean };
}

export interface DockerMachineState {
  oomKilled: boolean | null;
  exitCode: number | null;
  error: "container_error" | null;
}

export type DockerMachineExecutionRequest = DockerMachineRequest & {
  timings?: Omit<DockerHostTimings, "bootstrapMs">;
  requireExistingDurableVolume?: true;
  requireDurableState?: () => Promise<void>;
};

export function dockerPhaseMs(start: number, end: number) {
  return Math.min(MAX_DOCKER_HOST_PHASE_MS, Math.max(0, Math.round(end - start)));
}

export class DockerMachineError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "docker_failed"
      | "image_unavailable"
      | "ownership_mismatch"
      | "expired"
      | "not_found",
  ) {
    super(`Docker machine ${code}`);
    this.name = "DockerMachineError";
  }
}

export class DockerMountPreparationInterrupted extends DockerMachineError {
  constructor(code: "docker_failed" | "image_unavailable" | "expired" | "ownership_mismatch") {
    super(code);
  }
}

export class DockerMountRecheckInterrupted extends DockerMachineError {
  constructor(code: "docker_failed" | "expired") {
    super(code);
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dockerContainerId = /^[a-f0-9]{64}$/;
const prefix = "dev.armada.machine.";
const restoredFrom = `${prefix}restored-from`;
const actorMount = `${prefix}actor-mount`;
const snapshotId = `${prefix}snapshot`;
const snapshotOwner = `${prefix}snapshot-owner`;
const snapshotVisibility = `${prefix}snapshot-visibility`;
const optionalIdentityLabels = [actorMount, snapshotId, snapshotOwner, snapshotVisibility];
const workspaceCopySeconds = 240;
type Row = Record<string, unknown>;
type DockerRetainedPredecessor = { request: DockerMachineRequest; machineId: string };

/** A host-local image ID (`sha256:<hex>`), as opposed to a registry reference such as `sha256:base@sha256:<hex>`. */
const isLocalImage = (image: string) => image.startsWith("sha256:") && !image.includes("@");

function fail(code: DockerMachineError["code"]): never {
  throw new DockerMachineError(code);
}

function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("ownership_mismatch");
  return value as Row;
}

function helperImage(container: Row) {
  const id = container.Image;
  if (isDockerImageReference(id) && isLocalImage(id)) return id;
  const image = object(container.Config).Image;
  if (!isDockerImageReference(image)) fail("ownership_mismatch");
  return image;
}

/**
 * Internal machine-only executor. Callers serialize each generation across host processes and
 * persist its request before allocation. TTL enforcement requires a host scheduler calling
 * stopIfExpired; Docker supplies no timer. This is not a provider or remote arbitrary-exec API.
 * Runtime installation repairs fresh workspace ownership using a fixed public-artifact archive.
 * Artifact verification belongs to the caller; installation is not a remote execution API.
 */
export function createDockerMachineExecutor(options: {
  installationId: string;
  hostId: string;
  cli: DockerMachineCli;
  engine?: DockerEngineClient;
  proxyEnv?: () => Promise<string[]>;
  now: () => number;
  monotonicNow?: () => number;
  readArchive?: (argv: readonly string[]) => Promise<Uint8Array<ArrayBuffer> | null>;
  limits?: () => DockerSandboxLimits;
  beforeRestoreAllocation?: () => Promise<void>;
  /**
   * Host directory of verified digest-named public artifacts, bind-mounted read-only at
   * SHARED_ARTIFACT_CACHE_PATH into new containers (#2562). The mount is an optimization:
   * `ensure` (re)creates the directory before each create/start and a create that cannot
   * bind it retries without it. Ownership always accepts this exact read-only bind, so a
   * failed preparation never strands stop/delete; containers without it stay owned too.
   */
  sharedArtifacts?: { dir: string; ensure(): Promise<boolean> };
}) {
  if (!uuid.test(options.installationId) || !uuid.test(options.hostId)) fail("invalid_request");
  const { engine, sharedArtifacts: shared } = options;
  if (shared !== undefined && (!shared.dir.startsWith("/") || /[,"=\0\n\r]/.test(shared.dir))) fail("invalid_request");
  async function ensureShared(expiresAt: number) {
    requireUnexpired(expiresAt);
    return shared ? await shared.ensure().catch(() => false) : false;
  }

  async function run(argv: readonly string[], stdin?: string | Uint8Array) {
    try {
      return await options.cli.run(argv, stdin);
    } catch {
      return fail("docker_failed");
    }
  }

  async function checked(argv: readonly string[], stdin?: string | Uint8Array) {
    const result = await run(argv, stdin);
    if (result.exitCode !== 0) fail("docker_failed");
    return result.stdout;
  }

  function engineCall<T>(call: Promise<T>) {
    return call.catch((error: unknown) =>
      fail(error instanceof DockerMachineError && error.code === "expired" ? "expired" : "docker_failed"),
    );
  }

  async function changeContainer(action: "start" | "stop" | "update" | "remove", id: string) {
    if (action === "update") {
      const machine = dockerHostResources();
      const overrides = options.limits?.();
      if (engine)
        await engineCall(engine.post(`${dockerContainerPath(id)}/update`, resourceConfig(machine, overrides)));
      else await checked(["container", "update", ...dockerResourceArgs(machine, overrides), id]);
    } else if (action === "remove") {
      if (engine) await engineCall(engine.remove(`${dockerContainerPath(id)}?force=true`));
      else await checked(["container", "rm", "--force", id]);
    } else if (engine) {
      const suffix = action === "stop" ? "stop?t=10" : "start";
      await engineCall(engine.post(`${dockerContainerPath(id)}/${suffix}`, undefined, true));
    } else {
      await checked(["container", action, ...(action === "stop" ? ["--time", "10"] : []), id]);
    }
  }

  function durableContext(input: unknown) {
    const descriptor = parseDockerDurableVolume(input) ?? fail("invalid_request");
    const { actorId, mountPath } = descriptor;
    const name = `armada-${options.installationId}-${options.hostId}-actor-${actorId}`;
    return {
      ...descriptor,
      name,
      spec: { Type: "volume", Source: name, Target: mountPath, ReadOnly: false, VolumeOptions: { NoCopy: true } },
      labels: {
        "dev.armada.durable.installation": options.installationId,
        "dev.armada.durable.host": options.hostId,
        "dev.armada.durable.actor": actorId,
        "dev.armada.durable.mount": mountPath,
      },
    };
  }
  type Durable = ReturnType<typeof durableContext>;
  type DurableAllocation = { checked: boolean; required: boolean };

  function context(request: DockerMachineRequest) {
    if (
      !uuid.test(request.sandboxId) ||
      !uuid.test(request.generation) ||
      !isDockerImageReference(request.image) ||
      !Number.isInteger(request.ttlSeconds) ||
      request.ttlSeconds < 1 ||
      request.ttlSeconds > 86_400 ||
      (request.expiresAt !== undefined &&
        (!Number.isSafeInteger(request.expiresAt) ||
          request.expiresAt <= 0 ||
          request.expiresAt > 8_640_000_000_000_000))
    )
      fail("invalid_request");
    if (request.snapshot !== undefined) {
      parseDockerSnapshotBinding(request.snapshot);
      if (request.image.includes("@")) fail("invalid_request");
    }
    if ("durableVolume" in request && !Object.hasOwn(request, "durableVolume")) fail("invalid_request");
    const durable = "durableVolume" in request ? durableContext(request.durableVolume) : undefined;
    const name = `armada-${options.installationId}-${options.hostId}-${request.sandboxId}-${request.generation}`;
    return {
      durable,
      containerName: name,
      volumeName: `${name}-home`,
      labels: {
        [`${prefix}installation`]: options.installationId,
        [`${prefix}host`]: options.hostId,
        [`${prefix}sandbox`]: request.sandboxId,
        [`${prefix}generation`]: request.generation,
        [`${prefix}image`]: request.image,
        [`${prefix}ttl-seconds`]: String(request.ttlSeconds),
        ...(durable && { [actorMount]: `${durable.actorId}:${durable.mountPath}` }),
        ...(request.snapshot
          ? {
              [snapshotId]: request.snapshot.id,
              [snapshotOwner]: request.snapshot.ownerId,
              [snapshotVisibility]: request.snapshot.visibility,
            }
          : {}),
        ...(request.expiresAt === undefined ? {} : { [`${prefix}absolute-expiry`]: String(request.expiresAt) }),
      },
    };
  }

  async function inspect(kind: "container" | "volume", name: string): Promise<Row | null> {
    if (engine) {
      const path = kind === "container" ? `${dockerContainerPath(name)}/json` : `/volumes/${encodeURIComponent(name)}`;
      const row = await engineCall(engine.inspect(path));
      return row === null ? null : object(row);
    }
    // Nonzero inspect does not prove absence: permission and daemon failures also return nonzero.
    const listed = await checked([
      kind,
      "ls",
      ...(kind === "container" ? ["--all"] : []),
      "--format",
      kind === "container" ? "{{json .Names}}" : "{{json .Name}}",
    ]);
    if (listed.trim() === "") return null;
    try {
      const names = listed
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      if (names.some((entry) => typeof entry !== "string")) fail("ownership_mismatch");
      if (!names.includes(name)) return null;
      if (names.filter((entry) => entry === name).length !== 1) fail("ownership_mismatch");
    } catch {
      fail("ownership_mismatch");
    }
    const raw = await checked([kind, "inspect", name]);
    try {
      const rows: unknown = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length !== 1) fail("ownership_mismatch");
      return object(rows[0]);
    } catch {
      return fail("ownership_mismatch");
    }
  }

  async function createVolume(name: string, labels: Row, expiresAt: number | undefined, storage?: DurableAllocation) {
    if (expiresAt !== undefined) requireUnexpired(expiresAt);
    // WARNING: A lost create reply can leave an allocated volume. Do not replace it on another wake.
    if (storage) storage.required = true;
    if (engine) await engineCall(engine.post("/volumes/create", { Name: name, Driver: "local", Labels: labels }));
    else await checked(["volume", "create", "--driver", "local", ...labelArgs(labels), name]);
  }

  async function removeVolume(name: string) {
    if (engine) await engineCall(engine.remove(`/volumes/${encodeURIComponent(name)}`));
    else await checked(["volume", "rm", name]);
  }

  async function inspectDurable({ name, labels }: Durable) {
    const volume = await inspect("volume", name);
    if (!volume) return null;
    if (
      volume.Name !== name ||
      volume.Driver !== "local" ||
      volume.Scope !== "local" ||
      typeof volume.Mountpoint !== "string" ||
      !volume.Mountpoint.startsWith("/") ||
      (volume.Options !== null && !isDeepStrictEqual(volume.Options, {})) ||
      !isDeepStrictEqual(volume.Labels, labels)
    )
      fail("ownership_mismatch");
    return volume;
  }

  async function requireAttachment(name: string, expected?: string) {
    if (engine) {
      const filters = encodeURIComponent(JSON.stringify({ volume: [name] }));
      const rows = await engineCall(engine.json(`/containers/json?all=true&filters=${filters}`));
      if (!Array.isArray(rows) || rows.length !== (expected ? 1 : 0) || (expected && object(rows[0]).Id !== expected))
        fail("ownership_mismatch");
    } else {
      const ids = await checked(["container", "ls", "--all", "--no-trunc", "--quiet", "--filter", `volume=${name}`]);
      if (ids.trim() !== (expected ?? "")) fail("ownership_mismatch");
    }
  }

  async function verifyDurableMount(durable: Durable, mounts: unknown[], host: Row) {
    const mount = object(mounts.find((entry) => object(entry).Destination === durable.mountPath));
    const volume = await inspectDurable(durable);
    if (
      !volume ||
      mount.Type !== "volume" ||
      mount.Name !== durable.name ||
      mount.Source !== volume.Mountpoint ||
      mount.Driver !== "local" ||
      mount.RW !== true ||
      !isDeepStrictEqual(host.CapDrop, ["ALL"]) ||
      !isDeepStrictEqual(host.CapAdd ?? [], []) ||
      !isDeepStrictEqual(host.SecurityOpt, ["no-new-privileges"]) ||
      !Array.isArray(host.Mounts) ||
      host.Mounts.length !== mounts.length
    )
      fail("ownership_mismatch");
    const targets = host.Mounts.filter((entry) => object(entry).Target === durable.mountPath);
    if (targets.length !== 1 || !isDeepStrictEqual({ ReadOnly: false, ...object(targets[0]) }, durable.spec))
      fail("ownership_mismatch");
  }

  async function probeDirectory(id: string, command: string[], expiresAt: number) {
    requireUnexpired(expiresAt);
    return engine
      ? engineCall(engine.exec(id, command, () => requireUnexpired(expiresAt), undefined, "/"))
      : checked(["container", "exec", "--user", "1000:1000", "--workdir", "/", id, ...command]);
  }

  function interruptedPreparation(error: unknown): never {
    if (
      error instanceof DockerMachineError &&
      (error.code === "docker_failed" ||
        error.code === "image_unavailable" ||
        error.code === "expired" ||
        error.code === "ownership_mismatch")
    )
      throw new DockerMountPreparationInterrupted(error.code);
    throw error;
  }

  async function prepareDurableMount(
    id: string,
    durable: Durable,
    expiresAt: number,
    requireState?: () => Promise<void>,
  ) {
    const { mountPath, initialize } = durable;
    const command = [
      "/bin/sh",
      "-c",
      'while read -r id parent device root target rest; do [ "$target" = "$1" ] || continue; ' +
        'if [ -O "$1" ] && [ -G "$1" ] && [ -w "$1" ] && [ -x "$1" ]; then printf ready; ' +
        'else /usr/bin/find "$1" -maxdepth 0 -type d -empty -printf "%U:%G:%m"; fi; ' +
        "exit; done < /proc/self/mountinfo; exit 1",
      "armada-state",
      mountPath,
    ];
    const status = await probeDirectory(id, command, expiresAt).catch(interruptedPreparation);
    if (status === "ready") {
      if (initialize) await requireState?.();
      return;
    }
    let bytes: Buffer;
    try {
      if (!initialize || status !== "0:0:755") fail("ownership_mismatch");
      const archive = pack();
      const name = basename(mountPath);
      archive.entry({ name, type: "directory", mode: 0o700, uid: 1000, gid: 1000, mtime: new Date(0) });
      archive.finalize();
      bytes = await buffer(archive);
      requireUnexpired(expiresAt);
      await requireAttachment(durable.name, id);
      requireUnexpired(expiresAt);
    } catch (error) {
      interruptedPreparation(error);
    }
    if (requireState) {
      await requireState();
      try {
        if ((await probeDirectory(id, command, expiresAt)) !== "0:0:755") fail("ownership_mismatch");
        if (!(await inspectDurable(durable))) fail("ownership_mismatch");
        await requireAttachment(durable.name, id);
        requireUnexpired(expiresAt);
      } catch (error) {
        if (error instanceof DockerMachineError && (error.code === "docker_failed" || error.code === "expired"))
          throw new DockerMountRecheckInterrupted(error.code);
        throw error;
      }
    }
    // WARNING: A lost archive response may hide a completed ownership change. Never mark it pending.
    if (engine) await engineCall(engine.archive(id, [bytes], dirname(mountPath)));
    else await checked(["cp", "--archive", "-", `${id}:${dirname(mountPath)}`], bytes);
    if ((await probeDirectory(id, command, expiresAt)) !== "ready") fail("ownership_mismatch");
  }

  function expiry(raw: unknown, expected: Record<string, string>, request: DockerMachineRequest) {
    const labels = object(raw);
    for (const key of optionalIdentityLabels) if (labels[key] !== expected[key]) fail("ownership_mismatch");
    for (const [key, value] of Object.entries(expected)) if (labels[key] !== value) fail("ownership_mismatch");
    const created = Number(labels[`${prefix}created-at`]);
    const end = Number(labels[`${prefix}expires-at`]);
    if (
      !Number.isSafeInteger(created) ||
      created < 0 ||
      !Number.isSafeInteger(end) ||
      (request.expiresAt === undefined
        ? labels[`${prefix}absolute-expiry`] !== undefined || end !== created + request.ttlSeconds * 1000
        : created >= end || end !== Math.min(request.expiresAt, created + request.ttlSeconds * 1000))
    )
      fail("ownership_mismatch");
    return end;
  }

  async function owned(
    request: DockerMachineRequest,
    known?: { volume: Row; expiresAt: number } | { container: null },
  ) {
    const ctx = context(request);
    const getContainer = () => (known && "container" in known ? null : inspect("container", ctx.containerName));
    const getVolume = () => (known && "volume" in known ? known.volume : inspect("volume", ctx.volumeName));
    const [container, volume] = engine
      ? await Promise.all([getContainer(), getVolume()])
      : [await getContainer(), await getVolume()];
    let expiresAt: number | undefined = known && "volume" in known ? known.expiresAt : undefined;
    if (volume && !(known && "volume" in known)) {
      if (
        volume.Name !== ctx.volumeName ||
        volume.Driver !== "local" ||
        Object.keys(object(volume.Options ?? {})).length !== 0
      )
        fail("ownership_mismatch");
      expiresAt = expiry(volume.Labels, ctx.labels, request);
    }
    if (container) {
      const config = object(container.Config);
      const host = object(container.HostConfig);
      const mounts = container.Mounts;
      if (
        container.Name !== `/${ctx.containerName}` ||
        config.Image !== request.image ||
        config.User !== "1000:1000" ||
        host.Privileged !== false ||
        !Array.isArray(mounts)
      )
        fail("ownership_mismatch");
      const home = mounts.filter((entry) => object(entry).Destination === "/home/user");
      const binds = mounts.filter((entry) => object(entry).Type === "bind");
      if (
        home.length !== 1 ||
        binds.length > (shared ? 1 : 0) ||
        mounts.length !== 1 + binds.length + Number(!!ctx.durable)
      )
        fail("ownership_mismatch");
      // The only accepted bind is this host's own read-only shared artifact cache.
      for (const entry of binds) {
        const bind = object(entry);
        if (bind.Source !== shared?.dir || bind.Destination !== SHARED_ARTIFACT_CACHE_PATH || bind.RW !== false)
          fail("ownership_mismatch");
      }
      const mount = object(home[0]);
      if (
        mount.Type !== "volume" ||
        mount.Name !== ctx.volumeName ||
        mount.Destination !== "/home/user" ||
        mount.RW !== true
      )
        fail("ownership_mismatch");
      if (!volume || expiresAt !== expiry(config.Labels, ctx.labels, request)) fail("ownership_mismatch");
      if (ctx.durable) await verifyDurableMount(ctx.durable, mounts, host);
    }
    return { ...ctx, container, volume, expiresAt };
  }

  function now() {
    const value = options.now();
    if (!Number.isSafeInteger(value) || value < 0) fail("invalid_request");
    return value;
  }

  function requireUnexpired(expiresAt: number) {
    if (expiresAt <= now()) fail("expired");
  }

  async function approveLocalImage(image: string, snapshot?: DockerSnapshotBinding) {
    if (!isLocalImage(image)) return;
    const raw = engine ? undefined : await checked(["image", "inspect", image]);
    const inspection = engine ? await engineCall(engine.json(imagePath(image))) : undefined;
    try {
      const rows: unknown = raw === undefined ? [inspection] : JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length !== 1) fail("ownership_mismatch");
      const row = object(rows[0]);
      const labels = object(object(row.Config).Labels);
      if (
        row.Id !== image ||
        labels[DOCKER_LOCAL_IMAGE_LABELS.installation] !== options.installationId ||
        labels[DOCKER_LOCAL_IMAGE_LABELS.host] !== options.hostId ||
        (snapshot
          ? labels[DOCKER_LOCAL_IMAGE_LABELS.scope] !== snapshot.visibility ||
            labels[DOCKER_LOCAL_IMAGE_LABELS.owner] !== snapshot.ownerId ||
            labels[DOCKER_LOCAL_IMAGE_LABELS.snapshot] !== snapshot.id
          : labels[DOCKER_LOCAL_IMAGE_LABELS.scope] !== "org")
      )
        fail("ownership_mismatch");
    } catch {
      fail("ownership_mismatch");
    }
  }

  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  async function measure<T>(
    timings: DockerMachineExecutionRequest["timings"],
    phase: keyof NonNullable<DockerMachineExecutionRequest["timings"]>,
    work: () => Promise<T>,
  ) {
    if (!timings) return work();
    const start = monotonicNow();
    try {
      return await work();
    } finally {
      timings[phase] = Math.min(MAX_DOCKER_HOST_PHASE_MS, (timings[phase] ?? 0) + dockerPhaseMs(start, monotonicNow()));
    }
  }

  async function allocateContainer(
    request: DockerMachineExecutionRequest,
    storage: DurableAllocation,
    predecessor?: DockerRetainedPredecessor,
  ) {
    const { timings } = request;
    const restoreIdentity = predecessor && `${predecessor.request.generation}/${predecessor.machineId}`;
    async function target(known?: Parameters<typeof owned>[1]) {
      const state = await owned(request, known);
      if (
        state.volume &&
        !(known && "volume" in known) &&
        object(state.volume.Labels)[restoredFrom] !== restoreIdentity
      )
        fail("ownership_mismatch");
      if (state.container && object(object(state.container.Config).Labels)[restoredFrom] !== restoreIdentity)
        fail("ownership_mismatch");
      return state;
    }

    function allocationTimes() {
      const created = now();
      const expiresAt = Math.min(request.expiresAt ?? Number.POSITIVE_INFINITY, created + request.ttlSeconds * 1000);
      return { created, expiresAt };
    }

    let state = await target();
    if (state.durable && (state.container || state.volume)) storage.required = true;
    const frozen = request.expiresAt === undefined ? undefined : allocationTimes();
    if (frozen && frozen.expiresAt <= frozen.created) fail("expired");
    // An immutable local ID alone is not authorization to consume another host's cache.
    // Approval is checked before any new allocation, never required for retained cleanup/resume.
    if (!state.container) await approveLocalImage(request.image, request.snapshot);
    const { durable } = state;
    if (durable && !state.container) {
      storage.checked = true;
      await requireAttachment(durable.name);
      if (!(await inspectDurable(durable))) {
        if (!durable.initialize || request.requireExistingDurableVolume || state.volume) fail("ownership_mismatch");
        await createVolume(durable.name, durable.labels, frozen?.expiresAt, storage);
        if (!(await inspectDurable(durable))) fail("docker_failed");
      } else storage.required = true;
    }
    let copySource: { id: string; image: string } | undefined;
    if (predecessor && !state.container) {
      const source = await owned(predecessor.request);
      if (!source.container) fail("not_found");
      const status = object(source.container.State);
      if (source.container.Id !== predecessor.machineId || status.Status !== "exited" || status.Running !== false)
        fail("ownership_mismatch");
      copySource = { id: predecessor.machineId, image: helperImage(source.container) };
      await options.beforeRestoreAllocation?.();
    }
    if (!state.volume) {
      const { created, expiresAt } = frozen ?? allocationTimes();
      const labels = {
        ...state.labels,
        ...(restoreIdentity === undefined ? {} : { [restoredFrom]: restoreIdentity }),
        [`${prefix}created-at`]: String(created),
        [`${prefix}expires-at`]: String(expiresAt),
      };
      await createVolume(state.volumeName, labels, expiresAt);
      state = await target({ container: null });
      if (!state.volume) fail("docker_failed");
    }
    if (state.expiresAt === undefined) fail("ownership_mismatch");
    requireUnexpired(state.expiresAt);
    let createdContainer = false;
    if (!state.container) {
      const verifiedVolume = { volume: state.volume, expiresAt: state.expiresAt };
      // An image the host does not have is fetched first, with a pull's own bound, so a failure says the image could
      // not be fetched instead of a generic Docker failure (#1507). A local image ID is never pulled: it was approved
      // above, and a missing one has no registry to come from (#1523).
      if (
        !isLocalImage(request.image) &&
        (engine
          ? (await engineCall(engine.inspect(imagePath(request.image)))) === null
          : (await run(["image", "inspect", "--format", "{{.Id}}", request.image])).exitCode !== 0)
      ) {
        requireUnexpired(verifiedVolume.expiresAt);
        let pulled = false;
        try {
          const pull = ["image", "pull", "--quiet", request.image];
          pulled =
            (
              await measure(timings, "imagePullMs", () =>
                options.cli.run(pull, undefined, { timeoutMs: DOCKER_IMAGE_PULL_TIMEOUT_MS }),
              )
            ).exitCode === 0;
        } catch {
          // A pull that could not run or outlived its bound is a fetch failure too.
        }
        if (!pulled) fail("image_unavailable");
      }
      if (copySource) {
        requireUnexpired(verifiedVolume.expiresAt);
        await copyWorkspace(copySource.id, state.volumeName, copySource.image, verifiedVolume.expiresAt);
      }
      const createArgs = (mountShared: boolean) => [
        "container",
        "create",
        "--init",
        ...dockerResourceArgs(dockerHostResources(), options.limits?.(), "create"),
        "--name",
        state.containerName,
        "--user",
        "1000:1000",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--mount",
        `type=volume,src=${state.volumeName},dst=/home/user${predecessor ? ",volume-nocopy" : ""}`,
        ...(durable ? ["--mount", `type=volume,src=${durable.name},dst=${durable.mountPath},volume-nocopy`] : []),
        ...(mountShared && shared
          ? ["--mount", `type=bind,src=${shared.dir},dst=${SHARED_ARTIFACT_CACHE_PATH},readonly`]
          : []),
        ...labelArgs(object(state.volume?.Labels)),
        "--entrypoint",
        "/bin/sh",
        request.image,
        "-c",
        "exec sleep infinity",
      ];
      const create = async (mountShared: boolean) => {
        let env: string[] | undefined;
        try {
          if (engine) env = await options.proxyEnv?.();
        } catch {
          fail("docker_failed");
        }
        if (durable) {
          await requireAttachment(durable.name);
          if (!(await inspectDurable(durable))) fail("ownership_mismatch");
        }
        requireUnexpired(verifiedVolume.expiresAt);
        if (!engine) return (await measure(timings, "createMs", () => run(createArgs(mountShared)))).exitCode === 0;
        try {
          const body = {
            Image: request.image,
            Env: env,
            Labels: object(state.volume?.Labels),
            User: "1000:1000",
            Entrypoint: ["/bin/sh"],
            Cmd: ["-c", "exec sleep infinity"],
            HostConfig: {
              ...resourceConfig(dockerHostResources(), options.limits?.(), true),
              Init: true,
              CapDrop: ["ALL"],
              SecurityOpt: ["no-new-privileges"],
              Mounts: [
                {
                  Type: "volume",
                  Source: state.volumeName,
                  Target: "/home/user",
                  VolumeOptions: { NoCopy: !!predecessor },
                },
                ...(durable ? [durable.spec] : []),
                ...(mountShared && shared
                  ? [{ Type: "bind", Source: shared.dir, Target: SHARED_ARTIFACT_CACHE_PATH, ReadOnly: true }]
                  : []),
              ],
            },
          };
          await measure(timings, "createMs", () =>
            engine.post(`/containers/create?name=${encodeURIComponent(state.containerName)}`, body),
          );
          return true;
        } catch (error) {
          if (!(error instanceof DockerEngineError)) fail("docker_failed");
          return false;
        }
      };
      const mountShared = await ensureShared(verifiedVolume.expiresAt);
      let created = await create(mountShared);
      state = await target(verifiedVolume);
      if (!state.container && mountShared && !created) {
        // An engine that cannot bind the host cache (confinement, remote engine) launches without it.
        created = await create(false);
        state = await target(verifiedVolume);
      }
      if (!state.container) fail(created ? "ownership_mismatch" : "docker_failed");
      createdContainer = created;
    }
    if (state.expiresAt === undefined || state.expiresAt <= now()) fail("expired");
    const machineId = state.container.Id;
    if (typeof machineId !== "string" || !dockerContainerId.test(machineId)) fail("ownership_mismatch");
    if (durable) {
      await requireAttachment(durable.name, machineId);
      requireUnexpired(state.expiresAt);
    }
    // Duplicate create can start an interrupted create, but never resume a stopped machine.
    const status = object(state.container.State);
    if (status.Running !== true) {
      if (status.Status !== "created") fail("ownership_mismatch");
      if (!createdContainer) await changeContainer("update", machineId);
      await ensureShared(state.expiresAt);
      if (durable) await requireAttachment(durable.name, machineId);
      requireUnexpired(state.expiresAt);
      await measure(timings, "startMs", () => changeContainer("start", machineId));
    }
    return {
      durable,
      machineId,
      containerName: state.containerName,
      volumeName: state.volumeName,
      expiresAt: state.expiresAt,
    };
  }

  async function allocate(request: DockerMachineExecutionRequest, predecessor?: DockerRetainedPredecessor) {
    const storage = { checked: false, required: !!request.requireExistingDurableVolume };
    const { durable, ...machine } = await allocateContainer(request, storage, predecessor).catch((error: unknown) => {
      if (
        request.durableVolume?.initialize &&
        (storage.required ||
          (storage.checked && error instanceof DockerMachineError && error.code === "ownership_mismatch"))
      )
        interruptedPreparation(error);
      throw error;
    });
    if (durable) {
      await prepareDurableMount(machine.machineId, durable, machine.expiresAt, request.requireDurableState);
      requireUnexpired(machine.expiresAt);
    }
    return machine;
  }

  async function removeInactiveCopyHelper(volumeName: string, sourceId: string) {
    const name = `${volumeName}-restore`;
    const helper = await inspect("container", name);
    if (helper) {
      const id = helper.Id;
      const config = object(helper.Config);
      const status = object(helper.State);
      const volumesFrom = object(helper.HostConfig).VolumesFrom;
      const mounts = helper.Mounts;
      if (
        helper.Name !== `/${name}` ||
        typeof id !== "string" ||
        !dockerContainerId.test(id) ||
        !isDockerImageReference(config.Image) ||
        object(config.Labels)[restoredFrom] !== sourceId ||
        !Array.isArray(volumesFrom) ||
        volumesFrom.length !== 1 ||
        volumesFrom[0] !== `${sourceId}:ro` ||
        !Array.isArray(mounts) ||
        !mounts.some((entry) => {
          const mount = object(entry);
          return (
            mount.Type === "volume" &&
            mount.Name === volumeName &&
            mount.Destination === "/restore" &&
            mount.RW === true
          );
        })
      )
        fail("ownership_mismatch");
      if (
        status.Running !== false ||
        (status.Status !== "created" && status.Status !== "exited" && status.Status !== "dead")
      )
        fail("docker_failed");
      if (engine) await engineCall(engine.remove(dockerContainerPath(id)));
      else await checked(["container", "rm", id]);
    }
  }

  async function copyWorkspace(sourceId: string, volumeName: string, image: string, expiresAt: number) {
    const name = `${volumeName}-restore`;
    await removeInactiveCopyHelper(volumeName, sourceId);
    requireUnexpired(expiresAt);
    const result = await options.cli
      .run(
        [
          "run",
          "--rm",
          "--pull=never",
          "--no-healthcheck",
          "--name",
          name,
          "--label",
          `${restoredFrom}=${sourceId}`,
          "--network",
          "none",
          "--read-only",
          "--workdir",
          "/",
          "--memory",
          "128m",
          "--pids-limit",
          "32",
          "--cap-drop",
          "ALL",
          "--cap-add",
          "CHOWN",
          "--cap-add",
          "DAC_OVERRIDE",
          "--cap-add",
          "FOWNER",
          "--cap-add",
          "FSETID",
          "--security-opt",
          "no-new-privileges",
          "--user",
          "0:0",
          "--volumes-from",
          `${sourceId}:ro`,
          "--mount",
          `type=volume,src=${volumeName},dst=/restore,volume-nocopy`,
          "--entrypoint",
          "/usr/bin/timeout",
          image,
          "--kill-after=2s",
          `${workspaceCopySeconds}s`,
          "/usr/bin/cp",
          "--archive",
          "--remove-destination",
          "--",
          "/home/user/.",
          "/restore",
        ],
        undefined,
        { timeoutMs: (workspaceCopySeconds + 5) * 1000 },
      )
      .catch(() => fail("docker_failed"));
    if (result.exitCode !== 0) fail("docker_failed");
  }

  async function resume(request: DockerMachineExecutionRequest): Promise<void> {
    if ("durableVolume" in request) fail("invalid_request");
    const state = await owned(request);
    if (!state.container || !state.volume) fail("not_found");
    if (state.expiresAt === undefined || state.expiresAt <= now()) fail("expired");
    const status = object(state.container.State);
    // Only the retained, ownership-verified allocation may resume; never recreate it.
    if (status.Running !== true) {
      if (status.Status !== "exited") fail("ownership_mismatch");
      await changeContainer("update", mutationTarget(state));
      // A retained container with the cache bind cannot start if its source vanished.
      await ensureShared(state.expiresAt);
      requireUnexpired(state.expiresAt);
      await measure(request.timings, "startMs", () => changeContainer("start", mutationTarget(state)));
    }
  }

  async function bootstrap(
    request: DockerMachineRequest,
    input: { command: readonly string[]; stdin: string },
  ): Promise<void> {
    if (
      input.command.length === 0 ||
      !input.command[0]?.startsWith("/") ||
      input.command.some((arg) => arg.includes("\0"))
    )
      fail("invalid_request");
    const state = await runtimeTarget(request);
    // Trusted fixed host command/arguments only, never forwarded remote exec flags or secrets.
    if (engine)
      await engineCall(
        engine.exec(mutationTarget(state), input.command, () => requireUnexpired(state.expiresAt), input.stdin),
      );
    else
      await checked(
        ["container", "exec", "--interactive", "--user", "1000:1000", mutationTarget(state), ...input.command],
        input.stdin,
      );
  }

  async function runtimeTarget(request: DockerMachineRequest) {
    const state = await owned(request);
    if (!state.container || object(state.container.State).Running !== true) fail("not_found");
    if (state.durable) await requireAttachment(state.durable.name, mutationTarget(state));
    if (state.expiresAt === undefined || state.expiresAt <= now()) fail("expired");
    return { ...state, container: state.container, expiresAt: state.expiresAt };
  }

  async function copyRuntimeArchive(state: Awaited<ReturnType<typeof runtimeTarget>>, executable?: Uint8Array) {
    // Archive ownership initializes the named-volume root without privileged guest execution.
    // Only caller-verified public executable bytes belong here, never credentials.
    const archive = runtimeArchive(executable);
    if (state.expiresAt <= now()) fail("expired");
    if (engine) await engineCall(engine.archive(mutationTarget(state), archive));
    else await checked(["cp", "--archive", "-", `${mutationTarget(state)}:/home`], Buffer.concat([...archive]));
  }

  async function installRuntime(request: DockerMachineRequest, executable: Uint8Array): Promise<void> {
    if (!(executable instanceof Uint8Array) || executable.byteLength < 1 || executable.byteLength > 512 * 1024 * 1024)
      fail("invalid_request");
    await copyRuntimeArchive(await runtimeTarget(request), executable);
  }

  async function prepareSharedRuntime(request: DockerMachineRequest, publish: (directory: string) => Promise<void>) {
    const state = await runtimeTarget(request);
    // owned() already verified the source, destination and read-only flag of every bind.
    if (!shared || !(state.container.Mounts as unknown[]).some((mount) => object(mount).Type === "bind")) return false;
    await publish(shared.dir);
    const command = [
      "/bin/sh",
      "-c",
      "if [ -O /home/user ] && [ -G /home/user ] && [ -w /home/user ] && [ -x /home/user ]; then printf yes; fi",
    ];
    const initialized = await probeDirectory(mutationTarget(state), command, state.expiresAt);
    if (initialized !== "yes") await copyRuntimeArchive(state);
    return true;
  }

  function mutationTarget(state: Awaited<ReturnType<typeof owned>>) {
    if (!engine && !state.durable) return state.containerName;
    const id = state.container?.Id;
    if (typeof id !== "string" || !dockerContainerId.test(id)) fail("ownership_mismatch");
    return id;
  }

  async function absentStop(machineId: string | undefined) {
    if (!machineId) return;
    if (await containerIdExists(machineId)) fail("ownership_mismatch");
    return { absentMachineId: machineId };
  }

  async function stop(request: DockerMachineRequest, expectedMachineId?: string) {
    const state = await owned(request);
    if (!state.container) return absentStop(expectedMachineId);
    const machineId = state.container.Id;
    if (typeof machineId !== "string" || !dockerContainerId.test(machineId)) fail("ownership_mismatch");
    if (expectedMachineId !== undefined && machineId !== expectedMachineId) fail("ownership_mismatch");
    const before = object(state.container.State);
    if (before.Running === false && before.Status === "exited") return { machineId };
    await changeContainer("stop", machineId);
    const stopped = await owned(request);
    if (!stopped.container) return absentStop(machineId);
    const status = object(stopped.container.State);
    if (stopped.container.Id !== machineId) fail("ownership_mismatch");
    if (status.Running !== false || status.Status !== "exited") fail("docker_failed");
    return { machineId };
  }

  async function containerIdExists(machineId: string) {
    if (!dockerContainerId.test(machineId)) fail("ownership_mismatch");
    if (engine) return (await inspect("container", machineId)) !== null;
    const ids = (await checked(["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"]))
      .trim()
      .split("\n")
      .filter(Boolean);
    if (!dockerContainerId.test(machineId) || ids.some((id) => !dockerContainerId.test(id))) fail("ownership_mismatch");
    return ids.includes(machineId);
  }

  async function remove(
    request: DockerMachineRequest,
    target: { scope: "physical-only"; machineId: string } | { scope: "physical-and-retained"; machineId?: string } = {
      scope: "physical-and-retained",
    },
  ): Promise<void> {
    const physicalOnly = target.scope === "physical-only";
    const { machineId } = target;
    if ((physicalOnly || machineId !== undefined) && !dockerContainerId.test(machineId ?? "")) fail("invalid_request");
    let state = await owned(request);
    if (state.container) {
      if (machineId !== undefined && state.container.Id !== machineId) fail("ownership_mismatch");
      await changeContainer("remove", machineId ?? mutationTarget(state));
      state = await owned(request);
      if (state.container) fail("docker_failed");
    }
    if (machineId !== undefined && (await containerIdExists(machineId))) fail("ownership_mismatch");
    if (physicalOnly) return;
    // Successful exact absence observation is required before deleting the exact owned volume.
    if (state.volume) {
      const origin = object(state.volume.Labels)[restoredFrom];
      if (typeof origin === "string") {
        const [generation, sourceId, ...extra] = origin.split("/");
        if (!generation || !uuid.test(generation) || !sourceId || !dockerContainerId.test(sourceId) || extra.length)
          fail("ownership_mismatch");
        await removeInactiveCopyHelper(state.volumeName, sourceId);
      }
      await removeVolume(state.volumeName);
    }
  }

  async function stopIfExpired(request: DockerMachineRequest): Promise<boolean> {
    const state = await owned(request);
    if (state.expiresAt === undefined || state.expiresAt > now()) return false;
    // A successful inventory proving no container also proves physical execution ended.
    if (!state.container) return true;
    await changeContainer("stop", mutationTarget(state));
    return true;
  }

  return {
    resume,
    create(request: DockerMachineExecutionRequest) {
      return allocate(request);
    },
    async restore(request: DockerMachineExecutionRequest, predecessor: DockerRetainedPredecessor) {
      if (
        "durableVolume" in request ||
        "durableVolume" in predecessor.request ||
        !dockerContainerId.test(predecessor.machineId) ||
        request.sandboxId !== predecessor.request.sandboxId ||
        request.generation === predecessor.request.generation
      )
        fail("invalid_request");
      context(predecessor.request);
      return allocate(request, predecessor);
    },
    async reconcileRestore(request: DockerMachineRequest, predecessor: DockerRetainedPredecessor) {
      if ("durableVolume" in request || "durableVolume" in predecessor.request) fail("invalid_request");
      const state = await owned(request);
      const source = `${predecessor.request.generation}/${predecessor.machineId}`;
      if (state.volume && object(state.volume.Labels)[restoredFrom] !== source) fail("ownership_mismatch");
      if (state.container) {
        const machineId = state.container.Id;
        if (
          object(object(state.container.Config).Labels)[restoredFrom] !== source ||
          typeof machineId !== "string" ||
          !dockerContainerId.test(machineId)
        )
          fail("ownership_mismatch");
        const status = object(state.container.State);
        if (status.Running === true || status.Status === "exited") return machineId;
      }
      if (state.container || state.volume) await remove(request);
      return null;
    },
    bootstrap,
    installRuntime,
    prepareSharedRuntime,
    stop,
    delete: remove,
    async deleteDurableVolume(request: DockerMachineRequest) {
      const { durable } = context(request);
      if (!durable) fail("invalid_request");
      await requireAttachment(durable.name);
      if (!(await inspectDurable(durable))) return;
      await removeVolume(durable.name);
      if (await inspectDurable(durable)) fail("docker_failed");
    },
    stopIfExpired,
    async readExpiredOutputs(request: DockerMachineRequest) {
      const state = await owned(request);
      if (state.durable) return null;
      if (!state.container && !state.volume) return null;
      if (state.expiresAt === undefined || state.expiresAt > now()) fail("expired");
      if (!state.container || object(state.container.State).Running !== false || !options.readArchive)
        fail("ownership_mismatch");
      // Inherit the exact inspected allocation’s mounts read-only. If cleanup already
      // removed it, Docker refuses; a missing named volume is never recreated.
      const containerId = state.container.Id;
      if (typeof containerId !== "string" || !/^[a-f0-9]{64}$/.test(containerId)) fail("ownership_mismatch");
      const archive = await options.readArchive([
        "run",
        "--rm",
        "--pull=never",
        "--no-healthcheck",
        "--network",
        "none",
        "--read-only",
        "--workdir",
        "/",
        "--memory",
        "128m",
        "--pids-limit",
        "32",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "1000:1000",
        "--volumes-from",
        `${containerId}:ro`,
        "--entrypoint",
        "/usr/bin/timeout",
        request.image === DOCKER_DEFAULT_IMAGE ? officialSandboxImage() : helperImage(state.container),
        "--kill-after=2s",
        "12s",
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        DOCKER_OUTPUT_ARCHIVE,
      ]);
      const current = await owned(request);
      if (current.container?.Id !== containerId || object(current.container.State).Running !== false)
        fail("ownership_mismatch");
      return archive;
    },
    async deleteStopped(request: DockerMachineRequest): Promise<void> {
      const state = await owned(request);
      if (state.container && object(state.container.State).Running !== false) fail("ownership_mismatch");
      await remove(request);
    },
    async isRunning(request: DockerMachineRequest): Promise<boolean> {
      const state = await owned(request);
      return !!state.container && object(state.container.State).Running === true;
    },
    async isDockerAvailable() {
      try {
        if (engine) {
          await engine.json("/version", { signal: AbortSignal.timeout(2000) });
          return true;
        }
        return (
          (await options.cli.run(["version", "--format", "{{.Server.Version}}"], undefined, { timeoutMs: 2000 }))
            .exitCode === 0
        );
      } catch {
        return false;
      }
    },
    async inspectState(request: DockerMachineRequest) {
      const state = await owned(request);
      if (!state.container) return null;
      const { OOMKilled, ExitCode, Error: stateError } = object(state.container.State);
      return {
        oomKilled: typeof OOMKilled === "boolean" ? OOMKilled : null,
        exitCode:
          typeof ExitCode === "number" &&
          Number.isSafeInteger(ExitCode) &&
          ExitCode >= 0 &&
          ExitCode <= MAX_DOCKER_EXIT_CODE
            ? ExitCode
            : null,
        error: typeof stateError === "string" && stateError.length > 0 ? "container_error" : null,
      } satisfies DockerMachineState;
    },
    async isAbsent(request: DockerMachineRequest): Promise<boolean> {
      const state = await owned(request);
      return !state.container && !state.volume;
    },
    async stoppedAt(request: DockerMachineRequest): Promise<number | null> {
      const state = await owned(request);
      const finished = state.container ? Date.parse(String(object(state.container.State).FinishedAt)) : NaN;
      return Number.isFinite(finished) && finished > 0 ? finished : null;
    },
    async isRetainedStop(request: DockerMachineRequest) {
      const { container, durable } = await owned(request);
      if (durable) return false;
      if (!container || typeof container.Id !== "string" || !dockerContainerId.test(container.Id)) return false;
      const state = object(container.State);
      return state.Status === "exited" && state.Running === false;
    },
    async isStopped(request: DockerMachineRequest): Promise<boolean> {
      const state = await owned(request);
      return !!state.volume && (!state.container || object(state.container.State).Running === false);
    },
    async buildSnapshot(
      job: Extract<DockerHostJob, { operation: "buildSnapshot" }>,
      recoverOnly = false,
      report?: ReportSnapshotBuildProgress,
    ) {
      if ("durableVolume" in job.request) fail("invalid_request");
      context(job.request);
      await approveLocalImage(job.request.image);
      return buildDockerSnapshot(options, job, recoverOnly, report);
    },
  };
}

const imagePath = (image: string) => `/images/${encodeURIComponent(image)}/json`;

function resourceConfig(
  machine: ReturnType<typeof dockerHostResources>,
  overrides?: DockerSandboxLimits,
  create = false,
) {
  const { cpus, memoryBytes, pids } = dockerResourceLimits(machine, overrides);
  const config = { NanoCpus: Math.round(cpus * 1e9), Memory: memoryBytes, MemorySwap: memoryBytes, PidsLimit: pids };
  if (!create) return config;
  const quarter = Math.floor(memoryBytes / 4);
  const mib = 1024 ** 2;
  return {
    ...config,
    ShmSize: Math.min(512 * mib, Math.max(64 * mib, quarter), Math.floor(memoryBytes / 2)),
    Tmpfs: { "/tmp": `rw,nosuid,nodev,size=${Math.min(512 * mib, quarter)},mode=1777` },
  };
}

function labelArgs(labels: Row): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${String(value)}`]);
}

function* runtimeArchive(executable?: Uint8Array): Iterable<Uint8Array> {
  const block = 512;
  const encoder = new TextEncoder();
  function header(name: string, size: number, type: "0" | "5") {
    const bytes = new Uint8Array(block);
    const text = (start: number, value: string) => bytes.set(encoder.encode(value), start);
    const octal = (start: number, width: number, value: number) =>
      text(start, `${value.toString(8).padStart(width - 1, "0")}\0`);
    text(0, name);
    octal(100, 8, 0o700);
    octal(108, 8, 1000);
    octal(116, 8, 1000);
    octal(124, 12, size);
    octal(136, 12, 0);
    bytes.fill(32, 148, 156);
    text(156, type);
    text(257, "ustar\0");
    text(263, "00");
    const checksum = bytes.reduce((sum, byte) => sum + byte, 0);
    text(148, `${checksum.toString(8).padStart(6, "0")}\0 `);
    return bytes;
  }
  yield header("user/", 0, "5");
  if (executable) {
    yield header("user/armada-runtime", executable.byteLength, "0");
    for (let offset = 0; offset < executable.byteLength; offset += 64 * 1024)
      yield executable.subarray(offset, offset + 64 * 1024);
  }
  const padding = executable ? (block - (executable.byteLength % block)) % block : 0;
  yield new Uint8Array(2 * block + padding);
}

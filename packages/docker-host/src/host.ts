import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  DOCKER_HOST_UPDATE_HEALTH_HEADER,
  DOCKER_HOST_UPDATE_RESULT_HEADER,
} from "../../core/src/contract/docker-host.ts";
import type { DockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { DOCKER_HOST_PROTOCOL, DOCKER_HOST_PROTOCOL_HEADER } from "../../core/src/docker-host-protocol.ts";
import {
  DOCKER_HOST_CREATE_BOOTSTRAP_HEADER,
  DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER,
  DOCKER_HOST_PREFER_STARTUP_HEADER,
  DOCKER_HOST_RESTORE_RECOVERY_HEADER,
  type DockerHostPollRequest,
  type DockerHostPollResponse,
  type DockerHostResultRequest,
} from "../../core/src/docker-host-wire.ts";
import {
  createDockerMachineExecutor,
  type DockerMachineCli,
  DockerMachineError,
  type DockerMachineRequest,
} from "../../core/src/docker-machine.ts";
import { DOCKER_OUTPUT_DIRECTORY_MISSING } from "../../core/src/docker-output-archive.ts";
import { type DockerHostResources, dockerHostResources } from "../../core/src/docker-resources.ts";
import { OUTPUT_ARCHIVE_LIMIT } from "../../core/src/sandbox-output-limits.ts";
import { VERSION } from "../../core/src/version.ts";
import { noHeadroom, unverifiedVmResources } from "./availability.ts";
import { createDockerContainerInventory } from "./container-inventory.ts";
import {
  type Api,
  COMPACTION_BYTES,
  compactReceipts,
  type State,
  type Store,
  serverOrigin,
  validateLedger,
  validId,
  validToken,
} from "./daemon.ts";

const MAX_STATE_BYTES = 16 * 1024 * 1024;
const LOCK_HOLDERS: Partial<Record<NodeJS.Platform, [string, string[]]>> = {
  linux: ["sh", ["-c", "flock --exclusive --nonblock 3 || exit 1; printf ready; cat >/dev/null"]],
  darwin: [
    "/usr/bin/perl",
    [
      "-MFcntl=:flock",
      "-e",
      'open(my $l, "+<&=3") or exit 1; flock($l, LOCK_EX | LOCK_NB) or exit 1; syswrite(STDOUT, "ready"); my $x; 1 while sysread(STDIN, $x, 4096)',
    ],
  ],
};
export async function fileStore(directory: string, platform = process.platform, spawnLock = spawn) {
  if (!isAbsolute(directory)) throw new Error("State directory must be absolute");
  directory = resolve(directory);
  for (let path = directory; ; path = dirname(path)) {
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new Error("Unsafe state directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (path === dirname(path)) break;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dir = await lstat(directory);
  if (!dir.isDirectory() || (dir.mode & 0o777) !== 0o700 || dir.uid !== process.getuid?.())
    throw new Error("Unsafe state directory");
  const path = join(directory, "state.json");
  async function exists() {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  let validated: string | null = null;
  async function identity() {
    try {
      const { dev, ino, ctimeMs } = await lstat(path);
      return `${dev}:${ino}:${ctimeMs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async function load() {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.uid !== process.getuid?.() ||
        stat.size > MAX_STATE_BYTES
      )
        throw new Error("Unsafe host state");
      const state: State = JSON.parse(await file.readFile("utf8"));
      if (
        serverOrigin(state.server) !== state.server ||
        !validId(state.installationId) ||
        !validId(state.hostId) ||
        !validToken(state.hostToken) ||
        !Array.isArray(state.receipts)
      )
        throw new Error("Invalid host state");
      validateLedger(state);
      validated = `${stat.dev}:${stat.ino}:${stat.ctimeMs}`;
      return state;
    } finally {
      await file.close();
    }
  }
  let lockLost: Error | undefined;
  let held: { path: string; dev: number; ino: number } | undefined;
  const writable = () => {
    if (lockLost) throw lockLost;
  };
  const store: Store & {
    lock(onLost?: (error: Error) => void): Promise<() => Promise<void>>;
    assertLock(): Promise<void>;
    exists(): Promise<boolean>;
  } = {
    load,
    exists,
    async assertLock() {
      const current = held && (await lstat(held.path));
      if (!held || !current || lockLost || current.dev !== held.dev || current.ino !== held.ino || current.nlink !== 1)
        throw new Error("Docker host lock lost. Installation preserved. Retry uninstall.");
    },
    async save(state) {
      writable();
      let serialized = JSON.stringify(state);
      if (state.cleanupLimit === undefined || Buffer.byteLength(serialized) >= COMPACTION_BYTES) {
        compactReceipts(state, Buffer.byteLength(serialized));
        serialized = JSON.stringify(state);
      }
      if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) throw new Error("Host state capacity reached");
      const current = await identity();
      if (current !== null && current !== validated) await load();
      const temporary = join(directory, `.state-${crypto.randomUUID()}`);
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(serialized);
          await file.sync();
        } finally {
          await file.close();
        }
        writable();
        await rename(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      const folder = await open(directory, constants.O_RDONLY);
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
      validated = await identity().catch(() => null);
    },
    async lock(onLost) {
      writable();
      let lockName = "daemon.lock";
      if (platform === "linux") {
        try {
          await lstat(join(directory, "daemon.lock"));
          throw new Error("Legacy daemon lock requires operator inspection");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
        if (!validId(bootId)) throw new Error("Invalid Linux boot identity");
        lockName = `daemon-${bootId}.lock`;
      }
      const lockPath = join(directory, lockName);
      const holder = LOCK_HOLDERS[platform];
      if (holder) {
        const file = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) {
          await file.close();
          throw new Error("Unsafe daemon lock");
        }
        const child = spawnLock(holder[0], holder[1], { stdio: ["pipe", "pipe", "ignore", file.fd] });
        let phase: "acquiring" | "held" | "releasing" = "acquiring";
        let ready = (_error?: Error) => {};
        const acquired = new Promise<void>((resolve, reject) => {
          ready = (error) => (error ? reject(error) : resolve());
        });
        let ended = () => {};
        const exited = new Promise<void>((resolve) => {
          ended = resolve;
        });
        const exit = (error?: Error) => {
          ended();
          if (phase === "acquiring") ready(error ?? new Error("Docker host already running"));
          if (phase !== "held" || lockLost) return;
          lockLost = new Error("Docker host lock helper exited; state writes refused");
          onLost?.(lockLost);
        };
        child.on("error", exit);
        child.once("close", () => exit());
        child.stdout?.once("data", () => {
          phase = "held";
          ready();
        });
        try {
          await acquired;
          held = { path: lockPath, dev: info.dev, ino: info.ino };
        } catch (error) {
          child.stdin?.end();
          await exited;
          await file.close();
          throw error;
        }
        return async () => {
          held = undefined;
          phase = "releasing";
          child.stdin?.end();
          await exited;
          await file.close();
        };
      }
      const lock = await open(lockPath, "wx", 0o600);
      await lock.close();
      return () => unlink(lockPath);
    },
  };
  return store;
}
class HostRequestDenied extends Error {
  constructor(
    readonly status: number,
    message = "Host request denied",
  ) {
    super(message);
  }
}
export function hostFailureClass(error: unknown) {
  if (error instanceof HostRequestDenied) return "HostRequestDenied";
  if (error instanceof DockerMachineError) return "DockerMachineError";
  if (error instanceof DOMException) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return error.name;
    return "DOMException";
  }
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof TypeError) return "TypeError";
  return error instanceof Error ? "Error" : "Unknown";
}

export function hostFailureDetails(error: unknown) {
  return {
    errorClass: hostFailureClass(error),
    ...(error instanceof HostRequestDenied ? { httpStatus: error.status } : {}),
  };
}

function backgroundSample<T>(
  sample: (state: State) => Promise<T>,
  interval: number,
  failed: (error: unknown) => void,
  now = () => performance.now(),
  maxAge = Infinity,
) {
  let value: T | undefined;
  let pending = false;
  let next = 0;
  let expires = 0;
  return (state: State) => {
    if (!pending && now() >= next) {
      const started = now();
      pending = true;
      void Promise.resolve()
        .then(() => sample(state))
        .then((result) => {
          value = result;
          expires = started + maxAge;
        })
        .catch(failed)
        .finally(() => {
          next = now() + interval;
          pending = false;
        });
    }
    return now() < expires ? value : undefined;
  };
}

type InventoryPhase = "inventory_scan" | "inventory_upload";
export function httpApi(
  request: typeof fetch = fetch,
  resources?: (state: State) => Promise<DockerHostResources>,
  diskFreeBytes?: () => Promise<number | null>,
  stoppedBytes?: (state: State) => Promise<number | null>,
  inventory?: { engine: DockerEngineClient; failed(phase: InventoryPhase, error: unknown): void },
  probeFailed: (phase: string, error: unknown) => void = () => {},
  platform = process.platform,
  now = () => performance.now(),
) {
  const resourceSample =
    resources &&
    backgroundSample(
      resources,
      platform === "linux" ? 1000 : 0,
      (error) => probeFailed("availability", error),
      now,
      60_000,
    );
  const diskSample = diskFreeBytes && backgroundSample(diskFreeBytes, 0, (error) => probeFailed("disk_free", error));
  const stoppedSample =
    stoppedBytes && backgroundSample(stoppedBytes, 60_000, (error) => probeFailed("stopped_usage", error));
  let stopIdentitySupported = false;
  let stopAbsenceSupported = false;

  async function post(
    server: string,
    endpoint: string,
    token: string,
    body: unknown,
    timeoutMs = 8_000,
    signal?: AbortSignal,
    onResponse?: (response: Response) => void,
    headers?: Record<string, string>,
  ) {
    const response = await request(`${serverOrigin(server)}/api/docker-host/${endpoint}`, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [DOCKER_HOST_PROTOCOL_HEADER]: String(DOCKER_HOST_PROTOCOL),
        ...(endpoint === "poll"
          ? {
              "x-armada-docker-host-delete-physical": "1",
              "x-armada-durable-volume": "1",
              [DOCKER_HOST_RESTORE_RECOVERY_HEADER]: "1",
              [DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER]: "1",
              [DOCKER_HOST_CREATE_BOOTSTRAP_HEADER]: "1",
            }
          : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      if (endpoint === "unregister" && response.status === 409) {
        const refusal = await readHostResponse(response).catch(() => undefined);
        if (refusal?.error?.code !== "docker_host_upgrade_required")
          throw new HostRequestDenied(
            409,
            "Archive any actors pinned to this host, wait for cleanup, then retry uninstall.",
          );
      } else await response.body?.cancel();
      throw new HostRequestDenied(response.status);
    }
    onResponse?.(response);
    if (endpoint === "results" || endpoint === "container-inventory" || endpoint === "snapshot-progress") {
      await response.body?.cancel();
      return undefined;
    }
    return readHostResponse(response);
  }
  async function readHostResponse(response: Response) {
    if (!response.body) throw new Error("Invalid host response");
    let size = 0;
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > 65_536) throw new Error("Invalid host response");
        parts.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }
  function postResult(state: State, body: DockerHostResultRequest & { retained?: true }) {
    return post(state.server, "results", state.hostToken, body);
  }

  const inventoryStop = new AbortController();
  let inventoryReport: Promise<void> | undefined;
  let nextInventoryAt = 0;
  async function reportInventory(reporter: NonNullable<typeof inventory>, state: State, deploymentId: string) {
    const signal = inventoryStop.signal;
    let phase: InventoryPhase = "inventory_scan";
    try {
      const containers = await Array.fromAsync(
        createDockerContainerInventory(reporter.engine, state, deploymentId).listInventory(signal),
      );
      signal.throwIfAborted();
      phase = "inventory_upload";
      await post(
        state.server,
        "container-inventory",
        state.hostToken,
        { installationId: state.installationId, containers },
        undefined,
        signal,
      );
    } catch (error) {
      if (!signal.aborted) reporter.failed(phase, error);
    }
  }

  const api: Api & {
    stopInventory(): Promise<void>;
    retainedOutputs(
      state: State,
      requestId: string,
      read: () => Promise<Uint8Array<ArrayBuffer> | null>,
    ): Promise<void>;
    unregister(state: State): Promise<boolean>;
    reuseRegistration(state: State, token: string): Promise<{ hostId: string; name: string | null }>;
  } = {
    async stopInventory() {
      inventoryStop.abort();
      await inventoryReport;
    },
    async reuseRegistration(state, token) {
      if (!validToken(token)) throw new Error("Invalid registration token");
      const result = await post(state.server, "reuse-registration", token, { hostId: state.hostId });
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        Object.keys(result).length !== 2 ||
        !("hostId" in result) ||
        result.hostId !== state.hostId ||
        !("name" in result) ||
        !(
          result.name === null ||
          (typeof result.name === "string" &&
            result.name.length > 0 &&
            result.name.length <= 64 &&
            !/[\p{C}]/u.test(result.name))
        )
      )
        throw new Error("Invalid existing host identity");
      return { hostId: state.hostId, name: result.name as string | null };
    },
    async unregister(state) {
      const result = await post(state.server, "unregister", state.hostToken, { installationId: state.installationId });
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        Object.keys(result).length !== 1 ||
        !("revoked" in result) ||
        typeof result.revoked !== "boolean"
      )
        throw new Error("Invalid host revocation response");
      return result.revoked;
    },
    async register(server, token, installationId) {
      return (await post(server, "register", token, { installationId })) as { hostId: string; hostToken: string };
    },
    async poll(state, options) {
      async function poll(body: DockerHostPollRequest, timeoutMs?: number) {
        let retainedStopProof = false;
        const result = (await post(
          state.server,
          "poll",
          state.hostToken,
          body,
          timeoutMs,
          options?.signal,
          (response) => {
            stopIdentitySupported = response.headers.get("x-armada-docker-stop-identity") === "1";
            stopAbsenceSupported = response.headers.get("x-armada-docker-stop-absence") === "1";
            retainedStopProof = response.headers.get("x-armada-docker-retained-stop") === "1";
          },
          {
            ...(options?.saturated ? {} : { "x-armada-docker-host-restore": "1" }),
            ...(options?.preferStartup ? { [DOCKER_HOST_PREFER_STARTUP_HEADER]: "1" } : {}),
            ...(options?.updateHealth ? { [DOCKER_HOST_UPDATE_HEALTH_HEADER]: "1" } : {}),
            ...(options?.updateResult ? { [DOCKER_HOST_UPDATE_RESULT_HEADER]: options.updateResult } : {}),
          },
        )) as DockerHostPollResponse;
        if (
          inventory &&
          !inventoryStop.signal.aborted &&
          result?.containerInventory === 1 &&
          !inventoryReport &&
          performance.now() >= nextInventoryAt
        ) {
          const deploymentId =
            result.containerInventoryDeploymentId ??
            `${serverOrigin(state.server)}/${state.hostId}/${state.installationId}`;
          inventoryReport = reportInventory(inventory, state, deploymentId).finally(() => {
            nextInventoryAt = performance.now() + 60_000;
            inventoryReport = undefined;
          });
        }
        return { ...result, retainedStopProof: retainedStopProof ? (true as const) : undefined };
      }

      const body = {
        installationId: state.installationId,
        version: VERSION,
        ...(options?.saturated || (options?.skipSnapshots && options.waitSeconds === undefined)
          ? { skipSnapshots: true as const }
          : {}),
      };
      const retention = {
        retentionSeconds: state.retentionSeconds ?? 86400,
        nextCleanupAt: (state.retention ?? [])
          .filter((entry) => !entry.deleted)
          .reduce<string | null>((next, entry) => {
            const at = new Date(entry.deadline).toISOString();
            return next === null || at < next ? at : next;
          }, null),
        deadlines: (state.retention ?? [])
          .filter((entry) => !entry.deleted)
          .map((entry) => ({
            sandboxId: entry.request.sandboxId,
            generation: entry.request.generation,
            deadline: new Date(entry.deadline).toISOString(),
          })),
      };
      const disk = diskFreeBytes ? { diskFreeBytes: diskSample?.(state) ?? null } : {};
      const stopped = stoppedBytes ? { stoppedSandboxBytes: stoppedSample?.(state) ?? null } : {};
      const sample = resourceSample?.(state);
      const unverified = resourceSample && !sample;
      const sampledResources =
        sample ??
        (platform === "darwin"
          ? unverifiedVmResources
          : { ...dockerHostResources(), ...(unverified ? noHeadroom : {}) });
      const waitSeconds = options?.saturated
        ? undefined
        : unverified && options?.waitSeconds
          ? 1
          : options?.waitSeconds;
      return await poll(
        {
          ...body,
          resumeClaimProtocol: 1,
          ...retention,
          ...disk,
          ...stopped,
          resources: sampledResources,
          resourcePolicyVersion: 1,
          ...(waitSeconds === undefined ? {} : { waitSeconds }),
          ...(options?.saturated || waitSeconds !== undefined ? { running: [...(options?.running ?? [])] } : {}),
        },
        waitSeconds === undefined ? undefined : waitSeconds * 1000 + 8_000,
      );
    },
    async snapshotProgress(state, requestId, generation, progress) {
      await post(
        state.server,
        "snapshot-progress",
        state.hostToken,
        {
          installationId: state.installationId,
          requestId,
          generation,
          progress,
        },
        2000,
      );
    },
    async claim(state, requestId, accepted) {
      await postResult(state, {
        installationId: state.installationId,
        requestId,
        claimed: accepted,
      });
    },
    async cleaned(state, requestId, reason) {
      await postResult(state, {
        installationId: state.installationId,
        requestId,
        cleaned: true,
        ...(reason ? { cleanupReason: reason } : {}),
      });
    },
    async retainedOutputs(state, requestId, read) {
      async function send(body?: Uint8Array<ArrayBuffer>) {
        const response = await request(`${serverOrigin(state.server)}/api/docker-host/retained-outputs`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(45_000),
          headers: {
            authorization: `Bearer ${state.hostToken}`,
            [DOCKER_HOST_PROTOCOL_HEADER]: String(DOCKER_HOST_PROTOCOL),
            "x-armada-installation-id": state.installationId,
            "x-armada-request-id": requestId,
            ...(body ? { "content-type": "application/x-tar" } : {}),
          },
          ...(body ? { body } : {}),
        });
        await response.body?.cancel();
        if (response.status !== 204 && response.status !== 202) throw new HostRequestDenied(response.status);
        return response.status;
      }
      if ((await send()) === 204) return;
      const archive = await read();
      if (archive && (await send(archive)) !== 204) throw new Error("Retained output upload not acknowledged");
    },
    async result(state, receipt, expired, retained) {
      if (!expired && !receipt.outcome) throw new Error("Missing host receipt outcome");
      const machineId =
        !expired &&
        receipt.outcome === "completed" &&
        (receipt.operation === "create" ||
          receipt.operation === "restore" ||
          (receipt.operation === "stop" && stopIdentitySupported))
          ? receipt.machineId
          : undefined;
      const body: DockerHostResultRequest & { retained?: true } = {
        installationId: state.installationId,
        requestId: receipt.requestId,
        ...(!expired && retained && receipt.operation === "stop" && receipt.outcome === "failed" ? { retained } : {}),
        ...(expired ? { expired: true } : { outcome: receipt.outcome! }),
        ...(machineId === undefined ? {} : { machineId }),
        ...(!expired &&
        stopAbsenceSupported &&
        receipt.operation === "stop" &&
        receipt.outcome === "completed" &&
        receipt.absentMachineId
          ? { absentMachineId: receipt.absentMachineId }
          : {}),
        ...(receipt.operation === "buildSnapshot" && receipt.imageId ? { imageId: receipt.imageId } : {}),
      };
      const baselineVersion = receipt.operation === "buildSnapshot" ? receipt.baselineVersion : undefined;
      const baselineTool = receipt.operation === "buildSnapshot" ? receipt.baselineTool : undefined;
      const missingRefIndex = receipt.operation === "buildSnapshot" ? receipt.missingRefIndex : undefined;
      if (expired) return void (await postResult(state, body));
      const reason = receipt.reason;
      const { failureReason, ...telemetry } = receipt.telemetry ?? {};
      const legacy = {
        ...body,
        ...(reason ? { reason } : {}),
        ...(baselineVersion === undefined ? {} : { baselineVersion }),
        ...(baselineTool === undefined ? {} : { baselineTool }),
        ...(missingRefIndex === undefined ? {} : { missingRefIndex }),
      };
      const fused = receipt.bootstrapOutcome ? { ...legacy, bootstrapOutcome: receipt.bootstrapOutcome } : legacy;
      try {
        await postResult(state, {
          ...fused,
          ...telemetry,
          ...(failureReason ? { reason: failureReason } : {}),
        });
        return;
      } catch (error) {
        if (!(error instanceof HostRequestDenied) || error.status !== 400) throw error;
        if (receipt.telemetry) {
          try {
            await postResult(state, fused);
            return;
          } catch (retryError) {
            if (!receipt.bootstrapOutcome || !(retryError instanceof HostRequestDenied) || retryError.status !== 400)
              throw retryError;
          }
        } else if (!receipt.bootstrapOutcome && reason !== "image_unavailable") throw error;
      }
      if (receipt.bootstrapOutcome === "failed") return "legacy-bootstrap-failure";
      await postResult(state, receipt.bootstrapOutcome === "completed" ? legacy : body);
    },
  };
  return api;
}

export async function observeRetainedStop(
  options: Parameters<typeof createDockerMachineExecutor>[0],
  request: DockerMachineRequest,
) {
  return createDockerMachineExecutor(options).isRetainedStop(request);
}

export async function dockerEngineEndpoint(cli: DockerMachineCli, env = process.env) {
  if (env.DOCKER_HOST && !env.DOCKER_CONTEXT) return env.DOCKER_HOST;
  const result = await cli.run(["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}']);
  if (result.exitCode !== 0 || !result.stdout.trim()) throw Error("Docker context unavailable");
  return result.stdout.trim();
}

export async function dockerProxyEnv(endpoint: string) {
  const config = process.env.DOCKER_CONFIG || join(homedir(), ".docker");
  const proxies = await Bun.file(join(config, "config.json"))
    .json()
    .then(
      (data) => data?.proxies,
      () => undefined,
    );
  const settings = proxies?.[endpoint] ?? proxies?.default;
  return Object.entries({
    HTTP_PROXY: settings?.httpProxy,
    HTTPS_PROXY: settings?.httpsProxy,
    NO_PROXY: settings?.noProxy,
    FTP_PROXY: settings?.ftpProxy,
    ALL_PROXY: settings?.allProxy,
  }).flatMap(([key, value]) =>
    typeof value === "string" && value ? [`${key}=${value}`, `${key.toLowerCase()}=${value}`] : [],
  );
}

type CliOptions = Parameters<DockerMachineCli["run"]>[2] & { rejectStderr?: true };
export const dockerCli = {
  run(argv, stdin?, options?: CliOptions, spawnDocker = spawn) {
    const env = { ...process.env };
    delete env.ARMADA_SNAPSHOT_GITHUB_TOKEN;
    if (options?.githubBuildToken !== undefined) {
      if (argv[0] !== "build") return Promise.reject(new Error("Build secret is only valid for image builds."));
      env.ARMADA_SNAPSHOT_GITHUB_TOKEN = options.githubBuildToken;
    }
    return new Promise((resolve, reject) => {
      const captureBuildDiagnostic = options?.githubBuildToken !== undefined;
      const child = spawnDocker("docker", [...argv], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      let failed = false;
      let buildStderr = "";
      child.stderr.on("data", (data: Buffer) => {
        if (options?.rejectStderr && data.length) failed = true;
        if (!captureBuildDiagnostic) return;
        const chunk = data.toString("utf8");
        options?.onBuildStderr?.(chunk);
        buildStderr = (buildStderr + chunk).slice(-32768);
      });
      let output = "";
      let bytes = 0;
      const fail = () => {
        failed = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(fail, options?.timeoutMs ?? 30_000);
      child.stdout.on("data", (data: Buffer) => {
        bytes += data.length;
        if (bytes > 1024 * 1024) fail();
        else output += data.toString("utf8");
      });
      child.on("error", () => {
        clearTimeout(timer);
        reject(new Error("Docker command failed"));
      });
      child.stdin.on("error", fail);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (failed || code === null) reject(new Error("Docker command failed"));
        else resolve({ exitCode: code, stdout: output, ...(captureBuildDiagnostic ? { stderr: buildStderr } : {}) });
      });
      child.stdin.end(stdin);
    });
  },
} satisfies DockerMachineCli;
export async function readDockerOutputArchive(argv: readonly string[]) {
  const child = Bun.spawn(["docker", ...argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env },
    signal: AbortSignal.timeout(20_000),
    killSignal: "SIGKILL",
  });
  const reader = child.stdout.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > OUTPUT_ARCHIVE_LIMIT) throw new Error("Docker output archive exceeds its byte budget");
      parts.push(next.value);
    }
    const exitCode = await child.exited;
    if (exitCode === DOCKER_OUTPUT_DIRECTORY_MISSING && size === 0) return null;
    if (exitCode !== 0) throw new Error("Docker output archive unavailable");
    return Buffer.concat(parts, size);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await reader.cancel().catch(() => {});
    await child.exited;
  }
}

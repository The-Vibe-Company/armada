import type { Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ANTIGRAVITY_ARTIFACT } from "../../agent-runtime/src/antigravity-artifact.ts";
import { prepareAntigravity } from "../../agent-runtime/src/antigravity-install.ts";
import { installRuntimeArtifact, type RuntimeArtifact } from "../../agent-runtime/src/artifact-cache.ts";
import { OPENCODE_ARTIFACT } from "../../agent-runtime/src/opencode-artifact.ts";
import type { DockerMachineCli, DockerMachineRequest } from "../../core/src/docker-machine.ts";
import { dockerCli } from "./host.ts";

const MAX_SET_BYTES = 64 * 1024;
const MAX_ARTIFACTS = 16;
const digest = /^[a-f0-9]{64}$/;
const openCodeDigests = new Set<string>(Object.values(OPENCODE_ARTIFACT.sha256));
type AntigravityPin = NonNullable<Parameters<typeof prepareAntigravity>[0]["pin"]>;
const inodeStamp = (stat: Stats) => [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.mode, stat.size].join(":");

export async function publishSharedArtifact(verified: string, sharedDir: string, sha256: string) {
  const target = join(sharedDir, sha256);
  const source = await lstat(verified);
  const published = await lstat(target).catch(() => undefined);
  if (published?.dev === source.dev && published.ino === source.ino) return;
  const temporary = join(sharedDir, `.${sha256}.${crypto.randomUUID()}`);
  try {
    await link(verified, temporary);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function pin(value: unknown): RuntimeArtifact {
  const v = value as { sha256?: unknown; bytes?: unknown } | null;
  if (
    !v ||
    typeof v !== "object" ||
    Object.keys(v).sort().join() !== "bytes,sha256" ||
    typeof v.sha256 !== "string" ||
    !digest.test(v.sha256) ||
    !Number.isSafeInteger(v.bytes) ||
    (v.bytes as number) < 1 ||
    (v.bytes as number) > 512 * 1024 * 1024
  )
    throw Error("invalid_artifact_set");
  return { sha256: v.sha256, bytes: v.bytes as number };
}

export async function sharedArtifactDirectory(
  stateDirectory: string,
): Promise<{ dir: string; ensure(): Promise<boolean> } | undefined> {
  const dir = join(await realpath(stateDirectory), "artifact-cache");
  if (/[,"=\0\n\r]/.test(dir)) return undefined;
  const ensure = async () => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o755 });
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      await chmod(dir, 0o755);
      return true;
    } catch {
      return false;
    }
  };
  await ensure();
  return { dir, ensure };
}

type Sandbox = Pick<DockerMachineRequest, "sandboxId" | "generation">;
const mountKey = /^[a-f0-9]{64} \d{4}-\d{2}-\d{2}T[0-9:.]+Z$/;
const retentionFile = ".retention.json";

type Retention = { manifest: string[]; current: string[]; previous: string[]; references: [string, string[]][] };
const isDigests = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && digest.test(item));

async function loadRetention(directory: string) {
  const data = await readFile(join(directory, retentionFile), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (data === undefined) return { manifest: [], current: [], previous: [], references: [] } satisfies Retention;
  const state = JSON.parse(data) as Retention;
  if (
    !isDigests(state?.manifest) ||
    !isDigests(state.current) ||
    !isDigests(state.previous) ||
    !Array.isArray(state.references) ||
    !state.references.every(([key, pins]) => mountKey.test(key) && isDigests(pins))
  )
    throw Error("invalid_artifact_retention");
  return state;
}

async function saveRetention(directory: string, state: Retention) {
  const temporary = join(directory, `.${crypto.randomUUID()}.retention`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(state));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, retentionFile));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function mountedContainers(cli: DockerMachineCli, sharedDir: string, sandbox?: Sandbox) {
  const run = async (argv: string[]) => {
    const result = await cli.run(["container", ...argv]);
    if (result.exitCode !== 0) throw Error("artifact_mount_inventory_unavailable");
    return result.stdout.trim();
  };
  const filters = ["--filter", `volume=${sharedDir}`];
  if (sandbox) {
    filters.push(
      "--filter",
      `label=dev.armada.machine.sandbox=${sandbox.sandboxId}`,
      "--filter",
      `label=dev.armada.machine.generation=${sandbox.generation}`,
    );
  }
  const listed = await run(["ls", "--all", "--no-trunc", "--quiet", ...filters]);
  if (!listed) return [];
  const ids = listed.split("\n");
  if (ids.some((id) => !digest.test(id))) throw Error("invalid_artifact_mount_inventory");
  const mounts: string[] = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const inspected = await run(["inspect", "--format", "{{.Id}} {{.State.StartedAt}}", ...batch]);
    const rows = inspected.split("\n");
    const remaining = new Set(batch);
    for (const row of rows) {
      if (!mountKey.test(row) || !remaining.delete(row.slice(0, 64))) throw Error("invalid_artifact_mount_identity");
      mounts.push(row);
    }
    if (remaining.size) throw Error("incomplete_artifact_mount_inventory");
  }
  return mounts;
}

async function* cachedDigests(directory: string) {
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info?.isDirectory()) return;
  for (const name of await readdir(directory)) {
    if (!digest.test(name)) continue;
    const path = join(directory, name);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isFile()) yield { name, path, executable: (info.mode & 0o111) !== 0 };
  }
}

async function pruneDigests(directory: string, keep: Set<string>, keepExecutables = false) {
  for await (const file of cachedDigests(directory)) {
    if (!keep.has(file.name) && !(keepExecutables && file.executable)) await rm(file.path, { force: true });
  }
}

type Warm = (runtime: string, mount?: string) => unknown;
export type SharedArtifactWarm = Warm & {
  usingRuntime?: <T>(runtime: string, launch: (mount?: string) => Promise<T>, sandbox?: Sandbox) => Promise<T>;
};

export function sharedArtifactWarmer(
  options: { serverUrl: string; privateDir: string; sharedDir: string; antigravityPins?: readonly AntigravityPin[] },
  request: typeof fetch = fetch,
  cli: DockerMachineCli = dockerCli,
) {
  const origin = new URL(options.serverUrl).origin;
  let queue: Promise<void> = Promise.resolve();
  const runtimeCacheDir = join(dirname(options.sharedDir), "runtime-cache");
  let pruning: Promise<void> = Promise.resolve();
  const starting = new Map<string, number>();
  const verifiedInodes = new Map<string, string>();

  async function warm(runtime: string, mount?: string) {
    const response = await request(new URL(`/api/runtime/artifact-sets/${runtime}`, origin), {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const text = await response.text();
    if (text.length > MAX_SET_BYTES) throw Error("invalid_artifact_set");
    const set = JSON.parse(text) as { runtime?: unknown; artifacts?: unknown };
    if (
      !set ||
      typeof set !== "object" ||
      Object.keys(set).sort().join() !== "artifacts,runtime" ||
      pin(set.runtime).sha256 !== runtime ||
      !Array.isArray(set.artifacts) ||
      set.artifacts.length > MAX_ARTIFACTS
    )
      throw Error("invalid_artifact_set");
    const artifacts = set.artifacts.map(pin);
    await mkdir(options.privateDir, { recursive: true, mode: 0o700 });
    const privateDir = await lstat(options.privateDir);
    if (!privateDir.isDirectory() || privateDir.mode & 0o077) throw Error("artifact_cache_not_private");
    const state = await loadRetention(options.privateDir);
    const manifest = new Set([runtime, ...artifacts.map((artifact) => artifact.sha256)]);
    const nativePins = (options.antigravityPins ?? [ANTIGRAVITY_ARTIFACT.x64, ANTIGRAVITY_ARTIFACT.arm64]).filter(
      (pin) => manifest.has(pin.archive.sha256),
    );
    const changed = manifest.size !== state.manifest.length || state.manifest.some((sha) => !manifest.has(sha));
    const current = new Set([...manifest, ...nativePins.map(({ executable }) => executable.sha256)]);
    if (!changed) for (const sha of state.current) current.add(sha);
    for (const artifact of artifacts) {
      const target = join(options.sharedDir, artifact.sha256);
      const published = await lstat(target).catch(() => undefined);
      const alreadyExecutable = published?.isFile() && (published.mode & 0o7777) === 0o555;
      const mode = openCodeDigests.has(artifact.sha256) || alreadyExecutable ? 0o555 : 0o444;
      if (
        published?.size === artifact.bytes &&
        (published.mode & 0o7777) === mode &&
        verifiedInodes.get(artifact.sha256) === inodeStamp(published)
      )
        continue;
      const verified = await installRuntimeArtifact(
        { serverUrl: origin, cacheDir: options.privateDir, artifact, mode },
        request,
      );
      await publishSharedArtifact(verified, options.sharedDir, artifact.sha256);
      verifiedInodes.set(artifact.sha256, inodeStamp(await lstat(target)));
    }
    for (const pin of nativePins) {
      const target = join(options.sharedDir, pin.executable.sha256);
      const info = await lstat(target).catch(() => undefined);
      if (info && verifiedInodes.get(pin.executable.sha256) === inodeStamp(info)) continue;
      const cacheDir = join(options.privateDir, ".antigravity");
      await rm(cacheDir, { recursive: true, force: true });
      try {
        const verified = await prepareAntigravity({ cacheDir, sharedDir: options.sharedDir, pin }, request);
        await chmod(verified, 0o555);
        await publishSharedArtifact(verified, options.sharedDir, pin.executable.sha256);
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
      verifiedInodes.set(pin.executable.sha256, inodeStamp(await lstat(target)));
    }
    const migrating = state.manifest.length === 0;
    if (changed) {
      state.previous = state.current;
      state.manifest = [...manifest];
    }
    state.current = [...current];
    const references = new Map(state.references);
    if (mount) {
      // WARNING: An unrecognized Antigravity archive may have an executable in the mount.
      if (nativePins.length || (!changed && references.has(mount))) {
        references.set(mount, [...new Set([...(references.get(mount) ?? []), ...current])]);
      }
    }
    // WARNING: New launches must wait for pruning after the in-flight digests are captured.
    const startingDigests = [...starting.keys()];
    const sweep = (async () => {
      const mounted = await mountedContainers(cli, options.sharedDir)
        .then((ids) => new Set(ids))
        .catch(() => undefined);
      if (mounted) for (const key of references.keys()) if (!mounted.has(key)) references.delete(key);
      state.references = [...references];
      if (migrating) {
        const legacyExecutables = new Set<string>();
        for (const directory of [options.sharedDir, options.privateDir, runtimeCacheDir])
          for await (const file of cachedDigests(directory))
            if (file.executable && !current.has(file.name)) legacyExecutables.add(file.name);
        state.previous = [...legacyExecutables];
      }
      await saveRetention(options.privateDir, state);
      if (!mounted) return;
      const unknownMount = [...mounted].some((key) => !references.has(key));
      const keep = new Set([...current, ...state.previous, ...startingDigests]);
      for (const pins of references.values()) for (const sha of pins) keep.add(sha);
      await pruneDigests(options.sharedDir, keep, unknownMount);
      await pruneDigests(options.privateDir, keep, unknownMount);
      if (!unknownMount) await pruneDigests(runtimeCacheDir, keep);
      for (const sha of verifiedInodes.keys()) if (!keep.has(sha)) verifiedInodes.delete(sha);
    })();
    pruning = sweep.catch(() => {});
    await sweep;
    return true;
  }

  return Object.assign(
    (runtime: string, mount?: string) => {
      if (!digest.test(runtime) || (mount && !mountKey.test(mount))) return queue.then(() => false);
      const next = queue.then(() => warm(runtime, mount)).catch(() => false);
      queue = next.then(() => {});
      return next;
    },
    {
      async usingRuntime<T>(runtime: string, launch: (mount?: string) => Promise<T>, sandbox?: Sandbox) {
        starting.set(runtime, (starting.get(runtime) ?? 0) + 1);
        try {
          await pruning;
          const mounts = sandbox && (await mountedContainers(cli, options.sharedDir, sandbox).catch(() => []));
          return await launch(mounts && mounts.length === 1 ? mounts[0] : undefined);
        } finally {
          const remaining = (starting.get(runtime) ?? 1) - 1;
          if (remaining) starting.set(runtime, remaining);
          else starting.delete(runtime);
        }
      },
    },
  );
}

export async function warmCachedRuntimeArtifacts(runtimeCacheDir: string, warm: (runtime: string) => unknown) {
  const dir = await lstat(runtimeCacheDir).catch(() => undefined);
  if (!dir?.isDirectory() || dir.isSymbolicLink()) return;
  const entries = await readdir(runtimeCacheDir).catch(() => [] as string[]);
  const candidates: { sha256: string; mtimeMs: number }[] = [];
  for (const name of entries) {
    if (!digest.test(name)) continue;
    const info = await lstat(join(runtimeCacheDir, name)).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    candidates.push({ sha256: name, mtimeMs: info.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of candidates.slice(0, 2)) {
    const warmed = await Promise.resolve()
      .then(() => warm(candidate.sha256))
      .catch(() => false);
    if (warmed === true) return;
  }
}

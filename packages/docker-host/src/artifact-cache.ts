import type { Stats } from "node:fs";
import { chmod, link, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ANTIGRAVITY_ARTIFACT } from "../../agent-runtime/src/antigravity-artifact.ts";
import { prepareAntigravity } from "../../agent-runtime/src/antigravity-install.ts";
import { installRuntimeArtifact, type RuntimeArtifact } from "../../agent-runtime/src/artifact-cache.ts";
import { OPENCODE_ARTIFACT } from "../../agent-runtime/src/opencode-artifact.ts";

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

export function sharedArtifactWarmer(
  options: { serverUrl: string; privateDir: string; sharedDir: string; antigravityPins?: readonly AntigravityPin[] },
  request: typeof fetch = fetch,
) {
  const origin = new URL(options.serverUrl).origin;
  let queue: Promise<void> = Promise.resolve();
  let current: Set<string> = new Set();
  let previous: Set<string> = new Set();
  const native = new Map<string, string>();

  async function warm(runtime: string) {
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
    const named = new Set(artifacts.map((artifact) => artifact.sha256));
    const changed = named.size !== current.size || [...named].some((sha) => !current.has(sha));
    for (const artifact of artifacts) {
      const mode = openCodeDigests.has(artifact.sha256) ? 0o555 : 0o444;
      const target = join(options.sharedDir, artifact.sha256);
      const published = await lstat(target).catch(() => undefined);
      if (!changed && published?.isFile() && published.size === artifact.bytes && (published.mode & 0o7777) === mode)
        continue;
      const verified = await installRuntimeArtifact(
        { serverUrl: origin, cacheDir: options.privateDir, artifact, mode },
        request,
      );
      await publishSharedArtifact(verified, options.sharedDir, artifact.sha256);
    }
    for (const pin of options.antigravityPins ?? [ANTIGRAVITY_ARTIFACT.x64, ANTIGRAVITY_ARTIFACT.arm64]) {
      if (!named.has(pin.archive.sha256)) continue;
      const target = join(options.sharedDir, pin.executable.sha256);
      const info = await lstat(target).catch(() => undefined);
      if (info && native.get(target) === inodeStamp(info)) continue;
      const cacheDir = join(options.privateDir, ".antigravity");
      await rm(cacheDir, { recursive: true, force: true });
      try {
        const verified = await prepareAntigravity({ cacheDir, sharedDir: options.sharedDir, pin }, request);
        await chmod(verified, 0o555);
        await publishSharedArtifact(verified, options.sharedDir, pin.executable.sha256);
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
      native.set(target, inodeStamp(await lstat(target)));
    }
    if (!changed) return true;
    if (current.size) previous = current;
    current = named;
    for (const name of await readdir(options.sharedDir).catch(() => [] as string[])) {
      if (!digest.test(name) || current.has(name) || previous.has(name)) continue;
      const path = join(options.sharedDir, name);
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile() && !(info.mode & 0o111)) await rm(path, { force: true });
    }
    for (const name of await readdir(options.privateDir).catch(() => [] as string[]))
      if (!current.has(name) && !previous.has(name))
        await rm(join(options.privateDir, name), { recursive: true, force: true });
    return true;
  }

  return (runtime: string) => {
    if (!digest.test(runtime)) return queue.then(() => false);
    const next = queue.then(() => warm(runtime)).catch(() => false);
    queue = next.then(() => {});
    return next;
  };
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

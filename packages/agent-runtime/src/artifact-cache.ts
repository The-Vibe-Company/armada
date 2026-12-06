import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** Trusted start/resume metadata, not model input. No credentials belong in artifact requests. */
export interface RuntimeArtifact {
  sha256: string;
  bytes: number;
}
type ArtifactCache = { cacheDir: string; artifact: RuntimeArtifact; sharedDir?: string; mode?: 0o700 | 0o444 | 0o555 };
export type ArtifactFetcher = (url: URL, options: RequestInit) => Promise<Response>;

const MAX_BYTES = 512 * 1024 * 1024;
export const IMAGE_ARTIFACT_CACHE_PATH = "/opt/armada/runtime-artifacts";

function validArtifact(directory: string, artifact: RuntimeArtifact) {
  return (
    isAbsolute(directory) &&
    /^[a-f0-9]{64}$/.test(artifact.sha256) &&
    Number.isSafeInteger(artifact.bytes) &&
    artifact.bytes > 0 &&
    artifact.bytes <= MAX_BYTES
  );
}

/**
 * Copy `<sharedDir>/<sha256>` into the private cache only when it has the exact size and digest.
 * The shared directory is an untrusted content address (host mount or image path): links, special
 * files and mismatches are ignored, never repaired or removed, and the caller falls back to HTTP.
 */
async function copyShared(sharedDir: string, artifact: RuntimeArtifact, temporary: string): Promise<boolean> {
  let source: Awaited<ReturnType<typeof open>> | undefined;
  try {
    source = await open(
      join(sharedDir, artifact.sha256),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await source.stat();
    if (!info.isFile() || info.size !== artifact.bytes) return false;
    const file = await open(temporary, "wx", 0o600);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        bytes += chunk.byteLength;
        if (bytes > artifact.bytes) return false;
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      if (bytes !== artifact.bytes || hash.digest("hex") !== artifact.sha256) return false;
      await file.chmod(0o700);
    } finally {
      await file.close();
    }
    return true;
  } catch {
    return false;
  } finally {
    await source?.close();
  }
}

/** Content-addressed cache; never changes the running executable or follows a mutable version alias. */
export async function installRuntimeArtifact(
  input: ArtifactCache & { serverUrl: string },
  fetcher: ArtifactFetcher = fetch,
): Promise<string> {
  const server = new URL(input.serverUrl);
  if (
    server.protocol !== "https:" ||
    server.username ||
    server.password ||
    server.search ||
    server.hash ||
    server.pathname !== "/"
  )
    throw Error("invalid_runtime_artifact");
  return installRuntimeArtifactFromUrl(
    new URL(`/api/runtime/artifacts/${input.artifact.sha256}`, server),
    input,
    fetcher,
  );
}

export async function installRuntimeArtifactFromUrl(url: URL, input: ArtifactCache, fetcher: ArtifactFetcher = fetch) {
  const { artifact, cacheDir, mode = 0o700 } = input;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !validArtifact(cacheDir, artifact) ||
    (input.sharedDir !== undefined && !isAbsolute(input.sharedDir)) ||
    ![0o700, 0o444, 0o555].includes(mode)
  )
    throw Error("invalid_runtime_artifact");
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const directory = await lstat(cacheDir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.mode & 0o077)
    throw Error("runtime_cache_not_private");
  const target = join(cacheDir, artifact.sha256);
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw Error("invalid_runtime_cache_entry");
  if (existing?.size === artifact.bytes && (await verifyArtifact(target, artifact))) {
    if ((existing.mode & 0o7777) !== mode) await chmod(target, mode);
    return target;
  }
  const temporary = join(cacheDir, `.${artifact.sha256}.${crypto.randomUUID()}`);
  // A verified shared copy replaces only the HTTP transfer; the private cache, digest and size
  // checks and atomic publication are unchanged. Any shared-path failure falls back to HTTP.
  if (input.sharedDir) {
    for (const directory of [input.sharedDir, IMAGE_ARTIFACT_CACHE_PATH]) {
      if (await copyShared(directory, artifact, temporary)) {
        try {
          if (mode !== 0o700) await chmod(temporary, mode);
          await rename(temporary, target);
          return target;
        } catch {
          // The normal download below reports its own classified failure.
        }
      }
      await rm(temporary, { force: true });
    }
  }
  let step = "download";
  try {
    const response = await fetcher(url, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(120000),
    });
    if (response.status !== 200 || !response.body) throw Error("runtime_artifact_unavailable");
    step = "write";
    const file = await open(temporary, "wx", 0o600);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      step = "download";
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > artifact.bytes) throw Error("runtime_artifact_size_mismatch");
        hash.update(chunk);
        step = "write";
        await file.writeFile(chunk);
        step = "download";
      }
      if (bytes !== artifact.bytes || hash.digest("hex") !== artifact.sha256)
        throw Error("runtime_artifact_digest_mismatch");
      step = "write";
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    step = "rename";
    await rename(temporary, target);
    return target;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith("runtime_artifact_") ||
        error.message === "invalid_runtime_tool_redirect" ||
        ("code" in error && ["ENOSPC", "EACCES", "EPERM"].includes(String(error.code))))
    )
      throw error;
    throw Error(step === "download" ? "runtime_artifact_unavailable" : `runtime_artifact_${step}_failed`);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Also usable by a pre-filled compiled binary on hosts without a shell. */
export async function runArtifactInstallMode(): Promise<void> {
  const input = JSON.parse(await Bun.stdin.text()) as Parameters<typeof installRuntimeArtifact>[0];
  const path = await installRuntimeArtifact(input);
  process.stdout.write(`${JSON.stringify({ path })}\n`);
}

async function onExecutableReadOnlyMount(path: string, mountInfo: string) {
  if ((await realpath(path)) !== path) return false;
  let mountPoint = "";
  let readOnly = false;
  for (const line of (await readFile(mountInfo, "utf8")).split("\n")) {
    const [, , , , encoded, flags] = line.split(" ");
    if (!encoded || !flags) continue;
    const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    if (mount.length < mountPoint.length || (mount !== path && !path.startsWith(mount === "/" ? "/" : `${mount}/`)))
      continue;
    mountPoint = mount;
    const options = flags.split(",");
    readOnly = options.includes("ro") && !options.includes("noexec");
  }
  return readOnly;
}

async function verifyArtifact(
  path: string,
  artifact: RuntimeArtifact,
  options?: { mountInfo?: string; read?: boolean },
) {
  let source: Awaited<ReturnType<typeof open>> | undefined;
  try {
    source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await source.stat();
    if (!info.isFile() || info.size !== artifact.bytes) return undefined;
    if (options?.mountInfo !== undefined) {
      if ((info.mode & 0o7777) !== 0o555 || !(await onExecutableReadOnlyMount(path, options.mountInfo)))
        return undefined;
      await access(path, constants.X_OK);
    }
    const out = options?.read ? Buffer.allocUnsafe(artifact.bytes) : undefined;
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      if (bytes + chunk.byteLength > artifact.bytes) return undefined;
      out?.set(chunk, bytes);
      bytes += chunk.byteLength;
      hash.update(chunk);
    }
    if (bytes !== artifact.bytes || hash.digest("hex") !== artifact.sha256) return undefined;
    return { path, bytes: out };
  } catch {
    return undefined;
  } finally {
    await source?.close();
  }
}

export async function readVerifiedArtifact(directory: string, artifact: RuntimeArtifact) {
  if (!validArtifact(directory, artifact)) return undefined;
  return (await verifyArtifact(join(directory, artifact.sha256), artifact, { read: true }))?.bytes;
}

export async function readSharedArtifact(
  sharedDir: string,
  artifact: RuntimeArtifact,
  imageDir = IMAGE_ARTIFACT_CACHE_PATH,
) {
  return (await readVerifiedArtifact(sharedDir, artifact)) ?? (await readVerifiedArtifact(imageDir, artifact));
}

export async function findSharedExecutable(
  directories: readonly string[],
  artifact: RuntimeArtifact,
  mountInfo = "/proc/self/mountinfo",
) {
  for (const directory of directories) {
    if (!validArtifact(directory, artifact)) continue;
    const verified = await verifyArtifact(join(directory, artifact.sha256), artifact, { mountInfo });
    if (verified) return verified.path;
  }
  return undefined;
}

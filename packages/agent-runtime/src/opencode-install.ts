import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import {
  type ArtifactFetcher,
  findSharedExecutable,
  IMAGE_ARTIFACT_CACHE_PATH,
  installRuntimeArtifact,
  type RuntimeArtifact,
} from "./artifact-cache.ts";
import { OPENCODE_ARTIFACT } from "./opencode-artifact.ts";

/** Only selected OpenCode launches install a CLI, once at start/resume; never during a prompt. */
export async function prepareOpenCode(input: {
  candidate: string;
  serverUrl: string;
  cacheDir: string;
  sharedDir?: string;
  fetcher?: ArtifactFetcher;
  pin?: RuntimeArtifact;
  mountInfo?: string;
}): Promise<string> {
  if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64"))
    throw Error("unsupported_opencode_artifact");
  const artifact = input.pin ?? {
    sha256: OPENCODE_ARTIFACT.sha256[process.arch],
    bytes: OPENCODE_ARTIFACT.bytes[process.arch],
  };
  const { sha256, bytes } = artifact;
  if (input.sharedDir) {
    const shared = await findSharedExecutable([input.sharedDir, IMAGE_ARTIFACT_CACHE_PATH], artifact, input.mountInfo);
    if (shared) return shared;
  }
  // A verified pre-filled native binary is a warm cache, not a different execution mode.
  const info = await lstat(input.candidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (
    info?.isFile() &&
    !info.isSymbolicLink() &&
    info.size === bytes &&
    (info.mode & 0o111) !== 0 &&
    !(info.mode & 0o022)
  ) {
    const hash = createHash("sha256");
    for await (const chunk of Bun.file(input.candidate).stream()) hash.update(chunk);
    if (hash.digest("hex") === sha256) return input.candidate;
  }
  return installRuntimeArtifact({ ...input, artifact }, input.fetcher);
}

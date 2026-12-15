import { chmod, mkdir, rename, utimes } from "node:fs/promises";
import { join } from "node:path";
import { publishedRuntimeArchitectures } from "../../packages/agent-runtime/src/publication.ts";

export async function splitSandboxLayers(dist: string) {
  const layer = join(dist, "sandbox-harnesses");
  const opt = join(layer, "opt");
  const armada = join(opt, "armada");
  const directory = join(armada, "runtime-artifacts");
  const artifacts = join(dist, "runtime-artifacts");
  const digests = new Set<string>();
  for (const architecture of publishedRuntimeArchitectures) {
    const manifest = await Bun.file(join(dist, "runtime-manifests", `${architecture}.json`)).json();
    const harnesses: Record<string, { archive: { sha256: string } }> = manifest.harnesses;
    for (const digest of [manifest.opencode.sha256, ...Object.values(harnesses).map((h) => h.archive.sha256)]) {
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
        throw new Error("Invalid sandbox harness digest.");
      digests.add(digest);
    }
  }
  await mkdir(layer);
  await mkdir(directory, { recursive: true });
  await chmod(artifacts, 0o755);
  try {
    for (const digest of digests) {
      const target = join(directory, digest);
      await rename(join(artifacts, digest), target);
      await utimes(target, 0, 0);
    }
  } finally {
    await chmod(artifacts, 0o555);
  }
  await chmod(directory, 0o555);
  for (const path of [directory, armada, opt, layer]) await utimes(path, 0, 0);
}

if (import.meta.main) await splitSandboxLayers("dist");

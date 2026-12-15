import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePublishArgs, publishManifest } from "./publish-runtime-artifacts.ts";
import { splitSandboxLayers } from "./release/sandbox-layers.ts";

test("parsePublishArgs supports --runtime-only for sandbox images and rejects unknown options", () => {
  expect(parsePublishArgs([], "/repo")).toEqual({
    destination: "/repo/dist/runtime-artifacts",
    includeDockerHost: true,
  });
  expect(parsePublishArgs(["--runtime-only"], "/repo")).toEqual({
    destination: "/repo/dist/runtime-artifacts",
    includeDockerHost: false,
  });
  expect(parsePublishArgs(["/out", "--runtime-only"], "/repo")).toEqual({
    destination: "/out",
    includeDockerHost: false,
  });
  expect(() => parsePublishArgs(["--unknown"], "/repo")).toThrow("Unknown option: --unknown");
  expect(() => parsePublishArgs(["/out", "/extra"], "/repo")).toThrow("Unexpected argument: /extra");
});

test("the sandbox harness layer contains only the same verified public bytes across runtime changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sandbox-layers-"));
  const pin = async (path: string) => {
    const bytes = Buffer.from(path);
    await Bun.write(join(root, path), bytes);
    return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  try {
    const codex = await pin("codex.tar.gz");
    const opencode = await pin("opencode");
    for (const version of ["first", "second"]) {
      const dist = join(root, version);
      const artifacts = join(dist, "runtime-artifacts");
      const layer = join(dist, "sandbox-harnesses");
      const installed = join(layer, "opt/armada/runtime-artifacts");
      const runtime = await pin(version + "-runtime");
      const manifest = { architecture: "x64", runtime, harnesses: { codex: { archive: codex } }, opencode };
      await mkdir(join(dist, "runtime-manifests"), { recursive: true });
      await Bun.write(join(dist, "runtime-manifests/x64.json"), JSON.stringify(manifest));
      await publishManifest(manifest, root, artifacts);
      await chmod(artifacts, 0o555);
      await splitSandboxLayers(dist);
      expect(await readdir(artifacts)).toEqual([runtime.sha256]);
      expect((await stat(artifacts)).mode & 0o777).toBe(0o555);
      expect((await readdir(installed)).sort()).toEqual([codex.sha256, opencode.sha256].sort());
      for (const path of [layer, join(layer, "opt"), join(layer, "opt/armada"), installed])
        expect((await stat(path)).mtimeMs).toBe(0);
      for (const artifact of [codex, opencode]) {
        const path = join(installed, artifact.sha256);
        expect(await Bun.file(path).text()).toBe(artifact.path);
        expect((await stat(path)).mtimeMs).toBe(0);
        expect((await stat(path)).mode & 0o777).toBe(0o444);
      }
      await chmod(artifacts, 0o755);
      await chmod(installed, 0o755);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publication includes bundled harness digests only and refuses missing or corrupt pinned bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "publication-"));
  try {
    const pin = async (path: string) => {
      const bytes = Buffer.from(path);
      await Bun.write(join(root, path), bytes);
      return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    const manifest = {
      architecture: "arm64",
      runtime: await pin("runtime"),
      harnesses: { codex: { archive: await pin("codex.tar.gz") } },
      opencode: await pin("opencode"),
      antigravity: {
        x64: await pin("antigravity-linux-x64.tar.gz"),
        arm64: await pin("antigravity-linux-arm64.tar.gz"),
      },
    };
    const destination = join(root, "published");
    await publishManifest(manifest, root, destination);
    const pins = [manifest.runtime, manifest.harnesses.codex.archive, manifest.opencode];
    expect((await readdir(destination)).sort()).toEqual(pins.map((p) => p.sha256).sort());
    for (const p of pins) {
      expect(await Bun.file(join(destination, p.sha256)).text()).toBe(p.path);
      expect((await stat(join(destination, p.sha256))).mode & 0o222).toBe(0);
    }
    await Bun.write(join(root, "opencode"), "bad");
    await expect(publishManifest(manifest, root, join(root, "rejected"))).rejects.toThrow("does not match manifest");
    await rm(join(root, "opencode"));
    await expect(publishManifest(manifest, root, join(root, "rejected"))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

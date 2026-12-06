/** Docker publication: copy only manifest-selected public executable bytes. */
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { OPENCODE_ARTIFACT } from "../packages/agent-runtime/src/opencode-artifact.ts";
import { publishedRuntimeArchitectures } from "../packages/agent-runtime/src/publication.ts";

type FilePin = { path: string; sha256: string; bytes: number };
type PublicationManifest = {
  architecture: string;
  runtime: FilePin;
  harnesses: Record<string, { archive: FilePin }>;
  opencode: FilePin;
};

export async function publishManifest(manifest: PublicationManifest, source: string, destination: string) {
  await mkdir(destination, { recursive: true });
  const pins = [manifest.runtime, ...Object.values(manifest.harnesses).map((h) => h.archive), manifest.opencode];
  for (const pin of pins) {
    if (
      !/^[a-f0-9]{64}$/.test(pin.sha256) ||
      !Number.isSafeInteger(pin.bytes) ||
      pin.bytes < 1 ||
      !/^[a-zA-Z0-9_.-]+$/.test(pin.path)
    )
      throw Error("Invalid publication pin");
    const bytes = await Bun.file(join(source, pin.path)).bytes();
    if (bytes.length !== pin.bytes || createHash("sha256").update(bytes).digest("hex") !== pin.sha256)
      throw Error(`Artifact does not match manifest: ${pin.path}`);
    const target = join(destination, pin.sha256);
    await copyFile(join(source, pin.path), target);
    await chmod(target, 0o444);
  }
}

export function parsePublishArgs(argv: readonly string[], root: string) {
  let includeDockerHost = true;
  let destination: string | undefined;
  for (const arg of argv) {
    if (arg === "--runtime-only") {
      includeDockerHost = false;
    } else if (arg.startsWith("-")) {
      throw Error(`Unknown option: ${arg}`);
    } else if (destination === undefined) {
      destination = arg;
    } else {
      throw Error(`Unexpected argument: ${arg}`);
    }
  }
  return {
    destination: destination ?? join(root, "dist/runtime-artifacts"),
    includeDockerHost,
  };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const { destination, includeDockerHost } = parsePublishArgs(process.argv.slice(2), root);
  const manifests = join(root, "dist/runtime-manifests");
  await mkdir(manifests, { recursive: true });
  const require = createRequire(join(root, "packages/agent-runtime/package.json"));
  const opencodeRequire = createRequire(require.resolve("opencode-ai/package.json"));
  for (const architecture of publishedRuntimeArchitectures) {
    const source = join(root, "dist/runtime-build", architecture);
    const build = Bun.spawnSync(
      [
        process.execPath,
        join(root, "packages/agent-runtime/build-compiled.ts"),
        "--arch",
        architecture,
        "--out",
        source,
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (build.exitCode !== 0) throw Error(`Runtime build failed: ${architecture}`);
    const manifest = await Bun.file(join(source, "manifest.json")).json();
    const binary = join(
      dirname(opencodeRequire.resolve(`opencode-linux-${architecture}/package.json`)),
      "bin/opencode",
    );
    await copyFile(binary, join(source, "opencode"));
    manifest.opencode = {
      path: "opencode",
      version: OPENCODE_ARTIFACT.version,
      bytes: OPENCODE_ARTIFACT.bytes[architecture],
      sha256: OPENCODE_ARTIFACT.sha256[architecture],
    };
    await publishManifest(manifest, source, destination);
    await Bun.write(join(manifests, `${architecture}.json`), JSON.stringify(manifest, null, 2));
  }
  if (includeDockerHost) {
    // Host executable publication is independent of the runtime architecture policy.
    const hostPins: Record<string, string> = {};
    for (const target of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
      const source = join(root, "dist/docker-host-build", target);
      await mkdir(source, { recursive: true });
      const host = join(source, "armada-docker-host");
      const compiledHost = Bun.spawnSync(
        [
          process.execPath,
          "build",
          join(root, "packages/docker-host/src/main.ts"),
          "--compile",
          `--target=bun-${target}`,
          `--outfile=${host}`,
        ],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (compiledHost.exitCode !== 0) throw Error(`Host build failed: ${target}`);
      if (target === "darwin-x64") {
        const command = process.platform === "darwin" ? ["codesign", "--force", "--sign", "-"] : ["rcodesign", "sign"];
        const signed = Bun.spawnSync([...command, host], { stdout: "inherit", stderr: "inherit" });
        if (signed.exitCode !== 0) throw Error(`Intel macOS host signing failed: ${signed.exitCode}`);
      }
      const hostDigest = createHash("sha256")
        .update(await Bun.file(host).bytes())
        .digest("hex");
      await mkdir(destination, { recursive: true });
      await copyFile(host, join(destination, hostDigest));
      await chmod(join(destination, hostDigest), 0o444);
      hostPins[target.replace(/^linux-/, "")] = hostDigest;
    }
    await Bun.write(join(destination, "docker-host.json"), JSON.stringify(hostPins));
  }
  await chmod(destination, 0o555);
}

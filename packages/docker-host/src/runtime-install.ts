import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  installRuntimeArtifact,
  type RuntimeArtifact,
  readVerifiedArtifact,
} from "../../agent-runtime/src/artifact-cache.ts";
import type { createDockerMachineExecutor, DockerMachineRequest } from "../../core/src/docker-machine.ts";
import { SHARED_ARTIFACT_CACHE_PATH } from "../../core/src/shared-artifact-cache.ts";
import { publishSharedArtifact, type SharedArtifactWarm } from "./artifact-cache.ts";

type Machine = Pick<ReturnType<typeof createDockerMachineExecutor>, "installRuntime">;

const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;

function validServerOrigin(serverUrl: string) {
  const server = new URL(serverUrl);
  if (
    server.protocol !== "https:" ||
    server.username ||
    server.password ||
    server.pathname !== "/" ||
    server.search ||
    server.hash
  )
    throw new Error("Invalid runtime artifact server");
  return server.origin;
}

function validRuntimeArtifact(artifact: RuntimeArtifact) {
  return (
    SHA256_HEX.test(artifact.sha256) &&
    Number.isSafeInteger(artifact.bytes) &&
    artifact.bytes > 0 &&
    artifact.bytes <= MAX_ARTIFACT_BYTES
  );
}

function asUint8Array(bytes: Uint8Array) {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function readVerifiedRuntimeBytes(
  input: { serverUrl: string; cacheDir: string; artifact: RuntimeArtifact },
  request: typeof fetch,
) {
  const origin = validServerOrigin(input.serverUrl);
  if (!isAbsolute(input.cacheDir) || !validRuntimeArtifact(input.artifact)) throw new Error("Invalid runtime artifact");
  await mkdir(input.cacheDir, { recursive: true, mode: 0o700 });
  const directory = await lstat(input.cacheDir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.mode & 0o077)
    throw new Error("Runtime cache directory is not private");
  const target = join(input.cacheDir, input.artifact.sha256);
  const cached = await readVerifiedArtifact(input.cacheDir, input.artifact);
  if (cached) return asUint8Array(cached);
  const path = await installRuntimeArtifact(
    { serverUrl: origin, cacheDir: input.cacheDir, artifact: input.artifact },
    request,
  );
  const downloaded = await readVerifiedArtifact(input.cacheDir, input.artifact);
  if (!downloaded || path !== target) throw new Error("Runtime artifact verification failed");
  return asUint8Array(downloaded);
}

export function dockerRuntimeInstaller(machine: Machine, request: typeof fetch = fetch) {
  return async (input: {
    machine: DockerMachineRequest;
    serverUrl: string;
    cacheDir: string;
    artifact: RuntimeArtifact;
  }) => {
    try {
      const bytes = await readVerifiedRuntimeBytes(input, request);
      await machine.installRuntime(input.machine, bytes);
    } catch {
      throw new Error("Docker runtime installation failed");
    }
  };
}

const VERIFY_MOUNTED_RUNTIME =
  '[ "$#" -eq 1 ] || { [ -f "$1" ] && [ ! -L "$1" ] && [ -x "$1" ] && printf "%s  %s\\n" "$2" "$1" | sha256sum -c --status; } || exit 1; ';
const START_RUNTIME =
  VERIFY_MOUNTED_RUNTIME +
  '[ "$(command -v printf)" = printf ] || exit 1; payload=$(cat) || exit 1; (trap "" HUP; command printf "%s" "$payload" | "$1" dialout >/dev/null 2>&1) </dev/null >/dev/null 2>&1 &';

function startSharedWarm(warm: SharedArtifactWarm | undefined, runtime: string, mount?: string) {
  if (!warm) return;
  try {
    void Promise.resolve(warm(runtime, mount)).catch(() => {});
  } catch {}
}

export function dockerRuntimeStarter(
  machine: Machine & Pick<ReturnType<typeof createDockerMachineExecutor>, "bootstrap" | "prepareSharedRuntime">,
  options: {
    serverUrl: string;
    cacheDir: string;
    warmSharedArtifacts?: SharedArtifactWarm;
  },
  request: typeof fetch = fetch,
) {
  const install = dockerRuntimeInstaller(machine, request);
  return async (
    target: DockerMachineRequest,
    bootstrap: import("../../core/src/docker-host-job.ts").BootstrapDescriptor,
  ) => {
    try {
      const origin = validServerOrigin(options.serverUrl);
      if (
        bootstrap.serverUrl !== origin ||
        !/^armada_enrol_[a-f0-9]{64}$/.test(bootstrap.enrolmentToken) ||
        !isAbsolute(options.cacheDir) ||
        !validRuntimeArtifact(bootstrap.artifact)
      )
        throw new Error("Invalid runtime bootstrap");
      const warm = options.warmSharedArtifacts;
      const runtime = bootstrap.artifact.sha256;
      const launch = async (mount?: string) => {
        const input = { serverUrl: origin, cacheDir: options.cacheDir, artifact: bootstrap.artifact };
        const shared = await machine.prepareSharedRuntime(target, async (directory) => {
          const verified = await installRuntimeArtifact({ ...input, mode: 0o555 }, request);
          await publishSharedArtifact(verified, directory, input.artifact.sha256);
        });
        const executable = shared
          ? join(SHARED_ARTIFACT_CACHE_PATH, input.artifact.sha256)
          : "/home/user/armada-runtime";
        if (!shared) await install({ ...input, machine: target });
        await machine.bootstrap(target, {
          command: [
            "/bin/sh",
            "-c",
            START_RUNTIME,
            "armada-runtime-start",
            executable,
            ...(shared ? [input.artifact.sha256] : []),
          ],
          stdin: JSON.stringify({ serverUrl: origin, enrolmentToken: bootstrap.enrolmentToken }),
        });
        startSharedWarm(warm, runtime, mount);
      };
      await (warm?.usingRuntime ? warm.usingRuntime(runtime, launch, target) : launch());
    } catch {
      throw new Error("Docker runtime bootstrap failed");
    }
  };
}

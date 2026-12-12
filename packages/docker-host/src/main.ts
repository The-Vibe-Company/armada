#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { requireDockerDiskSpace } from "../../core/src/docker-disk-policy.ts";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { DOCKER_HOST_PROTOCOL, DOCKER_HOST_PROTOCOL_HEADER } from "../../core/src/docker-host-protocol.ts";
import { createDockerMachineExecutor } from "../../core/src/docker-machine.ts";
import {
  type DockerSandboxLimits,
  dockerHostResources,
  dockerResourceLimits,
} from "../../core/src/docker-resources.ts";
import { VERSION } from "../../core/src/version.ts";
import { sharedArtifactDirectory, sharedArtifactWarmer, warmCachedRuntimeArtifacts } from "./artifact-cache.ts";
import { createAvailabilitySampler } from "./availability.ts";
import {
  createExpiryOutputSweep,
  createPhysicalExpirySweep,
  register,
  runJobs,
  serverOrigin,
  validToken,
} from "./daemon.ts";
import { dockerDiskFreeBytes, stoppedSandboxBytes, withDiskFloor } from "./disk.ts";
import {
  dockerCli,
  dockerEngineEndpoint,
  dockerProxyEnv,
  fileStore,
  hostFailureDetails,
  httpApi,
  observeRetainedStop,
  readDockerOutputArchive,
} from "./host.ts";
import { cleanupOfficialImages, cleanupSnapshotBuilders, cleanupSnapshotImages } from "./image-retention.ts";
import { dockerRuntimeStarter } from "./runtime-install.ts";
import {
  createManagedUpdater,
  installService,
  inventory,
  notifyServiceReady,
  removeInstallation,
  servicePreflight,
  stateDirectory,
  stopService,
  uninstallPreflight,
  upgradeService,
  validateInstallation,
} from "./service.ts";

const RESTART_AFTER_UPDATE = 75;

const usage = `Usage:
  armada-docker-host register --server https://ARMADA_ORIGIN --state-dir /absolute/private/directory
  armada-docker-host run --state-dir /absolute/private/directory
  armada-docker-host install --server https://ARMADA_ORIGIN
  armada-docker-host reuse-registration --server https://ARMADA_ORIGIN
  armada-docker-host upgrade --server https://ARMADA_ORIGIN
  armada-docker-host status
  armada-docker-host uninstall
  Managed commands accept --instance SHA256_SERVER_ORIGIN for independent installations.
  armada-docker-host --help

Machine-only Docker host agent. Registration reads a one-use token from stdin;
never pass a token as an argument. State is private; Docker access is required.
Install needs Docker access plus Linux systemd user services with permission to enable
linger, or a logged-in macOS user session with launchd.
Uninstall drains host sandboxes through Armada before revoking and removing its own files.
Use --help or -h after any command for this usage. Stop the daemon with SIGTERM.`;

async function main(args: string[]) {
  if (
    args.length === 0 ||
    (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) ||
    (args.length === 2 &&
      ["register", "run", "install", "upgrade", "reuse-registration", "status", "uninstall"].includes(args[0] ?? "") &&
      ["--help", "-h"].includes(args[1] ?? ""))
  ) {
    console.log(usage);
    return;
  }
  if (args.length === 1 && args[0] === "--version") {
    console.log(VERSION);
    return;
  }
  const [command, ...flags] = args;
  const options = new Map<string, string>();
  for (let i = 0; i < flags.length; i += 2) {
    const key = flags[i];
    const value = flags[i + 1];
    if (!key || !value || !["--server", "--state-dir", "--instance"].includes(key) || options.has(key))
      throw new Error("Invalid arguments");
    options.set(key, value);
  }
  if (
    !command ||
    !["register", "run", "install", "upgrade", "reuse-registration", "status", "uninstall", "recover-update"].includes(
      command,
    )
  )
    throw new Error("Invalid arguments");
  const managed = ["install", "upgrade", "reuse-registration", "status", "uninstall"].includes(command);
  if (
    (managed && options.has("--state-dir")) ||
    (!managed && options.has("--instance")) ||
    (!managed && !options.has("--state-dir")) ||
    ["register", "install", "upgrade", "reuse-registration"].includes(command) !== options.has("--server")
  )
    throw new Error("Invalid arguments");
  const instance = options.get("--instance");
  if (
    instance &&
    options.has("--server") &&
    instance !==
      createHash("sha256")
        .update(serverOrigin(options.get("--server") ?? ""))
        .digest("hex")
  )
    throw new Error("Docker host instance does not match the server origin.");
  const directory = managed ? stateDirectory(undefined, instance) : (options.get("--state-dir") ?? "");
  const store = await fileStore(directory);
  if (command === "status") {
    if (!(await store.exists())) {
      console.log(JSON.stringify({ registered: false, connected: false, version: VERSION }));
      return;
    }
    const state = await store.load();
    const local = await inventory(state);
    const elapsed = state.lastPollAt ? Date.now() - Date.parse(state.lastPollAt) : Number.POSITIVE_INFINITY;
    console.log(
      JSON.stringify({
        registered: true,
        connected: elapsed >= 0 && elapsed < 60_000,
        hostId: state.hostId,
        server: state.server,
        version: VERSION,
        lastPollAt: state.lastPollAt ?? null,
        runningSandboxes: local.running,
      }),
    );
    return;
  }
  if (command === "upgrade") {
    const upgraded = await upgradeService(store, options.get("--server") ?? "", undefined, instance);
    console.log(
      upgraded
        ? "Upgraded Armada Docker host binary; registration, workloads and user service preserved."
        : "Installed Armada Docker host binary already matches the server pin.",
    );
    return;
  }
  if (command === "reuse-registration") {
    const state = await store.load();
    if (state.server !== serverOrigin(options.get("--server") ?? ""))
      throw new Error("Registration server does not match the existing host; registration and new token preserved.");
    const token = (await Bun.stdin.text()).trim();
    if (!validToken(token))
      throw new Error("Invalid one-use registration token; pipe it on stdin, never as an argument.");
    const identity = await httpApi().reuseRegistration(state, token);
    console.log(
      `This machine is already registered under its existing name: ${JSON.stringify(identity.name ?? identity.hostId)} (${identity.hostId}).`,
    );
    console.log("The unused registration ticket was canceled; its token was not exchanged for a machine credential.");
    return;
  }
  if (command === "install") await servicePreflight(instance);
  if (command === "uninstall") {
    const state = await store.load();
    await validateInstallation(state, undefined, instance);
    const deadline = Date.now() + 10 * 60_000;
    const api = httpApi();
    while (!(await api.unregister(state))) {
      if (Date.now() >= deadline)
        throw new Error(
          "Host drain remains pending; service and private state preserved. Retry uninstall to reconcile.",
        );
      await Bun.sleep(Math.min(20_000, Math.max(1, deadline - Date.now())));
    }
    await uninstallPreflight(await store.load(), instance);
    await stopService(instance);
    const unlock = await store.lock();
    try {
      await uninstallPreflight(await store.load(), instance);
    } finally {
      await unlock();
    }
    await removeInstallation(instance);
    console.log("Uninstalled Armada Docker host. Shared images, other workloads and linger settings preserved.");
    return;
  }
  const lockLost = new AbortController();
  const unlock = await store.lock((error) => lockLost.abort(error));
  let released = false;
  const release = async () => {
    if (!released) {
      await unlock();
      released = true;
    }
  };
  try {
    const updater = createManagedUpdater(directory, command === "recover-update");
    if (command === "recover-update") {
      if (!updater) throw new Error("Docker host recovery is restricted to the managed previous binary.");
      await updater.beforeStart(await store.load());
      return;
    }
    const failed = (phase: string, error: unknown) => {
      console.error("Docker host maintenance failed.", { phase, ...hostFailureDetails(error) });
    };
    if (command === "register" || command === "install") {
      if (await store.exists()) throw new Error("Host already registered");
      const token = (await Bun.stdin.text()).trim();
      await register(store, httpApi(), options.get("--server") ?? "", token);
      if (command === "install") {
        await release();
        await installService(await store.load(), instance);
      }
      return;
    }
    const endpoint = await dockerEngineEndpoint(dockerCli);
    const engine = createDockerEngineClient(endpoint);
    process.env.DOCKER_HOST = endpoint;
    delete process.env.DOCKER_CONTEXT;
    const sampleDisk = () =>
      dockerDiskFreeBytes(engine, endpoint.slice("unix://".length), directory, (error) => failed("disk_free", error));
    const api = httpApi(
      fetch,
      createAvailabilitySampler(engine, (error) => failed("availability", error)),
      sampleDisk,
      async (state) => {
        const bytes = await stoppedSandboxBytes(engine, state);
        if (bytes === null) failed("stopped_usage", new Error("Stopped usage unavailable"));
        return bytes;
      },
      {
        engine,
        failed(phase, error) {
          console.error("Docker host container inventory report failed.", {
            phase,
            ...hostFailureDetails(error),
          });
        },
      },
      failed,
    );
    const state = await store.load();
    let limits = dockerResourceLimits(dockerHostResources());
    const sharedArtifacts = await sharedArtifactDirectory(directory);
    const runtimeCacheDir = join(directory, "runtime-cache");
    const warmSharedArtifacts = sharedArtifacts
      ? sharedArtifactWarmer({
          serverUrl: state.server,
          privateDir: join(directory, "artifact-cache-private"),
          sharedDir: sharedArtifacts.dir,
        })
      : undefined;
    const machineOptions = {
      installationId: state.installationId,
      hostId: state.hostId,
      cli: dockerCli,
      engine,
      proxyEnv: () => dockerProxyEnv(endpoint),
      readArchive: readDockerOutputArchive,
      now: Date.now,
      limits: () => limits,
      async beforeRestoreAllocation() {
        requireDockerDiskSpace(await sampleDisk());
      },
      ...(sharedArtifacts ? { sharedArtifacts } : {}),
    };
    let imageCleanup: Promise<void> | undefined;
    const cleanupImages = () =>
      (imageCleanup ??= cleanupOfficialImages(engine)
        .catch((error) => failed("image_cleanup", error))
        .finally(() => {
          imageCleanup = undefined;
        }));
    let snapshotCleanup: Promise<void> | undefined;
    const collectSnapshots = () =>
      (snapshotCleanup ??= cleanupSnapshotImages(
        engine,
        state.installationId,
        state.hostId,
        async (candidates) => {
          const response = await fetch(`${serverOrigin(state.server)}/api/docker-host/collect-snapshot-images`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(8000),
            headers: {
              authorization: `Bearer ${state.hostToken}`,
              "content-type": "application/json",
              [DOCKER_HOST_PROTOCOL_HEADER]: String(DOCKER_HOST_PROTOCOL),
            },
            body: JSON.stringify({ installationId: state.installationId, candidates }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 404) return new Set<string>();
            throw Error("Snapshot image authorization unavailable");
          }
          const { ids } = (await response.json()) as { ids: unknown };
          if (!Array.isArray(ids)) throw Error("Invalid snapshot image authorization");
          return new Set<string>(ids);
        },
        () => shutdown.signal.aborted || updating,
      )
        .catch((error) => failed("snapshot_image_cleanup", error))
        .finally(() => {
          snapshotCleanup = undefined;
        }));
    const executor = createDockerMachineExecutor(machineOptions);
    const runtime = withDiskFloor(
      {
        ...executor,
        isRetainedStop: (request) => observeRetainedStop(machineOptions, request),
        diskFreeBytes: sampleDisk,
        cleanupImages,
        configureLimits(next: DockerSandboxLimits | undefined) {
          if (next && next.pids !== 4096) throw new Error("Invalid process policy");
          limits = dockerResourceLimits(dockerHostResources(), next);
        },
        startRuntime: dockerRuntimeStarter(executor, {
          serverUrl: state.server,
          cacheDir: runtimeCacheDir,
          ...(warmSharedArtifacts ? { warmSharedArtifacts } : {}),
        }),
      },
      sampleDisk,
    );
    if (process.env.ARMADA_DOCKER_RETENTION_SECONDS !== undefined && !state.retentionPolicyFromServer) {
      const seconds = Number(process.env.ARMADA_DOCKER_RETENTION_SECONDS);
      if (!/^\d+$/.test(process.env.ARMADA_DOCKER_RETENTION_SECONDS) || !Number.isSafeInteger(seconds))
        throw new Error("Invalid ARMADA_DOCKER_RETENTION_SECONDS");
      const previous = state.retentionSeconds ?? 86400;
      for (const entry of state.retention ?? []) if (!entry.deleted) entry.deadline += (seconds - previous) * 1000;
      state.retentionSeconds = seconds;
      await store.save(state);
    }
    let notified = false;
    await updater?.checkStartup(state, async () => {
      if (
        (await dockerCli.run(["info"])).exitCode !== 0 ||
        !Object.hasOwn(await api.poll(state, { updateHealth: true }), "job")
      )
        throw new Error("Updated Docker host did not pass startup health checks.");
      await notifyServiceReady(true);
      notified = true;
    });
    if (updater && !notified) await notifyServiceReady();
    try {
      await cleanupSnapshotBuilders(dockerCli, state.installationId);
    } catch (error) {
      failed("builder_cleanup", error);
    }
    if (warmSharedArtifacts) void warmCachedRuntimeArtifacts(runtimeCacheDir, warmSharedArtifacts);
    const shutdown = new AbortController();
    let updating = false;
    const stop = () => {
      shutdown.abort();
      void api.stopInventory();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (lockLost.signal.aborted) stop();
    else lockLost.signal.addEventListener("abort", stop, { once: true });
    const expiry = createPhysicalExpirySweep(store, runtime);
    const outputs = createExpiryOutputSweep(store, api.retainedOutputs, executor.readExpiredOutputs);
    const scans = new Set<Promise<void>>();
    const sweep = () => {
      outputs.sweep();
      const scan = expiry
        .sweep()
        .catch(() => {
          console.error("Docker host physical expiry sweep failed; retrying independently.");
        })
        .finally(() => scans.delete(scan));
      scans.add(scan);
    };
    sweep();
    const expiryTimer = setInterval(sweep, 10_000);
    try {
      let nextImageCleanup = 0;
      const jobs = { ...runtime, stopIfExpired: expiry.stopIfExpired };
      await runJobs(store, api, jobs, {
        stopping: () => shutdown.signal.aborted || updating,
        pollSignal: shutdown.signal,
        async update(state, target) {
          try {
            if (!shutdown.signal.aborted && (await updater?.stage(state, target))) updating = !shutdown.signal.aborted;
          } catch {
            console.error("Docker host self-update staging failed.");
          }
          return updating;
        },
        updateResult: updater?.result,
        sleep: (ms) => delay(ms, undefined, { signal: shutdown.signal }).catch(() => {}),
        async beforeTick() {
          if (Date.now() < nextImageCleanup) return;
          nextImageCleanup = Date.now() + 60 * 60_000;
          void cleanupImages();
          void collectSnapshots();
        },
        failed(what, phase, error) {
          console.error(
            what === "tick"
              ? "Docker host iteration failed; local TTL sweep continues. If membership was removed or the host revoked, ask an organization admin to request cleanup; preserve daemon state until cleanup is confirmed."
              : "Docker host job could not be completed or reported; it is retried from its durable receipt.",
            { phase, ...hostFailureDetails(error) },
          );
        },
      });
    } finally {
      clearInterval(expiryTimer);
      expiry.close();
      await Promise.all(scans);
      await Promise.all([expiry.drain(), outputs.drain(), api.stopInventory(), imageCleanup, snapshotCleanup]);
    }
    lockLost.signal.throwIfAborted();
    if (updating && !shutdown.signal.aborted && (await updater?.swap())) {
      await release();
      process.exit(RESTART_AFTER_UPDATE);
    }
  } finally {
    await release();
  }
}
if (import.meta.main)
  main(process.argv.slice(2)).catch((error: unknown) => {
    const safe =
      error instanceof Error && !(error instanceof SyntaxError) && !(error instanceof TypeError) && !("code" in error);
    console.error(
      safe
        ? error.message
        : "Docker host command failed. Inspect service permissions and registration without printing private state.",
    );
    process.exitCode = 1;
  });

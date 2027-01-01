import { expect, test } from "bun:test";
import { DEFAULT_DURABLE_STATE_DIR } from "@armada/core/durable-agents";
import { capabilities, type MachineIdentity, SHARED_ARTIFACT_CACHE_PATH } from "@armada/core/server";
import { modalAllocationIntent } from "@armada/provider-modal";
import { ModalClient, NotFoundError, Volume } from "modal";
import { type MachineConformanceFixture, testMachineConformance } from "../../core/test-support/machine-conformance.ts";
import { createModalMachine, type ModalMachineJournal, type ModalMachineOptions } from "../src/machine.ts";

type Entry = NonNullable<Awaited<ReturnType<ModalMachineJournal["read"]>>>;
type SDK = ModalMachineOptions["client"];
type CreateParams = NonNullable<Parameters<SDK["sandboxes"]["create"]>[2]>;
type Scope = Parameters<MachineConformanceFixture["adapter"]>[0];

function fixture(entries = new Map<string, Entry>()) {
  const images = new Map<string, string>([["source", ""]]);
  const allocations = new Map<
    string,
    {
      id: string;
      bindingId: string;
      tags: Record<string, string>;
      name: string;
      created: number;
      exited: boolean;
      workspace: string;
      runtime: string | undefined;
    }
  >();
  const get = (id: string) => {
    const machine = allocations.get(id);
    if (!machine) throw new NotFoundError("Machine missing");
    return machine;
  };

  return {
    adapter({ deploymentId, bindingId }: Scope, fault = () => {}) {
      function handle(machine: ReturnType<typeof get>) {
        return {
          sandboxId: machine.id,
          async getTags() {
            return machine.tags;
          },
          async poll() {
            return machine.exited ? 0 : null;
          },
          async snapshotFilesystem({ ttlMs }: { ttlMs: null }) {
            if (ttlMs !== null) throw new Error("Retained image must not expire");
            const imageId = `snapshot-${images.size}`;
            images.set(imageId, machine.workspace);
            return { imageId };
          },
          async terminate() {
            machine.exited = true;
            fault("termination response");
          },
          async exec(argv: string[]) {
            fault("bootstrap dispatch");
            if (machine.exited) throw new Error("Machine exited");
            let binding: string | undefined;
            return {
              stdin: {
                async writeText(text: string) {
                  binding = JSON.parse(text).enrolmentToken;
                },
                async close() {
                  if (!binding || !argv.at(-1)?.includes("stdio:['pipe','ignore','ignore',9]"))
                    throw new Error("Missing stdin ticket or inherited lock");
                  machine.runtime ??= binding;
                },
              },
              async wait() {
                fault("bootstrap response");
                return 0;
              },
            };
          },
        };
      }
      const client = {
        apps: {
          async fromName() {
            return { appId: bindingId };
          },
        },
        images: {
          async fromId(imageId: string) {
            if (!images.has(imageId)) throw new NotFoundError("Image missing");
            return { imageId };
          },
          async delete(imageId: string) {
            if (!images.delete(imageId)) throw new NotFoundError("Image missing");
          },
        },
        sandboxes: {
          async experimentalCreate(_app: unknown, image: { imageId: string }, params: CreateParams) {
            const created = allocations.size + 1;
            const machine = {
              id: `physical-${created}`,
              bindingId,
              tags: params.tags ?? {},
              name: params.name ?? "",
              created,
              exited: false,
              workspace: images.get(image.imageId) ?? "",
              runtime: undefined as string | undefined,
            };
            allocations.set(machine.id, machine);
            fault(
              deploymentId === "deployment-a" && machine.tags.armada_generation === "2"
                ? "restore response"
                : "create response",
            );
            return handle(machine);
          },
          async fromName(_app: string, name: string) {
            const machine = Array.from(allocations.values()).find(
              (row) => row.bindingId === bindingId && row.name === name,
            );
            if (!machine) throw new NotFoundError("Name missing");
            return handle(machine);
          },
          async fromId(id: string) {
            return handle(get(id));
          },
        },
        cpClient: {
          async sandboxListV2({ appId, beforeTimestamp = Infinity }: { appId: string; beforeTimestamp?: number }) {
            const sandboxes = Array.from(allocations.values())
              .filter((row) => row.bindingId === appId && !row.exited && row.created < beforeTimestamp)
              .sort((a, b) => b.created - a.created)
              .slice(0, 1)
              .map((row) => ({
                id: row.id,
                appId,
                createdAt: row.created,
                tags: Object.entries(row.tags).map(([tagName, tagValue]) => ({ tagName, tagValue })),
              }));
            return { sandboxes };
          },
        },
      } as unknown as ModalClient;

      return createModalMachine({
        client,
        appName: "app",
        binding: { appId: bindingId, workspace: bindingId, environment: "test" },
        deploymentId,
        journal: {
          async read(key) {
            return entries.get(key);
          },
          async compareAndSet(key, revision, next) {
            if (entries.get(key)?.revision !== revision) return false;
            entries.set(key, next);
            if (next.phase === "stopping" && next.recoveryImageId) fault("retention receipt");
            if (next.phase === "deleted") fault("delete receipt");
            return true;
          },
        },
        async resolveRuntimeTicket({ bindingRef, machineId }) {
          if (get(machineId).runtime) return null;
          return {
            serverUrl: "https://armada.invalid",
            artifact: { sha256: "a".repeat(64), bytes: 1 },
            cacheDir: "/home/user/runtime-cache",
            enrolmentToken: `armada_enrol_${(bindingRef === "replacement-binding" ? "c" : "b").repeat(64)}`,
          };
        },
        async prepareCheckpoint() {
          fault("before snapshot intent");
        },
      });
    },
    liveMachines() {
      return Array.from(allocations.values())
        .filter((row) => !row.exited)
        .map((row) => ({
          machineId: row.id,
          bindingId: row.bindingId,
          deploymentId: row.tags.armada_deployment ?? "",
          sandboxId: row.tags.armada_sandbox ?? "",
          generation: Number(row.tags.armada_generation),
          createdAt: new Date(row.created * 1000),
        }));
    },
    committedRetention(scope, incarnation) {
      const machine = Array.from(allocations.values()).find(
        (row) =>
          row.bindingId === scope.bindingId &&
          row.tags.armada_deployment === scope.deploymentId &&
          row.tags.armada_sandbox === incarnation.sandboxId &&
          Number(row.tags.armada_generation) === incarnation.generation,
      );
      const entry = Array.from(entries.values()).find((row) => row.machineId === machine?.id);
      return entry?.recoveryImageId
        ? {
            sandboxId: incarnation.sandboxId,
            generation: incarnation.generation,
            kind: "image",
            ref: entry.recoveryImageId,
          }
        : undefined;
    },
    runtimeBindings(machine: MachineIdentity) {
      const token = get(machine.machineId).runtime;
      return token ? [token.endsWith("c") ? "replacement-binding" : "runtime-binding"] : [];
    },
    writeWorkspace(machine, content) {
      get(machine.machineId).workspace = content;
    },
    readWorkspace(machine) {
      return get(machine.machineId).workspace;
    },
  } satisfies MachineConformanceFixture;
}

testMachineConformance("Modal machine", {
  capabilities: capabilities("modal"),
  inventory: true,
  fixture,
  lostCreateResponseStep: "create response",
  faultSteps: {
    create: ["create response"],
    bootstrap: ["bootstrap dispatch", "bootstrap response"],
    stop: ["before snapshot intent", "retention receipt", "termination response"],
    resume: ["restore response"],
    delete: ["termination response", "delete receipt"],
  },
});

test("Modal journals the original create and snapshot resume intents", async () => {
  const entries = new Map<string, Entry>();
  const machine = fixture(entries).adapter({ deploymentId: "deployment-a", bindingId: "binding-a" });
  const plan = { size: "medium" as const, computeTtlSeconds: 900 };
  const request = { sandboxId: "sandbox", generation: 1, source: { kind: "image" as const, ref: "source" }, ...plan };
  const created = await machine.create(request);
  const predecessor = await machine.stop({ ...created, retain: true });
  if (!predecessor) throw new Error("Expected retained image");
  await machine.resume({ sandboxId: request.sandboxId, generation: 2, predecessor, ...plan });
  const createIntent = "9c2ca3644bd98af05c450d688de5f92acb64c7f94c0c36bf0f628e66148d95d8";
  const resumeIntent = "04795d2447542b89fd1638e6aec0d73f91af7649f93871371efcba1360b16ffb";
  expect(Array.from(entries.values(), (entry) => entry.intent)).toEqual([createIntent, resumeIntent]);
  expect(modalAllocationIntent("create", request)).toBe(createIntent);
  expect(modalAllocationIntent("resume", { ...plan, source: { kind: "snapshot", ref: predecessor.ref } })).toBe(
    resumeIntent,
  );
});

for (const recovery of ["bootstrap", "delete"] as const) {
  test(`Modal can ${recovery} an observed allocation after the create response is lost`, async () => {
    const world = fixture();
    const scope = { deploymentId: "deployment-a", bindingId: "binding-a" };
    const incarnation = { sandboxId: "interrupted-launch", generation: 1 };
    const interrupted = world.adapter(scope, (step) => {
      if (step === "create response") throw new Error("create response lost");
    });
    await expect(
      interrupted.create({
        ...incarnation,
        source: { kind: "image", ref: "source" },
        size: null,
        computeTtlSeconds: 600,
      }),
    ).rejects.toThrow("create response lost");

    const successor = world.adapter(scope);
    const observed = await successor.observe(incarnation);
    if (observed.kind !== "present") throw new Error("Expected the original Modal allocation");
    const { machine } = observed;
    if (recovery === "bootstrap") {
      await successor.bootstrap({ ...machine, bindingRef: "runtime-binding" });
      expect(world.runtimeBindings(machine)).toEqual(["runtime-binding"]);
      expect(world.liveMachines().map(({ machineId }) => machineId)).toEqual([machine.machineId]);
    } else {
      await successor.delete({ ...machine, scope: "physical-only" });
      expect(await successor.observe(machine)).toEqual({ kind: "absent", receipt: { operation: "delete" } });
      expect(world.liveMachines()).toEqual([]);
    }
  });
}

test("Modal Machine recovers a lost create reply with the SDK profile set to V1", async () => {
  type CreateV2 = Parameters<ModalClient["cpClient"]["sandboxCreateV2"]>[0];
  type GetByNameV2 = Parameters<ModalClient["cpClient"]["sandboxGetFromNameV2"]>[0];
  let v2: CreateV2 | undefined;
  let allocations = 0;
  const machineId = "sbv2-allocation";
  const loseReply = () => {
    allocations++;
    throw new Error("Lost create reply");
  };
  const sdk = new ModalClient({
    tokenId: "test",
    tokenSecret: "test",
    cpClient: {
      sandboxCreate: async () => loseReply(),
      async sandboxCreateV2(request: CreateV2) {
        v2 = request;
        loseReply();
      },
      async sandboxGetFromNameV2({ sandboxName, includeTerminated }: GetByNameV2) {
        if (!includeTerminated || !v2 || sandboxName !== v2.definition?.name)
          throw new Error("V2 allocation is unavailable by name");
        return { sandboxId: machineId };
      },
      async sandboxTagsGetV2() {
        return { tags: v2?.tags ?? [] };
      },
      async sandboxWaitV2() {
        return {};
      },
    } as unknown as ModalClient["cpClient"],
  });
  sdk.profile.sandboxV2 = false;
  const entries = new Map<string, Entry>();
  const adapter = () =>
    createModalMachine({
      client: {
        ...sdk,
        apps: { fromName: async () => ({ appId: "app-id" }) } as unknown as SDK["apps"],
        images: { fromId: async () => ({ imageId: "source", async build() {} }) } as unknown as SDK["images"],
        volumes: {
          fromName: async () => {
            throw new NotFoundError("Volume missing");
          },
        } as unknown as ModalClient["volumes"],
      },
      appName: "app",
      binding: { appId: "app-id", workspace: "workspace", environment: "test" },
      deploymentId: "deployment",
      journal: {
        async read(key) {
          return entries.get(key);
        },
        async compareAndSet(key, revision, next) {
          if (entries.get(key)?.revision !== revision) return false;
          entries.set(key, next);
          return true;
        },
      },
      resolveRuntimeTicket: async () => null,
      prepareCheckpoint: async () => {},
    });
  const incarnation = { sandboxId: "sandbox", generation: 1 };
  const request = {
    ...incarnation,
    source: { kind: "image" as const, ref: "source" },
    size: null,
    computeTtlSeconds: 60,
  };
  try {
    await expect(adapter().create(request)).rejects.toThrow("Lost create reply");
    const successor = adapter();
    const identity = { ...incarnation, machineId };
    expect(await successor.observe(incarnation)).toMatchObject({ kind: "present", machine: identity });
    expect(await successor.create(request)).toEqual(identity);
    expect(allocations).toBe(1);
  } finally {
    sdk.close();
  }
});

function createDirectMachineHarness(options: {
  volumeLookup?: (name: string, params?: { environment?: string; createIfMissing?: boolean }) => Promise<Volume>;
  volumeDelete?: NonNullable<SDK["volumes"]>["delete"];
  onLookup?: (kind: "app" | "image" | "volume") => Promise<void>;
  onTerminate?: (params?: { wait?: boolean }) => void;
  failBootstrapOnce?: boolean;
}) {
  const entries = new Map<string, Entry>();
  const counts = {
    appFromName: 0,
    imageFromId: 0,
    volumeFromName: 0,
    sandboxFromId: 0,
    getTags: 0,
    exec: 0,
    snapshot: 0,
  };
  const createParams: CreateParams[] = [];
  const execCommands: string[][] = [];
  let tags: Record<string, string> = {};
  let exited = false;
  let failBootstrap = options.failBootstrapOnce ?? false;

  const sandbox = {
    sandboxId: "sb-direct-1",
    getTags: async () => {
      counts.getTags++;
      return tags;
    },
    poll: async () => (exited ? 0 : null),
    terminate: async (params?: { wait?: boolean }) => {
      exited = true;
      options.onTerminate?.(params);
    },
    snapshotFilesystem: async () => {
      counts.snapshot++;
      throw new Error("Unexpected snapshot");
    },
    exec: async (command: string[]) => {
      counts.exec++;
      execCommands.push(command);
      if (failBootstrap) {
        failBootstrap = false;
        throw new Error("Transient bootstrap exec failure");
      }
      return {
        stdin: { writeText: async () => {}, close: async () => {} },
        wait: async () => 0,
      };
    },
  };

  const client = {
    apps: {
      fromName: async (appName: string, params?: { environment?: string; createIfMissing?: boolean }) => {
        counts.appFromName++;
        expect(appName).toBe("app");
        expect(params).toEqual({ environment: "prod", createIfMissing: false });
        await options.onLookup?.("app");
        return { appId: "app-id" };
      },
    },
    images: {
      fromId: async (imageId: string) => {
        counts.imageFromId++;
        await options.onLookup?.("image");
        return { imageId };
      },
      delete: async () => {},
    },
    volumes: {
      delete: options.volumeDelete,
      fromName: async (name: string, params?: { environment?: string; createIfMissing?: boolean }) => {
        counts.volumeFromName++;
        await options.onLookup?.("volume");
        if (options.volumeLookup) return options.volumeLookup(name, params);
        throw new NotFoundError("Volume missing");
      },
    },
    sandboxes: {
      experimentalCreate: async (_app: unknown, _image: unknown, params: CreateParams) => {
        createParams.push(params);
        tags = params.tags ?? {};
        return sandbox;
      },
      fromName: async () => sandbox,
      fromId: async () => {
        counts.sandboxFromId++;
        return sandbox;
      },
    },
    cpClient: { sandboxListV2: async () => ({ sandboxes: [] }) },
  } as unknown as SDK;

  const open = () =>
    createModalMachine({
      client,
      appName: "app",
      binding: { appId: "app-id", workspace: "workspace", environment: "prod" },
      deploymentId: "deployment",
      journal: {
        read: async (key) => entries.get(key),
        compareAndSet: async (key, revision, next) => {
          if (entries.get(key)?.revision !== revision) return false;
          entries.set(key, next);
          return true;
        },
      },
      resolveRuntimeTicket: async () => ({
        serverUrl: "https://armada.invalid",
        artifact: { sha256: "a".repeat(64), bytes: 1 },
        cacheDir: "/home/user/runtime-cache",
        enrolmentToken: `armada_enrol_${"b".repeat(64)}`,
      }),
      prepareCheckpoint: async () => {},
    });

  return {
    entries,
    machine: open(),
    open,
    counts,
    createParams,
    execCommands,
    request: {
      sandboxId: "sandbox-1",
      generation: 1,
      source: { kind: "image" as const, ref: "im-source" },
      size: null,
      computeTtlSeconds: 60,
    },
  };
}

test("Modal machine create mounts armada-runtime-artifacts read-only when present and proceeds on NotFoundError", async () => {
  const volume = new Volume("vo_runtime_artifacts");
  const withVolume = createDirectMachineHarness({
    volumeLookup: async (name, params) => {
      expect(name).toBe("armada-runtime-artifacts");
      expect(params).toEqual({ environment: "prod", createIfMissing: false });
      return volume;
    },
  });
  await withVolume.machine.create(withVolume.request);
  expect(withVolume.counts.volumeFromName).toBe(1);
  expect(withVolume.createParams[0]?.volumes).toEqual({
    [SHARED_ARTIFACT_CACHE_PATH]: volume.withMountOptions({ readOnly: true }),
  });

  const withoutVolume = createDirectMachineHarness({
    volumeLookup: async () => {
      throw new NotFoundError("No shared artifact volume");
    },
  });
  await withoutVolume.machine.create(withoutVolume.request);
  expect(withoutVolume.counts.volumeFromName).toBe(1);
  expect(withoutVolume.createParams[0]?.volumes).toBeUndefined();

  const failingVolume = createDirectMachineHarness({
    volumeLookup: async () => {
      throw Object.assign(new Error("Modal volume lookup unavailable"), { name: "TimeoutError" });
    },
  });
  await expect(failingVolume.machine.create(failingVolume.request)).rejects.toThrow("Modal volume lookup unavailable");
});

const durableVolume = { name: "armada-durable-actor-1", mountPath: DEFAULT_DURABLE_STATE_DIR };

test("Modal machine retries actor volume provisioning and mounts it alongside read-only artifacts", async () => {
  const artifacts = new Volume("vo_runtime_artifacts");
  const actorState = new Volume("vo_actor_state");
  let actorLookups = 0;
  const harness = createDirectMachineHarness({
    volumeLookup: async (name, params) => {
      if (name === "armada-runtime-artifacts") {
        expect(params).toEqual({ environment: "prod", createIfMissing: false });
        return artifacts;
      }
      expect(name).toBe(durableVolume.name);
      expect(params).toEqual({ environment: "prod", createIfMissing: true });
      if (++actorLookups === 1) throw new Error("Lost volume provisioning response");
      return actorState;
    },
  });
  const request = { ...harness.request, durableVolume };
  await expect(harness.machine.create(request)).rejects.toThrow("Lost volume provisioning response");
  const intent = "1b117b7e2ac82d202db5801470a3308d93d8947b5b6a4604a6d4568c4e7140d1";
  expect(Array.from(harness.entries.values(), (entry) => entry.intent)).toEqual([intent]);
  expect(modalAllocationIntent("create", request)).toBe(intent);
  const otherMount = { ...durableVolume, mountPath: "/var/lib/other-state" };
  expect(modalAllocationIntent("create", { ...request, durableVolume: otherMount })).not.toBe(intent);
  expect(harness.createParams).toHaveLength(0);

  const successor = harness.open();
  for (const changedVolume of [undefined, { ...durableVolume, name: "armada-durable-other-actor" }, otherMount]) {
    await expect(
      successor.create({ ...harness.request, ...(changedVolume && { durableVolume: changedVolume }) }),
    ).rejects.toMatchObject({ code: "conflict" });
  }
  const created = await successor.create(request);
  expect(await successor.create(request)).toEqual(created);
  expect(actorLookups).toBe(2);
  expect(harness.createParams).toHaveLength(1);
  expect(harness.createParams[0]?.volumes).toEqual({
    [SHARED_ARTIFACT_CACHE_PATH]: artifacts.withMountOptions({ readOnly: true }),
    [DEFAULT_DURABLE_STATE_DIR]: actorState.withMountOptions({ readOnly: false }),
  });
});

test("Modal durable bootstrap passes the journaled custom mount to the root runtime script", async () => {
  const mountPath = "/data/custom-actor-state";
  const actorState = new Volume("vo_actor_state");
  const harness = createDirectMachineHarness({
    volumeLookup: async (name) => {
      if (name === durableVolume.name) return actorState;
      throw new NotFoundError("No shared artifact volume");
    },
  });
  const created = await harness.machine.create({ ...harness.request, durableVolume: { ...durableVolume, mountPath } });
  await harness.open().bootstrap({ ...created, bindingRef: "runtime-binding" });
  expect(harness.execCommands[0]?.at(-1)).toContain(JSON.stringify(mountPath));
});

test("Modal durable hibernation confirms exit without snapshotting and preserves state through compute deletion", async () => {
  const actorState = new Volume("vo_actor_state");
  let terminations = 0;
  const harness = createDirectMachineHarness({
    volumeLookup: async (name) => {
      if (name === durableVolume.name) return actorState;
      throw new NotFoundError("No shared artifact volume");
    },
    volumeDelete: async () => {
      throw new Error("Compute lifecycle attempted to delete durable state");
    },
    onTerminate(params) {
      expect(params).toEqual({ wait: true });
      terminations++;
      throw new Error("Lost termination response");
    },
  });
  const created = await harness.machine.create({ ...harness.request, durableVolume });
  expect(harness.createParams[0]?.volumes).toEqual({ [DEFAULT_DURABLE_STATE_DIR]: actorState });
  const successor = harness.open();
  await expect(successor.stop({ ...created, retain: true })).rejects.toMatchObject({ code: "conflict" });
  expect(terminations).toBe(0);

  const hibernate = { ...created, retain: false };
  await expect(successor.stop(hibernate)).rejects.toThrow("Lost termination response");
  expect(await successor.observe(created)).toMatchObject({ kind: "present", phase: "stopped" });
  expect(await successor.stop(hibernate)).toBeNull();
  expect(await successor.observe(created)).toMatchObject({
    kind: "present",
    phase: "stopped",
    receipt: { operation: "stop", retained: null },
  });
  await successor.delete({ ...created, scope: "physical-and-retained" });
  expect(terminations).toBe(1);
  expect(harness.counts.snapshot).toBe(0);
});

test("Modal durable volume archive treats missing volumes as success and propagates other failures", async () => {
  const volumes = new Set([durableVolume.name, "armada-runtime-artifacts"]);
  const harness = createDirectMachineHarness({
    volumeDelete: async (name, params) => {
      expect(params).toEqual({ environment: "prod" });
      if (name === "armada-durable-unavailable") throw new Error("Volume deletion unavailable");
      if (!volumes.delete(name)) throw new NotFoundError("Volume missing");
    },
  });
  await harness.machine.deleteDurableVolume(durableVolume.name);
  await harness.machine.deleteDurableVolume(durableVolume.name);
  await expect(harness.machine.deleteDurableVolume("armada-runtime-artifacts")).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect([...volumes]).toEqual(["armada-runtime-artifacts"]);
  await expect(harness.machine.deleteDurableVolume("armada-durable-unavailable")).rejects.toThrow(
    "Volume deletion unavailable",
  );
});

test("Modal machine create and bootstrap overlap lookups, reuse verified app and sandbox handles, and invalidate on error or delete", async () => {
  const started: string[] = [];
  let releaseLookups!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLookups = resolve;
  });

  const happy = createDirectMachineHarness({
    onLookup: async (kind) => {
      started.push(kind);
      if (started.length === 3) releaseLookups();
      await gate;
    },
  });
  const created = await happy.machine.create(happy.request);
  expect(started).toEqual(["app", "image", "volume"]);
  await happy.machine.bootstrap({ ...created, bindingRef: "runtime-binding" });
  expect(happy.counts).toMatchObject({ appFromName: 1, sandboxFromId: 0, getTags: 0, exec: 1 });

  await happy.machine.bootstrap({ ...created, bindingRef: "runtime-binding" });
  expect(happy.counts).toMatchObject({ appFromName: 1, sandboxFromId: 1, getTags: 1, exec: 2 });

  await happy.machine.delete({ ...created, scope: "physical-only" });
  expect(happy.counts).toMatchObject({ appFromName: 1, sandboxFromId: 2, getTags: 2 });
  expect(await happy.machine.observe(created)).toEqual({ kind: "absent", receipt: { operation: "delete" } });
  expect(happy.counts.appFromName).toBe(2);

  const retry = createDirectMachineHarness({ failBootstrapOnce: true });
  const retryCreated = await retry.machine.create(retry.request);
  await expect(retry.machine.bootstrap({ ...retryCreated, bindingRef: "runtime-binding" })).rejects.toThrow(
    "Enrolled Modal bootstrap failed",
  );
  expect(retry.counts).toMatchObject({ appFromName: 1, sandboxFromId: 0 });
  await retry.machine.bootstrap({ ...retryCreated, bindingRef: "runtime-binding" });
  expect(retry.counts).toMatchObject({ appFromName: 2, sandboxFromId: 1, getTags: 1, exec: 2 });
});

test("Modal machine observe proves absence for an unbound creating intent only after grace with a verified bound App", async () => {
  const entries = new Map<string, Parameters<ModalMachineJournal["compareAndSet"]>[2]>();
  const journal: ModalMachineJournal = {
    read: async (key) => entries.get(key),
    compareAndSet: async (key, revision, next) => {
      if (entries.get(key)?.revision !== revision) return false;
      entries.set(key, next);
      return true;
    },
  };
  let appOutcome: "ok" | "missing" = "ok";
  let namedOutcome: "not_found" | "timeout" = "not_found";
  const client = {
    apps: {
      fromName: async () => {
        if (appOutcome === "missing") throw new NotFoundError("App missing");
        return { appId: "app-id" };
      },
    },
    images: { fromId: async (imageId: string) => ({ imageId }), delete: async () => {} },
    sandboxes: {
      experimentalCreate: async () => {
        throw Object.assign(new Error("Modal create timed out"), { name: "TimeoutError" });
      },
      fromName: async (_app: string, _name: string, params?: { includeTerminated?: boolean }) => {
        expect(params?.includeTerminated).toBe(true);
        if (namedOutcome === "timeout") throw Object.assign(new Error("Modal unavailable"), { name: "TimeoutError" });
        throw new NotFoundError("Sandbox missing");
      },
      fromId: async () => {
        throw new NotFoundError("Sandbox missing");
      },
    },
    cpClient: { sandboxListV2: async () => ({ sandboxes: [] }) },
  } as unknown as SDK;
  const open = (creatingAbsenceEligible = false) =>
    createModalMachine({
      client,
      appName: "app",
      binding: { appId: "app-id", workspace: "workspace", environment: "prod" },
      deploymentId: "deployment",
      journal,
      resolveRuntimeTicket: async () => null,
      creatingAbsenceEligible,
    });
  const incarnation = { sandboxId: "sandbox-absent", generation: 1 };

  await expect(
    open().create({ ...incarnation, source: { kind: "image", ref: "im-source" }, size: null, computeTtlSeconds: 60 }),
  ).rejects.toThrow("Modal create timed out");
  expect([...entries.values()]).toMatchObject([{ operation: "create", phase: "creating" }]);

  expect(await open(false).observe(incarnation)).toEqual({ kind: "unknown" });

  appOutcome = "missing";
  expect(await open(true).observe(incarnation)).toEqual({ kind: "unknown" });

  appOutcome = "ok";
  namedOutcome = "timeout";
  expect(await open(true).observe(incarnation)).toEqual({ kind: "unknown" });

  namedOutcome = "not_found";
  expect(await open(true).observe(incarnation)).toEqual({ kind: "absent" });
});

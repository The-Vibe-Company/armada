import { expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_DISK_FLOOR_BYTES, DockerDiskFloorError } from "../../core/src/docker-disk-policy.ts";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import type { BootstrapDescriptor } from "../../core/src/docker-host-job.ts";
import { dockerMachineJobId } from "../../core/src/docker-host-job.ts";
import { DOCKER_HOST_PREFER_STARTUP_HEADER } from "../../core/src/docker-host-wire.ts";
import { createDockerMachineExecutor, DockerMachineError } from "../../core/src/docker-machine.ts";
import {
  type DockerHostResources,
  dockerHostResources,
  dockerResourcePolicy,
  GIB,
} from "../../core/src/docker-resources.ts";
import { createAvailabilitySampler } from "../src/availability.ts";
import {
  type Api,
  COMPACTION_BYTES,
  compactReceipts,
  createExpiryOutputSweep,
  createPhysicalExpirySweep,
  type Executor,
  type Job,
  register,
  runJobs,
  type State,
  type Store,
  tick,
  validateLedger,
} from "../src/daemon.ts";
import { withDiskFloor } from "../src/disk.ts";
import { fileStore, hostFailureClass, httpApi, observeRetainedStop, readDockerOutputArchive } from "../src/host.ts";

test("the daemon reports the poll failure class and phase without its message", async () => {
  const { store, api, executor } = fixture();
  const failures: unknown[] = [];
  api.poll = async () => {
    throw new TypeError("private transport detail");
  };
  await runJobs(store, api, executor, {
    stopping: () => failures.length > 0,
    sleep: async () => {
      throw new Error("The loop should stop after reporting the failure");
    },
    failed(kind, phase, error) {
      failures.push({ kind, phase, errorClass: hostFailureClass(error) });
    },
  });
  expect(failures).toEqual([{ kind: "tick", phase: "poll", errorClass: "TypeError" }]);
});

function fail(): never {
  throw new Error("missing receipt");
}

function fixture(operation: "create" | "stop" | "delete" = "create", bootstrap?: BootstrapDescriptor) {
  const job: Job = {
    requestId: crypto.randomUUID(),
    ...(bootstrap ? { operation: "bootstrap" as const, bootstrap } : { operation }),
    request: {
      sandboxId: crypto.randomUUID(),
      generation: crypto.randomUUID(),
      image: `debian@sha256:${"a".repeat(64)}`,
      ttlSeconds: 60,
    },
  };
  let state: State = {
    server: "https://armada.example",
    installationId: crypto.randomUUID(),
    hostId: crypto.randomUUID(),
    hostToken: randomBytes(32).toString("hex"),
    receipts: [],
  };
  let deny = false;
  let failSave = false;
  let failure: false | Error = false;
  const executed: string[] = [];
  const swept: string[] = [];
  const acknowledgements: string[] = [];
  const store: Store = {
    async load() {
      return structuredClone(state);
    },
    async save(next) {
      if (failSave) throw new Error("disk unavailable");
      state = structuredClone(next);
    },
  };
  const run = async () => {
    expect(state.receipts.some((r) => r.requestId === job.requestId && !r.outcome)).toBe(true);
    executed.push(job.operation);
    if (failure) throw failure;
  };
  const executor: Executor = {
    startRuntime: run,
    create: run,
    stop: run,
    delete: run,
    async stopIfExpired(request) {
      swept.push(request.generation);
    },
  };
  const api: Api = {
    async register() {
      throw new Error("unused");
    },
    async poll() {
      if (deny) throw new Error("denied");
      return { job: structuredClone(job) };
    },
    async result(_state, receipt) {
      expect(state.receipts.find((r) => r.requestId === receipt.requestId)?.outcome).toBe(receipt.outcome);
      acknowledgements.push(receipt.outcome ?? "missing");
    },
  };
  return {
    job,
    store,
    executor,
    api,
    executed,
    swept,
    acknowledgements,
    state: () => state,
    deny: () => {
      deny = true;
    },
    failSave: (v: boolean) => {
      failSave = v;
    },
    failExecution: (error: Error = new Error("uncertain side effect")) => {
      failure = error;
    },
  };
}

function actorFixture() {
  const f = fixture();
  const durableVolume = { actorId: crypto.randomUUID(), mountPath: "/data", initialize: true };
  const request = { ...f.job.request, durableVolume };
  const create = { operation: "create", requestId: request.generation, request } as const;
  const boot = {
    operation: "bootstrap",
    requestId: dockerMachineJobId(request.generation, "bootstrap"),
    request,
    bootstrap: bootstrapDescriptor(),
  } as const;
  const wake = () => {
    const generation = crypto.randomUUID();
    return { ...create, requestId: generation, request: { ...request, generation, sandboxId: crypto.randomUUID() } };
  };
  const archive = {
    operation: "deleteDurableVolume",
    requestId: dockerMachineJobId(request.generation, "deleteDurableVolume"),
    request,
  } as const;
  const cleanup = {
    operation: "delete",
    requestId: dockerMachineJobId(request.generation, "delete"),
    request,
  } as const;
  const machineId = "a".repeat(64);
  const initializations: boolean[] = [];
  const outcomes: string[] = [];
  f.executor.create = async (input) => {
    initializations.push(input.durableVolume?.initialize ?? fail());
    return { machineId, expiresAt: 60_000 };
  };
  f.api.result = async (_ledger, receipt) => {
    outcomes.push(receipt.outcome ?? fail());
  };
  const run = (job: Job | null, store = f.store) =>
    tick(store, { ...f.api, poll: async () => ({ job }) }, f.executor, false, () => 1);
  const compact = async () => {
    const state = await f.store.load();
    compactReceipts(state, COMPACTION_BYTES);
    await f.store.save(state);
  };
  return { ...f, create, boot, wake, archive, cleanup, machineId, run, compact, initializations, outcomes };
}

test.each([true, false])(
  "an interrupted first create can finish preparation but never replace storage (state present %s)",
  async (present) => {
    const f = actorFixture();
    const allocate = f.executor.create;
    const requireExisting: boolean[] = [];
    f.executor.create = async (request) => {
      const result = await allocate(request);
      requireExisting.push(!!request.requireExistingDurableVolume);
      if ((!request.durableVolume?.initialize || request.requireExistingDurableVolume) && !present)
        throw new DockerMachineError("ownership_mismatch");
      return result;
    };
    const store: Store = {
      load: f.store.load,
      save: async (state) => {
        if (state.receipts[0]?.outcome) throw Error("interrupted");
        await f.store.save(state);
      },
    };
    await expect(f.run(f.create, store)).rejects.toThrow("interrupted");
    await expect(f.run(f.create, store)).rejects.toThrow("interrupted");
    expect(f.outcomes).toEqual([]);
    await f.run(f.create);
    await f.run(f.create);
    expect(f.initializations).toEqual([true, true, true]);
    expect(requireExisting).toEqual([false, true, true]);
    expect(f.state().receipts[0]?.request).toEqual(f.create.request);
    expect(f.state().receipts[0]).toHaveProperty("stateRequired", true);
    expect(f.outcomes).toEqual(present ? ["completed", "completed"] : ["failed", "failed"]);
    f.executor.delete = async () => {};
    await f.run({ request: f.create.request, operation: "delete", requestId: crypto.randomUUID() });
    await f.compact();
    await f.run(f.wake());
    expect(f.initializations).toEqual([true, true, true, false]);
    expect(f.outcomes.at(-1)).toBe(present ? "completed" : "failed");
  },
);

test.each(["server", "journal"])("pending create cannot override a %s initialization fence", async (source) => {
  const f = actorFixture();
  const durableVolume = { ...f.create.request.durableVolume, initialize: source !== "server" };
  const pending = { ...f.create, request: { ...f.create.request, durableVolume } };
  f.state().receipts.push({ ...pending, ...(source === "journal" && { stateRequired: true as const }) });
  validateLedger(f.state());
  await expect(f.run({ ...pending, request: { ...pending.request, ttlSeconds: 61 } })).rejects.toThrow(
    "Changed host job",
  );
  await f.run(pending);
  expect(f.initializations).toEqual([false]);
  expect(f.state().receipts[0]?.request).toEqual(pending.request);
});

test.each([false, true])(
  "a failed pristine mount still requires storage and cannot weaken a later initialization fence (compact %s)",
  async (compact) => {
    const f = actorFixture();
    const next = f.wake();
    f.state().receipts.push(
      { ...f.create, outcome: "failed", preparationPending: true },
      { ...f.cleanup, outcome: "completed" },
    );
    if (compact) await f.compact();
    validateLedger(f.state());
    const allocate = f.executor.create;
    const existing: boolean[] = [];
    f.executor.create = async (input) => {
      existing.push(!!input.requireExistingDurableVolume);
      return allocate(input);
    };
    await f.run(next);
    expect(existing).toEqual([true]);
    expect(f.initializations).toEqual([true]);
    expect(f.state().receipts.at(-1)).toMatchObject({ ...next, outcome: "completed", stateRequired: true });
    f.executor.delete = async () => {};
    await f.run({
      ...f.cleanup,
      request: next.request,
      requestId: dockerMachineJobId(next.request.generation, "delete"),
    });
    if (compact) await f.compact();
    validateLedger(f.state());
    await f.run(f.wake());
    expect(f.initializations).toEqual([true, false]);
  },
);

test("pending first preparation cannot outlive an archive or bypass proof of writer removal", async () => {
  const f = actorFixture();
  f.state().receipts.push({ ...f.create, outcome: "failed", preparationPending: true });
  f.executor.delete = f.executor.deleteDurableVolume = async () => {};
  await expect(f.run(f.archive)).rejects.toThrow("Unverified");
  await f.run(f.cleanup);
  await f.compact();
  await f.run(f.archive);
  await f.compact();
  validateLedger(f.state());
  await f.run(f.wake());
  expect(f.outcomes).toEqual(["completed", "completed", "failed"]);
  expect(f.initializations).toEqual([]);
});

test("the journal only accepts pending preparation for an eligible failed create", async () => {
  const f = actorFixture();
  const failed = { ...f.create, outcome: "failed", preparationPending: true } as const;
  f.state().receipts.push(failed);
  validateLedger(f.state());
  const denied = { ...failed.request, durableVolume: { ...failed.request.durableVolume, initialize: false } };
  for (const change of [
    { request: denied },
    { request: f.job.request },
    { operation: "delete" },
    { outcome: "completed" },
    { outcome: undefined },
    { machineId: f.machineId },
    { bootstrapOutcome: "failed" },
    { legacyBootstrapFailure: "acknowledged" },
    { stateRequired: true },
    { actorRefused: true },
    { preparationPending: false },
  ]) {
    const state = structuredClone(f.state());
    Object.assign(state.receipts[0]!, change);
    expect(() => validateLedger(state)).toThrow("Invalid host ledger");
  }
  f.state().receipts.push({ ...f.cleanup, outcome: "completed" });
  await f.compact();
  const retired = f.state().retired?.[0] ?? fail();
  expect(retired[16]).toEqual({ actorId: failed.request.durableVolume.actorId, preparationPending: true });
  for (const change of [{ stateRequired: true }, { actorRefused: true }, { preparationPending: false }]) {
    const state = structuredClone(f.state());
    Object.assign(state.retired![0]![16]!, change);
    expect(() => validateLedger(state)).toThrow("Invalid host ledger");
  }
  for (const change of [{ 4: "delete" }, { 5: "completed" }, { 11: f.machineId }, { 13: "failed" }, { 15: true }]) {
    const state = structuredClone(f.state());
    Object.assign(state.retired![0]!, change);
    expect(() => validateLedger(state)).toThrow("Invalid host ledger");
  }
});

test.each([
  ["completed", false],
  ["completed", true],
  ["failed", false],
  ["failed", true],
] as const)("replay honors a %s previous create with expected state (compact %s)", async (outcome, compact) => {
  const f = actorFixture();
  const wake = f.wake();
  f.state().receipts.push(
    { ...f.create, outcome, ...(outcome === "failed" ? { stateRequired: true as const } : { machineId: f.machineId }) },
    { ...f.cleanup, outcome: "completed" },
    wake,
  );
  if (compact) await f.compact();
  validateLedger(f.state());
  await f.run(wake);
  expect(f.initializations).toEqual([false]);
});

test.each(["expired", "cleaned", "archive", "writer"])("pending actor replay is fenced by %s", async (reason) => {
  const f = actorFixture();
  f.state().receipts.push({
    ...f.create,
    ...(reason === "expired" && { expired: true as const }),
    ...(reason === "cleaned" && { cleaned: true as const }),
  });
  if (reason === "archive") f.state().receipts.push(f.archive);
  if (reason === "writer") f.state().receipts.push(f.wake());
  validateLedger(f.state());
  await f.run(f.create);
  expect(f.initializations).toEqual([]);
  expect(f.outcomes).toEqual(["failed"]);
});

test.each([true, false])(
  "durable actor identity and initialization survive HOME removal (compact %s)",
  async (compact) => {
    const f = actorFixture();
    const { request } = f.create;
    f.executor.delete = async () => {};
    await f.run(f.create);
    await f.run({ request, operation: "delete", requestId: crypto.randomUUID() });
    if (compact) {
      await f.compact();
      expect(f.state().receipts).toHaveLength(0);
    }
    await f.run(f.create);
    for (const change of [{ actorId: crypto.randomUUID() }, { mountPath: "/other" }, { initialize: false }]) {
      const changed = { ...request, durableVolume: { ...request.durableVolume, ...change } };
      await expect(f.run({ ...f.create, request: changed })).rejects.toThrow();
      await expect(f.run({ ...f.archive, request: changed })).rejects.toThrow();
    }
    const wake = f.wake();
    const allocate = f.executor.create;
    f.executor.create = async (input) => {
      await allocate(input);
      throw new DockerMachineError("ownership_mismatch");
    };
    await f.run(wake);
    await f.run(wake);
    expect(f.initializations).toEqual([true, false]);
    expect(f.outcomes).toEqual(["completed", "completed", "completed", "failed", "failed"]);
  },
);

test("actor bootstrap requires a confirmed create for this generation", async () => {
  const f = actorFixture();
  const { request } = f.create;
  f.state().receipts.push(f.create);
  let starts = 0;
  f.executor.startRuntime = async () => {
    starts++;
  };
  await f.run({
    request,
    operation: "bootstrap",
    requestId: dockerMachineJobId(request.generation, "bootstrap"),
    bootstrap: bootstrapDescriptor(),
  });
  expect(starts).toBe(0);
  expect(f.outcomes).toEqual(["failed"]);
});

test("actor bootstrap and stop retain the complete original snapshot binding", async () => {
  const f = actorFixture();
  const snapshot = { id: crypto.randomUUID(), ownerId: crypto.randomUUID(), visibility: "private" as const };
  const omitted = { ...f.create.request, image: `sha256:${"f".repeat(64)}` };
  const request = { ...omitted, snapshot };
  const boot = {
    operation: "bootstrap",
    requestId: dockerMachineJobId(request.generation, "bootstrap"),
    bootstrap: bootstrapDescriptor(),
    request,
  } as const;
  const stop = { operation: "stop", requestId: crypto.randomUUID(), request } as const;
  const inputs: unknown[] = [];
  f.executor.startRuntime = f.executor.stop = async (input) => {
    inputs.push(input);
  };
  await f.run({ ...f.create, request });
  for (const job of [boot, stop]) {
    await expect(f.run({ ...job, request: omitted })).rejects.toThrow("Changed machine generation");
    await f.run(job);
  }
  expect(inputs).toEqual([request, request]);
});

test("the mailbox serializes one actor across sandboxes and refuses a second attached writer", async () => {
  const f = actorFixture();
  const other = f.wake();
  let polls = 0;
  let done = false;
  const release = Promise.withResolvers<void>();
  const allocate = f.executor.create;
  f.executor.create = async (request) => {
    await release.promise;
    return allocate(request);
  };
  f.api.poll = async () => ({ job: ++polls === 1 ? f.create : other, held: true });
  await runJobs(f.store, f.api, f.executor, {
    stopping: () => done,
    now: () => 1,
    sleep: async () => {
      release.resolve();
    },
    beforeTick: async () => {
      if (polls === 2) {
        done = true;
        release.resolve();
      }
    },
  });
  expect(f.state().receipts).toHaveLength(1);
  await f.run(other);
  expect(f.outcomes).toEqual(["completed", "failed"]);
  expect(f.initializations).toEqual([true]);
});

test("a pending create cannot revive a physically deleted generation or its TTL after restart", async () => {
  const f = actorFixture();
  f.state().receipts.push(f.create);
  f.executor.delete = async () => {};
  await f.run({ operation: "delete", request: f.create.request, requestId: crypto.randomUUID() });
  await f.compact();
  await f.run(f.create);
  expect(f.initializations).toEqual([]);
  expect(f.outcomes).toEqual(["completed", "failed"]);
  expect(f.state().activeTtl).toEqual([]);
});

test("an uncertain HOME delete is not proof of detachment for archive", async () => {
  const f = actorFixture();
  f.executor.delete = async () => {
    throw new DockerMachineError("docker_failed");
  };
  let calls = 0;
  f.executor.deleteDurableVolume = async () => {
    calls++;
  };
  await f.run(f.create);
  const cleanup = { operation: "delete", request: f.create.request, requestId: crypto.randomUUID() } as const;
  await expect(f.run(cleanup)).rejects.toThrow("docker_failed");
  await expect(f.run(f.archive)).rejects.toThrow("Unverified");
  expect(calls).toBe(0);
});

test.each([false, true])(
  "a failed actor create can still own the volume until deletion (compact %s)",
  async (compact) => {
    const f = actorFixture();
    let attached = false;
    let attempts = 0;
    let archives = 0;
    f.executor.create = async () => {
      attempts++;
      attached = true;
      throw new DockerMachineError("docker_failed");
    };
    f.executor.deleteDurableVolume = async () => {
      archives++;
      if (attached) throw new DockerMachineError("ownership_mismatch");
    };
    await f.run(f.create);
    if (compact) {
      const receipt = f.state().receipts[0] ?? fail();
      receipt.expired = receipt.expiryReported = true;
      f.state().activeTtl = [];
      f.state().retention = [{ request: receipt.request, requestId: receipt.requestId, deadline: 100_000 }];
      await f.compact();
      expect(f.state().retired?.[0]?.[5]).toBe("failed");
    }
    await expect(f.run(f.archive)).rejects.toThrow("Unverified");
    await f.run(f.wake());
    expect(attempts).toBe(1);
    f.executor.delete = async () => {
      throw new DockerMachineError("docker_failed");
    };
    await expect(f.run(f.cleanup)).rejects.toThrow("docker_failed");
    await expect(f.run(f.archive)).rejects.toThrow("Unverified");
    expect(f.state().receipts.some((r) => r.requestId === f.archive.requestId)).toBe(false);
    f.executor.delete = async (request) => {
      expect(request).toEqual(f.create.request);
      attached = false;
    };
    await f.run(f.cleanup);
    await f.compact();
    await f.run(f.archive);
    await f.run(f.archive);
    expect(archives).toBe(1);
    expect(f.outcomes).toEqual(["failed", "failed", "completed", "completed", "completed"]);
  },
);

test("a partial first create holds off another writer but allows initialization after compensation", async () => {
  const f = actorFixture();
  const allocate = f.executor.create;
  f.executor.create = async (request) => {
    const result = await allocate(request);
    if (request.generation === f.create.request.generation) throw new DockerMachineError("image_unavailable");
    return result;
  };
  await f.run(f.create);
  const refused = f.wake();
  await f.run(refused);
  expect(f.initializations).toEqual([true]);
  f.executor.delete = async () => {};
  await f.run(f.cleanup);
  await f.compact();
  await f.run(f.create);
  await f.run(refused);
  await f.run(f.wake());
  expect(f.initializations).toEqual([true, true]);
  expect(f.outcomes).toEqual(["failed", "failed", "completed", "failed", "failed", "completed"]);
});

test("an earlier removal cannot cover a failed later wake or reset initialized state", async () => {
  const f = actorFixture();
  const later = f.wake();
  const allocate = f.executor.create;
  f.executor.create = async (input) => {
    const result = await allocate(input);
    if (input.generation === later.request.generation) throw new DockerMachineError("ownership_mismatch");
    return result;
  };
  f.executor.delete = f.executor.deleteDurableVolume = async () => {};
  await f.run(f.create);
  await f.run(f.cleanup);
  await f.compact();
  await f.run(later);
  await expect(f.run(f.archive)).rejects.toThrow("Unverified");
  const request = later.request;
  const cleanup = { ...f.cleanup, requestId: dockerMachineJobId(request.generation, "delete"), request };
  const changed = { ...request, durableVolume: { ...request.durableVolume, actorId: crypto.randomUUID() } };
  await expect(f.run({ ...cleanup, request: changed })).rejects.toThrow("Changed machine generation");
  await f.run(cleanup);
  await f.compact();
  await f.run(f.wake());
  expect(f.initializations).toEqual([true, false, false]);
  expect(f.outcomes).toEqual(["completed", "completed", "failed", "completed", "completed"]);
});

test("a known refusal survives a crash at its first write without leaving a phantom writer", async () => {
  const f = actorFixture();
  await f.run(f.create);
  const other = f.wake();
  await expect(
    f.run(other, {
      load: f.store.load,
      async save(state) {
        await f.store.save(state);
        if (state.receipts.some((r) => r.requestId === other.requestId)) throw Error("interrupted");
      },
    }),
  ).rejects.toThrow("interrupted");
  expect(f.state().receipts.find((r) => r.requestId === other.requestId)?.outcome).toBe("failed");
  delete f.state().activeTtl;
  f.executor.delete = async () => {};
  await f.run(f.cleanup);
  await f.compact();
  await f.run(other);
  expect(f.state().activeTtl).toEqual([]);
  expect(f.initializations).toEqual([true]);
  f.executor.deleteDurableVolume = async () => {};
  await f.run(f.archive);
  expect(f.outcomes).toEqual(["completed", "completed", "failed", "completed"]);
});

test.each([false, true])(
  "a premature archive yields the held poll to unrelated work (creating %s)",
  async (creating) => {
    const f = actorFixture();
    const release = Promise.withResolvers<void>();
    const allocate = f.executor.create;
    f.executor.create = async (input) => {
      if (creating && input.generation === f.create.request.generation) await release.promise;
      return allocate(input);
    };
    if (!creating) await f.run(f.create);
    const unrelated = actorFixture().create;
    const exclusions: string[][] = [];
    let offerCreate = creating;
    let pauses = 0;
    let failures = 0;
    f.api.poll = async (_state, options) => {
      const running = options?.running ?? [];
      if (offerCreate) {
        offerCreate = false;
        return { job: f.create, held: true };
      }
      exclusions.push(running);
      if (exclusions.length > 2) release.resolve();
      return { job: running.includes(f.archive.requestId) ? unrelated : f.archive, held: true };
    };
    await runJobs(f.store, f.api, f.executor, {
      now: () => 1,
      stopping: () => exclusions.length > 2,
      sleep: async () => pauses++,
      failed: () => failures++,
    });
    expect(exclusions[1]).toEqual(creating ? [f.create.requestId, f.archive.requestId] : [f.archive.requestId]);
    expect(exclusions[2]).not.toContain(f.archive.requestId);
    expect([pauses, failures]).toEqual([0, 0]);
    expect(f.state().receipts.map((r) => r.requestId)).toEqual([f.create.requestId, unrelated.requestId]);
    f.executor.delete = f.executor.deleteDurableVolume = async () => {};
    await f.run(f.cleanup);
    await f.run(f.archive);
    expect(f.outcomes).toEqual(["completed", "completed", "completed", "completed"]);
  },
);

test.each([true, false])("a full archive exclusion window yields or idles (startup %s)", async (startup) => {
  const f = actorFixture();
  const archives = Array.from({ length: 17 }, () => actorFixture().archive);
  const windows: number[] = [];
  let pauses = 0;
  let failures = 0;
  f.api.poll = async (_state, options) => {
    const running = options?.running ?? [];
    windows.push(running.length);
    const blocked = archives.find((job) => !running.includes(job.requestId));
    return { job: startup && options?.preferStartup ? f.create : (blocked ?? null), held: true };
  };
  await runJobs(f.store, f.api, f.executor, {
    now: () => 1,
    stopping: () => windows.length > 17 || pauses > 0,
    sleep: async () => pauses++,
    failed: () => failures++,
  });
  expect(windows.slice(0, 17)).toEqual(Array.from({ length: 17 }, (_, i) => i));
  expect([pauses, failures]).toEqual([startup ? 0 : 1, 0]);
  expect(f.outcomes).toEqual(startup ? ["completed"] : []);
  expect(f.state().receipts).toHaveLength(startup ? 1 : 0);
});

test.each(["restore", "buildSnapshot"] as const)(
  "after 17 blocked archives a fair poll can deliver an unrelated %s in the next window",
  async (operation) => {
    const f = actorFixture();
    const archives = Array.from({ length: 17 }, () => actorFixture().archive);
    const { job } = fixture();
    const request = { ...job.request, generation: crypto.randomUUID(), expiresAt: 60_000 };
    const unrelated: Job =
      operation === "restore"
        ? { ...job, operation, request, predecessor: { request: job.request, machineId: "a".repeat(64) } }
        : {
            ...job,
            operation,
            request,
            build: {
              id: request.sandboxId,
              ownerId: crypto.randomUUID(),
              visibility: "private",
              armadaVersion: "2.29.0",
              token: "fixture",
              config: {
                repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }],
                init: [],
              },
            },
          };
    const hints: string[][] = [];
    let polls = 0;
    let pauses = 0;
    let failures = 0;
    f.api.poll = async (_state, options) => {
      polls++;
      const running = options?.running ?? [];
      if (options?.preferStartup) {
        hints.push(running);
        if (pauses) return { job: unrelated, held: true };
      }
      return { job: archives.find((entry) => !running.includes(entry.requestId)) ?? null, held: true };
    };
    f.executor.restore = async () => ({ machineId: "b".repeat(64) });
    f.executor.buildSnapshot = async () => ({ imageId: `sha256:${"b".repeat(64)}`, baselineVersion: 1 });
    await runJobs(f.store, f.api, f.executor, {
      now: () => 1,
      stopping: () => f.outcomes.length > 0 || polls > archives.length * 2,
      sleep: async () => pauses++,
      failed: () => failures++,
    });
    const window = archives.slice(0, 16).map((entry) => entry.requestId);
    expect(hints).toEqual([window, window]);
    expect([pauses, failures]).toEqual([1, 0]);
    expect(f.outcomes).toEqual(["completed"]);
    expect(f.state().receipts.map((r) => [r.requestId, r.operation])).toEqual([[unrelated.requestId, operation]]);
  },
);

test("a delete-only delivery cannot release the actor before verified removal", async () => {
  const f = actorFixture();
  let attempts = 0;
  f.executor.delete = async () => {
    if (++attempts === 1) throw new DockerMachineError("docker_failed");
  };
  await expect(f.run(f.cleanup)).rejects.toThrow("docker_failed");
  await f.run(f.wake());
  expect(f.initializations).toEqual([]);
  await expect(f.run(f.archive)).rejects.toThrow("Unverified");
  await f.run(f.cleanup);
  await f.compact();
  f.executor.deleteDurableVolume = async () => {};
  await f.run(f.archive);
  expect(f.outcomes).toEqual(["failed", "completed", "completed"]);
});

test("compensation after a lost create ACK fences delayed bootstrap even with a successful create receipt", async () => {
  const f = actorFixture();
  let lost = true;
  let starts = 0;
  f.executor.startRuntime = async () => {
    starts++;
  };
  f.executor.delete = async () => {};
  f.api.result = async (_ledger, receipt) => {
    if (lost) {
      lost = false;
      throw Error("lost ACK");
    }
    f.outcomes.push(receipt.outcome ?? fail());
  };
  await expect(f.run(f.create)).rejects.toThrow("lost ACK");
  await f.run(f.cleanup);
  await f.compact();
  f.api.poll = async () => ({ job: f.create, allocationBootstrap: f.boot });
  await tick(f.store, f.api, f.executor, false, () => 1);
  await f.run(f.boot);
  await f.run(f.wake());
  expect(f.outcomes).toEqual(["completed", "completed", "failed", "completed"]);
  expect(f.initializations).toEqual([true, false]);
  expect(starts).toBe(0);
});

test.each(["intent", "cleanup fence", "execution", "completion"])(
  "compensation without a create recovers after interruption at %s",
  async (point) => {
    const f = actorFixture();
    const deletes: string[] = [];
    f.executor.delete = async (request) => {
      deletes.push(request.generation);
    };
    const store: Store = {
      load: f.store.load,
      async save(state) {
        const outcome = state.receipts[0]?.outcome;
        if (point === "execution" && outcome === "completed") throw Error("interrupted");
        await f.store.save(state);
        if (
          point === "intent" ||
          (point === "cleanup fence" && state.cleanupGenerations?.length && !outcome) ||
          (point === "completion" && outcome === "completed")
        )
          throw Error("interrupted");
      },
    };
    await expect(f.run(f.cleanup, store)).rejects.toThrow("interrupted");
    expect(f.outcomes).toEqual([]);
    await f.run(f.create);
    await f.run(f.cleanup);
    await f.compact();
    await f.run(f.cleanup);
    await f.run(f.create);
    expect(deletes).toEqual(Array(point === "execution" ? 2 : 1).fill(f.create.request.generation));
    expect(f.initializations).toEqual([]);
    expect(f.outcomes).toEqual(["failed", "completed", "completed", "failed"]);
    f.executor.deleteDurableVolume = async () => {};
    await f.run(f.archive);
    expect(f.outcomes.at(-1)).toBe("completed");
  },
);

function legacyDelete(index: 1 | 2) {
  return {
    operation: "delete",
    requestId: `30000000-0000-4000-8000-00000000000${index}`,
    request: {
      sandboxId: "10000000-0000-4000-8000-000000000001",
      generation: `20000000-0000-4000-8000-00000000000${index}`,
      image: `debian@sha256:${"a".repeat(64)}`,
      ttlSeconds: 60,
      expiresAt: 60_000,
    },
  } as const;
}

const retiredBy149425888: NonNullable<State["retired"]>[number] = [
  "30000000-0000-4000-8000-000000000001",
  "cdaf97e7f5928bb98405d03ad43797e37e4e8c6a9d90e327c33b54369d1ca448",
  "ac10260e8b7046e3451ba7a1ea7179edf055e596869a2c17b56a88ad706e7fce",
  "2ead2f31bd9365c09b3bcb49a9596e534f174df85e4e9d396042683e7b6612d2",
  "delete",
  "completed",
  null,
  null,
];
const retiredBy09d4560be: NonNullable<State["retired"]>[number] = [
  "30000000-0000-4000-8000-000000000002",
  "ca6e922cac06797ef56982bb8293dfccc8a20cf284782f92d6f81a16b0b0b1a7",
  "1842da8be22b7b0d9444616edd963a156b670c70c0f53f13d1cfe4f43033e6a2",
  "5f5653e832956c2b6bc2e4442bb212563191b930270cf7081a2783e7687d44a1",
  "delete",
  "completed",
  null,
  null,
  null,
  null,
  null,
];

test("the ordinary delete compactor still writes the 09d4560be record", () => {
  const state = fixture().state();
  state.receipts.push({ ...legacyDelete(2), outcome: "completed" });
  compactReceipts(state, COMPACTION_BYTES);
  expect(state.retired).toEqual([retiredBy09d4560be]);
});

async function compactAs09d4560be(directory: string) {
  const path = join(directory, "state.json");
  const disk: State = JSON.parse(await readFile(path, "utf8"));
  for (const receipt of disk.receipts) {
    if (receipt.operation === "create" && receipt.outcome === "failed") receipt.cleaned = true;
    delete receipt.request.durableVolume;
  }
  for (const retained of disk.retention ?? []) retained.deleted = true;
  disk.receipts.push({ ...legacyDelete(2), outcome: "completed" });
  compactReceipts(disk, COMPACTION_BYTES);
  expect(disk.retired?.at(-1)).toEqual(retiredBy09d4560be);
  await writeFile(path, JSON.stringify(disk));
}

test.each(["sleep", "archive", "failed create"])(
  "old daemon compaction after %s preserves removal proof and exact archive replay",
  async (phase) => {
    const directory = await mkdtemp(join(tmpdir(), "armada-actor-downgrade-"));
    try {
      const f = actorFixture();
      const store = await fileStore(directory);
      await store.save(f.state());
      let archives = 0;
      f.executor.deleteDurableVolume = async () => {
        archives++;
      };
      f.executor.stop = f.executor.delete = async () => {};
      if (phase === "failed create")
        f.executor.create = async () => {
          throw new DockerMachineError("image_unavailable");
        };
      await f.run(f.create, store);
      if (phase !== "failed create") {
        await f.run({ request: f.create.request, operation: "stop", requestId: crypto.randomUUID() }, store);
        await f.run(f.cleanup, store);
        if (phase === "archive") await f.run(f.archive, store);
      }
      const before = await store.load();
      await compactAs09d4560be(directory);
      const reopened = await fileStore(directory);
      const after = await reopened.load();
      expect(after.receipts).toEqual(before.receipts);
      expect(after.activeTtl).toEqual(before.activeTtl);
      if (phase === "failed create") {
        await expect(f.run(f.archive, reopened)).rejects.toThrow("Unverified");
        await f.run(f.cleanup, reopened);
      }
      await f.run(f.archive, reopened);
      const compacted = await reopened.load();
      compactReceipts(compacted, COMPACTION_BYTES);
      await reopened.save(compacted);
      await f.run(f.archive, reopened);
      expect(archives).toBe(1);
      await f.run(legacyDelete(2), reopened);
      expect(f.outcomes.slice(-3)).toEqual(["completed", "completed", "completed"]);
      const changed = { ...f.archive.request, ttlSeconds: 61 };
      await expect(f.run({ ...f.archive, request: changed }, reopened)).rejects.toThrow("Changed retired host job");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("full actor receipts block legacy replay and count toward both admission limits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-actor-capacity-"));
  try {
    const f = actorFixture();
    const store = await fileStore(directory);
    const state = f.state();
    state.receipts.push(f.create, { ...f.cleanup, outcome: "completed" });
    await store.save(state);
    const disk: State = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(disk.receipts.length + (disk.retired?.length ?? 0)).toBe(2);
    expect(disk.cleanupLimit).toBe(state.cleanupLimit);
    expect(disk.receipts).toEqual([]);
    const { sandboxId, generation } = f.create.request;
    const key = createHash("sha256")
      .update(JSON.stringify([sandboxId, generation]))
      .digest("hex");
    for (const receipt of state.receipts) {
      const record = disk.retired?.find((row) => row[0] === receipt.requestId) ?? fail();
      expect(record[1]).not.toMatch(/^[a-f0-9]{64}$/);
      expect(record[2]).toBe(key);
      expect(typeof record[3]).not.toBe("string");
      expect(record[4]).toBeUndefined();
      expect(record[5]).toBeUndefined();
    }
    expect((await store.load()).receipts).toEqual(state.receipts);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([true, false])(
  "old compaction preserves mixed receipt order, actor retention and physical expiry (TTL list present %j)",
  async (hasTtl) => {
    const directory = await mkdtemp(join(tmpdir(), "armada-actor-expiry-"));
    try {
      const f = actorFixture();
      const store = await fileStore(directory);
      const live = { ...f.create, outcome: "completed", physicalExpiresAt: 60_000 } as const;
      const pending = actorFixture().create;
      const ordinary = { ...fixture().job, operation: "create", outcome: "completed" } as const;
      const retained = { requestId: pending.requestId, request: pending.request, deadline: 120_000 };
      const state = f.state();
      state.receipts.push({ ...legacyDelete(1), outcome: "completed" }, live, ordinary, pending);
      state.retention = [{ requestId: ordinary.requestId, request: ordinary.request, deadline: 100_000 }, retained];
      const active = [live.requestId, ordinary.requestId, pending.requestId];
      if (hasTtl) state.activeTtl = [pending.requestId, live.requestId, ordinary.requestId];
      await store.save(state);
      await compactAs09d4560be(directory);
      const reopened = await fileStore(directory);
      const after = await reopened.load();
      expect(after.receipts).toEqual([live, ordinary, pending]);
      expect(after.retention).toEqual([{ ...state.retention[0]!, deleted: true }, retained]);
      expect(after.activeTtl).toEqual(state.activeTtl ?? active);
      let now = 59_999;
      const expiry = createPhysicalExpirySweep(reopened, f.executor, () => now);
      await expiry.sweep();
      await expiry.drain();
      expect(f.swept).toEqual([ordinary.request.generation, pending.request.generation]);
      now++;
      await expiry.sweep();
      await expiry.drain();
      expect(f.swept).toContain(live.request.generation);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("reassembly rejects malformed actor entries, duplicate identities and conflicting generation bindings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-actor-identity-"));
  try {
    const f = actorFixture();
    const store = await fileStore(directory);
    const { request, requestId } = f.create;
    const retained = { request, requestId, deadline: 60_000 };
    await store.save({ ...f.state(), receipts: [f.create], retention: [retained] });
    const path = join(directory, "state.json");
    const disk = JSON.parse(await readFile(path, "utf8"));
    const [record] = disk.retired;
    const [id, marker, key] = record;
    const changed = { ...request, durableVolume: { ...request.durableVolume, initialize: false } };
    for (const change of [
      { retired: [record, record] },
      { retired: [[crypto.randomUUID(), marker, key, record[3]]] },
      { retired: [[id, "other", key, record[3]]] },
      { retired: [[id, marker, "b".repeat(64), record[3]]] },
      { retired: [[id, marker, key, [f.create, [id]]]] },
      { retired: [[id, marker, key, [{ ...f.create, cleaned: "true" }, []]]] },
      { retired: [[id, marker, key, [{ ...f.create, request: { ...request, extra: true } }, []]]] },
      { retired: [[id, marker, key, [f.create, []], "delete", "completed"]] },
      { receipts: [{ ...f.create, request: f.job.request }] },
      { actorRetention: {} },
      { actorRetention: [[f.create, []]] },
      { actorRetention: [[{ ...retained, deadline: "unknown" }, []]] },
      {
        actorRetention: [
          [retained, []],
          [retained, []],
        ],
      },
      { actorRetention: [[{ ...retained, request: changed }, []]] },
      { actorRetention: [[{ ...retained, request: f.job.request }, []]] },
    ]) {
      await writeFile(path, JSON.stringify({ ...disk, ...change }));
      await expect(store.load().then(() => true)).rejects.toThrow();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("mixed legacy and actor journals fence late create and bootstrap after a delete-only restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-actor-delete-"));
  try {
    const f = actorFixture();
    const store = await fileStore(directory);
    const legacy = [retiredBy149425888, retiredBy09d4560be];
    await store.save({ ...f.state(), retired: structuredClone(legacy) });
    const snapshot = { id: crypto.randomUUID(), ownerId: crypto.randomUUID(), visibility: "private" as const };
    const request = { ...f.create.request, image: `sha256:${"f".repeat(64)}`, snapshot, expiresAt: 60_000 };
    const create = { ...f.create, request };
    const boot = { ...f.boot, request };
    const effects: string[] = [];
    f.executor.delete = async (input) => {
      expect(input).toEqual(request);
      effects.push("delete");
    };
    f.executor.startRuntime = async () => {
      effects.push("bootstrap");
    };
    await f.run({ ...f.cleanup, request }, store);
    const restart = async () => {
      const saved = await store.load();
      compactReceipts(saved, COMPACTION_BYTES);
      await store.save(saved);
      return fileStore(directory);
    };
    const reopened = await restart();
    await expect(f.run(f.create, reopened)).rejects.toThrow("Retired machine generation");
    f.api.poll = async () => ({ job: create, allocationBootstrap: boot });
    await tick(reopened, f.api, f.executor, false, () => 1);
    await f.run(boot, reopened);
    const again = await restart();
    await f.run(create, again);
    await f.run(boot, again);
    for (const ordinary of [legacyDelete(1), legacyDelete(2)]) {
      await f.run(ordinary, again);
      const changed = { ...ordinary, request: { ...ordinary.request, ttlSeconds: 61 } };
      await expect(f.run(changed, again)).rejects.toThrow("Changed retired host job");
    }
    const saved = await again.load();
    expect(saved.retired?.slice(0, 2)).toEqual(legacy);
    expect(saved.retired?.slice(2).map((r) => r[4])).toEqual(["delete", "create", "bootstrap"]);
    expect(saved.activeTtl).toEqual([]);
    expect(effects).toEqual(["delete"]);
    expect(f.initializations).toEqual([]);
    expect(f.outcomes).toEqual(["completed", "failed", "failed", "failed", "failed", "completed", "completed"]);
    await f.run(f.wake(), again);
    expect(f.initializations).toEqual([true]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pressure cleanup only removes HOME and archive still verifies the detached volume after compaction", async () => {
  const f = actorFixture();
  const effects: string[] = [];
  f.executor.diskFreeBytes = async () => 0;
  f.executor.isStopped = async () => true;
  f.executor.deleteStopped = async () => {
    effects.push("HOME");
  };
  f.api.cleaned = async () => {
    effects.push("cleaned");
  };
  f.executor.deleteDurableVolume = async () => {
    effects.push("verify");
    throw new DockerMachineError("ownership_mismatch");
  };
  await f.run(f.create);
  await f.run(null);
  await f.compact();
  expect(effects).toEqual(["HOME", "cleaned"]);
  await f.run(f.archive);
  await f.run(f.archive);
  expect(effects).toEqual(["HOME", "cleaned", "verify"]);
  expect(f.outcomes).toEqual(["completed", "failed", "failed"]);
});

test("archive requires the exact removed machine and a dedicated request identity", async () => {
  const f = actorFixture();
  const { request } = f.create;
  const mutations: unknown[] = [];
  f.executor.stop = async (_request, machineId) => ({ machineId });
  f.executor.delete = async (_request, target) => {
    mutations.push(target);
  };
  f.executor.deleteDurableVolume = async (input) => {
    mutations.push(input);
  };
  await expect(f.run(f.archive)).rejects.toThrow();
  await f.run(f.create);
  await expect(f.run(f.archive)).rejects.toThrow();
  await f.run({ request, operation: "stop", requestId: crypto.randomUUID() });
  await expect(f.run(f.archive)).rejects.toThrow();
  await f.run({ request, operation: "deletePhysical", requestId: crypto.randomUUID(), machineId: f.machineId });
  await f.compact();
  await expect(f.run({ ...f.archive, requestId: crypto.randomUUID() })).rejects.toThrow();
  expect(mutations).toEqual([{ scope: "physical-only", machineId: f.machineId }]);
  await f.run(f.archive);
  expect(mutations[1]).toEqual(request);
  expect(f.state().activeTtl).toEqual([]);
  expect(f.state().cleanupGenerations).toBeUndefined();
  await f.run(f.wake());
  expect(f.outcomes.at(-1)).toBe("failed");
  expect(f.initializations).toEqual([true]);
});

test("archive rechecks uncertain removal, persists before ACK and replays its compacted receipt", async () => {
  const f = actorFixture();
  f.executor.delete = async () => {};
  await f.run(f.create);
  await f.run({ request: f.create.request, operation: "delete", requestId: crypto.randomUUID() });
  await f.compact();
  let calls = 0;
  f.executor.deleteDurableVolume = async () => {
    if (++calls === 1) throw new DockerMachineError("docker_failed");
  };
  await expect(f.run(f.archive)).rejects.toThrow("docker_failed");
  expect(f.state().receipts[0]?.outcome).toBeUndefined();
  const results: unknown[] = [];
  f.api.result = httpApi((async (_url, init) => {
    results.push(JSON.parse(String(init?.body)));
    if (results.length === 1) throw Error("lost ACK");
    return new Response(null, { status: 204 });
  }) as typeof fetch).result;
  await expect(f.run(f.archive)).rejects.toThrow("lost ACK");
  expect(f.state().receipts[0]?.outcome).toBe("completed");
  await f.run(f.archive);
  await f.compact();
  expect(f.state().receipts).toHaveLength(0);
  await f.run(f.archive);
  expect(calls).toBe(2);
  expect(results).toEqual(
    Array(3).fill({ installationId: f.state().installationId, requestId: f.archive.requestId, outcome: "completed" }),
  );
  const changed = { ...f.archive.request.durableVolume, initialize: false };
  await expect(f.run({ ...f.archive, request: { ...f.archive.request, durableVolume: changed } })).rejects.toThrow();
});

test("saved actor requests and retained cleanup use the strict machine codec on restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-actor-ledger-"));
  try {
    const f = actorFixture();
    const store = await fileStore(directory);
    await store.save({ ...f.state(), receipts: [f.create] });
    await f.run(f.create, await fileStore(directory));
    const ledger = await (await fileStore(directory)).load();
    const receipt = ledger.receipts[0] ?? fail();
    expect(receipt).toMatchObject({ stateRequired: true, outcome: "completed" });
    expect(receipt.request).toEqual(f.create.request);
    f.executor.delete = async () => {};
    await f.run({ request: receipt.request, operation: "delete", requestId: crypto.randomUUID() }, store);
    const deleted = await store.load();
    compactReceipts(deleted, COMPACTION_BYTES);
    await store.save(deleted);
    let archives = 0;
    f.executor.deleteDurableVolume = async () => {
      archives++;
    };
    const restarted = await fileStore(directory);
    expect((await restarted.load()).retired?.[0]?.[16]).toEqual({
      actorId: f.create.request.durableVolume.actorId,
      stateRequired: true,
    });
    await f.run(f.archive, restarted);
    const archived = await store.load();
    compactReceipts(archived, COMPACTION_BYTES);
    await store.save(archived);
    await f.run(f.archive, await fileStore(directory));
    expect(archives).toBe(1);
    const retired = structuredClone(archived.retired) ?? fail();
    retired[0]![16] = { actorId: crypto.randomUUID() };
    const refused = structuredClone(archived.retired) ?? fail();
    refused[0]![16]!.actorRefused = true;
    const request = { ...receipt.request, durableVolume: { ...f.create.request.durableVolume, extra: true } };
    for (const change of [
      { receipts: [], retired },
      { receipts: [], retired: refused },
      { receipts: [{ ...receipt, actorRefused: true }] },
      { receipts: [{ ...receipt, actorRefused: "false" }] },
      { receipts: [{ ...receipt, cleaned: "false" }] },
      { receipts: [{ ...receipt, stateRequired: false }] },
      { receipts: [{ ...receipt, request: { ...receipt.request, requireExistingDurableVolume: true } }] },
      { receipts: [{ ...receipt, request }] },
      { receipts: [{ ...receipt, operation: "resume" }] },
      { receipts: [{ ...receipt, operation: "deleteDurableVolume", request: f.job.request }] },
      { retention: [{ requestId: receipt.requestId, deadline: 2, request }] },
    ]) {
      await writeFile(join(directory, "state.json"), JSON.stringify({ ...ledger, ...change }));
      const restarted = await fileStore(directory);
      await expect(restarted.load().then(() => true)).rejects.toThrow();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("shutdown discards a late held poll and leaves the same request replayable after restart", async () => {
  const f = fixture();
  const polled = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let stopping = false;
  let updates = 0;
  const drain = runJobs(
    f.store,
    {
      ...f.api,
      async poll() {
        polled.resolve();
        await reply.promise;
        return { job: f.job, held: true };
      },
    },
    f.executor,
    {
      stopping: () => stopping,
      sleep: async () => fail(),
      async update() {
        updates++;
        return false;
      },
    },
  );
  await polled.promise;
  stopping = true;
  reply.resolve();
  await drain;
  expect([updates, f.executed.length, f.acknowledgements.length, f.state().receipts.length]).toEqual([0, 0, 0, 0]);
  await tick(f.store, f.api, f.executor);
  await tick(f.store, f.api, f.executor);
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["completed", "completed"]);
});

test("shutdown during a resume acknowledgement preserves that claim and declines the next job", async () => {
  const f = fixture();
  const claim = { requestId: crypto.randomUUID(), sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() };
  let stopping = false;
  f.api.poll = async () => ({ job: f.job, resumeClaims: [claim, { ...claim, requestId: crypto.randomUUID() }] });
  f.api.claim = async () => {
    stopping = true;
  };
  await runJobs(f.store, f.api, f.executor, { stopping: () => stopping, sleep: async () => fail() });
  expect(f.state().resumeClaims).toEqual([{ ...claim, accepted: true, active: true }]);
  expect(f.state().receipts).toHaveLength(0);
  expect(f.executed).toEqual([]);
});

test("a shutdown aborts the HTTP long poll without reporting a tick failure or aborting receipts", async () => {
  const f = fixture();
  const shutdown = new AbortController();
  const failures: string[] = [];
  const signals: boolean[] = [];
  const api = httpApi((async (url, init) => {
    const poll = String(url).endsWith("/poll");
    if (poll) shutdown.abort();
    signals.push(Boolean(init?.signal?.aborted));
    init?.signal?.throwIfAborted();
    return Response.json(poll ? { job: null } : {});
  }) as typeof fetch);
  await runJobs(f.store, api, f.executor, {
    stopping: () => shutdown.signal.aborted,
    pollSignal: shutdown.signal,
    failed: (what) => failures.push(what),
    sleep: async () => fail(),
  });
  await api.result(f.state(), { ...f.job, operation: "create", outcome: "completed" });
  expect(signals).toEqual([true, false]);
  expect(failures).toEqual([]);
});

test.each(["create", "stop", "delete"] as const)(
  "%s durably records intent before execution and repeats only its saved acknowledgement",
  async (operation) => {
    const f = fixture(operation);
    f.failSave(true);
    await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("disk unavailable");
    expect(f.executed).toEqual([]);
    f.failSave(false);
    await tick(f.store, f.api, f.executor);
    await tick(f.store, f.api, f.executor);
    expect(f.executed).toEqual([operation]);
    expect(f.acknowledgements).toEqual(["completed", "completed"]);
  },
);

test.each(["create", "restore", "stop", "absent"] as const)(
  "%s replays the verified physical result after a lost acknowledgement and ledger compaction",
  async (operation) => {
    const kind = operation === "absent" ? "stop" : operation;
    const { job, store, api, executor, state } = fixture(kind === "stop" ? "stop" : "create");
    const machineId = "b".repeat(64);
    const allocation: Job =
      operation !== "restore"
        ? job
        : {
            ...job,
            operation,
            request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
            predecessor: { request: job.request, machineId: "a".repeat(64) },
          };
    let executions = 0;
    const proof = operation === "absent" ? { absentMachineId: machineId } : { machineId };
    if (operation === "absent") {
      const ledger = await store.load();
      ledger.receipts.push({
        operation: "create",
        requestId: crypto.randomUUID(),
        request: allocation.request,
        machineId,
        outcome: "completed",
        cleaned: true,
      });
      await store.save(ledger);
    }
    executor[kind] = async (_request, expectedId?: unknown) => {
      if (operation === "absent") expect(expectedId).toBe(machineId);
      executions++;
      return proof;
    };
    let advertiseAbsence = true;
    const reported: unknown[] = [];
    const transport = httpApi((async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/poll"))
        return Response.json(
          { job: allocation },
          {
            headers: {
              "x-armada-docker-stop-identity": "1",
              ...(advertiseAbsence ? { "x-armada-docker-stop-absence": "1" } : {}),
            },
          },
        );
      reported.push(JSON.parse(String(init?.body)));
      if (reported.length === 1) throw new Error("acknowledgement lost");
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    api.poll = transport.poll;
    api.result = transport.result;
    const run = () => tick(store, api, executor, false, () => 100_000);

    await expect(run()).rejects.toThrow("acknowledgement lost");
    expect(state().receipts).toContainEqual(expect.objectContaining({ outcome: "completed", ...proof }));
    await run();

    const cleaned = await store.load();
    const saved = cleaned.receipts.find((receipt) => receipt.requestId === allocation.requestId) ?? fail();
    if (kind === "stop") {
      cleaned.retention = [{ request: saved.request, requestId: saved.requestId, deadline: 200_000 }];
    } else saved.cleaned = true;
    cleaned.receipts.push({
      requestId: crypto.randomUUID(),
      operation: "buildSnapshot",
      inputHash: "d".repeat(64),
      request: { ...job.request, sandboxId: crypto.randomUUID(), image: "x".repeat(1_100_000) },
      outcome: "completed",
    });
    compactReceipts(cleaned);
    expect(cleaned.receipts).toHaveLength(0);
    await store.save(cleaned);

    await run();
    const body = {
      installationId: state().installationId,
      requestId: allocation.requestId,
      outcome: "completed",
      ...proof,
    };
    expect(reported).toEqual([body, body, body]);
    if (operation === "absent") {
      advertiseAbsence = false;
      await run();
      expect(reported[3]).toEqual({
        installationId: state().installationId,
        requestId: allocation.requestId,
        outcome: "completed",
      });
    }
    expect(executions).toBe(1);
  },
);

test.each(["stop", "delete", "deletePhysical"] as const)(
  "%s retries an ambiguous executor failure without sealing a receipt",
  async (operation) => {
    const { job, store, api, executor, state } = fixture(operation === "stop" ? "stop" : "delete");
    if (operation === "deletePhysical")
      api.poll = async () => ({ job: { ...job, operation, machineId: "a".repeat(64) } });
    let calls = 0;
    executor[operation === "stop" ? "stop" : "delete"] = async () => {
      if (calls++ === 0) throw new DockerMachineError("docker_failed");
    };
    await expect(tick(store, api, executor, false, () => 0)).rejects.toThrow("docker_failed");
    expect(state().receipts[0]?.outcome).toBeUndefined();
    await tick(store, api, executor, false, () => 0);
    expect(state().receipts[0]?.outcome).toBe("completed");
    expect(calls).toBe(2);
  },
);

test.each(["retention deadline", "inventory absence"] as const)(
  "stop replay after %s acknowledges exit without offering the removed container",
  async (cause) => {
    const { job, store, api, executor } = fixture("stop");
    const ids: (string | undefined)[] = [];
    executor.stop = async () => ({ machineId: "b".repeat(64) });
    executor.deleteStopped = async () => {};
    api.result = async (_state, receipt) => {
      if (receipt.operation !== "stop") return;
      ids.push(receipt.machineId);
      if (ids.length === 1) throw Error("acknowledgement lost");
    };
    api.cleaned = async () => {
      throw Error("cleanup report unavailable");
    };
    await expect(tick(store, api, executor, false, () => 0)).rejects.toThrow("acknowledgement lost");
    const retained = await store.load();
    retained.retention = [
      { request: job.request, requestId: job.requestId, deadline: cause === "retention deadline" ? 1 : 10 },
    ];
    if (cause === "inventory absence") {
      executor.isAbsent = async () => true;
      executor.isStopped = async () => false;
    }
    await store.save(retained);
    await tick(store, api, executor, false, () => 1);
    expect(ids).toEqual(["b".repeat(64), undefined]);
  },
);

test("physical-only mailbox delete replays an uncommitted result for the same immutable ID", async () => {
  const { job, store, api, executor, acknowledgements, state } = fixture();
  const machineId = "a".repeat(64);
  const physical: Job = { ...job, operation: "deletePhysical", machineId };
  api.poll = async () => ({ job: physical });
  const save = store.save;
  let loseCompletion = true;
  store.save = async (next) => {
    if (loseCompletion && next.receipts.some((receipt) => receipt.outcome === "completed")) {
      throw new Error("completion write lost");
    }
    await save(next);
  };
  const targets: unknown[] = [];
  executor.delete = async (request, target) => {
    expect(state().receipts.find((receipt) => receipt.requestId === job.requestId)?.outcome).toBeUndefined();
    expect(request).toEqual(job.request);
    targets.push(target);
  };

  await expect(tick(store, api, executor)).rejects.toThrow("completion write lost");
  expect(acknowledgements).toEqual([]);
  expect(state().cleanupGenerations).toBeUndefined();
  api.poll = async () => ({ job: { ...physical, machineId: "b".repeat(64) } });
  await expect(tick(store, api, executor)).rejects.toThrow("Changed host job");

  api.poll = async () => ({ job: physical });
  loseCompletion = false;
  await tick(store, api, executor);
  await tick(store, api, executor);
  expect(targets).toEqual([
    { scope: "physical-only", machineId },
    { scope: "physical-only", machineId },
  ]);
  expect(acknowledgements).toEqual(["completed", "completed"]);
});

test("restore replays its frozen predecessor after a lost completion without authorizing retention cleanup", async () => {
  const { job, store, api, executor, acknowledgements, state } = fixture();
  const restore: Job = {
    ...job,
    operation: "restore",
    request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
    predecessor: { request: job.request, machineId: "a".repeat(64) },
  };
  await store.save({
    ...state(),
    retention: [{ request: job.request, requestId: job.requestId, deadline: 1 }],
  });
  const save = store.save;
  let loseCompletion = true;
  store.save = async (next) => {
    if (loseCompletion && next.receipts.some((receipt) => receipt.outcome === "completed"))
      throw new Error("completion write lost");
    await save(next);
  };
  const cleanup: string[] = [];
  executor.deleteStopped = async (request) => {
    cleanup.push(request.generation);
  };
  const copies: string[] = [];
  executor.restore = async (target, predecessor) => {
    expect(state().receipts.find((receipt) => receipt.requestId === restore.requestId)?.outcome).toBeUndefined();
    expect(target).toMatchObject(restore.request);
    expect(predecessor.request).toEqual(job.request);
    copies.push(predecessor.machineId);
  };
  executor.startRuntime = async () => {
    throw new Error("Restore must not install the runtime");
  };
  const run = () => tick(store, api, executor, false, () => 100_000);
  api.poll = async () => ({ job: restore });
  await expect(run()).rejects.toThrow("completion write lost");
  expect(cleanup).toEqual([]);

  api.poll = async () => {
    throw new Error("offline");
  };
  await expect(run()).rejects.toThrow("offline");
  expect(cleanup).toEqual([]);
  api.poll = async () => ({ job: { ...restore, predecessor: { ...restore.predecessor, machineId: "b".repeat(64) } } });
  await expect(run()).rejects.toThrow("Changed host job");

  api.poll = async () => ({ job: restore });
  loseCompletion = false;
  await run();
  await run();
  expect(copies).toEqual([restore.predecessor.machineId, restore.predecessor.machineId]);
  expect(acknowledgements).toEqual(["completed", "completed"]);
  api.poll = async () => ({ job: null });
  await run();
  expect(cleanup).toEqual([job.request.generation]);
});

test("an ambiguous Docker restore failure replays the same pending job", async () => {
  const { job, store, api, executor, acknowledgements } = fixture();
  const restore: Job = {
    ...job,
    operation: "restore",
    request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
    predecessor: { request: job.request, machineId: "a".repeat(64) },
  };
  api.poll = async () => ({ job: restore });
  executor.restore = async () => {
    throw new DockerMachineError("docker_failed");
  };
  const run = () => tick(store, api, executor, false, () => 100_000);
  await expect(run()).rejects.toThrow("docker_failed");
  expect(acknowledgements).toEqual([]);
  executor.restore = async () => {};
  await run();
  expect(acknowledgements).toEqual(["completed"]);
});

test("an ambiguous restore defers only its own redelivery while the host takes other jobs", async () => {
  const { job, store, api, executor } = fixture();
  const restore: Job = {
    ...job,
    operation: "restore",
    request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
    predecessor: { request: job.request, machineId: "a".repeat(64) },
  };
  const { job: stop } = fixture("stop");
  const failed = Promise.withResolvers<void>();
  let pollCount = 0;
  const acknowledgements: string[] = [];
  api.poll = async (_state, options) => {
    pollCount++;
    if (pollCount === 1) return { job: restore, held: true };
    if (pollCount > 3) throw new Error("unexpected poll");
    await failed.promise;
    const next = [restore, stop].find(
      (item) => !options?.running?.includes(item.requestId) && !acknowledgements.includes(item.requestId),
    );
    return { job: next ?? null, held: true };
  };
  let attempts = 0;
  const dispatches: string[] = [];
  executor.restore = async () => {
    attempts++;
    if (attempts === 1) throw new DockerMachineError("docker_failed");
    dispatches.push("restore");
  };
  executor.stop = async () => {
    dispatches.push("stop");
  };
  api.result = async (_state, receipt) => {
    acknowledgements.push(receipt.requestId);
  };
  const sleeps: number[] = [];
  await runJobs(store, api, executor, {
    now: () => 100_000,
    beforeTick: async () => {
      if (pollCount === 1) await failed.promise;
    },
    stopping: () => acknowledgements.length === 2 || pollCount > 3,
    failed: () => failed.resolve(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  expect(dispatches).toEqual(["stop", "restore"]);
  expect(acknowledgements).toHaveLength(2);
  expect(sleeps).toEqual([]);
});

test("a pending restore lets unrelated jobs drain while a priority stop is fenced", async () => {
  const { job, store, api, executor } = fixture();
  const restore: Job = {
    ...job,
    operation: "restore",
    request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
    predecessor: { request: job.request, machineId: "a".repeat(64) },
  };
  const { job: stop } = fixture("stop");
  const conflictingStop: Job = { ...stop, requestId: crypto.randomUUID(), request: job.request };
  const failed = Promise.withResolvers<void>();
  const unrelatedCompleted = Promise.withResolvers<void>();
  let pollCount = 0;
  let now = 100_000;
  const acknowledgements: string[] = [];
  api.poll = async (_state, options) => {
    pollCount++;
    if (pollCount === 1) return { job: restore, held: true };
    if (pollCount > 4) throw new Error("unexpected poll");
    await failed.promise;
    const jobs = [conflictingStop, stop, restore];
    const blockedSandboxes = new Set(
      jobs.filter((item) => options?.running?.includes(item.requestId)).map((item) => item.request.sandboxId),
    );
    const next = jobs.find(
      (item) => !blockedSandboxes.has(item.request.sandboxId) && !acknowledgements.includes(item.requestId),
    );
    return { job: next ?? null, held: true };
  };
  const dispatches: string[] = [];
  executor.restore = async () => {
    throw new DockerMachineError("docker_failed");
  };
  executor.stop = async (request) => {
    dispatches.push(request.sandboxId === job.request.sandboxId ? "conflicting stop" : "stop");
  };
  api.result = async (_state, receipt) => {
    acknowledgements.push(receipt.requestId);
    if (receipt.requestId === stop.requestId) unrelatedCompleted.resolve();
  };
  const sleeps: number[] = [];
  await runJobs(store, api, executor, {
    now: () => now,
    beforeTick: async () => {
      if (pollCount === 1) await failed.promise;
      if (pollCount === 3 && dispatches.includes("stop")) {
        await unrelatedCompleted.promise;
        now = 200_000;
      }
    },
    stopping: () => acknowledgements.length === 2 || pollCount > 4,
    failed: () => failed.resolve(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  expect(dispatches).toEqual(["stop", "conflicting stop"]);
  expect(acknowledgements).toHaveLength(2);
  expect(sleeps).toEqual([]);
});

test("local retention reclaims an expired pending restore target even while offline", async () => {
  const { job, store, api, executor, state } = fixture();
  const restore: Job = {
    ...job,
    operation: "restore",
    request: { ...job.request, generation: crypto.randomUUID(), expiresAt: 200_000 },
    predecessor: { request: job.request, machineId: "a".repeat(64) },
  };
  const save = store.save;
  let loseCompletion = true;
  store.save = async (next) => {
    if (loseCompletion && next.receipts.some((receipt) => receipt.outcome === "completed"))
      throw new Error("completion write lost");
    await save(next);
  };
  let stoppedTarget: string | undefined;
  executor.restore = async (target) => {
    stoppedTarget = target.generation;
  };
  executor.isStopped = async (target) => target.generation === stoppedTarget;
  const cleanup: string[] = [];
  executor.deleteStopped = async (target) => {
    cleanup.push(target.generation);
  };
  api.poll = async () => ({ job: restore });
  await expect(tick(store, api, executor, false, () => 100_000)).rejects.toThrow("completion write lost");

  api.poll = async () => {
    throw new Error("offline");
  };
  loseCompletion = false;
  await expect(tick(store, api, executor, false, () => 199_999)).rejects.toThrow("offline");
  expect(cleanup).toEqual([]);
  const expiryChecks: string[] = [];
  executor.stopIfExpired = async (target) => {
    expiryChecks.push(target.generation);
    return true;
  };
  await expect(
    tick(store, api, executor, false, () => 200_000, { running: new Set([restore.requestId]) }),
  ).rejects.toThrow("offline");
  expect(expiryChecks).toEqual([]);
  expect(cleanup).toEqual([]);
  await expect(tick(store, api, executor, false, () => 200_000)).rejects.toThrow("offline");
  expect(cleanup).toEqual([restore.request.generation]);
  expect(state().receipts[0]?.outcome).toBeUndefined();
});

test("a refused physical-only delete leaves the retained generation eligible for resume", async () => {
  const { job, store, api, executor, acknowledgements } = fixture();
  api.poll = async () => ({ job: { ...job, operation: "deletePhysical", machineId: "a".repeat(64) } });
  executor.delete = async () => {
    throw new DockerMachineError("ownership_mismatch");
  };
  await tick(store, api, executor);
  expect(acknowledgements).toEqual(["failed"]);

  const accepted: boolean[] = [];
  api.claim = async (_state, _requestId, decision) => {
    accepted.push(decision);
  };
  api.poll = async () => ({
    job: null,
    resumeClaims: [
      { requestId: crypto.randomUUID(), sandboxId: job.request.sandboxId, generation: job.request.generation },
    ],
  });
  await tick(store, api, executor);
  expect(accepted).toEqual([true]);
});

test("recovers a persisted pending operation after interruption without issuing a new identity", async () => {
  const f = fixture();
  let interrupted = false;
  f.executor.isAbsent = async () => true;
  f.executor.isStopped = async () => false;
  f.api.cleaned = async () => {
    throw new Error("unfinished admission must not be reported as loss");
  };
  const store: Store = {
    load: f.store.load,
    async save(state) {
      await f.store.save(state);
      if (!interrupted) {
        interrupted = true;
        throw new Error("interrupted after persistence");
      }
    },
  };
  await expect(tick(store, f.api, f.executor)).rejects.toThrow("interrupted");
  expect(f.executed).toEqual([]);
  await tick(f.store, f.api, f.executor);
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["completed"]);
  expect((await f.store.load()).retention).toEqual([]);
});

test("a persisted pending create cannot allocate while polling is offline or denied", async () => {
  const f = fixture();
  const store: Store = {
    load: f.store.load,
    async save(state) {
      await f.store.save(state);
      throw new Error("interrupted after persistence");
    },
  };
  await expect(tick(store, f.api, f.executor)).rejects.toThrow("interrupted");
  f.deny();
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("denied");
  expect(f.executed).toEqual([]);
  expect(f.swept).toEqual([f.job.request.generation]);
  expect(f.state().receipts[0]?.outcome).toBeUndefined();
});

test("rejects changed request identity, generation inputs, and fresh create identities for a recorded generation", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const original = structuredClone(f.job);
  f.job.request.ttlSeconds++;
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed host job");
  f.job.requestId = crypto.randomUUID();
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed machine generation");
  f.job.request = original.request;
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed machine generation");
  expect(f.executed).toHaveLength(1);
});

test("a failed image fetch is reported with its reason even when the server refuses the result", async () => {
  const f = fixture();
  f.failExecution(new DockerMachineError("image_unavailable"));
  await tick(f.store, f.api, f.executor);
  expect(f.state().receipts[0]).toMatchObject({ outcome: "failed", reason: "image_unavailable" });
  const generic = fixture();
  generic.failExecution(new DockerMachineError("docker_failed"));
  await tick(generic.store, generic.api, generic.executor);
  expect(generic.state().receipts[0]?.reason).toBeUndefined();

  const sent: Record<string, unknown>[] = [];
  const transient = httpApi((async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 503 });
  }) as typeof fetch);
  await expect(transient.result(f.state(), f.state().receipts[0] ?? fail())).rejects.toThrow("Host request denied");
  expect(sent).toEqual([expect.objectContaining({ reason: "image_unavailable" })]);

  sent.length = 0;
  const older = httpApi((async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: sent.length === 1 ? 400 : 204 });
  }) as typeof fetch);
  const receipt = f.state().receipts[0] ?? fail();
  await older.result(f.state(), { ...receipt, telemetry: { imagePullMs: 17 } });
  expect(sent[0]).toMatchObject({ reason: "image_unavailable", imagePullMs: 17 });
  expect(sent.slice(1)).toEqual([expect.objectContaining({ reason: "image_unavailable" })]);
  expect(sent[1]).not.toHaveProperty("imagePullMs");
});

test("allocation times only the Docker pull, create, and start commands", async () => {
  const f = fixture();
  const { hostId, installationId } = f.state();
  const { sandboxId, generation, image, ttlSeconds } = f.job.request;
  const name = `armada-${installationId}-${hostId}-${sandboxId}-${generation}`;
  const volumeName = `${name}-home`;
  let labels: Record<string, string> = {};
  let clock = 0;
  let created = false;
  let running = false;
  let imagePresent = false;
  const machine = createDockerMachineExecutor({
    hostId,
    installationId,
    now: () => 1000,
    monotonicNow: () => clock,
    cli: {
      async run(argv) {
        const [kind, operation] = argv;
        const result = (value?: unknown) => ({ exitCode: 0, stdout: value === undefined ? "" : JSON.stringify(value) });
        if (kind === "image" && operation === "inspect") return { exitCode: Number(!imagePresent), stdout: "" };
        if (kind === "image" && operation === "pull") {
          imagePresent = true;
          clock += 17;
          return result();
        }
        if (kind === "volume" && operation === "create") {
          labels = Object.fromEntries(
            argv.flatMap((arg, index) => {
              if (arg !== "--label") return [];
              const [key, value] = argv[index + 1]!.split("=");
              return [[key!, value!]];
            }),
          );
          return result();
        }
        if (operation === "ls") {
          clock += 101;
          if (kind === "volume") return result(Object.keys(labels).length ? volumeName : undefined);
          return result(created ? name : undefined);
        }
        if (kind === "volume" && operation === "inspect")
          return result([{ Name: volumeName, Driver: "local", Labels: labels }]);
        if (kind === "container" && operation === "create") {
          created = true;
          clock += 23;
          return result();
        }
        if (kind === "container" && operation === "inspect") {
          expect(labels["dev.armada.machine.ttl-seconds"]).toBe(String(ttlSeconds));
          return result([
            {
              Id: "a".repeat(64),
              Name: `/${name}`,
              Config: { Image: image, Labels: labels, User: "1000:1000" },
              HostConfig: { Privileged: false },
              Mounts: [{ Type: "volume", Name: volumeName, Destination: "/home/user", RW: true }],
              State: { Running: running, Status: running ? "running" : "created" },
            },
          ]);
        }
        if (kind === "container" && operation === "start") {
          running = true;
          clock += 11;
          return result();
        }
        throw Error("Unexpected Docker command");
      },
    },
  });
  await tick(
    f.store,
    f.api,
    withDiskFloor(machine, async () => DOCKER_DISK_FLOOR_BYTES),
    false,
    () => 1000,
  );
  expect(f.state().receipts[0]).toMatchObject({
    outcome: "completed",
    request: f.job.request,
    telemetry: { imagePullMs: 17, createMs: 23, startMs: 11 },
  });
  expect(f.state().receipts[0]?.request).toEqual(f.job.request);
  const retryTimings = {};
  await machine.create({ ...f.job.request, timings: retryTimings });
  expect(retryTimings).toEqual({});
});

test("Engine create measures the request after proxy preparation, including a rejected request", async () => {
  const f = fixture();
  const { hostId, installationId } = f.state();
  const { sandboxId, generation } = f.job.request;
  const name = `armada-${installationId}-${hostId}-${sandboxId}-${generation}-home`;
  let clock = 0;
  let volume: object | undefined;
  const machine = createDockerMachineExecutor({
    hostId,
    installationId,
    now: () => 1000,
    monotonicNow: () => clock,
    async proxyEnv() {
      clock += 101;
      return [];
    },
    cli: {
      async run() {
        throw Error("Unexpected Docker CLI call");
      },
    },
    engine: createDockerEngineClient("unix:///test.sock", {
      async fetch(value, init) {
        const url = new URL(value);
        if (url.pathname === "/volumes/create") {
          volume = { ...JSON.parse(String(init.body)), Name: name };
          return new Response(null, { status: 201 });
        }
        if (url.pathname === `/volumes/${name}`)
          return volume ? Response.json(volume) : new Response(null, { status: 404 });
        if (url.pathname.startsWith("/images/")) return Response.json({});
        if (url.pathname === "/containers/create") {
          clock += 23;
          return new Response(null, { status: 500 });
        }
        return new Response(null, { status: 404 });
      },
    }),
  });
  const timings = {};
  await expect(machine.create({ ...f.job.request, timings })).rejects.toThrow("docker_failed");
  expect(timings).toEqual({ createMs: 23 });
});

test.each(["bootstrap_failed", "docker_unavailable"] as const)(
  "reports %s for a standalone bootstrap",
  async (reason) => {
    const f = fixture("create", bootstrapDescriptor());
    let clock = 3;
    f.executor.startRuntime = async () => {
      clock += 42;
      throw Error("private diagnostics");
    };
    f.executor.isDockerAvailable = async () => reason !== "docker_unavailable";
    await tick(f.store, f.api, f.executor, false, Date.now, { monotonicNow: () => clock });
    const receipt = f.state().receipts[0];
    expect(receipt?.reason).toBeUndefined();
    expect(receipt).toMatchObject({ outcome: "failed", telemetry: { bootstrapMs: 42, failureReason: reason } });
    expect(JSON.stringify(f.state().receipts)).not.toContain("private diagnostics");
  },
);

test.each([
  [400, 204],
  [401, 204],
  [403, 204],
  [503, 204],
  [400, 401],
  [400, 403],
  [400, 503],
])("fused telemetry downgrade with HTTP %i then %i preserves the fused result", async (status, retryStatus) => {
  const f = fixture();
  const sent: unknown[] = [];
  const api = httpApi((async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: sent.length === 1 ? status : retryStatus });
  }) as typeof fetch);
  const state = f.state();
  const legacy = {
    installationId: state.installationId,
    requestId: f.job.requestId,
    outcome: "completed" as const,
    machineId: "a".repeat(64),
    bootstrapOutcome: "failed" as const,
  };
  const telemetry = { startMs: 11, bootstrapMs: 42, containerState: { oomKilled: true, exitCode: 137 } };
  const result = api.result(state, {
    ...legacy,
    operation: "create",
    request: f.job.request,
    telemetry: { ...telemetry, failureReason: "oom_killed" },
  });
  if (status === 400 && retryStatus === 204) await result;
  else await expect(result).rejects.toThrow("Host request denied");
  expect(sent).toEqual([{ ...legacy, ...telemetry, reason: "oom_killed" }, ...(status === 400 ? [legacy] : [])]);
});

test.each([403, 503])(
  "an unacknowledged legacy failure (%i) keeps the container until replay settles",
  async (status) => {
    const f = fixture();
    const machineId = "a".repeat(64);
    const state = await f.store.load();
    state.receipts.push({
      ...f.job,
      operation: "create",
      outcome: "completed",
      machineId,
      bootstrapOutcome: "failed",
    });
    await f.store.save(state);
    const sent: unknown[] = [];
    const api = (resultStatus: number, queued = false) =>
      httpApi((async (url, init) => {
        if (String(url).endsWith("/poll")) return Response.json({ job: queued ? f.job : null });
        const body = JSON.parse(String(init?.body));
        sent.push(body);
        return new Response(null, { status: body.bootstrapOutcome ? 400 : resultStatus });
      }) as typeof fetch);
    let removals = 0;
    let absent = false;
    let diskPressure = false;
    let retentionDeletes = 0;
    let retentionReports = 0;
    const executor: Executor = {
      ...f.executor,
      async isStopped() {
        return absent || diskPressure;
      },
      async isAbsent() {
        return absent;
      },
      async diskFreeBytes() {
        return diskPressure ? 0 : Number.MAX_SAFE_INTEGER;
      },
      async deleteStopped() {
        retentionDeletes++;
      },
      async delete(request, target) {
        expect(request).toEqual(f.job.request);
        expect(target).toEqual({ scope: "physical-and-retained", machineId });
        expect(f.state().receipts[0]?.legacyBootstrapFailure).toBe("acknowledged");
        absent = true;
        if (++removals === 1) throw Error("Interrupted cleanup");
      },
    };
    const offline = api(503);
    offline.cleaned = async () => {
      retentionReports++;
    };
    const overlapping = {
      ...offline,
      async poll() {
        await expect(tick(f.store, api(status, true), executor)).rejects.toThrow("Host request denied");
        diskPressure = true;
        throw Error("Interrupted poll");
      },
    };
    await expect(tick(f.store, overlapping, executor)).rejects.toThrow("Interrupted poll");
    expect(f.state().receipts[0]).toMatchObject({ machineId, legacyBootstrapFailure: "pending" });
    expect(removals).toBe(0);
    await tick(f.store, api(204), executor);
    expect(f.state().receipts[0]).toMatchObject({ machineId, legacyBootstrapFailure: "acknowledged" });
    expect(f.state().receipts[0]?.cleaned).toBeUndefined();
    await tick(f.store, offline, executor);
    expect(f.state().receipts[0]?.cleaned).toBe(true);
    expect(retentionReports).toBe(0);
    expect(retentionDeletes).toBe(0);
    const compacted = await f.store.load();
    compactReceipts(compacted, COMPACTION_BYTES);
    expect(compacted.receipts).toEqual([]);
    await f.store.save(compacted);
    await tick(f.store, api(204, true), executor);
    const legacy = { installationId: state.installationId, requestId: f.job.requestId, outcome: "failed" };
    expect(sent).toEqual([
      { ...legacy, outcome: "completed", machineId, bootstrapOutcome: "failed" },
      legacy,
      legacy,
      legacy,
      legacy,
    ]);
    expect(removals).toBe(2);
    expect(f.executed).toEqual([]);
  },
);

test("uncertain execution fails durably, never replays, and TTL sweep still runs on denied polling", async () => {
  const f = fixture();
  f.failExecution();
  await tick(f.store, f.api, f.executor);
  await tick(f.store, f.api, f.executor);
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["failed", "failed"]);
  f.deny();
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("denied");
  expect(f.swept).toEqual([f.job.request.generation, f.job.request.generation]);
});

test("offline TTL stop confirmation survives restart and lost ACK without replaying compute or exposing credentials", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  f.deny();
  const state = f.state();
  const r = f.job.request;
  const name = `armada-${state.installationId}-${state.hostId}-${r.sandboxId}-${r.generation}`;
  const labels = Object.fromEntries(
    Object.entries({
      installation: state.installationId,
      host: state.hostId,
      sandbox: r.sandboxId,
      generation: r.generation,
      image: r.image,
      "ttl-seconds": String(r.ttlSeconds),
      "created-at": "1000",
      "expires-at": "61000",
    }).map(([key, value]) => [`dev.armada.machine.${key}`, value]),
  );
  let running = true;
  const calls: string[][] = [];
  const executor = createDockerMachineExecutor({
    installationId: state.installationId,
    hostId: state.hostId,
    now: () => 62000,
    cli: {
      async run(argv) {
        calls.push([...argv]);
        const container = argv[0] === "container";
        if (argv[1] === "ls") return { exitCode: 0, stdout: JSON.stringify(container ? name : `${name}-home`) };
        if (argv[1] === "inspect")
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              container
                ? {
                    Name: `/${name}`,
                    Config: { Image: r.image, User: "1000:1000", Labels: labels },
                    HostConfig: { Privileged: false },
                    Mounts: [{ Type: "volume", Name: `${name}-home`, Destination: "/home/user", RW: true }],
                    State: { Running: running, Status: running ? "running" : "exited" },
                  }
                : { Name: `${name}-home`, Driver: "local", Options: {}, Labels: labels },
            ]),
          };
        if (argv[1] !== "stop") throw new Error("Unexpected Docker operation");
        expect(argv.at(-1)).toBe(name);
        running = false;
        return { exitCode: 0, stdout: "" };
      },
    },
  });
  let offline = true,
    loseAck = true,
    reports = 0,
    attempts = 0;
  const api: Api = {
    ...f.api,
    async poll() {
      if (offline) throw new Error("denied");
      return { job: null };
    },
    async result(_state, receipt, expired) {
      attempts++;
      expect(expired).toBe(true);
      expect((await f.store.load()).receipts[0]?.expired).toBe(true);
      expect(receipt.requestId).toBe(f.job.requestId);
      if (offline) throw new Error("offline");
      reports++;
      if (loseAck) {
        loseAck = false;
        throw new Error("lost ACK");
      }
    },
  };
  f.failSave(true);
  await expect(tick(f.store, api, executor)).rejects.toThrow("denied");
  expect(running).toBe(false);
  expect(attempts).toBe(0);
  expect(f.state().receipts[0]?.expired).toBeUndefined();
  f.failSave(false);
  await expect(tick(f.store, api, executor)).rejects.toThrow("denied");
  expect(running).toBe(false);
  expect(f.state().receipts[0]).toMatchObject({ expired: true, outcome: "completed" });
  expect(f.state().receipts[0]?.expiryReported).toBeUndefined();
  expect(JSON.stringify(calls)).not.toContain(state.hostToken);
  const restarted = {
    ...executor,
    async stopIfExpired() {
      throw new Error("Docker offline");
    },
  };
  offline = false;
  await tick(f.store, api, restarted);
  expect(f.state().receipts[0]?.expiryReported).toBeUndefined();
  await tick(f.store, api, restarted);
  expect(f.state().receipts[0]?.expiryReported).toBe(true);
  await tick(f.store, api, restarted);
  expect(reports).toBe(2);
  expect(attempts).toBe(3);
  expect(f.executed).toEqual(["create"]);
});

test("expired outputs retry with backoff independently of the physical stop report", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  let attempts = 0,
    reports = 0,
    now = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdPoll = false;
  const api: Api = {
    ...f.api,
    async poll() {
      if (holdPoll) {
        entered.resolve();
        await release.promise;
      }
      return { job: null };
    },
    async result(_state, _receipt, expired) {
      if (expired) reports++;
    },
    async retainedOutputs(_state, id, read) {
      expect(id).toBe(f.job.requestId);
      attempts++;
      if (attempts === 1) throw Error("temporary upload failure");
      expect(await read()).toEqual(new Uint8Array([1, 2, 3]));
    },
  };
  await tick(f.store, api, {
    ...f.executor,
    async stopIfExpired() {
      return true;
    },
  });
  const sweep = createExpiryOutputSweep(
    f.store,
    api.retainedOutputs!,
    async () => new Uint8Array([1, 2, 3]),
    () => now,
  );
  sweep.sweep();
  await sweep.drain();
  expect(reports).toBe(1);
  expect(attempts).toBe(1);
  now = 119_999;
  sweep.sweep();
  await sweep.drain();
  expect(attempts).toBe(1);
  now++;
  holdPoll = true;
  const polled = tick(f.store, api, f.executor);
  await entered.promise;
  try {
    sweep.sweep();
    await sweep.drain();
  } finally {
    release.resolve();
    await polled;
  }
  expect(attempts).toBe(2);
  expect(f.state().receipts[0]?.expiryOutputsPending).toBeUndefined();
  sweep.sweep();
  await sweep.drain();
  expect(attempts).toBe(2);
});

test("the retained Docker reader treats a missing output directory as absence and other exits as failures", async () => {
  let exit = 4;
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
    stdout: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    exited: Promise.resolve(exit),
    exitCode: exit,
  })) as unknown as typeof Bun.spawn);
  try {
    expect(await readDockerOutputArchive([])).toBeNull();
    exit = 1;
    await expect(readDockerOutputArchive([])).rejects.toThrow("Docker output archive unavailable");
  } finally {
    spawn.mockRestore();
  }
});

test("bounded TTL sweeps retire confirmed generations while reporting fairly across restarted ticks", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const first = f.job.requestId;
  f.job.requestId = crypto.randomUUID();
  f.job.request = { ...f.job.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() };
  await tick(f.store, f.api, f.executor);
  const second = f.job.requestId;
  const swept: string[] = [],
    reports: string[] = [],
    sweepCounts: number[] = [];
  const executor: Executor = {
    ...f.executor,
    async stopIfExpired(request) {
      swept.push(request.sandboxId);
      return true;
    },
  };
  const api: Api = {
    ...f.api,
    async poll() {
      return { job: null };
    },
    async result(_state, receipt, expired) {
      if (!expired) throw new Error("Unexpected job execution");
      reports.push(receipt.requestId);
      sweepCounts.push(swept.length);
      throw new Error("Timed-out HTTP transport");
    },
  };
  await tick(f.store, api, executor);
  expect(reports).toEqual([first]);
  await tick(f.store, api, executor);
  expect(reports).toEqual([first, second]);
  await tick(f.store, api, executor);
  expect(reports).toEqual([first, second, first]);
  expect(sweepCounts).toEqual([1, 2, 2]);
  expect(f.executed).toEqual(["create", "create"]);
});

test("HTTP registration is single-use and host credentials remain in authorization headers", async () => {
  const f = fixture();
  const registrationToken = randomBytes(32).toString("hex");
  const hostToken = randomBytes(32).toString("hex");
  const hostId = crypto.randomUUID();
  const calls: { url: string; init: RequestInit }[] = [];
  const api = httpApi((async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (String(url).endsWith("register")) return Response.json({ hostId, hostToken });
    if (String(url).endsWith("poll")) return Response.json({ job: null });
    return new Response(null, { status: 204 });
  }) as typeof fetch);
  await register(f.store, api, "https://armada.example/", registrationToken);
  const state = await f.store.load();
  expect(JSON.parse(String(calls[0]?.init.body)).installationId).toBe(state.installationId);
  expect(state.installationId).toMatch(/^[0-9a-f-]{36}$/);
  await api.poll(state);
  await api.result(state, {
    requestId: f.job.requestId,
    operation: "create",
    request: f.job.request,
    outcome: "completed",
  });
  await api.result(
    state,
    {
      requestId: f.job.requestId,
      operation: "create",
      request: f.job.request,
      outcome: "completed",
      machineId: "b".repeat(64),
    },
    true,
  );
  expect(JSON.parse(String(calls.at(-1)?.init.body))).toEqual({
    installationId: state.installationId,
    requestId: f.job.requestId,
    expired: true,
  });
  expect(calls.map((c) => c.init.headers)).toEqual([
    {
      authorization: `Bearer ${registrationToken}`,
      "content-type": "application/json",
      "x-armada-docker-host-protocol": "1",
    },
    {
      authorization: `Bearer ${hostToken}`,
      "content-type": "application/json",
      "x-armada-docker-host-protocol": "1",
      "x-armada-docker-host-delete-physical": "1",
      "x-armada-durable-volume": "1",
      "x-armada-docker-host-create-bootstrap": "1",
      "x-armada-docker-host-machine-bootstrap": "1",
      "x-armada-docker-host-restore": "1",
      "x-armada-docker-host-restore-recovery": "1",
    },
    { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "x-armada-docker-host-protocol": "1" },
    { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "x-armada-docker-host-protocol": "1" },
  ]);
  expect(calls.every((c) => c.init.redirect === "error" && !`${c.url}${c.init.body}`.includes(hostToken))).toBe(true);
  expect(JSON.stringify(state)).not.toContain(registrationToken);
  let attempts = 0;
  await expect(
    register(
      f.store,
      {
        ...api,
        async register() {
          attempts++;
          throw new Error("offline");
        },
      },
      state.server,
      registrationToken,
    ),
  ).rejects.toThrow("offline");
  expect(attempts).toBe(1);
});

test("private host state survives reopening, excludes concurrent owners and rejects unsafe existing files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-docker-host-"));
  try {
    const store = await fileStore(directory);
    await store.save(fixture().state());
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "state.json"))).mode & 0o777).toBe(0o600);
    expect(await (await fileStore(directory)).load()).toEqual(
      JSON.parse(await readFile(join(directory, "state.json"), "utf8")),
    );
    const priorBoot = join(directory, "daemon-00000000-0000-0000-0000-000000000000.lock");
    if (process.platform === "linux") await writeFile(priorBoot, "", { mode: 0o600 });
    const release = await store.lock();
    await expect(store.lock()).rejects.toThrow();
    await release();
    if (process.platform === "linux") {
      expect(await readFile(priorBoot, "utf8")).toBe("");
      await writeFile(join(directory, "daemon.lock"), "", { mode: 0o600 });
      await expect(store.lock()).rejects.toThrow("Legacy daemon lock");
    }
    await chmod(join(directory, "state.json"), 0o644);
    await expect(store.load()).rejects.toThrow("Unsafe host state");
    await expect(store.save(fixture().state())).rejects.toThrow("Unsafe host state");
    await rm(join(directory, "state.json"));
    await symlink(join(directory, "other"), join(directory, "state.json"));
    await expect(store.load()).rejects.toThrow();
    await chmod(directory, 0o755);
    await expect(fileStore(directory)).rejects.toThrow("Unsafe state directory");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("host state writes remain readable or preserve the previous durable state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-docker-state-size-"));
  try {
    const f = fixture();
    const store = await fileStore(directory);
    const previous = f.state();
    await store.save(previous);
    const next = {
      ...previous,
      receipts: Array.from({ length: 100_000 }, () => ({
        requestId: f.job.requestId,
        operation: "create" as const,
        request: f.job.request,
        outcome: "completed" as const,
      })),
    };
    let accepted = false;
    try {
      await store.save(next);
      accepted = true;
    } catch {}
    const restored = await store.load();
    expect(JSON.stringify(restored) === JSON.stringify(accepted ? next : previous)).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function bootstrapDescriptor(): BootstrapDescriptor {
  return {
    serverUrl: "https://armada.example",
    artifact: { sha256: "b".repeat(64), bytes: 123 },
    enrolmentToken: `armada_enrol_${"c".repeat(64)}`,
  };
}

test("bootstrap executes once with a private descriptor; identity changes and off-origin delivery cannot execute", async () => {
  const descriptor = bootstrapDescriptor();
  const f = fixture("create", descriptor);
  let delivered: BootstrapDescriptor | undefined;
  const executor = {
    ...f.executor,
    async startRuntime(request: Job["request"], bootstrap: BootstrapDescriptor) {
      expect(request).toEqual(f.job.request);
      expect(JSON.stringify(f.state())).not.toContain(descriptor.enrolmentToken);
      await f.executor.startRuntime?.(request, bootstrap);
      delivered = bootstrap;
    },
  };
  await tick(f.store, f.api, executor);
  await tick(f.store, f.api, executor);
  expect(delivered).toEqual(descriptor);
  expect(f.executed).toEqual(["bootstrap"]);
  expect(f.acknowledgements).toEqual(["completed", "completed"]);
  expect(f.state().receipts[0]).toEqual({
    requestId: f.job.requestId,
    operation: "bootstrap",
    request: f.job.request,
    inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    outcome: "completed",
    telemetry: { bootstrapMs: expect.any(Number) },
  });
  if (f.job.operation !== "bootstrap") throw new Error("Expected bootstrap");
  f.job.bootstrap.enrolmentToken = `armada_enrol_${"d".repeat(64)}`;
  await expect(tick(f.store, f.api, executor)).rejects.toThrow("Changed host job");
  f.job.requestId = crypto.randomUUID();
  await expect(tick(f.store, f.api, executor)).rejects.toThrow("Changed machine generation");
  const wrong = fixture("create", { ...descriptor, serverUrl: "https://other.example" });
  await expect(tick(wrong.store, wrong.api, wrong.executor)).rejects.toThrow("Wrong bootstrap origin");
  expect(wrong.state().receipts).toEqual([]);
  expect(wrong.executed).toEqual([]);
  const denied = fixture("create", descriptor);
  denied.deny();
  await expect(tick(denied.store, denied.api, denied.executor)).rejects.toThrow("denied");
  expect(denied.executed).toEqual([]);
});

test.each([false, true])("pending bootstrap recovers only with a Machine intent (%s)", async (machine) => {
  for (const interruptedAfter of ["intent", "execution"]) {
    const f = fixture("create", bootstrapDescriptor());
    if (machine) f.job.requestId = dockerMachineJobId(f.job.request.generation, "bootstrap");
    let saves = 0;
    const store: Store = {
      load: f.store.load,
      async save(state) {
        saves++;
        if (saves === 2 && interruptedAfter === "execution") throw new Error("disk unavailable");
        await f.store.save(state);
        if (saves === 1 && interruptedAfter === "intent") throw new Error("interrupted");
      },
    };
    await expect(tick(store, f.api, f.executor)).rejects.toThrow();
    expect(f.state().receipts[0]?.outcome).toBeUndefined();
    await tick(f.store, f.api, f.executor);
    await tick(f.store, f.api, f.executor);
    expect(f.executed).toHaveLength(Number(machine) + Number(interruptedAfter === "execution"));
    expect(f.acknowledgements).toEqual(machine ? ["completed", "completed"] : ["failed", "failed"]);
    f.job.requestId = crypto.randomUUID();
    await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed machine generation");
  }
});

test("saved generation identity fences absolute expiry across repeated and fresh operation IDs", async () => {
  const f = fixture();
  f.job.request.expiresAt = 1_700_000_000_000;
  await tick(f.store, f.api, f.executor);
  f.job.request.expiresAt++;
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed host job");
  f.job.requestId = crypto.randomUUID();
  f.job.operation = "stop";
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Changed machine generation");
  f.job.request.expiresAt--;
  await tick(f.store, f.api, f.executor);
  expect(f.executed).toEqual(["create", "stop"]);
});

test("resume starts the retained container before fresh runtime bootstrap and never replays a completed resume", async () => {
  const f = fixture("create", bootstrapDescriptor());
  if (f.job.operation !== "bootstrap") throw Error("missing bootstrap fixture");
  f.job.operation = "resume";
  const calls: string[] = [];
  const executor: Executor = {
    ...f.executor,
    async resume() {
      calls.push("start");
    },
    async startRuntime() {
      calls.push("bootstrap");
    },
  };
  await tick(f.store, f.api, executor);
  await tick(f.store, f.api, executor);
  expect(calls).toEqual(["start", "bootstrap"]);
  expect(f.acknowledgements).toEqual(["completed", "completed"]);
});

test.each([
  ["verified retention", true, true, "exited false", true],
  ["workspace lost after acknowledgement is lost", true, true, "reclaimed", true],
  ["volume without a container", true, true, "", false],
  ["container without its owned workspace", true, false, "exited false", false],
  ["container still running", true, true, "running true", false],
  ["container with a foreign workspace mount", true, true, "foreign", false],
  ["container never started", true, true, "created", false],
  ["server without the capability", false, true, "exited false", false],
] as const)(
  "failed stop reports %s through the negotiated results route",
  async (_, supported, owned, status, proof) => {
    const f = fixture("stop");
    let delivered = false;
    let workspacePresent = owned;
    const results: unknown[] = [];
    const api = httpApi((async (url, options) => {
      if (String(url).endsWith("/poll")) {
        const job = delivered ? null : f.job;
        delivered = true;
        return Response.json(
          { job },
          {
            headers: supported ? { "x-armada-docker-retained-stop": "1" } : {},
          },
        );
      }
      const receipt = (await f.store.load()).receipts[0];
      expect(receipt?.outcome).toBe("failed");
      results.push(JSON.parse(String(options?.body)));
      if (proof && results.length === 1) {
        if (status === "reclaimed") workspacePresent = false;
        throw new Error("lost response");
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    let stops = 0;
    const state = f.state();
    const request = f.job.request;
    const name = `armada-${state.installationId}-${state.hostId}-${request.sandboxId}-${request.generation}`;
    const labels = Object.fromEntries(
      Object.entries({
        host: state.hostId,
        installation: state.installationId,
        sandbox: request.sandboxId,
        generation: request.generation,
        image: request.image,
        "ttl-seconds": String(request.ttlSeconds),
        "created-at": "1000",
        "expires-at": "61000",
      }).map(([key, value]) => [`dev.armada.machine.${key}`, value]),
    );
    const cli: Parameters<typeof observeRetainedStop>[0]["cli"] = {
      async run(args) {
        const container = args[0] === "container";
        const resourceName = container ? name : `${name}-home`;
        if (args[1] === "ls") {
          const exists = container ? status !== "" : workspacePresent;
          return { exitCode: 0, stdout: exists ? JSON.stringify(resourceName) : "" };
        }
        expect(args.at(-1)).toBe(resourceName);
        const resource = container
          ? {
              Id: "a".repeat(64),
              Name: `/${name}`,
              Config: { Image: request.image, User: "1000:1000", Labels: labels },
              HostConfig: { Privileged: false },
              Mounts: [
                {
                  Type: "volume",
                  Name: status === "foreign" ? "unrelated" : `${name}-home`,
                  Destination: "/home/user",
                  RW: true,
                },
              ],
              State: { Running: status === "running true", Status: status === "created" ? "created" : "exited" },
            }
          : { Name: resourceName, Driver: "local", Options: {}, Labels: labels };
        return { stdout: JSON.stringify([resource]), exitCode: 0 };
      },
    };
    const executor: Executor = {
      ...f.executor,
      async stop() {
        stops++;
        throw new Error("stop response unknown");
      },
      isRetainedStop(request) {
        return observeRetainedStop(
          { hostId: state.hostId, installationId: state.installationId, cli, now: () => 1000 },
          request,
        );
      },
    };
    if (proof) {
      await expect(tick(f.store, api, executor)).rejects.toThrow("lost response");
      await tick(f.store, api, executor);
      await tick(f.store, api, executor);
    } else {
      await tick(f.store, api, executor);
    }
    const result = {
      installationId: f.state().installationId,
      requestId: f.job.requestId,
      outcome: "failed",
      ...(proof ? { retained: true } : {}),
    };
    const { retained: _retained, ...ordinaryFailure } = result;
    expect(results).toEqual(proof ? [result, status === "reclaimed" ? ordinaryFailure : result] : [result]);
    expect(stops).toBe(1);
  },
);

test("unregister gives fixed guidance for pinned actors and preserves other host refusals", async () => {
  const state = fixture().state();
  const denied = (status: number, body?: unknown) =>
    httpApi((async (_url, _init) =>
      body === undefined ? new Response(null, { status }) : Response.json(body, { status })) as typeof fetch);
  const refusal = denied(409, { error: { message: "private diagnostic" } });
  for (const api of [refusal, denied(409)])
    await expect(api.unregister(state)).rejects.toThrow(
      /^Archive any actors pinned to this host, wait for cleanup, then retry uninstall\.$/,
    );
  await expect(refusal.poll(state)).rejects.toThrow(/^Host request denied$/);
  await expect(denied(401, {}).unregister(state)).rejects.toThrow(/^Host request denied$/);
  await expect(denied(409, { error: { code: "docker_host_upgrade_required" } }).unregister(state)).rejects.toThrow(
    /^Host request denied$/,
  );
});

test("unregister distinguishes a pending drain from confirmed revocation and rejects unknown responses", async () => {
  const state = fixture().state();
  for (const result of [false, true]) {
    const api = httpApi((async (url: string | URL | Request, options?: RequestInit) => {
      expect(String(url)).toBe(`${state.server}/api/docker-host/unregister`);
      expect(options?.redirect).toBe("error");
      expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${state.hostToken}`);
      expect(JSON.parse(String(options?.body))).toEqual({ installationId: state.installationId });
      return Response.json({ revoked: result });
    }) as typeof fetch);
    expect(await api.unregister(state)).toBe(result);
  }
  for (const response of [{}, { revoked: "true" }, { revoked: true, unknown: true }, null]) {
    await expect(
      httpApi((async (_url: string | URL | Request, _options?: RequestInit) =>
        Response.json(response)) as typeof fetch).unregister(state),
    ).rejects.toThrow("Invalid host revocation response");
  }
});

for (const [caller, options] of [
  ["a serial caller", {}],
  [
    "the job loop against a server that cannot hold a poll",
    {
      waitSeconds: 20,
      running: new Set<string>(),
      sandboxes: new Set<string>(),
      dispatch: () => {
        throw Error("A poll that was not held must not dispatch.");
      },
    },
  ],
] as const)
  test(`snapshot builds keep ordinary stop/TTL work responsive and merge durable receipts without retaining credentials (${caller})`, async () => {
    const hostId = crypto.randomUUID(),
      installationId = crypto.randomUUID(),
      snapshotId = crypto.randomUUID();
    const normal = {
      sandboxId: crypto.randomUUID(),
      generation: crypto.randomUUID(),
      image: `base@sha256:${"a".repeat(64)}`,
      ttlSeconds: 60,
      expiresAt: 10000,
    };
    const priorId = crypto.randomUUID(),
      stopId = crypto.randomUUID();
    const token = "offline-build-token";
    const build: Job = {
      requestId: snapshotId,
      operation: "buildSnapshot",
      request: { ...normal, sandboxId: snapshotId, generation: crypto.randomUUID() },
      build: {
        armadaVersion: "2.28.0",
        id: snapshotId,
        ownerId: crypto.randomUUID(),
        visibility: "private",
        token,
        config: {
          repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }],
          init: [],
        },
      },
    };
    const stop: Job = { requestId: stopId, operation: "stop", request: normal };
    let state: State = {
      server: "https://armada.example",
      hostId,
      installationId,
      hostToken: "a".repeat(64),
      receipts: [{ requestId: priorId, request: normal, operation: "create", outcome: "completed" }],
    };
    const store: Store = {
      load: async () => structuredClone(state),
      save: async (next) => {
        state = structuredClone(next);
      },
    };
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<{ imageId: string; baselineVersion: number }>();
    const progressDelivery = Promise.withResolvers<void>();
    const reports: unknown[] = [];
    let building = false,
      physicalExpiryDuringBuild = false,
      stops = 0,
      builds = 0;
    const api: Api = {
      register: async () => {
        throw Error("unused");
      },
      poll: async (_state, options) => ({ job: options?.skipSnapshots ? stop : build }),
      result: async () => {},
      snapshotProgress: async (_state, requestId, generation, progress) => {
        reports.push({ requestId, generation, progress });
        return progressDelivery.promise;
      },
    };
    const executor: Executor = {
      create: async () => {},
      delete: async () => {},
      stop: async () => {
        stops++;
      },
      stopIfExpired: async () => {
        physicalExpiryDuringBuild ||= building;
        return building;
      },
      buildSnapshot: async (_job, _recoverOnly, report) => {
        builds++;
        building = true;
        started.resolve();
        const built = await finish.promise;
        report?.({ phase: "finalizing", elapsedMs: 12 });
        return built;
      },
    };
    const interval = globalThis.setInterval,
      clear = globalThis.clearInterval;
    let pump: (() => void | Promise<void>) | undefined, running: Promise<unknown> | undefined;
    globalThis.setInterval = ((callback: () => void | Promise<void>) => {
      pump = callback;
      return 1;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;
    try {
      running = tick(store, api, executor, false, Date.now, options);
      await started.promise;
      if (!pump) throw Error("missing build work pump");
      await pump();
      expect(physicalExpiryDuringBuild).toBe(true);
      expect(stops).toBe(1);
      finish.resolve({ imageId: `sha256:${"b".repeat(64)}`, baselineVersion: 1 });
      const nextTurn = new Promise((resolve) => setImmediate(() => resolve("progress still pending")));
      expect(await Promise.race([running, nextTurn])).toBe("worked");
      expect(reports).toEqual([
        {
          requestId: snapshotId,
          generation: build.request.generation,
          progress: { phase: "finalizing", elapsedMs: 12 },
        },
      ]);
      expect(state.receipts.find((r) => r.requestId === snapshotId)).toMatchObject({
        operation: "buildSnapshot",
        outcome: "completed",
        imageId: `sha256:${"b".repeat(64)}`,
        baselineVersion: 1,
      });
      expect(state.receipts.find((r) => r.requestId === stopId)?.outcome).toBe("completed");
      expect(state.receipts.find((r) => r.requestId === priorId)?.expired).toBe(true);
      expect(JSON.stringify(state)).not.toContain(token);
      await tick(store, api, executor);
      expect(builds).toBe(1);
    } finally {
      progressDelivery.resolve();
      finish.resolve({ imageId: `sha256:${"b".repeat(64)}`, baselineVersion: 1 });
      await running?.catch(() => {});
      globalThis.setInterval = interval;
      globalThis.clearInterval = clear;
    }
  });

test("HTTP reuse authenticates only with the fresh ticket and validates public identity before confirmation", async () => {
  const state = fixture().state();
  const token = "c".repeat(64);
  const before = JSON.stringify(state);
  for (const name of ["owner-machine", null]) {
    const api = httpApi((async (url, options) => {
      expect(String(url)).toBe(`${state.server}/api/docker-host/reuse-registration`);
      expect(options?.redirect).toBe("error");
      expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${token}`);
      expect(JSON.parse(String(options?.body))).toEqual({ hostId: state.hostId });
      expect(String(options?.body)).not.toContain(state.hostToken);
      return Response.json({ hostId: state.hostId, name });
    }) as typeof fetch);
    expect(await api.reuseRegistration(state, token)).toEqual({ hostId: state.hostId, name });
  }
  for (const value of [
    null,
    {},
    { hostId: state.hostId },
    { hostId: crypto.randomUUID(), name: "wrong" },
    { hostId: state.hostId, name: "bad\nname" },
    { hostId: state.hostId, name: "x", secret: "unexpected" },
  ])
    await expect(
      httpApi((async (_url: string | URL | Request, _options?: RequestInit) =>
        Response.json(value)) as typeof fetch).reuseRegistration(state, token),
    ).rejects.toThrow("Invalid existing host identity");
  await expect(
    httpApi(
      (async (_url: string | URL | Request, _options?: RequestInit) =>
        new Response(null, { status: 302 })) as typeof fetch,
    ).reuseRegistration(state, token),
  ).rejects.toThrow("Host request denied");
  expect(JSON.stringify(state)).toBe(before);
});

test("snapshot failures durably report a bounded reason and log no exception output", async () => {
  const f = fixture();
  const id = f.job.request.sandboxId;
  const job: Job = {
    ...f.job,
    operation: "buildSnapshot",
    request: { ...f.job.request, ttlSeconds: 3600, expiresAt: Date.now() + 3600000 },
    build: {
      id,
      armadaVersion: "2.29.0",
      ownerId: crypto.randomUUID(),
      visibility: "private",
      token: "offline-snapshot-access",
      config: { repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }], init: [] },
    },
  };
  f.api.poll = async () => ({ job });
  f.executor.buildSnapshot = async () => {
    throw Error("private-command-output");
  };
  const original = console.error,
    messages: string[] = [];
  console.error = (...args: unknown[]) => {
    messages.push(args.join(" "));
  };
  try {
    await tick(f.store, f.api, f.executor);
    expect(f.state().receipts[0]).toMatchObject({ outcome: "failed", reason: "snapshot_build_failed" });
    expect(messages.join(" ")).toContain(id);
    expect(messages.join(" ")).toContain("Snapshot image build failed");
    expect(messages.join(" ")).not.toContain("private-command-output");
    expect(JSON.stringify(f.state())).not.toContain("private-command-output");
  } finally {
    console.error = original;
  }
});

test("poll policy is applied before machine work and older-server absence resets it", async () => {
  const f = fixture();
  const limits = { cpus: 0.5, memoryBytes: 512 * 1024 ** 2, pids: 4096 };
  const applied: unknown[] = [];
  f.executor.configureLimits = (value) => {
    applied.push(value);
  };
  const original = f.executor.create;
  f.executor.create = async (request) => {
    expect(applied).toEqual([limits]);
    return original(request);
  };
  f.api.poll = async () => ({ job: f.job, limits });
  await tick(f.store, f.api, f.executor);
  f.api.poll = async () => ({ job: null });
  await tick(f.store, f.api, f.executor);
  expect(applied).toEqual([limits, undefined]);
});

test("compaction preserves cleanup capacity, TTL facts and stored replay fences", async () => {
  const f = fixture("delete");
  const store: Store = {
    load: () => f.store.load(),
    async save(state) {
      compactReceipts(state);
      await f.store.save(state);
    },
  };
  const initial = await f.store.load();
  const old = {
    requestId: crypto.randomUUID(),
    operation: "delete" as const,
    outcome: "completed" as const,
    request: {
      ...f.job.request,
      sandboxId: crypto.randomUUID(),
      generation: crypto.randomUUID(),
      image: `sha256:${"a".repeat(64)}`,
    },
  };
  initial.receipts = Array.from({ length: 17409 }, (_, index) => {
    const suffix = index.toString(16).padStart(12, "0");
    return {
      ...old,
      requestId: `11111111-1111-4111-8111-${suffix}`,
      request: {
        ...old.request,
        sandboxId: `22222222-2222-4222-8222-${suffix}`,
        generation: `33333333-3333-4333-8333-${suffix}`,
      },
    };
  });
  const replay = initial.receipts[0]!;
  const pending = { request: old.request, operation: "stop" as const, requestId: crypto.randomUUID() };
  const active = { ...old, requestId: crypto.randomUUID(), operation: "create" as const };
  initial.receipts.push(pending, active);
  initial.retention = [{ request: active.request, requestId: active.requestId, deadline: 86400000 }];
  expect(Buffer.byteLength(JSON.stringify(initial))).toBeGreaterThan(1024 * 1024);
  await store.save(initial);
  let effects = 0;
  const executor: Executor = {
    async create() {
      effects++;
    },
    async stop() {
      effects++;
    },
    async delete() {
      effects++;
    },
    async stopIfExpired() {
      return true;
    },
  };
  let job: Job = f.job;
  const expiredReports: string[] = [];
  const outcomes: string[] = [];
  const api: Api = {
    ...f.api,
    async poll() {
      return { job };
    },
    async result(_state, receipt, expired) {
      if (expired) expiredReports.push(receipt.requestId);
      else outcomes.push(receipt.outcome ?? "pending");
    },
  };
  await tick(store, api, executor);
  const saved = await store.load();
  expect(effects).toBe(1);
  expect(saved.receipts.some((r) => r.requestId === pending.requestId && !r.outcome)).toBe(true);
  expect(saved.retired?.some((r) => r[0] === active.requestId)).toBe(true);
  expect(expiredReports).toContain(active.requestId);
  job = { requestId: replay.requestId, operation: replay.operation, request: replay.request } as Job;
  await tick(store, api, executor);
  expect(outcomes.at(-1)).toBe("completed");
  expect(effects).toBe(1);
  job = { request: active.request, requestId: crypto.randomUUID(), operation: "create" };
  await expect(tick(store, api, executor)).rejects.toThrow("Retired machine generation");
  expect(effects).toBe(1);
});

test("TTL index deduplicates active receipts, retires terminal history and rotates uncertain failures before mailbox polling", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const legacy = await f.store.load();
  delete legacy.activeTtl;
  const original = legacy.receipts[0] ?? fail();
  const terminal = {
    ...original,
    requestId: crypto.randomUUID(),
    request: { ...original.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() },
    expired: true as const,
    expiryReported: true as const,
  };
  const later = {
    ...original,
    requestId: crypto.randomUUID(),
    request: { ...original.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() },
  };
  legacy.receipts.push(
    { ...original, requestId: crypto.randomUUID(), operation: "resume", inputHash: "resume_input" },
    terminal,
    {
      ...original,
      request: terminal.request,
      requestId: crypto.randomUUID(),
      operation: "bootstrap",
      inputHash: "bootstrap_input",
    },
    later,
  );
  await f.store.save(legacy);
  const checked: string[] = [];
  let polls = 0;
  const executor: Executor = {
    ...f.executor,
    async stopIfExpired(request) {
      checked.push(request.generation);
      if (request.generation === original.request.generation) throw new Error("uncertain Docker outcome");
      return true;
    },
  };
  const api: Api = {
    ...f.api,
    async poll() {
      polls++;
      throw new Error("offline");
    },
    async result() {},
  };
  for (let i = 0; i < 4; i++) await expect(tick(f.store, api, executor)).rejects.toThrow("offline");
  expect(checked).toEqual([
    original.request.generation,
    later.request.generation,
    original.request.generation,
    original.request.generation,
  ]);
  expect(polls).toBe(4);
  expect((await f.store.load()).receipts).toHaveLength(5);
});

test.each(["stop", "delete", "expired", "resumed"] as const)(
  "legacy compacted %s history preserves only uncertain live TTL obligations",
  async (kind) => {
    const f = fixture();
    await tick(f.store, f.api, f.executor);
    const state = await f.store.load();
    delete state.activeTtl;
    const original = state.receipts[0] ?? fail();
    if (kind === "expired") {
      original.expired = true;
      original.expiryReported = true;
      state.receipts.push({
        ...original,
        operation: "bootstrap",
        inputHash: "bootstrap_input",
        requestId: crypto.randomUUID(),
      });
      const bootstrap = state.receipts[1] ?? fail();
      delete bootstrap.expired;
      delete bootstrap.expiryReported;
    } else {
      state.receipts.push({
        request: original.request,
        requestId: crypto.randomUUID(),
        operation: kind === "delete" ? "delete" : "stop",
        outcome: "completed",
      });
      if (kind === "resumed")
        state.receipts.push({
          ...original,
          operation: "resume",
          inputHash: "resume_input",
          requestId: crypto.randomUUID(),
        });
    }
    state.receipts.push(
      ...Array.from({ length: 4500 }, () => ({
        request: { ...original.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() },
        requestId: crypto.randomUUID(),
        operation: "delete" as const,
        outcome: "completed" as const,
      })),
    );
    compactReceipts(state);
    expect(state.retired?.length).toBeGreaterThan(0);
    await f.store.save(state);
    f.swept.length = 0;
    f.deny();
    await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("denied");
    expect(f.swept).toEqual(kind === "resumed" ? [original.request.generation] : []);
  },
);

test("durable retention cleans only stopped allocations after the deadline while offline and retries reconciliation", async () => {
  const f = fixture();
  let now = 1000;
  let stopped = false;
  let deletes = 0;
  let reports = 0;
  const executor: Executor = {
    create: async () => {},
    stop: async () => {},
    delete: async () => {},
    stopIfExpired: async () => false,
    isStopped: async () => stopped,
    isRunning: async () => !stopped,
    deleteStopped: async () => {
      deletes++;
    },
  };
  const api: Api = {
    register: async () => {
      throw Error("unused");
    },
    poll: async () => ({ job: f.job }),
    result: async () => {},
    cleaned: async () => {
      reports++;
      throw Error("offline");
    },
  };
  await tick(f.store, api, executor, false, () => now);
  stopped = true;
  api.poll = async () => {
    throw Error("offline");
  };
  await tick(f.store, api, executor, false, () => now).catch(() => {});
  expect((await f.store.load()).retention?.[0]?.deadline).toBe(86401000);
  now = 86400999;
  await tick(f.store, api, executor, false, () => now).catch(() => {});
  expect(deletes).toBe(0);
  now++;
  await tick(f.store, api, executor, false, () => now).catch(() => {});
  expect(deletes).toBe(1);
  expect(reports).toBe(1);
  api.cleaned = async () => {
    reports++;
  };
  stopped = false;
  await tick(f.store, api, executor, false, () => now).catch(() => {});
  expect(deletes).toBe(1);
  expect(reports).toBe(2);
  expect((await f.store.load()).retention).toEqual([]);
});

test("default retention reclaims expired stopped workspaces with ample free disk", async () => {
  const f = fixture("stop");
  f.job.request.expiresAt = 1000;
  await tick(f.store, f.api, f.executor, false, () => 0);
  f.api.poll = async () => ({ job: null });
  f.executor.isStopped = async () => true;
  f.executor.diskFreeBytes = async () => 20_000_000_000;
  let deletes = 0;
  f.executor.deleteStopped = async () => {
    deletes++;
  };
  await tick(f.store, f.api, f.executor, false, () => 2000);
  expect(deletes).toBe(1);
});

test("physical resume cancels retention even when its RPC outcome was uncertain", async () => {
  const f = fixture();
  let stopped = true;
  let now = 10;
  let deletes = 0;
  const executor: Executor = {
    create: async () => {},
    stop: async () => {},
    delete: async () => {},
    stopIfExpired: async () => false,
    isStopped: async () => stopped,
    isRunning: async () => !stopped,
    deleteStopped: async () => {
      deletes++;
    },
  };
  const api: Api = {
    register: async () => {
      throw Error("unused");
    },
    poll: async () => ({ job: f.job }),
    result: async () => {},
  };
  await tick(f.store, api, executor, false, () => now);
  await tick(f.store, api, executor, false, () => now);
  expect((await f.store.load()).retention).toHaveLength(1);
  stopped = false;
  now += 86400000;
  await tick(f.store, api, executor, false, () => now);
  expect(deletes).toBe(0);
  expect((await f.store.load()).retention).toEqual([]);
});

test("retention rotates failed deletions and runs local TTL before bounded offline reports", async () => {
  const f = fixture();
  const order: string[] = [];
  const executor: Executor = {
    create: async () => {},
    stop: async () => {},
    delete: async () => {},
    stopIfExpired: async (request) => {
      order.push(`ttl:${request.sandboxId}`);
      return false;
    },
    deleteStopped: async (request) => {
      order.push(`delete:${request.sandboxId}`);
      if (request.sandboxId === firstId) throw Error("Docker refused");
    },
  };
  const api: Api = {
    register: async () => {
      throw Error("unused");
    },
    poll: async () => ({ job: f.job }),
    result: async () => {},
    cleaned: async () => {
      order.push("report");
      throw Error("offline");
    },
  };
  const firstId = f.job.request.sandboxId;
  await tick(f.store, api, executor, false, () => 100);
  f.job.requestId = crypto.randomUUID();
  f.job.request = { ...f.job.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() };
  const secondId = f.job.request.sandboxId;
  await tick(f.store, api, executor, false, () => 100);
  const state = await f.store.load();
  state.retention = state.receipts.map((receipt) => ({
    request: receipt.request,
    requestId: receipt.requestId,
    deadline: 100,
  }));
  await f.store.save(state);
  api.poll = async () => {
    throw Error("offline");
  };
  order.length = 0;
  await tick(f.store, api, executor, false, () => 100).catch(() => {});
  expect(order).toEqual([`delete:${firstId}`, `ttl:${firstId}`]);
  order.length = 0;
  await tick(f.store, api, executor, false, () => 100).catch(() => {});
  expect(order).toEqual([`delete:${secondId}`, `ttl:${secondId}`, "report"]);
  expect((await f.store.load()).retention?.[1]?.deleted).toBe(true);
});

test("server retention override persists and shifts pending deadlines without resetting their stopped age", async () => {
  const f = fixture();
  f.job.request.expiresAt = 15000000;
  await tick(f.store, f.api, f.executor, false, () => 0);
  const state = await f.store.load();
  state.retentionSeconds = 86400;
  state.retention = [{ request: f.job.request, requestId: f.job.requestId, deadline: 100000000 }];
  await f.store.save(state);
  f.api.poll = async () => ({ job: f.job, retentionSeconds: 3600 });
  await tick(f.store, f.api, f.executor);
  expect((await f.store.load()).retentionSeconds).toBe(3600);
  expect((await f.store.load()).retentionPolicyFromServer).toBe(true);
  expect((await f.store.load()).retention?.[0]?.deadline).toBe(17200000);
});

test.each([false, true])(
  "complete allocation loss reconciles durable admission (failed create: %s)",
  async (failed) => {
    const f = fixture();
    if (failed) f.failExecution();
    await tick(f.store, f.api, f.executor);
    let absent = false;
    let online = false;
    const reports: string[] = [];
    f.executor.isAbsent = async () => absent;
    f.executor.isStopped = async () => false;
    f.api.cleaned = async (_state, requestId) => {
      if (!online) throw Error("offline");
      reports.push(requestId);
    };
    f.deny();
    absent = true;
    await tick(f.store, f.api, f.executor).catch(() => {});
    expect((await f.store.load()).retention?.[0]?.deleted).toBe(true);
    online = true;
    await tick(f.store, f.api, f.executor).catch(() => {});
    await tick(f.store, f.api, f.executor).catch(() => {});
    expect(reports).toEqual([f.job.requestId]);
    expect((await f.store.load()).retention).toEqual([]);
    expect(f.executed).toEqual(["create"]);
  },
);
test.each(["stop", "create", "resume"] as const)(
  "compacting %s receipts before discovery preserves every generation across restart",
  async (operation) => {
    const f = fixture();
    const state = await f.store.load();
    state.retentionSeconds = 0;
    state.receipts = Array.from({ length: 3 }, () => ({
      operation,
      inputHash: "resume_input",
      requestId: crypto.randomUUID(),
      request: {
        ...f.job.request,
        sandboxId: crypto.randomUUID(),
        generation: crypto.randomUUID(),
        image: "x".repeat(400000),
      },
      outcome: "completed" as const,
      ...(operation === "stop" ? {} : { expired: true as const, expiryReported: true as const }),
    }));
    const expected = state.receipts.map((r) => r.request.generation).sort();
    const store: Store = {
      load: () => f.store.load(),
      async save(next) {
        compactReceipts(next);
        await f.store.save(next);
      },
    };
    await store.save(state);
    const deleted: string[] = [];
    const executor: Executor = {
      ...f.executor,
      isStopped: async () => true,
      deleteStopped: async (request) => {
        deleted.push(request.generation);
      },
    };
    const api: Api = { ...f.api, poll: async () => ({ job: null }) };
    for (let i = 0; i < 3; i++) await tick(store, api, executor, false, () => 1000);
    expect(deleted.sort()).toEqual(expected);
  },
);

test("expiry report compaction preserves an unobserved allocation across restart", async () => {
  const f = fixture();
  const state = await f.store.load();
  state.retentionSeconds = 0;
  state.receipts = [0, 1].map(() => ({
    operation: "create" as const,
    requestId: crypto.randomUUID(),
    request: {
      ...f.job.request,
      sandboxId: crypto.randomUUID(),
      generation: crypto.randomUUID(),
      image: "x".repeat(600000),
    },
    outcome: "completed" as const,
    expired: true as const,
  }));
  const expected = state.receipts.map((r) => r.request.generation).sort();
  await f.store.save(state);
  const store: Store = {
    load: () => f.store.load(),
    async save(next) {
      compactReceipts(next);
      await f.store.save(next);
    },
  };
  const deleted: string[] = [];
  let observed = false;
  const executor: Executor = {
    ...f.executor,
    isStopped: async () => observed,
    deleteStopped: async (request) => {
      deleted.push(request.generation);
    },
  };
  const api: Api = { ...f.api, poll: async () => ({ job: null }), result: async () => {} };
  await tick(store, api, executor, false, () => 1000);
  expect((await store.load()).receipts.some((r) => r.expiryReported)).toBe(true);
  observed = true;
  for (let i = 0; i < 2; i++) await tick(store, api, executor, false, () => 1000);
  expect(deleted.sort()).toEqual(expected);
});

test.each([false, true])(
  "physical expiry skips future deadlines and caps concurrent checks (closing: %s)",
  async (closing) => {
    const { store, api, executor, job } = fixture();
    job.request.expiresAt = 100_000;
    executor.create = async () => ({ expiresAt: 60_000 });
    await tick(store, api, executor, false, () => 0);
    const state = await store.load();
    const original = state.receipts[0] ?? fail();
    state.receipts = Array.from({ length: 9 }, () => ({
      ...original,
      requestId: crypto.randomUUID(),
      request: { ...original.request, generation: crypto.randomUUID() },
    }));
    state.activeTtl = state.receipts.map(({ requestId }) => requestId);
    await store.save(state);
    let time = 59_999;
    let calls = 0;
    let running = 0;
    let peak = 0;
    const gate = Promise.withResolvers<void>();
    executor.stopIfExpired = async () => {
      calls++;
      peak = Math.max(peak, ++running);
      await gate.promise;
      running--;
    };
    const expiry = createPhysicalExpirySweep(store, executor, () => time);
    await expiry.sweep();
    expect(calls).toBe(0);
    time++;
    await expiry.sweep();
    await expiry.sweep();
    expect(calls).toBe(4);
    expect(await expiry.stopIfExpired(state.receipts[8]?.request ?? fail())).toBe(false);
    if (closing) expiry.close();
    gate.resolve();
    await expiry.drain();
    expect(calls).toBe(closing ? 4 : 9);
    expect(peak).toBe(4);
  },
);

test("physical expiry stops every generation while create is stalled without racing state persistence", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const second = fixture();
  await f.store.save({
    ...f.state(),
    activeTtl: [f.job.requestId, second.job.requestId],
    receipts: [
      ...f.state().receipts,
      { requestId: second.job.requestId, request: second.job.request, operation: "create", outcome: "completed" },
    ],
  });
  const finish = Promise.withResolvers<void>();
  const slowInspection = Promise.withResolvers<void>();
  const blocked = fixture();
  f.api.poll = async () => ({ job: blocked.job, held: true });
  f.executor.create = async () => {
    await finish.promise;
  };
  let pending: Promise<void> | undefined;
  await tick(f.store, f.api, f.executor, false, Date.now, {
    dispatch: (_job, work) => {
      pending = work;
    },
  });
  const before = structuredClone(f.state());
  const stopped: string[] = [];
  let time = 0;
  let checks = 0;
  let blockedChecks = 0;
  const observed = Promise.withResolvers<void>();
  f.executor.stopIfExpired = async (request) => {
    if (request.generation === blocked.job.request.generation) {
      blockedChecks++;
      await slowInspection.promise;
    }
    checks++;
    if (time >= 5) stopped.push(request.generation);
    if (request.generation === second.job.request.generation) observed.resolve();
    return true;
  };
  const expiry = createPhysicalExpirySweep(f.store, f.executor);
  await expiry.sweep();
  await observed.promise;
  expect(stopped).toEqual([]);
  expect(f.state()).toEqual(before);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(checks).toBe(2);
  const newlyAdmitted = fixture();
  const updated = await f.store.load();
  updated.receipts.push({
    inputHash: "resume_input",
    requestId: newlyAdmitted.job.requestId,
    request: newlyAdmitted.job.request,
    operation: "resume",
    outcome: "completed",
  });
  updated.activeTtl?.push(newlyAdmitted.job.requestId);
  await f.store.save(updated);
  const afterAdmission = structuredClone(f.state());
  time = 10;
  await expiry.sweep();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(checks).toBe(5);
  expect(blockedChecks).toBe(1);
  expect(stopped).toContain(newlyAdmitted.job.request.generation);
  expect(stopped).toContain(f.job.request.generation);
  expect(stopped).toContain(second.job.request.generation);
  expect(f.state()).toEqual(afterAdmission);
  slowInspection.resolve();
  await expiry.drain();
  finish.resolve();
  await pending;
  await tick(f.store, f.api, f.executor);
  expect(f.state().receipts.find((r) => r.requestId === second.job.requestId)?.expired).toBe(true);
});

test("compaction retires reconciled absence without dropping undiscovered allocations", async () => {
  const f = fixture();
  const state = await f.store.load();
  state.receipts = [true, false].map((cleaned) => ({
    requestId: crypto.randomUUID(),
    operation: "create" as const,
    outcome: "completed" as const,
    expired: true as const,
    expiryReported: true as const,
    ...(cleaned ? { cleaned: true as const } : {}),
    request: {
      ...f.job.request,
      generation: crypto.randomUUID(),
      image: "x".repeat(600000),
    },
  }));
  const [reconciled, undiscovered] = state.receipts;
  compactReceipts(state);
  expect(state.receipts.map((r) => r.requestId)).toEqual([undiscovered!.requestId]);
  expect(state.retired?.map((r) => r[0])).toEqual([reconciled!.requestId]);
});

test("a queued resume is observed before a due local retention deletion", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const order: string[] = [];
  const executor: Executor = {
    ...f.executor,
    async resume() {
      order.push("resume");
    },
    async deleteStopped() {
      order.push("delete");
    },
    startRuntime: async () => {
      order.push("startRuntime");
    },
  };
  const state = await f.store.load();
  state.retention = [{ request: f.job.request, requestId: f.job.requestId, deadline: 0 }];
  await f.store.save(state);
  const resume: Job = {
    requestId: crypto.randomUUID(),
    operation: "resume",
    request: f.job.request,
    bootstrap: {
      serverUrl: "https://armada.example",
      artifact: { sha256: "b".repeat(64), bytes: 123 },
      enrolmentToken: `armada_enrol_${"c".repeat(64)}`,
    },
  };
  f.api.poll = async () => {
    order.push("poll");
    return { job: resume };
  };
  await tick(f.store, f.api, executor, false, () => 0);
  expect(order).toEqual(["poll", "resume", "startRuntime"]);
  expect((await f.store.load()).retention).toEqual([]);
});

test("a resume does not drop an already deleted entry's pending cleaned report", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const state = await f.store.load();
  state.retention = [{ request: f.job.request, requestId: f.job.requestId, deadline: 0, deleted: true }];
  await f.store.save(state);
  const reports: string[] = [];
  const resume: Job = {
    requestId: crypto.randomUUID(),
    operation: "resume",
    request: f.job.request,
    bootstrap: {
      serverUrl: "https://armada.example",
      artifact: { sha256: "b".repeat(64), bytes: 123 },
      enrolmentToken: `armada_enrol_${"c".repeat(64)}`,
    },
  };
  f.api.poll = async () => ({ job: resume });
  f.api.cleaned = async (_state, requestId) => {
    reports.push(requestId);
  };
  await tick(f.store, f.api, f.executor, false, () => 0);
  expect(reports).toEqual([f.job.requestId]);
  expect((await f.store.load()).retention).toEqual([]);
});

test("a resume behind another mailbox job still cancels its generation's due retention deletion", async () => {
  const f = fixture();
  await tick(f.store, f.api, f.executor);
  const order: string[] = [];
  const executor: Executor = {
    ...f.executor,
    async resume() {
      order.push("resume");
    },
    async deleteStopped() {
      order.push("delete");
    },
    async stop() {
      order.push("stop");
    },
    startRuntime: async () => {
      order.push("startRuntime");
    },
  };
  const state = await f.store.load();
  state.retention = [{ request: f.job.request, requestId: f.job.requestId, deadline: 0 }];
  await f.store.save(state);
  const resume: Job = {
    requestId: crypto.randomUUID(),
    operation: "resume",
    request: f.job.request,
    bootstrap: {
      serverUrl: "https://armada.example",
      artifact: { sha256: "b".repeat(64), bytes: 123 },
      enrolmentToken: `armada_enrol_${"c".repeat(64)}`,
    },
  };
  const unrelated: Job = {
    requestId: crypto.randomUUID(),
    operation: "stop",
    request: { ...f.job.request, sandboxId: crypto.randomUUID(), generation: crypto.randomUUID() },
  };
  let polls = 0;
  f.api.poll = async () => {
    order.push("poll");
    polls++;
    return {
      job: polls === 1 ? unrelated : resume,
      pendingStarts: [{ sandboxId: resume.request.sandboxId, generation: resume.request.generation }],
    };
  };
  await tick(f.store, f.api, executor, false, () => 0);
  expect(order).not.toContain("delete");
  expect((await f.store.load()).retention).toEqual([]);
});

test("an abandoned resume claim releases at immutable expiry for default cleanup", async () => {
  const f = fixture();
  f.job.request.expiresAt = 1000;
  await tick(f.store, f.api, f.executor, false, () => 0);
  const state = await f.store.load();
  state.retentionSeconds = 1;
  state.retention = [{ request: f.job.request, requestId: f.job.requestId, deadline: 10 }];
  await f.store.save(state);
  const requestId = crypto.randomUUID();
  let offline = false;
  const acknowledgements: boolean[] = [];
  let deleted = false;
  f.api.poll = async () => {
    if (offline) throw Error("offline");
    return {
      job: null,
      pendingStarts: [{ sandboxId: f.job.request.sandboxId, generation: f.job.request.generation }],
      resumeClaims: [{ requestId, sandboxId: f.job.request.sandboxId, generation: f.job.request.generation }],
    };
  };
  f.api.claim = async (_state, _requestId, accepted) => {
    acknowledgements.push(accepted);
  };
  f.executor.isStopped = async () => true;
  f.executor.deleteStopped = async () => {
    deleted = true;
  };
  await tick(f.store, f.api, f.executor, false, () => 9);
  expect(acknowledgements).toEqual([true]);
  offline = true;
  await expect(tick(f.store, f.api, f.executor, false, () => 999)).rejects.toThrow("offline");
  expect((await f.store.load()).retention).toEqual([]);
  await expect(tick(f.store, f.api, f.executor, false, () => 1000)).rejects.toThrow("offline");
  expect((await f.store.load()).resumeClaims?.[0]?.active).toBe(false);
  expect((await f.store.load()).retention?.[0]?.deadline).toBe(1000);
  expect(deleted).toBe(true);
  const compacted = await f.store.load();
  const original = compacted.receipts.find((receipt) => receipt.requestId === f.job.requestId)!;
  original.expired = true;
  original.expiryReported = true;
  compacted.receipts.push({
    requestId: crypto.randomUUID(),
    operation: "buildSnapshot",
    inputHash: "c".repeat(64),
    request: { ...f.job.request, sandboxId: crypto.randomUUID(), image: "x".repeat(1100000) },
    outcome: "completed",
  });
  compactReceipts(compacted);
  expect(compacted.receipts.some((receipt) => receipt.requestId === f.job.requestId)).toBe(false);
  await f.store.save(compacted);
  offline = false;
  await tick(f.store, f.api, f.executor, false, () => 1999);
  expect(acknowledgements).toEqual([true]);
  expect(deleted).toBe(true);
  offline = true;
  await expect(tick(f.store, f.api, f.executor, false, () => 2000)).rejects.toThrow("offline");
  expect(deleted).toBe(true);
});

test("disk pressure reclaims oldest eligible workspaces until the floor, preserving claims and uncertain ownership", async () => {
  const f = fixture();
  const state = await f.store.load();
  const requests = Array.from({ length: 7 }, () => ({
    ...f.job.request,
    sandboxId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
  }));
  state.receipts = requests.map((request) => ({
    requestId: crypto.randomUUID(),
    request,
    operation: "stop",
    outcome: "completed",
  }));
  state.retention = state.receipts.map((receipt, i) => ({
    request: receipt.request,
    requestId: receipt.requestId,
    deadline: 10000 + i,
  }));
  state.resumeClaims = [{ requestId: crypto.randomUUID(), ...requests[0]!, accepted: true, active: true }];
  await f.store.save(state);
  f.api.poll = async () => ({ job: null, pendingStarts: [requests[1]!] });
  let free = 1;
  const removed: string[] = [];
  f.executor.diskFreeBytes = async () => free;
  f.executor.stoppedAt = async (request) => (request.generation === requests[5]!.generation ? 1 : 2);
  f.executor.isStopped = async (request) => {
    if (request === undefined) throw Error("missing request");
    if (request.generation === requests[2]!.generation) throw Error("foreign ownership");
    return request.generation !== requests[3]!.generation;
  };
  f.executor.deleteStopped = async (request) => {
    expect(
      (await f.store.load()).retention?.find((entry) => entry.request.generation === request.generation)
        ?.cleanupAuthorized,
    ).toBe(true);
    removed.push(request.generation);
    if (removed.length === 2) free = 10_000_000_000;
  };
  await tick(f.store, f.api, f.executor, false, () => 100);
  expect(removed).toEqual([requests[5]!.generation, requests[4]!.generation]);
  expect(
    (await f.store.load()).retention?.filter((entry) => entry.deleted).map((entry) => entry.cleanupReason),
  ).toEqual(["disk_pressure", "disk_pressure"]);
});

test("failed pressure image cleanup cannot suppress durable workspace-loss reporting", async () => {
  const f = fixture();
  const state = await f.store.load();
  state.retention = [
    { request: f.job.request, requestId: f.job.requestId, deadline: 0, deleted: true, cleanupReason: "disk_pressure" },
  ];
  await f.store.save(state);
  f.api.poll = async () => ({ job: null });
  f.executor.diskFreeBytes = async () => 0;
  f.executor.cleanupImages = async () => {
    throw Error("inventory unavailable");
  };
  const reasons: (string | undefined)[] = [];
  f.api.cleaned = async (_state, _id, reason) => {
    reasons.push(reason);
  };
  await tick(f.store, f.api, f.executor, false, () => 100);
  expect(reasons).toEqual(["disk_pressure"]);
  expect((await f.store.load()).retention).toEqual([]);
});

test("the mailbox loop drains ready jobs without idling and runs another sandbox's job while one executes", async () => {
  const a = fixture();
  const b = fixture();
  let state = a.state();
  const store: Store = {
    async load() {
      return structuredClone(state);
    },
    async save(next) {
      state = structuredClone(next);
    },
  };
  const queue = [a.job, b.job];
  const acknowledged: string[] = [];
  const polls: { waitSeconds: number | undefined; running: string[] | undefined }[] = [];
  let changed = Promise.withResolvers<void>();
  const api: Api = {
    async register() {
      throw new Error("unused");
    },
    async poll(_state, options) {
      polls.push({ waitSeconds: options?.waitSeconds, running: options?.running });
      const job = queue.find(
        (item) => !acknowledged.includes(item.requestId) && !options?.running?.includes(item.requestId),
      );
      if (job) return { job: structuredClone(job), held: true };
      if (acknowledged.length < queue.length) await changed.promise;
      return { job: null, held: true };
    },
    async result(_state, receipt) {
      acknowledged.push(receipt.requestId);
      changed.resolve();
      changed = Promise.withResolvers<void>();
    },
  };
  const releaseFirst = Promise.withResolvers<void>();
  let firstPendingWhileSecondRan = false;
  const finished = new Set<string>();
  const executor: Executor = {
    async create(request) {
      if (request.sandboxId === a.job.request.sandboxId) await releaseFirst.promise;
      else {
        firstPendingWhileSecondRan = !finished.has(a.job.request.sandboxId);
        releaseFirst.resolve();
      }
      finished.add(request.sandboxId);
    },
    stop: async () => {},
    delete: async () => {},
    stopIfExpired: async () => {},
  };
  const sleeps: number[] = [];
  await runJobs(store, api, executor, {
    stopping: () => acknowledged.length === 2,
    async sleep(ms) {
      sleeps.push(ms);
    },
  });
  expect(firstPendingWhileSecondRan).toBe(true);
  expect(sleeps).toEqual([]);
  expect(polls[0]).toEqual({ waitSeconds: 20, running: [] });
  expect(polls[1]).toEqual({ waitSeconds: 20, running: [a.job.requestId] });
  expect(state.receipts.map((receipt) => receipt.outcome)).toEqual(["completed", "completed"]);
});

test.each(["create", "bootstrap"] as const)(
  "a full uncertain cleanup exclusion window still yields to unrelated %s work",
  async (operation) => {
    const { store, api, executor } = fixture("stop");
    const unrelated = fixture("create", operation === "bootstrap" ? bootstrapDescriptor() : undefined).job;
    const cleanups = Array.from({ length: 17 }, () => fixture("stop").job);
    const queue = [...cleanups, unrelated];
    let settled = Promise.withResolvers<void>();
    let stopped = false;
    let polls = 0;
    const attempted: string[] = [];
    const completed: string[] = [];
    let cleanupsBeforeStartup = 0;
    api.poll = async (_state, options) => {
      stopped = ++polls === queue.length + 1;
      expect(options?.running?.length).toBeLessThanOrEqual(16);
      const eligible = queue.filter(
        (entry) => !completed.includes(entry.requestId) && !options?.running?.includes(entry.requestId),
      );
      const startup = options?.preferStartup
        ? eligible.find((entry) => entry.operation === "create" || entry.operation === "bootstrap")
        : undefined;
      return { job: startup ?? eligible[0] ?? null, held: true };
    };
    executor.stop = async (request) => {
      attempted.push(request.sandboxId);
      throw new DockerMachineError("docker_failed");
    };
    executor.create = async () => {};
    executor.startRuntime = async () => {};
    api.result = async (_state, receipt) => {
      cleanupsBeforeStartup = attempted.length;
      completed.push(receipt.requestId);
      settled.resolve();
    };
    await runJobs(store, api, executor, {
      stopping: () => stopped,
      async beforeTick() {
        if (polls === 0) return;
        await settled.promise;
        settled = Promise.withResolvers<void>();
        await Promise.resolve();
      },
      failed: () => settled.resolve(),
      sleep: async () => {
        throw new Error("Unexpected idle");
      },
      now: () => 0,
    });
    expect(completed).toEqual([unrelated.requestId]);
    expect(cleanupsBeforeStartup).toBe(16);
    expect(attempted.filter((id) => id === cleanups[0]?.request.sandboxId)).toHaveLength(2);
  },
);

test("an early disk-floor refusal retries admission after reclaiming a stopped workspace", async () => {
  const f = fixture();
  const retained = fixture("stop").job;
  const state = await f.store.load();
  state.retention = [{ request: retained.request, requestId: retained.requestId, deadline: 0 }];
  await f.store.save(state);
  let reclaimed = false;
  let attempts = 0;
  f.executor.diskFreeBytes = async () => (reclaimed ? 20_000_000_000 : 0);
  f.executor.isStopped = async () => true;
  f.executor.deleteStopped = async () => {
    reclaimed = true;
  };
  f.executor.create = async () => {
    attempts++;
    if (!reclaimed) throw new DockerDiskFloorError();
  };
  await tick(f.store, f.api, f.executor);
  expect(reclaimed).toBe(true);
  expect(attempts).toBe(2);
  expect(f.acknowledgements).toEqual(["completed"]);
});

test("runJobs dispatches before housekeeping and polls at capacity without admitting a fifth job", async () => {
  const { store, api, executor } = fixture();
  const jobs = Array.from({ length: 5 }, () => fixture().job);
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  let polls = 0;
  let paused = false;
  api.poll = async (_state, options) => {
    if (polls === 4) {
      expect(options?.saturated).toBe(true);
      expect(options?.running).toEqual(jobs.slice(0, 4).map(({ requestId }) => requestId));
    }
    return { job: jobs[polls++] ?? null, held: true };
  };
  executor.create = async (request) => {
    started.push(request.sandboxId);
    await release.promise;
  };
  executor.diskFreeBytes = async () => {
    expect(polls).toBeLessThanOrEqual(4);
    expect(started).toHaveLength(polls);
    return null;
  };
  await runJobs(store, api, executor, {
    stopping: () => paused,
    async sleep() {
      paused = true;
      release.resolve();
    },
    failed: (_what, _phase, error) => {
      throw error;
    },
  });
  expect(polls).toBe(5);
  expect(started).toEqual(jobs.slice(0, 4).map(({ request }) => request.sandboxId));
  expect((await store.load()).receipts).toHaveLength(4);
});

test("runJobs admits the job a held poll returns once its sandbox's running job completed during the hold", async () => {
  const request = {
    sandboxId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
    image: `debian@sha256:${"a".repeat(64)}`,
    ttlSeconds: 60,
  };
  const create: Job = { requestId: crypto.randomUUID(), operation: "create", request };
  const stop: Job = { requestId: crypto.randomUUID(), operation: "stop", request };
  let state: State = {
    server: "https://armada.example",
    installationId: crypto.randomUUID(),
    hostId: crypto.randomUUID(),
    hostToken: "a".repeat(64),
    receipts: [],
  };
  const store: Store = {
    load: async () => structuredClone(state),
    save: async (next) => {
      state = structuredClone(next);
    },
  };
  const acknowledged: string[] = [];
  let changed = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const delivered: string[] = [];
  const api: Api = {
    async register() {
      throw new Error("unused");
    },
    async poll(_state, options) {
      const running = options?.running ?? [];
      if (running.length) held.resolve();
      for (;;) {
        const blocked = (job: Job) =>
          [create, stop].some(
            (other) =>
              running.includes(other.requestId) &&
              !acknowledged.includes(other.requestId) &&
              other.request.sandboxId === job.request.sandboxId,
          );
        const job = [create, stop].find((item) => !acknowledged.includes(item.requestId) && !blocked(item));
        if (job) {
          delivered.push(job.requestId);
          return { job: structuredClone(job), held: true };
        }
        if (acknowledged.length === 2) return { job: null, held: true };
        await changed.promise;
      }
    },
    async result(_state, receipt) {
      acknowledged.push(receipt.requestId);
      changed.resolve();
      changed = Promise.withResolvers<void>();
    },
  };
  const executor: Executor = {
    create: async () => held.promise,
    stop: async () => {},
    delete: async () => {},
    stopIfExpired: async () => {},
  };
  const sleeps: number[] = [];
  await runJobs(store, api, executor, {
    stopping: () => acknowledged.length === 2,
    async sleep(ms) {
      sleeps.push(ms);
    },
  });
  expect(sleeps).toEqual([]);
  expect(acknowledged).toEqual([create.requestId, stop.requestId]);
  expect(delivered).toEqual([create.requestId, stop.requestId]);
  expect(state.receipts.map((receipt) => receipt.outcome)).toEqual(["completed", "completed"]);
});

test("a re-delivered job that is still executing here is neither run again nor recovered as uncertain", async () => {
  const f = fixture();
  const api: Api = {
    ...f.api,
    poll: async (state, options) => ({ ...(await f.api.poll(state, options)), held: true }),
  };
  let work: Promise<void> | undefined;
  expect(
    await tick(f.store, api, f.executor, false, Date.now, {
      dispatch: (_job, running) => {
        work = running;
      },
    }),
  ).toBe("worked");
  expect(await tick(f.store, api, f.executor, false, Date.now, { running: new Set([f.job.requestId]) })).toBe("busy");
  await work;
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["completed"]);
});

test("against a server that cannot hold a poll, jobs run serially and none is admitted beside running work", async () => {
  const f = fixture();
  const dispatched: string[] = [];
  const dispatch = (job: Job) => {
    dispatched.push(job.requestId);
  };
  expect(await tick(f.store, f.api, f.executor, false, Date.now, { dispatch })).toBe("worked");
  expect(dispatched).toEqual([]);
  expect(f.acknowledgements).toEqual(["completed"]);
  const other = crypto.randomUUID();
  const receipts = f.state().receipts.length;
  expect(await tick(f.store, f.api, f.executor, false, Date.now, { dispatch, running: new Set([other]) })).toBe("busy");
  expect(f.state().receipts).toHaveLength(receipts);
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["completed"]);
});

test("held polls report running work without retrying a refused request", async () => {
  const f = fixture();
  const startupPreferences: (string | null)[] = [];
  const bodies: Record<string, unknown>[] = [];
  const api = httpApi(
    Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        startupPreferences.push(new Headers(init?.headers).get(DOCKER_HOST_PREFER_STARTUP_HEADER));
        if ("waitSeconds" in body) return new Response(null, { status: 400 });
        return Response.json({ job: null });
      },
      { preconnect: fetch.preconnect },
    ),
    async () => ({ cpus: 8, memoryBytes: 32 * 1024 ** 3 }),
  );
  const running = crypto.randomUUID();
  await expect(
    api.poll(await f.store.load(), { skipSnapshots: true, waitSeconds: 20, running: [running], preferStartup: true }),
  ).rejects.toThrow();
  expect(bodies).toHaveLength(1);
  expect(startupPreferences).toEqual(["1"]);
  expect(bodies[0]).not.toHaveProperty("preferStartup");
  expect(bodies[0]).toMatchObject({ waitSeconds: 1, running: [running], resumeClaimProtocol: 1 });
  expect(bodies[0]).not.toHaveProperty("skipSnapshots");
});

test("a saturated heartbeat uses a short poll without requesting restore delivery", async () => {
  const {
    store,
    job: { requestId },
  } = fixture();
  const api = httpApi(
    Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("x-armada-durable-volume")).toBe("1");
        expect(headers.get("x-armada-docker-host-restore")).toBeNull();
        expect(headers.get("x-armada-docker-host-restore-recovery")).toBe("1");
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ skipSnapshots: true, running: [requestId] });
        expect(body).not.toHaveProperty("waitSeconds");
        return Response.json({ job: null });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  await api.poll(await store.load(), { saturated: true, waitSeconds: 20, running: [requestId] });
});

test("a ledger that cannot be saved before a held poll never overwrites a completion saved during it", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const executor: Executor = {
    ...f.executor,
    async create(request) {
      await gate.promise;
      await f.executor.create(request);
    },
  };
  let failNextSave = false;
  const store: Store = {
    load: () => f.store.load(),
    async save(next) {
      if (failNextSave) {
        failNextSave = false;
        throw new Error("disk unavailable");
      }
      await f.store.save(next);
    },
  };
  let work: Promise<void> | undefined;
  let lostAck = true;
  const api: Api = {
    ...f.api,
    async poll(state, options) {
      if (options?.running?.length) {
        gate.resolve();
        await work?.catch(() => {});
        return { job: null, held: true };
      }
      return { ...(await f.api.poll(state, options)), held: true };
    },
    async result(state, receipt, ...rest) {
      if (lostAck) {
        lostAck = false;
        throw new Error("ACK lost");
      }
      await f.api.result(state, receipt, ...rest);
    },
  };
  const dispatch = (_job: Job, running: Promise<void>) => {
    work = running;
  };
  expect(await tick(store, api, executor, false, Date.now, { dispatch })).toBe("worked");
  const legacy = await f.store.load();
  legacy.retention = [
    { request: fixture().job.request, requestId: crypto.randomUUID(), deadline: Date.now() + 3600000 },
  ];
  await f.store.save(legacy);
  failNextSave = true;
  const blocked = tick(store, api, executor, false, Date.now, { dispatch, running: new Set([f.job.requestId]) });
  await expect(blocked).rejects.toThrow("disk unavailable");
  gate.resolve();
  await expect(work).rejects.toThrow("ACK lost");
  expect(f.state().receipts.find((receipt) => receipt.requestId === f.job.requestId)?.outcome).toBe("completed");
  expect(await tick(store, api, executor, false, Date.now, { dispatch })).toBe("worked");
  await work;
  expect(f.executed).toEqual(["create"]);
  expect(f.acknowledgements).toEqual(["completed"]);
});

test("a job of a sandbox whose operation still runs here waits, even if the server already freed the sandbox", async () => {
  const f = fixture("stop");
  const api: Api = {
    ...f.api,
    poll: async (state, options) => ({ ...(await f.api.poll(state, options)), held: true }),
  };
  const running = new Set([crypto.randomUUID()]);
  const options = { running, sandboxes: new Set([f.job.request.sandboxId]), dispatch: () => {} };
  expect(await tick(f.store, api, f.executor, false, Date.now, options)).toBe("busy");
  expect(f.state().receipts).toEqual([]);
  expect(f.executed).toEqual([]);
});

test.each(["launch", "build"])(
  "a verified update drains an in-flight %s and skips the newly offered job",
  async (kind) => {
    const f = fixture();
    const next = fixture();
    const build: Job = {
      ...f.job,
      operation: "buildSnapshot",
      request: { ...f.job.request, expiresAt: 3600000 },
      build: {
        id: f.job.request.sandboxId,
        armadaVersion: "2.29.0",
        ownerId: crypto.randomUUID(),
        visibility: "private",
        token: "offline-snapshot-access",
        config: {
          repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }],
          init: [],
        },
      },
    };
    const started = Promise.withResolvers<void>();
    const offered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let polls = 0;
    let draining = false;
    let completed = false;
    const launched: string[] = [];
    f.api.poll = async () =>
      ++polls === 1
        ? { job: kind === "build" ? build : f.job, held: true }
        : { job: next.job, held: true, targetVersion: "999999999.0.0" };
    f.executor.create = async (request) => {
      launched.push(request.sandboxId);
      started.resolve();
      await finish.promise;
    };
    f.executor.buildSnapshot = async () => {
      started.resolve();
      await finish.promise;
      return { imageId: `sha256:${"b".repeat(64)}`, baselineVersion: 1 };
    };
    const loop = runJobs(f.store, f.api, f.executor, {
      stopping: () => draining,
      sleep: async () => {
        throw Error("Unexpected idle while draining");
      },
      async update(_state, target) {
        if (!target) return false;
        await started.promise;
        draining = true;
        offered.resolve();
        return true;
      },
      now: () => 0,
    }).then(() => {
      completed = true;
    });
    await Promise.race([offered.promise, loop]);
    expect(completed).toBe(false);
    finish.resolve();
    await loop;
    expect(f.acknowledgements).toEqual(["completed"]);
    expect(launched).toEqual(kind === "launch" ? [f.job.request.sandboxId] : []);
    expect(polls).toBe(2);
  },
);

test("the daemon sends a rollback result on its authenticated poll", async () => {
  const { store } = fixture();
  const headers: Headers[] = [];
  const api = httpApi(
    Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        headers.push(new Headers(init?.headers));
        return Response.json({ job: null });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  await api.poll(await store.load(), { updateResult: "15.0.0;failed" });
  expect(headers[0]?.get("x-armada-docker-host-update-result")).toBe("15.0.0;failed");
});

test("a failed atomic state write leaves no temporary file and keeps the prior state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-docker-state-leak-"));
  const store = await fileStore(directory);
  const previous = fixture().state();
  await store.save(previous);
  // oxlint-disable-next-line landmines-testing/no-test-doubles -- Fail the atomic rename after the temporary file exists; no real filesystem fault is deterministic.
  const renames = spyOn(fsp, "rename").mockImplementationOnce(async () => {
    throw new Error("rename failed");
  });
  try {
    await expect(store.save({ ...previous, lastPollAt: new Date(0).toISOString() })).rejects.toThrow("rename failed");
    expect(await readdir(directory)).toEqual(["state.json"]);
    expect(await store.load()).toEqual(previous);
  } finally {
    renames.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a state save re-reads the existing file only after another writer changed it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-docker-state-validate-"));
  try {
    const store = await fileStore(directory);
    const state = fixture().state();
    await store.save(state);
    const opens = spyOn(fsp, "open");
    try {
      await store.save(state);
      await store.save(state);
      expect(opens).toHaveBeenCalledTimes(4);
      opens.mockClear();
      await (await fileStore(directory)).save(state);
      await store.save(state);
      expect(opens).toHaveBeenCalledTimes(6);
    } finally {
      opens.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an idle held poll with an unchanged ledger saves nothing until the status heartbeat is due", async () => {
  const f = fixture();
  let saves = 0;
  const store: Store = {
    load: () => f.store.load(),
    async save(next) {
      saves++;
      await f.store.save(next);
    },
  };
  let clock = 1_000_000;
  const seed = await f.store.load();
  seed.lastPollAt = new Date(clock).toISOString();
  seed.receipts.push({ ...structuredClone(f.job), operation: "create", outcome: "completed" });
  seed.activeTtl = [f.job.requestId];
  seed.cleanupLimit = 17408;
  await f.store.save(seed);
  const api: Api = {
    ...f.api,
    poll: async () => ({ job: null, held: true }),
    retainedOutputs: async () => {},
  };
  const options = { running: new Set([crypto.randomUUID()]), dispatch: () => {} };
  for (let i = 0; i < 3; i++) {
    clock += 8_000;
    expect(await tick(store, api, f.executor, false, () => clock, options)).toBe("held");
  }
  expect(saves).toBe(0);
  expect(f.swept).toHaveLength(3);
  clock += 10_000;
  expect(await tick(store, api, f.executor, false, () => clock, options)).toBe("held");
  expect(saves).toBe(1);
  expect(f.state().lastPollAt).toBe(new Date(clock).toISOString());
});

test("idle polls persist a server retention override only when it changes", async () => {
  const { job, store, api, executor } = fixture();
  const stoppedAt = 1_000_000;
  let clock = stoppedAt;
  let retentionSeconds = 3600;
  const seed = await store.load();
  seed.lastPollAt = new Date(clock).toISOString();
  seed.activeTtl = [];
  seed.retentionSeconds = retentionSeconds;
  seed.retentionPolicyFromServer = true;
  seed.retention = [
    {
      request: job.request,
      requestId: job.requestId,
      observedStoppedAt: stoppedAt,
      deadline: stoppedAt + retentionSeconds * 1000,
    },
  ];
  await store.save(seed);
  const save = spyOn(store, "save");
  api.poll = async () => ({ job: null, held: true, retentionSeconds });

  for (let i = 0; i < 3; i++) {
    clock += 1000;
    expect(await tick(store, api, executor, false, () => clock)).toBe("held");
  }
  expect(save).toHaveBeenCalledTimes(0);

  retentionSeconds = 7200;
  clock += 1000;
  expect(await tick(store, api, executor, false, () => clock)).toBe("held");
  expect(save).toHaveBeenCalledTimes(1);
  const reloaded = await store.load();
  expect(reloaded.lastPollAt).toBe(seed.lastPollAt);
  expect(reloaded.retentionSeconds).toBe(retentionSeconds);
  expect(reloaded.retentionPolicyFromServer).toBe(true);
  expect(reloaded.retention?.[0]).toMatchObject({
    observedStoppedAt: stoppedAt,
    deadline: stoppedAt + retentionSeconds * 1000,
  });
});

test("a pending start cancels retention durably during job replay with an unchanged override", async () => {
  const { job, store, api, executor } = fixture();
  const retained = fixture().job;
  const clock = 1_000_000;
  const retentionSeconds = 3600;
  const seed = await store.load();
  seed.lastPollAt = new Date(clock).toISOString();
  seed.activeTtl = [];
  seed.receipts.push({ request: job.request, requestId: job.requestId, operation: "create", outcome: "completed" });
  seed.retentionSeconds = retentionSeconds;
  seed.retentionPolicyFromServer = true;
  seed.retention = [
    {
      request: retained.request,
      requestId: retained.requestId,
      observedStoppedAt: clock,
      deadline: clock + retentionSeconds * 1000,
    },
  ];
  await store.save(seed);
  api.poll = async () => ({ job, pendingStarts: [retained.request], retentionSeconds });
  api.result = async () => {
    expect((await store.load()).retention).toEqual([]);
  };

  expect(await tick(store, api, executor, false, () => clock)).toBe("worked");
  expect((await store.load()).retention).toEqual([]);
});

test("a completed delete compacts its generation's history, keeps replay fences and prunes its claims", async () => {
  const f = fixture("delete");
  const request = f.job.request;
  const other = fixture().job.request;
  const receipt = (operation: "create" | "delete" | "resume", outcome: "completed" | "failed" = "completed") =>
    ({
      requestId: crypto.randomUUID(),
      request,
      operation,
      outcome,
      inputHash: "d".repeat(64),
    }) as State["receipts"][number];
  const create = { ...receipt("create"), machineId: "e".repeat(64) };
  delete (create as { inputHash?: string }).inputHash;
  const resume = receipt("resume");
  const state: State = {
    ...f.state(),
    receipts: [create, resume, { requestId: f.job.requestId, request, operation: "delete", outcome: "completed" }],
    cleanupGenerations: [],
    resumeClaims: [
      {
        requestId: resume.requestId,
        sandboxId: request.sandboxId,
        generation: request.generation,
        accepted: true,
        active: false,
      },
      {
        requestId: crypto.randomUUID(),
        sandboxId: other.sandboxId,
        generation: other.generation,
        accepted: true,
        active: false,
      },
    ],
  };
  const keyOf = (r: { sandboxId: string; generation: string }) =>
    createHash("sha256")
      .update(JSON.stringify([r.sandboxId, r.generation]))
      .digest("hex");
  state.cleanupGenerations = [keyOf(request), keyOf(other)];
  compactReceipts(state, COMPACTION_BYTES);
  expect(state.receipts).toEqual([]);
  expect(state.retired?.map((entry) => [entry[0], entry[4], entry[5], entry[11] ?? null])).toEqual([
    [create.requestId, "create", "completed", create.machineId],
    [resume.requestId, "resume", "completed", null],
    [f.job.requestId, "delete", "completed", null],
  ]);
  expect(state.resumeClaims?.map((claim) => claim.sandboxId)).toEqual([other.sandboxId]);
  expect(state.cleanupGenerations).toEqual([keyOf(other)]);
  await f.store.save(state);
  const replayed: unknown[] = [];
  f.api.result = async (_state, replay) => {
    replayed.push([replay.requestId, replay.operation, replay.outcome]);
  };
  expect(await tick(f.store, f.api, f.executor)).toBe("worked");
  expect(replayed).toEqual([[f.job.requestId, "delete", "completed"]]);
  f.api.poll = async () => ({ job: { requestId: crypto.randomUUID(), operation: "create", request } });
  await expect(tick(f.store, f.api, f.executor)).rejects.toThrow("Retired machine generation");
  expect(f.executed).toEqual([]);
});

test("a server-driven delete ends local retention for its generation and nothing reports it cleaned", async () => {
  const f = fixture("delete");
  const cleaned: string[] = [];
  const reclaimed: string[] = [];
  let clock = 1_000_000;
  const seed = await f.store.load();
  seed.receipts.push({
    requestId: crypto.randomUUID(),
    request: f.job.request,
    operation: "create",
    outcome: "completed",
  });
  seed.retention = [
    {
      request: f.job.request,
      requestId: seed.receipts[0]!.requestId,
      deadline: clock + 60_000,
      observedStoppedAt: clock,
    },
  ];
  await f.store.save(seed);
  let delivered = false;
  f.api.poll = async () => {
    if (delivered) return { job: null };
    delivered = true;
    return { job: structuredClone(f.job) };
  };
  f.api.cleaned = async (_state, requestId) => {
    cleaned.push(requestId);
  };
  f.executor.isAbsent = async () => f.executed.includes("delete");
  f.executor.isStopped = async () => true;
  f.executor.deleteStopped = async (request) => {
    reclaimed.push(request.sandboxId);
  };
  expect(await tick(f.store, f.api, f.executor, false, () => clock)).toBe("worked");
  clock += 120_000;
  expect(await tick(f.store, f.api, f.executor, false, () => clock)).toBe("idle");
  expect(await tick(f.store, f.api, f.executor, false, () => clock)).toBe("idle");
  expect(f.executed).toEqual(["delete"]);
  expect(f.state().retention).toEqual([]);
  expect(reclaimed).toEqual([]);
  expect(cleaned).toEqual([]);
});

test("runJobs admits a bootstrap the server hands out while the create result is still in flight", async () => {
  const f = fixture();
  const create = f.job;
  const bootstrap: Job = {
    requestId: crypto.randomUUID(),
    operation: "bootstrap",
    bootstrap: bootstrapDescriptor(),
    request: create.request,
  };
  const stop: Job = { requestId: crypto.randomUUID(), operation: "stop", request: create.request };
  const reporting = Promise.withResolvers<void>();
  const booted = Promise.withResolvers<void>();
  const slept = Promise.withResolvers<void>();
  const createAcked = Promise.withResolvers<void>();
  const stopAcked = Promise.withResolvers<void>();
  const acknowledged: string[] = [];
  let booting = false;
  let stoppedWhileBooting = false;
  let bootedBeforeCreateAck = false;
  let polls = 0;
  const api: Api = {
    ...f.api,
    async poll(_state, options) {
      polls++;
      if (polls === 1) return { job: structuredClone(create), held: true };
      if (polls === 2) {
        await reporting.promise;
        return { job: structuredClone(bootstrap), held: true };
      }
      if (polls === 3) {
        await createAcked.promise;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (options?.running?.includes(stop.requestId)) await stopAcked.promise;
      if (acknowledged.includes(stop.requestId)) {
        await new Promise((resolve) => setImmediate(resolve));
        slept.resolve();
        return { job: null, held: true };
      }
      return { job: structuredClone(stop), held: true };
    },
    async result(_state, receipt) {
      if (receipt.requestId === create.requestId) {
        reporting.resolve();
        await Promise.race([booted.promise, slept.promise]);
        bootedBeforeCreateAck = polls >= 2 && booting;
      }
      acknowledged.push(receipt.requestId);
      if (receipt.requestId === create.requestId) createAcked.resolve();
      if (receipt.requestId === stop.requestId) stopAcked.resolve();
    },
  };
  const executor: Executor = {
    ...f.executor,
    create: async () => {},
    startRuntime: async () => {
      booting = true;
      booted.resolve();
      await slept.promise;
      booting = false;
    },
    stop: async () => {
      stoppedWhileBooting = booting;
    },
  };
  const sleeps: number[] = [];
  await runJobs(f.store, api, executor, {
    stopping: () => acknowledged.length === 3,
    async sleep(ms) {
      sleeps.push(ms);
      slept.resolve();
    },
  });
  expect(bootedBeforeCreateAck).toBe(true);
  expect(stoppedWhileBooting).toBe(false);
  expect(sleeps.length).toBeGreaterThan(0);
  expect(acknowledged).toEqual([create.requestId, bootstrap.requestId, stop.requestId]);
});

test("poll sends cached telemetry while all three refreshes are pending", async () => {
  const { store } = fixture();
  const resources = Promise.withResolvers<{ cpus: number; memoryBytes: number }>();
  const disk = Promise.withResolvers<number>();
  const stopped = Promise.withResolvers<number>();
  const polls: unknown[] = [];
  const api = httpApi(
    (async (_url, init) => {
      polls.push(JSON.parse(String(init?.body)));
      return Response.json({ job: null });
    }) as typeof fetch,
    () => resources.promise,
    () => disk.promise,
    () => stopped.promise,
    undefined,
    undefined,
    "linux",
  );
  const state = await store.load();
  await api.poll(state);
  expect(polls[0]).toMatchObject({ resources: dockerHostResources(), diskFreeBytes: null, stoppedSandboxBytes: null });
  resources.resolve({ cpus: 4, memoryBytes: 4 * 1024 ** 3 });
  disk.resolve(42);
  stopped.resolve(6);
  await Promise.all([resources.promise, disk.promise, stopped.promise]);
  await api.poll(state);
  expect(polls[1]).toMatchObject({ resources: { cpus: 4 }, diskFreeBytes: 42, stoppedSandboxBytes: 6 });
});

test("macOS polls for cleanup while VM capacity is unknown and reports only verified VM headroom", async () => {
  const { store, job, executor, executed } = fixture("delete");
  const initialInfo = Promise.withResolvers<Response>();
  let infoRequests = 0;
  const sampler = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch(url) {
        if (new URL(url).pathname !== "/info") return Response.json([]);
        infoRequests++;
        if (infoRequests === 1) return initialInfo.promise;
        if (infoRequests === 3) return Response.json({ NCPU: 2, MemTotal: 8 * GIB });
        throw new Error("Engine unavailable");
      },
    }),
    undefined,
    {
      platform: "darwin",
      resources: () => ({ cpus: 12, memoryBytes: 24 * GIB }),
      darwinOs: { freemem: () => 24 * GIB, loadavg: () => [0, 0, 0] },
    },
  );
  const reports: DockerHostResources[] = [];
  const acknowledged: unknown[] = [];
  const api = httpApi(
    (async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/results")) {
        acknowledged.push(body);
        return new Response(null, { status: 204 });
      }
      reports.push(body.resources);
      return Response.json({ job: reports.length === 4 ? job : null });
    }) as typeof fetch,
    sampler,
    undefined,
    undefined,
    undefined,
    undefined,
    "darwin",
  );
  const poll = async () => api.poll(await store.load());
  const afterRefresh = () => new Promise((resolve) => setImmediate(resolve));
  const unverified = { cpus: 0.01, memoryBytes: 6 * 1024 ** 2, availableCpus: 0, availableMemoryBytes: 0 };
  const verified = { cpus: 2, memoryBytes: 8 * GIB, availableCpus: 2, availableMemoryBytes: 8 * GIB };
  const verifyReport = (resources: DockerHostResources, capacity: number) => {
    const report = reports.at(-1)!;
    expect(report).toEqual(resources);
    expect(dockerResourcePolicy(report).capacity).toBe(capacity);
  };

  await poll();
  await poll();
  expect(infoRequests).toBe(1);
  expect(reports).toEqual([unverified, unverified]);
  verifyReport(unverified, 0);
  initialInfo.reject(new Error("Engine unavailable"));
  await afterRefresh();

  await poll();
  verifyReport(unverified, 0);
  await afterRefresh();
  expect(infoRequests).toBe(2);

  await tick(store, api, executor);
  verifyReport(unverified, 0);
  expect(executed).toEqual(["delete"]);
  expect(acknowledged).toEqual([expect.objectContaining({ requestId: job.requestId, outcome: "completed" })]);
  await afterRefresh();
  expect(infoRequests).toBe(3);

  await poll();
  verifyReport(verified, 1);
  await afterRefresh();
  await poll();
  verifyReport({ ...verified, availableCpus: 0, availableMemoryBytes: 0 }, 0);
});

test("Linux poll bursts share resource scans and expire stale capacity without blocking cleanup", async () => {
  const state = await fixture().store.load();
  let time = 0;
  let scans = 0;
  const reports: { resources: DockerHostResources; waitSeconds: number }[] = [];
  const stalled = Promise.withResolvers<DockerHostResources>();
  const api = httpApi(
    (async (_url, init) => {
      reports.push(JSON.parse(String(init?.body)));
      return Response.json({ job: null });
    }) as typeof fetch,
    async () =>
      ++scans === 1
        ? { cpus: 4, memoryBytes: 12 * GIB, availableCpus: 4, availableMemoryBytes: 12 * GIB }
        : stalled.promise,
    undefined,
    undefined,
    undefined,
    undefined,
    "linux",
    () => time,
  );
  const poll = () => api.poll(state, { waitSeconds: 20 });
  await poll();
  expect(reports[0]?.waitSeconds).toBe(1);
  expect(dockerResourcePolicy(reports[0]!.resources).capacity).toBe(0);
  for (let i = 0; i < 100; i++) await poll();
  expect(scans).toBe(1);
  expect(reports.at(-1)?.waitSeconds).toBe(20);
  expect(dockerResourcePolicy(reports.at(-1)!.resources).capacity).toBe(2);
  time = 1000;
  await poll();
  expect(scans).toBe(2);
  time = 60_000;
  await poll();
  expect(dockerResourcePolicy(reports.at(-1)!.resources).capacity).toBe(0);
  time = 61_000;
  stalled.resolve({ cpus: 4, memoryBytes: 12 * GIB, availableCpus: 4, availableMemoryBytes: 12 * GIB });
  await new Promise((resolve) => setImmediate(resolve));
  await poll();
  expect(dockerResourcePolicy(reports.at(-1)!.resources).capacity).toBe(0);
  time += 1000;
  await poll();
  await new Promise((resolve) => setImmediate(resolve));
  await poll();
  expect(dockerResourcePolicy(reports.at(-1)!.resources).capacity).toBe(2);
});

import { expect, test } from "bun:test";
import {
  type Api,
  COMPACTION_BYTES,
  compactReceipts,
  type Job,
  type State,
  type Store,
  tick,
  validateLedger,
} from "../../docker-host/src/daemon.ts";
import { withDiskFloor } from "../../docker-host/src/disk.ts";
import { DOCKER_DISK_FLOOR_BYTES } from "../src/docker-disk-policy.ts";
import { createDockerEngineClient } from "../src/docker-engine-client.ts";
import { dockerMachineJobId } from "../src/docker-host-job.ts";
import { createDockerMachineExecutor } from "../src/docker-machine.ts";

const endpoint = "unix:///run/test-engine.sock";
const installationId = "11111111-1111-1111-1111-111111111111";
const hostId = "22222222-2222-2222-2222-222222222222";
const request = {
  sandboxId: "33333333-3333-3333-3333-333333333333",
  generation: "44444444-4444-4444-4444-444444444444",
  image: `debian@sha256:${"a".repeat(64)}`,
  ttlSeconds: 60,
};
const name = `armada-${installationId}-${hostId}-${request.sandboxId}-${request.generation}`;
const volume = `/volumes/${name}-home`;
const container = `/containers/${name}/json`;
const id = "b".repeat(64);
const execId = "c".repeat(64);
const reply = (status: number) => new Response(null, { status });
const unexpectedCli = { run: () => Promise.reject(Error("Unexpected Docker CLI call")) };

type ExpiryPoint =
  | "volume inspection"
  | "mount probe"
  | "preparation attachment"
  | "final attachment"
  | "proxy lookup"
  | "bind fallback"
  | "replay";

function actorEngineFixture(expireDuring?: ExpiryPoint) {
  const durableVolume = { actorId: "aaaaaaa1-1111-4111-8111-111111111111", mountPath: "/data/state", initialize: true };
  const actor = { ...request, durableVolume, expiresAt: 2000 };
  const disk = `armada-${installationId}-${hostId}-actor-${durableVolume.actorId}`;
  const disks = new Map<string, object>();
  let config: { HostConfig: { Mounts: { Source: string; Target: string }[] } } | undefined;
  let containerName = name;
  let machineId = id;
  const state = {
    expireDuring,
    refuseBind: expireDuring === "bind fallback",
    duplicateMount: false,
    writerDuringProbe: false,
    failAt: "",
    pulls: 0,
    populated: false,
    losePreparationReply: false,
    running: false,
    writable: false,
    interruptAt: "",
    preparations: 0,
    starts: 0,
    removals: 0,
    creates: 0,
    updates: 0,
    time: 1000,
    execDelayMs: 0,
    execStarts: 0,
    loseStateOnAttachment: false,
  };
  const engine = createDockerEngineClient(endpoint, {
    attach: async () => {
      state.execStarts++;
      if (state.expireDuring === "mount probe") state.time = actor.expiresAt;
      return state.writable ? "ready" : state.populated ? "" : "0:0:755";
    },
    async fetch(url, init) {
      const { pathname: path, searchParams } = new URL(url);
      const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      if (path === "/version") return Response.json({});
      if (path === "/volumes/create") {
        expect(body.Driver).toBe("local");
        disks.set(`/volumes/${body.Name}`, { ...body, Options: {}, Scope: "local", Mountpoint: `/data/${body.Name}` });
        if (body.Name === disk && state.interruptAt === "volume") return reply(500);
      } else if (path.startsWith("/volumes/")) {
        if (path === `/volumes/${disk}` && state.failAt === "volume inspection") return reply(500);
        if (path === `/volumes/${disk}` && state.expireDuring === "volume inspection") state.time = actor.expiresAt;
        if (init.method !== "DELETE") return disks.has(path) ? Response.json(disks.get(path)) : reply(404);
        disks.delete(path);
        if (path === `/volumes/${disk}`) {
          state.removals++;
          return reply(500);
        }
      } else if (path === "/containers/json") {
        expect(searchParams.get("all")).toBe("true");
        expect(JSON.parse(searchParams.get("filters")!)).toEqual({ volume: [disk] });
        if (disks.has(volume) && !config) {
          if (state.expireDuring === "final attachment") state.time = actor.expiresAt;
          if (state.loseStateOnAttachment) disks.delete(`/volumes/${disk}`);
        }
        if (state.expireDuring === "replay" && config) state.time = actor.expiresAt;
        if (state.execStarts && state.running && !state.writable) {
          if (state.expireDuring === "preparation attachment") state.time = actor.expiresAt;
          if (state.failAt === "preparation attachment") return reply(500);
          if (state.writerDuringProbe) return Response.json([{ Id: machineId }, { Id: "d".repeat(64) }]);
        }
        return Response.json(config ? [{ Id: machineId }] : []);
      } else if (path.startsWith("/containers/") && path.endsWith("/json")) {
        if (!config || path !== `/containers/${containerName}/json`) return reply(404);
        const mounts = config.HostConfig.Mounts.map(({ Source, Target }) => ({
          Type: "volume",
          Name: Source,
          Driver: "local",
          Source: `/data/${Source}`,
          Destination: Target,
          RW: true,
        }));
        return Response.json({
          Id: machineId,
          Name: `/${containerName}`,
          Config: config,
          HostConfig: { ...config.HostConfig, Privileged: false },
          Mounts: state.duplicateMount ? [...mounts, mounts[1]] : mounts,
          State: { Status: state.running ? "running" : "created", Running: state.running },
        });
      } else if (path.startsWith("/images/")) return state.failAt === "pull" ? reply(404) : Response.json({ Id: id });
      else if (path === "/containers/create") {
        state.creates++;
        if (state.refuseBind && state.creates === 1) {
          expect(body.HostConfig.Mounts).toContainEqual(expect.objectContaining({ Type: "bind" }));
          if (state.expireDuring === "bind fallback") state.time = actor.expiresAt;
          return reply(500);
        }
        containerName = searchParams.get("name")!;
        machineId = containerName === name ? id : "e".repeat(64);
        config = body;
      } else if (path === `/containers/${machineId}/start`) {
        if (state.interruptAt === "before start") return reply(500);
        state.starts++;
        state.running = true;
        if (state.interruptAt === "after start") return reply(500);
      } else if (path === `/containers/${machineId}/update`) state.updates++;
      else if (path === `/containers/${machineId}/archive`) {
        expect(searchParams.get("path")).toBe("/data");
        expect(searchParams.get("copyUIDGID")).toBe("1");
        expect((await new Response(init.body).text()).startsWith("state\0")).toBe(true);
        state.preparations++;
        state.writable = true;
        if (state.losePreparationReply) return reply(500);
      } else if (path === `/containers/${machineId}/exec` && init.method === "POST") {
        if (state.failAt === "mount probe") return reply(500);
        expect(body.User).toBe("1000:1000");
        state.time += state.execDelayMs;
        return Response.json({ Id: execId });
      } else if (path === `/exec/${execId}/json`) return Response.json({ Running: false, ExitCode: 0 });
      else if (path === `/containers/${machineId}` && init.method === "DELETE") {
        config = undefined;
        state.running = false;
      } else throw Error("Unexpected Engine call");
      return reply(204);
    },
  });
  const machine = createDockerMachineExecutor({
    installationId,
    hostId,
    engine,
    cli: {
      async run(argv) {
        if (state.failAt !== "pull" || argv[1] !== "pull" || argv.at(-1) !== actor.image) return unexpectedCli.run();
        state.pulls++;
        return { exitCode: 1, stdout: "" };
      },
    },
    now: () => state.time,
    sharedArtifacts: { dir: "/cache", ensure: async () => state.refuseBind },
    proxyEnv: async () => {
      if (state.expireDuring === "proxy lookup") state.time = actor.expiresAt;
      return [];
    },
  });
  return { actor, disk, disks, machine, state, config: () => config };
}

function actorDaemonFixture() {
  const { actor, disk, disks, machine, state } = actorEngineFixture();
  const job = { operation: "create", requestId: actor.generation, request: actor } as const;
  let saved: State = { server: "https://example.test", hostId, installationId, hostToken: "unused", receipts: [] };
  const results: string[] = [];
  const store: Store = {
    async load() {
      const ledger: State = JSON.parse(JSON.stringify(saved));
      validateLedger(ledger);
      return ledger;
    },
    async save(ledger) {
      if (state.interruptAt && ledger.receipts[0]?.outcome) throw Error("interrupted");
      saved = structuredClone(ledger);
    },
  };
  const api: Omit<Api, "poll"> = {
    register: async () => {
      throw Error("unused");
    },
    async result(_ledger, receipt) {
      results.push(receipt.outcome ?? "pending");
    },
  };
  const free = async () => (state.failAt === "disk floor" ? 0 : DOCKER_DISK_FLOOR_BYTES);
  const guarded = withDiskFloor({ ...machine, diskFreeBytes: free }, free);
  const run = (next: Job = job) =>
    tick(store, { ...api, poll: async () => ({ job: next }) }, guarded, false, () => state.time);
  const wake = (initialize = true) => {
    const generation = crypto.randomUUID();
    const durableVolume = { ...actor.durableVolume, initialize };
    const request = {
      ...actor,
      generation,
      sandboxId: crypto.randomUUID(),
      durableVolume,
      expiresAt: state.time + 1000,
    };
    return { ...job, requestId: generation, request };
  };
  const cleanup = (request = actor) =>
    run({ request, operation: "delete", requestId: dockerMachineJobId(request.generation, "delete") });
  return { job, disk, disks, state, run, wake, cleanup, results, ledger: () => saved };
}

test.each(["volume", "before start", "after start", "ready"])(
  "daemon replay completes the same first Engine mount after interruption at %s",
  async (point) => {
    const { job, disk, disks, state, run, results, ledger } = actorDaemonFixture();
    state.interruptAt = point;
    await expect(run()).rejects.toThrow("interrupted");
    const original = disks.get(`/volumes/${disk}`);
    expect(original).toBeDefined();
    expect(state.creates).toBe(point === "volume" ? 0 : 1);
    expect(state.running).toBe(point === "after start" || point === "ready");
    expect(state.writable).toBe(point === "ready");
    expect(ledger().receipts[0]?.outcome).toBeUndefined();
    expect(results).toEqual([]);
    state.interruptAt = "";
    await run();
    expect(results).toEqual(["completed"]);
    expect(ledger().receipts[0]).toMatchObject({ ...job, machineId: id, stateRequired: true });
    await run();
    expect(results).toEqual(["completed", "completed"]);
    expect(disks.get(`/volumes/${disk}`)).toBe(original);
    expect(state).toMatchObject({ creates: 1, starts: 1, preparations: 1, writable: true, removals: 0 });
  },
);

async function compensatedFirstMount(compact: boolean, failure: string) {
  const f = actorDaemonFixture();
  const { disk, disks, state, run, results, ledger } = f;
  const started = failure !== "pull";
  state.interruptAt = started ? "after start" : "volume";
  await expect(run()).rejects.toThrow("interrupted");
  const path = `/volumes/${disk}`;
  const original = disks.get(path);
  expect(original).toBeDefined();
  state.interruptAt = "";
  state.failAt = failure;
  if (failure === "deadline check") state.expireDuring = "preparation attachment";
  await run();
  expect(results).toEqual(["failed"]);
  if (failure === "pull") {
    expect(state.pulls).toBe(1);
    expect(ledger().receipts[0]?.reason).toBe("image_unavailable");
  }
  if (failure === "disk floor") expect(ledger().receipts[0]?.reason).toBe("disk_full");
  if (failure === "deadline check") expect(state.time).toBe(f.job.request.expiresAt);
  expect(state).toMatchObject({ preparations: 0, writable: false, running: started });
  state.failAt = "";
  state.expireDuring = undefined;
  await run(f.wake());
  expect(ledger().receipts.at(-1)).toMatchObject({ outcome: "failed", actorRefused: true });
  expect(state.creates).toBe(Number(started));
  await f.cleanup();
  expect([...disks.keys()]).toEqual([path]);
  if (compact) {
    compactReceipts(ledger(), COMPACTION_BYTES);
    expect(ledger().receipts).toHaveLength(0);
  }
  return { ...f, path, original };
}

test("a pristine mount observed on the initial delivery also cannot be replaced after a failed read", async () => {
  const { disk, disks, state, run, wake, cleanup, results } = actorDaemonFixture();
  state.failAt = "preparation attachment";
  await run();
  state.failAt = "";
  await cleanup();
  expect(disks.delete(`/volumes/${disk}`)).toBe(true);
  await run(wake());
  expect(results).toEqual(["failed", "completed", "failed"]);
  expect(disks.size).toBe(0);
  expect(state).toMatchObject({ creates: 1, preparations: 0 });
});

test.each([
  ["pull", false],
  ["pull", true],
  ["disk floor", true],
  ["volume inspection", true],
  ["mount probe", false],
  ["deadline check", false],
  ["preparation attachment", false],
  ["preparation attachment", true],
] as const)(
  "an interrupted first create and failed %s permit preparation only after compensation (compact %j)",
  async (failure, compact) => {
    const { path, original, disks, state, run, wake, results, ledger } = await compensatedFirstMount(compact, failure);
    const { creates, execStarts } = state;
    await run();
    expect(results).toEqual(["failed", "failed", "completed", "failed"]);
    expect(state.execStarts).toBe(execStarts);
    const next = wake();
    await run(next);
    expect(results.at(-1)).toBe("completed");
    expect(disks.get(path)).toBe(original);
    expect(state).toMatchObject({
      creates: creates + 1,
      starts: creates + 1,
      preparations: 1,
      writable: true,
      removals: 0,
    });
    expect(ledger().receipts.at(-1)).toMatchObject({ ...next, machineId: "e".repeat(64) });
  },
);

test.each(["missing", "changed labels", "populated", "server denial", "another writer"])(
  "a new wake rechecks the compensated mount and fails closed on %s",
  async (barrier) => {
    const { path, original, disks, state, run, wake, results, ledger } = await compensatedFirstMount(true, "pull");
    if (barrier === "missing") disks.delete(path);
    if (barrier === "changed labels") Object.assign(original!, { Labels: {} });
    if (barrier === "populated") state.populated = true;
    if (barrier === "another writer") state.writerDuringProbe = true;
    await run(wake(barrier !== "server denial"));
    expect(results.at(-1)).toBe("failed");
    expect(ledger().receipts.at(-1)).toMatchObject({ stateRequired: true });
    expect(disks.get(path)).toBe(barrier === "missing" ? undefined : original);
    expect(state).toMatchObject({ preparations: 0, writable: false, removals: 0 });
  },
);

test.each(["writer", "uncertain ownership transfer"])(
  "an interrupted first create keeps the initialization fence after a replay with %s",
  async (barrier) => {
    const { state, run, ledger, cleanup, wake, results } = actorDaemonFixture();
    state.interruptAt = "after start";
    await expect(run()).rejects.toThrow("interrupted");
    state.interruptAt = "";
    state.writerDuringProbe = barrier === "writer";
    state.losePreparationReply = !state.writerDuringProbe;
    await run();
    expect(ledger().receipts[0]).toMatchObject({ outcome: "failed", stateRequired: true });
    const preparations = state.preparations;
    expect(preparations).toBe(barrier === "writer" ? 0 : 1);
    await cleanup();
    compactReceipts(ledger(), COMPACTION_BYTES);
    state.writerDuringProbe = state.losePreparationReply = state.writable = false;
    await run(wake());
    expect(results.at(-1)).toBe("failed");
    expect(state.preparations).toBe(preparations);
  },
);

test.each(["pull", "disk floor"])(
  "a recovered %s failure preserves earlier initialization evidence",
  async (failure) => {
    const { state, run, ledger, cleanup, wake, results } = actorDaemonFixture();
    await run();
    await cleanup();
    compactReceipts(ledger(), COMPACTION_BYTES);
    const pending = wake();
    ledger().receipts.push(pending);
    state.failAt = failure;
    await run(pending);
    expect(ledger().receipts[0]).toMatchObject({ outcome: "failed", stateRequired: true });
    expect(ledger().receipts[0]).not.toHaveProperty("preparationPending");
    state.failAt = "";
    await cleanup(pending.request);
    state.writable = false;
    await run(wake());
    expect(results.at(-1)).toBe("failed");
    expect(state.preparations).toBe(1);
  },
);

test("Engine expiry during actor probe creation prevents exec start", async () => {
  const { actor, machine, state } = actorEngineFixture();
  state.execDelayMs = actor.expiresAt - state.time;
  await expect(machine.create(actor)).rejects.toMatchObject({ code: "expired" });
  expect(state.time).toBe(actor.expiresAt);
  expect(state.execStarts).toBe(0);
  expect(state.writable).toBe(false);
});

test("Engine bootstrap cannot attach when exec creation reaches the original TTL cap", async () => {
  const { actor, machine, state } = actorEngineFixture();
  const job = { ...actor, expiresAt: 62000 };
  const { expiresAt } = await machine.create(job);
  expect(expiresAt).toBeLessThan(job.expiresAt);
  const starts = state.execStarts;
  state.time = expiresAt - 1;
  state.execDelayMs = 1;
  await expect(machine.bootstrap(job, { command: ["/enrol"], stdin: "inert" })).rejects.toMatchObject({
    code: "expired",
  });
  expect(state.time).toBe(expiresAt);
  expect(state.execStarts).toBe(starts);
});

test("Engine refuses create when detached actor state disappears during the final attachment query", async () => {
  const { actor, machine, state, disks } = actorEngineFixture();
  await machine.create(actor);
  await machine.delete(actor);
  const creates = state.creates;
  state.loseStateOnAttachment = true;
  const warm = { ...actor, durableVolume: { ...actor.durableVolume, initialize: false } };
  await expect(machine.create(warm)).rejects.toMatchObject({ code: "ownership_mismatch" });
  expect(state.creates).toBe(creates);
  expect(state.removals).toBe(0);
  expect([...disks.keys()]).toEqual([volume]);
});

test.each(["volume inspection", "mount probe", "preparation attachment"] as const)(
  "Engine expiry during the %s prevents actor writes",
  async (phase) => {
    const { actor, disks, machine, state } = actorEngineFixture(phase);
    await expect(machine.create(actor)).rejects.toThrow("expired");
    expect(disks.size).toBe(phase === "volume inspection" ? 0 : 2);
    expect(state.writable).toBe(false);
  },
);

test("Engine never provisions missing or mismatched state on a volume-only replay", async () => {
  const { actor, disk, disks, machine, state } = actorEngineFixture();
  state.interruptAt = "volume";
  await expect(machine.create(actor)).rejects.toMatchObject({ code: "docker_failed" });
  const path = `/volumes/${disk}`;
  expect([...disks.keys()]).toEqual([path]);
  const replay = { ...actor, requireExistingDurableVolume: true } as const;
  state.interruptAt = "";
  disks.set(path, { ...disks.get(path), Labels: {} });
  await expect(machine.create(replay)).rejects.toMatchObject({ code: "ownership_mismatch" });
  disks.delete(path);
  await expect(machine.create(replay)).rejects.toMatchObject({ code: "ownership_mismatch" });
  expect(disks.size).toBe(0);
  expect(state).toMatchObject({ creates: 0, preparations: 0, removals: 0 });
});

test("Engine replay rechecks for another writer after probing the pristine mount", async () => {
  const { actor, machine, state } = actorEngineFixture();
  state.interruptAt = "after start";
  await expect(machine.create(actor)).rejects.toMatchObject({ code: "docker_failed" });
  state.interruptAt = "";
  state.writerDuringProbe = true;
  await expect(machine.create({ ...actor, requireExistingDurableVolume: true })).rejects.toMatchObject({
    code: "ownership_mismatch",
  });
  expect(state).toMatchObject({ creates: 1, starts: 1, execStarts: 1, preparations: 0, removals: 0 });
});

test.each(["final attachment", "proxy lookup", "bind fallback"] as const)(
  "Engine expiry during %s leaves the actor volume unattached",
  async (phase) => {
    const { actor, machine, state, config, disks, disk } = actorEngineFixture(phase);
    await expect(machine.create(actor)).rejects.toMatchObject({ code: "expired" });
    expect(state.creates).toBe(phase === "bind fallback" ? 1 : 0);
    expect(config()).toBeUndefined();
    await machine.delete(actor);
    expect([...disks.keys()]).toEqual([`/volumes/${disk}`]);
  },
);

test("Engine retries a refused cache bind without the bind while the actor is unexpired", async () => {
  const { actor, machine, state, config } = actorEngineFixture();
  state.refuseBind = true;
  expect(await machine.create(actor)).toMatchObject({ machineId: id, expiresAt: actor.expiresAt });
  expect(state.creates).toBe(2);
  expect(config()!.HostConfig.Mounts).toHaveLength(2);
});

test("Engine expiry while inspecting a warm actor volume leaves no new HOME", async () => {
  const { actor, machine, state, disks, disk, config } = actorEngineFixture();
  await machine.create(actor);
  await machine.delete(actor);
  state.expireDuring = "volume inspection";
  const warm = { ...actor, durableVolume: { ...actor.durableVolume, initialize: false } };
  await expect(machine.create(warm)).rejects.toMatchObject({ code: "expired" });
  expect([...disks.keys()]).toEqual([`/volumes/${disk}`]);
  expect(config()).toBeUndefined();
});

test("Engine expiry during attachment verification blocks an interrupted create's update", async () => {
  const { actor, machine, state } = actorEngineFixture();
  state.duplicateMount = true;
  await expect(machine.create(actor)).rejects.toThrow("ownership_mismatch");
  state.duplicateMount = false;
  state.expireDuring = "replay";
  await expect(machine.create(actor)).rejects.toMatchObject({ code: "expired" });
  expect(state.updates).toBe(0);
  expect(state.running).toBe(false);
});

test("Engine verifies the actor mount before start and reconciles lost archive deletion replies", async () => {
  const { actor, disk, disks, machine, state, config } = actorEngineFixture();
  state.duplicateMount = true;
  await expect(machine.create(actor)).rejects.toThrow("ownership_mismatch");
  expect(state.running).toBe(false);
  expect(config()!.HostConfig.Mounts[1]).toMatchObject({
    Source: disk,
    Target: "/data/state",
    VolumeOptions: { NoCopy: true },
  });
  state.duplicateMount = false;
  expect((await machine.create(actor)).machineId).toBe(id);
  expect(state.writable).toBe(true);
  await machine.delete(actor);
  expect([...disks.keys()]).toEqual([`/volumes/${disk}`]);
  await expect(machine.deleteDurableVolume(actor)).rejects.toThrow("docker_failed");
  await machine.deleteDurableVolume(actor);
  expect(state.removals).toBe(1);
});

test("only accepts absolute unix endpoints", () => {
  for (const url of ["tcp://localhost:2375", "http://localhost", "unix://relative", "unix:///a\0b", "unix:///"])
    expect(() => createDockerEngineClient(url)).toThrow("absolute Unix socket");
});

test("ownership inspects in parallel and only 404 proves absence", async () => {
  const calls: string[] = [];
  const first = Promise.withResolvers<Response>();
  let failure: "http" | "socket" | "payload" | undefined;
  const machine = createDockerMachineExecutor({
    hostId,
    installationId,
    cli: unexpectedCli,
    now: () => 1000,
    engine: createDockerEngineClient(endpoint, {
      fetch: async (url, init) => {
        expect(init?.unix).toBe("/run/test-engine.sock");
        expect(init?.redirect).toBe("error");
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path === volume) return reply(404);
        if (failure === "socket") throw Error("private socket diagnostic");
        if (failure === "payload") return Response.json(null);
        return failure === "http" ? reply(500) : first.promise;
      },
    }),
  });
  const absent = machine.isAbsent(request);
  expect(calls).toEqual([container, volume]);
  first.resolve(reply(404));
  expect(await absent).toBe(true);
  for (failure of ["http", "socket", "payload"] as const)
    await expect(machine.isAbsent(request)).rejects.toMatchObject({ code: "docker_failed" });
});

test("runs the owned machine lifecycle, exec and streamed archive over the Engine", async () => {
  let disk: { Name: string; Driver: string; Labels: Record<string, string> } | undefined;
  let config: Record<string, unknown> | undefined;
  let status = "created";
  let exitCode = 0;
  const attachments: (string | undefined)[] = [];
  const engine = createDockerEngineClient(endpoint, {
    async attach(unix, path, stdin) {
      expect(unix).toBe("/run/test-engine.sock");
      expect(path).toBe(`/exec/${execId}/start`);
      attachments.push(stdin);
      return "";
    },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? "GET";
      if (path === volume && method === "GET") return disk ? Response.json(disk) : reply(404);
      if (path === container && method === "GET")
        return config
          ? Response.json({
              Id: id,
              Name: `/${name}`,
              Config: config,
              HostConfig: { Privileged: false },
              Mounts: [{ Type: "volume", Name: `${name}-home`, Destination: "/home/user", RW: true }],
              State: { Status: status, Running: status === "running" },
            })
          : reply(404);
      if (path === "/volumes/create" && method === "POST") {
        disk = JSON.parse(String(init?.body));
        expect(disk).toMatchObject({ Name: `${name}-home`, Driver: "local" });
      } else if (path.startsWith("/images/") && method === "GET") {
        return Response.json({ Id: id });
      } else if (path === "/containers/create" && method === "POST") {
        expect(new URL(String(url)).searchParams.get("name")).toBe(name);
        config = JSON.parse(String(init?.body));
        expect(config).toMatchObject({
          Image: request.image,
          Env: ["HTTPS_PROXY=http://proxy.invalid", "https_proxy=http://proxy.invalid"],
          User: "1000:1000",
          HostConfig: {
            Init: true,
            NanoCpus: 1e9,
            PidsLimit: 4096,
            Memory: 512 * 1024 ** 2,
            MemorySwap: 512 * 1024 ** 2,
            ShmSize: 128 * 1024 ** 2,
            Tmpfs: { "/tmp": "rw,nosuid,nodev,size=134217728,mode=1777" },
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges"],
            Mounts: [{ Type: "volume", Source: `${name}-home`, Target: "/home/user" }],
          },
        });
      } else if (path === `/containers/${id}/start` && method === "POST") status = "running";
      else if (path === `/containers/${id}/stop` && method === "POST") status = "exited";
      else if (path === `/containers/${id}/update` && method === "POST") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ NanoCpus: 1e9, PidsLimit: 4096 });
      } else if (path === `/containers/${id}/exec` && method === "POST") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ Cmd: ["/enrol"], User: "1000:1000", AttachStdin: true });
        return Response.json({ Id: execId });
      } else if (path === `/exec/${execId}/json` && method === "GET") {
        return Response.json({ Running: false, ExitCode: exitCode });
      } else if (path === `/containers/${id}/archive` && method === "PUT") {
        expect(new URL(String(url)).searchParams.get("copyUIDGID")).toBe("1");
        expect(init?.body).toBeInstanceOf(ReadableStream);
        const data = new Uint8Array(await new Response(init?.body).arrayBuffer());
        expect(data.subarray(1024, 1027)).toEqual(Uint8Array.of(1, 2, 3));
      } else if (path === `/containers/${id}` && method === "DELETE") config = undefined;
      else if (path === volume && method === "DELETE") disk = undefined;
      else throw Error(`Unexpected Engine request ${method} ${path}`);
      return reply(204);
    },
  });
  const machine = createDockerMachineExecutor({
    installationId,
    hostId,
    engine,
    proxyEnv: async () => ["HTTPS_PROXY=http://proxy.invalid", "https_proxy=http://proxy.invalid"],
    cli: unexpectedCli,
    now: () => 1000,
    limits: () => ({ cpus: 1, memoryBytes: 512 * 1024 ** 2, pids: 4096 }),
  });

  expect(await machine.create(request)).toMatchObject({ machineId: id });
  const input = { command: ["/enrol"], stdin: '{"enrolment":"inert"}' };
  await machine.bootstrap(request, input);
  expect(attachments).toEqual([input.stdin]);
  exitCode = 1;
  await expect(machine.bootstrap(request, input)).rejects.toMatchObject({ code: "docker_failed" });
  await machine.installRuntime(request, Uint8Array.of(1, 2, 3));
  expect(await machine.stop(request)).toEqual({ machineId: id });
  expect(await machine.isRetainedStop(request)).toBe(true);
  await machine.resume(request);
  expect(await machine.isRunning(request)).toBe(true);
  const labels = disk!.Labels;
  labels["dev.armada.machine.host"] = installationId;
  await expect(machine.delete(request)).rejects.toMatchObject({ code: "ownership_mismatch" });
  labels["dev.armada.machine.host"] = hostId;
  await machine.delete(request);
  expect(await machine.isAbsent(request)).toBe(true);
});

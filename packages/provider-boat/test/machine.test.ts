import { expect, spyOn, test } from "bun:test";
import { capabilities } from "@armada/core/server";
import { testMachineConformance } from "../../core/test-support/machine-conformance.ts";
import { createBoatMachine, createBoatProvider } from "../src/index.ts";
import { createBoatMachineWithLog } from "../src/machine.ts";
import { errorBody, fakeBoat, type Reply, retainedSandbox, sandbox } from "./support.ts";

type Fixture = ReturnType<Parameters<typeof testMachineConformance>[1]["fixture"]>;
type Sandbox = { id: string; state: string; labels: Record<string, string>; createdAt: string };
function fixture(stopOptions: Pick<Parameters<typeof createBoatMachine>[0], "stopBinding" | "onStopped"> = {}) {
  const rows = new Map<string, { account: string; sandbox: Sandbox; workspace: string; bindings: Set<string> }>();
  const replays = new Map<string, string>();
  return {
    adapter({ deploymentId, bindingId }, fault) {
      const fetchBoat = (async (url: string, init?: RequestInit) => {
        const [, id, action] = new URL(url).pathname.slice("/api/v1/".length).split("/");
        const row = rows.get(id ?? "");
        if (init?.method === "GET") {
          const scoped = [...rows.values()].filter(({ account }) => account === bindingId);
          if (!id) return Response.json({ sandboxes: scoped.map(({ sandbox }) => sandbox) });
          if (row?.account === bindingId)
            return Response.json({ ok: true, type: "sandbox.info", sandbox: row.sandbox });
          return Response.json({ error: "missing" }, { status: 404 });
        }
        if (action === "stop" && row && id) {
          fault?.("archive:before");
          const stop = { id: "stop", status: "completed" };
          row.sandbox = { ...retainedSandbox({ stop }), id, labels: row.sandbox.labels };
          fault?.("archive:after");
          return Response.json({ sandbox: row.sandbox });
        }
        const op = id ? "resume" : "create";
        fault?.(`${op}:before`);
        const replay = bindingId + new Headers(init?.headers).get("Idempotency-Key");
        const machineId = replays.get(replay) ?? `machine-${rows.size + 1}`;
        if (!replays.has(replay)) {
          const { labels } = JSON.parse(String(init?.body));
          const data = { ...sandbox(), id: machineId, state: "running", labels };
          rows.set(machineId, {
            account: bindingId,
            sandbox: data,
            workspace: row?.workspace ?? "",
            bindings: new Set(),
          });
          replays.set(replay, machineId);
        }
        fault?.(`${op}:after`);
        return Response.json({ sandbox: rows.get(machineId)?.sandbox });
      }) as typeof fetch;
      const options = { apiKey: "fixture", deploymentId, fetch: fetchBoat, ...stopOptions };
      return createBoatMachine(
        options,
        createBoatProvider(options),
        async ({ bindingRef }) => ({
          serverUrl: "https://armada.test",
          enrolmentToken: bindingRef,
          cacheDir: "/fixture",
          artifact: { sha256: "", bytes: 1 },
        }),
        async () => {},
        async (_host, request) => {
          fault?.("bootstrap:before");
          rows.get(request.sandboxId)?.bindings.add(request.enrolmentToken);
          fault?.("bootstrap:after");
        },
      );
    },
    liveMachines: () =>
      [...rows.values()]
        .filter(({ sandbox }) => sandbox.state !== "archived")
        .map(({ account, sandbox }) => ({
          machineId: sandbox.id,
          bindingId: account,
          deploymentId: sandbox.labels["armada.deployment_id"]!,
          sandboxId: sandbox.labels.sandbox!,
          generation: Number(sandbox.labels.generation),
          createdAt: new Date(sandbox.createdAt),
        })),
    committedRetention: () => undefined,
    runtimeBindings: ({ machineId }) => Array.from(rows.get(machineId)?.bindings ?? []),
    writeWorkspace({ machineId }, content) {
      const row = rows.get(machineId);
      if (row) row.workspace = content;
    },
    readWorkspace: ({ machineId }) => rows.get(machineId)?.workspace,
  } satisfies Fixture;
}
testMachineConformance("Boat Machine", {
  fixture,
  capabilities: capabilities("boat"),
  inventory: true,
  lostCreateResponseStep: "create:after",
  faultSteps: {
    create: ["create:before", "create:after"],
    bootstrap: ["bootstrap:before", "bootstrap:after"],
    stop: ["archive:before", "archive:after"],
    resume: ["resume:before", "resume:after"],
    delete: ["archive:before", "archive:after"],
  },
});

test("a resumed Boat stop receipts the logical generation and replays without another archive", async () => {
  const target = { sandboxId: "sandbox-a", generation: 3, machineId: "machine-1" };
  const binding = { deploymentId: "deployment-a", bindingId: "account" };
  let archives = 0;
  const exits: (Date | undefined)[] = [];
  const machine = fixture({
    stopBinding: { ...target, launchGeneration: 1 },
    onStopped: (at) => exits.push(at),
  }).adapter(binding, (step) => {
    if (step === "archive:before") archives++;
  });
  const original = await machine.create({
    sandboxId: target.sandboxId,
    generation: 1,
    source: { kind: "snapshot", ref: "golden" },
    size: null,
    computeTtlSeconds: 60,
  });
  expect(original.machineId).toBe(target.machineId);
  const log = spyOn(console, "info");
  try {
    await expect(machine.stop({ ...target, generation: 4, retain: true })).rejects.toThrow("incarnation changed");
    const receipt = { sandboxId: target.sandboxId, generation: 3, kind: "disk", ref: target.machineId } as const;
    expect(await machine.stop({ ...target, retain: true })).toEqual(receipt);
    expect(await machine.stop({ ...target, retain: true })).toEqual(receipt);
    expect(archives).toBe(1);
    expect(exits.map((at) => at?.toISOString())).toEqual(["2026-11-09T10:00:00.000Z", "2026-11-09T10:00:00.000Z"]);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toMatchObject([
      { event: "boat_machine_stop", sandboxId: null, generation: 4, request: "not_dispatched" },
      { event: "boat_machine_stop", sandboxId: null, generation: 3, archive: "confirmed", retention: "usable" },
      { event: "boat_machine_stop", sandboxId: null, generation: 3, archive: "already_archived", retention: "usable" },
    ]);
  } finally {
    log.mockRestore();
  }
});

const marker = "PRIVATE_FIXTURE_DETAIL";
const target = { sandboxId: "12345678-1234-4321-8765-123456789abc", generation: 3, machineId: "machine-1" };
const labels = { armada: "sandbox", sandbox: target.sandboxId, org: "org", owner: "owner", extra: marker };
const info = { ok: true, type: "sandbox.info" };
const running = {
  body: { ...info, sandbox: sandbox({ id: target.machineId, labels, state: "running", name: marker }) },
};
const pending = {
  body: {
    ...info,
    sandbox: {
      ...running.body.sandbox,
      state: "archiving",
      stop: {
        id: marker,
        status: "pending",
        requestedAt: "2026-11-09T09:59:00Z",
        lastAttemptAt: null,
        endedAt: null,
        error: null,
      },
    },
  },
};
const accepted = {
  status: 202,
  body: { ok: true, type: "sandbox.stopping", id: target.machineId, status: "stopping", detail: marker },
};
const archived = { body: { ...info, sandbox: retainedSandbox({ id: target.machineId, labels }) } };
const unavailable = errorBody(503, "unavailable", marker);

function stopFixture(replies: Reply[], authorize = async () => {}) {
  const boat = fakeBoat(...replies);
  const exits: [number, Date | undefined][] = [];
  const lines: string[] = [];
  const machine = createBoatMachineWithLog(
    (line) => {
      lines.push(line);
      throw Error("sink unavailable");
    },
    {
      deploymentId: "deployment",
      apiKey: "fixture",
      fetch: boat.fetch,
      stopBinding: { ...target, orgId: labels.org, ownerId: labels.owner },
      onStopped: (at) => {
        exits.push([boat.requests.length, at]);
      },
    },
    boat.provider,
    async () => null,
    authorize,
  );
  return {
    machine,
    exits,
    summaries() {
      expect(lines.join("")).not.toContain(marker);
      return lines.map((line) => JSON.parse(line));
    },
    checkCalls(methods: string[]) {
      const path = `/api/v1/sandboxes/${target.machineId}`;
      expect(boat.requests.map(({ method, path }) => [method, path])).toEqual(
        methods.map((method) => [method, method === "POST" ? `${path}/stop` : path]),
      );
      expect(boat.remaining()).toBe(0);
      expect(boat.sleeps).toEqual([]);
    },
  };
}

function summary(request: string, archive: string, retention = "not_required") {
  return {
    event: "boat_machine_stop",
    at: expect.any(String),
    sandboxId: target.sandboxId,
    generation: target.generation,
    request,
    archive,
    retention,
  };
}

test("Boat stop records no dispatch on conflicting identity or denied authority", async () => {
  const denied = Error(marker);
  const { machine, checkCalls, exits, summaries } = stopFixture(
    [{ body: { sandbox: { ...running.body.sandbox, id: marker } } }, running],
    async () => {
      throw denied;
    },
  );
  await expect(machine.stop({ ...target, retain: false })).rejects.toThrow("incarnation changed");
  await expect(machine.stop({ ...target, retain: false })).rejects.toBe(denied);
  checkCalls(["GET", "GET"]);
  expect(exits).toEqual([]);
  expect(summaries()).toEqual([summary("not_dispatched", "unconfirmed"), summary("not_dispatched", "unconfirmed")]);
});

test("Boat stop preserves transport errors and never infers acknowledgement from dispatch", async () => {
  const { machine, checkCalls, exits, summaries } = stopFixture([running, unavailable, running, Error(marker)]);
  for (const status of [503, undefined]) {
    await expect(machine.stop({ ...target, retain: false })).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
      ...(status ? { status } : {}),
    });
  }
  checkCalls(["GET", "POST", "GET", "POST"]);
  expect(exits).toEqual([]);
  expect(summaries()).toEqual([summary("attempted", "unconfirmed"), summary("attempted", "unconfirmed")]);
});

test("Boat stop keeps checking archive after a contradictory action response", async () => {
  const { machine, checkCalls, exits, summaries } = stopFixture([
    running,
    { body: { ...accepted.body, id: marker } },
    running,
  ]);
  await expect(machine.stop({ ...target, retain: false })).rejects.toThrow("Boat stop is not confirmed.");
  checkCalls(["GET", "POST", "GET"]);
  expect(exits).toEqual([]);
  expect(summaries()).toEqual([summary("attempted", "running")]);
});

const endedPending = { ...pending.body.sandbox.stop, endedAt: "2026-11-09T10:00:00Z" };
const superseded = { ...endedPending, status: "superseded" };
const endedFailing = {
  body: { ...info, sandbox: { ...running.body.sandbox, stop: { ...endedPending, status: "failing" } } },
};

test.each([
  { next: "503", reply: unavailable, archive: "unconfirmed" },
  { next: "another ended stop", reply: endedFailing, archive: "running" },
])("Boat stop discounts ended failing evidence before $next", async ({ next, reply, archive }) => {
  const { machine, checkCalls, exits, summaries } = stopFixture([endedFailing, reply]);
  const result = machine.stop({ ...target, retain: false });
  if (next === "503") await expect(result).rejects.toMatchObject({ code: "unavailable", status: 503 });
  else await expect(result).rejects.toThrow("Boat stop is not confirmed.");
  checkCalls(["GET", "GET"]);
  expect(exits).toEqual([]);
  expect(summaries()).toEqual([summary("not_dispatched", archive)]);
});

test.each([
  { operation: "superseded", stop: superseded, request: "attempted" },
  { operation: "pending", stop: pending.body.sandbox.stop, request: "acknowledged" },
])("Boat stop confirms archive independently of a $operation response operation", async ({ stop, request }) => {
  const action = { ...accepted, body: { ...accepted.body, stop, sandbox: pending.body.sandbox } };
  const { machine, checkCalls, exits, summaries } = stopFixture([running, action, archived]);
  expect(await machine.stop({ ...target, retain: false })).toBeNull();
  checkCalls(["GET", "POST", "GET"]);
  expect(exits).toEqual([[3, new Date("2026-11-09T10:00:00Z")]]);
  expect(summaries()).toEqual([summary(request, "confirmed")]);
});

const failing = { body: { ...info, sandbox: { ...running.body.sandbox, stop: { status: "failing", error: marker } } } };

test.each([
  { reason: "superseded response stop", change: { stop: superseded } },
  { reason: "ended response stop", change: { stop: endedPending } },
  { reason: "ended embedded stop", change: { sandbox: { ...pending.body.sandbox, stop: endedPending } } },
  { reason: "resume", change: { type: "sandbox.resuming", status: "resuming" } },
  { reason: "missing fields", change: { type: undefined, status: undefined } },
  { reason: "unknown type", change: { type: marker } },
  { reason: "wrong status", change: { status: "resuming" } },
  { reason: "negative", change: { ok: false } },
  { reason: "interrupt", change: { conversationId: marker } },
  { reason: "fork", change: { giftLimitNotice: marker } },
  { reason: "wrong machine", change: { sandbox: { ...running.body.sandbox, id: marker } } },
  { reason: "missing labels", change: { sandbox: { ...running.body.sandbox, labels: undefined } } },
  {
    reason: "wrong generation",
    change: { sandbox: { ...running.body.sandbox, labels: { ...labels, generation: "1" } } },
  },
  { reason: "superseded", change: { sandbox: { ...running.body.sandbox, stop: { status: "superseded" } } } },
])("Boat stop records only an attempt for $reason before a 503", async ({ change }) => {
  const action = { ...accepted, body: { ...accepted.body, ...change } };
  const { machine, checkCalls, exits, summaries } = stopFixture([running, action, unavailable]);
  await expect(machine.stop({ ...target, retain: false })).rejects.toMatchObject({ code: "unavailable", status: 503 });
  checkCalls(["GET", "POST", "GET"]);
  expect(exits).toEqual([]);
  expect(summaries()).toEqual([summary("attempted", "unconfirmed")]);
});

test("Boat stop confirms a later archive independently of an incomplete action", async () => {
  const { machine, checkCalls, exits, summaries } = stopFixture([
    running,
    { body: { ok: true, id: target.machineId } },
    archived,
  ]);
  expect(await machine.stop({ ...target, retain: false })).toBeNull();
  checkCalls(["GET", "POST", "GET"]);
  expect(exits).toEqual([[3, new Date("2026-11-09T10:00:00Z")]]);
  expect(summaries()).toEqual([summary("attempted", "confirmed")]);
});

test("Boat stop acknowledges a matching stop action independently of a negative archive GET", async () => {
  const action = { ...accepted, body: { ...accepted.body, sandbox: pending.body.sandbox } };
  const { machine, checkCalls, exits, summaries } = stopFixture([
    running,
    action,
    { body: { ...archived.body, ok: false } },
  ]);
  expect(await machine.stop({ ...target, retain: false })).toBeNull();
  checkCalls(["GET", "POST", "GET"]);
  expect(exits).toEqual([[3, new Date("2026-11-09T10:00:00Z")]]);
  expect(summaries()).toEqual([summary("acknowledged", "unconfirmed")]);
});

test.each([
  { next: "503", reply: unavailable, archive: "unconfirmed" },
  { next: "failing", reply: failing, archive: "failing" },
  { next: "archived", reply: archived, archive: "confirmed" },
])(
  "Boat stop observes an existing failing stop followed by $next without dispatch",
  async ({ next, reply, archive }) => {
    const { machine, checkCalls, exits, summaries } = stopFixture([failing, reply]);
    const result = machine.stop({ ...target, retain: false });
    if (next === "503") await expect(result).rejects.toMatchObject({ code: "unavailable", status: 503 });
    else if (next === "failing") await expect(result).rejects.toThrow("Boat stop is not confirmed.");
    else expect(await result).toBeNull();
    checkCalls(["GET", "GET"]);
    expect(exits).toEqual(next === "archived" ? [[2, new Date("2026-11-09T10:00:00Z")]] : []);
    expect(summaries()).toEqual([summary("already_failing", archive)]);
  },
);

test.each([
  { read: "archive", expected: summary("not_dispatched", "unconfirmed", "usable") },
  { read: "retention", expected: summary("not_dispatched", "already_archived", "unconfirmed") },
])("Boat stop discounts only the negative $read GET while preserving the disk receipt", async ({ read, expected }) => {
  const negative = { body: { ...archived.body, ok: false } };
  const { machine, checkCalls, exits, summaries } = stopFixture(
    read === "archive" ? [negative, archived] : [archived, negative],
  );
  expect(await machine.stop({ ...target, retain: true })).toEqual({
    sandboxId: target.sandboxId,
    generation: target.generation,
    kind: "disk",
    ref: target.machineId,
  });
  checkCalls(["GET", "GET"]);
  expect(exits).toEqual([[1, new Date("2026-11-09T10:00:00Z")]]);
  expect(summaries()).toEqual([expected]);
});

test("Boat stop cannot confirm either read from incomplete or unrelated envelopes", async () => {
  const { machine, checkCalls, exits, summaries } = stopFixture([
    { body: { sandbox: archived.body.sandbox } },
    { body: { ...archived.body, type: "sandbox.error" } },
  ]);
  expect(await machine.stop({ ...target, retain: true })).toMatchObject({ kind: "disk", ref: target.machineId });
  checkCalls(["GET", "GET"]);
  expect(exits).toEqual([[1, new Date("2026-11-09T10:00:00Z")]]);
  expect(summaries()).toEqual([summary("not_dispatched", "unconfirmed", "unconfirmed")]);
});

test("Boat physical deletion does not emit a machine stop summary", async () => {
  const machine = fixture().adapter({ deploymentId: "deployment", bindingId: "account" }, undefined);
  const created = await machine.create({
    sandboxId: target.sandboxId,
    generation: target.generation,
    source: { kind: "snapshot", ref: "golden" },
    size: null,
    computeTtlSeconds: 60,
  });
  const log = spyOn(console, "info");
  try {
    await machine.delete({ ...created, scope: "physical-only" });
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test.each([
  {
    next: "running",
    observation: running,
    replies: [accepted, running],
    methods: ["POST", "GET"],
    expected: summary("acknowledged", "running"),
  },
  {
    next: "pending",
    observation: pending,
    replies: [pending],
    methods: ["GET"],
    expected: summary("already_pending", "pending"),
  },
  {
    next: "archived",
    observation: archived,
    replies: [],
    methods: [],
    expected: summary("not_dispatched", "already_archived"),
  },
])(
  "repeated Boat stop after an acknowledged POST and 503 with $next observations",
  async ({ next, observation, replies, methods, expected }) => {
    const { machine, checkCalls, exits, summaries } = stopFixture([
      running,
      accepted,
      unavailable,
      observation,
      observation,
      ...replies,
    ]);
    const request = { ...target, retain: false };
    await expect(machine.stop(request)).rejects.toMatchObject({ code: "unavailable", status: 503 });
    expect((await machine.observe(target)).kind).toBe(next === "archived" ? "absent" : "present");
    if (next === "archived") expect(await machine.stop(request)).toBeNull();
    else await expect(machine.stop(request)).rejects.toThrow("Boat stop is not confirmed.");
    checkCalls(["GET", "POST", "GET", "GET", "GET", ...methods]);
    expect(exits).toEqual(next === "archived" ? [[5, new Date("2026-11-09T10:00:00Z")]] : []);
    expect(summaries()).toEqual([summary("acknowledged", "unconfirmed"), expected]);
  },
);

test("Boat stop separates archive callbacks from pending, unverified and usable retention even with a throwing sink", async () => {
  const snapshot = (lastSnapshotStatus: string) => ({
    body: { ...info, sandbox: { ...archived.body.sandbox, lastSnapshotStatus } },
  });
  const { machine, checkCalls, exits, summaries } = stopFixture([
    running,
    accepted,
    archived,
    snapshot("queued"),
    archived,
    snapshot(marker),
    archived,
    archived,
  ]);
  const request = { ...target, retain: true };
  await expect(machine.stop(request)).rejects.toThrow("Boat disk retention is unconfirmed.");
  await expect(machine.stop(request)).rejects.toThrow("Boat disk retention is unconfirmed.");
  expect(await machine.stop(request)).toEqual({
    sandboxId: target.sandboxId,
    generation: target.generation,
    kind: "disk",
    ref: target.machineId,
  });
  checkCalls(["GET", "POST", "GET", "GET", "GET", "GET", "GET", "GET"]);
  expect(exits).toEqual([3, 5, 7].map((count) => [count, new Date("2026-11-09T10:00:00Z")]));
  expect(summaries()).toEqual([
    summary("acknowledged", "confirmed", "pending"),
    summary("not_dispatched", "already_archived", "unconfirmed"),
    summary("not_dispatched", "already_archived", "usable"),
  ]);
});

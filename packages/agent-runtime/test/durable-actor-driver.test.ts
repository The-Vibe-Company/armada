import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DURABLE_ACTOR_PROTOCOL, type DurableActorEvent } from "@armada/core/durable-agents";
import * as rt from "../src/index.ts";

const tempDirs: string[] = [];
afterEach(() => Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))));
const actorId = "11111111-1111-4111-8111-111111111111";
const eventId = "22222222-2222-4222-8222-222222222222";
const tok = ["actor", "tok", "secret", "value"].join("-");
const tplKey = ["tpl", "key", "secret"].join("-");
const ev: DurableActorEvent = {
  id: eventId,
  idempotencyKey: "durable-event-key-0001",
  type: "sync.requested",
  payload: { ok: true },
};
const cfg = (stateDir: string) =>
  ({
    actorId,
    entrypoint: ["bun", "run", "actor.ts"],
    stateDir,
    port: 43123,
    controlUrl: "https://control.armada.example",
    actorToken: tok,
    env: { CUSTOM_FLAG: "1", TEMPLATE_API_KEY: tplKey },
  }) satisfies rt.DurableActorConfiguration;
function fakeClock() {
  let now = 0,
    queued = false;
  const timers = new Set<{ at: number; cb: () => void }>();
  const run = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() =>
      queueMicrotask(() => {
        queued = false;
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next) return;
        timers.delete(next);
        now = next.at;
        next.cb();
        if (timers.size) run();
      }),
    );
  };
  const after = (ms: number, cb: () => void) => {
    const e = { at: now + ms, cb };
    timers.add(e);
    run();
    return () => timers.delete(e);
  };
  return { now: () => now, clock: { now: () => now, after } };
}
function fakeProc(exitOn: "SIGTERM" | "SIGKILL" | "manual" = "SIGTERM") {
  const { promise: exited, resolve: exit } = Promise.withResolvers<number | null>();
  const signals: ("SIGTERM" | "SIGKILL")[] = [];
  const terminate = (sig: "SIGTERM" | "SIGKILL") => {
    signals.push(sig);
    if (sig === exitOn || sig === "SIGKILL") exit(0);
  };
  return { proc: { exited, terminate }, signals, exit };
}
test("boots with in-memory env, polls /health via fake clock, handles failures, keeps stateDir secret-free", async () => {
  const stateDir = await mkdtemp("/tmp/armada-durable-state-");
  tempDirs.push(stateDir);
  const { clock, now } = fakeClock();
  let spawned: { command: string; args: string[]; cwd: string; env: Record<string, string> } | undefined;
  let probes = 0;
  const driver = new rt.DurableActorDriver(cfg(stateDir), {
    clock,
    cwd: "/workspace/app",
    baseEnv: { PATH: "/usr/bin", HOME: "/home/actor", UNRELATED_SECRET: "no-leak" },
    pollIntervalMs: 50,
    spawn: (req) => {
      spawned = req;
      return fakeProc().proc;
    },
    fetch: async (url, init) => {
      expect([url, init.method]).toEqual(["http://127.0.0.1:43123/health", "GET"]);
      probes++;
      if (probes === 1) throw Error("ECONNREFUSED");
      return probes === 2 ? new Response("booting", { status: 503 }) : Response.json({ ok: true });
    },
  });
  await driver.start();
  expect([driver.isReady(), driver.protocol, probes, now()]).toEqual([true, DURABLE_ACTOR_PROTOCOL, 3, 100]);
  expect([spawned?.command, spawned?.args, spawned?.cwd]).toEqual(["bun", ["run", "actor.ts"], "/workspace/app"]);
  const env = spawned?.env ?? {};
  expect([env.UNRELATED_SECRET, env.ARMADA_ACTOR_ID, env.ARMADA_ACTOR_TOKEN, env.ARMADA_STATE_DIR]).toEqual([
    undefined,
    actorId,
    tok,
    stateDir,
  ]);
  expect([env.ARMADA_CONTROL_URL, env.ARMADA_ACTOR_PORT, env.TEMPLATE_API_KEY]).toEqual([
    "https://control.armada.example",
    "43123",
    tplKey,
  ]);
  expect([rt.durableActorSecrets(cfg(stateDir)), await readdir(stateDir)]).toEqual([[tok, tplKey], []]);
  await driver.close();
  const stuck = fakeProc("SIGKILL");
  const timedOut = new rt.DurableActorDriver(cfg("/var/lib/armada-state"), {
    clock: fakeClock().clock,
    healthTimeoutMs: 250,
    pollIntervalMs: 100,
    spawn: () => stuck.proc,
    fetch: async () => new Response("booting", { status: 503 }),
  });
  await expect(timedOut.start()).rejects.toThrow("durable_actor_health_timeout");
  expect([timedOut.isReady(), stuck.signals]).toEqual([false, ["SIGTERM", "SIGKILL"]]);
  const valid = cfg("/var/lib/armada-state");
  expect(rt.parseDurableActorConfiguration(valid)).toEqual(valid);
  expect([rt.pathsOverlap("/var/lib/a", "/var/lib/a/b"), rt.pathsOverlap("/opt/armada", "/var/lib/a")]).toEqual([
    true,
    false,
  ]);
  const bad: Record<string, unknown>[] = [
    { entrypoint: [] },
    { stateDir: "/opt/armada/x" },
    { stateDir: "../x" },
    { port: 70_000 },
  ];
  for (const p of [...bad, { controlUrl: "ftp://x" }, { actorToken: "" }, { extra: 1 }])
    expect(() => rt.parseDurableActorConfiguration({ ...valid, ...p })).toThrow();
});
test.each([
  { base: "/usr/bin", actor: undefined, expected: "/usr/local/bin:/usr/bin" },
  { base: "/custom/bin:/usr/local/bin:/usr/bin", actor: undefined, expected: "/custom/bin:/usr/local/bin:/usr/bin" },
  { base: undefined, actor: undefined, expected: "/usr/local/bin:/usr/bin:/bin" },
  { base: "/usr/local/bin:/usr/bin", actor: "/actor/bin", expected: "/usr/local/bin:/actor/bin" },
])("provides the local tool directory in actor PATH ($expected)", ({ base, actor, expected }) => {
  const config = cfg("/var/lib/armada-state");
  const env = actor === undefined ? config.env : { ...config.env, PATH: actor };
  expect(rt.buildDurableActorEnv({ ...config, env }, { PATH: base }).PATH).toBe(expected);
});
test("logs the native spawn error code when the actor executable is missing", async () => {
  const root = await mkdtemp("/tmp/armada-durable-spawn-");
  tempDirs.push(root);
  const driver = new rt.DurableActorDriver(
    { ...cfg("/var/lib/armada-state"), entrypoint: [join(root, "missing-actor")] },
    { clock: { now: () => 0, after: () => () => {} }, fetch: async () => new Response(null, { status: 503 }) },
  );
  const stderr = spyOn(process.stderr, "write");
  try {
    await expect(driver.start()).rejects.toThrow("durable_actor_exited_before_ready");
    expect(stderr.mock.calls).toEqual([['durable_actor_exited_before_ready: "spawn_error: ENOENT"\n']]);
  } finally {
    stderr.mockRestore();
  }
});
test("logs one redacted stderr diagnostic when the actor exits before readiness", async () => {
  const crashed = fakeProc("manual");
  crashed.exit(1);
  const config = cfg("/var/lib/armada-state");
  config.env.TEMPLATE_API_KEY += " ";
  const driver = new rt.DurableActorDriver(config, {
    clock: fakeClock().clock,
    spawn: () => ({
      ...crashed.proc,
      startupStderr: {
        read: async () => `failed with ${tok}\nconfig ${config.env.TEMPLATE_API_KEY}`,
        discard: () => {},
      },
    }),
    fetch: async () => Response.json({ ok: true }),
  });
  const stderr = spyOn(process.stderr, "write");
  try {
    await expect(driver.start()).rejects.toThrow("durable_actor_exited_before_ready");
    expect(stderr.mock.calls).toEqual([
      ['durable_actor_exited_before_ready: "failed with [REDACTED] config [REDACTED]"\n'],
    ]);
  } finally {
    stderr.mockRestore();
  }
});
test("Runner wires health, deliverDurableEvent redaction/replay, and drainDurableActor", async () => {
  const root = await mkdtemp("/tmp/armada-durable-root-");
  const stateDir = await mkdtemp("/tmp/armada-durable-actor-");
  tempDirs.push(root, stateDir);
  const { proc, signals, exit } = fakeProc("manual");
  const seen: string[] = [];
  const slowHold = Promise.withResolvers<void>();
  const slowEntered = Promise.withResolvers<void>();
  const driver = new rt.DurableActorDriver(cfg(stateDir), {
    clock: fakeClock().clock,
    spawn: () => proc,
    async fetch(url, init) {
      const path = new URL(url).pathname;
      if (path === "/health") return Response.json({ ok: true });
      if (path === "/drain") {
        seen.push("drain");
        exit(0);
        return Response.json({ drained: true });
      }
      const body = JSON.parse(String(init.body)) as DurableActorEvent;
      seen.push(`${body.id}:${body.type}`);
      if (body.type === "fail.secret") return Response.json({ error: `denied ${tok}` }, { status: 500 });
      if (body.type === "slow.work") {
        slowEntered.resolve();
        await slowHold.promise;
      }
      return Response.json({ ok: true }, { status: 202 });
    },
  });
  await driver.start();
  const grant = {
    token: "runner-grant-token-1234",
    sandboxId: "sb-1",
    generation: "1",
    expiresAt: Date.now() + 60_000,
  };
  const journal = new rt.Journal(join(root, "journal.sqlite"), (t) => t.split(tok).join("[REDACTED]"));
  const runner = new rt.Runner(journal, grant, {}, undefined, undefined, undefined, { durableActor: driver });
  const rpc = async (requestId: string, body: Record<string, unknown>) => {
    const res = await runner.handle(
      new Request("http://runtime/v1", {
        method: "POST",
        headers: { [rt.AUTH_HEADER]: grant.token },
        body: JSON.stringify({ version: 1, sandboxId: "sb-1", requestId, ...body }),
      }),
    );
    return { status: res.status, body: (await res.json()) as { result?: unknown; error?: string } };
  };
  const ack = { id: eventId, status: "acked", httpStatus: 202 };
  expect((await rpc("h", { op: "health" })).body.result).toMatchObject({
    ready: true,
    durableActor: { protocol: DURABLE_ACTOR_PROTOCOL, actorId },
  });
  expect((await rpc("e1", { op: "deliverDurableEvent", event: ev })).body.result).toEqual(ack);
  expect((await rpc("e1", { op: "deliverDurableEvent", event: ev })).body.result).toEqual(ack);
  expect(seen).toEqual([`${eventId}:sync.requested`]);
  const failed = await rpc("e2", { op: "deliverDurableEvent", event: { ...ev, type: "fail.secret" } });
  expect(failed.body.result).toEqual({ id: eventId, status: "failed", httpStatus: 500, error: "denied [REDACTED]" });
  expect((await rpc("bad", { op: "deliverDurableEvent", event: { ...ev, idempotencyKey: "short" } })).status).toBe(409);
  const slow = rpc("slow", { op: "deliverDurableEvent", event: { ...ev, type: "slow.work" } });
  await slowEntered.promise;
  const drain = driver.drain();
  expect(await driver.deliverEvent(ev)).toEqual({ id: eventId, status: "failed", error: "actor_draining" });
  slowHold.resolve();
  const done = { drained: true, httpStatus: 200 };
  expect([(await slow).body.result, await drain, (await rpc("d1", { op: "drainDurableActor" })).body.result]).toEqual([
    ack,
    done,
    done,
  ]);
  expect([seen.at(-1), signals, driver.isReady(), await readdir(stateDir)]).toEqual(["drain", [], false, []]);
  await runner.close();
});

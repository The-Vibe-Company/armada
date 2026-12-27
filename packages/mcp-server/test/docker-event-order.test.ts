import { expect, test } from "bun:test";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService, type Sql } from "@armada/core/server";
import { createSqlData } from "../src/data.ts";
import { createDockerHostStore } from "../src/docker-host-store.ts";
import { childKey, durableChildCompleted } from "../src/durable-agents-children.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import { durableWorkers } from "../src/durable-agents-jobs.ts";
import { hash } from "../src/durable-agents-store.ts";
import { DURABLE_ALARM } from "../src/jobs/runner.ts";
import { scopedRuntimeSql } from "../src/runtime-enrolment.ts";
import { runDockerStop } from "./docker-stop.fixture.ts";
import { dockerWakeFixture } from "./docker-wake.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
type Fixture = Awaited<ReturnType<typeof dockerWakeFixture>>;
const future = "2100-01-01 00:00:00.999999+00";

async function withClock<T>(f: Fixture, at: string, work: (tx: Sql) => Promise<T>) {
  return f.store.transaction(async (tx) => {
    await tx.query("select set_config('test.clock',$1,true)", [at]);
    await tx.query(`create function public.clock_timestamp() returns timestamptz language sql
      as $$select current_setting('test.clock')::timestamptz$$`);
    await tx.query("set local search_path=public,pg_catalog");
    const result = await work(tx);
    await tx.query("drop function public.clock_timestamp()");
    return result;
  });
}

function eventAt(f: Fixture, at: string, key: string) {
  return withClock(f, at, async (tx) => f.store.event(tx, (await f.store.read(tx, f.actor, true))!, key, "wake", null));
}

test("host admission follows database time and only committed events advance the clock", async () => {
  const f = await dockerWakeFixture(await seeded());
  const { store, actor } = f;
  await withClock(f, future, async (tx) => {
    const locked = (await store.read(tx, actor, true))!;
    const enqueue = (key: string) => store.event(tx, locked, key, "wake", null);
    await tx.query("savepoint admission");
    await enqueue("interrupted");
    await tx.query("rollback to savepoint admission");
    expect((await store.read(tx, actor))!.lastEventAt).toBeNull();
    const first = await enqueue("first");
    const second = await enqueue("second");
    expect(await enqueue("first")).toEqual(first);
    const { rows } = await tx.query(`
      select e.id,e.created_at=clock_timestamp() as at_clock,
        e.created_at=clock_timestamp()+interval '1 microsecond' as next_tick,
        e.created_at=a.last_event_at as latest
      from durable_agent_events e join durable_agents a on a.id=e.actor_id
      order by e.created_at,e.id`);
    expect(rows).toEqual([
      { id: first.id, at_clock: true, next_tick: false, latest: false },
      { id: second.id, at_clock: false, next_tick: true, latest: true },
    ]);
    expect((await tx.query("select id from jobs where kind='durable_wake'")).rows).toHaveLength(2);
  });
});

test("another actor on the same host cannot advance the event timestamp", async () => {
  const f = await dockerWakeFixture(await seeded());
  const { actor, store } = f;
  await eventAt(f, future, "first");
  await store.transaction(async (tx) => {
    const peer = await store.create(tx, { id: crypto.randomUUID(), orgId: actor.orgId }, actor.ownerId, {
      ...actor,
      externalRef: "peer",
      templateId: actor.templateId!,
      templateRevision: actor.templateRevision!,
    });
    const next = await store.event(tx, peer, "first", "wake", null);
    const { rows } = await tx.query(
      `select e.created_at < prior.created_at as isolated from durable_agent_events e, durable_agent_events prior
       where e.id=$1 and prior.actor_id=$2`,
      [next.id, actor.id],
    );
    expect(rows).toEqual([{ isolated: true }]);
  });
});

test("API, signed child and alarm append at successive microseconds after the last admitted event", async () => {
  const seed = await seeded();
  const f = await dockerWakeFixture(seed);
  const { db, sql, actor, store, jobs, config, services, worker } = f;
  const { encryptionKey } = config;
  const { auth, token } = await harness({}, seed);
  const route = durableRoutes({
    sql,
    jobs,
    config,
    dockerEnabled: true,
    templates: createTemplateService(sql, encryptionKey),
    handlerOptions: { authStore: auth, supabase: { supabaseUrl: "https://example.com", anonKey: "anon" } },
    control: { store: createSqlVaultStore(sql), encryptionKey, data: createSqlData(sql) },
  });
  const owner = await token(actor.ownerId);
  const send = async () => {
    const response = await route(
      new Request(PUBLIC_URL + ops.enqueueEvent.route.path.replace("{id}", actor.id), {
        method: "POST",
        headers: { authorization: `Bearer ${owner}` },
        body: JSON.stringify({ idempotencyKey: "event-replay-key", type: "api", payload: null }),
      }),
    );
    expect(response?.status).toBe(200);
    return ops.enqueueEvent.output.parse(await response!.json());
  };
  const history = await eventAt(f, future, "first");
  await store.eventStatus(sql, actor, history.id, "acked");
  const api = await send();
  const child = crypto.randomUUID();
  await db.query("update durable_agents set allowed_child_templates=array[template_id]");
  await db.query(
    `insert into sandboxes(id,org_id,owner_id,golden_id,provider,provider_sandbox_id,harness,status,stopped_at)
     values($1,$2,$3,$4,'boat','child','codex','stopped',now())`,
    [child, actor.orgId, actor.ownerId, seed.sharedGoldenId],
  );
  await db.query(
    `insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id,state)
     select $1,$2,$3,$4,template_id,id,'{}',$5,'succeeded' from launch_template_revisions where template_id=$6`,
    [actor.orgId, actor.ownerId, childKey(encryptionKey, actor, child), hash(child), child, actor.templateId],
  );
  const complete = () => store.transaction((tx) => durableChildCompleted(tx, encryptionKey, child, "stopped"));
  await complete();
  await store.transaction(async (tx) =>
    store.alarm(tx, (await store.read(tx, actor, true))!, { alarmKey: "timer", wakeAt: "2000-01-01T00:00:00Z" }),
  );
  const alarm = (await jobs.claim(DURABLE_ALARM, worker, 30, 1))!;
  const handler = durableWorkers({ ...services, dockerEnabled: true })[DURABLE_ALARM];
  const fire = () =>
    handler.run(alarm, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(alarm, worker, tx)) === "dispatch",
      handoffGeneration: (handoff) => jobs.handoffGeneration(alarm, worker, handoff),
    });
  await fire();
  await complete();
  expect(await send()).toEqual(api);
  expect(await jobs.complete(alarm, worker, await fire())).toBe(true);
  const { rows } = await db.query(`
    select e.event_type,to_char(e.created_at at time zone 'UTC','YYYY-MM-DD HH24:MI:SS.US') as at,
      e.created_at=a.last_event_at as latest
    from durable_agent_events e join durable_agents a on a.id=e.actor_id order by e.created_at,e.id`);
  expect(rows).toEqual([
    { event_type: "wake", at: "2100-01-01 00:00:00.999999", latest: false },
    { event_type: "api", at: "2100-01-01 00:00:01.000000", latest: false },
    { event_type: "child.completed", at: "2100-01-01 00:00:01.000001", latest: false },
    { event_type: "alarm.fired", at: "2100-01-01 00:00:01.000002", latest: true },
  ]);
  expect((await db.query("select id from jobs where kind='durable_wake'")).rows).toHaveLength(4);
});

test.each(["queued", "dispatched"])(
  "an inverted transaction cannot take a %s predecessor's exhausted replacement budget",
  async (status) => {
    const f = await dockerWakeFixture(await seeded());
    const first = await eventAt(f, future, "first");
    if (status === "dispatched") {
      await f.store.transaction(async (tx) => {
        const actor = (await f.store.read(tx, f.actor, true))!;
        await f.store.eventStatus(tx, actor, first.id, "dispatched");
        await f.store.set(tx, actor, "sleeping", null, 1);
      });
    }
    await f.step();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const job = await f.claim();
      expect(job.attempts).toBe(attempt);
      const decision = await f.run(job);
      await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
      expect(await f.jobs.complete(job, f.worker, decision)).toBe(false);
    }
    const next = await f.enqueue("next");
    expect(await f.enqueue("first")).toEqual({ id: first.id, status });
    const exhausted = await f.claim();
    expect(exhausted.attempts).toBe(4);
    await f.finish(exhausted, await f.run(exhausted));
    expect(await f.enqueue("first")).toEqual({ id: first.id, status: "failed" });
    expect(await f.enqueue("next")).toEqual(next);
    expect((await f.db.query("select id from sandboxes")).rows).toBeEmpty();
    await f.step();
    const own = await f.claim();
    expect(own.attempts).toBe(1);
    await f.finish(own, await f.run(own));
    const current = await f.read();
    expect(current.generation).toBe(status === "dispatched" ? 3 : 2);
    expect(current.activeSandboxId).not.toBeNull();
    expect((await f.db.query("select id from sandboxes")).rows).toEqual([{ id: current.activeSandboxId }]);
  },
);

async function stoppingActor(request?: string) {
  const f = await dockerWakeFixture(await seeded());
  const first = await eventAt(f, future, "first");
  await f.step();
  await f.step();
  const sandbox = (await f.read()).activeSandboxId!;
  const owner = { orgId: f.actor.orgId, userId: f.actor.ownerId };
  const stop = (tx?: Sql) => {
    const hosts = tx ? createDockerHostStore(scopedRuntimeSql(tx), f.config.encryptionKey) : f.hosts;
    return hosts.enqueueStop(owner, sandbox, request);
  };
  return { ...f, first, sandbox, stop };
}

test.each(["event admission", "manual stop"])("%s never reads historical event timestamps", async (operation) => {
  const f = await stoppingActor();
  await f.store.transaction(async (tx) => {
    await tx.query("savepoint restricted");
    await tx.query("revoke select on public.durable_agent_events from service_role");
    await tx.query(
      "grant select(id,status,actor_id,org_id,idempotency_key) on public.durable_agent_events to service_role",
    );
    await tx.query("set local role service_role");
    if (operation === "manual stop") expect(await f.stop(tx)).not.toBeNull();
    else {
      const actor = (await f.store.read(tx, f.actor, true))!;
      expect(await f.store.event(tx, actor, "first", "wake", null)).toEqual(f.first);
      expect((await f.store.event(tx, actor, "next", "wake", null)).status).toBe("queued");
    }
    await tx.query("rollback to savepoint restricted");
  });
});

test("a manual stop includes every event already admitted even after the clock moves back", async () => {
  const f = await stoppingActor();
  const stopped = await f.stop();
  const { rows } = await f.db.query(
    `select j.created_at=e.created_at as captured
     from durable_agent_events e, jobs j where e.id=$1 and j.id=$2`,
    [f.first.id, stopped],
  );
  expect(rows).toEqual([{ captured: true }]);
  await f.step();
  expect((await f.enqueue("first")).status).toBe("failed");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
});

test.each(["queued", "completed"])(
  "an event one microsecond after a %s manual stop can wake after removal",
  async (state) => {
    const f = await stoppingActor(crypto.randomUUID());
    await f.store.eventStatus(f.sql, f.actor, f.first.id, "acked");
    await f.db.query("update jobs set state='done' where kind='durable_wake'");
    await f.db.query("update jobs set deadline_at=now() where kind='launch'");
    const stopTime = "2300-01-01 00:00:00.000001+00";
    const stopped = await withClock(f, stopTime, f.stop);
    const remove = async () => {
      expect((await runDockerStop(f.sql, f.config.encryptionKey, f.sandbox)).status).toBe("done");
    };
    if (state === "completed") await remove();
    const next = state === "completed" ? await eventAt(f, stopTime, "next") : await f.enqueue("next");
    const { rows } = await f.db.query(
      `select e.created_at=j.created_at+interval '1 microsecond' as adjacent
       from durable_agent_events e, jobs j where e.id=$1 and j.id=$2`,
      [next.id, stopped],
    );
    expect(rows).toEqual([{ adjacent: true }]);
    if (state === "queued") {
      expect(await f.stop()).toBe(stopped);
      expect(await f.step()).toBe("retry");
      expect(await f.enqueue("next")).toEqual(next);
      expect((await f.read()).activeSandboxId).toBe(f.sandbox);
      await remove();
    }
    await f.step();
    expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
    await f.step();
    await f.step();
    expect((await f.read()).activeSandboxId).not.toBeNull();
    expect(await f.enqueue("next")).toEqual(next);
  },
);

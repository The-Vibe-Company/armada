import { expect, test } from "bun:test";
import { scopeKey } from "@armada/provider-modal";
import { NotFoundError } from "modal";
import { durableSource, durableWorkers, requestDurableIdle } from "../src/durable-agents-jobs.ts";
import { durableStore, first, hash } from "../src/durable-agents-store.ts";
import { DURABLE_ALARM, DURABLE_WAKE } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
type Connect = NonNullable<Parameters<typeof durableWorkers>[2]>;
type RuntimeCall = Parameters<typeof durableWorkers>[0]["runtimeCommands"]["call"];
async function fixture({ connect, call }: { connect?: Connect; call?: RuntimeCall } = {}) {
  const { db, people, sharedGoldenId } = await seeded();
  const sql = bunLikeSql(db);
  const config = { encryptionKey: ENCRYPTION_KEY, publicUrl: PUBLIC_URL };
  const jobs = createJobsStore(sql, config.encryptionKey);
  const store = durableStore(sql, config.encryptionKey, jobs);
  const actor = { id: crypto.randomUUID(), orgId: people.org };
  const golden = crypto.randomUUID();
  const binding = { workspace: "workspace", appId: "ap-test", environment: "main" };
  const scope = scopeKey({ orgId: actor.orgId, userId: people.owner, binding, visibility: "private" });
  await db.query(
    `with golden as (
    insert into goldens (id,org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,provider_snapshot_id,config)
    select $1,$2,$3,'actor-golden','private','modal','workspace','main','ap-test','snapshot',config from goldens where id=$4
  ), machine as (
    insert into modal_machines(scope,org_id,owner_id,visibility,id,request_key,record)
    values($5,$2,$3,'private','builder','builder','{}')
  ) insert into modal_images(scope,name,source_id,record)
    values($5,'snapshot','builder','{"info":{"status":"ready"},"imageId":"im-snapshot"}')`,
    [golden, actor.orgId, people.owner, sharedGoldenId, scope],
  );
  await db.query(
    `insert into durable_agents(id,org_id,owner_id,golden_id,external_ref,provider,entrypoint,volume_name,actor_token_hash)
    values($1,$2,$3,$4,'fixture-actor','modal','["/home/user/actor"]','fixture-volume',$5)`,
    [actor.id, actor.orgId, people.owner, golden, hash("fixture")],
  );
  const unexpected = async () => {
    throw Error("Unexpected external call.");
  };
  const modal = {
    modalTokensFor: connect
      ? async () => ({ tokenId: "fixture-id", tokenSecret: "fixture-secret", scope: "user" as const })
      : unexpected,
  };
  const runtimeCommands = { call: call ?? unexpected };
  const runtimeMcp = { async bindLaunch() {} };
  const workers = durableWorkers({ sql, jobs, config, modal, runtimeCommands, runtimeMcp }, () => 0, connect);
  const owner = crypto.randomUUID();
  const claim = (kind: string) => jobs.claim(kind, owner, 30, 1);
  const run = (job: NonNullable<Awaited<ReturnType<typeof claim>>>) =>
    workers[job.kind === DURABLE_WAKE ? DURABLE_WAKE : DURABLE_ALARM].run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, owner, tx)) === "dispatch",
      handoffGeneration: unexpected,
    });
  return { db, sql, people, actor, jobs, store, claim, run, owner, read: async () => (await store.read(sql, actor))! };
}

async function recover(f: Awaited<ReturnType<typeof fixture>>) {
  const crashed = (await f.claim(DURABLE_WAKE))!;
  const uncommitted = await f.run(crashed);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [crashed.id]);
  const recovered = (await f.claim(DURABLE_WAKE))!;
  expect(await f.jobs.complete(crashed, f.owner, uncommitted)).toBe(false);
  expect(await f.jobs.complete(recovered, f.owner, await f.run(recovered))).toBe(true);
}

test("wake recovery launches once after the waking intent commits and fences stale generations", async () => {
  const f = await fixture();
  expect(await f.store.read(f.sql, { ...f.actor, orgId: f.people.otherOrg })).toBeUndefined();
  await expect(durableSource(f.sql, f.actor.orgId, f.people.owner, { provider: "boat" })).rejects.toMatchObject({
    code: "invalid",
  });
  const actor = await f.read();
  const enqueue = () => f.store.transaction((tx) => f.store.event(tx, actor, "fixture-event-key", "test", null));
  expect(await enqueue()).toEqual(await enqueue());
  const intent = (await f.claim(DURABLE_WAKE))!;
  expect(await f.jobs.complete(intent, f.owner, await f.run(intent))).toBe(true);
  expect(await f.read()).toMatchObject({ status: "waking", generation: 1, activeSandboxId: null });
  await expect(f.store.set(f.sql, actor, "error")).rejects.toMatchObject({ code: "conflict" });
  await recover(f);
  expect((await f.read()).activeSandboxId).not.toBeNull();
  expect((await f.db.query("select kind from jobs where kind in ('launch','launch_initial_turn')")).rows).toEqual([
    { kind: "launch" },
  ]);
});

test("drain recovery settles an observed exit only under a current lease", async () => {
  const f = await fixture();
  const actor = await f.read();
  const sandbox = crypto.randomUUID();
  await f.db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,harness,provider,status,runtime_transport,stopped_at,provider_sandbox_id)
    values($1,$2,$3,$4,'codex','modal','stopped','dialout',now(),'sb-fixture')`,
    [sandbox, actor.goldenId, actor.orgId, actor.ownerId],
  );
  await f.store.set(f.sql, actor, "running", sandbox);
  await f.store.transaction(async (tx) => requestDurableIdle(tx, f.store, (await f.store.read(tx, actor, true))!));
  await recover(f);
  expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
});

test("scheduled alarms use run_after and hand off one event and wake transactionally", async () => {
  const { db, actor, store, claim, run } = await fixture();
  const at = new Date("2100-01-01");
  const alarmId = crypto.randomUUID();
  await db.query(
    `insert into durable_agent_alarms(id,actor_id,org_id,alarm_key,wake_at,payload_enc)
    values($1,$2,$3,'timer',$4,$5::text::bytea)`,
    [alarmId, actor.id, actor.orgId, at, await store.seal(null)],
  );
  await store.transaction((tx) => store.schedule(tx, DURABLE_ALARM, actor, alarmId, { alarmId }, at));
  expect(await claim(DURABLE_ALARM)).toBeUndefined();
  await db.exec("update jobs set run_after='-infinity'; update durable_agent_alarms set wake_at='-infinity'");
  const fired = (await claim(DURABLE_ALARM))!;
  await run(fired);
  await run(fired);
  const alarm = await first(db.query<{ status: string }>("select status from durable_agent_alarms"));
  expect(alarm?.status).toBe("fired");
  expect((await db.query("select event_type from durable_agent_events")).rows).toEqual([{ event_type: "alarm.fired" }]);
  expect(await claim(DURABLE_WAKE)).toBeDefined();
});

test("archive waits for the stop and reconciles a lost volume deletion reply", async () => {
  let removed = false;
  let calls = 0;
  const f = await fixture({
    connect: (options) =>
      ({
        apps: {
          async fromName(request: string) {
            const middleware = options?.grpcMiddleware?.[0];
            if (!middleware) throw new Error("Missing Modal gRPC middleware.");
            const response = { appId: "ap-test" };
            const result = await middleware(
              {
                method: {
                  path: "/modal.client.ModalClient/AppGetOrCreate",
                  requestStream: false,
                  responseStream: false,
                  options: {},
                },
                request,
                requestStream: false,
                responseStream: false,
                async *next() {
                  yield* [];
                  return response;
                },
              },
              {},
            ).next();
            expect(result).toEqual({ done: true, value: response });
            return result.value;
          },
        },
        volumes: {
          async delete(name: string, options: { environment: string }) {
            expect(name).toBe("fixture-volume");
            expect(options.environment).toBe("main");
            calls++;
            if (removed) throw new NotFoundError("Volume missing");
            removed = true;
            throw new Error("Lost volume deletion response.");
          },
        },
        async close() {},
      }) as unknown as ReturnType<Connect>,
  });
  const actor = await f.read();
  const sandbox = crypto.randomUUID();
  await f.db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,harness,provider,status,runtime_transport,provider_sandbox_id)
     values($1,$2,$3,$4,'codex','modal','stopping','dialout','sb-fixture')`,
    [sandbox, actor.goldenId, actor.orgId, actor.ownerId],
  );
  await f.db.query(
    `insert into modal_server_apps(org_id,authority,authority_scope,authority_owner_id,app_name,app_id,environment)
     values($1,'owner','user',$2,'fixture','ap-test','main')`,
    [actor.orgId, actor.ownerId],
  );
  await f.store.set(f.sql, actor, "running", sandbox, 1);
  await f.store.transaction(async (tx) => f.store.archive(tx, (await f.store.read(tx, actor, true))!));

  const waiting = (await f.claim(DURABLE_WAKE))!;
  const result = await f.run(waiting);
  expect(result.status).toBe("retry");
  expect(calls).toBe(0);
  await f.jobs.complete(waiting, f.owner, result);
  await f.db.query("update sandboxes set status='stopped',stopped_at=now() where id=$1", [sandbox]);
  const lost = (await f.claim(DURABLE_WAKE))!;
  expect((await f.run(lost)).status).toBe("retry");
  expect(removed).toBe(true);
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [lost.id]);
  const replacement = (await f.claim(DURABLE_WAKE))!;
  const repaired = await f.run(replacement);
  expect(repaired.status).toBe("done");
  expect(await f.jobs.complete(replacement, f.owner, repaired)).toBe(true);
  expect(await f.read()).toMatchObject({ status: "archived", generation: 2, activeSandboxId: null });
  expect(calls).toBe(2);
});

test("a lost event ACK settlement reuses the admitted runtime command", async () => {
  const deliveries = new Map<string, string>();
  let replays = 0;
  const f = await fixture({
    call: async (_owner, request, options) => {
      if (request.op !== "deliverDurableEvent") throw new Error("Unexpected runtime request.");
      const { requestId, event } = request;
      if (deliveries.has(requestId)) replays++;
      deliveries.set(requestId, event.id);
      return {
        epoch: options?.expectedEpoch ?? "",
        requestId,
        status: 200,
        body: {
          version: 1,
          requestId,
          result: { id: event.id, status: "acked" },
        },
      };
    },
  });
  const actor = await f.read();
  const sandbox = crypto.randomUUID();
  await f.db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,harness,provider,status,runtime_transport,provider_sandbox_id)
     values($1,$2,$3,$4,'codex','modal','ready','dialout','sb-fixture')`,
    [sandbox, actor.goldenId, actor.orgId, actor.ownerId],
  );
  await f.db.query(
    "insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash) values($1,1,1,$2)",
    [sandbox, hash("runtime-fixture")],
  );
  await f.jobs.enqueue("launch", sandbox, 1, "allocated", null, {
    orgId: actor.orgId,
    maxAttempts: 1,
    deadline: new Date("2100-01-01"),
    request: { ownerId: actor.ownerId, digest: hash(sandbox) },
  });
  const launch = (await f.claim("launch"))!;
  await f.jobs.complete(launch, f.owner, { status: "done" });
  await f.store.set(f.sql, actor, "running", sandbox, 1);
  const queued = await f.store.transaction(async (tx) =>
    f.store.event(tx, (await f.store.read(tx, actor, true))!, "delivery-replay-key", "test", null),
  );

  await recover(f);

  expect([...deliveries.values()]).toEqual([queued.id]);
  expect(replays).toBe(1);
  const event = await first(
    f.db.query<{ status: string }>("select status from durable_agent_events where id=$1", [queued.id]),
  );
  expect(event?.status).toBe("acked");
});

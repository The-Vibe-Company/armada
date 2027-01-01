import { expect, test } from "bun:test";
import { durableAgentOperations } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService, decryptSecret, encryptSecret } from "@armada/core/server";
import { createModalMachine, type ModalMachineOptions, scopeKey } from "@armada/provider-modal";
import { NotFoundError } from "modal";
import { createSqlData } from "../src/data.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import {
  durableWorkers,
  MAX_EVENT_DELIVERIES,
  requestDurableIdle,
  WAKE_HEALTH_DEADLINE_MS,
} from "../src/durable-agents-jobs.ts";
import { durableSource } from "../src/durable-agents-source.ts";
import { durableStore, first, hash } from "../src/durable-agents-store.ts";
import { createLaunchJob } from "../src/jobs/launch.ts";
import { type ModalLaunchAllocation, runFailedModalLaunchDelete, runModalLaunch } from "../src/jobs/modal-launch.ts";
import { createJobsRunner, DURABLE_ALARM, DURABLE_WAKE, type Job } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { createLaunchResolver, resolveLaunchBinding } from "../src/machine-binding.ts";
import { prepareDurableActorRuntime } from "../src/runtime-launch-environment.ts";
import { transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { deleteSandboxWithActivity } from "../src/sandbox-rest-controls.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat, harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
type Connect = NonNullable<Parameters<typeof durableWorkers>[2]>;
type RuntimeCall = Parameters<typeof durableWorkers>[0]["runtimeCommands"]["call"];
async function fixture({
  connect,
  call,
  now = () => 0,
}: {
  connect?: Connect;
  call?: RuntimeCall;
  now?: () => number;
} = {}) {
  const data = await seeded();
  const { db, people, sharedGoldenId } = data;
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
  const workers = durableWorkers(
    { sql, jobs, config, modal, runtimeCommands, runtimeMcp, dockerEnabled: false },
    now,
    connect,
  );
  const owner = crypto.randomUUID();
  const claim = (kind: string) => jobs.claim(kind, owner, 30, 1);
  const run = (job: NonNullable<Awaited<ReturnType<typeof claim>>>) =>
    workers[job.kind === DURABLE_WAKE ? DURABLE_WAKE : DURABLE_ALARM].run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, owner, tx)) === "dispatch",
      handoffGeneration: unexpected,
    });
  const read = async () => (await store.read(sql, actor))!;
  return {
    db,
    sql,
    people,
    actor,
    jobs,
    store,
    claim,
    run,
    owner,
    read,
    concurrency: workers[DURABLE_WAKE].concurrency,
    async archiveAsOwner() {
      const { auth, token, admitBoat } = await harness({}, data);
      const route = durableRoutes({
        sql,
        jobs,
        config,
        dockerEnabled: false,
        templates: createTemplateService(sql, ENCRYPTION_KEY),
        handlerOptions: { authStore: auth, supabase: { supabaseUrl: PUBLIC_URL, anonKey: "anon" } },
        control: {
          store: createSqlVaultStore(sql),
          encryptionKey: ENCRYPTION_KEY,
          providerFor: fakeBoat().providerFor,
          admitModalLaunch: admitBoat,
          data: createSqlData(sql),
        },
      });
      const response = await route(
        new Request(PUBLIC_URL + durableAgentOperations.create.route.path + "/" + actor.id + "/archive", {
          method: "POST",
          headers: { authorization: "Bearer " + (await token(people.owner)) },
        }),
      );
      expect(response?.status).toBe(200);
    },
  };
}

async function recover(f: Awaited<ReturnType<typeof fixture>>) {
  const crashed = (await f.claim(DURABLE_WAKE))!;
  const uncommitted = await f.run(crashed);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [crashed.id]);
  const recovered = (await f.claim(DURABLE_WAKE))!;
  expect(await f.jobs.complete(crashed, f.owner, uncommitted)).toBe(false);
  expect(await f.jobs.complete(recovered, f.owner, await f.run(recovered))).toBe(true);
}

test("Modal event timestamps retain transaction time even when prior history is ahead", async () => {
  const { store, actor } = await fixture();
  await store.transaction(async (tx) => {
    const current = (await store.read(tx, actor, true))!;
    await store.event(tx, current, "first", "wake", null);
    await tx.query(
      `with prior as (
         update durable_agents set last_event_at=now()+interval '1 hour' where id=$1 returning id,last_event_at
       )
       update durable_agent_events e set created_at=prior.last_event_at from prior where e.actor_id=prior.id`,
      [current.id],
    );
    const next = await store.event(tx, current, "next", "wake", null);
    const { rows } = await tx.query(
      `select e.created_at=now() and a.last_event_at=e.created_at as unchanged
       from durable_agent_events e join durable_agents a on a.id=e.actor_id where e.id=$1`,
      [next.id],
    );
    expect(rows).toEqual([{ unchanged: true }]);
  });
});

test("wake recovery launches once after the waking intent commits and fences stale generations", async () => {
  const f = await fixture();
  expect(await f.store.read(f.sql, { ...f.actor, orgId: f.people.otherOrg })).toBeUndefined();
  // @ts-expect-error An untyped caller must still hit the runtime guard for an unsupported provider.
  await expect(durableSource(f.sql, f.actor.orgId, f.people.owner, { provider: "boat" })).rejects.toMatchObject({
    code: "invalid",
  });
  const {
    rows: [account],
  } = await f.db.query<{ id: string }>(
    "select id from credentials where scope='org' and owner_id=$1 and kind='openai'",
    [f.actor.orgId],
  );
  await f.db.query(
    "update durable_agents set org_subscription_access=true, model_account_ids=array[$2::uuid] where id=$1",
    [f.actor.id, account!.id],
  );
  const actor = await f.read();
  const enqueue = () => f.store.transaction((tx) => f.store.event(tx, actor, "fixture-event-key", "test", null));
  expect(await enqueue()).toEqual(await enqueue());
  const intent = (await f.claim(DURABLE_WAKE))!;
  expect(await f.jobs.complete(intent, f.owner, await f.run(intent))).toBe(true);
  expect(await f.read()).toMatchObject({ status: "waking", generation: 1, activeSandboxId: null });
  await expect(f.store.set(f.sql, actor, "error")).rejects.toMatchObject({ code: "conflict" });
  await recover(f);
  expect((await f.read()).activeSandboxId).not.toBeNull();
  const {
    rows: [launch],
  } = await f.db.query<{ kind: string; payload_enc: Uint8Array<ArrayBuffer> }>(
    "select kind,payload_enc from jobs where kind in ('launch','launch_initial_turn')",
  );
  expect(launch?.kind).toBe("launch");
  const payload = JSON.parse(await decryptSecret(launch!.payload_enc, ENCRYPTION_KEY));
  expect(payload.durableActorOrgSubscriptions).toEqual({ enabled: true, accountIds: [account!.id] });
  expect(payload.durableActor.env).toEqual({});
  expect(payload).not.toHaveProperty("nativeAuthSecrets");
});

test("runtime preparation selects active org accounts in priority order and preserves Vault overrides", async () => {
  const { db, sql, people, actor } = await fixture();
  const key = ENCRYPTION_KEY;
  const oauth = "fixture-oauth";
  const auth = JSON.stringify({ tokens: { access_token: "fixture-access" } });
  const morph = "fixture-morph";
  const model = "example-model";
  const encrypted = await Promise.all(
    [oauth, auth, JSON.stringify({ apiKey: morph, models: [model] }), "fixture-other"].map((value) =>
      encryptSecret(value, key),
    ),
  );
  const { rows } = await db.query<{ id: string; name: string }>(
    `insert into credentials(scope,owner_id,kind,name,value_enc,status,expires_at) values
      ('org',$1,'claude_oauth','priority',$4,'active',null),
      ('org',$1,'codex_auth','codex',$5,'active',null),
      ('org',$1,'morph','morph',$6,'active',null),
      ('user',$2,'opencode','personal',$7,'active',null),
      ('org',$3,'opencode','other-org',$7,'active',null),
      ('org',$1,'opencode','expired',$7,'active','-infinity'),
      ('org',$1,'opencode','revoked',$7,'revoked',null)
     returning id,name`,
    [people.org, people.owner, people.otherOrg, ...encrypted],
  );
  const account = (name: string) => rows.find((row) => row.name === name)!.id;
  const {
    rows: [override],
  } = await db.query<{ id: string }>(
    `insert into application_secrets(org_id,owner_id,scope,name,value_enc)
     values($1,$2,'org','AO_MORPH_API_KEY',$3) returning id`,
    [people.org, people.owner, encrypted[3]],
  );
  const prepare = (
    enabled: boolean,
    accountIds: string[],
    bindings: Parameters<typeof prepareDurableActorRuntime>[5] = [],
  ) =>
    prepareDurableActorRuntime(
      sql,
      key,
      {
        id: crypto.randomUUID(),
        orgId: people.org,
        ownerId: people.owner,
        provider: "modal",
        status: "starting",
        harness: "codex",
        visibility: "private",
        expiresAt: "2100-01-01",
        repositoryDir: null,
        deletedAt: null,
        stopRequestedAt: null,
      },
      { runtime: { sha256: "a".repeat(64), bytes: 1 }, harnesses: {} },
      {
        actorId: actor.id,
        actorToken: "fixture",
        controlUrl: PUBLIC_URL,
        port: 8080,
        stateDir: "/var/lib/armada-state",
        entrypoint: ["actor"],
      },
      bindings,
      { enabled, accountIds },
    );
  const { configuration } = await prepare(true, [account("priority"), account("codex"), account("morph")]);
  const env = configuration.durableActor.env!;
  expect(env).toMatchObject({
    CLAUDE_CODE_OAUTH_TOKEN: oauth,
    ANTHROPIC_OAUTH_TOKEN: oauth,
    ARMADA_CODEX_AUTH_JSON: auth,
    AO_MORPH_API_KEY: morph,
    AO_MORPH_BASE_URL: "https://api.morphllm.com/v1",
    AO_MORPH_MODELS: JSON.stringify([model]),
  });
  expect(env.OPENCODE_API_KEY).toBeUndefined();
  expect(configuration.nativeAuthSecrets).toContain("fixture-access");
  expect(JSON.parse(env.AO_ORG_SUBSCRIPTION_ACCOUNTS!)).toEqual([
    { id: account("priority"), name: "priority", kind: "claude_oauth", provider: "anthropic" },
    { id: account("codex"), name: "codex", kind: "codex_auth", provider: "openai" },
    { id: account("morph"), name: "morph", kind: "morph", provider: "morph", models: [model] },
    expect.objectContaining({ kind: "openai", provider: "openai" }),
  ]);
  const explicit = await prepare(
    false,
    [account("personal"), account("morph")],
    [{ key: "AO_MORPH_API_KEY", secretId: override!.id, version: 1 }],
  );
  expect(explicit.configuration.durableActor.env).toEqual({
    AO_MORPH_API_KEY: "fixture-other",
    AO_MORPH_BASE_URL: env.AO_MORPH_BASE_URL!,
    AO_MORPH_MODELS: env.AO_MORPH_MODELS!,
    AO_ORG_SUBSCRIPTION_ACCOUNTS: JSON.stringify([
      { id: account("morph"), name: "morph", kind: "morph", provider: "morph", models: [model] },
    ]),
  });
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

test("idle requests give each actor at the same generation its own idempotent drain", async () => {
  const { actor, db, sql, store, jobs, claim, run, owner } = await fixture();
  const other = { ...actor, id: crypto.randomUUID() };
  await db.query(
    `insert into durable_agents(id,org_id,owner_id,golden_id,external_ref,provider,entrypoint,volume_name,actor_token_hash)
     select $1,org_id,owner_id,golden_id,'other',provider,entrypoint,'other-volume',actor_token_hash
     from durable_agents where id=$2`,
    [other.id, actor.id],
  );
  const drain = (scope: typeof actor) =>
    store.transaction(async (tx) => requestDurableIdle(tx, store, (await store.read(tx, scope, true))!));
  for (const scope of [actor, other]) {
    await store.set(sql, (await store.read(sql, scope))!, "running", null, 1);
    await drain(scope);
    await expect(drain(scope)).rejects.toThrow("Durable agent is busy");
    const wake = await claim(DURABLE_WAKE);
    expect(wake?.payload).toMatchObject(scope);
    expect(await jobs.complete(wake!, owner, await run(wake!))).toBe(true);
    expect(await store.read(sql, scope)).toMatchObject({ status: "sleeping", generation: 1 });
  }
  expect(await claim(DURABLE_WAKE)).toBeUndefined();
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

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Scope = Fixture["actor"];
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const reply = (requestId: string, options: Parameters<RuntimeCall>[2], result: unknown) => ({
  epoch: options?.expectedEpoch ?? "",
  requestId,
  status: 200,
  body: { version: 1, requestId, result },
});
const enqueue = (f: Fixture, scope: Scope, key: string) =>
  f.store.transaction(async (tx) => f.store.event(tx, (await f.store.read(tx, scope, true))!, key, "test", null));
const eventStatus = async (f: Fixture, id: string) =>
  (await first(
    f.db.query<{ status: string; last_error: string | null }>(
      "select status,last_error from durable_agent_events where id=$1",
      [id],
    ),
  ))!;
const machines = async (f: Fixture, scope: Scope) =>
  (
    await f.db.query<{ sandbox_id: string }>(
      "select sandbox_id from durable_agent_sandboxes where actor_id=$1 order by generation",
      [scope.id],
    )
  ).rows.map((row) => row.sandbox_id);

async function agent(f: Fixture, ref: string) {
  const scope = { ...f.actor, id: crypto.randomUUID() };
  await f.db.query(
    `insert into durable_agents(id,org_id,owner_id,golden_id,external_ref,provider,entrypoint,volume_name,actor_token_hash)
     select $1,org_id,owner_id,golden_id,$3,provider,entrypoint,$3,actor_token_hash from durable_agents where id=$2`,
    [scope.id, f.actor.id, ref],
  );
  return scope;
}

async function boot(f: Fixture, sandbox: string) {
  await f.db.transaction(async (tx) => {
    await tx.query("set local session_replication_role=replica");
    await tx.query("update sandboxes set provider_sandbox_id='sb-'||id where id=$1 and provider_sandbox_id is null", [
      sandbox,
    ]);
  });
  await f.db.query("update jobs set state='done' where kind='launch' and sandbox_id=$1", [sandbox]);
  await f.db.query(
    `insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash)
     select id,lifecycle_generation,1,$2 from sandboxes where id=$1
     on conflict(sandbox_id) do update set lifecycle_generation=excluded.lifecycle_generation,epoch=1,
       runtime_hash=excluded.runtime_hash,enrolment_hash=null,enrolment_expires_at=null,configuration_enc=null`,
    [sandbox, hash(sandbox)],
  );
  const row = await first(
    f.db.query<{ generation: string }>("select lifecycle_generation::text as generation from sandboxes where id=$1", [
      sandbox,
    ]),
  );
  const ready = await transitionSandbox(f.sql, {
    sandboxId: sandbox,
    expectedGeneration: row!.generation,
    fromStates: ["starting"],
    toState: "ready",
    actor: "runtime_enrolment",
    code: "runtime_enrolled",
    effects: [],
  });
  expect(ready.kind).toBe("applied");
}

async function onMachine(f: Fixture, scope: Scope, status: "running" | "waking") {
  const actor = (await f.store.read(f.sql, scope))!;
  const sandbox = crypto.randomUUID();
  await f.db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,harness,provider,status,runtime_transport,provider_sandbox_id)
     values($1,$2,$3,$4,'codex','modal','starting','dialout',$5)`,
    [sandbox, actor.goldenId, actor.orgId, actor.ownerId, `sb-${sandbox}`],
  );
  await f.jobs.enqueue("launch", sandbox, 1, sandbox, null, {
    orgId: actor.orgId,
    maxAttempts: 1,
    deadline: new Date("2100-01-01"),
    request: { ownerId: actor.ownerId, digest: hash(sandbox) },
  });
  await boot(f, sandbox);
  await f.store.set(f.sql, actor, status, sandbox, 1);
  return sandbox;
}

const ownerSandboxes = (f: Fixture) =>
  createSqlData(f.sql)({ via: "service", userId: f.people.owner, orgs: [{ orgId: f.actor.orgId, role: "member" }] })
    .sandboxes;
const archive = (f: Fixture) =>
  f.store.transaction(async (tx) => f.store.archive(tx, (await f.store.read(tx, f.actor, true))!));

async function alarmWake({ spoof = false, healthy = true, generation = 0 } = {}) {
  const delivered: string[] = [];
  const removed: string[] = [];
  const apps = { fromName: async () => ({ appId: "ap-test" }) };
  const storage = new Set<string>();
  const volumes = {
    async delete(name: string) {
      removed.push(name);
      if (!storage.delete(name)) throw new NotFoundError("Missing volume");
    },
  };
  const f: Fixture = await fixture({
    connect: () => ({ apps, volumes, async close() {} }) as unknown as ReturnType<Connect>,
    now: () => Date.UTC(2099, 0, 1),
    call: async (_owner, request, options) => {
      if (request.op === "health")
        return reply(request.requestId, options, { ready: healthy, durableActor: { actorId: f.actor.id } });
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected request.");
      delivered.push(request.event.id);
      return reply(request.requestId, options, { id: request.event.id, status: "acked" });
    },
  });
  const { db, sql, actor, store, jobs, owner, claim, read } = f;
  if (generation) await store.set(sql, await read(), "sleeping", null, generation);
  const alarm = await store.transaction(async (tx) =>
    store.alarm(tx, (await store.read(tx, actor, true))!, { alarmKey: "timer", wakeAt: "2000-01-01T00:00:00Z" }),
  );
  if (spoof) {
    const payload = { alarmKey: "timer", payload: null };
    await store.transaction(async (tx) =>
      store.event(tx, (await store.read(tx, actor, true))!, alarm.id, "alarm.fired", payload),
    );
  }
  const fired = (await claim(DURABLE_ALARM))!;
  await f.run(fired);
  expect(await jobs.complete(fired, owner, await f.run(fired))).toBe(true);
  const event = (await first(db.query<{ id: string }>("select id from durable_agent_events")))!;
  const step = async () => {
    const wake = (await claim(DURABLE_WAKE))!;
    expect(await jobs.complete(wake, owner, await f.run(wake))).toBe(true);
    await db.query("update jobs set run_after='-infinity' where id=$1 and state='queued'", [wake.id]);
    return wake.id;
  };
  await step();
  await step();
  const credential = (await first(
    db.query<{ id: string; version: number }>(
      `with app as (insert into modal_server_apps(org_id,authority,authority_scope,authority_owner_id,app_name,app_id,environment)
       values($2,'owner','user',$1,'fixture','ap-test','main'))
       insert into credentials(scope,owner_id,kind,value_enc) values('user',$1,'modal',decode('00','hex')) returning id,version`,
      [f.people.owner, actor.orgId],
    ),
  ))!;
  const context = (job: Job) => ({
    signal: new AbortController().signal,
    handoffGeneration: async () => {
      throw Error("Unexpected handoff");
    },
    canDispatch: async (tx?: typeof sql) => (await jobs.inspect(job, owner, tx)) === "dispatch",
  });
  const prepare = async (
    at?: (step: "volume" | "lookup" | "create" | "prepare") => Promise<void>,
    physicalId = "physical",
  ) => {
    const launch = (await claim("launch"))!;
    const current = await read();
    const id = current.activeSandboxId!;
    type Payload = { allocation: ModalLaunchAllocation; durableActor: { actorToken: string } };
    const { allocation, durableActor } = launch.payload as Payload;
    expect(hash(durableActor.actorToken) === current.tokenHash).toBe(true);
    expect(launch.sandbox_id).toBe(id);
    expect(await resolveLaunchBinding(sql, launch)).toMatchObject({
      provider: "modal",
      sandboxId: id,
      generation: "1",
      actor: { id: actor.id, generation: current.generation },
    });
    const effects: string[] = [];
    let tags: unknown;
    let running = false;
    let visible = true;
    const physical = {
      sandboxId: physicalId,
      getTags: async () => tags,
      poll: async () => (running ? null : 0),
      async terminate() {
        effects.push("terminate");
        running = false;
      },
    };
    const client = {
      apps,
      images: { fromId: async () => ({ imageId: "im-snapshot" }) },
      volumes: {
        fromName: async (name: string, options: { createIfMissing: boolean }) => {
          if (name === "fixture-volume") {
            if (options.createIfMissing) {
              await at?.("volume");
              storage.add(name);
            } else {
              await at?.("lookup");
              if (!storage.has(name)) throw new NotFoundError("Missing volume");
            }
          }
          return { withMountOptions: () => ({}) };
        },
      },
      sandboxes: {
        experimentalCreate: async (_app: unknown, _image: unknown, options: { tags: unknown }) => {
          effects.push("create");
          tags = options.tags;
          await at?.("create");
          return physical;
        },
        fromName: async () => {
          effects.push("observe");
          if (!visible) throw new NotFoundError("Missing compute");
          return physical;
        },
        fromId: async () => physical,
      },
    } as unknown as ModalMachineOptions["client"];
    const binding = { appId: "ap-test", workspace: "workspace", environment: "main" };
    const machine = { client, binding, appName: "test", deploymentId: "test", resolveRuntimeTicket: async () => null };
    const interrupt = () => Promise.reject(Error("Interrupted before enrolment"));
    const plan = async () => {
      await at?.("prepare");
      return {
        machine,
        bindingRef: launch.id,
        modalCredential: async () => credential,
        prepareRuntimeTicket: () => {
          effects.push("ticket");
          return interrupt();
        },
        allocation,
        computeExpiresAt: new Date("2100-01-01"),
        placement: {
          scope: { orgId: actor.orgId, userId: f.people.owner, visibility: "private" as const, binding },
          sourceVisibility: "private" as const,
          snapshot: "snapshot",
          imageId: "im-snapshot",
          managementAuthority: { credentialScope: "user" as const, credentialOwnerId: f.people.owner },
        },
      };
    };
    const resolver = createLaunchResolver(sql, jobs, {
      modal: { durable: (job, ctx) => runModalLaunch(sql, ENCRYPTION_KEY, job, ctx, plan) },
    });
    const run = (job: Job, ctx = context(job)) => createLaunchJob(resolver).run(job, ctx);
    const allocate = async (allocated: boolean | "journal") => {
      if (allocated === "journal")
        await createModalMachine({ ...machine, journal: jobs.modalLaunchJournal(launch) }).create({
          ...allocation,
          sandboxId: id,
          generation: Number(launch.generation),
        });
      else if (allocated) await expect(run(launch)).rejects.toThrow("Interrupted before enrolment");
    };
    return {
      launch,
      run,
      resolver,
      allocate,
      effects,
      machine,
      interrupt,
      hide: () => {
        visible = false;
      },
      setRunning: (value: boolean) => {
        running = value;
      },
    };
  };
  const fail = async (allocated: boolean | "journal") => {
    const { launch, allocate, interrupt, machine, setRunning } = await prepare();
    await allocate(allocated);
    await db.query("update jobs set deadline_at='-infinity',lease_until='-infinity' where id=$1", [launch.id]);
    const next = (await claim("launch"))!;
    const failure = await runModalLaunch(sql, ENCRYPTION_KEY, next, context(next), interrupt);
    expect(failure).toMatchObject({ status: "fail", reason: "modal_launch_failed" });
    expect(await jobs.complete(next, owner, failure)).toBe(true);
    const cleanup = (await claim("delete"))!;
    expect(cleanup.payload).toEqual({ launchJobId: launch.id, machineId: allocated ? "physical" : null });
    return async (unconfirmed = false) => {
      setRunning(unconfirmed);
      const result = await runFailedModalLaunchDelete(sql, cleanup, context(cleanup), async () => machine);
      expect(result.status).toBe(unconfirmed ? "fail" : "done");
      expect(await jobs.complete(cleanup, owner, result)).toBe(true);
    };
  };
  const diagnostic = async () =>
    (await db.query<{ last_error: string | null }>("select last_error from durable_agents")).rows[0]!.last_error;
  return { f, event, delivered, step, fail, diagnostic, removed, prepare, context, storage };
}

async function retainedWake() {
  const fixture = await alarmWake();
  const { f, prepare, step, storage } = fixture;
  const first = await prepare(undefined, "first-physical");
  await first.allocate(true);
  expect(await f.jobs.complete(first.launch, f.owner, { status: "done" })).toBe(true);
  await boot(f, first.launch.sandbox_id!);
  await step();
  await step();
  await lose(f, first.launch.sandbox_id!);
  const ordinary = await enqueue(f, f.actor, "again");
  await step();
  expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
  expect(storage.has("fixture-volume")).toBe(true);
  await step();
  await step();
  return { ...fixture, ordinary };
}

async function finishVolumeArchive(
  fixture: Awaited<ReturnType<typeof alarmWake>>,
  worker: Awaited<ReturnType<typeof fixture.prepare>>,
  job: Job,
  result: Awaited<ReturnType<typeof worker.run>>,
) {
  const { f, context, step, removed, storage } = fixture;
  expect(result.status).toBe("fail");
  expect(await f.jobs.complete(job, f.owner, result)).toBe(true);
  const cleanup = (await f.claim("delete"))!;
  expect(cleanup.payload).toEqual({ launchJobId: job.id, machineId: null });
  const exit = await runFailedModalLaunchDelete(f.sql, cleanup, context(cleanup), async () => worker.machine);
  expect(exit.status).toBe("done");
  expect(await f.jobs.complete(cleanup, f.owner, exit)).toBe(true);
  await step();
  if ((await f.read()).activeSandboxId) await step();
  expect(await f.read()).toMatchObject({ status: "archived", activeSandboxId: null });
  expect(removed).toEqual(["fixture-volume"]);
  expect(storage.size).toBe(0);
  await f.db.query("update jobs set run_after='-infinity' where kind='durable_wake' and state='queued'");
  const idle = await f.claim(DURABLE_WAKE);
  if (idle) expect(await f.jobs.complete(idle, f.owner, await f.run(idle))).toBe(true);
  expect(
    (
      await f.db.query(
        "select kind from jobs where state in ('leased','queued') and kind in ('launch','delete','durable_wake')",
      )
    ).rows,
  ).toEqual([]);
}

test("archive cannot be undone by a paused second wake on retained storage", async () => {
  const fixture = await retainedWake();
  const { f, storage, context, prepare } = fixture;
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const calls: string[] = [];
  const worker = await prepare(async (point) => {
    if (point !== "volume" && point !== "lookup") return;
    calls.push(point);
    if (calls.length === 1) {
      paused.resolve();
      await release.promise;
    }
  });
  const { launch, run, effects } = worker;
  const late = run(launch, { ...context(launch), signal: controller.signal }).catch((error) => error);
  await paused.promise;
  await f.archiveAsOwner();
  controller.abort(Error("cancelled"));
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [launch.id]);
  const successor = (await f.claim("launch"))!;
  await finishVolumeArchive(fixture, worker, successor, await run(successor));
  release.resolve();
  await late;
  expect(storage.size).toBe(0);
  expect(calls).toEqual(["lookup"]);
  expect(effects).toEqual([]);
});

test.each([false, true])("archive after fresh volume intent lost authorization, exhausted=%s", async (exhausted) => {
  const fixture = await alarmWake();
  const { f, prepare } = fixture;
  if (exhausted) await f.db.query("update jobs set max_attempts=1 where kind='launch'");
  let expired = false;
  let creates = 0;
  const worker = await prepare(async (point) => {
    if (point === "volume") creates++;
  });
  const transaction = f.sql.transaction!.bind(f.sql);
  f.sql.transaction = async (work) => {
    const value = await transaction(work);
    if (!expired)
      expired =
        (
          await f.db.query(`update jobs set deadline_at=now()-interval '1 day' where kind='launch'
        and outcome#>>'{modal_machine,entry,durableVolume}'='provisioning' returning id`)
        ).rows.length === 1;
    return value;
  };
  const { launch, run, effects } = worker;
  const result = await run(launch);
  expect(expired).toBe(true);
  expect(creates).toBe(0);
  await f.archiveAsOwner();
  if (exhausted) {
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [launch.id]);
    const successor = (await f.claim("launch"))!;
    expect(successor.attempts).toBeGreaterThan(successor.max_attempts);
    await finishVolumeArchive(fixture, worker, successor, await run(successor));
  } else await finishVolumeArchive(fixture, worker, launch, result);
  expect(effects).toEqual([]);
});

test.each([2, 3])("retained preparation failure on attempt %i preserves dispatch", async (attempt) => {
  const { f, prepare, diagnostic, ordinary, storage } = await retainedWake();
  const calls: string[] = [];
  let preparations = 0;
  const { launch, run, effects } = await prepare(async (point) => {
    if (point === "prepare" && ++preparations === 2) throw Error("Transient plan failure");
    if (point === "volume" || point === "lookup") calls.push(point);
  });
  const transaction = f.sql.transaction!.bind(f.sql);
  f.sql.transaction = async (work) => {
    const result = await transaction(work);
    const expired = await f.db.query(
      `update jobs set lease_until='-infinity',attempts=$2 where id=$1
         and outcome#>>'{modal_machine,entry,durableVolume}'='provisioning'
         and outcome#>>'{modal_machine,entry,volumeBaseline}'='present' returning id`,
      [launch.id, attempt - 1],
    );
    if (expired.rows.length) {
      f.sql.transaction = transaction;
      throw Error("Lost retained checkpoint reply");
    }
    return result;
  };
  await run(launch);
  const next = (await f.claim("launch"))!;
  expect(next.attempts).toBe(attempt);
  expect(next.max_attempts).toBe(3);
  const retry = await run(next);
  expect(retry).toMatchObject({ status: "retry", unattempted: true });
  expect(await f.jobs.complete(next, f.owner, retry)).toBe(true);
  await f.db.query("update jobs set run_after='-infinity' where id=$1", [launch.id]);
  const recovered = (await f.claim("launch"))!;
  expect(recovered.id).toBe(launch.id);
  expect(recovered.attempts).toBe(attempt);
  await expect(run(recovered)).rejects.toThrow("Interrupted before enrolment");
  expect(effects).toEqual(["create", "ticket"]);
  expect(calls).toEqual(["lookup", "lookup"]);
  expect(storage.has("fixture-volume")).toBe(true);
  expect(await diagnostic()).toBeNull();
  expect(await eventStatus(f, ordinary.id)).toEqual({ status: "queued", last_error: null });
  expect((await f.read()).activeSandboxId).toBe(launch.sandbox_id);
});

test.each(["retained", "missing"])("a live second wake never replaces %s state", async (state) => {
  const { prepare, storage } = await retainedWake();
  if (state === "missing") storage.clear();
  const calls: string[] = [];
  const worker = await prepare(async (point) => {
    if (point === "volume" || point === "lookup") calls.push(point);
  });
  if (state === "retained") {
    await worker.allocate(true);
    expect(worker.effects).toEqual(["create", "ticket"]);
  } else {
    expect((await worker.run(worker.launch)).status).toBe("fail");
    expect(storage.size).toBe(0);
    expect(worker.effects).not.toContain("create");
  }
  expect(calls).toEqual(["lookup"]);
});

test.each(["lost reply", "cancelled", "lease lost", "changed", "advanced"])(
  "fresh volume non-dispatch with %s",
  async (scenario) => {
    const fixture = await alarmWake();
    const { f, prepare, context, storage } = fixture;
    const controller = new AbortController();
    let calls = 0;
    const worker = await prepare(async (point) => {
      if (point !== "volume") return;
      calls++;
      controller.signal.throwIfAborted();
    });
    const { launch, run, effects } = worker;
    const transaction = f.sql.transaction!.bind(f.sql);
    let committed = false;
    const checkpoint = async () =>
      (
        await f.db.query<{ receipt: unknown }>(
          "select outcome->'modal_machine' as receipt from jobs where kind='launch'",
        )
      ).rows[0]?.receipt;
    f.sql.transaction = async (work) => {
      const result = await transaction(work);
      if (committed) {
        if (scenario === "cancelled" && result === true) controller.abort(Error("cancelled"));
        return result;
      }
      if (!(await checkpoint())) return result;
      committed = true;
      if (scenario === "cancelled") return result;
      if (scenario === "lease lost") {
        await f.db.query("update jobs set lease_until='-infinity' where kind='launch'");
        await f.claim("launch");
      }
      if (scenario === "changed" || scenario === "advanced")
        await f.db.query(
          `update jobs set outcome=jsonb_set(outcome,'{modal_machine,entry}',outcome#>'{modal_machine,entry}' || $1::jsonb)
           where kind='launch'`,
          [JSON.stringify(scenario === "changed" ? { intent: "changed" } : { revision: 2, durableVolume: "ready" })],
        );
      throw Error("Lost checkpoint reply");
    };
    const result = await run(launch, { ...context(launch), signal: controller.signal }).catch(
      (error: unknown) => error,
    );
    expect(committed).toBe(true);
    expect(calls).toBe(0);
    expect(effects).toEqual([]);
    expect(storage.size).toBe(0);
    if (scenario === "lease lost" || scenario === "changed" || scenario === "advanced") {
      expect(await checkpoint()).toMatchObject({ entry: { revision: scenario === "advanced" ? 2 : 1 } });
      expect(await f.claim("delete")).toBeUndefined();
      return;
    }
    if (scenario === "cancelled") expect(result).toBe(controller.signal.reason);
    expect(await checkpoint()).toBeNull();
    await f.archiveAsOwner();
    await f.db.query("update jobs set lease_until='-infinity',deadline_at='-infinity' where id=$1", [launch.id]);
    const successor = (await f.claim("launch"))!;
    await finishVolumeArchive(fixture, worker, successor, await run(successor));
    expect(calls).toBe(0);
  },
);

test.each(["live", "archived", "pending", "during recovery", "cancelled"])(
  "same-name presence cannot settle a volume request (%s)",
  async (scenario) => {
    const { f, prepare, storage, removed, context, step } = await alarmWake();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const calls: string[] = [];
    const { launch, run, effects } = await prepare(async (point) => {
      if (point === "volume" || point === "lookup") calls.push(point);
      if (point !== "volume") return;
      started.resolve();
      await release.promise;
      if (scenario === "cancelled") controller.signal.throwIfAborted();
    });
    const late = run(launch, { ...context(launch), signal: controller.signal }).catch((error) => error);
    await started.promise;
    if (scenario === "live" || scenario === "archived") storage.add("fixture-volume");
    if (scenario !== "live") await f.archiveAsOwner();
    controller.abort(Error("cancelled"));
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [launch.id]);
    const successor = (await f.claim("launch"))!;
    if (scenario === "during recovery") {
      const transaction = f.sql.transaction!.bind(f.sql);
      f.sql.transaction = async (work) => {
        const result = await transaction(work);
        release.resolve();
        await late;
        return result;
      };
    }
    if (scenario === "cancelled") {
      release.resolve();
      expect(await late).toBe(controller.signal.reason);
    }
    try {
      const pending = await run(successor);
      expect(pending).toMatchObject({ status: "retry", outcome: "modal_launch_reconciling" });
      expect(await f.jobs.complete(successor, f.owner, pending)).toBe(true);
      await step();
      expect(await f.claim("delete")).toBeUndefined();
    } finally {
      release.resolve();
      expect(await late).toBe(controller.signal.reason);
    }
    if (scenario === "cancelled") storage.add("fixture-volume");
    expect(storage.has("fixture-volume")).toBe(true);
    if (scenario === "live") await f.archiveAsOwner();
    await f.db.query("update jobs set deadline_at='-infinity',run_after='-infinity' where id=$1", [launch.id]);
    const expired = (await f.claim("launch"))!;
    const held = await run(expired);
    expect(held).toMatchObject({ status: "retry", outcome: "modal_volume_settlement_required" });
    if (scenario === "pending") {
      const transaction = f.sql.transaction!.bind(f.sql);
      f.sql.transaction = async (work) => {
        await transaction(work);
        throw Error("Lost operator handoff reply");
      };
      await expect(f.jobs.complete(expired, f.owner, held)).rejects.toThrow("Lost operator handoff reply");
      f.sql.transaction = transaction;
      expect(await f.jobs.complete(expired, f.owner, held)).toBe(false);
      expect(await f.claim("launch")).toBeUndefined();
      expect((await f.db.query("select last_error from durable_agents")).rows[0]).toMatchObject({
        last_error: expect.stringContaining("Operator cleanup required"),
      });
    } else expect(await f.jobs.complete(expired, f.owner, held)).toBe(true);
    expect(await f.claim("delete")).toBeUndefined();
    expect((await f.read()).activeSandboxId).toBe(launch.sandbox_id);
    expect(calls).toEqual(["lookup", "volume"]);
    expect(effects).toEqual([]);
    expect(removed).toEqual([]);
  },
);

test("owner stop and volume hold lock the actor before the sandbox", async () => {
  const { f, prepare, diagnostic } = await alarmWake();
  const { launch, run, effects } = await prepare(async (point) => {
    if (point === "volume") throw Error("Uncertain create");
  });
  await expect(run(launch)).rejects.toThrow("Uncertain create");
  await f.db.query("update jobs set lease_until='-infinity',attempts=max_attempts-1 where id=$1", [launch.id]);
  const next = (await f.claim("launch"))!;
  const hold = await run(next);
  expect(hold.outcome).toBe("modal_volume_settlement_required");
  const sandboxes = ownerSandboxes(f);
  const sandbox = (await sandboxes.get(launch.sandbox_id!))!;

  // WARNING: PGlite serializes transactions. Waiting for the second lock holder here would hang.
  const firstLock = Promise.withResolvers<void>();
  const completionStarted = Promise.withResolvers<void>();
  const orders: string[][] = [];
  const transaction = f.sql.transaction!.bind(f.sql);
  f.sql.transaction = async (work) => {
    const locks: string[] = [];
    orders.push(locks);
    if (orders.length === 2) completionStarted.resolve();
    return transaction(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = async <T>(statement: string, params?: unknown[]) => {
        const result = await query<T>(statement, params);
        if (statement.includes("for update") || statement.startsWith("update public.durable_agents")) {
          if (statement.includes("public.durable_agents")) locks.push("actor");
          else if (statement.includes("public.sandboxes")) locks.push("sandbox");
          if (locks.length === 1) {
            firstLock.resolve();
            await completionStarted.promise;
          }
        }
        return result;
      };
      return work(tx);
    });
  };
  const stop = sandboxes.requestStartingModalStop!(sandbox);
  await firstLock.promise;
  const [stopped, completed] = await Promise.all([stop, f.jobs.complete(next, f.owner, hold)]);
  expect(stopped).toEqual({ id: sandbox.id, status: "starting" });
  expect(completed).toBe(true);
  expect(orders.map((locks) => locks.slice(0, 2))).toEqual([
    ["actor", "sandbox"],
    ["actor", "sandbox"],
  ]);
  expect(await diagnostic()).toContain("Operator cleanup required");
  expect((await f.read()).activeSandboxId).toBe(sandbox.id);
  expect(effects).toEqual([]);
});

test("generic absence after issuance keeps responsibility and a changed receipt blocks operator handoff", async () => {
  const { f, prepare, diagnostic } = await alarmWake();
  const { launch, run, effects } = await prepare(async (point) => {
    if (point === "volume") throw new NotFoundError("Unconfirmed create");
  });
  await expect(run(launch)).rejects.toThrow("Unconfirmed create");
  await f.db.query("update jobs set lease_until='-infinity',deadline_at='-infinity' where id=$1", [launch.id]);
  const next = (await f.claim("launch"))!;
  const held = await run(next);
  expect(held).toMatchObject({ status: "retry", outcome: "modal_volume_settlement_required" });
  await f.db.query("update jobs set outcome=jsonb_set(outcome,'{modal_machine,entry,revision}','2') where id=$1", [
    launch.id,
  ]);
  await expect(f.jobs.complete(next, f.owner, held)).rejects.toThrow("attachment changed");
  expect(await diagnostic()).toBeNull();
  expect(
    (
      await f.db.query(`select state,outcome#>>'{modal_machine,entry,revision}' as revision from jobs where id=$1`, [
        launch.id,
      ])
    ).rows,
  ).toEqual([{ state: "leased", revision: "2" }]);
  expect((await f.read()).activeSandboxId).toBe(launch.sandbox_id);
  expect(effects).toEqual([]);
});

test.each(["unknown", "legacy"])("exhausted %s volume request parks launch and wake", async (scenario) => {
  const { f, prepare, storage, removed, diagnostic } = scenario === "legacy" ? await retainedWake() : await alarmWake();
  let creates = 0;
  const { launch, run, effects, machine, resolver } = await prepare(async (point) => {
    if (point === "volume") {
      creates++;
      throw Error("Uncertain volume result");
    }
  });
  if (scenario === "legacy") {
    const { allocation } = launch.payload as { allocation: ModalLaunchAllocation };
    const original = createModalMachine({ ...machine, journal: f.jobs.modalLaunchJournal(launch) });
    await expect(
      original.create({ ...allocation, sandboxId: launch.sandbox_id!, generation: Number(launch.generation) }),
    ).rejects.toThrow("Uncertain volume result");
    expect(storage.has("fixture-volume")).toBe(true);
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [launch.id]);
    const prior = (await f.claim("launch"))!;
    const pending = await run(prior);
    expect(pending).toMatchObject({ status: "retry", outcome: "modal_launch_reconciling" });
    expect(await f.jobs.complete(prior, f.owner, pending)).toBe(true);
    await f.archiveAsOwner();
  } else await expect(run(launch)).rejects.toThrow("Uncertain volume result");
  await f.db.query(
    "update jobs set lease_until=case when state='leased' then '-infinity'::timestamptz end,run_after='-infinity',attempts=max_attempts where id=$1",
    [launch.id],
  );
  if (scenario === "legacy") await f.db.query("update jobs set deadline_at='-infinity' where id=$1", [launch.id]);
  const runner = createJobsRunner(f.jobs, { launch: createLaunchJob(resolver) }, undefined, () => () => {});
  const signal = new AbortController().signal;
  expect(await runner.reconcileOne(signal)).toBe(true);
  await runner.drain();
  expect(await diagnostic()).toContain("Operator cleanup required");
  expect(
    (
      await f.db.query(
        `select state,attempts,run_after>now()+interval '100 years' as parked,outcome->>'result' as result,
      outcome#>>'{modal_machine,entry,durableVolume}' as volume from jobs where id=$1`,
        [launch.id],
      )
    ).rows,
  ).toEqual([
    { state: "queued", attempts: 4, parked: true, result: "modal_volume_settlement_required", volume: "provisioning" },
  ]);
  expect(await runner.reconcileOne(signal)).toBe(false);
  if (scenario === "unknown") {
    const liveWake = (await f.claim(DURABLE_WAKE))!;
    expect(await f.jobs.complete(liveWake, f.owner, await f.run(liveWake))).toBe(true);
    expect(await f.claim(DURABLE_WAKE)).toBeUndefined();
    await f.archiveAsOwner();
  }
  for (let i = 0; i < 2; i++) {
    const wake = await f.claim(DURABLE_WAKE);
    if (wake) expect(await f.jobs.complete(wake, f.owner, await f.run(wake))).toBe(true);
  }
  expect(await f.claim(DURABLE_WAKE)).toBeUndefined();
  expect(await f.claim("delete")).toBeUndefined();
  expect((await f.read()).activeSandboxId).toBe(launch.sandbox_id);
  expect(creates).toBe(1);
  expect(effects).toEqual([]);
  expect(removed).toEqual([]);
});

test.each([
  ["before", false, []],
  ["journal", true, []],
  ["bound", true, []],
  ["selected", false, []],
  ["fresh", false, []],
  ["prepare", false, []],
  ["volume", false, []],
  ["create", true, ["create"]],
  ["late", true, ["observe"]],
  ["absent", false, ["observe", "observe"]],
] as const)("archive during launch at %s", async (phase, allocated, expectedEffects) => {
  const { f, step, removed, prepare, context, storage } = await alarmWake();
  const late = phase === "late" || phase === "absent";
  let successor: Job | undefined;
  const { launch, allocate, resolver, run, effects, machine, setRunning, hide } = await prepare(async (point) => {
    if (point !== phase && !(late && point === "create")) return;
    await archive(f);
    if (late) {
      await f.db.query(
        "update jobs set lease_until='-infinity', attempts=max_attempts,deadline_at=now()-interval '1 minute' where kind='launch'",
      );
      successor = (await f.claim("launch"))!;
    }
  });
  await allocate(phase === "journal" ? "journal" : phase === "bound");
  const selected = await resolver(launch, context(launch));
  if (typeof selected !== "function") throw Error("Missing current wake");
  if (phase === "bound") expect(effects).toEqual(["create", "ticket"]);
  effects.length = 0;
  if (late) {
    await expect(run(launch)).rejects.toThrow("receipt changed");
    expect(effects).toEqual(["create"]);
    effects.length = 0;
    if (phase === "absent") hide();
  } else if (!["create", "volume", "prepare"].includes(phase)) await f.archiveAsOwner();
  let job = successor ?? launch;
  if (["before", "bound", "journal"].includes(phase)) {
    await f.db.query(
      "update jobs set attempts=max_attempts, deadline_at='-infinity',lease_until='-infinity' where id=$1",
      [launch.id],
    );
    job = (await f.claim("launch"))!;
    expect(job.attempts).toBe(4);
    expect(await run(launch)).toMatchObject({ status: "fail", reason: "lease_lost" });
  }
  if (phase === "before") expect(storage.size).toBe(0);
  if (phase === "absent") {
    const uncertain = await run(job);
    expect(uncertain).toMatchObject({ status: "retry", outcome: "modal_launch_reconciling" });
    expect(await f.jobs.complete(job, f.owner, uncertain)).toBe(true);
    expect(await f.claim("delete")).toBeUndefined();
    await f.db.query(
      "update jobs set run_after='-infinity',deadline_at=now()-interval '20 minutes' where kind='launch'",
    );
    job = (await f.claim("launch"))!;
  }
  const result = phase === "selected" ? await selected(job, context(job)) : await run(job);
  expect(await f.read()).toMatchObject({ status: "archived", generation: 2, activeSandboxId: launch.sandbox_id });
  expect(effects).toEqual([...expectedEffects]);
  effects.length = 0;
  expect(result).toMatchObject({ status: "fail", reason: "modal_launch_failed" });
  expect(await f.jobs.complete(job, f.owner, result)).toBe(true);
  const cleanup = (await f.claim("delete"))!;
  expect(cleanup.payload).toEqual({ launchJobId: launch.id, machineId: allocated ? "physical" : null });
  expect(
    (await f.db.query("select kind,state from jobs where kind in ('launch','delete') order by kind")).rows,
  ).toEqual([
    { kind: "delete", state: "leased" },
    { kind: "launch", state: "failed" },
  ]);
  await step();
  expect((await f.read()).activeSandboxId).toBe(launch.sandbox_id);
  expect(removed).toEqual([]);
  setRunning(allocated);
  const exit = await runFailedModalLaunchDelete(f.sql, cleanup, context(cleanup), async () => machine);
  expect(exit.status).toBe("done");
  expect(effects).toEqual(allocated ? ["terminate"] : []);
  expect(await f.jobs.complete(cleanup, f.owner, exit)).toBe(true);
  expect(
    (
      await f.db.query("select status, stopped_at is not null as exited from sandboxes where id=$1", [
        launch.sandbox_id,
      ])
    ).rows,
  ).toEqual([{ status: "failed", exited: true }]);
  await step();
  if ((await f.read()).activeSandboxId) await step();
  expect(await f.read()).toMatchObject({ status: "archived", generation: 2, activeSandboxId: null });
  expect(removed).toEqual(["fixture-volume"]);
  expect(storage.size).toBe(0);
});

test.each([
  ["missing attachment", "delete from durable_agent_sandboxes"],
  ["missing source", "delete from sandbox_source_snapshots"],
  ["changed source", "update sandbox_source_snapshots set snapshot_id='replacement'"],
  ["changed volume", "update durable_agents set volume_name='replacement'"],
  ["newer actor", "update durable_agents set generation=generation+1"],
  ["detached actor", "update durable_agents set active_sandbox_id=null"],
  [
    "different owner",
    "update durable_agents set owner_id=(select id from auth.users where id<>durable_agents.owner_id limit 1)",
  ],
  [
    "conflicting machine",
    `update jobs set outcome=jsonb_set(outcome,'{modal_machine,entry,machineId}','"other"') where kind='launch'`,
  ],
] as const)("archived launch refuses %s before selection and after it", async (scenario, change) => {
  const { f, prepare, context } = await alarmWake();
  const { launch, allocate, resolver, effects } = await prepare();
  await allocate(scenario === "conflicting machine" ? true : "journal");
  effects.length = 0;
  await archive(f);
  expect(await resolveLaunchBinding(f.sql, launch)).toMatchObject({ current: false, actor: { generation: 1 } });
  const selected = await resolver(launch, context(launch));
  if (typeof selected !== "function") throw Error("Missing reconciliation handler");
  await f.db.query(change);
  expect(await resolver(launch, context(launch))).toBeUndefined();
  expect((await selected(launch, context(launch))).status).toBe("retry");
  expect(effects).toEqual([]);
  expect(await f.claim("delete")).toBeUndefined();
});

test("a rotated wake token alone never grants launch or archive authority", async () => {
  const { f, prepare, context } = await alarmWake();
  const { launch, resolver, effects } = await prepare();
  await f.db.query("update durable_agents set actor_token_hash=$1", [hash("rotated")]);
  expect(await resolver(launch, context(launch))).toBeUndefined();
  expect(effects).toEqual([]);
});

test.each(["settlement", "cleanup"])("a newer attachment fences archived launch %s", async (stage) => {
  const { f, prepare, context, removed } = await alarmWake();
  const { launch, allocate, run, machine, effects } = await prepare();
  await allocate("journal");
  await archive(f);
  effects.length = 0;
  const result = await run(launch);
  expect(result.status).toBe("fail");
  if (stage === "cleanup") expect(await f.jobs.complete(launch, f.owner, result)).toBe(true);
  await f.db.query("update durable_agents set generation=generation+1");
  if (stage === "settlement") {
    await expect(f.jobs.complete(launch, f.owner, result)).rejects.toThrow("attachment changed");
    expect(await f.claim("delete")).toBeUndefined();
  } else {
    const cleanup = (await f.claim("delete"))!;
    const exit = await runFailedModalLaunchDelete(f.sql, cleanup, context(cleanup), async () => {
      effects.push("open");
      return machine;
    });
    expect(exit).toMatchObject({ status: "fail", reason: "modal_launch_cleanup_target_changed" });
  }
  expect(effects).toEqual([]);
  expect(removed).toEqual([]);
  expect(await f.read()).toMatchObject({ generation: 3, activeSandboxId: launch.sandbox_id });
});

test.each(["bound", "journal", "absent"] as const)(
  "a fired alarm survives a failed launch before enrolment with %s allocation",
  async (stage) => {
    const allocated = stage === "journal" ? stage : stage === "bound";
    const { f, event, step, fail, delivered, diagnostic } = await alarmWake();
    const old = (await f.read()).activeSandboxId!;
    const exit = await fail(allocated);
    await step();
    expect((await f.read()).activeSandboxId).toBe(old);
    expect(await diagnostic()).toBe("actor_launch_failed");
    expect(await eventStatus(f, event.id)).toEqual({ status: "queued", last_error: "actor_launch_failed" });
    expect(delivered).toEqual([]);
    await exit();
    if (allocated === true) await recover(f);
    else await step();
    expect(await f.read()).toMatchObject({ status: "waking", generation: 2 });
    expect(await diagnostic()).toBe("actor_launch_failed");
    expect(await eventStatus(f, event.id)).toEqual({ status: "queued", last_error: "actor_launch_failed" });
    const untouched = await f.db.query(
      "select id from durable_agent_events where attempts=0 and dispatched_at is null and acked_at is null",
    );
    expect(untouched.rows).toEqual([event]);
    expect(await machines(f, f.actor)).toHaveLength(2);
    expect((await f.db.query("select status from durable_agent_alarms")).rows).toEqual([{ status: "fired" }]);
    await f.db.query("update jobs set run_after='-infinity' where kind='durable_wake'");
    await boot(f, (await f.read()).activeSandboxId!);
    await step();
    await step();
    expect(delivered).toEqual([event.id]);
    expect(await eventStatus(f, event.id)).toEqual({ status: "acked", last_error: null });
    expect(await diagnostic()).toBeNull();
  },
);

test("the oldest alarm gets one replacement even when a newer job is reclaimed", async () => {
  const { f, event, step, fail, diagnostic } = await alarmWake();
  await (await fail(false))();
  const next = await enqueue(f, f.actor, "later");
  await newestFirst(f, next.id);
  await recover(f);
  expect((await f.read()).generation).toBe(2);
  await (await fail(true))();
  await newestFirst(f, next.id);
  await step();
  expect((await f.read()).status).toBe("error");
  expect(await diagnostic()).toBe("actor_launch_failed");
  expect(await eventStatus(f, event.id)).toEqual({ status: "failed", last_error: "actor_launch_failed" });
  expect((await eventStatus(f, next.id)).status).toBe("queued");
  expect(await machines(f, f.actor)).toHaveLength(2);
});

const interruptedDeletion = "update sandboxes set lifecycle_generation=lifecycle_generation+2";
const deletionAdmission =
  "update sandboxes set lifecycle_generation=lifecycle_generation+1,activity_lease_id=gen_random_uuid(),activity_until=now()+interval '1 minute'";
test.each([
  ["external event with the alarm's exact key and type", ""],
  ["archive headroom", ""],
  ["superseded alarm", "update durable_agent_alarms set id=gen_random_uuid(),status='scheduled',fired_at=null"],
  ["expired sandbox", "update sandboxes set expires_at=now()"],
  ["deleted sandbox", "update sandboxes set deleted_at=now()"],
  ["owner deletion", ""],
  ["owner deletion admission", deletionAdmission],
  ["owner admission after pruning", `with purge as (delete from jobs where kind='delete') ${deletionAdmission}`],
  ["owner interrupted deletion", interruptedDeletion],
  ["owner retried deletion", interruptedDeletion],
  ["cleanup retention", "delete from jobs where kind='delete'"],
  ["pause", "update sandboxes set status_reason='idle_paused'"],
  ["lost membership", "delete from members where user_id=(select owner_id from durable_agents)"],
  ["missing image after enqueue", "delete from modal_images"],
  ["legacy receipt", "update jobs set outcome=outcome-'durable_intent' where kind='launch'"],
  ["unreadable alarm proof", "update jobs set payload_enc=decode('00','hex') where kind='durable_wake'"],
  ["dispatched", "update durable_agent_events set status='dispatched'"],
  ["lost receipt", "update durable_agent_events set dispatched_at=now()"],
  ["charged delivery", "update durable_agent_events set attempts=1"],
  ["prior acknowledgment", "update durable_agent_events set acked_at=now()"],
] as const)("a failed launch refuses replacement after %s", async (reason, change) => {
  const { f, fail, diagnostic, event, delivered, step } = await alarmWake({
    spoof: reason.startsWith("external"),
    generation: reason === "archive headroom" ? 2_147_483_645 : 0,
  });
  await (await fail(false))();
  const job = (await f.claim(DURABLE_WAKE))!;
  const decision = await f.run(job);
  if (change) await f.db.query(change);
  if (reason === "owner deletion" || reason === "owner retried deletion") {
    const providers = { resolve: () => Promise.reject(Error("Unexpected provider call")) };
    await deleteSandboxWithActivity(ownerSandboxes(f), providers, (await f.read()).activeSandboxId!);
  }
  expect(await f.jobs.complete(job, f.owner, decision)).toBe(true);
  if (reason.startsWith("owner")) {
    expect((await f.read()).status).toBe("waking");
    await f.db.query("update jobs set run_after='-infinity' where id=$1", [job.id]);
    await step();
  }
  expect((await f.read()).status).toBe("error");
  if (reason.startsWith("owner") || reason === "cleanup retention") expect((await f.read()).activeSandboxId).toBeNull();
  expect(await diagnostic()).toBe("actor_launch_failed");
  expect(await eventStatus(f, event.id)).toEqual({ status: "failed", last_error: "actor_launch_failed" });
  expect((await f.db.query("select state from jobs where kind='launch'")).rows).toEqual([{ state: "failed" }]);
  expect(delivered).toEqual([]);
});

test.each(["acked", "failed", "archived"] as const)("wake leaves settled %s events closed", async (status) => {
  const { f, event, fail } = await alarmWake();
  await (await fail(false))();
  const job = (await f.claim(DURABLE_WAKE))!;
  const decision = await f.run(job);
  if (status === "archived") await archive(f);
  else {
    const result = status === "acked" ? status : ({ failed: "actor_event_failed" } as const);
    await f.store.eventStatus(f.sql, f.actor, event.id, result);
  }
  const before = await eventStatus(f, event.id);
  expect(await f.jobs.complete(job, f.owner, decision)).toBe(true);
  expect(await eventStatus(f, event.id)).toEqual(before);
  expect(await machines(f, f.actor)).toHaveLength(1);
});

test("failed launches and failed health checks share the three-machine budget", async () => {
  const { f, event, step, fail } = await alarmWake({ healthy: false });
  await (await fail(false))();
  await step();
  for (let generation = 2; generation <= 3; generation++) {
    const id = (await f.read()).activeSandboxId!;
    await boot(f, id);
    await step();
    await step();
    await f.db.query("update sandboxes set stopped_at=now() where id=$1", [id]);
    await step();
    if (generation === 2) {
      await step();
      await step();
    }
  }
  expect(await machines(f, f.actor)).toHaveLength(3);
  expect(await eventStatus(f, event.id)).toEqual({ status: "failed", last_error: "actor_unhealthy" });
  expect(await f.claim(DURABLE_WAKE)).toBeUndefined();
});

test.each(["terminal", "message", "archive", "race"])("late launch exit handles %s", async (scenario) => {
  const { f, event, step, fail, delivered, removed } = await alarmWake();
  const id = (await f.read()).activeSandboxId;
  const exit = await fail(scenario === "terminal" ? "journal" : false);
  await f.db.query("update jobs set deadline_at='-infinity' where kind='delete'");
  if (scenario === "terminal") await exit(true);
  await step();
  await step();
  expect(await eventStatus(f, event.id)).toEqual({ status: "failed", last_error: "actor_launch_failed" });
  expect((await f.read()).activeSandboxId).toBe(id);
  if (scenario === "terminal" || scenario === "message") {
    if (scenario === "message") await exit();
    const next = await enqueue(f, f.actor, "later");
    await step();
    await step();
    if (scenario === "message") {
      expect((await eventStatus(f, next.id)).status).toBe("queued");
      expect((await f.read()).status).toBe("waking");
      return;
    }
    expect((await eventStatus(f, next.id)).status).toBe("failed");
    expect((await f.read()).activeSandboxId).toBe(id);
  }
  await archive(f);
  const job = (await f.claim(DURABLE_WAKE))!;
  const decision = await f.run(job);
  if (scenario === "race") await exit();
  expect(await f.jobs.complete(job, f.owner, decision)).toBe(true);
  expect((await f.read()).activeSandboxId).toBe(id);
  if (scenario !== "race") expect(await f.claim(DURABLE_WAKE)).toBeUndefined();
  if (scenario === "archive") await exit();
  expect(removed).toEqual([]);
  if (scenario !== "terminal") {
    expect(await step()).toBe(job.id);
    expect((await f.read()).activeSandboxId).toBeNull();
    expect(removed).toEqual(["fixture-volume"]);
  }
  expect(delivered).toEqual([]);
});

test.each(["starting", "failed"])("a stop while %s fences older events but permits a later event", async (stage) => {
  const { f, event, fail, diagnostic } = await alarmWake();
  const id = (await f.read()).activeSandboxId!;
  const stop = async () => {
    const sandboxes = ownerSandboxes(f);
    expect(await sandboxes.requestStartingModalStop!((await sandboxes.get(id))!)).toEqual({ id, status: stage });
  };
  const older = await enqueue(f, f.actor, "before-stop");
  await f.db.query("update durable_agents set last_event_at='2100-01-01'");
  const stopped = [event, older];
  if (stage === "starting") await stop();
  await (await fail(false))();
  const claim = (await f.claim(DURABLE_WAKE))!;
  const decision = await f.run(claim);
  if (stage === "failed") {
    await stop();
    stopped.push(await enqueue(f, f.actor, "between-stops"));
    await stop();
  }
  const newer = await enqueue(f, f.actor, "after-stop");
  const last = await enqueue(f, f.actor, "last");
  expect(await f.jobs.complete(claim, f.owner, decision)).toBe(true);
  for (const entry of stopped)
    expect(await eventStatus(f, entry.id)).toEqual({ status: "failed", last_error: "actor_stopped" });
  expect(await diagnostic()).toBe("actor_stopped");
  const ordered = await f.db.query("select id from durable_agent_events where status='queued' order by created_at");
  expect(ordered.rows).toEqual([{ id: newer.id }, { id: last.id }]);
  const times = await f.db.query("select distinct created_at from durable_agent_events where status='queued'");
  expect(times.rows).toHaveLength(2);
  expect(await machines(f, f.actor)).toHaveLength(1);
});

test("Modal scheduled idle still waits for the last event timeout with a generation-only wake", async () => {
  let now = 0;
  const f = await fixture({
    now: () => now,
    call: async (_owner, request, options) => {
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected runtime request.");
      return reply(request.requestId, options, { id: request.event.id, status: "acked" });
    },
  });
  await onMachine(f, f.actor, "running");
  await enqueue(f, f.actor, "first");
  const event = (await f.claim(DURABLE_WAKE))!;
  expect(await f.jobs.complete(event, f.owner, await f.run(event))).toBe(true);
  const idle = (await f.claim(DURABLE_WAKE))!;
  expect(idle.payload).toEqual({ ...f.actor, idleGeneration: 1 });
  const actor = await f.read();
  now = new Date(actor.lastEventAt!).getTime() + actor.idleTimeoutSeconds * 1000 - 1;
  expect(await f.run(idle)).toEqual({ status: "done" });
  now++;
  expect(await f.jobs.complete(idle, f.owner, await f.run(idle))).toBe(true);
  expect((await f.read()).status).toBe("draining");
});

async function serve(f: Fixture, finished: () => Promise<boolean>, tick = async () => {}) {
  const running = new Set<Promise<unknown>>();
  const active = new Map<string, number>();
  let perAgent = 0;
  for (let turn = 0; turn < 100 && !(await finished()); turn++) {
    await tick();
    const job = await f.jobs.claim(DURABLE_WAKE, f.owner, 30, f.concurrency);
    if (!job) {
      await Promise.race([yieldTurn(), ...running]);
      continue;
    }
    const id = (job.payload as Scope).id;
    active.set(id, (active.get(id) ?? 0) + 1);
    perAgent = Math.max(perAgent, active.get(id)!);
    const work = f
      .run(job)
      .then((result) => f.jobs.complete(job, f.owner, result))
      .finally(() => {
        active.set(id, active.get(id)! - 1);
        running.delete(work);
      });
    running.add(work);
  }
  return { running, perAgent };
}

test("an agent whose server never answers its health check does not delay the other agents", async () => {
  const hung = new AbortController();
  let stuck = "";
  const f = await fixture({
    call: async (_owner, request, options) => {
      if (request.sandboxId === stuck)
        return new Promise((_, reject) => hung.signal.addEventListener("abort", () => reject(Error("No reply."))));
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected runtime request.");
      return reply(request.requestId, options, { id: request.event.id, status: "acked" });
    },
  });
  stuck = await onMachine(f, f.actor, "waking");
  const waiting = await enqueue(f, f.actor, "stuck-event");
  await f.db.query("update jobs set run_after='-infinity' where kind=$1", [DURABLE_WAKE]);
  const events: string[] = [];
  for (let index = 0; index < 9; index++) {
    const other = await agent(f, `healthy-${index}`);
    await onMachine(f, other, "running");
    events.push((await enqueue(f, other, `event-${index}`)).id);
  }
  const acked = async () =>
    (await Promise.all(events.map((id) => eventStatus(f, id)))).every(({ status }) => status === "acked");
  const { running, perAgent } = await serve(f, acked);
  hung.abort();
  await Promise.all(running);
  expect(await acked()).toBe(true);
  expect(perAgent).toBe(1);
  expect((await eventStatus(f, waiting.id)).status).toBe("queued");
});

test("two events for one agent at once wake one machine and are delivered one at a time, oldest first", async () => {
  let delivering = 0;
  let overlap = 0;
  const delivered: string[] = [];
  const f: Fixture = await fixture({
    call: async (_owner, request, options) => {
      if (request.op === "health")
        return reply(request.requestId, options, { ready: true, durableActor: { actorId: f.actor.id } });
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected runtime request.");
      overlap = Math.max(overlap, ++delivering);
      await yieldTurn();
      delivering--;
      delivered.push(request.event.id);
      return reply(request.requestId, options, { id: request.event.id, status: "acked" });
    },
  });
  const [older, newer] = await Promise.all([enqueue(f, f.actor, "older"), enqueue(f, f.actor, "newer")]);
  await f.db.query("update jobs set run_after='-infinity' where kind=$1 and strpos(idem_key,$2)>0", [
    DURABLE_WAKE,
    newer!.id,
  ]);
  const booted = new Set<string>();
  const { running, perAgent } = await serve(
    f,
    async () =>
      (await eventStatus(f, older!.id)).status === "acked" && (await eventStatus(f, newer!.id)).status === "acked",
    async () => {
      const sandbox = (await f.read()).activeSandboxId;
      if (sandbox && !booted.has(sandbox)) {
        booted.add(sandbox);
        await boot(f, sandbox);
      }
    },
  );
  await Promise.all(running);
  expect(delivered).toEqual([older!.id, newer!.id]);
  expect(overlap).toBe(1);
  expect(perAgent).toBe(1);
  expect(await machines(f, f.actor)).toHaveLength(1);
});

async function unhealthyWakes() {
  const state = { healthy: false, clock: Date.now() };
  const f: Fixture = await fixture({
    now: () => state.clock,
    call: async (_owner, request, options) => {
      if (request.op === "health")
        return reply(request.requestId, options, { ready: state.healthy, durableActor: { actorId: f.actor.id } });
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected runtime request.");
      return reply(request.requestId, options, { id: request.event.id, status: "acked" });
    },
  });
  const step = async () => {
    const job = (await f.claim(DURABLE_WAKE))!;
    const result = await f.run(job);
    expect(await f.jobs.complete(job, f.owner, result)).toBe(true);
    await f.db.query("update jobs set run_after='-infinity' where id=$1 and state='queued'", [job.id]);
    return result.status;
  };
  const wake = async () => {
    expect(await step()).toBe("retry");
    expect(await step()).toBe("retry");
    const sandbox = (await f.read()).activeSandboxId!;
    await boot(f, sandbox);
    state.clock = Date.now();
    return sandbox;
  };
  const failWake = async () => {
    const sandbox = await wake();
    expect(await step()).toBe("retry");
    expect(await f.read()).toMatchObject({ status: "waking", activeSandboxId: sandbox });
    state.clock += WAKE_HEALTH_DEADLINE_MS + 1000;
    expect(await step()).toBe("retry");
    const failed = await first(f.db.query<{ status: string }>("select status from sandboxes where id=$1", [sandbox]));
    expect(failed?.status).toBe("failed");
    expect(await step()).toBe("retry");
    const stop = await f.db.query("select 1 from jobs where kind='stop' and sandbox_id=$1", [sandbox]);
    expect(stop.rows).toHaveLength(1);
    await f.db.query("update sandboxes set stopped_at=now() where id=$1", [sandbox]);
    return step();
  };
  return { f, state, step, wake, failWake };
}

test("a wake that never turns healthy stops the machine and retries, and errors after three machines", async () => {
  const replaced = await unhealthyWakes();
  const woken = await enqueue(replaced.f, replaced.f.actor, "woken");
  expect(await replaced.failWake()).toBe("retry");
  expect(await replaced.f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
  expect((await eventStatus(replaced.f, woken.id)).status).toBe("queued");
  replaced.state.healthy = true;
  await replaced.wake();
  expect(await replaced.step()).toBe("retry");
  expect((await replaced.f.read()).status).toBe("running");
  expect(await replaced.step()).toBe("done");
  expect((await eventStatus(replaced.f, woken.id)).status).toBe("acked");
  expect(await machines(replaced.f, replaced.f.actor)).toHaveLength(2);

  const broken = await unhealthyWakes();
  const { f } = broken;
  const lost = await enqueue(f, f.actor, "lost");
  const agentError = async () =>
    (await first(f.db.query<{ last_error: string }>("select last_error from durable_agents where id=$1", [f.actor.id])))
      ?.last_error;
  expect(await broken.failWake()).toBe("retry");
  expect(await agentError()).toBe("The agent server did not become healthy on 1 machine.");
  expect(await broken.failWake()).toBe("retry");
  expect((await eventStatus(f, lost.id)).status).toBe("queued");
  expect(await broken.failWake()).toBe("done");
  expect(await f.read()).toMatchObject({ status: "error", activeSandboxId: null });
  expect(await agentError()).toBe("The agent server did not become healthy on 3 machines in a row.");
  expect(await eventStatus(f, lost.id)).toEqual({ status: "failed", last_error: "actor_unhealthy" });
  expect(await f.claim(DURABLE_WAKE)).toBeUndefined();
  expect(await machines(f, f.actor)).toHaveLength(3);
});

async function lose(f: Fixture, sandbox: string) {
  const row = await first(
    f.db.query<{ generation: string }>("select lifecycle_generation::text as generation from sandboxes where id=$1", [
      sandbox,
    ]),
  );
  const lost = await transitionSandbox(f.sql, {
    sandboxId: sandbox,
    expectedGeneration: row!.generation,
    fromStates: ["ready", "running"],
    toState: "failed",
    actor: "lifecycle_runner",
    code: "machine_lost",
    effects: [],
  });
  expect(lost.kind).toBe("applied");
  await f.db.query("update sandboxes set stopped_at=now() where id=$1", [sandbox]);
}

const newestFirst = async (f: Fixture, newer: string) =>
  f.db.query(
    `update jobs set run_after=case when strpos(idem_key,$2)>0 then '-infinity'::timestamptz else 'epoch' end
     where kind=$1 and state='queued'`,
    [DURABLE_WAKE, newer],
  );

test("event failures keep a closed cause without persisting actor responses", async () => {
  let failure: object = {};
  const f = await fixture({
    now: () => Date.UTC(2070, 0, 1),
    call: async (_owner, request, options) => {
      if (request.op !== "deliverDurableEvent") throw Error("Unexpected request");
      return reply(request.requestId, options, { id: request.event.id, status: "failed", ...failure });
    },
  });
  await onMachine(f, f.actor, "running");
  for (const [result, cause] of [
    [{ error: "actor_not_ready" }, "actor_not_ready"],
    [{ error: "actor_event_timeout" }, "actor_event_timeout"],
    [{ httpStatus: 429, error: "actor_not_ready" }, "actor_http_4xx"],
    [{ httpStatus: 503, error: "private response" }, "actor_http_5xx"],
    [{ error: "private response" }, "actor_event_failed"],
  ] as const) {
    failure = result;
    const event = await enqueue(f, f.actor, cause);
    const job = (await f.claim(DURABLE_WAKE))!;
    expect(await f.jobs.complete(job, f.owner, await f.run(job))).toBe(true);
    expect(await eventStatus(f, event.id)).toEqual({ status: "failed", last_error: cause });
  }
});

test("an event whose machine stops is delivered on a new machine, at most three times", async () => {
  const { f, state, step, wake } = await unhealthyWakes();
  state.healthy = true;
  const ending = await onMachine(f, f.actor, "running");
  await f.db.query("update sandboxes set expires_at=now()-interval '1 second' where id=$1", [ending]);
  const replayed = await enqueue(f, f.actor, "replayed");
  for (let turn = 0; turn < MAX_EVENT_DELIVERIES + 2; turn++) expect(await step()).toBe("retry");
  const waiting = await first(
    f.db.query<{ attempts: number }>("select attempts from durable_agent_events where id=$1", [replayed.id]),
  );
  expect(waiting?.attempts).toBe(0);
  await lose(f, ending);
  expect(await step()).toBe("retry");
  expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
  await wake();
  expect(await step()).toBe("retry");
  expect(await step()).toBe("done");
  expect(await eventStatus(f, replayed.id)).toEqual({ status: "acked", last_error: null });

  await lose(f, (await f.read()).activeSandboxId!);
  const poison = await enqueue(f, f.actor, "poison");
  await f.db.query("update durable_agent_events set attempts=$2 where id=$1", [poison.id, MAX_EVENT_DELIVERIES]);
  await newestFirst(f, poison.id);
  expect(await step()).toBe("done");
  expect(await f.read()).toMatchObject({ status: "error", activeSandboxId: null });
  expect(await eventStatus(f, poison.id)).toEqual({ status: "failed", last_error: "actor_delivery_exhausted" });
});

test("failing the oldest event leaves the newer one its job", async () => {
  const stopped = await unhealthyWakes();
  stopped.state.healthy = true;
  await lose(stopped.f, await onMachine(stopped.f, stopped.f.actor, "waking"));
  const older = await enqueue(stopped.f, stopped.f.actor, "older");
  const newer = await enqueue(stopped.f, stopped.f.actor, "newer");
  await newestFirst(stopped.f, newer.id);
  expect(await stopped.step()).toBe("retry");
  expect(await eventStatus(stopped.f, older.id)).toEqual({ status: "failed", last_error: "actor_stopped" });
  await newestFirst(stopped.f, newer.id);
  await stopped.wake();
  expect(await stopped.step()).toBe("retry");
  expect(await stopped.step()).toBe("done");
  expect((await eventStatus(stopped.f, newer.id)).status).toBe("acked");

  const { f, failWake } = await unhealthyWakes();
  const lost = await enqueue(f, f.actor, "lost");
  const kept = await enqueue(f, f.actor, "kept");
  await newestFirst(f, kept.id);
  expect(await failWake()).toBe("retry");
  expect(await failWake()).toBe("retry");
  expect(await failWake()).toBe("retry");
  expect((await eventStatus(f, lost.id)).status).toBe("failed");
  expect((await eventStatus(f, kept.id)).status).toBe("queued");
});

test("two expired wakes queued before the agent id existed do not block the queue", async () => {
  const f = await fixture();
  const other = await agent(f, "legacy");
  await enqueue(f, f.actor, "legacy-one");
  await enqueue(f, other, "legacy-two");
  await f.db.query(
    `update jobs set state='leased',lease_owner=$2,lease_epoch=1,lease_until='-infinity',run_after='-infinity',
       durable_actor_id=null where kind=$1`,
    [DURABLE_WAKE, crypto.randomUUID()],
  );
  expect(await f.jobs.claim(DURABLE_WAKE, f.owner, 30, f.concurrency)).toBeDefined();
  expect(await f.jobs.claim(DURABLE_WAKE, f.owner, 30, f.concurrency)).toBeUndefined();
});

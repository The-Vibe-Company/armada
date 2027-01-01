import { expect, test } from "bun:test";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService } from "@armada/core/server";
import { createModalMachine, type ModalMachineOptions, modalDeploymentId, scopeKey } from "@armada/provider-modal";
import { createSqlData } from "../src/data.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import { durableWorkers, requestDurableIdle } from "../src/durable-agents-jobs.ts";
import { durableStore } from "../src/durable-agents-store.ts";
import type { ModalLaunchAllocation } from "../src/jobs/modal-launch.ts";
import { DURABLE_WAKE, type Job, type JobKind, type JobResult } from "../src/jobs/runner.ts";
import { createStopJob } from "../src/jobs/stop.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { resolveStopBinding } from "../src/machine-binding.ts";
import { modalPhysicalKey } from "../src/modal-launch-handoff.ts";
import { recordRuntimeStartupFailure } from "../src/sandbox-lifecycle.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat, harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
const key = ENCRYPTION_KEY;
const binding = { workspace: "workspace", appId: "ap-test", environment: "main" };
const unexpected = async () => {
  throw Error("Unexpected runtime, ordinary stop or handoff call.");
};

async function setup() {
  const fixture = await seeded();
  const { db, people, sharedGoldenId } = fixture;
  const sql = bunLikeSql(db);
  const { auth, token: serviceToken, admitBoat } = await harness({}, fixture);
  const jobs = createJobsStore(sql, key);
  const store = durableStore(sql, key, jobs);
  const route = durableRoutes({
    dockerEnabled: false,
    sql,
    jobs,
    config: { encryptionKey: key },
    templates: createTemplateService(sql, key),
    handlerOptions: { authStore: auth, supabase: { supabaseUrl: "https://example.com", anonKey: "anon" } },
    control: {
      store: createSqlVaultStore(sql),
      encryptionKey: key,
      providerFor: fakeBoat().providerFor,
      admitModalLaunch: admitBoat,
      data: createSqlData(sql),
    },
  });
  const scope = scopeKey({ orgId: people.org, userId: people.owner, binding, visibility: "private" });
  await db.query(
    `insert into modal_machines(scope,org_id,owner_id,visibility,id,request_key,record)
     values($1,$2,$3,'private','builder','builder','{}')`,
    [scope, people.org, people.owner],
  );
  await db.query(
    `insert into modal_server_apps(org_id,authority,authority_scope,authority_owner_id,app_name,app_id,environment)
     values($1,'owner','user',$2,'fixture','ap-test','main')`,
    [people.org, people.owner],
  );
  const golden = async (snapshot: string) => {
    const id: string = crypto.randomUUID();
    await db.query(
      `insert into goldens (id,org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,
       provider_snapshot_id,config)
       select $1::uuid,$2,$3,'golden-'||$1::uuid,'private','modal','workspace','main','ap-test',$4,config
       from goldens where id=$5`,
      [id, people.org, people.owner, snapshot, sharedGoldenId],
    );
    await db.query(`insert into modal_images(scope,name,source_id,record) values($1,$2,'builder',$3::jsonb)`, [
      scope,
      snapshot,
      JSON.stringify({ info: { status: "ready" }, imageId: `im-${snapshot}` }),
    ]);
    return id;
  };
  const [healthy, broken] = [await golden("snap-healthy"), await golden("snap-broken")];

  const deploymentId = modalDeploymentId(binding.environment, PUBLIC_URL);
  const machines = new Map<string, { sandboxId: string; generation: number; exited: boolean }>();
  const modal = { terminations: 0, deletedVolumes: [] as string[] };
  const connect = (() => ({
    apps: { fromName: async () => ({ appId: binding.appId }) },
    sandboxes: {
      async fromId(machineId: string) {
        const machine = machines.get(machineId)!;
        return {
          sandboxId: machineId,
          getTags: async () => ({
            armada_deployment: deploymentId,
            armada_sandbox: machine.sandboxId,
            armada_generation: String(machine.generation),
            armada_machine_key: modalPhysicalKey(binding.appId, deploymentId, machine.sandboxId, machine.generation),
          }),
          poll: async () => (machine.exited ? 0 : null),
          async terminate(options?: { wait?: boolean }) {
            expect(options).toEqual({ wait: true });
            modal.terminations++;
            machine.exited = true;
          },
        };
      },
    },
    volumes: {
      async delete(name: string) {
        modal.deletedVolumes.push(name);
      },
    },
    async close() {},
  })) as unknown as NonNullable<Parameters<typeof durableWorkers>[2]>;
  const config = { encryptionKey: key, publicUrl: PUBLIC_URL };
  const clock = Date.now() - 60_000;
  const workers = durableWorkers(
    {
      dockerEnabled: false,
      sql,
      jobs,
      config,
      modal: { modalTokensFor: async () => ({ tokenId: "fixture-id", tokenSecret: "fixture-secret", scope: "user" }) },
      runtimeCommands: { call: unexpected },
      runtimeMcp: { async bindLaunch() {} },
    },
    () => clock,
    connect,
  );
  const stop = createStopJob(sql, key, undefined, () => clock, unexpected, deploymentId, unexpected, workers.stop);
  const kinds: Record<string, JobKind> = { [DURABLE_WAKE]: workers[DURABLE_WAKE], stop };
  const worker = crypto.randomUUID();
  const claim = async (kind: string, concurrency = 1) => (await jobs.claim(kind, worker, 30, concurrency))!;
  const run = (job: Job) =>
    kinds[job.kind]!.run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
      handoffGeneration: unexpected,
    });
  const finish = async (job: Job, result?: JobResult) =>
    expect(await jobs.complete(job, worker, result ?? (await run(job)))).toBe(true);
  const step = async (kind: string) => finish(await claim(kind));

  const owner = await serviceToken(people.owner);
  const request = (path: string, body?: unknown) =>
    route(
      new Request(PUBLIC_URL + path, {
        headers: { authorization: `Bearer ${owner}` },
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const create = async (goldenId: string) => {
    const response = await request(ops.create.route.path, {
      externalRef: `actor-${crypto.randomUUID()}`,
      provider: "modal",
      entrypoint: ["/app/actor.mjs"],
      goldenId,
      stateDir: "/data/actor",
      idleTimeoutSeconds: 90,
    });
    expect(response?.status).toBe(201);
    return ops.create.output.parse(await response?.json());
  };
  const actorRow = async (id: string) =>
    (await db.query<Record<string, unknown>>("select * from durable_agents where id=$1", [id])).rows[0]!;
  const sandboxRow = async (id: string) =>
    (
      await db.query<{ status: string; stop_requested: boolean; stopped: boolean; generation: string }>(
        `select status::text,stop_requested_at is not null as stop_requested,stopped_at is not null as stopped,
         lifecycle_generation::text as generation from sandboxes where id=$1`,
        [id],
      )
    ).rows[0]!;
  const liveJobs = async (kind: string) =>
    (await db.query("select id from jobs where kind=$1 and state in ('queued','leased')", [kind])).rows.length;
  const allocate = async (sandboxId: string) => {
    const machineId = `sb-${sandboxId.slice(0, 8)}`;
    const { generation } = await sandboxRow(sandboxId);
    machines.set(machineId, { sandboxId, generation: Number(generation), exited: false });
    const launch = await claim("launch");
    expect(launch.sandbox_id).toBe(sandboxId);
    const client = {
      apps: { fromName: async () => ({ appId: binding.appId }) },
      sandboxes: { experimentalCreate: async () => ({ sandboxId: machineId }) },
      images: { fromId: async (imageId: string) => ({ imageId }) },
      volumes: { fromName: async () => ({ withMountOptions: () => ({}) }) },
    } as unknown as ModalMachineOptions["client"];
    const machine = createModalMachine({
      client,
      binding,
      deploymentId,
      appName: "fixture",
      resolveRuntimeTicket: unexpected,
      journal: jobs.modalLaunchJournal(launch),
    });
    const { allocation } = launch.payload as { allocation: ModalLaunchAllocation };
    await machine.create({ ...allocation, sandboxId, generation: Number(generation) });
    await db.query("update sandboxes set provider_sandbox_id=$2 where id=$1", [sandboxId, machineId]);
    await db.query("update jobs set state='done',lease_owner=null,lease_until=null where id=$1", [launch.id]);
  };
  const failRuntime = async (sandboxId: string) => {
    const { generation } = await sandboxRow(sandboxId);
    const result = await sql.transaction!((tx) =>
      recordRuntimeStartupFailure(tx, sandboxId, generation, "runtime_configuration", "Runtime configuration failed."),
    );
    expect(result.kind).toBe("applied");
  };
  const event = async (actorId: string, idempotencyKey: string) =>
    expect(
      (await request(`${ops.create.route.path}/${actorId}/events`, { idempotencyKey, type: "wake", payload: 1 }))
        ?.status,
    ).toBe(200);
  return {
    ...{ db, sql, store, jobs, request, create, actorRow, sandboxRow, liveJobs, allocate, failRuntime, event },
    ...{ claim, run, finish, step, modal, healthy, broken },
  };
}

test("a runtime failure after allocation stops the machine, then fails the event so the image can roll back", async () => {
  const f = await setup();
  const actor = await f.create(f.healthy);
  const path = `${ops.create.route.path}/${actor.id}`;
  const image = (expectedGeneration: number, from: string, to: string) =>
    f.request(`${path}/image`, { expectedGeneration, expected: { goldenId: from }, target: { goldenId: to } });
  expect((await image(0, f.healthy, f.broken))?.status).toBe(200);

  await f.event(actor.id, "failed-runtime-event");
  await f.step(DURABLE_WAKE);
  await f.step(DURABLE_WAKE);
  const woken = await f.actorRow(actor.id);
  const sandbox = woken.active_sandbox_id as string;
  expect(woken).toMatchObject({ status: "waking", generation: 1, golden_id: f.broken });
  await f.allocate(sandbox);
  await f.failRuntime(sandbox);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ status: "failed", stop_requested: false, stopped: false });

  await f.step(DURABLE_WAKE);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ status: "failed", stop_requested: true, stopped: false });
  expect(await f.actorRow(actor.id)).toMatchObject({ status: "waking", active_sandbox_id: sandbox });
  expect(await f.liveJobs("stop")).toBe(1);
  expect((await image(1, f.broken, f.healthy))?.status).toBe(409);
  await f.step(DURABLE_WAKE);
  expect(await f.liveJobs("stop")).toBe(1);
  expect(f.modal.terminations).toBe(0);

  await f.step("stop");
  expect(f.modal.terminations).toBe(1);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ status: "failed", stop_requested: false, stopped: true });
  await f.step(DURABLE_WAKE);
  const failed = await f.actorRow(actor.id);
  expect(failed).toMatchObject({ status: "error", active_sandbox_id: null, generation: 1 });
  expect((await f.db.query("select status from durable_agent_events")).rows).toEqual([{ status: "failed" }]);
  expect(await f.db.query("select count(*)::int as n from jobs where state in ('queued','leased')")).toMatchObject({
    rows: [{ n: 0 }],
  });

  const rollback = await image(1, f.broken, f.healthy);
  expect(rollback?.status).toBe(200);
  expect(ops.updateImage.output.parse(await rollback?.json())).toMatchObject({ status: "error", goldenId: f.healthy });
  const { updated_at: _, golden_id: __, ...kept } = failed;
  expect(await f.actorRow(actor.id)).toMatchObject({ ...kept, golden_id: f.healthy });
  expect(f.modal.deletedVolumes).toEqual([]);
});

test("concurrent events request one stop, yield to the reconciler and settle once after a lost stop commit", async () => {
  const f = await setup();
  const actor = await f.create(f.healthy);
  await f.event(actor.id, "first-concurrent-event");
  await f.step(DURABLE_WAKE);
  await f.step(DURABLE_WAKE);
  const sandbox = (await f.actorRow(actor.id)).active_sandbox_id as string;
  await f.allocate(sandbox);
  await f.event(actor.id, "second-concurrent-event");
  await f.failRuntime(sandbox);

  await f.db.query("update sandboxes set reconcile_lease_until=now()+interval '1 minute' where id=$1", [sandbox]);
  await f.step(DURABLE_WAKE);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ stop_requested: false });
  expect(await f.liveJobs("stop")).toBe(0);
  await f.db.query("update sandboxes set reconcile_lease_until=null where id=$1", [sandbox]);

  const first = await f.claim(DURABLE_WAKE, 2);
  expect(await f.claim(DURABLE_WAKE, 2)).toBeUndefined();
  await f.finish(first);
  await f.step(DURABLE_WAKE);
  expect(await f.liveJobs("stop")).toBe(1);
  expect(await f.actorRow(actor.id)).toMatchObject({ status: "waking", active_sandbox_id: sandbox });

  await f.db.query(
    "update jobs set outcome=outcome #- '{modal_machine,entry,durableVolumeMountPath}' where kind='launch'",
  );
  const crashed = await f.claim("stop");
  const lost = await f.run(crashed);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [crashed.id]);
  const retried = await f.claim("stop");
  expect(await f.jobs.complete(crashed, crypto.randomUUID(), lost)).toBe(false);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ stopped: false });
  await f.finish(retried);
  expect(f.modal.terminations).toBe(1);
  expect(await f.sandboxRow(sandbox)).toMatchObject({ status: "failed", stopped: true });

  await f.step(DURABLE_WAKE);
  await f.step(DURABLE_WAKE);
  expect(await f.actorRow(actor.id)).toMatchObject({ status: "waking", generation: 2, active_sandbox_id: null });
  expect(
    (await f.db.query<{ status: string }>("select status from durable_agent_events order by status")).rows.map(
      (row) => row.status,
    ),
  ).toEqual(["failed", "queued"]);
  expect(await f.liveJobs("launch")).toBe(0);
});

for (const ending of ["draining", "archived"] as const)
  test(`${ending} a failed runtime stops the machine before the actor detaches`, async () => {
    const f = await setup();
    const created = await f.create(f.healthy);
    await f.event(created.id, "settled-event-key");
    await f.step(DURABLE_WAKE);
    await f.step(DURABLE_WAKE);
    const sandbox = (await f.actorRow(created.id)).active_sandbox_id as string;
    await f.allocate(sandbox);
    await f.db.query("update sandboxes set status='ready' where id=$1", [sandbox]);
    await f.db.query("update durable_agent_events set status='acked'");
    await f.db.query("update jobs set state='done' where kind=$1", [DURABLE_WAKE]);
    const actor = (await f.store.read(f.sql, created))!;
    await f.store.set(f.sql, actor, "running");
    await f.failRuntime(sandbox);
    await f.store.transaction(async (tx) => {
      const locked = (await f.store.read(tx, actor, true))!;
      if (ending === "draining") await requestDurableIdle(tx, f.store, locked);
      else await f.store.archive(tx, locked);
    });

    await f.step(DURABLE_WAKE);
    expect(await f.actorRow(created.id)).toMatchObject({ status: ending, active_sandbox_id: sandbox });
    expect(await f.sandboxRow(sandbox)).toMatchObject({ stop_requested: true, stopped: false });
    expect(f.modal.deletedVolumes).toEqual([]);
    await f.step("stop");
    expect(f.modal.terminations).toBe(1);
    await f.step(DURABLE_WAKE);
    expect(await f.actorRow(created.id)).toMatchObject({
      status: ending === "draining" ? "sleeping" : "archived",
      active_sandbox_id: null,
    });
    expect(f.modal.deletedVolumes).toEqual(ending === "archived" ? [`armada-actor-${created.id}`] : []);
  });

test("durable Modal stop refuses unavailable observation and a successor before settlement", async () => {
  const f = await setup();
  const actor = await f.create(f.healthy);
  await f.event(actor.id, "stop-race-event-key");
  await f.step(DURABLE_WAKE);
  await f.step(DURABLE_WAKE);
  const sandbox = (await f.actorRow(actor.id)).active_sandbox_id as string;
  await f.allocate(sandbox);
  await f.failRuntime(sandbox);
  await f.step(DURABLE_WAKE);
  const job = await f.claim("stop");
  expect(await f.run({ ...job, payload: { durableDocker: actor.id } })).toMatchObject({
    status: "fail",
    reason: "stop_authority_changed",
  });
  expect((await f.run({ ...job, payload: null })).status).toBe("fail");
  for (const change of [
    "update jobs set payload_enc=null, outcome=outcome #- '{modal_machine,entry,durableVolumeMountPath}' where kind='launch'",
    "update jobs set outcome=outcome #- '{modal_machine,entry,machineId}' where kind='launch'",
    "update jobs set outcome=outcome #- '{modal_machine,entry,durableVolume}' where kind='launch'",
    "update jobs set outcome=outcome #- '{modal_machine,entry,intent}' where kind='launch'",
    "update jobs set outcome=jsonb_set(outcome,'{modal_machine,entry,operation}','\"resume\"') where kind='launch'",
    "update sandbox_source_snapshots set snapshot_id='replacement'",
    `update jobs set outcome=jsonb_set(outcome,'{modal_machine,key}','"${modalPhysicalKey(binding.appId, "other", sandbox, 1)}"') where kind='launch'`,
    "update jobs set generation=generation+2 where kind='launch'",
    "delete from durable_agent_sandboxes",
    "update durable_agent_sandboxes set generation=generation+1",
    "update durable_agents set active_sandbox_id=null",
  ]) {
    await f.sql.transaction!(async (tx) => {
      await tx.query("savepoint evidence");
      await tx.query(change);
      expect(await resolveStopBinding(tx, job, key)).toBeUndefined();
      await tx.query("rollback to savepoint evidence");
    });
  }
  const mount = async (path: string) =>
    f.db.query(
      "update jobs set outcome=jsonb_set(outcome,'{modal_machine,entry,durableVolumeMountPath}',to_jsonb($1::text)) where kind='launch'",
      [path],
    );
  await mount("/wrong");
  expect((await f.run(job)).status).not.toBe("done");
  await mount("/data/actor");
  await f.db.query("update durable_agents set volume_name='replacement'");
  expect((await f.run(job)).status).not.toBe("done");
  await f.db.query("update durable_agents set volume_name=$1", [`armada-actor-${actor.id}`]);
  expect(f.modal.terminations).toBe(0);
  await f.db.query("update jobs set attempts=max_attempts+1 where id=$1", [job.id]);
  await expect(f.run(job)).rejects.toThrow("unavailable");
  expect(f.modal.terminations).toBe(0);
  await f.db.query("update jobs set attempts=1 where id=$1", [job.id]);
  const result = await f.run(job);
  expect(f.modal.terminations).toBe(1);
  await f.db.query("update durable_agents set generation=generation+1 where id=$1", [actor.id]);
  await expect(f.finish(job, result)).rejects.toThrow("Stop settlement target changed.");
  expect(await f.sandboxRow(sandbox)).toMatchObject({ stopped: false });
  expect(f.modal.deletedVolumes).toEqual([]);
});

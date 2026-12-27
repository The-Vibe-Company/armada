import { expect, test } from "bun:test";
import type { Sql } from "@armada/core";
import { createJobsStore } from "../src/jobs/store.ts";
import { retentionMaintenanceJob, seedRetentionMaintenance } from "../src/retention-maintenance.ts";
import { useMigratedDatabase } from "./migrated-database.ts";

const database = useMigratedDatabase();
const sql: Sql = {
  query: (query, params) => database().query(query, params),
  transaction: (work) => database().transaction((tx) => work({ query: (query, params) => tx.query(query, params) })),
};

const NOW = new Date("2026-11-30T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TEN_MIN = 10 * 60_000;
const at = (deltaMs: number) => new Date(NOW.getTime() + deltaMs);
const BYTES = Buffer.alloc(40, 1);

async function ids(query: string, params: unknown[]) {
  return (await database().query<{ id: string }>(query, params)).rows.map((row) => row.id);
}

const sbxRows = (table: "runtime_events" | "runtime_commands" | "sandbox_outputs", list: string[]) =>
  ids(`select sandbox_id as id from public.${table} where sandbox_id = any($1::uuid[])`, [list]);

async function setupFixture() {
  const db = database();
  const [orgId, userId, goldenId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await db.query("insert into auth.users(id) values($1)", [userId]);
  await db.query("insert into public.orgs(id,name) values($1,$2)", [orgId, `maint-${orgId}`]);
  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin')", [orgId, userId]);
  await db.query(
    `insert into public.goldens(id,org_id,owner_id,name,visibility,config)
     values($1,$2,$3,'maint-golden','org','{"repos":[],"init":[]}'::jsonb)`,
    [goldenId, orgId, userId],
  );

  async function seedSandbox(status: "stopped" | "deleted", stoppedAt: Date, expiresAt: Date, deletedAt?: Date) {
    const [id, transferId, digest] = [crypto.randomUUID(), crypto.randomUUID(), "b".repeat(64)];
    const created = at(-10 * DAY).toISOString();
    const args = [
      id,
      goldenId,
      orgId,
      userId,
      `sbx_${id}`,
      status,
      created,
      stoppedAt.toISOString(),
      deletedAt?.toISOString() ?? null,
      expiresAt.toISOString(),
    ];
    await db.query(
      `insert into public.sandboxes(id,golden_id,org_id,owner_id,access_owner_id,visibility,provider,provider_sandbox_id,
         harness,status,created_at,stopped_at,deleted_at,expires_at)
       values($1,$2,$3,$4,$4,'org','boat',$5,'claude',$6::public.sandbox_status,$7,$8,$9,$10)`,
      args,
    );
    const e = [id, BYTES];
    await db.query("insert into public.runtime_events(sandbox_id,sequence,epoch,event_enc) values($1,1,1,$2)", e);
    await db.query(
      "insert into public.runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,'req-1',1,$2)",
      e,
    );
    await db.query(
      `insert into public.sandbox_output_transfers(id,sandbox_id,name,revision,size,received,scan,digest)
       values($1,$2,'out.txt','rev-1',64,64,$3,$4)`,
      [transferId, id, NOW.toISOString(), digest],
    );
    await db.query("insert into public.sandbox_output_chunks(transfer_id,byte_offset,content_enc) values($1,0,$2)", [
      transferId,
      BYTES,
    ]);
    await db.query(
      "insert into public.sandbox_outputs(sandbox_id,name,size,digest,transfer_id) values($1,'out.txt',64,$2,$3)",
      [id, digest, transferId],
    );
    return id;
  }

  async function seedJob(kind: string, createdAt: Date, sandboxId?: string, payloadEnc?: Buffer) {
    const [id, launch] = [crypto.randomUUID(), kind === "launch"];
    const args = [
      id,
      kind,
      sandboxId ?? null,
      orgId,
      launch ? 1 : null,
      `idem-${id}`,
      launch ? userId : null,
      launch ? `digest-${id}` : null,
      launch ? at(HOUR).toISOString() : null,
      payloadEnc ?? null,
      createdAt.toISOString(),
    ];
    await db.query(
      `insert into public.jobs(id,kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,
         state,deadline_at,max_attempts,payload_enc,created_at)
       values($1,$2,$3,$4,$5,$6,$7,$8,'done',$9,3,$10,$11)`,
      args,
    );
    return id;
  }

  async function claimMaintenance() {
    await db.query("delete from public.jobs where kind = 'maintenance'");
    const store = createJobsStore(sql);
    const owner = crypto.randomUUID();
    const id = await seedRetentionMaintenance(store);
    const claimed = await store.claim("maintenance", owner, 30, 1);
    expect(claimed).toBeDefined();
    return { id, job: claimed!, owner, store };
  }

  return { orgId, userId, seedSandbox, seedJob, claimMaintenance };
}

test("single retention maintenance tick runs all pruners with configured cutoffs and reschedules +10m", async () => {
  const db = database();
  const { orgId, userId, seedSandbox, seedJob, claimMaintenance } = await setupFixture();
  const expiredSbx = await seedSandbox("stopped", at(-30 * HOUR), at(-30 * HOUR));
  const recentSbx = await seedSandbox("stopped", at(-12 * HOUR), at(-12 * HOUR));
  const deletedSbx = await seedSandbox("deleted", NOW, at(10 * HOUR), NOW);

  const expiredWebhookJob = await seedJob("webhook", at(-4 * DAY));
  const recentWebhookJob = await seedJob("webhook", at(-1 * DAY));
  const expiredLaunchJob = await seedJob("launch", at(-4 * DAY), expiredSbx, BYTES);

  const [hostId, expiredDocker, recentDocker] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await db.query("insert into public.docker_hosts(id,org_id,owner_id,registration_expires_at) values($1,$2,$3,$4)", [
    hostId,
    orgId,
    userId,
    NOW.toISOString(),
  ]);
  await db.query(
    `insert into public.docker_host_jobs(request_id,host_id,input_enc,outcome,created_at,completed_at)
     values($1,$2,$3,'completed',$4,$4),($5,$2,$3,'completed',$6,$6)`,
    [expiredDocker, hostId, BYTES, at(-4 * DAY).toISOString(), recentDocker, at(-1 * DAY).toISOString()],
  );

  const [endpointId, expiredDelivery, recentDelivery] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await db.query(
    "insert into public.outbound_webhook_endpoints(id,org_id,url,secret_enc) values($1,$2,'https://example.com/h',$3)",
    [endpointId, orgId, BYTES],
  );
  await db.query(
    `insert into public.outbound_webhook_deliveries(id,endpoint_id,payload,attempts,delivered_at,created_at)
     values($1,$2,'{}'::jsonb,1,$3,$3),($4,$2,'{}'::jsonb,1,$5,$5)`,
    [expiredDelivery, endpointId, at(-4 * DAY).toISOString(), recentDelivery, at(-1 * DAY).toISOString()],
  );

  const { id: maintId, job: maintJob, owner, store } = await claimMaintenance();
  let vaultPurges = 0;
  const logs: string[] = [];
  const reports: string[] = [];
  const handler = retentionMaintenanceJob(
    sql,
    { purgeExpired: async () => void vaultPurges++ },
    (line) => logs.push(line),
    () => NOW,
    { eventRetentionHours: 24, jobRetentionDays: 3, report: (line) => reports.push(line) },
  );

  const result = await handler.run(maintJob);
  const expectedAfter = new Date(NOW.getTime() + TEN_MIN);
  expect(vaultPurges).toBe(1);
  expect(logs).toEqual([]);
  expect(reports.map((line) => JSON.parse(line))).toEqual([
    {
      event: "retention_maintenance",
      durationMs: 0,
      failures: 0,
      history: {
        candidates: 1,
        runtimeEventsDeleted: 1,
        runtimeCommandsDeleted: 1,
        eventLogDeleted: 1,
        sandboxesMarkedPruned: 1,
      },
      jobs: { jobsDeleted: 1, launchPayloadsCleared: 1 },
    },
  ]);
  expect(result).toMatchObject({ status: "retry", after: expectedAfter });
  expect(await store.complete(maintJob, owner, result)).toBe(true);

  const maintRow = await db.query<{ state: string; attempts: number; run_after: Date }>(
    "select state, attempts, run_after from public.jobs where id = $1",
    [maintId],
  );
  expect(maintRow.rows).toEqual([{ state: "queued", attempts: 0, run_after: expectedAfter }]);

  const pair = [expiredSbx, recentSbx];
  expect(await sbxRows("runtime_events", pair)).toEqual([recentSbx]);
  expect(await sbxRows("runtime_commands", pair)).toEqual([recentSbx]);
  expect(
    await ids("select id from public.sandboxes where id = any($1::uuid[]) and events_pruned_at is not null", [pair]),
  ).toEqual([expiredSbx]);
  expect(await sbxRows("sandbox_outputs", [...pair, deletedSbx])).toEqual([recentSbx]);

  const jobsLeft = await db.query<{ id: string; has_payload: boolean }>(
    "select id, payload_enc is not null as has_payload from public.jobs where id = any($1::uuid[])",
    [[expiredWebhookJob, recentWebhookJob, expiredLaunchJob]],
  );
  expect(new Map(jobsLeft.rows.map((r) => [r.id, r.has_payload]))).toEqual(
    new Map([
      [recentWebhookJob, false],
      [expiredLaunchJob, false],
    ]),
  );
  expect(await ids("select request_id as id from public.docker_host_jobs where host_id = $1", [hostId])).toEqual([
    recentDocker,
  ]);
  expect(await ids("select id from public.outbound_webhook_deliveries where endpoint_id = $1", [endpointId])).toEqual([
    recentDelivery,
  ]);
});

test("partial pruner failure is isolated, logs non-secret message, and still reschedules +10m", async () => {
  const db = database();
  const { seedSandbox, seedJob, claimMaintenance } = await setupFixture();
  const expiredSbx = await seedSandbox("stopped", at(-80 * HOUR), at(-80 * HOUR));
  const expiredJob = await seedJob("webhook", at(-10 * DAY));
  const { id: maintId, job: maintJob, owner, store } = await claimMaintenance();

  const failingSql: Sql = {
    ...sql,
    query: (text, params) =>
      text.includes("delete from public.docker_host_jobs")
        ? Promise.reject(new Error("sensitive-internal-host-error"))
        : sql.query(text, params),
  };

  const logs: string[] = [];
  const result = await retentionMaintenanceJob(
    failingSql,
    undefined,
    (line) => logs.push(line),
    () => NOW,
  ).run(maintJob);

  const expectedAfter = new Date(NOW.getTime() + TEN_MIN);
  expect(logs).toEqual(["armada: retention maintenance unavailable; retrying."]);
  expect(result).toMatchObject({ status: "retry", after: expectedAfter });
  expect(await store.complete(maintJob, owner, result)).toBe(true);
  const maintRow = await db.query<{ state: string; run_after: Date }>(
    "select state, run_after from public.jobs where id = $1",
    [maintId],
  );
  expect(maintRow.rows).toEqual([{ state: "queued", run_after: expectedAfter }]);
  expect(await sbxRows("runtime_events", [expiredSbx])).toEqual([]);
  expect(await sbxRows("sandbox_outputs", [expiredSbx])).toEqual([]);
  expect(await ids("select id from public.jobs where id = $1", [expiredJob])).toEqual([]);
});

test("rejects non-positive retention options at construction", () => {
  const make = (options: { eventRetentionHours?: number; jobRetentionDays?: number }) =>
    retentionMaintenanceJob(
      sql,
      undefined,
      () => {},
      () => NOW,
      options,
    );
  expect(() => make({ eventRetentionHours: 0 })).toThrow(RangeError);
  expect(() => make({ jobRetentionDays: -1 })).toThrow(RangeError);
});

import { expect, test } from "bun:test";
import { OUTPUT_MAX_ORG_BYTES, type Sql } from "@armada/core";
import { pruneCompletedDockerHostJobs } from "../src/docker-host-store.ts";
import { MODAL_INITIAL_TURN } from "../src/jobs/runner.ts";
import { pruneCompletedJobs } from "../src/jobs/store.ts";
import { pruneCompletedWebhookDeliveries } from "../src/outbound-webhooks.ts";
import { pruneExpiredSandboxOutputs, remainingOutputOrgBytes } from "../src/output-transfers.ts";
import { useMigratedDatabase } from "./migrated-database.ts";

const database = useMigratedDatabase();
const sql: Sql = {
  query: (query, params) => database().query(query, params),
  transaction: (work) => database().transaction((tx) => work({ query: (query, params) => tx.query(query, params) })),
};

const NOW = new Date("2026-11-30T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (deltaMs: number) => new Date(NOW.getTime() + deltaMs);
const BYTES = Buffer.alloc(40, 1);

async function setupOrg() {
  const db = database();
  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const goldenId = crypto.randomUUID();
  await db.query("insert into auth.users(id) values($1)", [userId]);
  await db.query("insert into public.orgs(id,name) values($1,$2)", [orgId, `ret-${orgId}`]);
  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin')", [orgId, userId]);
  await db.query(
    `insert into public.goldens(id,org_id,owner_id,name,visibility,config)
     values($1,$2,$3,'ret-golden','org','{"repos":[],"init":[]}'::jsonb)`,
    [goldenId, orgId, userId],
  );

  async function sandbox(
    status: "starting" | "ready" | "running" | "stopping" | "stopped" | "failed" | "deleted",
    opts: { createdAt?: Date; stoppedAt?: Date | null; deletedAt?: Date | null; expiresAt?: Date } = {},
  ) {
    const id = crypto.randomUUID();
    await db.query(
      `insert into public.sandboxes(id,golden_id,org_id,owner_id,access_owner_id,visibility,provider,provider_sandbox_id,
         harness,status,created_at,stopped_at,deleted_at,expires_at)
       values($1,$2,$3,$4,$4,'org','boat',$5,'claude',$6::public.sandbox_status,$7,$8,$9,$10)`,
      [
        id,
        goldenId,
        orgId,
        userId,
        `sbx_${id}`,
        status,
        (opts.createdAt ?? at(-10 * DAY)).toISOString(),
        opts.stoppedAt ? opts.stoppedAt.toISOString() : null,
        opts.deletedAt ? opts.deletedAt.toISOString() : null,
        (opts.expiresAt ?? at(2 * HOUR)).toISOString(),
      ],
    );
    return id;
  }

  async function job(
    kind: string,
    state: "queued" | "leased" | "done" | "failed",
    createdAt: Date,
    opts: { sandboxId?: string | null; generation?: number; payloadEnc?: Buffer | null } = {},
  ) {
    const id = crypto.randomUUID();
    const lifecycle = ["launch", "stop", "resume", "delete"].includes(kind);
    const leased = state === "leased";
    const idemKey = `idem-${id}`;
    await db.query(
      `insert into public.jobs(id,kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,
         state,deadline_at,max_attempts,lease_owner,lease_until,payload_enc,created_at)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,3,$11,$12,$13,$14)`,
      [
        id,
        kind,
        opts.sandboxId ?? null,
        orgId,
        opts.generation ?? (lifecycle || (kind === MODAL_INITIAL_TURN && opts.sandboxId) ? 1 : null),
        idemKey,
        kind === "launch" ? userId : null,
        kind === "launch" ? `digest-${id}` : null,
        state,
        lifecycle ? at(HOUR).toISOString() : null,
        leased ? crypto.randomUUID() : null,
        leased ? at(HOUR).toISOString() : null,
        opts.payloadEnc ?? null,
        createdAt.toISOString(),
      ],
    );
    return { id, idemKey };
  }

  return { orgId, userId, sandbox, job };
}

async function seedChunkedOutput(sandboxId: string, name: string, size = 1024) {
  const transferId = crypto.randomUUID();
  const digest = "a".repeat(64);
  await database().query(
    `insert into public.sandbox_output_transfers(id,sandbox_id,name,revision,size,received,scan,digest)
     values($1,$2,$3,'rev-1',$4,$4,$5,$6)`,
    [transferId, sandboxId, name, size, NOW.toISOString(), digest],
  );
  await database().query(
    `insert into public.sandbox_output_chunks(transfer_id,byte_offset,content_enc) values($1,0,$2)`,
    [transferId, BYTES],
  );
  await database().query(
    `insert into public.sandbox_outputs(sandbox_id,name,size,digest,transfer_id) values($1,$2,$3,$4,$5)`,
    [sandboxId, name, size, digest, transferId],
  );
  return transferId;
}

test("pruneExpiredSandboxOutputs immediately purges deleted sandbox outputs, cascades chunks, and reclaims org quota", async () => {
  const { orgId, sandbox } = await setupOrg();
  const deletedId = await sandbox("deleted", { deletedAt: NOW, stoppedAt: NOW, expiresAt: at(10 * HOUR) });
  const transferId = await seedChunkedOutput(deletedId, "report.txt", 4096);
  expect(await sql.transaction!((tx) => remainingOutputOrgBytes(tx, orgId))).toBe(OUTPUT_MAX_ORG_BYTES - 4096);

  expect(await pruneExpiredSandboxOutputs(sql, at(-72 * HOUR), NOW)).toEqual({
    outputsDeleted: 1,
    transfersDeleted: 1,
  });
  const chunks = await sql.query("select 1 from public.sandbox_output_chunks where transfer_id = $1", [transferId]);
  expect(chunks.rows).toHaveLength(0);
  expect(await sql.transaction!((tx) => remainingOutputOrgBytes(tx, orgId))).toBe(OUTPUT_MAX_ORG_BYTES);
});

test("pruneExpiredSandboxOutputs enforces 72h cutoff and protects active, resumable, and in-flight sandboxes", async () => {
  const { sandbox, job } = await setupOrg();
  const cutoff = at(-72 * HOUR);
  const old = at(-80 * HOUR);

  const expiredStopped = await sandbox("stopped", { stoppedAt: old, expiresAt: at(-73 * HOUR) });
  const oldFailed = await sandbox("failed", { stoppedAt: old, expiresAt: old });
  const unstoppedFailed = await sandbox("failed", { stoppedAt: null, expiresAt: old });
  const activeReady = await sandbox("ready", { createdAt: old, expiresAt: old });
  const resumableStopped = await sandbox("stopped", { stoppedAt: old, expiresAt: at(6 * HOUR) });
  const recentlyExpired = await sandbox("stopped", { stoppedAt: old, expiresAt: at(-24 * HOUR) });
  const withQueuedStop = await sandbox("deleted", { deletedAt: old, stoppedAt: old, expiresAt: old });
  const withLeasedCapture = await sandbox("failed", { stoppedAt: old, expiresAt: old });

  await job("stop", "queued", old, { sandboxId: withQueuedStop });
  await job("outputs_capture", "leased", old, { sandboxId: withLeasedCapture });

  const all = [
    expiredStopped,
    oldFailed,
    unstoppedFailed,
    activeReady,
    resumableStopped,
    recentlyExpired,
    withQueuedStop,
    withLeasedCapture,
  ];
  for (const sbx of all) await seedChunkedOutput(sbx, "out.bin", 512);

  expect(await pruneExpiredSandboxOutputs(sql, cutoff, NOW, 1)).toEqual({ outputsDeleted: 1, transfersDeleted: 1 });
  expect(await pruneExpiredSandboxOutputs(sql, cutoff, NOW, 10)).toEqual({ outputsDeleted: 1, transfersDeleted: 1 });

  const remaining = await sql.query<{ sandbox_id: string }>(
    "select sandbox_id from public.sandbox_outputs where sandbox_id = any($1::uuid[])",
    [all],
  );
  expect(new Set(remaining.rows.map((r) => r.sandbox_id))).toEqual(
    new Set([unstoppedFailed, activeReady, resumableStopped, recentlyExpired, withQueuedStop, withLeasedCapture]),
  );
});

test("pruneCompletedJobs prunes terminal jobs, preserves protected/maintenance/trigger-linked jobs, and scrubs launch payloads", async () => {
  const { orgId, userId, sandbox, job } = await setupOrg();
  const cutoff = at(-14 * DAY);
  const old = at(-20 * DAY);

  const terminalDeleted = await sandbox("deleted", { deletedAt: old });
  const terminalStopped = await sandbox("stopped", { stoppedAt: old, expiresAt: at(-HOUR) });
  const resumableStopped = await sandbox("stopped", { stoppedAt: old, expiresAt: at(HOUR) });
  const pendingExportSbx = await sandbox("deleted", { deletedAt: old });

  const oldWebhook = await job("webhook", "done", old);
  const oldPrScan = await job("pr_scan", "failed", old);
  const oldTriggerFree = await job("trigger", "done", old);
  const oldTriggerLinked = await job("trigger", "done", old);
  const templateId = crypto.randomUUID();
  const triggerId = crypto.randomUUID();
  await database().query(
    `insert into public.launch_templates(id,org_id,owner_id,scope,name) values($1,$2,$3,'org','t-ret')`,
    [templateId, orgId, userId],
  );
  await database().query(
    `insert into public.triggers(id,org_id,template_id,launch_owner_id,pool_harness,secret_enc,rate_per_minute,concurrency)
     values($1,$2,$3,$4,'claude',$5,10,1)`,
    [triggerId, orgId, templateId, userId, BYTES],
  );
  await database().query(
    `insert into public.trigger_deliveries(trigger_id,delivery_id,job_id,received_at) values($1,'deliv-1',$2,$3)`,
    [triggerId, oldTriggerLinked.id, old.toISOString()],
  );

  const oldStopTerminal = await job("stop", "done", old, { sandboxId: terminalDeleted });
  const oldResumeResumable = await job("resume", "done", old, { sandboxId: resumableStopped });
  const oldMaintenance = await job("maintenance", "done", old);
  const recentWebhook = await job("webhook", "done", at(-2 * DAY));
  const queuedWebhook = await job("webhook", "queued", old);

  const terminalLaunch = await job("launch", "done", old, { sandboxId: terminalStopped, payloadEnc: BYTES });
  const orphanedLaunch = await job("launch", "done", old, { sandboxId: crypto.randomUUID(), payloadEnc: BYTES });
  const resumableLaunch = await job("launch", "done", old, { sandboxId: resumableStopped, payloadEnc: BYTES });
  const blockedExportLaunch = await job("launch", "done", old, { sandboxId: pendingExportSbx, payloadEnc: BYTES });
  const blockedExportStop = await job("stop", "done", old, { sandboxId: pendingExportSbx });
  await job("langfuse_export", "queued", old, { sandboxId: pendingExportSbx });

  expect(await pruneCompletedJobs(sql, cutoff, NOW)).toEqual({ jobsDeleted: 4, launchPayloadsCleared: 2 });

  const { rows } = await sql.query<{ id: string; idem_key: string; has_payload: boolean }>(
    "select id, idem_key, payload_enc is not null as has_payload from public.jobs where org_id = $1",
    [orgId],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const deleted of [oldWebhook, oldPrScan, oldTriggerFree, oldStopTerminal])
    expect(byId.has(deleted.id)).toBe(false);
  for (const kept of [
    oldTriggerLinked,
    oldResumeResumable,
    oldMaintenance,
    recentWebhook,
    queuedWebhook,
    blockedExportStop,
  ]) {
    expect(byId.has(kept.id)).toBe(true);
  }
  for (const { id, idemKey } of [terminalLaunch, orphanedLaunch])
    expect(byId.get(id)).toEqual({ id, idem_key: idemKey, has_payload: false });
  expect(byId.get(resumableLaunch.id)?.has_payload).toBe(true);
  expect(byId.get(blockedExportLaunch.id)?.has_payload).toBe(true);
});

test("initial turn retention drains only confirmed terminal payloads in bounded batches and preserves receipts", async () => {
  const { orgId, sandbox, job } = await setupOrg();
  const other = await setupOrg();
  const cutoff = at(-14 * DAY);
  const old = at(-20 * DAY);
  const removed = await sandbox("deleted", { deletedAt: old });
  const expired = await sandbox("stopped", { stoppedAt: old, expiresAt: NOW });
  const initial = (sandboxId: string | null, state: "done" | "failed" | "queued" = "done", created = old) =>
    job(MODAL_INITIAL_TURN, state, created, { sandboxId, payloadEnc: BYTES });
  const receipts = [await initial(removed), await initial(expired, "failed")];
  const protectedJobs = [
    await initial(null),
    await initial(crypto.randomUUID()),
    await initial(await other.sandbox("deleted", { deletedAt: old })),
    await initial(await sandbox("starting", { expiresAt: old })),
    await initial(await sandbox("ready", { expiresAt: old })),
    await initial(await sandbox("running", { expiresAt: old })),
    await initial(await sandbox("stopping", { expiresAt: old })),
    await initial(await sandbox("stopped", { stoppedAt: old, expiresAt: at(HOUR) })),
    await initial(await sandbox("failed", { expiresAt: old })),
    await initial(await sandbox("deleted", { deletedAt: old }), "queued"),
    await initial(removed, "done", cutoff),
  ];
  for (const launchPayloadsCleared of [1, 1, 0, 0])
    expect(await pruneCompletedJobs(sql, cutoff, NOW, 1)).toEqual({ jobsDeleted: 0, launchPayloadsCleared });
  const { rows } = await sql.query<{ id: string; idem_key: string; has_payload: boolean }>(
    "select id, idem_key, payload_enc is not null as has_payload from public.jobs where org_id=$1 and kind=$2",
    [orgId, MODAL_INITIAL_TURN],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const { id, idemKey } of receipts) expect(byId.get(id)).toEqual({ id, idem_key: idemKey, has_payload: false });
  for (const { id } of protectedJobs) expect(byId.get(id)?.has_payload).toBe(true);
});

test("queued and leased jobs protect launch payloads and stop evidence across generations until settled", async () => {
  const { orgId, sandbox, job } = await setupOrg();
  const cutoff = at(-14 * DAY);
  const old = at(-20 * DAY);
  const kinds = [
    "launch",
    "resume",
    "stop",
    "delete",
    "outputs_capture",
    "langfuse_export",
    MODAL_INITIAL_TURN,
    "turn_dispatch",
  ];
  const states = ["queued", "leased"] as const;
  for (const kind of kinds) {
    for (const state of states) {
      const sandboxId = await sandbox("failed", { stoppedAt: old });
      await job(kind, state, NOW, { sandboxId, generation: 2 });
      await job("launch", "done", old, { sandboxId, payloadEnc: BYTES });
      await job(MODAL_INITIAL_TURN, "done", old, { sandboxId, payloadEnc: BYTES });
      await job("stop", "done", old, { sandboxId });
    }
  }
  const prune = () => pruneCompletedJobs(sql, cutoff, NOW);
  expect(await prune()).toEqual({ jobsDeleted: 0, launchPayloadsCleared: 0 });
  await sql.query(
    "update public.jobs set state='done',lease_owner=null,lease_until=null where org_id=$1 and state in ('queued','leased')",
    [orgId],
  );
  const settled = kinds.length * states.length;
  expect(await prune()).toEqual({ jobsDeleted: settled, launchPayloadsCleared: settled * 2 });
  expect(await prune()).toEqual({ jobsDeleted: 0, launchPayloadsCleared: 0 });
});

test("pruneCompletedDockerHostJobs and pruneCompletedWebhookDeliveries prune terminal rows past cutoff", async () => {
  const { orgId, userId } = await setupOrg();
  const cutoff = at(-14 * DAY);
  const old = at(-20 * DAY);
  const recent = at(-2 * DAY);

  const hostId = crypto.randomUUID();
  await database().query(
    "insert into public.docker_hosts(id,org_id,owner_id,registration_expires_at) values($1,$2,$3,$4)",
    [hostId, orgId, userId, NOW.toISOString()],
  );
  const [oldDoneDocker, oldFailedDocker, recentDoneDocker, pendingDocker] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  for (const [reqId, outcome, createdAt, completedAt] of [
    [oldDoneDocker, "completed", old, old],
    [oldFailedDocker, "failed", old, old],
    [recentDoneDocker, "completed", old, recent],
    [pendingDocker, null, old, null],
  ] as const) {
    await database().query(
      `insert into public.docker_host_jobs(request_id,host_id,input_enc,outcome,created_at,completed_at)
       values($1,$2,$3,$4,$5,$6)`,
      [reqId, hostId, BYTES, outcome, createdAt.toISOString(), completedAt?.toISOString() ?? null],
    );
  }
  expect(await pruneCompletedDockerHostJobs(sql, cutoff, 1)).toBe(1);
  expect(await pruneCompletedDockerHostJobs(sql, cutoff, 10)).toBe(1);
  const dockerLeft = await sql.query<{ request_id: string }>(
    "select request_id from public.docker_host_jobs where host_id = $1",
    [hostId],
  );
  expect(new Set(dockerLeft.rows.map((r) => r.request_id))).toEqual(new Set([recentDoneDocker, pendingDocker]));

  const endpointId = crypto.randomUUID();
  await database().query(
    "insert into public.outbound_webhook_endpoints(id,org_id,url,secret_enc) values($1,$2,'https://example.com/hook',$3)",
    [endpointId, orgId, BYTES],
  );
  const [oldDelivered, oldExhausted, oldPending, recentDelivered] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  for (const [delivId, attempts, deliveredAt, createdAt] of [
    [oldDelivered, 1, old, old],
    [oldExhausted, 5, null, old],
    [oldPending, 2, null, old],
    [recentDelivered, 1, recent, recent],
  ] as const) {
    await database().query(
      `insert into public.outbound_webhook_deliveries(id,endpoint_id,payload,attempts,delivered_at,created_at)
       values($1,$2,'{}'::jsonb,$3,$4,$5)`,
      [delivId, endpointId, attempts, deliveredAt?.toISOString() ?? null, createdAt.toISOString()],
    );
  }
  expect(await pruneCompletedWebhookDeliveries(sql, cutoff, 1)).toBe(1);
  expect(await pruneCompletedWebhookDeliveries(sql, cutoff, 10)).toBe(1);
  const deliveriesLeft = await sql.query<{ id: string }>(
    "select id from public.outbound_webhook_deliveries where endpoint_id = $1",
    [endpointId],
  );
  expect(new Set(deliveriesLeft.rows.map((r) => r.id))).toEqual(new Set([oldPending, recentDelivered]));
});

import { expect, test } from "bun:test";
import { encryptSecret, type Sql } from "@armada/core/server";
import { CANCELLED_TURN_MESSAGE, discardRejectedAliases } from "../src/account-turn-recovery.ts";
import { createJobsStore, pruneCompletedJobs } from "../src/jobs/store.ts";
import { createOutboundWebhooks, pruneCompletedWebhookDeliveries } from "../src/outbound-webhooks.ts";
import { DELIVERY_PROOF, type PromptMapping, validatedNativeId } from "../src/queued-prompt-ids.ts";
import { pruneExpiredSandboxHistory } from "../src/retention-maintenance.ts";
import { expiredSandboxHistoryBatch, markSandboxHistoryPruned } from "../src/sandbox-lifecycle.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY } from "./support.ts";

const database = rowOnlyDatabase();
const day = 86400000;
const now = new Date("2027-01-05T00:00:00Z");
const cutoff = new Date(now.getTime() - 3 * day);
const created = new Date(now.getTime() - 4 * day).toISOString();
const seal = (value: unknown) => encryptSecret(JSON.stringify(value), ENCRYPTION_KEY);

async function fixture() {
  const { db, people, sharedGoldenId, openaiCredentialId } = await database();
  const sql = bunLikeSql(db);
  const { org, owner, admin } = people;
  const id = crypto.randomUUID();
  const request = crypto.randomUUID();
  const native = crypto.randomUUID();
  const command = `follow_${request}`;
  const conversationId = "original";
  await sql.query(
    `insert into sandboxes
    (id,provider,boat_runtime,provider_sandbox_id,golden_id,org_id,owner_id,harness,status,
      created_at,stopped_at,expires_at,credential_id,credential_version,conversation_ids,lifecycle_generation)
    values($1,'boat',true,'fixture',$2,$3,$4,'codex','stopped',$5,$5,$5,$6,1,array['original'],2)`,
    [id, sharedGoldenId, org, owner, created, openaiCredentialId],
  );
  await sql.query("insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch) values($1,1,1)", [id]);
  await sql.query(
    `insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,
    actor_epoch,credential_version,input_hash,input_enc,conversation_id,state,failure_reason,queued_generation,native_prompt_id)
    values ($1,$2,$3,$4,$5,1,1,'fixture',$6,$7,'failed',$8,1,$9)`,
    [
      id,
      request,
      openaiCredentialId,
      owner,
      org,
      await seal({ id, request_id: request, prompt: "text" }),
      conversationId,
      CANCELLED_TURN_MESSAGE,
      native,
    ],
  );
  const input = { sandboxId: id, text: "text", conversationId };
  const result = { promptId: native, conversationId, status: "running" };
  await sql.query(
    `insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
    values($1,$2,1,$3,$4,$5)`,
    [
      id,
      command,
      await seal({ version: 1, op: "prompt", requestId: command, sandboxId: id, input }),
      await seal({ epoch: "1", requestId: command, status: 200, body: { version: 1, requestId: command, result } }),
      native,
    ],
  );
  await sql.query(
    "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
    [org, await seal("fixture")],
  );
  const enqueue = () => sql.query("select enqueue_webhook_turn($1,$2,'finished')", [id, native]);
  await enqueue();
  const { rows } = await sql.query<{ id: string }>(
    "update outbound_webhook_deliveries set created_at=$1,delivered_at=$1 returning id",
    [created],
  );
  expect(rows).toHaveLength(1);
  const delivery = rows[0]!.id;
  const list = async (tenant = org, reader = sql, key: string | undefined = ENCRYPTION_KEY) => {
    const route = createOutboundWebhooks(reader, key || undefined, "https://armada.example").route(async () => ({
      ok: true,
      caller: { userId: admin, via: "service", orgs: [{ orgId: tenant, role: "admin" }] },
    }));
    return route(new Request(`https://armada.example/api/v1/webhooks/deliveries?org=${tenant}`));
  };
  const listing = async (tenant = org, reader = sql, key = ENCRYPTION_KEY) => {
    const response = await list(tenant, reader, key);
    expect(response?.status).toBe(200);
    const body = (await response!.json()) as { deliveries: { id: string; payload: { promptId: string } }[] };
    return body.deliveries.map((row) => [row.id, row.payload.promptId]);
  };
  return { sql, id, request, native, list, listing, delivery, enqueue, people };
}

async function legacySweep(sql: Sql) {
  const { candidateIds, nowIso } = await expiredSandboxHistoryBatch(sql, cutoff, { now });
  await sql.query("delete from runtime_commands where sandbox_id=any($1::uuid[])", [candidateIds]);
  return markSandboxHistoryPruned(sql, candidateIds, nowIso);
}

async function currentSweep(sql: Sql) {
  return (await pruneExpiredSandboxHistory(sql, cutoff, { now, encryptionKey: ENCRYPTION_KEY })).sandboxesMarkedPruned;
}

async function releasedSweep(sql: Sql) {
  return sql.transaction!(async (tx) => {
    const { rows } = await tx.query<PromptMapping>(`select q.sandbox_id,q.request_id,q.native_prompt_id,proof.*
      from account_turn_queue q join sandboxes s on s.id=q.sandbox_id ${DELIVERY_PROOF}`);
    const count = await legacySweep(tx);
    for (const row of rows) {
      const { sandbox_id, request_id, native_prompt_id } = row;
      if (native_prompt_id && !(await validatedNativeId(row, ENCRYPTION_KEY, "prune")))
        await discardRejectedAliases(tx, [{ sandbox_id, request_id, native_prompt_id }]);
    }
    return count;
  });
}

for (const first of ["legacy", "14.31.0", "current"]) {
  test.each(["matching", "conflicting", "missing", "published"])(
    `${first} sweep first with %s reply`,
    async (evidence) => {
      const { sql, request, native, listing, delivery, enqueue } = await fixture();
      if (evidence === "conflicting") await sql.query("update sandboxes set conversation_ids=array['other']");
      if (evidence === "missing") await sql.query("update runtime_commands set result_enc=null");
      if (evidence === "published")
        await sql.query("update account_turn_queue set state='admitted',failure_reason=null,result_enc=$1", [
          await seal({ promptId: native }),
        ]);
      const legacyListing = async () =>
        (
          await sql.query(`select d.id,q.request_id from outbound_webhook_deliveries d
      join account_turn_queue q on q.sandbox_id::text=d.payload->>'sandboxId' and q.native_prompt_id=d.payload->>'promptId'`)
        ).rows;
      expect(await legacyListing()).toEqual([{ id: delivery, request_id: request }]);
      const before = await listing();
      expect(before).toEqual([[delivery, evidence === "matching" || evidence === "published" ? request : native]]);
      const [one, two] =
        first === "current"
          ? ([currentSweep, legacySweep] as const)
          : ([first === "legacy" ? legacySweep : releasedSweep, currentSweep] as const);
      expect(await one(sql)).toBe(1);
      expect((await sql.query("select 1 from runtime_commands")).rows).toEqual([]);
      expect(await pruneCompletedWebhookDeliveries(sql, new Date(now.getTime() - 7 * day))).toBe(0);
      if (first === "legacy") expect(await legacyListing()).toEqual([{ id: delivery, request_id: request }]);
      await enqueue();
      expect(await listing()).toEqual(before);
      expect(await two(sql)).toBe(0);
      expect(await listing()).toEqual(before);
    },
  );
}

test("legacy deletion makes a missing reply indistinguishable from a matching unpublished reply", async () => {
  const { sql, delivery, listing, native } = await fixture();
  await sql.transaction!(async (tx) => {
    const surviving = async () =>
      (
        await tx.query(`select to_jsonb(q) as turn,to_jsonb(s) as sandbox,to_jsonb(d) as delivery,to_jsonb(j) as job
      from account_turn_queue q join sandboxes s on s.id=q.sandbox_id
      join outbound_webhook_deliveries d on d.payload->>'sandboxId'=s.id::text join jobs j on j.id=d.id`)
      ).rows;
    await tx.query("savepoint original");
    expect(await legacySweep(tx)).toBe(1);
    const matched = await surviving();
    expect(matched).toHaveLength(1);
    await tx.query("rollback to original");
    await tx.query("update runtime_commands set result_enc=null");
    expect(await legacySweep(tx)).toBe(1);
    expect(await surviving()).toEqual(matched);
  });
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a failed history transaction rolls back both the proof and command deletion", async () => {
  const { sql, delivery, listing, request } = await fixture();
  await expect(
    sql.transaction!(async (tx) => {
      expect(await currentSweep(tx)).toBe(1);
      expect(await listing(undefined, tx)).toEqual([[delivery, request]]);
      throw Error("interrupted");
    }),
  ).rejects.toThrow("interrupted");
  expect((await sql.query("select 1 from runtime_commands")).rows).toHaveLength(1);
  expect(
    (await sql.query("select 1 from outbound_webhook_deliveries where confirmed_prompt_alias is not null")).rows,
  ).toHaveLength(0);
  expect(await currentSweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, request]]);
});

test("retained proof stays scoped to the original tenant, owner and generation", async () => {
  const { sql, people, listing, delivery, native, request } = await fixture();
  expect(await currentSweep(sql)).toBe(1);
  expect(await listing(people.otherOrg)).toEqual([]);
  await sql.query("update sandboxes set credential_version=2");
  expect(await listing()).toEqual([[delivery, request]]);
  await sql.query("update account_turn_queue set owner_id=$1", [people.member]);
  expect(await listing()).toEqual([[delivery, native]]);
  await sql.query("update account_turn_queue set owner_id=$1,queued_generation=2", [people.owner]);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a stale generation cannot establish a retained alias", async () => {
  const { sql, listing, delivery, native } = await fixture();
  await sql.query("update runtime_enrolments set lifecycle_generation=3");
  expect(await listing()).toEqual([[delivery, native]]);
  expect(await currentSweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a cancelled turn keeps the same delivery and public identity on retry across expiry", async () => {
  const { sql, people, listing, delivery, request } = await fixture();
  const sent: unknown[] = [];
  const worker = createOutboundWebhooks(sql, ENCRYPTION_KEY, "https://armada.example", {
    now: () => now.getTime(),
    async send(_url, body) {
      const { id, promptId } = JSON.parse(body);
      sent.push([id, promptId]);
      return sent.length === 1 ? 503 : 204;
    },
  });
  const store = createJobsStore(sql, ENCRYPTION_KEY);
  async function attempt() {
    await sql.query("update outbound_webhook_deliveries set delivered_at=null,next_attempt_at=$1 where id=$2", [
      created,
      delivery,
    ]);
    await sql.query("update jobs set run_after='-infinity' where id=$1", [delivery]);
    const job = (await store.claim("webhook", people.admin, 30, 1))!;
    const result = await worker.run(job, { signal: new AbortController().signal, canDispatch: async () => true });
    expect(await store.complete(job, people.admin, result)).toBeTrue();
    return result.status;
  }
  expect(await attempt()).toBe("retry");
  expect(await currentSweep(sql)).toBe(1);
  expect(await attempt()).toBe("done");
  expect(sent).toEqual([
    [delivery, request],
    [delivery, request],
  ]);
  expect(await listing()).toEqual([[delivery, request]]);
});

test("proof follows the delivery when the webhook job is pruned first", async () => {
  const { sql, delivery, request, listing } = await fixture();
  expect(await listing()).toEqual([[delivery, request]]);
  expect(await currentSweep(sql)).toBe(1);
  await sql.query("update jobs set state='done',created_at=$1 where id=$2", [created, delivery]);
  await pruneCompletedJobs(sql, cutoff, now);
  expect((await sql.query("select 1 from jobs where id=$1", [delivery])).rows).toHaveLength(0);
  expect(await listing()).toEqual([[delivery, request]]);
});

test("without a key the reader cannot confirm an unpublished alias", async () => {
  const { sql, listing, delivery, native } = await fixture();
  expect(await listing(undefined, sql, "")).toEqual([[delivery, native]]);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a rolled back projection cannot supply proof to a later read", async () => {
  const { sql, listing, delivery, native, request } = await fixture();
  await expect(
    sql.transaction!(async (tx) => {
      expect(await listing(undefined, tx)).toEqual([[delivery, request]]);
      throw Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a conflicting reader revokes confirmation and an older reader cannot restore it", async () => {
  const { sql, listing, list, request, native, delivery } = await fixture();
  const racing: Sql = {
    async query<T>(statement: string, params?: unknown[]) {
      if (statement.includes("set confirmed_prompt_alias")) {
        expect(await listing()).toEqual([[delivery, request]]);
        await sql.query("update runtime_commands set result_enc=null");
        expect(await listing()).toEqual([[delivery, native]]);
      }
      return sql.query<T>(statement, params);
    },
  };
  expect((await list(undefined, racing))?.status).toBe(503);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a new delivery cannot inherit another endpoint's confirmation", async () => {
  const { sql, listing, people, request, native, delivery, enqueue } = await fixture();
  expect(await listing()).toEqual([[delivery, request]]);
  await sql.query(
    "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://second.example/events',$2)",
    [people.org, await seal("fixture")],
  );
  await enqueue();
  expect(await legacySweep(sql)).toBe(1);
  const rows = await listing();
  expect(rows).toContainEqual([delivery, request]);
  expect(rows.filter(([id]) => id !== delivery).map((row) => row[1])).toEqual([native]);
});

test("stale ownership and uncertain confirmation never reserve an attempt or send", async () => {
  const { sql, people, delivery, listing, request } = await fixture();
  await sql.query("update outbound_webhook_deliveries set delivered_at=null,next_attempt_at=$1", [created]);
  await sql.query("update jobs set run_after='-infinity' where id=$1", [delivery]);
  const job = (await createJobsStore(sql, ENCRYPTION_KEY).claim("webhook", people.admin, 30, 1))!;
  let sent = 0;
  const uncertain: Sql = {
    async query<T>(statement: string, params?: unknown[]) {
      const result = await sql.query<T>(statement, params);
      if (statement.includes("set confirmed_prompt_alias") && result.rows.length) throw Error("lost response");
      return result;
    },
  };
  const worker = createOutboundWebhooks(uncertain, ENCRYPTION_KEY, "https://armada.example", {
    now: () => now.getTime(),
    async send() {
      sent++;
      return 204;
    },
  });
  const context = { signal: new AbortController().signal, canDispatch: async () => true };
  await expect(worker.run({ ...job, lease_owner: people.member }, context)).rejects.toThrow(
    "Webhook evidence changed.",
  );
  await expect(worker.run(job, context)).rejects.toThrow("lost response");
  expect(sent).toBe(0);
  expect((await sql.query("select attempts from outbound_webhook_deliveries")).rows).toEqual([{ attempts: 0 }]);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, request]]);
});

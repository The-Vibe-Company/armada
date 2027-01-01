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

function intercept(sql: Sql, hook: (write: boolean, rows?: unknown[]) => Promise<void>) {
  return {
    async query<T>(text: string, args?: unknown[]) {
      const write = text.includes("set confirmed_prompt_alias");
      await hook(write);
      const result = await sql.query<T>(text, args);
      await hook(write, result.rows);
      return result;
    },
  } satisfies Sql;
}

async function fixture() {
  const { db, people, sharedGoldenId, openaiCredentialId } = await database();
  const sql = bunLikeSql(db);
  const { org, owner, admin } = people;
  const [id, request, native] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const command = `follow_${request}`;
  const conversationId = "original";
  const saved = await seal({ id, request_id: request, prompt: "text" });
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
    [id, request, openaiCredentialId, owner, org, saved, conversationId, CANCELLED_TURN_MESSAGE, native],
  );
  const input = { sandboxId: id, text: "text", conversationId };
  const result = { promptId: native, conversationId, status: "running" };
  const body = { version: 1, requestId: command, result };
  const prompt = await seal({ version: 1, op: "prompt", requestId: command, sandboxId: id, input });
  const reply = await seal({ epoch: "1", requestId: command, status: 200, body });
  await sql.query(
    `insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
    values($1,$2,1,$3,$4,$5)`,
    [id, command, prompt, reply, native],
  );
  const secret = await seal("fixture");
  const endpoint = () =>
    sql.query(
      "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
      [org, secret],
    );
  await endpoint();
  const enqueue = () => sql.query("select enqueue_webhook_turn($1,$2,'finished')", [id, native]);
  await enqueue();
  const { rows } = await sql.query<{ id: string }>(
    "update outbound_webhook_deliveries set created_at=$1,delivered_at=$1 returning id",
    [created],
  );
  expect(rows).toHaveLength(1);
  const delivery = rows[0]!.id;
  const list = async (tenant = org, reader = sql, key = ENCRYPTION_KEY) => {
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
  async function claim() {
    await sql.query("update outbound_webhook_deliveries set delivered_at=null,next_attempt_at=$1", [created]);
    await sql.query("update jobs set run_after='-infinity' where id=$1", [delivery]);
    return (await store.claim("webhook", people.admin, 30, 1))!;
  }
  const store = createJobsStore(sql, ENCRYPTION_KEY);
  return { sql, endpoint, request, native, list, listing, delivery, enqueue, people, claim, store, reply };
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

test.each(["prune", "projection"])("a rolled back %s restores the original evidence", async (action) => {
  const { sql, delivery, listing, request, native } = await fixture();
  const abort = sql.transaction!(async (tx) => {
    if (action === "prune") expect(await currentSweep(tx)).toBe(1);
    expect(await listing(undefined, tx)).toEqual([[delivery, request]]);
    throw Error("interrupted");
  });
  await expect(abort).rejects.toThrow("interrupted");
  expect((await sql.query("select 1 from runtime_commands")).rows).toHaveLength(1);
  const proof = await sql.query("select 1 from outbound_webhook_deliveries where confirmed_prompt_alias is not null");
  expect(proof.rows).toHaveLength(0);
  expect(await (action === "prune" ? currentSweep : legacySweep)(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, action === "prune" ? request : native]]);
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

const context = { signal: new AbortController().signal, canDispatch: async () => true };

function retryWorker({ sql, claim, store, people }: Awaited<ReturnType<typeof fixture>>) {
  const sent: unknown[] = [];
  const worker = createOutboundWebhooks(sql, ENCRYPTION_KEY, "https://armada.example", {
    now: () => now.getTime(),
    async send(_url, body) {
      const { id, promptId } = JSON.parse(body);
      sent.push([id, promptId]);
      return sent.length === 1 ? 503 : 204;
    },
  });
  async function attempt() {
    const job = await claim();
    const result = await worker.run(job, context);
    expect(await store.complete(job, people.admin, result)).toBeTrue();
    return result.status;
  }
  return { attempt, sent };
}

test("a cancelled turn keeps the same delivery and public identity on retry across expiry", async () => {
  const turn = await fixture();
  const { sql, listing, delivery, request } = turn;
  const { attempt, sent } = retryWorker(turn);
  expect(await attempt()).toBe("retry");
  expect(await currentSweep(sql)).toBe(1);
  expect(await attempt()).toBe("done");
  const expected = [delivery, request];
  expect(sent).toEqual([expected, expected]);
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

test("a conflicting reader revokes confirmation and an older reader cannot restore it", async () => {
  const { sql, listing, list, request, native, delivery } = await fixture();
  const racing = intercept(sql, async (write, rows) => {
    if (!write || rows) return;
    expect(await listing()).toEqual([[delivery, request]]);
    await sql.query("update runtime_commands set result_enc=null");
    expect(await listing()).toEqual([[delivery, native]]);
  });
  expect((await list(undefined, racing))?.status).toBe(503);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a new delivery cannot inherit another endpoint's confirmation", async () => {
  const { sql, listing, endpoint, request, native, delivery, enqueue } = await fixture();
  expect(await listing()).toEqual([[delivery, request]]);
  await endpoint();
  await enqueue();
  expect(await legacySweep(sql)).toBe(1);
  const rows = await listing();
  expect(rows).toContainEqual([delivery, request]);
  expect(rows.filter(([id]) => id !== delivery).map((row) => row[1])).toEqual([native]);
});

test("stale ownership and uncertain confirmation never reserve an attempt or send", async () => {
  const { sql, people, delivery, listing, request, claim } = await fixture();
  const job = await claim();
  let sent = 0;
  const uncertain = intercept(sql, async (write, rows) => {
    if (write && rows?.length) throw Error("lost response");
  });
  const worker = createOutboundWebhooks(uncertain, ENCRYPTION_KEY, "https://armada.example", {
    now: () => now.getTime(),
    send: async () => ++sent,
  });

  const stale = { ...job, lease_owner: people.member };
  await expect(worker.run(stale, context)).rejects.toThrow("Webhook evidence changed.");
  await expect(worker.run(job, context)).rejects.toThrow("lost response");
  expect(sent).toBe(0);
  expect((await sql.query("select attempts from outbound_webhook_deliveries")).rows).toEqual([{ attempts: 0 }]);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, request]]);
});

test.each(["sandbox", "delivery", "revocation"])("a changed %s version rolls back the whole prune", async (change) => {
  const { sql, endpoint, enqueue, delivery, native, listing } = await fixture();
  await endpoint();
  await enqueue();
  if (change === "revocation") await sql.query("update runtime_commands set result_enc=null");
  const prune = sql.transaction!((tx) =>
    currentSweep({
      async query<T>(text: string, args?: unknown[]) {
        if (text.includes("set confirmed_prompt_alias")) {
          if (change === "sandbox")
            await tx.query("update sandboxes set docker_retention_deadline=docker_retention_deadline");
          else text = text.replace("d.ctid as tid", "first_value(d.ctid) over(order by d.id) as tid");
        }
        return tx.query<T>(text, args);
      },
    }),
  );
  await expect(prune).rejects.toThrow("Webhook evidence changed.");
  expect((await sql.query("select 1 from runtime_commands")).rows).toHaveLength(1);
  await legacySweep(sql);
  const rows = await listing();
  expect(rows).toContainEqual([delivery, native]);
  expect(rows.map((row) => row[1])).toEqual([native, native]);
});

test("a negative snapshot revokes a confirmation committed after its read", async () => {
  const { sql, listing, native, delivery } = await fixture();
  await listing();
  const {
    rows: [saved],
  } = await sql.query<{ proof: string }>("select confirmed_prompt_alias::text proof from outbound_webhook_deliveries");
  const restore = "update outbound_webhook_deliveries set confirmed_prompt_alias=$1::jsonb";
  await sql.query(restore, [null]);
  await sql.query("update sandboxes set conversation_ids=array['other']");
  const snapshot = intercept(sql, async (write, rows) => {
    if (!write && rows) await sql.query(restore, [saved!.proof]);
  });
  expect(await listing(undefined, snapshot)).toEqual([[delivery, native]]);
  await legacySweep(sql);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("repeated deliveries load each fallback receipt once", async () => {
  const { sql, listing, enqueue, endpoint, native, request } = await fixture();
  await sql.query("update account_turn_queue set native_prompt_id=null,result_enc=$1", [
    await seal({ promptId: native }),
  ]);
  await sql.query(
    `insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,
    actor_epoch,credential_version,input_hash,input_enc,conversation_id,result_enc,queued_generation)
    select sandbox_id,gen_random_uuid(),account_id,owner_id,org_id,actor_epoch,credential_version,input_hash,input_enc,
      conversation_id,$1,queued_generation from account_turn_queue`,
    [await seal({ promptId: "other" })],
  );
  await endpoint();
  await enqueue();
  const counted = intercept(sql, async (_, rows) => {
    if (rows) expect(rows.filter((row) => (row as PromptMapping).result_enc)).toHaveLength(2);
  });
  expect((await listing(undefined, counted)).map((row) => row[1])).toEqual([request, request]);
});

async function addSibling(sql: Sql, stale: boolean) {
  await sql.query(
    `insert into runtime_commands(sandbox_id,request_id,epoch,request_enc)
     select sandbox_id,'docker_prompt_'||substr(request_id,8),epoch+$1::int,request_enc from runtime_commands`,
    [stale ? 1 : 0],
  );
}

async function removeCommand(sql: Sql, prefix: string) {
  const { rows } = await sql.query("delete from runtime_commands where starts_with(request_id,$1) returning 1", [
    prefix,
  ]);
  expect(rows).toHaveLength(1);
}

for (const evidence of ["stale", "ambiguous"]) {
  test.each(["follow_", "docker_prompt_"])(
    `partial legacy sweep with ${evidence} sibling removes %s first`,
    async (first) => {
      const turn = await fixture();
      const { sql, listing, request, native, delivery } = turn;
      await addSibling(sql, evidence === "stale");
      const expected = [[delivery, evidence === "stale" ? request : native]];
      const before = await listing();
      await removeCommand(sql, first);
      const between = await listing();
      const { attempt, sent } = retryWorker(turn);
      expect(await attempt()).toBe("retry");
      await removeCommand(sql, first === "follow_" ? "docker_prompt_" : "follow_");
      expect(await attempt()).toBe("done");
      expect([before, between, await listing()]).toEqual([expected, expected, expected]);
      expect(sent).toEqual([...expected, ...expected]);
    },
  );
}

test.each(["stale", "ambiguous"])(
  "current cleanup after a partial legacy sweep with a %s sibling",
  async (evidence) => {
    const { sql, listing, request, native, delivery } = await fixture();
    const stale = evidence === "stale";
    await addSibling(sql, stale);
    const expected = [[delivery, stale ? request : native]];
    expect(await listing()).toEqual(expected);
    await removeCommand(sql, stale ? "follow_" : "docker_prompt_");
    expect(await currentSweep(sql)).toBe(1);
    expect(await listing()).toEqual(expected);
  },
);

test("a late first reply supersedes ambiguity until the delivery expires", async () => {
  const { sql, listing, request, native, delivery, reply } = await fixture();
  await sql.query("update runtime_commands set result_enc=null,accepted_prompt_id=null");
  await addSibling(sql, false);
  expect(await listing()).toEqual([[delivery, native]]);
  await removeCommand(sql, "docker_prompt_");
  expect(await listing()).toEqual([[delivery, native]]);
  await sql.query("update runtime_commands set result_enc=$1,accepted_prompt_id=$2", [reply, native]);
  expect(await listing()).toEqual([[delivery, request]]);
  expect(await currentSweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, request]]);
  expect(await pruneCompletedWebhookDeliveries(sql, now)).toBe(1);
  expect(await listing()).toEqual([]);
});

test("a replay stays rejected until replacement command evidence proves the public ID again", async () => {
  const { sql, listing, request, native, delivery } = await fixture();
  expect(await listing()).toEqual([[delivery, request]]);
  await addSibling(sql, false);
  expect(await listing()).toEqual([[delivery, native]]);
  await removeCommand(sql, "docker_prompt_");
  await sql.query("update runtime_commands set result_enc=result_enc");
  expect(await listing()).toEqual([[delivery, native]]);
  await sql.query(`with previous as (delete from runtime_commands returning *)
    insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
    select sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id from previous`);
  expect(await listing()).toEqual([[delivery, request]]);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, request]]);
});

test.each(["epoch", "owner", "sibling"])("a changed %s invalidates a stale-only remainder", async (change) => {
  const { sql, listing, request, native, delivery, people } = await fixture();
  await addSibling(sql, true);
  expect(await listing()).toEqual([[delivery, request]]);
  await removeCommand(sql, "follow_");
  if (change === "epoch") await sql.query("update runtime_enrolments set epoch=3");
  if (change === "owner") await sql.query("update account_turn_queue set owner_id=$1", [people.member]);
  if (change === "sibling") await sql.query("update runtime_commands set epoch=3");
  expect(await listing()).toEqual([[delivery, native]]);
  expect(await legacySweep(sql)).toBe(1);
  expect(await listing()).toEqual([[delivery, native]]);
});

test.each(["stale", "ambiguous"])(
  "cleanup keeps the observed %s decision private to one endpoint",
  async (evidence) => {
    const { sql, endpoint, enqueue, listing, request, native, delivery } = await fixture();
    const stale = evidence === "stale";
    await addSibling(sql, stale);
    const original = [delivery, stale ? request : native];
    expect(await listing()).toEqual([original]);
    await removeCommand(sql, stale ? "follow_" : "docker_prompt_");
    await endpoint();
    await enqueue();
    expect(await currentSweep(sql)).toBe(1);
    const both = await listing();
    expect(both).toContainEqual(original);
    expect(both.filter(([id]) => id !== delivery).map((row) => row[1])).toEqual([stale ? native : request]);
  },
);

test("a delayed confirmation cannot overwrite ambiguity after both insertion and removal", async () => {
  const { sql, list, listing, delivery, native } = await fixture();
  const racing = intercept(sql, async (write, rows) => {
    if (!write || rows) return;
    await addSibling(sql, false);
    expect(await listing()).toEqual([[delivery, native]]);
    await removeCommand(sql, "docker_prompt_");
  });
  expect((await list(undefined, racing))?.status).toBe(503);
  expect(await listing()).toEqual([[delivery, native]]);
});

test("a replaced job cannot reserve an attempt using a retained decision", async () => {
  const { sql, listing, claim, request, delivery } = await fixture();
  await addSibling(sql, true);
  expect(await listing()).toEqual([[delivery, request]]);
  await removeCommand(sql, "follow_");
  const job = await claim();
  await sql.query("update jobs set lease_epoch=lease_epoch+1 where id=$1", [delivery]);
  let sent = 0;
  const worker = createOutboundWebhooks(sql, ENCRYPTION_KEY, "https://armada.example", {
    now: () => now.getTime(),
    send: async () => ++sent,
  });
  expect(await worker.run(job, context)).toEqual({ status: "fail", reason: "dispatch_unavailable" });
  expect(sent).toBe(0);
  expect((await sql.query("select attempts from outbound_webhook_deliveries")).rows).toEqual([{ attempts: 0 }]);
});

test("cleanup cannot retain a stale-only confirmation across a concurrent command", async () => {
  const { sql, listing, delivery, request } = await fixture();
  await addSibling(sql, true);
  expect(await listing()).toEqual([[delivery, request]]);
  await removeCommand(sql, "follow_");
  const prune = sql.transaction!((tx) =>
    currentSweep(
      intercept(tx, async (write, rows) => {
        if (!write || rows) return;
        await tx.query(`insert into runtime_commands(sandbox_id,request_id,epoch,request_enc)
      select sandbox_id,'follow_'||request_id::text,1,input_enc from account_turn_queue`);
      }),
    ),
  );
  await expect(prune).rejects.toThrow("Webhook evidence changed.");
  expect((await sql.query("select epoch::int from runtime_commands")).rows).toEqual([{ epoch: 2 }]);
  expect(await listing()).toEqual([[delivery, request]]);
});

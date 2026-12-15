import { expect, test } from "bun:test";
import { createSqlSandboxStore, createUsagePricingContext } from "@armada/core/server";
import { admitClaimedAccountTurn } from "../src/account-turn-dispatch.ts";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { runtimeFixture } from "./runtime.fixture.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const database = rowOnlyDatabase();
const anchor = "2026-12-15T10:00:00.000Z";
const reset = Date.parse(anchor);
async function fixture() {
  const f = await runtimeFixture(await database(), "modal", "codex", true);
  const { db, sql, account, row, caller } = f;
  const queue = createAccountTurnQueue(sql, ENCRYPTION_KEY);
  const jobs = createJobsStore(sql, ENCRYPTION_KEY);
  const cap = () =>
    db.query("insert into account_api_budgets(account_id,cap_usd,frequency,reset_anchor) values ($1,1,'weekly',$2)", [
      account.id,
      anchor,
    ]);
  const publish = () =>
    db.query("select public.publish_account_spend($1,$2::jsonb)", [
      row.id,
      JSON.stringify([
        {
          prompt_id: "prior",
          completed_at: new Date(reset - 1).toISOString(),
          account_id: account.id,
          usd: "1",
          unpriced: false,
        },
      ]),
    ]);
  const prices = () =>
    createSqlSandboxStore(sql, { turnModels: true }).recordUsagePricingContext!(
      row.id,
      createUsagePricingContext({
        harness: "codex",
        credentialKind: "openai",
        credentialId: account.id,
        credentialVersion: account.version,
        customEndpoint: false,
      }),
    );
  async function enqueue() {
    const input = f.input();
    await queue.accept(caller, input);
    const worker = crypto.randomUUID();
    const job = await jobs.claimNext(["turn_dispatch"], [1], worker, 30);
    if (!job) throw new Error("Missing dispatch job");
    const claim = { job, canDispatch: async () => true };
    return {
      admit: (now = reset - 1) => admitClaimedAccountTurn(sql, claim, () => now),
      status: () => queue.status(caller, row.id, input.request_id),
      complete: () => jobs.complete(job, worker, { status: "done" }),
      claim,
      input,
    };
  }
  return Object.assign(f, { cap, publish, prices, enqueue });
}

test("a previous turn posting after enqueue blocks dispatch until the next reset, and reserves no capacity", async () => {
  const f = await fixture();
  try {
    await f.prices();
    await f.cap();
    const queued = await f.enqueue();
    await f.publish();
    expect(await queued.admit()).toBeNull();
    expect(await queued.status()).toMatchObject({ failed: true, message: expect.stringContaining(anchor) });
    expect((await f.db.query("select 1 from account_agent_reservations where sandbox_id=$1", [f.row.id])).rows).toEqual(
      [],
    );
    expect(await queued.complete()).toBe(true);
    const next = await f.enqueue();
    expect(await next.admit(reset)).toMatchObject({ entry: { request_id: next.input.request_id } });
    expect(f.starts).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("lease loss rolls back a refusal and a capped send without an admitted price book fails closed", async () => {
  const f = await fixture();
  try {
    const queued = await f.enqueue();
    await f.cap();
    let checks = 0;
    expect(
      await admitClaimedAccountTurn(
        f.sql,
        { job: queued.claim.job, canDispatch: async () => ++checks === 1 },
        () => reset,
      ),
    ).toBeNull();
    expect(await queued.status()).toMatchObject({ failed: false });
    expect(await queued.admit()).toBeNull();
    expect(await queued.status()).toMatchObject({ failed: true, message: expect.stringContaining("pricing") });
  } finally {
    await f.close();
  }
});

test("recovering an already dispatched runtime message keeps the same request after the cap is reached", async () => {
  const f = await fixture();
  try {
    const queued = await f.enqueue();
    expect(await queued.admit()).not.toBeNull();
    await f.cap();
    await f.publish();
    await f.db.query(`update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1`, [f.row.id]);
    await f.db.query("update sandboxes set activity_lease_id=$2,activity_until=now()+interval '1 minute' where id=$1", [
      f.row.id,
      queued.input.request_id,
    ]);
    expect(await queued.admit()).toMatchObject({ entry: { request_id: queued.input.request_id } });
    expect(await queued.status()).toMatchObject({ failed: false });
  } finally {
    await f.close();
  }
});

test("direct runtime sends check budgets only for fresh commands and retain the prior command receipt", async () => {
  const f = await fixture();
  try {
    const input = f.input();
    const receipt = await f.send(f.caller, input);
    await f.db.query("insert into account_api_budgets(account_id,cap_usd,frequency) values ($1,0,'never')", [
      f.account.id,
    ]);
    expect(await f.send(f.caller, input)).toEqual(receipt);
    await expect(f.send(f.caller, f.input())).rejects.toMatchObject({ code: "budget_exhausted" });
    expect(f.starts).toHaveLength(1);
  } finally {
    await f.close();
  }
});

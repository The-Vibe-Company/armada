import { expect, test } from "bun:test";
import { createSqlSandboxStore } from "@armada/core/server";
import { admitClaimedAccountTurn } from "../src/account-turn-dispatch.ts";
import { readRuntimeTemplateEnvironment } from "../src/runtime-readable-variables.ts";
import { ResumeTurnDeferred } from "../src/tool-error.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { configureRuntimeFixture } from "./runtime.fixture.ts";
import { templateTurnFixture } from "./template-turn.fixture.ts";

const database = rowOnlyDatabase();

async function setup() {
  const f = await templateTurnFixture(await database());
  return configureRuntimeFixture(f, async () => {
    await f.stop();
    const first = f.input();
    const second = f.input("next");
    await f.queue.accept(f.caller, first);
    await f.queue.accept(f.caller, second);
    const claim = await f.claim();
    expect(await admitClaimedAccountTurn(f.sql, claim)).toMatchObject({ entry: { request_id: first.request_id } });
    const target = async () =>
      (
        await f.db.query(
          "select status,credential_id,credential_version,model,lifecycle_generation::text from sandboxes where id=$1",
          [f.row.id],
        )
      ).rows[0];
    const pending = async () =>
      (
        await f.db.query<Record<string, string>>(
          "select request_id,account_id,model,state,input_hash from account_turn_queue where sandbox_id=$1 order by sequence",
          [f.row.id],
        )
      ).rows;
    const resume = () => f.dispatch(f.caller, first, claim, { fromQueue: true });
    const environment = () =>
      readRuntimeTemplateEnvironment(f.sql, { userId: f.people.owner, orgId: f.people.org }, f.row.id, "modal");
    return Object.assign(f, { inputTurn: first, target, pending, resume, environment });
  });
}

test("a retained prompt changes account, model, price book and pending FIFO atomically with the resume job", async () => {
  const f = await setup();
  try {
    const before = await f.target();
    const queue = await f.pending();
    await f.db.exec(
      "alter table jobs add constraint fail_resume_receipt check (kind<>'resume' or not (outcome ? 'accountId'))",
    );
    try {
      await expect(f.resume()).rejects.toThrow("fail_resume_receipt");
    } finally {
      await f.db.exec("alter table jobs drop constraint fail_resume_receipt");
    }
    expect(await f.target()).toEqual(before);
    expect(await f.pending()).toEqual(queue);
    expect((await f.db.query("select 1 from sandbox_account_usage_pricing")).rows).toEqual([]);
    await expect(f.resume()).rejects.toBeInstanceOf(ResumeTurnDeferred);
    expect(await f.target()).toMatchObject({
      status: "starting",
      credential_id: f.subscription,
      credential_version: 1,
      model: f.model,
    });
    expect(await f.pending()).toEqual(queue.map((row) => ({ ...row, account_id: f.subscription, model: f.model })));
    const book = await createSqlSandboxStore(f.sql, { turnModels: true }).captureUsagePricingContext!(f.row.id);
    expect(book).toMatchObject({ credentialId: f.subscription, credentialVersion: 1, billing: "subscription" });
    const jobs = await f.db.query("select outcome from jobs where kind='resume' and sandbox_id=$1", [f.row.id]);
    expect(jobs.rows).toMatchObject([{ outcome: { requestId: f.inputTurn.request_id, accountId: f.subscription } }]);
    expect(await f.environment()).toMatchObject({ variables: {} });
    await f.db.query("update sandboxes set model='unlisted' where id=$1", [f.row.id]);
    await expect(f.environment()).rejects.toMatchObject({ code: "unavailable" });
    expect(f.starts).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a changed threshold is rechecked on stopped admission and a missing checkpoint cannot change the pin", async () => {
  const f = await setup();
  try {
    const before = await f.target();
    const {
      rows: [saved],
    } = await f.db.query<{ watermark: string }>(
      "update runtime_checkpoints set watermark=watermark+1 where sandbox_id=$1 returning watermark",
      [f.row.id],
    );
    await expect(f.resume()).rejects.toMatchObject({ code: "conflict" });
    expect(await f.target()).toEqual(before);
    await f.db.query("update runtime_checkpoints set watermark=$2::bigint-1 where sandbox_id=$1", [
      f.row.id,
      saved!.watermark,
    ]);
    await f.quota(50);
    await expect(f.resume()).rejects.toBeInstanceOf(ResumeTurnDeferred);
    expect(await f.target()).toMatchObject({ status: "starting", credential_id: f.account.id, model: f.row.model });
  } finally {
    await f.close();
  }
});

test("revoked order authority and exhausted alternatives cannot activate a retained sandbox", async () => {
  const f = await setup();
  try {
    await f.db.query("insert into account_api_budgets(template_id,cap_usd,frequency) values ($1,0,'never')", [
      f.template,
    ]);
    await f.quota(90);
    await expect(f.resume()).rejects.toMatchObject({ code: "budget_exhausted" });
    await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where org_id=$1 and user_id=$2", [
      f.people.org,
      f.people.owner,
    ]);
    await expect(f.resume()).rejects.toMatchObject({ code: "unavailable" });
    expect(await f.target()).toMatchObject({ status: "stopped", credential_id: f.account.id });
    expect((await f.db.query("select id from jobs where kind='resume'")).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

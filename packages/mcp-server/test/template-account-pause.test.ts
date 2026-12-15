import { expect, test } from "bun:test";
import { createTemplatePause, templatePauseTarget } from "../src/account-template-pause.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { configureRuntimeFixture } from "./runtime.fixture.ts";
import { templateTurnFixture } from "./template-turn.fixture.ts";

const database = rowOnlyDatabase();
async function setup() {
  const f = await templateTurnFixture(await database());
  return configureRuntimeFixture(f, async () => {
    const first = f.input();
    const next = f.input("next");
    await f.queue.accept(f.caller, first);
    await f.queue.accept(f.caller, next);
    const claim = await f.claim();
    const target = () => templatePauseTarget(f.sql, f.row.id, first.request_id, claim.job.generation!);
    const plan = await target();
    if (!plan) throw Error("Expected an idle template target");
    const context = { ...claim, signal: new AbortController().signal };
    const pause = () => createTemplatePause(f.sql, f.checkpoint)(plan, context);
    const evidence = async () =>
      (
        await f.db.query(
          `select status,status_reason,credential_id,
      (select count(*)::int from runtime_checkpoints where sandbox_id=s.id) as checkpoints,
      (select count(*)::int from jobs where sandbox_id=s.id and kind='stop') as stops,
      (select count(*)::int from account_turn_queue where sandbox_id=s.id and state='queued') as queued
       from sandboxes s where id=$1`,
          [f.row.id],
        )
      ).rows[0];
    return Object.assign(f, { context, plan, next, target, pause, evidence });
  });
}

test("a lost checkpoint reply reuses one intent and preserves the entire FIFO through retained stop admission", async () => {
  const f = await setup();
  try {
    expect(await templatePauseTarget(f.sql, f.row.id, f.next.request_id, f.plan.generation)).toBeUndefined();
    f.dropReplyOnce("checkpoint");
    await expect(f.pause()).rejects.toMatchObject({ code: "conflict" });
    expect(await f.evidence()).toMatchObject({ status: "ready", checkpoints: 1, stops: 0, queued: 2 });
    expect(await f.target()).toMatchObject({ pending: true, checkpoint: f.plan.checkpoint });
    await f.pause();
    expect(await f.evidence()).toEqual({
      status: "stopping",
      status_reason: "idle_paused",
      credential_id: f.account.id,
      checkpoints: 1,
      stops: 1,
      queued: 2,
    });
    expect(await f.target()).toBeUndefined();
    expect(f.starts).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("checkpoint admission rechecks activity, authority and generation inside the transaction", async () => {
  const f = await setup();
  try {
    await createTemplatePause(f.sql, f.checkpoint, { hasActiveRelay: () => true })(f.plan, f.context);
    await f.db.query("update sandboxes set task_prompt_id='unsettled',status='running' where id=$1", [f.row.id]);
    await expect(f.pause()).rejects.toMatchObject({ code: "conflict" });
    await f.db.query("update sandboxes set task_prompt_id=null,status='ready' where id=$1", [f.row.id]);
    await f.db.query("update jobs set lease_until=now()-interval '1 minute' where id=$1", [f.context.job.id]);
    await expect(f.pause()).rejects.toMatchObject({ code: "conflict" });
    expect(await templatePauseTarget(f.sql, f.row.id, f.plan.requestId, "999")).toBeUndefined();
    expect(await f.evidence()).toMatchObject({ status: "ready", checkpoints: 0, stops: 0, queued: 2 });
    await f.db.query("update sandboxes set application_secret_tainted=true where id=$1", [f.row.id]);
    await expect(f.target()).rejects.toMatchObject({ code: "credential_binding_unsupported" });
  } finally {
    await f.close();
  }
});

test("a stop journal failure after proof publication is recoverable without a second checkpoint command", async () => {
  const f = await setup();
  try {
    await f.db.exec("alter table jobs add constraint fail_stop_job check (kind<>'stop')");
    try {
      await expect(f.pause()).rejects.toThrow("fail_stop_job");
    } finally {
      await f.db.exec("alter table jobs drop constraint fail_stop_job");
    }
    expect(await f.evidence()).toMatchObject({ status: "ready", checkpoints: 1, stops: 0, queued: 2 });
    await f.pause();
    expect(await f.evidence()).toMatchObject({ status: "stopping", checkpoints: 1, stops: 1, queued: 2 });
    expect(
      (
        await f.db.query(
          "select request_id from runtime_commands where sandbox_id=$1 and starts_with(request_id,'checkpoint_')",
          [f.row.id],
        )
      ).rows,
    ).toEqual([{ request_id: "checkpoint_" + f.plan.checkpoint }]);
  } finally {
    await f.close();
  }
});

import { expect, test } from "bun:test";
import type { Provider } from "@armada/core/server";
import type { ModalProvider } from "@armada/provider-modal";
import { createTemplatePause } from "../src/account-template-pause.ts";
import { createTurnDispatchJob } from "../src/account-turn-dispatch.ts";
import { createResumeJob } from "../src/jobs/resume.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { configureRuntimeFixture, retainedModalFixture } from "./runtime.fixture.ts";
import { runClaimedStop } from "./stop-job.fixture.ts";
import { ENCRYPTION_KEY, PUBLIC_URL } from "./support.ts";
import { templateTurnFixture } from "./template-turn.fixture.ts";

const database = rowOnlyDatabase();

async function setup(idle = true) {
  const f = await templateTurnFixture(await database(), idle);
  return configureRuntimeFixture(f, async () => {
    const { queue, caller, sql, db, row, jobs } = f;
    const prompt = f.input();
    const handler = createTurnDispatchJob(
      sql,
      ENCRYPTION_KEY,
      (actor, input, claim) => f.dispatch(actor, input, claim, { fromQueue: true }),
      Date.now,
      createTemplatePause(sql, f.checkpoint),
    );
    const signal = new AbortController().signal;
    const run = async () => {
      await db.query(
        "update jobs set run_after='-infinity' where sandbox_id=$1 and kind='turn_dispatch' and state='queued' and run_after<>'infinity'",
        [row.id],
      );
      const claim = await f.claim();
      const result = await handler.run(claim.job, { ...claim, signal });
      expect(await jobs.complete(claim.job, claim.worker, result)).toBe(true);
      return result.status;
    };
    const receipt = () => queue.status(caller, row.id, prompt.request_id);
    const state = async () =>
      (await db.query("select status,credential_id,model from sandboxes where id=$1", [row.id])).rows[0];
    const accept = () => queue.accept(caller, prompt);
    return Object.assign(f, { prompt, run, receipt, state, accept, signal });
  });
}

test("a message held behind a turn checkpoints once, resumes its conversation on the reset subscription and replays its own receipt", async () => {
  const f = await setup(false);
  try {
    const { db, row, caller, sql, jobs } = f;
    const id = row.id;
    await f.quota(55);
    await db.query("update runtime_idle_turns set settled=false where sandbox_id=$1", [id]);
    await db.query("update sandboxes set status='running' where id=$1", [id]);
    await f.accept();
    expect(await f.run()).toBe("retry");
    expect(await f.state()).toMatchObject({ status: "running", credential_id: f.account.id });
    expect((await db.query("select 1 from runtime_checkpoints where sandbox_id=$1", [id])).rows).toEqual([]);
    await f.quota(55, "2000-01-01T00:00:00.000Z");
    await db.query("update runtime_idle_turns set settled=true where sandbox_id=$1", [id]);
    f.dropReplyOnce("checkpoint");
    expect(await f.run()).toBe("retry");
    const joined = f.input("after the checkpoint");
    await f.queue.accept(caller, joined);
    await db.query(
      "update jobs set run_after='infinity' where sandbox_id=$1 and kind='turn_dispatch' and idem_key::jsonb->>5=$2",
      [id, joined.request_id],
    );
    expect(await f.run()).toBe("retry");
    expect(await f.state()).toMatchObject({ status: "stopping", credential_id: f.account.id });
    const {
      rows: [proof],
    } = await db.query<{ epoch: string; watermark: number }>(
      "select epoch::text,watermark::int from runtime_checkpoints where sandbox_id=$1 and completed_at is not null",
      [id],
    );
    const host = {
      async runtimeStopMachine() {
        return {
          stopped: true,
          physical: { machineId: row.providerSandboxId, generation: 1 },
          machine: {
            async stop({ sandboxId, generation }: { sandboxId: string; generation: number }) {
              return { sandboxId, generation, kind: "image", ref: "retained" };
            },
          },
        };
      },
    };
    expect((await runClaimedStop(sql, async () => host as unknown as Provider)).result.status).toBe("done");
    expect(await f.state()).toMatchObject({ status: "stopped" });
    expect(await f.run()).toBe("retry");
    expect(await f.state()).toMatchObject({ status: "starting", credential_id: f.subscription, model: f.model });
    let token: string | undefined;
    const adopt = await retainedModalFixture(sql, id);
    const service = createResumeJob({
      sql,
      key: ENCRYPTION_KEY,
      turns: f.queue,
      commands: f.bridge,
      async provider() {
        return {
          async get() {
            return {
              id: row.providerSandboxId,
              physicalGeneration: "8",
              state: "ready",
              expiresAt: new Date(Date.now() + 86_400_000),
            };
          },
          async runtimeResumeMachine({ sandboxId, generation, ticket }) {
            return {
              predecessor: { sandboxId, generation: generation - 1, kind: "image", ref: "retained" },
              async resume() {
                return adopt(generation);
              },
              async bootstrap(request) {
                token = (await ticket(request))?.enrolmentToken;
              },
            };
          },
        } as Pick<ModalProvider, "runtimeResumeMachine"> as ModalProvider;
      },
      async prepare(sandbox) {
        expect(sandbox).toMatchObject({ model: f.model, credentialId: f.subscription, credentialVersion: 1 });
        return {
          serverUrl: PUBLIC_URL,
          artifact: { sha256: "b".repeat(64), bytes: 5 },
          cacheDir: "/tmp/runtime",
          configuration: {},
        };
      },
      async prepareMcp() {
        return undefined;
      },
      async restoreScopedAccess() {},
    });
    const resume = async () => {
      const worker = crypto.randomUUID();
      await db.query("update jobs set run_after='-infinity' where sandbox_id=$1 and kind='resume'", [id]);
      const job = (await jobs.claim("resume", worker, 30, 1))!;
      const result = await service.handler.run(job, {
        signal: f.signal,
        canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
        handoffGeneration: (handoff) => jobs.handoffGeneration(job, worker, handoff),
      });
      expect(await jobs.complete(job, worker, result)).toBeTrue();
      return result.status;
    };
    expect(await resume()).toBe("retry");
    expect(token).toBeDefined();
    await f.reboot({ ...proof!, conversationId: f.first.conversationId! }, true, token);
    expect(await resume()).toBe("done");
    expect(await f.run()).toBe("done");
    expect(await f.receipt()).toHaveProperty("nativePromptId");
    expect(await f.queue.accept(caller, f.prompt)).toMatchObject({ conversationId: f.first.conversationId });
    expect(f.starts).toEqual([undefined, "native-thread"]);
    expect(await f.queue.status(caller, id, joined.request_id)).toMatchObject({ failed: false });
  } finally {
    await f.close();
  }
});

test("reaching both limits after enqueue refuses the message before pausing or dispatching", async () => {
  const f = await setup();
  try {
    await f.accept();
    await f.quota(50);
    await f.db.query("insert into account_api_budgets(account_id,cap_usd,frequency) values ($1,0,'never')", [
      f.account.id,
    ]);
    expect(await f.run()).toBe("done");
    expect(await f.receipt()).toMatchObject({ failed: true, message: expect.stringContaining("account API budget") });
    expect(await f.state()).toMatchObject({ status: "ready", credential_id: f.account.id });
    expect(f.starts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("an obsolete active version cannot prevent a safe change to an eligible template step", async () => {
  const f = await setup();
  try {
    await f.db.query("update credentials set version=version+1 where id=$1", [f.account.id]);
    await f.accept();
    expect(await f.run()).toBe("retry");
    expect(await f.state()).toMatchObject({ status: "stopping", credential_id: f.account.id });
    expect(await f.receipt()).toMatchObject({ failed: false });
    expect(f.starts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("an unchanged eligible account sends without restarting, even when a higher-priority step is at its exact threshold", async () => {
  const f = await setup();
  try {
    await f.quota(50);
    await f.accept();
    expect(await f.run()).toBe("done");
    expect(await f.receipt()).toHaveProperty("nativePromptId");
    expect(await f.state()).toMatchObject({ credential_id: f.account.id, model: f.row.model });
    expect(f.starts).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("the launch setup prompt keeps its launch choice even when an earlier subscription has reset", async () => {
  const f = await setup();
  try {
    const id = f.row.id;
    const initial = await f.jobs.enqueue("launch_initial_turn", id, 1, id, null, {
      orgId: f.people.org,
      maxAttempts: 3,
    });
    expect(
      await f.queue.acceptInitialLaunch(
        f.caller,
        { id, request_id: initial, prompt: "initial" },
        "1",
        async () => true,
      ),
    ).toBe(true);
    await f.db.query("update jobs set state='done' where id=$1", [initial]);
    expect(await f.run()).toBe("done");
    expect(await f.queue.status(f.caller, id, initial)).toHaveProperty("nativePromptId");
    expect(await f.state()).toMatchObject({ credential_id: f.account.id });
    expect(f.starts).toHaveLength(1);
  } finally {
    await f.close();
  }
});

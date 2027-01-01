import { encryptSecret, type Sql } from "@armada/core/server";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { createResumeJob } from "../src/jobs/resume.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { createRuntimeCheckpoint } from "../src/runtime-checkpoint.ts";
import { createRuntimeFollowup } from "../src/runtime-followup.ts";
import { configureRuntimeFixture, runtimeFixture } from "./runtime.fixture.ts";
import { ENCRYPTION_KEY } from "./support.ts";

export async function templateTurnFixture(database: Parameters<typeof runtimeFixture>[0], idle = true) {
  const f = await runtimeFixture(database, "modal", "codex", idle);
  return configureTemplateTurn(f);
}

export function configureTemplateTurn(
  f: Awaited<ReturnType<typeof runtimeFixture>>,
  order: "single" | "subscription" | "api" | "three" = "subscription",
) {
  return configureRuntimeFixture(f, async () => {
    const { sql, db, people, caller, account, row, bridge } = f;
    const template = crypto.randomUUID();
    const revision = crypto.randomUUID();
    const subscription = crypto.randomUUID();
    const model = "gpt-5.3-codex";
    const key = ENCRYPTION_KEY;
    await db.query(
      "insert into credentials(id,scope,owner_id,kind,name,value_enc) values ($1,'user',$2,'codex_auth','Plan',$3)",
      [
        subscription,
        people.owner,
        await encryptSecret(JSON.stringify({ tokens: { access_token: "placeholder" } }), key),
      ],
    );
    const definition = {
      provider: "modal",
      harness: "codex",
      model: row.model,
      reasoningEffort: row.reasoningEffort,
      variables: [],
      accountSteps: [
        { credentialId: subscription, credentialVersion: 1, model, thresholdPercent: 50 },
        { credentialId: account.id, credentialVersion: account.version },
      ],
    };
    if (order === "api" || order === "three") definition.accountSteps.reverse();
    if (order === "three") {
      const middle = crypto.randomUUID();
      await db.query(
        "insert into credentials(id,scope,owner_id,kind,name,value_enc) select $1,scope,owner_id,kind,'Middle',value_enc from credentials where id=$2",
        [middle, account.id],
      );
      definition.accountSteps.splice(1, 0, { credentialId: middle, credentialVersion: 1 });
      await db.query("update sandboxes set credential_id=$2,credential_version=1 where id=$1", [row.id, middle]);
    }
    if (order === "single") definition.accountSteps.shift();
    await db.query(
      "insert into launch_templates(id,org_id,owner_id,scope,name) values($1,$2,$3,'personal','Ordered')",
      [template, people.org, people.owner],
    );
    await db.query(
      "insert into launch_template_revisions(id,template_id,revision,definition,digest,created_by) values ($1,$2,1,$3,repeat('a',64),$4)",
      [revision, template, JSON.stringify(definition), people.owner],
    );
    await db.query(
      `insert into template_launch_requests(actor_id,org_id,client_key,digest,template_id,revision_id,manifest,sandbox_id,state)
        select user_id,org_id,'launch',repeat('a',64),$3,$4,$5::jsonb||jsonb_build_object('actorEpoch',epoch),$6,'succeeded'
        from mcp_actor_epochs where user_id=$1 and org_id=$2`,
      [
        people.owner,
        people.org,
        template,
        revision,
        JSON.stringify({
          version: 1,
          templateId: template,
          revisionId: revision,
          actorId: people.owner,
          golden: { id: row.goldenId, provider: "modal" },
          definition,
          account: { ...account, model: row.model },
          variables: {},
        }),
        row.id,
      ],
    );
    const quota = (usedPercent: number, resetsAt = "2100-01-01T00:00:00.000Z") =>
      db.query(
        `insert into account_quota(account_id,account_version,source,observed_at,event_at,payload)
        values($1,1,'codex_rate_limits',now(),1,$2::jsonb) on conflict(account_id) do update set payload=excluded.payload`,
        [
          subscription,
          JSON.stringify({ windows: [{ id: "primary", label: "5h limit", kind: "primary", usedPercent, resetsAt }] }),
        ],
      );
    const queue = createAccountTurnQueue(sql, key);
    const jobs = createJobsStore(sql, key);
    const checkpoint = createRuntimeCheckpoint(sql, key, bridge);
    const resume = createResumeJob({
      sql,
      key,
      commands: bridge,
      turns: queue,
      async provider() {
        throw Error("No allocation during admission");
      },
      async prepare() {
        throw Error("No ticket before a claimed resume job");
      },
      async prepareMcp() {
        return undefined;
      },
      async restoreScopedAccess() {},
    });
    const dispatch = createRuntimeFollowup(sql, key, bridge, undefined, undefined, resume.wake);
    async function stop() {
      await checkpoint(caller, { id: row.id, request_id: crypto.randomUUID(), runtimeVersion: 1 });
      await db.query("update sandboxes set status='stopping',stop_requested_at=now() where id=$1", [row.id]);
      await db.query("update sandboxes set status='stopped',stopped_at=now(),stop_requested_at=null where id=$1", [
        row.id,
      ]);
    }
    async function claim() {
      const worker = crypto.randomUUID();
      const job = await jobs.claimNext(["turn_dispatch"], [1], worker, 30);
      if (!job) throw Error("Expected dispatch");
      return {
        job,
        worker,
        canDispatch: async (tx?: Sql) => (await jobs.inspect(job, worker, tx)) === "dispatch",
        handoffGeneration: (handoff: Parameters<typeof jobs.handoffGeneration>[2]) =>
          jobs.handoffGeneration(job, worker, handoff),
      };
    }
    return Object.assign(f, { subscription, template, model, quota, queue, jobs, checkpoint, stop, dispatch, claim });
  });
}

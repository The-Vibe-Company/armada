import { expect, test } from "bun:test";
import {
  createRoutineService,
  createSqlMcpLaunchPort,
  createSqlMcpRegistry,
  createSqlVaultStore,
  createTemplateService,
  LaunchError,
  type Routine,
  type Sql,
  createRoutineScheduler as scheduler,
  TemplateLaunchRefusal,
} from "@armada/core/server";
import { createSqlData } from "../src/data.ts";
import { createServerRoutineScheduler } from "../src/server-routines.ts";
import { enrolledLaunchPolicy } from "./launch-runtime.fixture.ts";
import { modalAdmissionFixture } from "./modal-admission.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY, fakeBoat } from "./support.ts";

const sharedDatabase = rowOnlyDatabase();

// Owns durable scheduler behavior through real SQL + template admission; only physical provider is fake.
async function fixture(scope: "personal" | "org" = "personal") {
  const { db, people } = await sharedDatabase();
  const sql: Sql = { query: (s, p) => db.query(s, p), transaction: (work) => db.transaction((tx) => work(tx)) };
  if (scope === "org")
    await db.query("update members set role='admin' where org_id=$1 and user_id=$2", [people.org, people.owner]);
  const actor = { userId: people.owner, orgs: [{ orgId: people.org }] };
  const service = createRoutineService(sql),
    templates = createTemplateService(sql),
    boat = fakeBoat();
  const goldenId = (await db.query<{ id: string }>("select id from goldens where name='shared'")).rows[0]!.id;
  const definition = {
    goldenId,
    provider: "boat",
    harness: "codex",
    model: "gpt-5.4",
    reasoningEffort: "high",
    variables: [],
    connections: [],
  };
  const template = await templates.command(actor, "create", { org: people.org, scope, name: "Inspect", definition });
  const templateId = (template.item as { id: string }).id;
  const data = createSqlData(sql);
  const store = createSqlVaultStore(sql);
  const control = {
    data,
    store,
    encryptionKey: ENCRYPTION_KEY,
    connections: createSqlMcpLaunchPort(sql, createSqlMcpRegistry(sql, ENCRYPTION_KEY)),
    launch: { runtime: enrolledLaunchPolicy(sql) },
    admitModalLaunch: await modalAdmissionFixture(sql, ENCRYPTION_KEY, store, undefined, {
      ...boat.provider,
      managementIdentity: async () => ({ scope: "org", ownerId: people.org }),
    }),
  };
  const launches: Record<string, unknown>[] = [];
  const tick = async ({
    source = sql,
    beforeLaunch,
    beforeAdmission,
    afterAdmission,
  }: {
    source?: Sql;
    beforeLaunch?: () => Promise<void>;
    beforeAdmission?: () => Promise<void>;
    afterAdmission?: () => void;
  } = {}) => {
    const owners: string[] = [];
    const instance = createServerRoutineScheduler({
      sql: source,
      control: {
        ...control,
        async admitModalLaunch(...args) {
          await beforeAdmission?.();
          const receipt = await control.admitModalLaunch(...args);
          afterAdmission?.();
          return receipt;
        },
      },
      data,
      providers: { resolve: async () => boat.provider },
      templates: {
        ...templates,
        async command(owner, operation, input, runtime) {
          launches.push(input);
          owners.push(owner.userId);
          await beforeLaunch?.();
          return templates.command(owner, operation, input, runtime);
        },
      },
    });
    // Existing terminal-state cases explicitly drain; tick itself only admits work.
    await instance.tick();
    await instance.drain();
    for (const owner of owners) expect(owner).toBe(people.owner);
  };
  const routine = (
    await service.command(actor, "create", {
      org: people.org,
      scope,
      name: "Daily",
      templateId,
      templateRevision: 1,
      prompt: "Inspect\nexact bytes",
      intervalHours: 1,
      maxRunsPerDay: 24,
      ttlSeconds: 600,
    })
  ).item as Routine;
  // These cases exercise elapsed intervals; calendar conversion can otherwise add a slot across a minute boundary.
  const due = async (hours = 0) =>
    db.query(
      "update routines set status='enabled',cron=null,next_due_at=now()-($2*interval '1 hour')-interval '1 second' where id=$1",
      [routine.id, hours],
    );
  const runs = async () =>
    (
      await db.query<{
        id: string;
        state: string;
        reason: string | null;
        sandbox_id: string | null;
        request_key: string;
        scheduled_due_at: Date;
        configuration_version: number;
        template_request_id: string | null;
        missed_intervals: number;
      }>("select * from routine_runs where routine_id=$1 order by created_at,id", [routine.id])
    ).rows;
  return {
    db,
    people,
    sql,
    actor,
    service,
    templates,
    boat,
    definition,
    revisionId: (template.revision as { id: string }).id,
    tick,
    launches,
    routine,
    due,
    runs,
    close: async () => {
      await db.exec("reset role; reset all; set search_path=public");
    },
  };
}

test("restart after a lost launch receipt and history write reconciles the original admission", async () => {
  const f = await fixture();
  try {
    await f.due();
    let fail = true;
    const crashing: Sql = {
      ...f.sql,
      transaction: (work) =>
        f.sql.transaction!((tx) =>
          work({
            query: (s, p) => {
              if (fail && s.includes("update public.routine_runs set state=")) {
                fail = false;
                throw Error("lost database connection");
              }
              return tx.query(s, p);
            },
          }),
        ),
    };
    await f.tick({
      source: crashing,
      afterAdmission() {
        throw Error("launch receipt lost after commit");
      },
    });
    expect((await f.runs())[0]).toMatchObject({ state: "admitted" });
    const key = (await f.runs())[0]!.request_key;
    const claims = await f.db.query<{ id: string; sandbox_id: string }>(
      "select id,sandbox_id from template_launch_requests where client_key=$1 and state='succeeded'",
      [key],
    );
    expect(claims.rows).toHaveLength(1);
    const claim = claims.rows[0]!;
    await f.db.query("update routine_runs set lease_until=now()-interval '1 second' where routine_id=$1", [
      f.routine.id,
    ]);
    await f.tick();
    expect((await f.runs())[0]).toMatchObject({ state: "reconciling", request_key: key });
    await f.db.query(
      `insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,input_hash,input_enc,conversation_id)
       select s.id,j.id,s.credential_id,s.owner_id,s.org_id,1,1,'fixture','fixture','first-conversation'
       from jobs j join sandboxes s on s.id=j.sandbox_id where j.kind='launch_initial_turn'`,
    );
    await f.db.query("update routine_runs set lease_until='-infinity' where routine_id=$1", [f.routine.id]);
    await f.tick();
    const turn = (await f.db.query<{ id: string }>("select id from jobs where kind='launch_initial_turn'")).rows[0]!;
    expect(await f.runs()).toMatchObject([
      {
        state: "succeeded",
        prompt_id: turn.id,
        request_key: key,
        template_request_id: claim.id,
        sandbox_id: claim.sandbox_id,
      },
    ]);
    expect((await f.db.query("select sandbox_id from jobs where kind='launch'")).rows).toEqual([
      { sandbox_id: claim.sandbox_id },
    ]);
    expect(f.launches).toHaveLength(1);
    expect(f.boat.forks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("daily cap includes failures, skipped ticks do not reset failures, and three refused launches pause safely", async () => {
  const f = await fixture();
  try {
    const beforeAdmission = async () => {
      throw new LaunchError("start_failed", "Routine admission refused.", {
        cause: new TemplateLaunchRefusal("secret_version_changed", "Check the binding."),
      });
    };
    await f.db.query("update routines set max_runs_per_day=1 where id=$1", [f.routine.id]);
    await f.due();
    await f.tick({ beforeAdmission });
    expect((await f.runs())[0]).toMatchObject({
      state: "failed",
      reason: "launch_failed",
      launch_refusal: "secret_version_changed",
    });
    await f.due();
    await f.tick({ beforeAdmission });
    expect((await f.runs()).at(-1)).toMatchObject({ state: "skipped", reason: "daily_limit_reached" });
    expect(
      (
        await f.db.query<{ consecutive_failures: number }>("select consecutive_failures from routines where id=$1", [
          f.routine.id,
        ])
      ).rows[0]!.consecutive_failures,
    ).toBe(1);
    await f.db.query("update routines set max_runs_per_day=24 where id=$1", [f.routine.id]);
    for (let i = 0; i < 2; i++) {
      await f.due();
      await f.tick({ beforeAdmission });
    }
    expect(
      (
        await f.db.query("select status,consecutive_failures,pause_reason,next_due_at from routines where id=$1", [
          f.routine.id,
        ])
      ).rows[0],
    ).toEqual({
      status: "paused",
      consecutive_failures: 3,
      pause_reason: "repeated_launch_failures",
      next_due_at: null,
    });
    expect((await f.db.query("select state from template_launch_requests")).rows).toEqual([
      { state: "failed" },
      { state: "failed" },
      { state: "failed" },
    ]);
    expect(f.boat.forks).toHaveLength(0);
    expect(JSON.stringify(await f.runs())).not.toContain("secret raw");
  } finally {
    await f.close();
  }
});

test("removed owners cannot execute newly due occurrences", async () => {
  const f = await fixture();
  try {
    await f.db.query("delete from members where org_id=$1 and user_id=$2", [f.people.org, f.people.owner]);
    await f.due();
    await f.tick();
    expect((await f.runs())[0]).toMatchObject({ state: "failed", reason: "owner_authorization_changed" });
    expect(f.launches).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("an org routine loses launch authority if its owner is demoted after scheduler preflight", async () => {
  const f = await fixture("org");
  try {
    await f.due();
    await f.tick({
      async beforeLaunch() {
        await f.db.query("update members set role='member' where org_id=$1 and user_id=$2", [
          f.people.org,
          f.people.owner,
        ]);
      },
    });
    const run = (await f.runs())[0]!;
    expect(run).toMatchObject({ state: "reconciling", reason: "launch_uncertain" });
    expect((await f.db.query("select state,client_key from template_launch_requests")).rows).toEqual([
      { state: "claimed", client_key: run.request_key },
    ]);
    await f.db.query("update routine_runs set lease_until='-infinity' where id=$1", [run.id]);
    await f.tick();
    expect(await f.runs()).toMatchObject([{ id: run.id, state: "failed", reason: "owner_authorization_changed" }]);
    expect(f.launches).toHaveLength(1);
    expect((await f.db.query("select id from sandboxes")).rows).toEqual([]);
    expect((await f.db.query("select id from jobs where kind='launch'")).rows).toEqual([]);
    expect(f.boat.forks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("an expired occurrence lease stops reservation and recovery reuses the same template claim", async () => {
  const f = await fixture();
  try {
    await f.due();
    await f.tick({
      async beforeAdmission() {
        await f.db.query("update routine_runs set lease_until='-infinity' where routine_id=$1", [f.routine.id]);
      },
    });
    const run = (await f.runs())[0]!;
    expect(run).toMatchObject({ state: "reconciling", reason: "launch_uncertain" });
    expect((await f.db.query("select id from sandboxes")).rows).toEqual([]);
    const claim = (
      await f.db.query<{ id: string; sandbox_id: string }>(
        "select id,sandbox_id from template_launch_requests where state='claimed' and client_key=$1",
        [run.request_key],
      )
    ).rows[0]!;
    expect(run.template_request_id).toBe(claim.id);
    await f.db.query("update routine_runs set lease_until='-infinity' where id=$1", [run.id]);
    await f.tick();
    expect(f.launches).toHaveLength(2);
    expect(f.launches[1]).toEqual(f.launches[0]);
    expect((await f.db.query("select id,sandbox_id,state from template_launch_requests")).rows).toEqual([
      { ...claim, state: "succeeded" },
    ]);
    expect((await f.db.query("select sandbox_id from jobs where kind='launch'")).rows).toEqual([
      { sandbox_id: claim.sandbox_id },
    ]);
    expect(f.boat.forks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

// Pre-template-claim crashes differ from lost post-allocation publication: recover the frozen input.
test("restart after occurrence admission launches the frozen snapshot with the original key", async () => {
  const f = await fixture();
  try {
    await f.due();
    let fail = true;
    const crashing: Sql = {
      ...f.sql,
      transaction: async (work) => {
        const result = await f.sql.transaction!(work);
        if (fail && result && typeof result === "object" && "request_key" in result) {
          fail = false;
          throw Error("connection lost after commit");
        }
        return result;
      },
    };
    await expect(f.tick({ source: crashing })).rejects.toThrow("connection lost after commit");
    expect(f.launches).toHaveLength(0);
    const occurrence = (await f.runs())[0]!;
    await f.templates.command(f.actor, "publish", {
      org: f.people.org,
      id: f.routine.templateId,
      expectedRevision: 1,
      definition: { ...f.definition, model: "gpt-5.4-mini" },
    });
    await f.db.query(
      "update routines set template_revision=2,prompt='Edited later',ttl_seconds=900,version=version+1 where id=$1",
      [f.routine.id],
    );
    await f.db.query("update routine_runs set lease_until=now()-interval '1 second' where routine_id=$1", [
      f.routine.id,
    ]);
    await f.tick();
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]).toEqual({
      org: f.people.org,
      id: f.routine.templateId,
      revision: 1,
      requestKey: occurrence.request_key,
      prompt: "Inspect\nexact bytes",
      ttlSeconds: 600,
    });
    expect(await f.runs()).toMatchObject([
      {
        id: occurrence.id,
        state: "reconciling",
        request_key: occurrence.request_key,
        scheduled_due_at: occurrence.scheduled_due_at,
        configuration_version: occurrence.configuration_version,
      },
    ]);
    expect((await f.db.query("select revision_id,manifest from template_launch_requests")).rows).toMatchObject([
      {
        revision_id: f.revisionId,
        manifest: {
          actorId: f.people.owner,
          templateId: f.routine.templateId,
          revision: 1,
          revisionId: f.revisionId,
          requestKey: occurrence.request_key,
          definition: { model: f.definition.model },
        },
      },
    ]);
    expect(f.boat.forks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("run input snapshots and sandbox links stay outside JWT history grants", async () => {
  const f = await fixture();
  try {
    await f.due();
    await f.tick();
    await f.db.query("select set_config('request.jwt.claim.sub',$1,false)", [f.people.admin]);
    await f.db.exec("set role authenticated");
    expect((await f.db.query("select id from routine_runs")).rows).toEqual([]);
    await expect(f.db.query("select * from routine_run_inputs")).rejects.toThrow("permission denied");
    await f.db.exec("reset role");
    await f.db.query("select set_config('request.jwt.claim.sub',$1,false)", [f.people.owner]);
    await f.db.exec("set role authenticated");
    expect((await f.db.query("select id,state from routine_runs")).rows).toHaveLength(1);
    await expect(f.db.query("select sandbox_id from routine_runs")).rejects.toThrow("permission denied");
    await expect(f.db.query("update routine_runs set state='failed'")).rejects.toThrow("permission denied");
    await f.db.exec("reset role");
  } finally {
    await f.close();
  }
});

test("calendar admission counts missed occurrences once and pauses unavailable schedules without compute", async () => {
  const f = await fixture();
  try {
    await f.db.query(
      "update routines set cron='0 * * * *',timezone='UTC',interval_hours=null,status='enabled',next_due_at=date_trunc('hour',now())-interval '2000 hours' where id=$1",
      [f.routine.id],
    );
    await f.tick();
    expect(f.boat.forks).toHaveLength(0);
    // The run's created_at and the scheduler's clock come from the same transaction.
    const row = (
      await f.db.query<{ next_due_at: Date; expected: Date }>(
        `select r.next_due_at,date_trunc('hour',run.created_at,'UTC')+interval '1 hour' as expected
         from routines r join routine_runs run on run.routine_id=r.id where r.id=$1`,
        [f.routine.id],
      )
    ).rows[0]!;
    expect(row.next_due_at).toEqual(row.expected);
    const run = (
      await f.db.query<{ missed_intervals: number; missed_count_capped: boolean }>(
        "select missed_intervals,missed_count_capped from routine_runs where routine_id=$1",
        [f.routine.id],
      )
    ).rows[0];
    expect(run).toEqual({ missed_intervals: 1000, missed_count_capped: true });
    await f.db.query("update routines set timezone='Invalid/Zone',next_due_at=now()-interval '1 second' where id=$1", [
      f.routine.id,
    ]);
    await f.tick();
    expect(f.boat.forks).toHaveLength(0);
    expect((await f.runs()).at(-1)).toMatchObject({ state: "skipped", reason: "schedule_unavailable" });
    expect(
      (await f.db.query("select status,next_due_at,pause_reason from routines where id=$1", [f.routine.id])).rows[0],
    ).toEqual({ status: "paused", next_due_at: null, pause_reason: "schedule_unavailable" });
  } finally {
    await f.close();
  }
});

test("stalled launch and observation retain their slots without blocking healthy provider admission", async () => {
  const f = await fixture();
  await f.due();
  await f.tick();
  await f.db.query(
    "update routine_runs set state='succeeded',task_state='running',prompt_id='existing-turn',task_checked_at=null where routine_id=$1",
    [f.routine.id],
  );
  const definition = (
    await f.db.query<{ definition: Record<string, unknown> }>(
      "select definition from launch_template_revisions where template_id=$1",
      [f.routine.templateId],
    )
  ).rows[0]!.definition;
  const secondTemplate = (
    await f.templates.command(f.actor, "create", {
      org: f.people.org,
      scope: "personal",
      name: "Healthy",
      definition: {
        goldenId: definition.goldenId,
        provider: "boat",
        harness: "codex",
        model: "gpt-5.4",
        reasoningEffort: "high",
        variables: [],
        connections: [],
      },
    })
  ).item as { id: string };
  await f.db.query(
    "insert into launch_template_revisions(template_id,revision,definition,digest,created_by) select template_id,2,jsonb_set(definition,'{provider}','\"modal\"'),digest,created_by from launch_template_revisions where template_id=$1",
    [secondTemplate.id],
  );
  for (const [name, templateId] of [
    ["Blocked", f.routine.templateId],
    ["Healthy", secondTemplate.id],
  ]) {
    const routine = (
      await f.service.command(f.actor, "create", {
        org: f.people.org,
        scope: "personal",
        name,
        templateId,
        templateRevision: templateId === secondTemplate.id ? 2 : 1,
        prompt: "Inspect",
        intervalHours: 1,
        maxRunsPerDay: 24,
        ttlSeconds: 600,
      })
    ).item as Routine;
    await f.db.query("update routines set status='enabled',next_due_at=now()-interval '1 second' where id=$1", [
      routine.id,
    ]);
  }
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const launches: string[] = [];
  let observations = 0;
  const instance = scheduler(f.sql, {
    launch: async (_actor, input) => {
      launches.push(input.id as string);
      if (input.id === f.routine.templateId) await pending;
      return {};
    },
    observe: async () => {
      observations++;
      await pending;
      return "finished";
    },
  });
  await instance.tick();
  expect(launches).toContain(secondTemplate.id);
  expect(launches).toContain(f.routine.templateId);
  expect(observations).toBe(1);
  await f.db.query("update routine_runs set lease_until=now()-interval '1 second' where state='admitted'");
  await instance.tick();
  expect(launches.filter((id) => id === f.routine.templateId)).toHaveLength(1);
  instance.stop();
  release();
  await instance.drain();
  expect((await f.runs())[0]).toMatchObject({ state: "succeeded" });
});

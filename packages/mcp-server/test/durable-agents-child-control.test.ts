import { expect, test } from "bun:test";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService, type ProviderRegistry } from "@armada/core/server";
import { createSqlData } from "../src/data.ts";
import { childKey } from "../src/durable-agents-children.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import { hash, token } from "../src/durable-agents-store.ts";
import { enqueueLaunch } from "../src/jobs/launch.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { RuntimeCheckpointRejected } from "../src/runtime-checkpoint.ts";
import type { ToolContext } from "../src/tools.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat, harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
const NOW = new Date("2026-12-01T12:00:00.000Z");
const FOUR_HOURS = 4 * 3600 * 1000;

async function children(hold?: Promise<void>) {
  const fixture = await seeded();
  const { db, people, sharedGoldenId } = fixture;
  let queries = 0;
  const sql = bunLikeSql(db, () => {
    queries++;
  });
  const key = ENCRYPTION_KEY;
  const { auth } = await harness({}, fixture);
  const boat = fakeBoat();
  const jobs = createJobsStore(sql, key);
  const providers: ProviderRegistry = { resolve: async () => boat.provider };
  let checkpoints = 0;
  const unboundedStops: Request[] = [];
  const runtimeStopCheckpoint = (async () => {
    checkpoints++;
    await hold;
    throw new RuntimeCheckpointRejected();
  }) as unknown as NonNullable<ToolContext["runtimeStopCheckpoint"]>;
  const route = durableRoutes({
    dockerEnabled: false,
    sql,
    jobs,
    config: { encryptionKey: key },
    templates: createTemplateService(sql, key),
    handlerOptions: { authStore: auth, supabase: { supabaseUrl: "https://example.com", anonKey: "anon" } },
    control: {
      store: createSqlVaultStore(sql),
      encryptionKey: key,
      data: createSqlData(sql),
      providers,
      runtimeStopCheckpoint,
      configureStopRequest: (request) => unboundedStops.push(request),
      now: () => NOW,
    },
  });
  const templateId = crypto.randomUUID();
  await db.query(
    `with template as (
       insert into launch_templates(id,org_id,owner_id,scope,name) values($1,$2,$3,'personal','child') returning id
     ) insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
       select id,1,'{}',$4,$3 from template`,
    [templateId, people.org, people.owner, hash(templateId)],
  );
  const parent = async (status = "running") => {
    const actor = { id: crypto.randomUUID(), orgId: people.org, ownerId: people.owner };
    await db.query(
      `insert into durable_agents(id,org_id,owner_id,external_ref,provider,entrypoint,volume_name,actor_token_hash,allowed_child_templates,status)
       values($1,$2,$3,$7,'modal','["actor"]',$7,$4,array[$5::uuid],$6)`,
      [actor.id, actor.orgId, actor.ownerId, hash(token(key, actor, 0)), templateId, status, `parent-${actor.id}`],
    );
    return { ...actor, bearer: token(key, actor, 0) };
  };
  const sandbox = async (owner?: { id: string; orgId: string; ownerId: string }, status = "running") => {
    const native = await boat.provider.fork({ from: "snapshot" } as never);
    const id = crypto.randomUUID();
    await db.query(
      `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status,boat_runtime,stopped_at,stop_requested_at,deleted_at)
       values($1,'boat',$2,$3,$4,$5,'codex',$6::sandbox_status,true,case when $6::sandbox_status in ('stopped','deleted') then now() end,case when $6::sandbox_status in ('stopped','deleted') then now() end,case when $6::sandbox_status='deleted' then now() end)`,
      [id, native.id, sharedGoldenId, people.org, people.owner, status],
    );
    if (owner)
      await db.query(
        `insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,golden_operation_fence_id,sandbox_id,state)
         select $1,$2,$3,$4,template_id,id,'{}',gen_random_uuid(),$5,'succeeded' from launch_template_revisions where template_id=$6`,
        [people.org, people.owner, childKey(key, owner, id), hash(id), id, templateId],
      );
    return { id, native: native.id };
  };
  const request = (bearer: string, id: string, stop = false) =>
    new Request(`${PUBLIC_URL}/api/v1/actors/self/children/${id}${stop ? "/stop" : ""}`, {
      method: stop ? "POST" : "GET",
      headers: { authorization: `Bearer ${bearer}` },
    });
  const call = (bearer: string, id: string, stop = false, sent = request(bearer, id, stop)) =>
    route(sent).then(async (response) => ({ status: response!.status, body: await response!.json() }));
  const stopJobs = async (id: string) =>
    (await db.query("select id from jobs where sandbox_id=$1 and kind like '%stop%'", [id])).rows.length;
  const row = async (id: string) =>
    (
      await db.query<{ status: string; stop_requested: boolean }>(
        "select status, stop_requested_at is not null as stop_requested from sandboxes where id=$1",
        [id],
      )
    ).rows[0];
  return {
    db,
    jobs,
    boat,
    parent,
    sandbox,
    request,
    call,
    stopJobs,
    row,
    unboundedStops,
    queries: () => queries,
    checkpoints: () => checkpoints,
  };
}

test("a parent reads its child's model provider wait, and null while the child works", async () => {
  const { boat, parent, sandbox, call, queries } = await children();
  const actor = await parent();
  const child = await sandbox(actor);
  const receipt = await boat.provider.prompt({ sandboxId: child.native, harness: "codex", text: "work" } as never);
  const working = await call(actor.bearer, child.id);
  expect(working).toEqual({ status: 200, body: { sandboxId: child.id, status: "running", rateLimit: null } });
  boat.sandbox(child.native).events.push({
    id: "wait",
    at: NOW.getTime() - 1000,
    promptId: receipt.promptId,
    kind: "other",
    type: "armada/modelRateLimit",
    data: { retryCount: 3, delayMs: FOUR_HOURS, totalWaitMs: FOUR_HOURS },
  } as never);
  const before = queries();
  const waiting = await call(actor.bearer, child.id);
  console.info(`selfReadChild SQL queries: ${queries() - before}`);
  expect(waiting.status).toBe(200);
  expect(ops.selfReadChild.output.parse(waiting.body)).toEqual({
    sandboxId: child.id,
    status: "running",
    rateLimit: {
      retryCount: 3,
      delayMs: FOUR_HOURS,
      totalWaitMs: FOUR_HOURS,
      retryAt: NOW.getTime() - 1000 + FOUR_HOURS,
      waiting: true,
      message: expect.stringContaining("Rate limited by the model provider"),
    },
  });
  expect(JSON.stringify(waiting.body)).not.toContain("work");
});

test("stopping a live child twice succeeds twice with one stop", async () => {
  const { parent, sandbox, call, stopJobs, row, checkpoints } = await children();
  const actor = await parent();
  const child = await sandbox(actor, "ready");
  const first = await call(actor.bearer, child.id, true);
  expect(first).toEqual({ status: 200, body: { sandboxId: child.id, status: "stopping" } });
  expect(ops.selfStopChild.output.parse(first.body)).toEqual({ sandboxId: child.id, status: "stopping" });
  expect(await call(actor.bearer, child.id, true)).toEqual(first);
  expect(await stopJobs(child.id)).toBe(1);
  expect(checkpoints()).toBe(1);
  expect(await row(child.id)).toEqual({ status: "stopping", stop_requested: true });
});

test("an already stopped child stops as stopped; a deleted child is absent", async () => {
  const { parent, sandbox, call, stopJobs } = await children();
  const actor = await parent();
  const stopped = await sandbox(actor, "stopped");
  expect(await call(actor.bearer, stopped.id, true)).toEqual({
    status: 200,
    body: { sandboxId: stopped.id, status: "stopped" },
  });
  expect(await stopJobs(stopped.id)).toBe(0);
  const deleted = await sandbox(actor, "deleted");
  for (const stop of [false, true]) {
    const response = await call(actor.bearer, deleted.id, stop);
    expect(response).toMatchObject({ status: 410, body: { error: { code: "absent" } } });
  }
  expect(ops.selfReadChild.errors).toContain("absent");
});

test("another actor's child, an ordinary sandbox and an unknown ID are the same 404, and nothing stops", async () => {
  const { parent, sandbox, call, stopJobs, row } = await children();
  const actor = await parent();
  const other = await parent();
  const othersChild = await sandbox(other, "ready");
  const ordinary = await sandbox(undefined, "ready");
  const targets = [othersChild.id, ordinary.id, crypto.randomUUID(), "not-a-uuid"];
  const responses = [];
  for (const id of targets) for (const stop of [false, true]) responses.push(await call(actor.bearer, id, stop));
  for (const response of responses)
    expect(response).toEqual({ status: 404, body: { error: { code: "not_found", message: "Child not found." } } });
  for (const id of [othersChild.id, ordinary.id]) {
    expect(await stopJobs(id)).toBe(0);
    expect(await row(id)).toEqual({ status: "ready", stop_requested: false });
  }
});

test("an archived parent or a stale generation token is refused like a launch", async () => {
  const { db, parent, sandbox, call, stopJobs } = await children();
  const actor = await parent();
  const child = await sandbox(actor, "ready");
  const stale = token(ENCRYPTION_KEY, actor, 1);
  await db.query("update durable_agents set actor_token_hash=$2 where id=$1", [actor.id, hash(stale)]);
  for (const stop of [false, true])
    expect(await call(actor.bearer, child.id, stop)).toMatchObject({
      status: 401,
      body: { error: { code: "unauthorized" } },
    });
  await db.query("update durable_agents set status='archived' where id=$1", [actor.id]);
  for (const stop of [false, true])
    expect(await call(stale, child.id, stop)).toMatchObject({ status: 401, body: { error: { code: "unauthorized" } } });
  expect(await stopJobs(child.id)).toBe(0);
});

test("a stop during the child's start is recorded on the launch, leaving no orphan machine", async () => {
  const { db, jobs, parent, sandbox, call, row } = await children();
  const actor = await parent();
  const child = await sandbox(actor, "starting");
  const { rows } = await db.query<{ generation: number }>(
    "select lifecycle_generation::int as generation from sandboxes where id=$1",
    [child.id],
  );
  await enqueueLaunch(
    jobs,
    child.id,
    rows[0]!.generation,
    `launch:${child.id}`,
    { boat: true },
    {
      orgId: actor.orgId,
      maxAttempts: 3,
      deadline: new Date(NOW.getTime() + FOUR_HOURS),
      request: { ownerId: actor.ownerId, digest: hash(child.id) },
    },
  );
  expect(await call(actor.bearer, child.id, true)).toEqual({
    status: 200,
    body: { sandboxId: child.id, status: "stopping" },
  });
  expect(await row(child.id)).toEqual({ status: "starting", stop_requested: true });
});

test("a slow child stop lifts the response idle timeout before it waits, as the sandbox stop does", async () => {
  let release!: () => void;
  const { parent, sandbox, request, call, unboundedStops, checkpoints } = await children(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const actor = await parent();
  const child = await sandbox(actor, "ready");
  const sent = request(actor.bearer, child.id, true);
  const pending = call(actor.bearer, child.id, true, sent);
  while (!checkpoints()) await Promise.resolve();
  expect(unboundedStops).toEqual([sent]);
  release();
  expect(await pending).toEqual({ status: 200, body: { sandboxId: child.id, status: "stopping" } });
  await call(actor.bearer, child.id);
  expect(unboundedStops).toEqual([sent]);
});

test("concurrent stops of one child all succeed with one stop", async () => {
  const { parent, sandbox, call, stopJobs } = await children();
  const actor = await parent();
  const child = await sandbox(actor, "ready");
  const responses = await Promise.all([1, 2, 3].map(() => call(actor.bearer, child.id, true)));
  for (const response of responses)
    expect(response).toEqual({ status: 200, body: { sandboxId: child.id, status: "stopping" } });
  expect(await stopJobs(child.id)).toBe(1);
});

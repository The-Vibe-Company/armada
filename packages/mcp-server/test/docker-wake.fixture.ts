import { expect } from "bun:test";
import { createSqlVaultStore, type Sql } from "@armada/core/server";
import { createDockerHostStore } from "../src/docker-host-store.ts";
import { durableWorkers } from "../src/durable-agents-jobs.ts";
import { durableStore, hash } from "../src/durable-agents-store.ts";
import { DURABLE_WAKE, type Job, type JobResult } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { createModalIntegration } from "../src/modal-integration.ts";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeMcp } from "../src/runtime-mcp.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL, type seedDatabase } from "./support.ts";

type RuntimeCall = Parameters<typeof durableWorkers>[0]["runtimeCommands"]["call"];
export async function dockerWakeFixture(
  { db, people }: Awaited<ReturnType<typeof seedDatabase>>,
  now = () => Date.UTC(2099, 0, 1),
) {
  const sql = bunLikeSql(db);
  const key = ENCRYPTION_KEY;
  const config = { encryptionKey: key, publicUrl: PUBLIC_URL };
  const jobs = createJobsStore(sql, key);
  const store = durableStore(sql, key, jobs);
  const hosts = createDockerHostStore(sql, key);
  const { org: orgId, owner: ownerId } = people;
  const { registrationToken } = await hosts.issueRegistration({ orgId, userId: people.admin });
  const installationId = crypto.randomUUID();
  const { hostId, hostToken } = await hosts.exchangeRegistration(registrationToken, installationId);
  await db.query(
    `update docker_hosts set last_seen_at=now(),supports_durable_volume=true,
      machine_cpus=4,machine_memory_bytes=17179869184,max_sandboxes=1 where id=$1`,
    [hostId],
  );
  const templateId = crypto.randomUUID();
  const definition = { provider: "docker", hostId, harness: "codex" };
  await db.query(
    `insert into launch_templates(id,org_id,owner_id,scope,name,current_revision)
     values($1,$2,$3,'personal','actor',1)`,
    [templateId, orgId, ownerId],
  );
  await db.query(
    `insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
     values($1,1,$2,$3,$4)`,
    [templateId, JSON.stringify(definition), hash(templateId), ownerId],
  );
  const actor = await store.transaction((tx) =>
    store.create(tx, { id: crypto.randomUUID(), orgId }, ownerId, {
      provider: "docker",
      templateId,
      externalRef: "actor",
      entrypoint: ["/opt/actor"],
      stateDir: "/data/actor",
      idleTimeoutSeconds: 45,
      allowedChildTemplates: [],
      orgSubscriptionAccess: false,
      modelAccountIds: [],
    }),
  );
  const read = async () => (await store.read(sql, actor))!;
  const enqueue = (idempotencyKey: string = crypto.randomUUID()) =>
    store.transaction(async (tx) =>
      store.event(tx, (await store.read(tx, actor, true))!, idempotencyKey, "wake", null),
    );
  const worker = crypto.randomUUID();
  const claim = async () => {
    await db.query("update jobs set run_after='-infinity' where kind='durable_wake' and state='queued'");
    return (await jobs.claim(DURABLE_WAKE, worker, 30, 1))!;
  };
  const modal = createModalIntegration({ sql, vault: createSqlVaultStore(sql), ...config });
  const commands = createRuntimeCommands(createRuntimeEnrolments(sql, key), key);
  const runtimeMcp = createRuntimeMcp({ sql, key, origin: PUBLIC_URL, commands });
  const services = { sql, jobs, config, modal, runtimeMcp, runtimeCommands: commands };
  const run = (job: Job, dockerEnabled = true, call: RuntimeCall = commands.call) => {
    const workers = durableWorkers({ ...services, runtimeCommands: { call }, dockerEnabled }, now);
    return workers[DURABLE_WAKE].run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
      handoffGeneration: (handoff) => jobs.handoffGeneration(job, worker, handoff),
    });
  };
  const finish = async (job: Job, result: JobResult) => {
    expect(await jobs.complete(job, worker, result)).toBe(true);
    return result.status;
  };
  const step = async (dockerEnabled = true, call?: RuntimeCall) => {
    const job = await claim();
    return finish(job, await run(job, dockerEnabled, call));
  };
  return {
    db,
    sql,
    jobs,
    store,
    config,
    services,
    actor,
    hosts,
    hostId,
    installationId,
    hostToken,
    worker,
    read,
    enqueue,
    claim,
    run,
    finish,
    step,
  };
}

type Fixture = Pick<Awaited<ReturnType<typeof dockerWakeFixture>>, "store" | "actor">;

export async function withClock<T>(f: Fixture, at: string, work: (tx: Sql) => Promise<T>) {
  return f.store.transaction(async (tx) => {
    await tx.query("select set_config('test.clock',$1,true)", [at]);
    await tx.query(`create function public.clock_timestamp() returns timestamptz language sql
      as $$select current_setting('test.clock')::timestamptz$$`);
    await tx.query("set local search_path=public,pg_catalog");
    const result = await work(tx);
    await tx.query("drop function public.clock_timestamp()");
    return result;
  });
}

export function eventAt(f: Fixture, at: string, key: string) {
  return withClock(f, at, async (tx) => f.store.event(tx, (await f.store.read(tx, f.actor, true))!, key, "wake", null));
}

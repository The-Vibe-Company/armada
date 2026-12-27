import { expect, test } from "bun:test";
import { MODEL_CATALOG, officialSandboxImage, type Sql } from "@armada/core";
import { encryptSecret } from "@armada/core/server";
import { admitDockerCapacity } from "../src/docker-capacity.ts";
import { admitDockerDurableLaunch, type DockerDurableLaunchPayload } from "../src/docker-durable-admission.ts";
import { createDockerSandboxService } from "../src/docker-sandbox-service.ts";
import { type Actor, durableStore, hash } from "../src/durable-agents-store.ts";
import { createLaunchJob, enqueueLaunch } from "../src/jobs/launch.ts";
import {
  createJobsStore,
  dockerLaunchDispatchAllowed,
  JOBS_WAKE,
  recordDockerLaunchEvidence,
} from "../src/jobs/store.ts";
import { runtimeWakes, shareTransactionWakes } from "../src/wake-bus.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
const config = { encryptionKey: ENCRYPTION_KEY, publicUrl: PUBLIC_URL };
const now = () => Date.UTC(2099, 0, 1);
const { defaultModel, defaultReasoningEffort } = MODEL_CATALOG.codex;

async function fixture(snapshot = true) {
  const { db, people, openaiCredentialId } = await seeded();
  const sql = bunLikeSql(db);
  const jobs = createJobsStore(sql, ENCRYPTION_KEY);
  const store = durableStore(sql, ENCRYPTION_KEY, jobs);
  const { org: orgId, owner: ownerId, admin: issuer } = people;
  const hostId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const snapshotId = crypto.randomUUID();
  const templateId = crypto.randomUUID();
  const image = `sha256:${"a".repeat(64)}`;
  const binding = { key: "APP_DATA", secretId: crypto.randomUUID(), version: 1 };
  const variable = { key: "APP_MODE", variableId: crypto.randomUUID(), version: 1 };
  await db.query(
    `insert into docker_hosts(id,org_id,owner_id,registration_expires_at,installation_id,hash,last_seen_at,
      supports_durable_volume,machine_cpus,machine_memory_bytes,max_sandboxes)
     values($1,$2,$3,now(),$4,$5,now(),true,4,17179869184,1)`,
    [hostId, orgId, issuer, installationId, hash(hostId)],
  );
  if (snapshot)
    await db.query(
      `insert into docker_snapshots(id,org_id,owner_id,host_id,installation_id,name,visibility,config,request_hash,
        actor_epoch,issuer_epoch,generation,base_image,build_expires_at,status,image_id)
       values($1,$2,$3,$4,$5,'actor','private','{}',$6,1,1,gen_random_uuid(),$7,now(),'ready',$8)`,
      [snapshotId, orgId, ownerId, hostId, installationId, hash(snapshotId), officialSandboxImage(), image],
    );
  await db.query(
    `insert into application_secrets(id,org_id,owner_id,scope,name,value_enc)
     values($1,$2,$3,'personal',$4,$5)`,
    [binding.secretId, orgId, ownerId, binding.key, await encryptSecret("placeholder", ENCRYPTION_KEY)],
  );
  await db.query(
    `insert into readable_variables(id,org_id,owner_id,scope,name,value)
     values($1,$2,$3,'personal',$4,'test')`,
    [variable.variableId, orgId, ownerId, variable.key],
  );
  const definition = {
    provider: "docker",
    hostId,
    ...(snapshot && { snapshotId }),
    goldenId: null,
    goldenBinding: null,
    harness: "codex",
    model: defaultModel,
    reasoningEffort: defaultReasoningEffort,
    variables: snapshot ? [variable] : [],
    secrets: snapshot ? [binding] : [],
    connections: [],
    skills: [],
  };
  await db.query(
    `insert into launch_templates(id,org_id,owner_id,scope,name,current_revision)
     values($1,$2,$3,'personal','actor',1)`,
    [templateId, orgId, ownerId],
  );
  await db.query(
    `insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
     values($1,1,$2::jsonb,$3,$4)`,
    [templateId, JSON.stringify(definition), hash(templateId), ownerId],
  );
  const create = () =>
    store.transaction(async (tx) => {
      const scope = { id: crypto.randomUUID(), orgId };
      const actor = await store.create(tx, scope, ownerId, {
        provider: "docker",
        templateId,
        externalRef: scope.id,
        entrypoint: ["/opt/actor"],
        stateDir: "/data/actor",
        allowedChildTemplates: [],
        idleTimeoutSeconds: 45,
        orgSubscriptionAccess: snapshot,
        modelAccountIds: snapshot ? [openaiCredentialId] : [],
      });
      await store.set(tx, actor, "waking", null, 7);
      return (await store.read(tx, scope))!;
    });
  const actor = await create();
  const admit = (target: Actor = actor, wrap = (tx: Sql) => tx) =>
    store.transaction(async (tx) => {
      const current = (await store.read(tx, target, true))!;
      const local = wrap(tx);
      const { sandbox } = await admitDockerDurableLaunch(local, config, current, now);
      await store.set(local, current, "waking", sandbox.id);
      return sandbox;
    });
  const empty = async () => {
    const { rows } = await db.query(
      `select (select count(*)::int from sandboxes) as sandboxes,
         (select count(*)::int from docker_machine_bindings) as bindings,
         (select count(*)::int from jobs) as jobs,
         (select count(*)::int from durable_agent_sandboxes) as links`,
    );
    expect(rows[0]).toEqual({ sandboxes: 0, bindings: 0, jobs: 0, links: 0 });
    expect((await store.read(sql, actor))?.activeSandboxId).toBeNull();
  };
  const host = { hostId, installationId, snapshotId, image };
  return { db, sql, jobs, store, actor, create, admit, empty, host, binding, issuer, people };
}

test("a wake commits one private tainted sandbox, the exact Machine binding and an encrypted Docker launch", async () => {
  const f = await fixture();
  const { actor, db } = f;
  await db.query("update mcp_actor_epochs set epoch=9007199254740993 where user_id=$1", [actor.ownerId]);
  const { id } = await f.admit();
  const { rows } = await db.query(
    `select s.owner_id,s.access_owner_id,s.status,s.visibility,s.application_secret_tainted,s.stop_when_work_merged,
       s.credential_id,s.credential_version,s.conversation_ids,s.task_prompt_id,s.docker_snapshot_id,s.docker_image,
       s.effective_ttl_seconds,s.expires_at=s.created_at+interval '1 hour' as ttl,d.generation,
       j.request_owner_id,j.max_attempts,j.deadline_at,j.outcome,j.state,j.payload_enc is not null as encrypted
     from sandboxes s join docker_machine_bindings b on b.sandbox_id=s.id and b.machine_generation=s.lifecycle_generation
       and b.daemon_generation=s.docker_generation and b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
     join durable_agent_sandboxes d on d.sandbox_id=s.id and d.actor_id=$2 and d.org_id=s.org_id
     join jobs j on j.sandbox_id=s.id and j.org_id=s.org_id and j.generation=s.lifecycle_generation
     where s.id=$1 and s.lifecycle_generation=1`,
    [id, actor.id],
  );
  const issuerFence = `${f.issuer}:1`;
  expect(rows).toEqual([
    {
      owner_id: actor.ownerId,
      access_owner_id: actor.ownerId,
      status: "starting",
      visibility: "private",
      application_secret_tainted: true,
      stop_when_work_merged: false,
      credential_id: null,
      credential_version: null,
      conversation_ids: [],
      task_prompt_id: null,
      docker_snapshot_id: f.host.snapshotId,
      docker_image: f.host.image,
      effective_ttl_seconds: 3600,
      ttl: true,
      generation: 7,
      request_owner_id: actor.ownerId,
      max_attempts: 3,
      deadline_at: new Date(now() + 900_000),
      state: "queued",
      encrypted: true,
      outcome: { docker_actor_epoch: "9007199254740993", docker_issuer_fence: issuerFence },
    },
  ]);
  expect((await f.store.read(f.sql, actor))?.activeSandboxId).toBe(id);
  await expect(f.admit()).rejects.toMatchObject({ code: "unavailable" });
  const job = (await f.jobs.claim("launch", crypto.randomUUID(), 30, 1))!;
  const payload = job.payload as DockerDurableLaunchPayload;
  expect(Object.keys(payload).sort()).toEqual([
    "actorGeneration",
    "durableActor",
    "durableActorOrgSubscriptions",
    "durableActorSecretBindings",
    "host",
    "issuerFence",
    "orgId",
    "ownerId",
  ]);
  expect([payload.orgId, payload.ownerId, payload.actorGeneration, payload.issuerFence]).toEqual([
    actor.orgId,
    actor.ownerId,
    7,
    issuerFence,
  ]);
  expect(payload.host).toEqual(f.host);
  const { actorToken, ...runtime } = payload.durableActor;
  expect(hash(actorToken) === actor.tokenHash).toBe(true);
  expect(runtime).toEqual({
    actorId: actor.id,
    entrypoint: actor.entrypoint,
    stateDir: actor.stateDir,
    port: 8080,
    controlUrl: PUBLIC_URL,
    env: { APP_MODE: "test" },
  });
  expect(payload.durableActorSecretBindings).toEqual([f.binding]);
  expect(payload.durableActorOrgSubscriptions).toEqual({ enabled: true, accountIds: actor.modelAccountIds });
  const launch = createLaunchJob({ docker: async () => ({ status: "done" }) });
  const reply = await launch.run(job, {
    canDispatch: async () => true,
    signal: new AbortController().signal,
    handoffGeneration: async () => "1",
  });
  expect(reply.status).toBe("done");
  expect((await db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
});

test("a second wake cannot take a reserved slot before the first create reaches the mailbox", async () => {
  const f = await fixture(false);
  const second = await f.create();
  const { id } = await f.admit();
  await expect(f.admit(second)).rejects.toMatchObject({ code: "host_full" });
  await f.store.transaction(async (tx) => {
    await tx.query("select 1 from docker_hosts where id=$1 for update", [f.host.hostId]);
    await admitDockerCapacity(tx, f.host.hostId, id);
  });
  await f.db.query("update jobs set state='failed' where sandbox_id=$1", [id]);
  const reserved = await f.admit(second);
  const { rows } = await f.db.query("select docker_image,application_secret_tainted from sandboxes where id=$1", [
    reserved.id,
  ]);
  expect(rows[0]).toEqual({ docker_image: officialSandboxImage(), application_secret_tainted: true });
});

test.each([
  "insert into public.docker_machine_bindings",
  "insert into public.sandboxes",
  "insert into public.jobs",
  "update public.jobs set outcome",
  "pg_catalog.pg_notify",
  "update public.durable_agents set status",
])("the wake rolls back after %s without notifying the runner", async (step) => {
  const f = await fixture();
  let wakes = 0;
  const unsubscribe = runtimeWakes.subscribe(JOBS_WAKE, () => wakes++);
  const crash = new Error("interrupted");
  try {
    const interrupted = f.admit(f.actor, (tx) =>
      shareTransactionWakes(tx, {
        async query<T>(query: string, values?: unknown[]) {
          const result = await tx.query<T>(query, values);
          if (query.includes(step)) throw crash;
          return result;
        },
      }),
    );
    await expect(interrupted).rejects.toBe(crash);
    await f.empty();
    expect(wakes).toBe(0);
    await f.admit();
    expect(wakes).toBe(1);
  } finally {
    unsubscribe();
  }
});

test.each([
  ["delete from members where user_id=(select owner_id from durable_agents)", "not_found"],
  ["delete from members where user_id=(select owner_id from docker_hosts)", "not_found"],
  ["delete from mcp_actor_epochs where user_id=(select owner_id from docker_hosts)", "unavailable"],
  ["delete from mcp_actor_epochs where user_id=(select owner_id from durable_agents)", "unavailable"],
  ["update docker_hosts set supports_durable_volume=false", "invalid"],
  ["update docker_hosts set installation_id=gen_random_uuid()", "invalid"],
  ["update docker_hosts set draining_at=now()", "conflict"],
  ["update docker_hosts set last_seen_at='-infinity'", "not_found"],
  ["update docker_hosts set revoked_at=now()", "not_found"],
  ["update docker_hosts set disk_free_bytes=1", "conflict"],
  ["update docker_hosts set available_cpus=0,available_memory_bytes=0,max_sandboxes=null", "host_full"],
  ["update docker_snapshots set owner_id=(select owner_id from docker_hosts)", "not_found"],
  ["update docker_snapshots set status='failed',image_id=null", "not_found"],
  ["update launch_templates set status='deleted'", "not_found"],
  ["update readable_variables set version=2", "conflict"],
  ["update readable_variables set owner_id=(select owner_id from docker_hosts)", "conflict"],
  ["update application_secrets set version=2", "conflict"],
  ["update application_secrets set expires_at='-infinity'", "conflict"],
  ["update application_secrets set owner_id=(select owner_id from docker_hosts)", "conflict"],
  ["update credentials set status='revoked' where kind='openai'", "invalid"],
  ["update durable_agents set state_dir='/tmp/state'", "unavailable"],
])("fresh admission denies changed authority or placement after %s", async (change, code) => {
  const f = await fixture();
  await f.db.query("update members set role='admin' where user_id=$1", [f.people.member]);
  await f.db.query(change);
  await expect(f.admit()).rejects.toMatchObject({ code });
  await f.empty();
});

test.each(["generation", "accounts"])("the lifecycle insert rejects stale wake %s", async (field) => {
  const f = await fixture();
  if (field === "generation") await f.store.transaction((tx) => f.store.set(tx, f.actor, "waking", null, 8));
  else await f.store.transaction((tx) => f.store.updateAccounts(tx, f.actor, { orgSubscriptionAccess: false }));
  const stale = f.store.transaction((tx) => admitDockerDurableLaunch(tx, config, f.actor, now));
  await expect(stale).rejects.toMatchObject({ code: "conflict" });
  await f.empty();
});

test("ordinary launches and wakes respect each other's undispatched reservations until the deadline", async () => {
  const f = await fixture();
  const { ownerId, orgId } = f.actor;
  const service = createDockerSandboxService(f.sql);
  const ordinary = () =>
    service.reserve(
      { userId: ownerId, orgId },
      {
        hostId: f.host.hostId,
        image: officialSandboxImage(),
        requestId: crypto.randomUUID(),
        credentialId: f.actor.modelAccountIds[0]!,
        credentialVersion: 1,
      },
    );
  await f.admit();
  await expect(ordinary()).rejects.toMatchObject({ code: "host_full" });
  await f.db.query("update jobs set deadline_at='-infinity'");
  const { id } = await ordinary();
  const options = { orgId, maxAttempts: 1, deadline: new Date(now()), request: { ownerId, digest: hash(id) } };
  const job = await enqueueLaunch(f.jobs, id, 1, id, {}, options);
  await recordDockerLaunchEvidence(f.sql, job.id, { docker_actor_epoch: "1" });
  await expect(f.admit(await f.create())).rejects.toMatchObject({ code: "host_full" });
});

test.each(["owner", "admin"] as const)("a new %s epoch releases an undispatched wake slot", async (who) => {
  const f = await fixture();
  const second = await f.create();
  const { id } = await f.admit();
  await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1", [f.people[who]]);
  if (who === "owner") {
    const { rows } = await f.sql.query(`select ${dockerLaunchDispatchAllowed("$1", "1")} as allowed`, [id]);
    expect(rows[0]).toEqual({ allowed: false });
  }
  await f.admit(second);
});

test("a mailbox create takes over the same slot and keeps it across permission loss", async () => {
  const f = await fixture();
  const second = await f.create();
  await f.admit();
  await f.db.query(
    `insert into docker_host_jobs(request_id,host_id,input_enc,bound_sandbox_id,bound_actor_id,bound_actor_epoch,bound_operation)
     select docker_generation,docker_host_id,$1,id,owner_id,1,'create' from sandboxes`,
    [await encryptSecret("{}", ENCRYPTION_KEY)],
  );
  await f.db.query("update docker_hosts set max_sandboxes=2");
  await f.admit(second);
  await f.db.query("update mcp_actor_epochs set epoch=epoch+1");
  await f.db.query("update docker_hosts set max_sandboxes=1");
  await expect(f.admit(await f.create())).rejects.toMatchObject({ code: "host_full" });
});

test("ordinary Docker reservations still require a native credential and version", async () => {
  const f = await fixture();
  const owner = { orgId: f.actor.orgId, userId: f.actor.ownerId };
  const service = createDockerSandboxService(f.sql);
  const input = { hostId: f.host.hostId, image: officialSandboxImage(), requestId: crypto.randomUUID() };
  for (const fields of [{}, { credentialId: null, credentialVersion: null }, { durableActor: true }])
    await expect(service.reserve(owner, { ...input, ...fields } as never)).rejects.toThrow("Docker sandbox denied");
  await f.empty();
});

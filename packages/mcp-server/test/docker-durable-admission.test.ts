import { describe, expect, test } from "bun:test";
import { type DockerHostListResponse, MODEL_CATALOG, officialSandboxImage, type Sql } from "@armada/core";
import { decryptSecret, encryptSecret } from "@armada/core/server";
import { dockerMachineJobId } from "../../core/src/docker-host-job.ts";
import { type Api, type Executor, type State, type Store, tick } from "../../docker-host/src/daemon.ts";
import { httpApi } from "../../docker-host/src/host.ts";
import { admitDockerCapacity } from "../src/docker-capacity.ts";
import {
  admitDockerDurableLaunch,
  type DockerDurableLaunchPayload,
  dockerDurableRequest,
} from "../src/docker-durable-admission.ts";
import { createDockerDurableLaunch, inactiveDockerDurableLaunch } from "../src/docker-durable-launch.ts";
import { createDockerHostRoutes } from "../src/docker-host-routes.ts";
import {
  cancelDockerLaunchMailbox,
  createDockerHostStore,
  DockerHostDenied,
  pruneCompletedDockerHostJobs,
} from "../src/docker-host-store.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { createDockerSandboxService } from "../src/docker-sandbox-service.ts";
import { durableSource } from "../src/durable-agents-source.ts";
import { type Actor, durableStore, hash } from "../src/durable-agents-store.ts";
import { createLaunchJob, enqueueLaunch } from "../src/jobs/launch.ts";
import { createJobsRunner, type Job, type JobResult } from "../src/jobs/runner.ts";
import {
  createJobsStore,
  dockerLaunchDispatchAllowed,
  JOBS_WAKE,
  pruneCompletedJobs,
  recordDockerLaunchEvidence,
  recordResumeAuthority,
} from "../src/jobs/store.ts";
import { createLaunchResolver, resolveLaunchBinding } from "../src/machine-binding.ts";
import { retentionMaintenanceJob, seedRetentionMaintenance } from "../src/retention-maintenance.ts";
import { createRuntimeEnrolments, scopedRuntimeSql } from "../src/runtime-enrolment.ts";
import { failDockerStartup, recordDockerCleanupReceipt, transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { runtimeWakes, shareTransactionWakes } from "../src/wake-bus.ts";
import { runDockerStop } from "./docker-stop.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL, SECRETS } from "./support.ts";

const seeded = rowOnlyDatabase();
const config = { encryptionKey: ENCRYPTION_KEY, publicUrl: PUBLIC_URL };
const now = () => Date.UTC(2099, 0, 1);
const { defaultModel, defaultReasoningEffort } = MODEL_CATALOG.codex;

async function fixture(snapshot = true, generation = 7) {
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
      await store.set(tx, actor, "waking", null, generation);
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
  return { db, sql, jobs, store, actor, create, admit, empty, host, binding, issuer, people, openaiCredentialId };
}

async function capacityFixture(capacity = 1, snapshot = false, generation = 7) {
  const f = await fixture(snapshot, generation);
  const { hostId } = f.host;
  const { ownerId, orgId } = f.actor;
  const owner = { userId: ownerId, orgId };
  const issuer = { userId: f.issuer, orgId };
  const hosts = createDockerHostStore(f.sql, ENCRYPTION_KEY);
  const hostToken = hash(crypto.randomUUID());
  await f.db.query("update docker_hosts set max_sandboxes=$1,resource_policy_version=1,hash=$2", [
    capacity,
    hash(hostToken),
  ]);
  const running = async () => (await hosts.list(issuer)).find((h) => h.id === hostId)!.running;
  const ordinary = (userId = ownerId) =>
    f.store.transaction(async (tx) => {
      const { id } = await createDockerSandboxService(scopedRuntimeSql(tx)).reserve(
        { userId, orgId },
        {
          hostId,
          image: officialSandboxImage(),
          requestId: crypto.randomUUID(),
          credentialId: f.openaiCredentialId,
          credentialVersion: 1,
          ttlSeconds: 3600,
        },
      );
      const options = {
        orgId,
        maxAttempts: 1,
        deadline: new Date(now()),
        request: { ownerId: userId, digest: hash(id) },
      };
      const job = await enqueueLaunch(f.jobs, id, 1, id, {}, options, tx);
      await recordDockerLaunchEvidence(tx, job.id, { docker_actor_epoch: "1" });
      return { id };
    });
  const handoff = (sandboxId: string) =>
    hosts.submitMachineCreate(owner, {
      sandboxId,
      generation: 1,
      source: { kind: "image", ref: officialSandboxImage() },
      size: null,
      computeTtlSeconds: 3600,
    });
  const recheck = (id?: string) =>
    f.store.transaction(async (tx) => {
      await tx.query("select 1 from docker_hosts where id=$1 for update", [hostId]);
      await admitDockerCapacity(tx, hostId, id);
    });
  const poll = async (mailbox = hosts) => {
    const hostScope = [hostToken, f.host.installationId, "4.0.0", false, undefined, 1] as const;
    const telemetry = [undefined, undefined, [], undefined] as const;
    const features = [false, false, false, true, undefined] as const;
    const support = { supportsDurableVolume: true, createBootstrap: true };
    const reply = await mailbox.pollHost(...hostScope, ...telemetry, ...features, support);
    expect(reply.allocationBootstrap === undefined).toBe(true);
    return reply.job;
  };
  return { ...f, hosts, hostToken, issuer, running, ordinary, handoff, recheck, poll };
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
  const launch = createLaunchJob(
    createLaunchResolver(f.sql, f.jobs, { docker: { durable: async () => ({ status: "done" }) } }),
    { now },
  );
  const reply = await launch.run(job, {
    canDispatch: async () => true,
    signal: new AbortController().signal,
    handoffGeneration: async () => "1",
  });
  expect(reply.status).toBe("done");
  expect((await db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
});

test("a durable host launch cannot use the ordinary handler when its adapter or binding is missing", async () => {
  const f = await fixture();
  const { id } = await f.admit();
  const worker = crypto.randomUUID();
  const job = (await f.jobs.claim("launch", worker, 30, 1))!;
  const payload = job.payload as DockerDurableLaunchPayload;
  const resolve = (override = {}) => resolveLaunchBinding(f.sql, { ...job, payload: { ...payload, ...override } });
  expect(await resolve()).toMatchObject({
    sandboxId: id,
    generation: "1",
    actor: { id: f.actor.id, generation: 7 },
    placement: { hostId: f.host.hostId, installationId: f.host.installationId },
  });
  for (const change of [
    { orgId: crypto.randomUUID() },
    { ownerId: crypto.randomUUID() },
    { actorGeneration: 1 },
    { durableActor: { ...payload.durableActor, actorId: crypto.randomUUID() } },
    { host: { ...payload.host, installationId: crypto.randomUUID() } },
  ])
    expect(await resolve(change)).toBeUndefined();
  const unexpected = async () => {
    throw Error("wrong adapter");
  };
  const context = { signal: new AbortController().signal, canDispatch: unexpected, handoffGeneration: unexpected };
  const adapters = { docker: { ordinary: unexpected }, modal: { ordinary: unexpected } };
  const launch = createLaunchJob(createLaunchResolver(f.sql, f.jobs, adapters), { now });
  const retry = await launch.run(job, context);
  expect(retry).toEqual({ status: "retry", after: new Date(now() + 30_000) });
  expect(await f.jobs.complete(job, worker, retry)).toBe(true);
  expect((await f.db.query("select state,outcome from jobs where kind='launch'")).rows).toEqual([
    { state: "queued", outcome: job.outcome },
  ]);
  await f.db.query(`update jobs set run_after='-infinity',attempts=max_attempts,deadline_at='-infinity',
    outcome=outcome-'docker_issuer_fence' where kind='launch'`);
  const next = (await f.jobs.claim("launch", worker, 30, 1))!;
  expect(await f.jobs.inspect(next, worker)).toBe("reconcile");
  const exhausted = await launch.run(next, context);
  expect(exhausted).toEqual({ status: "retry", after: new Date(now() + 30_000) });
  await f.db.query("update jobs set outcome=$1 where kind='launch'", [job.outcome]);
  await f.db.query("delete from durable_agent_sandboxes where sandbox_id=$1", [id]);
  expect(await resolveLaunchBinding(f.sql, next)).toBeUndefined();
  expect(await f.jobs.complete(next, worker, exhausted)).toBe(true);
  expect((await f.db.query("select state,run_after,outcome from jobs where kind='launch'")).rows).toEqual([
    { state: "queued", run_after: new Date(now() + 30_000), outcome: job.outcome },
  ]);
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
  const f = await capacityFixture();
  await f.admit();
  await expect(f.ordinary()).rejects.toMatchObject({ code: "host_full" });
  await f.db.query("update jobs set deadline_at='-infinity'");
  expect(await f.running()).toBe(0);
  await f.ordinary();
  await expect(f.admit(await f.create())).rejects.toMatchObject({ code: "host_full" });
});

test.each([
  ["wake", "ordinary", "ordinary"],
  ["ordinary", "wake", "ordinary"],
  ["ordinary", "ordinary", "wake"],
  ["wake", "wake", "ordinary"],
  ["wake", "ordinary", "wake"],
  ["ordinary", "wake", "wake"],
] as const)("a two-slot host with pending %s and %s refuses a third %s", async (first, second, third) => {
  const f = await capacityFixture(2);
  const launch = { wake: async () => f.admit(await f.create()), ordinary: f.ordinary };
  await launch[first]();
  await launch[second]();
  await expect(launch[third]()).rejects.toMatchObject({ code: "host_full" });
  expect(await f.running()).toBe(2);
  expect((await f.db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
});

test("the host endpoints protect pending wakes from resource edits and capacity reductions", async () => {
  const f = await capacityFixture(2);
  const { orgId, userId } = f.issuer;
  const { hostId } = f.host;
  const route = createDockerHostRoutes(f.hosts, async () => ({
    ok: true,
    caller: { userId, orgs: [{ orgId, role: "admin" }], via: "supabase" },
  }));
  const post = async (path: string, fields: object) =>
    (await route(
      new Request(`https://armada.example/api/v1/docker/hosts/${path}`, {
        method: "POST",
        body: JSON.stringify({ org: orgId, ...fields }),
      }),
    ))!;
  await f.admit();
  await f.admit(await f.create());
  for (const patch of [{ maxSandboxes: 1 }, { cpus: 1 }, { memoryBytes: 2 * 1024 ** 3 }])
    expect((await post("limits", { hostId, ...patch })).status).toBe(409);
  const list = (await (await post("list", {})).json()) as DockerHostListResponse;
  expect(list.hosts[0]).toMatchObject({
    id: hostId,
    running: 2,
    resources: { capacity: 2, perSandbox: { cpus: 2, memoryBytes: 4 * 1024 ** 3 } },
  });
  expect((await post("limits", { hostId, maxSandboxes: 3 })).status).toBe(200);
  await f.db.query("update jobs set state='failed'");
  expect((await post("limits", { hostId, cpus: 1, memoryBytes: 2 * 1024 ** 3, maxSandboxes: 1 })).status).toBe(200);
});

test("automatic headroom and listing keep pending slots on their own host", async () => {
  const f = await capacityFixture();
  await f.admit();
  await f.db.query("update docker_hosts set available_cpus=0,available_memory_bytes=0");
  const reset = await f.hosts.setLimits(f.issuer, f.host.hostId, { auto: true });
  expect(reset.resources.capacity).toBe(1);
  const other = await f.hosts.issueRegistration(f.issuer);
  await f.hosts.exchangeRegistration(other.registrationToken, crypto.randomUUID());
  const hosts = await f.hosts.list(f.issuer);
  expect(hosts.find((h) => h.id === f.host.hostId)).toMatchObject({ running: 1, resources: { capacity: 1 } });
  expect(hosts.find((h) => h.id === other.hostId)?.running).toBe(0);
});

test("handoff and dispatch rechecks exclude only the candidate, including alongside an ordinary launch", async () => {
  const f = await capacityFixture(2);
  const wake = await f.admit();
  const ordinary = await f.ordinary();
  for (const id of [wake.id, ordinary.id]) {
    await f.recheck(id);
    expect(await f.running()).toBe(2);
    await expect(f.recheck()).rejects.toMatchObject({ code: "host_full" });
    await expect(f.recheck(crypto.randomUUID())).rejects.toMatchObject({ code: "host_full" });
    expect(await f.handoff(id)).toMatchObject({ kind: "pending" });
    await f.recheck(id);
    expect(await f.running()).toBe(2);
  }
  await f.db.query("update docker_hosts set max_sandboxes=1");
  await expect(f.recheck(wake.id)).rejects.toMatchObject({ code: "host_full" });
});

test.each([
  "update jobs set attempts=max_attempts",
  "update jobs set generation=generation+1",
  "update jobs set state='done'",
  "update sandboxes set stop_requested_at=now()",
  "update sandboxes set expires_at=now()-interval '1 hour'",
  "update durable_agents set generation=generation+1",
  "update durable_agents set active_sandbox_id=null",
  "delete from durable_agent_sandboxes",
  "update docker_hosts set installation_id=gen_random_uuid()",
])("the host releases an undispatched wake after %s", async (change) => {
  const f = await capacityFixture();
  await f.admit();
  expect(await f.running()).toBe(1);
  await f.db.query(change);
  expect(await f.running()).toBe(0);
  await f.recheck();
  await f.hosts.setLimits(f.issuer, f.host.hostId, { cpus: 1 });
});

async function finalAttempt(kind: "ordinary" | "wake", capacity = 1) {
  const f = await capacityFixture(capacity);
  const { id } = kind === "wake" ? await f.admit() : await f.ordinary(f.people.member);
  await f.db.query("update jobs set attempts=max_attempts-1");
  const worker = crypto.randomUUID();
  const job = (await f.jobs.claim("launch", worker, 30, 1))!;
  expect(job.sandbox_id).toBe(id);
  expect(job.attempts).toBe(job.max_attempts);
  expect(await f.running()).toBe(1);
  await f.db.query("update jobs set lease_until='-infinity'");
  expect(await f.jobs.inspect(job, worker)).toBe("lost");
  return { ...f, job, worker };
}

test.each(["ordinary", "wake"] as const)(
  "an expired final %s lease blocks another owner across renewal and unattempted retry snapshots",
  async (kind) => {
    const f = await finalAttempt(kind);
    const compete = kind === "wake" ? () => f.ordinary(f.people.member) : () => f.admit();
    await expect(compete()).rejects.toMatchObject({ code: "host_full" });
    expect(await f.running()).toBe(1);
    await expect(f.hosts.setLimits(f.issuer, f.host.hostId, { cpus: 1 })).rejects.toMatchObject({ code: "conflict" });

    await f.db.query("update jobs set lease_until='infinity'");
    expect(await f.jobs.inspect(f.job, f.worker)).toBe("dispatch");
    expect(await f.running()).toBe(1);
    const retry = { status: "retry", after: new Date(0) } as const;
    expect(await f.jobs.complete(f.job, f.worker, { ...retry, unattempted: true })).toBe(true);
    expect(await f.running()).toBe(1);
    expect((await f.db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
    const next = (await f.jobs.claim("launch", f.worker, 30, 1))!;
    expect(next.id).toBe(f.job.id);
    expect(await f.jobs.inspect(next, f.worker)).toBe("dispatch");
    expect(await f.jobs.complete(next, f.worker, retry)).toBe(true);
    expect(await f.running()).toBe(0);
    await compete();
    expect((await f.db.query("select distinct owner_id from sandboxes")).rows).toHaveLength(2);
  },
);

test("a pending wake with an expired final lease prevents lowering mixed capacity until its deadline", async () => {
  const f = await finalAttempt("wake", 2);
  const ordinary = await f.ordinary(f.people.member);
  await expect(f.hosts.setLimits(f.issuer, f.host.hostId, { maxSandboxes: 1 })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(await f.running()).toBe(2);
  await f.recheck(ordinary.id);
  await f.db.query("update jobs set deadline_at='-infinity' where id=$1", [f.job.id]);
  expect(await f.running()).toBe(1);
  await f.hosts.setLimits(f.issuer, f.host.hostId, { maxSandboxes: 1 });
});

test("lost launch authority releases an expired final lease even before the runner reclaims it", async () => {
  const f = await finalAttempt("wake");
  await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1", [f.actor.ownerId]);
  expect(await f.running()).toBe(0);
  await f.hosts.setLimits(f.issuer, f.host.hostId, { cpus: 1 });
});

test("the runner reclaims an expired final lease for reconciliation and frees the slot without dispatch", async () => {
  const f = await finalAttempt("ordinary");
  expect(await f.running()).toBe(1);
  let reclaimed: { attempts: number; dispatch: boolean; running: number | undefined } | undefined;
  const runner = createJobsRunner(
    f.jobs,
    {
      launch: {
        concurrency: 1,
        async run(job, context) {
          reclaimed = { attempts: job.attempts, dispatch: await context.canDispatch(), running: await f.running() };
          return { status: "fail", reason: "attempts_exhausted" };
        },
      },
    },
    undefined,
    () => () => {},
  );
  expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
  await runner.drain();
  expect(reclaimed).toEqual({ attempts: f.job.max_attempts + 1, dispatch: false, running: 0 });
  expect((await f.db.query("select state from jobs")).rows).toEqual([{ state: "failed" }]);
  expect(await f.running()).toBe(0);
  await f.admit();
});

test.each(["detach", "confirmed stop", "authenticated cleanup"])(
  "a cancelled durable create holds its slot through failure until %s",
  async (end) => {
    const f = await capacityFixture();
    const { id } = await f.admit();
    await f.handoff(id);
    const delivered = end === "authenticated cleanup" ? await f.poll() : undefined;
    await f.store.transaction(async (tx) => {
      const actor = (await f.store.read(tx, f.actor, true))!;
      expect(await failDockerStartup(tx, id, 1, "docker_host_retired", "Host retired")).toBe(true);
      await cancelDockerLaunchMailbox(tx, id, "1");
      await f.store.set(tx, actor, "archived", id, actor.generation + 1);
    });
    await f.db.query("update mcp_actor_epochs set epoch=epoch+1");
    expect((await f.db.query("select stopped_at,deleted_at from sandboxes")).rows).toEqual([
      { stopped_at: null, deleted_at: null },
    ]);
    expect(await f.running()).toBe(1);
    await expect(f.recheck()).rejects.toMatchObject({ code: "host_full" });
    await expect(f.hosts.setLimits(f.issuer, f.host.hostId, { cpus: 1 })).rejects.toMatchObject({ code: "conflict" });
    if (end === "authenticated cleanup") {
      expect(delivered?.operation).toBe("create");
      await f.hosts.cleaned(f.hostToken, f.host.installationId, { requestId: delivered!.requestId });
    } else {
      await f.store.transaction(async (tx) => {
        const actor = (await f.store.read(tx, f.actor, true))!;
        if (end === "detach") await f.store.set(tx, actor, "archived", null);
        else expect(await recordDockerCleanupReceipt(tx, id, 2, "stop")).toMatchObject({ kind: "applied" });
      });
    }
    expect(await f.running()).toBe(0);
    await f.recheck();
  },
);

test("a cancelled ordinary create releases its slot even while the old launch job is queued", async () => {
  const f = await capacityFixture();
  const { id } = await f.ordinary();
  await f.handoff(id);
  expect(await f.running()).toBe(1);
  await f.store.transaction((tx) => cancelDockerLaunchMailbox(tx, id, "1"));
  expect(await f.running()).toBe(0);
  await f.admit();
});

test.each(["ordinary", "wake"] as const)("a retained restore rechecks a pending %s on the same host", async (kind) => {
  const f = await capacityFixture();
  const { id } = await f.ordinary();
  const machineId = hash(id);
  await f.handoff(id);
  await f.db.query("update docker_host_jobs set outcome='completed',completed_at=now(),result_machine_id=$1", [
    machineId,
  ]);
  await f.hosts.enqueueCleanup(f.issuer, id, { operation: "stop" });
  await f.db.query("update docker_host_jobs set outcome='completed',completed_at=now() where bound_operation='stop'");
  await f.db.query("update jobs set state='done' where sandbox_id=$1", [id]);
  const { rows } = await f.db.query<{ expires_at: Date }>(
    "update sandboxes set lifecycle_generation=2 where id=$1 returning expires_at",
    [id],
  );
  const pending = kind === "wake" ? await f.admit() : await f.ordinary();
  const { orgId, ownerId } = f.actor;
  const requestId = crypto.randomUUID();
  await f.jobs.enqueue("resume", id, 2, requestId, {}, { orgId, deadline: new Date(now()), maxAttempts: 2 });
  await recordResumeAuthority(f.sql, id, 2, requestId, rows[0]!.expires_at.toISOString(), {}, undefined, true);
  const restoreClaim = (await f.jobs.claim("resume", crypto.randomUUID(), 30, 1))!;
  const machine = f.hosts.machine({
    actor: { orgId, userId: ownerId },
    hostId: f.host.hostId,
    installationId: f.host.installationId,
    restoreClaim,
  });
  const resume = () =>
    machine.resume({
      sandboxId: id,
      generation: 2,
      computeTtlSeconds: 3600,
      size: null,
      predecessor: { kind: "container", sandboxId: id, generation: 1, ref: machineId },
    });
  await expect(resume()).rejects.toMatchObject({ code: "host_full" });
  await f.db.query("update jobs set state='failed' where sandbox_id=$1", [pending.id]);
  await expect(resume()).rejects.toMatchObject({ outcome: "pending" });
  expect(await f.running()).toBe(1);
  await f.db.query(
    "update docker_host_jobs set outcome='failed',cancelled_at=now(),completed_at=now() where bound_operation='restore'",
  );
  expect(await f.running()).toBe(0);
});

test.each(["stop", "delete"] as const)(
  "runtime enrolment keeps one slot after launch until a completed %s",
  async (operation) => {
    const f = await launchFixture(false);
    await f.authority.enrol((await f.bootstrap()).bootstrap.enrolmentToken);
    await f.step("done");
    await f.db.query("update jobs set state='done',outcome=null where kind='launch'");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "ready" }]);
    expect(await f.running()).toBe(1);
    await f.db.query(
      `insert into docker_host_jobs(request_id,host_id,input_enc,bound_sandbox_id,bound_actor_id,bound_actor_epoch,bound_operation)
     select gen_random_uuid(),docker_host_id,$1,id,owner_id,1,$2 from sandboxes`,
      [await encryptSecret("{}", ENCRYPTION_KEY), operation],
    );
    await expect(f.recheck()).rejects.toMatchObject({ code: "host_full" });
    await f.db.query("update docker_host_jobs set outcome='completed',completed_at=now() where bound_operation=$1", [
      operation,
    ]);
    expect(await f.running()).toBe(0);
    await f.recheck();
  },
);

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

async function launchFixture(snapshot = true, generation = 7, extraAccount?: string) {
  const f = await capacityFixture(1, snapshot, generation);
  const { db, sql, jobs, actor, store, host, hosts, hostToken, poll } = f;
  const worker = crypto.randomUUID();
  if (extraAccount)
    await db.query(
      "insert into credentials(id,scope,owner_id,kind,name,value_enc) values($1,'org',$2,'openai','secondary',$3)",
      [extraAccount, actor.orgId, await encryptSecret("secondary", ENCRYPTION_KEY)],
    );
  await store.transaction((tx) =>
    store.updateAccounts(
      tx,
      actor,
      extraAccount
        ? { orgSubscriptionAccess: true, modelAccountIds: [f.openaiCredentialId, extraAccount] }
        : { orgSubscriptionAccess: false },
    ),
  );
  const { id } = await f.admit();
  const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
  const manifest = { runtime: { sha256: "b".repeat(64), bytes: 42 }, harnesses: {} };
  const machineId = hash(id);
  const ack = (intent: { requestId: string; operation: string }) =>
    hosts.complete(hostToken, host.installationId, {
      requestId: intent.requestId,
      outcome: "completed",
      ...(intent.operation === "create" && { machineId }),
    });
  const claim = async () => {
    await db.query("update jobs set run_after='-infinity' where state='queued'");
    return (await jobs.claim("launch", worker, 30, 1))!;
  };
  const run = (job: Job, database = sql) =>
    createLaunchJob(
      createLaunchResolver(database, jobs, {
        docker: {
          durable: createDockerDurableLaunch(database, config, manifest, now),
          inactive: inactiveDockerDurableLaunch,
        },
      }),
      { now },
    ).run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
      handoffGeneration: () => Promise.reject(new Error("unexpected handoff")),
    });
  const step = async (expected: JobResult["status"] = "retry", crash = false) => {
    const job = await claim();
    const result: JobResult = await run(job);
    expect(result.status).toBe(expected);
    expect(result.outcome === undefined).toBe(true);
    if (crash) await db.query("update jobs set lease_until='-infinity' where state='leased'");
    else expect(await jobs.complete(job, worker, result)).toBe(true);
  };
  const proof = () => store.transaction((tx) => hosts.durableCreateEvidence(tx, id, "1"));
  const bootstrap = async (crash = false) => {
    await step();
    const create = (await poll())!;
    await ack(create);
    await step("retry", crash);
    const intent = await poll();
    if (intent?.operation !== "bootstrap") throw Error("missing bootstrap");
    return { ...intent, create };
  };
  const outcome = { docker_actor_epoch: "1", docker_issuer_fence: `${f.issuer.userId}:1` };
  return { ...f, id, worker, run, claim, step, poll, ack, proof, machineId, authority, bootstrap, outcome };
}

async function earlyStopFixture() {
  const f = await launchFixture(true, 1);
  const { id, actor, sql, hosts, store } = f;
  const owner = { orgId: actor.orgId, userId: actor.ownerId };
  const caller = { ...owner, orgs: [{ orgId: owner.orgId, role: "member" }], via: "service" } as const;
  const request = crypto.randomUUID();
  const controls = createDockerSandboxControls(sql, ENCRYPTION_KEY, { timeoutMs: 0 });
  const stop = () => controls.invoke(caller, "stop", { id, request_id: request });
  const runStop = () => runDockerStop(sql, ENCRYPTION_KEY, id);
  const archive = async () => {
    await store.transaction(async (tx) => store.archive(tx, (await store.read(tx, actor, true))!));
    return () => hosts.deleteDurableVolume({ id: actor.id, orgId: actor.orgId, generation: 2 }, async () => true);
  };
  const state = async () =>
    (
      await sql.query(
        `select s.status,s.lifecycle_generation::text as generation,s.stopped_at is not null as settled,
       a.active_sandbox_id=s.id as attached,j.deadline_at<=clock_timestamp() as expired,
       (select count(*)::int from jobs where kind='stop') as stops,
       (select count(*)::int from runtime_enrolments) as tickets,
       (select count(*)::int from runtime_commands) as commands
     from sandboxes s join jobs j on j.sandbox_id=s.id and j.kind='launch'
     join durable_agent_sandboxes d on d.sandbox_id=s.id join durable_agents a on a.id=d.actor_id where s.id=$1`,
        [id],
      )
    ).rows[0];
  return { ...f, owner, request, stop, runStop, archive, state };
}

describe("early manual Docker stop", () => {
  const pending = { code: "conflict", message: "Docker sandbox cleanup is pending. Retry the same request." };
  const fenced = {
    status: "stopping",
    generation: "2",
    settled: false,
    attached: true,
    expired: true,
    stops: 1,
    tickets: 0,
    commands: 0,
  };
  test.each(["reserved", "queued"])(
    "proves non-delivery for a %s first wake without deleting a volume",
    async (phase) => {
      const f = await earlyStopFixture();
      if (phase === "queued") await f.step();
      const launch = await f.claim();
      await expect(f.stop()).rejects.toMatchObject(pending);
      expect(await f.state()).toEqual(fenced);
      expect(await f.jobs.inspect(launch, f.worker)).toBe("stale");
      await f.jobs.retireStale(launch, f.worker, "no_dispatch");
      expect(await f.proof()).toBe("undispatched");
      expect(await f.poll()).toBeNull();
      expect((await f.runStop()).status).toBe("done");
      expect(await f.stop()).toEqual({ handled: true, result: { id: f.id, status: "stopped" } });
      expect(await f.state()).toEqual({ ...fenced, status: "stopped", settled: true });
      expect(await f.running()).toBe(0);
      if (phase === "queued") {
        const { rows } = await f.db.query<{ request_id: string }>("select request_id from docker_host_jobs");
        await expect(f.ack({ requestId: rows[0]!.request_id, operation: "create" })).rejects.toBeInstanceOf(
          DockerHostDenied,
        );
        await f.store.transaction((tx) => f.store.set(tx, f.actor, "error", null));
        const cutoff = new Date(now());
        expect(await pruneCompletedDockerHostJobs(f.sql, cutoff)).toBe(1);
        expect((await pruneCompletedJobs(f.sql, cutoff, cutoff)).jobsDeleted).toBe(1);
      }
      const remove = await f.archive();
      expect(await remove()).toBe(true);
      await f.db.query("update jobs set outcome=outcome-'docker_undispatched' where kind='launch'");
      expect(await remove()).toBe(false);
      expect(await f.poll()).toBeNull();
    },
  );

  test("keeps a picked-up create fenced through replay, archive and exact compensation", async () => {
    const f = await earlyStopFixture();
    await f.step();
    const create = (await f.poll())!;
    expect(create.operation).toBe("create");
    await expect(f.stop()).rejects.toMatchObject(pending);
    await expect(f.stop()).rejects.toMatchObject(pending);
    expect(await f.state()).toEqual(fenced);
    expect(await f.running()).toBe(1);
    expect(await f.poll()).toBeNull();
    await expect(f.hosts.enqueueStop(f.issuer, f.id, f.request)).rejects.toBeInstanceOf(DockerHostDenied);
    await expect(f.hosts.enqueueStop(f.owner, f.id, crypto.randomUUID())).rejects.toBeInstanceOf(DockerHostDenied);
    await expect(f.hosts.enqueueStop(f.owner, f.id, f.request, { idleSequence: "0" })).rejects.toBeInstanceOf(
      DockerHostDenied,
    );
    const remove = await f.archive();
    expect(await remove()).toBe(false);
    expect((await f.runStop()).status).toBe("retry");
    const deletion = (await f.poll())!;
    expect(deletion).toEqual({
      operation: "delete",
      requestId: dockerMachineJobId(create.requestId, "delete"),
      request: create.request,
    });
    await f.ack(deletion);
    await expect(f.stop()).rejects.toMatchObject(pending);
    expect(await f.state()).toEqual(fenced);
    expect((await f.runStop()).status).toBe("done");
    expect(await f.state()).toEqual({ ...fenced, status: "stopped", settled: true });
    expect(await remove()).toBe(false);
    const volume = (await f.poll())!;
    expect(volume.operation).toBe("deleteDurableVolume");
    expect(volume.request).toEqual(create.request);
    await f.ack(volume);
    expect(await remove()).toBe(true);
  });

  test.each(["before", "after"])("a late create ACK %s compensation authorizes removal only", async (when) => {
    const f = await earlyStopFixture();
    await f.step();
    const create = (await f.poll())!;
    const launch = await f.claim();
    await expect(f.stop()).rejects.toMatchObject(pending);
    expect(await f.jobs.inspect(launch, f.worker)).toBe("stale");
    await f.jobs.retireStale(launch, f.worker, "no_dispatch");
    if (when === "after") expect((await f.runStop()).status).toBe("retry");
    await f.ack(create);
    await f.ack(create);
    expect(await f.proof()).toEqual({ machineId: f.machineId });
    expect((await f.store.read(f.sql, f.actor))?.dockerVolumeInitialized).toBe(true);
    const stale = await f.run(launch);
    expect(stale.status).toBe("fail");
    expect(await f.jobs.complete(launch, f.worker, stale)).toBe(false);
    expect(await f.state()).toEqual(fenced);
    if (when === "before") {
      expect((await f.runStop()).status).toBe("retry");
      const stop = (await f.poll())!;
      expect(stop).toEqual({
        operation: "stop",
        requestId: dockerMachineJobId(create.requestId, "stop"),
        request: create.request,
      });
      await f.ack(stop);
    }
    expect((await f.runStop()).status).toBe("retry");
    const deletion = (await f.poll())!;
    expect(deletion).toEqual({
      operation: "delete",
      requestId: dockerMachineJobId(create.requestId, "delete"),
      request: create.request,
    });
    await f.ack(deletion);
    expect((await f.runStop()).status).toBe("done");
    expect(await f.stop()).toEqual({ handled: true, result: { id: f.id, status: "stopped" } });
    expect(await f.state()).toEqual({ ...fenced, status: "stopped", settled: true });
    expect(await f.poll()).toBeNull();
  });

  test.each([
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from durable_agents)",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts)",
    "update durable_agents set active_sandbox_id=null",
    "update durable_agents set generation=generation+1",
    "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1",
  ])("refuses admission after %s", async (change) => {
    const f = await earlyStopFixture();
    await f.step();
    await f.poll();
    await f.db.query(change);
    await expect(f.hosts.enqueueStop(f.owner, f.id, f.request)).rejects.toBeInstanceOf(DockerHostDenied);
    expect(await f.state()).toMatchObject({ status: "starting", generation: "1", expired: false, stops: 0 });
  });

  test("membership loss refuses replay while the original installation can still compensate", async () => {
    const f = await earlyStopFixture();
    await f.step();
    const create = (await f.poll())!;
    await expect(f.stop()).rejects.toMatchObject(pending);
    await f.db.query("delete from members where user_id=$1", [f.owner.userId]);
    await expect(f.stop()).rejects.toMatchObject({ code: "not_found" });
    await f.hosts.revoke(f.issuer, f.host.hostId);
    expect((await f.runStop()).status).toBe("retry");
    const deletion = (await f.poll())!;
    expect(deletion.request).toEqual(create.request);
    await f.ack(deletion);
    expect((await f.runStop()).status).toBe("done");
    expect(await f.state()).toEqual({ ...fenced, status: "stopped", settled: true });
  });

  test("reusing a request on another backing cannot cancel its launch", async () => {
    const f = await earlyStopFixture();
    await expect(f.stop()).rejects.toMatchObject(pending);
    const second = await f.admit(await f.create());
    await expect(f.hosts.enqueueStop(f.owner, second.id, f.request)).rejects.toBeInstanceOf(DockerHostDenied);
    expect(
      (
        await f.db.query(
          `select s.status,j.deadline_at>clock_timestamp() as live from sandboxes s join jobs j on j.sandbox_id=s.id
       where s.id=$1 and j.kind='launch' and j.generation=s.lifecycle_generation`,
          [second.id],
        )
      ).rows,
    ).toEqual([{ status: "starting", live: true }]);
  });

  test.each(["deadline_at='-infinity'", "attempts=max_attempts"])(
    "does not grant compensation after %s",
    async (limit) => {
      const f = await earlyStopFixture();
      await f.step();
      await f.poll();
      await expect(f.stop()).rejects.toMatchObject(pending);
      await f.db.query(`update jobs set ${limit} where kind='stop'`);
      expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
      await expect(f.stop()).rejects.toMatchObject({
        code: "conflict",
        message: "Docker sandbox cleanup failed. Use a new request ID to retry.",
      });
      expect(await f.state()).toEqual(fenced);
      expect(await f.poll()).toBeNull();
      await f.hosts.enqueueStop(f.owner, f.id, crypto.randomUUID());
      expect((await f.runStop()).status).toBe("retry");
      expect((await f.poll())?.operation).toBe("delete");
    },
  );

  test.each([
    "delete from docker_host_jobs where bound_operation='create'",
    "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1",
    "update jobs set id=gen_random_uuid() where kind='launch'",
    "update jobs set deadline_at='infinity' where kind='launch'",
    "update jobs set outcome=outcome||jsonb_build_object('docker_issuer_fence','changed') where kind='launch'",
    "update durable_agents set active_sandbox_id=null",
    "update durable_agents set generation=generation+1",
    "update docker_hosts set installation_id=gen_random_uuid()",
  ])("cannot dispatch or claim removal with changed evidence after admission (%s)", async (change) => {
    const f = await earlyStopFixture();
    await f.step();
    await f.poll();
    await expect(f.stop()).rejects.toMatchObject(pending);
    await f.db.query(change);
    expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_authority_changed" });
    expect(await f.state()).toMatchObject({ status: "stopping", settled: false });
    expect((await f.db.query("select 1 from docker_host_jobs where bound_operation='delete'")).rows).toBeEmpty();
  });
});

describe("durable Docker launch", () => {
  const receiptRead = "j.outcome->>'docker_enrolment' as receipt";

  async function historicalLaunch(image: string) {
    const f = await launchFixture(false);
    await f.store.transaction(async (tx) => {
      const { rows } = await tx.query<{ payload_enc: Uint8Array<ArrayBuffer> }>(
        "select payload_enc from jobs where sandbox_id=$1 and kind='launch'",
        [f.id],
      );
      const payload: DockerDurableLaunchPayload = JSON.parse(await decryptSecret(rows[0]!.payload_enc, ENCRYPTION_KEY));
      const source = await durableSource(tx, f.actor.orgId, f.actor.ownerId, f.actor);
      if (!("host" in source)) throw Error("Missing host source");
      payload.host.image = image;
      const { digest } = dockerDurableRequest(f.actor, { ...source, host: payload.host });
      await tx.query("update jobs set payload_enc=$2,request_digest=$3 where sandbox_id=$1 and kind='launch'", [
        f.id,
        await encryptSecret(JSON.stringify(payload), ENCRYPTION_KEY),
        digest,
      ]);
      // WARNING: Restore the immutable admission row only inside this fixture transaction.
      await tx.query("set local session_replication_role=replica");
      await tx.query("update sandboxes set docker_image=$2 where id=$1", [f.id, image]);
    });
    return f;
  }

  test("a release pin change preserves the admitted image through enrolment and applies to the next wake", async () => {
    const admitted = `ghcr.io/the-vibe-company/armada-sandbox@sha256:${"a".repeat(64)}`;
    const next = officialSandboxImage();
    expect(next).not.toBe(admitted);
    const f = await historicalLaunch(admitted);
    const boot = await f.bootstrap();
    expect(boot.create.request.image).toBe(admitted);
    await f.ack(boot);
    await f.authority.enrol(boot.bootstrap.enrolmentToken);
    await f.step("done");

    await f.hosts.cleaned(f.hostToken, f.host.installationId, { requestId: boot.requestId });
    await f.store.transaction(async (tx) => {
      const current = (await f.store.read(tx, f.actor, true))!;
      await f.store.set(tx, current, "waking", null, current.generation + 1);
    });
    const wake = await f.admit();
    expect((await f.db.query("select docker_image from sandboxes where id=$1", [wake.id])).rows).toEqual([
      { docker_image: next },
    ]);
  });

  test.each([`ghcr.io/other/armada-sandbox@sha256:${"a".repeat(64)}`, `sha256:${"a".repeat(64)}`])(
    "matching sealed and stored images cannot authorize a snapshot-free wake on %s",
    async (image) => {
      const f = await historicalLaunch(image);
      await f.step("fail");
      expect((await f.db.query("select 1 from docker_host_jobs")).rows).toBeEmpty();
    },
  );

  test("a lost job commit replays the original create until the host ACK", async () => {
    const f = await launchFixture();
    await f.step("retry", true);
    const create = (await f.poll())!;
    expect(create.operation).toBe("create");
    const { id: actorId, stateDir: mountPath } = f.actor;
    expect(create.request.durableVolume).toEqual({ actorId, mountPath, initialize: true });
    expect(create.request.snapshot?.id).toBe(f.host.snapshotId);
    expect(await f.proof()).toBe("uncertain");
    await f.step();
    expect((await f.poll())?.requestId).toBe(create.requestId);
    await f.ack(create);
    expect(await f.proof()).toEqual({ machineId: f.machineId });
  });

  test("a lost bootstrap commit replays the same ticket pinned to the original credentials", async () => {
    const f = await launchFixture();
    const first = await f.bootstrap(true);
    await f.step();
    const replay = await f.poll();
    if (replay?.operation !== "bootstrap") throw Error("missing replay");
    expect(replay.requestId).toBe(first.requestId);
    expect(Object.keys(first.bootstrap).sort()).toEqual(["artifact", "enrolmentToken", "serverUrl"]);
    expect(first.bootstrap.enrolmentToken === replay.bootstrap.enrolmentToken).toBe(true);
    const wire = JSON.stringify([first.create, replay]);
    expect([SECRETS.orgOpenai, "placeholder", f.actor.entrypoint[0]].some((s) => wire.includes(s))).toBe(false);
    const rotated = await encryptSecret("rotated", ENCRYPTION_KEY);
    await f.db.query("update credentials set value_enc=$1 where kind='openai'", [rotated]);
    await expect(f.authority.enrol(replay.bootstrap.enrolmentToken)).rejects.toThrow("runtime_enrolment_denied");
  });

  test("exchange locks explicit and automatic accounts together before host placement", async () => {
    const extra = crypto.randomUUID();
    const f = await launchFixture(true, 7, extra);
    const boot = await f.bootstrap();
    await f.ack(boot);
    const expected = (
      await f.db.query<{ id: string }>(
        "select id from credentials where scope='org' and kind in ('openai','claude_oauth') order by id",
      )
    ).rows;
    expect(expected).toHaveLength(3);
    const locks: string[] = [];
    const authority = createRuntimeEnrolments(
      {
        ...f.sql,
        transaction: (work) =>
          f.store.transaction((tx) =>
            work(
              shareTransactionWakes(tx, {
                async query<T>(query: string, params?: unknown[]) {
                  const result = await tx.query<T>(query, params);
                  if (query.includes("for update of a") && query.includes("for share of m"))
                    locks.push("actor and members");
                  if (query.includes("select id,version from public.credentials")) {
                    const timeout = await tx.query("select current_setting('statement_timeout') as budget");
                    expect(timeout.rows).toEqual([{ budget: query.endsWith("nowait") ? "0" : "750ms" }]);
                    expect(result.rows.map((row) => ({ id: (row as { id: string }).id }))).toEqual(expected);
                    locks.push(query.endsWith("for share nowait") ? "recheck" : "accounts");
                  }
                  if (query.includes("for update of h")) locks.push("host");
                  if (query.includes("for update of s") && !locks.includes("sandbox")) locks.push("sandbox");
                  if (query.includes("as ticket_expiry")) locks.push("ticket");
                  return result;
                },
              }),
            ),
          ),
      },
      ENCRYPTION_KEY,
    );
    await authority.enrol(boot.bootstrap.enrolmentToken);
    expect(locks).toEqual(["actor and members", "accounts", "host", "sandbox", "ticket", "recheck"]);
  });

  test("only enrolment releases the restricted program and publishes readiness", async () => {
    const f = await launchFixture();
    const first = await f.bootstrap();
    await f.ack(first);
    await f.step();
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "starting" }]);
    const ticket = first.bootstrap.enrolmentToken;
    const session = await f.authority.enrol(ticket);
    const configuration = session.configuration as Pick<DockerDurableLaunchPayload, "durableActor">;
    const program = configuration.durableActor;
    expect(!("durableActorAccountPins" in configuration) && session.relayDisabled === true).toBe(true);
    expect(hash(program.actorToken) === f.actor.tokenHash).toBe(true);
    expect(program.entrypoint).toEqual(f.actor.entrypoint);
    expect(program.env?.APP_MODE === "test" && program.env.APP_DATA === "placeholder").toBe(true);
    expect(program.env?.OPENAI_API_KEY === SECRETS.orgOpenai && !program.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(true);
    await expect(f.authority.enrol(ticket)).rejects.toThrow("runtime_enrolment_denied");
    await f.step("done");
    const { rows } = await f.db.query(`select s.status,j.state,j.outcome,cardinality(s.conversation_ids) as chats,
      (select count(*)::int from runtime_commands) as commands,(select count(*)::int from docker_host_jobs) as intents
      from sandboxes s join jobs j on j.sandbox_id=s.id`);
    expect(rows).toEqual([{ status: "ready", state: "done", outcome: f.outcome, chats: 0, commands: 0, intents: 2 }]);
  });

  test("a lost bootstrap ACK and a crash before completion reconcile from the enrolled runtime", async () => {
    const f = await launchFixture(false);
    const intent = await f.bootstrap();
    await f.authority.enrol(intent.bootstrap.enrolmentToken);
    await f.step("done", true);
    await f.step("done");
    await f.ack(intent);
    expect(await f.proof()).toEqual({ machineId: f.machineId });
  });

  test.each(["before poll", "before volume check", "after volume check"])(
    "a final lease expiring %s fences delivery and preserves the unacknowledged enrolment",
    async (when) => {
      const f = await launchFixture(false);
      const intent = await f.bootstrap();
      await f.db.query("update jobs set attempts=max_attempts-1");
      const last = await f.claim();
      expect(last.attempts).toBe(last.max_attempts);
      const offered = () =>
        f.hosts.mayHaveWork(f.hostToken, f.host.installationId, false, [], false, false, true, true, true);
      expect(await offered()).toBe(true);
      const session = await f.authority.enrol(intent.bootstrap.enrolmentToken);
      const expire = "update jobs set lease_until='-infinity' where state='leased'";
      let checkedVolume = false;
      const racing = createDockerHostStore(
        {
          ...f.sql,
          transaction: (work) =>
            f.store.transaction((tx) =>
              work({
                async query<T>(query: string, params?: unknown[]) {
                  if (!query.includes("for share of j,issuer,owner")) return tx.query<T>(query, params);
                  if (when === "before volume check") await tx.query(expire);
                  const result = await tx.query<T>(query, params);
                  if (when === "after volume check") await tx.query(expire);
                  checkedVolume = true;
                  return result;
                },
              }),
            ),
        },
        ENCRYPTION_KEY,
      );
      if (when === "before poll") await f.db.query(expire);
      expect((await f.poll(racing))?.operation).toBeUndefined();
      expect(checkedVolume).toBe(when !== "before poll");
      expect(await offered()).toBe(false);
      const { rows } = await f.db.query(`select j.outcome ? 'docker_enrolment' as enrolled,
        j.deadline_at>clock_timestamp() as live, b.outcome, b.cancelled_at
        from jobs j join docker_host_jobs b on b.bound_sandbox_id=j.sandbox_id where b.bound_operation='bootstrap'`);
      expect(rows).toEqual([{ enrolled: true, live: true, outcome: null, cancelled_at: null }]);
      expect(await f.jobs.inspect(last, f.worker)).toBe("lost");
      await f.step("done");
      expect((await f.authority.checkSession(session.runtimeToken, session.epoch)).scope.sandboxId).toBe(f.id);
      await f.ack(intent);
    },
  );

  test("a queued durable create at the attempt limit yields to an ordinary create at the same limit", async () => {
    const f = await launchFixture(false);
    await f.step();
    await f.db.query("update docker_hosts set max_sandboxes=2");
    const ordinary = await f.ordinary();
    await f.handoff(ordinary.id);
    await f.db.query("update jobs set attempts=max_attempts");
    expect((await f.poll())?.request.sandboxId).toBe(ordinary.id);
    const { rows } = await f.db.query("select outcome,cancelled_at from docker_host_jobs where bound_sandbox_id=$1", [
      f.id,
    ]);
    expect(rows).toEqual([{ outcome: null, cancelled_at: null }]);
  });

  type LaunchFixture = Awaited<ReturnType<typeof launchFixture>>;
  async function interruptObservation(
    f: LaunchFixture,
    job: Job,
    read: string,
    occurrence: number | "after insert" = 1,
  ) {
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
      throw new Error("interrupted");
    };
    const database = bunLikeSql(f.db, (query) => {
      if (occurrence === "after insert") {
        if (query.includes("insert into public.docker_host_jobs")) occurrence = 1;
        return;
      }
      if (read !== "begin" && read !== "commit" && query.includes(read) && --occurrence === 0) interrupt();
    });
    const result = await f.run(job, {
      ...database,
      async transaction(work) {
        if (read === "begin") interrupt();
        const result = await database.transaction!(work);
        if (read === "commit") interrupt();
        return result;
      },
    });
    expect(interrupted).toBe(true);
    return result;
  }

  async function reconcileObservation(f: LaunchFixture, job: Job, result: JobResult) {
    expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
    const queued = await f.db.query(`select s.status,j.state,j.attempts,j.outcome ? 'docker_enrolment' as enrolled
      from sandboxes s join jobs j on j.sandbox_id=s.id`);
    expect(queued.rows).toEqual([{ status: "ready", state: "queued", attempts: job.attempts, enrolled: true }]);
    expect(result.status).toBe("retry");
    expect((await f.poll())?.operation).toBeUndefined();
    const next = await f.claim();
    expect(next.id).toBe(job.id);
    expect(await f.jobs.inspect(next, f.worker)).toBe("reconcile");
    const recovered = await f.run(next);
    expect(recovered.status).toBe("done");
    expect(await f.jobs.complete(next, f.worker, recovered)).toBe(true);
    const { rows } = await f.db.query(`select s.status,j.state,
      (select count(*)::int from docker_host_jobs where cancelled_at is null) as intents,
      (select count(*)::int from sandbox_transitions where to_status='ready') as publications
      from sandboxes s join jobs j on j.sandbox_id=s.id`);
    expect(rows).toEqual([{ status: "ready", state: "done", intents: 2, publications: 1 }]);
  }

  test.each([
    ["transaction admission", "attempts", "begin"],
    ["actor lookup", "last attempt", "from public.durable_agents where id=$1"],
    ["machine lookup", "attempts", "select daemon_generation from public.docker_machine_bindings"],
    ["receipt lookup", "deadline", receiptRead],
    ["read-only commit", "deadline", "commit"],
  ] as const)("an unavailable %s recovers without dispatch", async (_, bound, read) => {
    const f = await launchFixture(false);
    const boot = await f.bootstrap();
    const session = await f.authority.enrol(boot.bootstrap.enrolmentToken);
    if (bound === "deadline") await f.db.query("update jobs set deadline_at='-infinity'");
    else await f.db.query("update jobs set attempts=max_attempts-$1", [bound === "last attempt" ? 1 : 0]);
    const job = await f.claim();
    expect(await f.jobs.inspect(job, f.worker)).toBe(bound === "last attempt" ? "dispatch" : "reconcile");
    await reconcileObservation(f, job, await interruptObservation(f, job, read));
    expect((await f.authority.checkSession(session.runtimeToken, session.epoch)).scope.sandboxId).toBe(f.id);
  });

  const claimRead = "select case when j.generation is not null";

  async function finalLaunchClaim(operation: "create" | "bootstrap") {
    const f = await launchFixture(false);
    if (operation === "create") await f.db.query("update jobs set attempts=max_attempts-1");
    else {
      await f.step();
      const create = (await f.poll())!;
      await f.step("retry", true);
      await f.step("retry", true);
      await f.ack(create);
    }
    const job = await f.claim();
    expect(job.attempts).toBe(job.max_attempts);
    return { f, job };
  }

  async function enrolAfterLostCommit() {
    const { f, job } = await finalLaunchClaim("bootstrap");
    const result = await interruptObservation(f, job, "commit");
    const boot = await f.poll();
    if (boot?.operation !== "bootstrap") throw Error("missing bootstrap");
    const session = await f.authority.enrol(boot.bootstrap.enrolmentToken);
    return { f, job, result, session };
  }

  test("a lost first bootstrap COMMIT reply preserves enrolment before final settlement", async () => {
    const { f, job, result, session } = await enrolAfterLostCommit();
    await reconcileObservation(f, job, result);
    expect((await f.authority.checkSession(session.runtimeToken, session.epoch)).scope.sandboxId).toBe(f.id);
  });

  test("owner revocation invalidates enrolment after a lost first bootstrap COMMIT reply", async () => {
    const { f, job, result } = await enrolAfterLostCommit();
    await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1", [f.actor.ownerId]);
    expect(result.status).toBe("retry");
    expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
    await f.step("fail");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
  });

  test.each(["create", "bootstrap"] as const)(
    "a lost first %s COMMIT reply without an ACK cannot reopen the final grant",
    async (operation) => {
      const { f, job } = await finalLaunchClaim(operation);
      const grant = () =>
        f.db.query("select lease_epoch,lease_until,deadline_at,attempts,max_attempts from jobs where id=$1", [job.id]);
      const before = await grant();
      const result = await interruptObservation(f, job, "commit");
      expect((await grant()).rows).toEqual(before.rows);
      const intent = await f.poll();
      expect(intent?.operation).toBe(operation);
      expect(result.status).toBe("retry");
      expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
      const queued = await f.db.query("select state,attempts,lease_until from jobs where id=$1", [job.id]);
      expect(queued.rows).toEqual([{ state: "queued", attempts: job.max_attempts, lease_until: null }]);
      expect((await f.poll())?.operation).toBeUndefined();
      if (intent?.operation === "bootstrap")
        await expect(f.authority.enrol(intent.bootstrap.enrolmentToken).then(() => undefined)).rejects.toThrow(
          "runtime_enrolment_denied",
        );
      const next = await f.claim();
      expect(await f.jobs.inspect(next, f.worker)).toBe("reconcile");
      expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
      const denied = await f.run(next);
      expect(denied.status).toBe("fail");
      expect(await f.jobs.complete(next, f.worker, denied)).toBe(true);
      expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
      expect(await f.proof()).toEqual(operation === "create" ? "uncertain" : { machineId: f.machineId });
    },
  );

  test.each(["create", "bootstrap"] as const)(
    "a failed final claim check rolls back the first %s before COMMIT",
    async (operation) => {
      const { f, job } = await finalLaunchClaim(operation);
      const result = await interruptObservation(f, job, claimRead, "after insert");
      expect(result.status).toBe("fail");
      const { rows } = await f.db.query(
        "select 1 from runtime_enrolments union all select 1 from docker_host_jobs where bound_operation=$1",
        [operation],
      );
      expect(rows).toBeEmpty();
      expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
    },
  );

  test("a manual stop supersedes the first create after a lost COMMIT reply", async () => {
    const { f, job } = await finalLaunchClaim("create");
    const result = await interruptObservation(f, job, "commit");
    await f.hosts.enqueueStop({ orgId: f.actor.orgId, userId: f.actor.ownerId }, f.id, crypto.randomUUID());
    expect(await f.jobs.inspect(job, f.worker)).toBe("stale");
    expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
    expect((await f.poll())?.operation).toBeUndefined();
    const { rows } = await f.db.query("select status,lifecycle_generation from sandboxes");
    expect(rows).toEqual([{ status: "stopping", lifecycle_generation: 2 }]);
  });

  test.each([
    ["initial claim check", claimRead, 1],
    ["machine lookup", "select daemon_generation from public.docker_machine_bindings", 1],
    ["create evidence lookup", 'd.generation as "backingGeneration"', 1],
    ["existing ticket lookup", "then enrolment_hash end as binding", 1],
    ["bootstrap authority", "for share of j,issuer,owner", 2],
    ["pending claim check", claimRead, 3],
    ["read-only commit", "commit", 1],
  ] as const)("enrolment after an interrupted %s survives final settlement", async (_, read, occurrence) => {
    const f = await launchFixture(false);
    const boot = await f.bootstrap(true);
    await f.step("retry", true);
    const job = await f.claim();
    expect(job.attempts).toBe(job.max_attempts);
    const result = await interruptObservation(f, job, read, occurrence);
    const session = await f.authority.enrol(boot.bootstrap.enrolmentToken);
    await reconcileObservation(f, job, result);
    expect((await f.authority.checkSession(session.runtimeToken, session.epoch)).scope.sandboxId).toBe(f.id);
  });

  test("an observation retry cannot restore a receipt cancelled before requeue", async () => {
    const f = await launchFixture(false);
    const boot = await f.bootstrap();
    await f.authority.enrol(boot.bootstrap.enrolmentToken);
    await f.db.query("update jobs set attempts=max_attempts");
    const job = await f.claim();
    const interrupted = bunLikeSql(f.db, (query) => {
      if (query.includes(receiptRead)) throw new Error("interrupted");
    });
    const result = await f.run(job, interrupted);
    expect(result.status).toBe("retry");
    await f.store.transaction((tx) => cancelDockerLaunchMailbox(tx, f.id, "1"));
    expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
    await f.ack(boot);
    await f.step("fail");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
  });

  test("an interrupted confirmation leaves the original job recoverable after lease loss", async () => {
    const f = await launchFixture(false);
    await f.authority.enrol((await f.bootstrap()).bootstrap.enrolmentToken);
    await f.db.query("update jobs set deadline_at='-infinity'");
    const job = await f.claim();
    const observed = await f.run(job);
    expect(observed.status).toBe("done");
    const failure = new Error("interrupted");
    const interrupted = bunLikeSql(f.db, (query) => {
      if (query.includes(receiptRead)) throw failure;
    });
    const jobs = createJobsStore(interrupted, ENCRYPTION_KEY);
    await expect(jobs.complete(job, f.worker, observed)).rejects.toBe(failure);
    expect(await f.jobs.inspect(job, f.worker)).toBe("reconcile");
    await f.db.query("update jobs set lease_until='-infinity'");
    expect((await f.poll())?.operation).toBeUndefined();
    await f.step("done");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "ready" }]);
  });

  test("a queued launch with no attempts left denies bootstrap reporting and enrolment", async () => {
    const f = await launchFixture(false);
    const ticket = (await f.bootstrap()).bootstrap.enrolmentToken;
    await f.db.query("update jobs set attempts=max_attempts");
    await expect(f.authority.withBootstrap(ticket, async () => true)).rejects.toThrow("runtime_enrolment_denied");
    await expect(f.authority.enrol(ticket).then(() => undefined)).rejects.toThrow("runtime_enrolment_denied");
    await f.step("fail");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
  });

  test.each([
    ["disk_pressure", "ready", 1],
    ["retention_elapsed", "failed", 2],
  ] as const)(
    "the daemon can report %s by bootstrap ID after eight days offline with a %s backing",
    async (reason, phase, generation) => {
      const f = await launchFixture();
      const {
        db,
        sql,
        store,
        actor,
        jobs,
        worker,
        hostToken,
        host: { hostId, installationId },
      } = f;
      const route = createDockerHostRoutes(f.hosts, async () => ({ ok: false }));
      const api = httpApi((async (url, init) => (await route(new Request(String(url), init)))!) as typeof fetch);
      const { cleaned } = api;
      if (!cleaned) throw Error("Missing host cleanup callback");
      const online = { ...api, poll: async () => ({ job: await f.poll() }) };
      let state: State = { server: PUBLIC_URL, hostId, installationId, hostToken, receipts: [], retentionSeconds: 0 };
      const ledger: Store = {
        load: async () => structuredClone(state),
        async save(next) {
          state = structuredClone(next);
        },
      };
      const unexpected = async () => {
        throw Error("Unexpected machine operation");
      };
      let starts = 0;
      const executor: Executor = {
        create: async () => ({ machineId: f.machineId }),
        async startRuntime(_, descriptor) {
          starts++;
          if (phase === "failed") throw Error("Runtime unavailable");
          await f.authority.enrol(descriptor.enrolmentToken);
        },
        stop: unexpected,
        delete: unexpected,
        stopIfExpired: async () => false,
      };
      const start = await db.query<{ created_at: Date }>("select created_at from sandboxes where id=$1", [f.id]);
      let clock = start.rows[0]!.created_at.getTime();
      const run = (callbacks: Api) =>
        tick(ledger, callbacks, executor, false, () => clock, { monotonicNow: () => clock });
      await f.step();
      expect(await run(online)).toBe("worked");
      await f.step();
      expect(await run(online)).toBe("worked");
      const [create, bootstrap] = state.receipts;
      expect(create?.operation).toBe("create");
      expect(bootstrap?.operation).toBe("bootstrap");
      const requestId = dockerMachineJobId(create!.requestId, "bootstrap");
      expect(bootstrap?.requestId).toBe(requestId);
      expect(bootstrap?.outcome).toBe(phase === "failed" ? "failed" : "completed");
      if (phase === "ready") await f.step("done");
      else await store.transaction(async (tx) => store.archive(tx, (await store.read(tx, actor, true))!));

      let pollFailed = false;
      const removed: string[] = [];
      executor.isStopped = async () => reason === "retention_elapsed" || pollFailed;
      executor.diskFreeBytes = async () => (reason === "disk_pressure" ? 0 : null);
      executor.deleteStopped = async (target) => {
        removed.push(target.generation);
      };
      const offline = async () => {
        pollFailed = true;
        throw Error("Host offline");
      };
      await expect(run({ ...api, poll: offline, cleaned: offline })).rejects.toThrow("Host offline");
      expect(state.retention?.map((entry) => [entry.requestId, entry.cleanupReason, entry.deleted])).toEqual([
        [requestId, reason, true],
      ]);
      await db.query("update mcp_actor_epochs set epoch=epoch+1");
      const day = 86_400_000;
      clock += 8 * day;
      await seedRetentionMaintenance(jobs);
      const claim = (await jobs.claim("maintenance", worker, 30, 1))!;
      const logs: string[] = [];
      const result = await retentionMaintenanceJob(
        sql,
        undefined,
        (line) => logs.push(line),
        () => new Date(clock),
      ).run(claim);
      expect(logs).toEqual([]);
      expect(await jobs.complete(claim, worker, result)).toBe(true);
      await expect(cleaned({ ...state, installationId: crypto.randomUUID() }, requestId, reason)).rejects.toMatchObject(
        {
          status: 401,
        },
      );
      if (phase === "ready") await cleaned(state, create!.requestId, reason);
      const status = async () => (await db.query("select status,lifecycle_generation from sandboxes")).rows;
      expect(await status()).toEqual([{ status: phase, lifecycle_generation: generation }]);
      await run({
        ...online,
        async cleaned(...args) {
          await cleaned(...args);
          throw Error("Response lost after commit");
        },
      });
      expect(await status()).toEqual([{ status: "deleted", lifecycle_generation: generation + 1 }]);
      expect(state.retention).toHaveLength(1);
      const prune = () => pruneCompletedDockerHostJobs(sql, new Date(clock - 7 * day), 1);
      expect(await prune()).toBe(0);
      expect(await run(online)).toBe("idle");
      expect(state.retention).toHaveLength(0);
      expect(removed).toEqual([create!.requestId]);
      expect(starts).toBe(1);
      expect((await db.query("select actor,code from sandbox_transitions where to_status='deleted'")).rows).toEqual([
        { actor: "docker_host", code: reason },
      ]);
      await store.transaction(async (tx) => {
        const current = (await store.read(tx, actor, true))!;
        await store.set(tx, current, current.status === "archived" ? "archived" : "sleeping", null);
      });
      expect(await prune()).toBe(1);
      expect((await db.query("select bound_operation from docker_host_jobs")).rows).toEqual([
        { bound_operation: "create" },
      ]);
    },
  );

  test("a stop preserves a picked-up bootstrap for cleanup without reopening enrolment", async () => {
    const f = await launchFixture(false);
    const boot = await f.bootstrap();
    const owner = { orgId: f.actor.orgId, userId: f.actor.ownerId };
    await f.hosts.enqueueStop(owner, f.id, crypto.randomUUID());
    const cancelled = await f.db.query<{ request_id: string; completed_at: Date }>(
      "select request_id,completed_at from docker_host_jobs where cancelled_at is not null",
    );
    expect(cancelled.rows).toEqual([{ request_id: boot.requestId, completed_at: expect.any(Date) }]);
    const cutoff = new Date(cancelled.rows[0]!.completed_at.getTime() + 1);
    expect(await pruneCompletedDockerHostJobs(f.sql, cutoff, 1)).toBe(0);
    expect((await f.poll())?.operation).toBeUndefined();
    await expect(f.authority.enrol(boot.bootstrap.enrolmentToken).then(() => undefined)).rejects.toThrow(
      "runtime_enrolment_denied",
    );
    await f.hosts.cleaned(f.hostToken, f.host.installationId, { requestId: boot.requestId });
    expect((await f.db.query("select status,lifecycle_generation from sandboxes")).rows).toEqual([
      { status: "deleted", lifecycle_generation: 3 },
    ]);
  });

  test.each(["deadline", "attempts"])("a lost launch commit after enrolment survives exhausted %s", async (bound) => {
    const f = await launchFixture(false);
    const intent = await f.bootstrap();
    if (bound === "attempts") await f.ack(intent);
    const session = await f.authority.enrol(intent.bootstrap.enrolmentToken);
    await f.step("done", true);
    if (bound === "deadline") await f.db.query("update jobs set deadline_at='-infinity'");
    else {
      await f.db.query("update jobs set attempts=max_attempts");
      await f.store.transaction((tx) =>
        transitionSandbox(tx, {
          sandboxId: f.id,
          expectedGeneration: 1,
          fromStates: ["ready"],
          toState: "running",
          actor: "docker_host",
          code: "docker_prompt_accepted",
          effects: [],
        }),
      );
    }
    const job = await f.claim();
    expect(await f.jobs.inspect(job, f.worker)).toBe("reconcile");
    const result = await f.run(job);
    expect(result.status).toBe("done");
    expect(await f.jobs.complete(job, f.worker, result)).toBe(true);
    expect((await f.poll())?.operation).toBeUndefined();
    if (bound === "deadline") await f.ack(intent);
    const { rows } = await f.db.query(`select s.status,j.state,j.outcome,
      (select count(*)::int from docker_host_jobs where cancelled_at is null) as intents,
      (select count(*)::int from runtime_commands) as commands,
      (select count(*)::int from sandbox_transitions where to_status='ready') as publications
      from sandboxes s join jobs j on j.sandbox_id=s.id`);
    const status = bound === "deadline" ? "ready" : "running";
    expect(rows).toEqual([{ status, state: "done", outcome: f.outcome, intents: 2, commands: 0, publications: 1 }]);
    expect((await f.authority.checkSession(session.runtimeToken, session.epoch)).scope.sandboxId).toBe(f.id);
  });

  test("a pending worker returning after enrolment preserves the receipt for the next claim", async () => {
    const f = await launchFixture(false);
    await f.step();
    await f.ack((await f.poll())!);
    const job = await f.claim();
    const pending = await f.run(job);
    expect(pending.status).toBe("retry");
    const intent = await f.poll();
    if (intent?.operation !== "bootstrap") throw Error("missing bootstrap");
    await f.authority.enrol(intent.bootstrap.enrolmentToken);
    expect(await f.jobs.complete(job, f.worker, pending)).toBe(true);
    await f.db.query("update jobs set deadline_at='-infinity'");
    await f.step("done");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "ready" }]);
  });

  test.each(["before create", "before bootstrap", "before enrolment"])(
    "expiry %s cannot dispatch or publish readiness",
    async (phase) => {
      const f = await launchFixture(false);
      if (phase === "before bootstrap") {
        await f.step();
        await f.ack((await f.poll())!);
      }
      const intent = phase === "before enrolment" ? await f.bootstrap() : undefined;
      await f.db.query("update jobs set deadline_at='-infinity'");
      if (intent)
        await expect(f.authority.enrol(intent.bootstrap.enrolmentToken).then(() => undefined)).rejects.toThrow(
          "runtime_enrolment_denied",
        );
      await f.step("fail");
      expect((await f.poll())?.operation).toBeUndefined();
      expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
      expect((await f.db.query("select 1 from docker_host_jobs")).rows).toHaveLength(
        phase === "before create" ? 0 : intent ? 2 : 1,
      );
      expect((await f.db.query("select 1 from runtime_enrolments where runtime_hash is not null")).rows).toBeEmpty();
    },
  );

  test.each(["lost ACK", "completed bootstrap"])("explicit cancellation survives a %s after enrolment", async (ack) => {
    const f = await launchFixture(false);
    const intent = await f.bootstrap();
    await f.authority.enrol(intent.bootstrap.enrolmentToken);
    if (ack === "completed bootstrap") await f.ack(intent);
    await f.store.transaction((tx) => cancelDockerLaunchMailbox(tx, f.id, "1"));
    if (ack === "lost ACK") await f.ack(intent);
    await f.step("fail");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
    expect(await f.proof()).toEqual({ machineId: f.machineId });
  });

  test("a pending stop cannot turn a reconciliation claim into launch success", async () => {
    const f = await launchFixture(false);
    await f.authority.enrol((await f.bootstrap()).bootstrap.enrolmentToken);
    await f.jobs.enqueue(
      "stop",
      f.id,
      1,
      crypto.randomUUID(),
      {},
      {
        orgId: f.actor.orgId,
        maxAttempts: 1,
        deadline: new Date(now()),
      },
    );
    await f.step("fail");
    const { rows } = await f.db.query("select kind,state from jobs order by kind");
    expect(rows).toEqual([
      { kind: "launch", state: "failed" },
      { kind: "stop", state: "queued" },
    ]);
  });

  test.each([
    "update durable_agents set generation=generation+1",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from durable_agents)",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts)",
    "update runtime_enrolments set runtime_hash=null",
    "update runtime_enrolments set epoch=epoch+1",
    "update docker_host_jobs set result_machine_id=repeat('a',64) where bound_operation='create'",
    "update docker_host_jobs set cancelled_at=now(),outcome='failed',completed_at=now() where bound_operation='bootstrap'",
    "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 where bound_operation='bootstrap'",
    "delete from docker_host_jobs where bound_operation='bootstrap'",
    "update jobs set id=gen_random_uuid()",
    "update jobs set idem_key='unrelated'",
    "update jobs set request_digest='unrelated'",
  ])("expired launch refuses unrelated readiness after %s", async (change) => {
    const f = await launchFixture(false);
    await f.authority.enrol((await f.bootstrap()).bootstrap.enrolmentToken);
    await f.db.query("update jobs set deadline_at='-infinity'");
    await f.db.query(change);
    await f.step("fail");
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "failed" }]);
  });

  test.each(["cancellation", "owner revocation", "lost lease"])(
    "launch settlement rechecks %s after successful observation",
    async (change) => {
      const f = await launchFixture(false);
      await f.authority.enrol((await f.bootstrap()).bootstrap.enrolmentToken);
      await f.db.query("update jobs set deadline_at='-infinity'");
      const job = await f.claim();
      const observed = await f.run(job);
      expect(observed.status).toBe("done");
      if (change === "cancellation") await f.store.transaction((tx) => cancelDockerLaunchMailbox(tx, f.id, "1"));
      if (change === "owner revocation")
        await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1", [f.actor.ownerId]);
      if (change === "lost lease") await f.db.query("update jobs set lease_until='-infinity'");
      expect(await f.jobs.complete(job, f.worker, observed)).toBe(false);
      expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "ready" }]);
      await f.db.query("update jobs set lease_until='-infinity'");
      await f.step(change === "lost lease" ? "done" : "fail");
    },
  );

  test.each([
    "update docker_hosts set disk_free_bytes=1",
    "update docker_hosts set available_cpus=0,available_memory_bytes=0,max_sandboxes=null",
    "update durable_agents set active_sandbox_id=null",
    "update durable_agents set generation=generation+1",
    "update durable_agents set org_subscription_access=true",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from durable_agents)",
    "update docker_hosts set installation_id=gen_random_uuid()",
    "update docker_snapshots set image_id='sha256:'||repeat('b',64)",
    "update docker_hosts set supports_durable_volume=false",
  ])("no create is dispatched after %s", async (change) => {
    const f = await launchFixture();
    await f.db.query(change);
    await f.step("fail");
    expect((await f.db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
  });

  test.each([
    "update docker_hosts set last_seen_at='-infinity'",
    "update docker_hosts set draining_at=now()",
    "update jobs set deadline_at='-infinity'",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts)",
    "delete from members where user_id=(select owner_id from durable_agents)",
  ])("a picked-up create has an uncertain outcome until its late receipt after %s", async (change) => {
    const f = await launchFixture();
    await f.step();
    const create = (await f.poll())!;
    await f.db.query(change);
    await f.step("fail");
    expect(await f.proof()).toBe("uncertain");
    const { rows } = await f.db.query(`select s.status,s.stopped_at,j.generation::int,j.state,j.outcome from jobs j
      join sandboxes s on s.id=j.sandbox_id join durable_agents a on a.active_sandbox_id=s.id`);
    const outcome = { ...f.outcome, reason: "docker_launch_inactive" };
    expect(rows).toEqual([{ status: "failed", stopped_at: null, generation: 1, state: "failed", outcome }]);
    await f.ack(create);
    expect(await f.proof()).toEqual({ machineId: f.machineId });
    expect((await f.db.query("select 1 from runtime_enrolments")).rows).toHaveLength(0);
  });

  test("a superseded sandbox generation fences both dispatch and failure commit", async () => {
    const f = await launchFixture();
    const job = await f.claim();
    await f.db.query("update sandboxes set lifecycle_generation=2");
    const result = await f.run(job);
    expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
    expect((await f.db.query("select 1 from docker_host_jobs")).rows).toHaveLength(0);
    expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "starting" }]);
  });

  test.each([
    "update application_secrets set expires_at='-infinity'",
    "update credentials set status='revoked' where kind='openai'",
    "update docker_host_jobs set result_machine_id=null where bound_operation='create'",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts)",
  ])("no ticket or bootstrap is issued after %s", async (change) => {
    const f = await launchFixture();
    await f.step();
    await f.ack((await f.poll())!);
    await f.db.query(change);
    await f.step("fail");
    expect((await f.db.query("select 1 from runtime_enrolments")).rows).toHaveLength(0);
    expect((await f.db.query("select 1 from docker_host_jobs where bound_operation='bootstrap'")).rows).toHaveLength(0);
  });

  test.each([
    "update runtime_enrolments set enrolment_expires_at='-infinity'",
    "update readable_variables set version=version+1",
    "update application_secrets set version=version+1",
    "update credentials set status='revoked' where kind='openai'",
    "update durable_agents set status='archived',generation=generation+1",
    "update launch_templates set status='deleted'",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from durable_agents)",
  ])("existing tickets deny runtime access after %s", async (change) => {
    const f = await launchFixture();
    const intent = await f.bootstrap();
    await f.db.query(change);
    await expect(f.authority.enrol(intent.bootstrap.enrolmentToken)).rejects.toThrow("runtime_enrolment_denied");
    await f.step("fail");
    expect(await f.proof()).toEqual({ machineId: f.machineId });
    const { rows } = await f.db.query("select 1 from runtime_enrolments where configuration_enc is not null");
    expect(rows).toHaveLength(0);
  });

  test.each([
    ["ticket", "before bootstrap reporting", "select s.id,s.lifecycle_generation::text,s.provider_sandbox_id"],
    ["ticket", "before consumption", "select case when $5::boolean then configuration_enc"],
    ["launch", "before consumption", "select case when $5::boolean then configuration_enc"],
    ["launch", "before publication", "update public.runtime_enrolments set epoch=epoch+1"],
    ["ticket", "after publication", "from public.sandbox_transition("],
    ["launch", "after publication", "from public.sandbox_transition("],
    ["final lease", "after publication", "from public.sandbox_transition("],
    ["worker", "before commit", "set outcome=j.outcome||jsonb_build_object('docker_enrolment'"],
  ])("losing the %s %s leaves the durable grant unspent", async (deadline, phase, boundary) => {
    const f = await launchFixture(false);
    const ticket = (await f.bootstrap()).bootstrap.enrolmentToken;
    if (deadline === "final lease") await f.claim();
    let crossed = false;
    const sql: Sql = {
      ...f.sql,
      transaction: (work) =>
        f.store.transaction(async (tx) => {
          if (deadline === "ticket")
            await tx.query("update runtime_enrolments set enrolment_expires_at=now()+interval '1 minute'");
          if (deadline === "launch") await tx.query("update jobs set deadline_at=now()+interval '1 minute'");
          if (deadline === "final lease")
            await tx.query("update jobs set attempts=max_attempts,lease_until=now()+interval '1 minute'");
          const result = await work(
            shareTransactionWakes(tx, {
              async query<T>(query: string, params?: unknown[]) {
                const reply = await tx.query<T>(query, params);
                if (!crossed && query.includes(boundary)) {
                  crossed = true;
                  if (deadline === "worker") throw Error("interrupted");
                  await tx.query(`create function public.clock_timestamp() returns timestamptz language sql
                    as $$select now()+interval '2 minutes'$$`);
                  await tx.query("set local search_path=public,pg_catalog");
                }
                return reply;
              },
            }),
          );
          if (crossed) await tx.query("drop function public.clock_timestamp()");
          return result;
        }),
    };
    const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
    const exchange =
      phase === "before bootstrap reporting"
        ? authority.withBootstrap(ticket, async () => true)
        : authority.enrol(ticket);
    await expect(exchange.then(() => undefined)).rejects.toThrow(
      deadline === "worker" ? "interrupted" : "runtime_enrolment_denied",
    );
    expect(crossed).toBe(true);
    const { rows } = await f.db.query(`select s.status,r.epoch::int,r.runtime_hash is null as inactive,
      r.enrolment_hash is not null and r.configuration_enc is not null as unspent,
      exists(select 1 from sandbox_launch_stages where stage='enrolled') as enrolled,
      exists(select 1 from sandbox_transitions where to_status='ready') as published,
      exists(select 1 from jobs where outcome ? 'docker_enrolment') as recorded
      from sandboxes s join runtime_enrolments r on r.sandbox_id=s.id`);
    expect(rows).toEqual([
      {
        status: "starting",
        epoch: 0,
        inactive: true,
        unspent: true,
        enrolled: false,
        published: false,
        recorded: false,
      },
    ]);
    expect((await f.authority.enrol(ticket)).sandboxId).toBe(f.id);
  });

  test.each([
    ["create", "insert into public.docker_host_jobs"],
    ["ticket", "insert into public.runtime_enrolments"],
    ["bootstrap", "insert into public.docker_host_jobs"],
    ["cancellation", "update public.docker_host_jobs j set outcome='failed'"],
  ] as const)("interruption rolls back %s and permits recovery", async (phase, fault) => {
    const f = await launchFixture();
    if (phase !== "create") {
      await f.step();
      if (phase === "cancellation") await f.db.query("update jobs set deadline_at='-infinity'");
      else await f.ack((await f.poll())!);
    }
    let injected = false;
    const interrupt = (tx: Sql) =>
      shareTransactionWakes(tx, {
        async query<T>(query: string, params?: unknown[]) {
          const reply = await tx.query<T>(query, params);
          if (query.includes(fault)) {
            injected = true;
            throw Error("interrupted");
          }
          return reply;
        },
      });
    const interrupted: Sql = {
      ...f.sql,
      transaction: (work) => f.store.transaction((tx) => work(interrupt(tx))),
    };
    const job = await f.claim();
    const result = await f.run(job, interrupted);
    if (phase === "cancellation") {
      const jobs = createJobsStore(interrupted, ENCRYPTION_KEY);
      await expect(jobs.complete(job, f.worker, result)).rejects.toThrow("interrupted");
    }
    expect(injected).toBe(true);
    const changed = await f.db.query(
      `select 1 from runtime_enrolments union all select 1 from docker_host_jobs
        where cancelled_at is not null or bound_operation='bootstrap' or $1`,
      [phase === "create"],
    );
    expect(changed.rows).toHaveLength(0);
    await f.db.query("update jobs set lease_until='-infinity'");
    expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
    await f.step(phase === "cancellation" ? "fail" : "retry");
    if (phase === "cancellation") expect(await f.proof()).toBe("undispatched");
    else expect((await f.poll())?.operation).toBe(phase === "create" ? "create" : "bootstrap");
  });
});

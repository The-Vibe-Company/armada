import { expect, test } from "bun:test";
import { DOCKER_HOST_PROTOCOL, DOCKER_HOST_PROTOCOL_HEADER, officialSandboxImage } from "@armada/core";
import { dockerMachineJobId } from "../../core/src/docker-host-job.ts";
import { DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER, type DockerHostPollResponse } from "../../core/src/docker-host-wire.ts";
import { createDockerHostRoutes } from "../src/docker-host-routes.ts";
import {
  cancelDockerLaunchMailbox,
  createDockerHostStore,
  pruneCompletedDockerHostJobs,
} from "../src/docker-host-store.ts";
import { createDockerMachineGenerationBindings } from "../src/docker-machine-bindings.ts";
import { durableStore, hash } from "../src/durable-agents-store.ts";
import { createJobsStore, pruneCompletedJobs, recordResumeAuthority } from "../src/jobs/store.ts";
import { retentionMaintenanceJob, seedRetentionMaintenance } from "../src/retention-maintenance.ts";
import { failDockerStartup, transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { runDockerStop } from "./docker-stop.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL } from "./support.ts";

const database = rowOnlyDatabase();
const now = new Date("2026-12-26T12:00:00Z");
const cutoff = new Date("2026-12-19T12:00:00Z");
const old = "2026-11-01T12:00:00Z";
const machineId = "d".repeat(64);
const cleanup = ["create", "stop", "delete"] as const;
type Operation =
  | (typeof cleanup)[number]
  | "bootstrap"
  | "deleteDurableVolume"
  | "deletePhysical"
  | "resume"
  | "restore";

async function fixture() {
  const { db, people, openaiCredentialId } = await database();
  const sql = bunLikeSql(db);
  const owner = { orgId: people.org, userId: people.owner };
  const admin = { orgId: people.org, userId: people.admin };
  const hosts = createDockerHostStore(sql, ENCRYPTION_KEY);
  const registration = await hosts.issueRegistration(admin);
  const installationId = crypto.randomUUID();
  const { hostId, hostToken } = await hosts.exchangeRegistration(registration.registrationToken, installationId);
  await db.query("update docker_hosts set last_seen_at=now(),supports_durable_volume=true where id=$1", [hostId]);
  const templateId = crypto.randomUUID();
  await db.query(
    "insert into launch_templates(id,org_id,owner_id,scope,name,current_revision) values($1,$2,$3,'personal','actor',1)",
    [templateId, people.org, people.owner],
  );
  await db.query(
    "insert into launch_template_revisions(template_id,revision,definition,digest,created_by) values($1,1,$2,$3,$4)",
    [templateId, JSON.stringify({ provider: "docker", hostId }), hash(templateId), people.owner],
  );
  const jobs = createJobsStore(sql, ENCRYPTION_KEY);
  const actors = durableStore(sql, ENCRYPTION_KEY, jobs);
  const actor = await actors.transaction((tx) =>
    actors.create(tx, { id: crypto.randomUUID(), orgId: people.org }, people.owner, {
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
  const bindings = createDockerMachineGenerationBindings(sql, { hostId, installationId });
  async function backing(attach = true, snapshotId?: string) {
    const sandboxId = crypto.randomUUID();
    const daemon = await bindings.bind({ sandboxId, generation: 1 });
    const image = snapshotId ? `sha256:${"a".repeat(64)}` : officialSandboxImage();
    if (snapshotId)
      await db.query(
        `insert into docker_snapshots(id,org_id,owner_id,host_id,installation_id,name,visibility,config,request_hash,
          actor_epoch,issuer_epoch,generation,base_image,build_expires_at,status,image_id)
         values($1,$2,$3,$4,$5,'source','private','{}',$6,1,1,gen_random_uuid(),$7,now(),'ready',$8)`,
        [snapshotId, people.org, people.owner, hostId, installationId, hash(snapshotId), officialSandboxImage(), image],
      );
    await db.query(
      `insert into sandboxes(id,org_id,owner_id,provider,provider_sandbox_id,harness,status,docker_host_id,
         docker_installation_id,docker_generation,docker_image,expires_at,effective_ttl_seconds,docker_snapshot_id)
       values($1,$2,$3,'docker',$4,'codex','starting',$5,$6,$7,$8,now()+interval '1 hour',3600,$9)`,
      [
        sandboxId,
        people.org,
        people.owner,
        `armada-${installationId}-${hostId}-${sandboxId}-${daemon}`,
        hostId,
        installationId,
        daemon,
        image,
        snapshotId ?? null,
      ],
    );
    if (attach)
      await db.query(
        "update durable_agents set active_sandbox_id=$2,generation=generation+1,status='waking' where id=$1",
        [actor.id, sandboxId],
      );
    const id = (operation: Operation) =>
      operation === "create"
        ? daemon
        : operation === "resume" || operation === "restore"
          ? crypto.randomUUID()
          : dockerMachineJobId(daemon, operation);
    async function receipt(operation: Operation, outcome = "completed", requestId = id(operation)) {
      await db.query(
        `insert into docker_host_jobs(request_id,host_id,bound_sandbox_id,bound_actor_id,bound_actor_epoch,bound_operation,
           input_enc,outcome,created_at,completed_at,result_machine_id) values($1,$2,$3,$4,1,$5,$6,$7,$8,$8,$9)`,
        [
          requestId,
          hostId,
          sandboxId,
          people.owner,
          operation,
          Buffer.alloc(40, 1),
          outcome,
          old,
          (operation === "create" || operation === "restore") && outcome === "completed" ? machineId : null,
        ],
      );
    }
    const operations = async () =>
      (
        await db.query<{ bound_operation: string }>(
          "select bound_operation from docker_host_jobs where bound_sandbox_id=$1 order by position",
          [sandboxId],
        )
      ).rows.map((row) => row.bound_operation);
    return { sandboxId, daemon, id, receipt, operations, image };
  }
  async function detach() {
    await db.query("update durable_agents set status='sleeping',active_sandbox_id=null where id=$1", [actor.id]);
  }
  const prune = (limit?: number) => pruneCompletedDockerHostJobs(sql, cutoff, limit);
  return {
    db,
    sql,
    owner,
    admin,
    hosts,
    hostId,
    installationId,
    hostToken,
    jobs,
    actors,
    actor,
    backing,
    detach,
    prune,
    openaiCredentialId,
  };
}

test("maintenance keeps a cancelled create for a late host ACK and a non-retaining stop beyond the cutoff", async () => {
  const { db, sql, owner, hosts, hostId, installationId, hostToken, jobs, actor, backing, prune } = await fixture();
  const b = await backing();
  const incarnation = { sandboxId: b.sandboxId, generation: 1 };
  await db.query(
    `with backing as (
       update sandboxes set visibility='private',access_owner_id=owner_id,application_secret_tainted=true
       where id=$1 returning *
     ) insert into jobs(kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,
                         deadline_at,max_attempts,outcome)
     select 'launch',s.id,s.org_id,1,'launch',s.owner_id,'fixture',s.expires_at,3,
       jsonb_build_object('docker_actor_epoch',o.epoch::text,'docker_issuer_fence',h.owner_id::text||':'||i.epoch::text)
     from backing s join docker_hosts h on h.id=s.docker_host_id
     join mcp_actor_epochs o on o.org_id=s.org_id and o.user_id=s.owner_id
     join mcp_actor_epochs i on i.org_id=s.org_id and i.user_id=h.owner_id`,
    [b.sandboxId],
  );
  await hosts.submitMachineCreate(owner, {
    ...incarnation,
    source: { kind: "image", ref: b.image },
    computeTtlSeconds: 3600,
    size: null,
  });
  const route = createDockerHostRoutes(hosts, async () => ({ ok: false }));
  const response = await route(
    new Request(`${PUBLIC_URL}/api/docker-host/poll`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostToken}`,
        [DOCKER_HOST_PROTOCOL_HEADER]: String(DOCKER_HOST_PROTOCOL),
        [DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER]: "1",
        "x-armada-durable-volume": "1",
      },
      body: JSON.stringify({ installationId }),
    }),
  );
  expect(response?.status).toBe(200);
  const { job } = (await response!.json()) as DockerHostPollResponse;
  expect(job?.requestId).toBe(b.daemon);
  expect(job?.request.durableVolume?.actorId).toBe(actor.id);
  await cancelDockerLaunchMailbox(sql, b.sandboxId, "1");
  await b.receipt("bootstrap", "failed");
  const age = () =>
    db.query("update docker_host_jobs set completed_at=$2 where host_id=$1 and outcome is not null", [hostId, old]);
  await age();
  await seedRetentionMaintenance(jobs);
  const worker = crypto.randomUUID();
  const tick = (await jobs.claim("maintenance", worker, 30, 1))!;
  const logs: string[] = [];
  const result = await retentionMaintenanceJob(
    sql,
    undefined,
    (message) => logs.push(message),
    () => now,
  ).run(tick);
  expect(logs).toEqual([]);
  expect(await jobs.complete(tick, worker, result)).toBe(true);
  expect(await b.operations()).toEqual(["create"]);
  const complete = (operation: "create" | "stop" | "delete") =>
    hosts.complete(hostToken, installationId, {
      requestId: b.id(operation),
      outcome: "completed",
      ...(operation === "create" && { machineId }),
    });
  await complete("create");
  const request = { ...incarnation, machineId, retain: false };
  const adapter = () => createDockerHostStore(sql, ENCRYPTION_KEY).machineCleanup(owner);
  for (const phase of ["stop", "delete"] as const) {
    await age();
    expect(await prune()).toBe(0);
    await expect(adapter().stop(request)).rejects.toThrow("outcome is unknown");
    expect((await b.operations()).at(-1)).toBe(phase);
    await complete(phase);
  }
  await age();
  expect(await prune()).toBe(0);
  expect(await adapter().observe(request)).toEqual({ kind: "absent", receipt: { operation: "delete" } });
});

test("a failed wake without a machine cannot supersede the last allocation while the actor sleeps", async () => {
  const { db, backing, detach, prune } = await fixture();
  const first = await backing();
  for (const op of cleanup) await first.receipt(op);
  await detach();
  expect(await prune()).toBe(0);
  const failed = await backing();
  await failed.receipt("create", "failed");
  await detach();
  await prune();
  expect(await first.operations()).toEqual([...cleanup]);
  const next = await backing();
  await next.receipt("create");
  await db.query("update durable_agent_sandboxes set created_at=created_at-interval '1 day' where sandbox_id=$1", [
    next.sandboxId,
  ]);
  await prune();
  expect(await first.operations()).toEqual([]);
  expect(await failed.operations()).toEqual([]);
  expect(await next.operations()).toEqual(["create"]);
});

test("the latest compensated create keeps its exact delete chain alongside the last known machine", async () => {
  const { db, backing, detach, prune, actor } = await fixture();
  const original = await backing();
  await original.receipt("create");
  await detach();
  const failed = await backing();
  await failed.receipt("create", "failed");
  await failed.receipt("delete");
  await detach();
  expect(await prune()).toBe(0);
  const latest = await backing();
  await latest.receipt("create", "failed");
  await db.query("update docker_host_jobs set cancelled_at=completed_at where request_id=$1", [latest.daemon]);
  await latest.receipt("delete", "failed");
  await latest.receipt("delete", "completed", dockerMachineJobId(latest.id("delete"), "delete"));
  await latest.receipt("stop");
  await detach();
  const unrelated = await backing();
  await unrelated.receipt("create", "failed");
  await unrelated.receipt("delete", "completed", crypto.randomUUID());
  await detach();
  expect(await prune()).toBe(5);
  expect(await original.operations()).toEqual(["create"]);
  expect(await latest.operations()).toEqual(["create", "delete", "delete"]);
  await db.query("update durable_agents set status='archived',generation=generation+1 where id=$1", [actor.id]);
  await latest.receipt("deleteDurableVolume");
  expect(await prune()).toBe(4);
  expect(await prune()).toBe(1);
});

test("protected jobs do not consume the prune batch or exempt ordinary, unrelated or legacy jobs", async () => {
  const { backing, prune } = await fixture();
  const current = await backing();
  for (const op of ["create", "bootstrap", "stop", "delete"] as const) await current.receipt(op);
  for (const op of ["deletePhysical", "restore", "resume"] as const) await current.receipt(op);
  await current.receipt("bootstrap", "completed", dockerMachineJobId(crypto.randomUUID(), "bootstrap"));
  await current.receipt("delete", "completed", crypto.randomUUID());
  const ordinary = await backing(false);
  for (const op of cleanup) await ordinary.receipt(op);
  expect(await prune(1)).toBe(1);
  expect(await prune()).toBe(7);
  expect(await current.operations()).toEqual(["create", "bootstrap", "stop", "delete"]);
  expect(await ordinary.operations()).toEqual([]);
});

test.each([
  "update durable_agents set generation=generation+1",
  "update durable_agents set status='archived',generation=generation+2",
  "update sandboxes set lifecycle_generation=lifecycle_generation+1",
  `insert into docker_machine_bindings(sandbox_id,machine_generation,host_id,installation_id)
   select sandbox_id,machine_generation+1,host_id,installation_id from docker_machine_bindings`,
  "update docker_machine_bindings set installation_id=gen_random_uuid()",
  "update docker_hosts set installation_id=gen_random_uuid()",
  "update docker_host_jobs set bound_actor_id=(select owner_id from docker_hosts) where bound_operation='bootstrap'",
  "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 where bound_operation='bootstrap'",
  "update docker_host_jobs set result_machine_id=null where bound_operation='create'",
])("maintenance releases stale bootstrap evidence after %s", async (change) => {
  const { db, backing, prune } = await fixture();
  const b = await backing();
  await b.receipt("create");
  await b.receipt("bootstrap");
  await db.query(change);
  await prune();
  expect(await b.operations()).not.toContain("bootstrap");
});

test("the stop and delete receipts include only retries reachable from their exact machine operation", async () => {
  const { backing, detach, prune } = await fixture();
  const b = await backing();
  await b.receipt("create");
  for (const op of ["stop", "delete"] as const) {
    const retry = dockerMachineJobId(b.id(op), op);
    await b.receipt(op, "failed");
    await b.receipt(op, "failed", retry);
    await b.receipt(op, "completed", dockerMachineJobId(retry, op));
    const other = crypto.randomUUID();
    await b.receipt(op, "failed", other);
    await b.receipt(op, "completed", dockerMachineJobId(other, op));
  }
  expect(await prune()).toBe(4);
  await detach();
  expect(await prune()).toBe(0);
  expect(await b.operations()).toEqual(["create", "stop", "stop", "stop", "delete", "delete", "delete"]);
});

async function snapshotCreate() {
  const a = await fixture();
  const { db, owner, hosts, hostId, installationId, hostToken } = a;
  const snapshot = { id: crypto.randomUUID(), ownerId: owner.userId, visibility: "private" };
  const b = await a.backing(false, snapshot.id);
  const target = { sandboxId: b.sandboxId, generation: 1, machineId };
  const scope = { actor: owner, hostId, installationId };
  const adapter = () => createDockerHostStore(a.sql, ENCRYPTION_KEY).machine(scope);
  const poll = () =>
    hosts.poll(hostToken, installationId, undefined, false, undefined, undefined, null, null, [], null, true, true);
  const ack = (requestId: string, outcome: "completed" | "failed", id?: string) =>
    hosts.complete(hostToken, installationId, { requestId, outcome, ...(id && { machineId: id }) });
  const age = () =>
    db.query("update docker_host_jobs set completed_at=$2 where bound_sandbox_id=$1 and outcome is not null", [
      b.sandboxId,
      old,
    ]);
  await hosts.submitMachineCreate(owner, {
    sandboxId: b.sandboxId,
    generation: 1,
    source: { kind: "snapshot", ref: snapshot.id },
    computeTtlSeconds: 3600,
    size: null,
  });
  const create = await poll();
  expect(create).toMatchObject({ operation: "create", requestId: b.daemon, request: { snapshot } });
  return { ...a, ...b, target, scope, adapter, poll, ack, age, original: create!.request };
}

async function stoppedSnapshot(retryAdminStop = false) {
  const a = await snapshotCreate();
  await a.ack(a.daemon, "completed", machineId);
  const run = () => runDockerStop(a.sql, ENCRYPTION_KEY, a.sandboxId);
  if (retryAdminStop) {
    await a.hosts.enqueueStop(a.admin, a.sandboxId, crypto.randomUUID());
    expect((await run()).status).toBe("retry");
    const first = await a.poll();
    expect(first?.requestId).toBe(a.id("stop"));
    await a.ack(first!.requestId, "failed");
    expect((await run()).status).toBe("fail");
  }
  await a.hosts.enqueueStop(a.owner, a.sandboxId, crypto.randomUUID());
  expect((await run()).status).toBe("retry");
  const stop = await a.poll();
  expect(stop).toMatchObject({ operation: "stop", request: a.original });
  if (retryAdminStop) expect(stop?.requestId).toBe(dockerMachineJobId(a.id("stop"), "stop"));
  await a.ack(stop!.requestId, "completed", machineId);
  expect((await run()).status).toBe("done");
  expect(await a.adapter().observe(a.target)).toMatchObject({ kind: "present", phase: "stopped" });
  return a;
}

async function queuedRestore() {
  const a = await stoppedSnapshot();
  const { db, sql, sandboxId, hosts, owner } = a;
  const {
    rows: [row],
  } = await db.query<{ expires_at: Date; lifecycle_generation: number }>(
    "update sandboxes set credential_id=$2,credential_version=1 where id=$1 returning expires_at,lifecycle_generation",
    [sandboxId, a.openaiCredentialId],
  );
  const expiresAt = row!.expires_at.toISOString();
  const moved = await transitionSandbox(sql, {
    sandboxId,
    expectedGeneration: row!.lifecycle_generation,
    fromStates: ["stopped"],
    toState: "starting",
    actor: "resume_admission",
    code: "runtime_resume_job_admitted",
    effects: [{ kind: "resume", idem_key: "docker", max_attempts: 2, deadline_at: expiresAt }],
  });
  if (moved.kind !== "applied") throw new Error("Missing snapshot resume.");
  const { generation } = moved;
  expect(
    await recordResumeAuthority(sql, sandboxId, generation, crypto.randomUUID(), expiresAt, {}, undefined, true),
  ).toBe(true);
  const worker = crypto.randomUUID();
  const claim = (await a.jobs.claim("resume", worker, 30, 1))!;
  const { predecessor, ttl } = await hosts.resumeMachineTarget(owner, claim);
  const machine = hosts.machine({ ...a.scope, restoreClaim: claim });
  await expect(
    machine.resume({ sandboxId, generation, size: null, computeTtlSeconds: ttl, predecessor }),
  ).rejects.toMatchObject({ outcome: "pending" });
  const replacement = { sandboxId, generation, machineId: "c".repeat(64) };
  return { ...a, claim, worker, replacement };
}

async function deliveredRestore() {
  const a = await queuedRestore();
  const restore = await a.poll();
  if (restore?.operation !== "restore") throw new Error("Missing snapshot restore.");
  expect(restore.predecessor).toEqual({ request: a.original, machineId });
  expect(restore.request.snapshot).toEqual(a.original.snapshot);
  return { ...a, restore };
}

test("a failed snapshot create keeps the frozen HOME identity until authorized cleanup", async () => {
  const a = await snapshotCreate();
  await a.ack(a.daemon, "failed");
  expect(
    (await a.db.query("select outcome,cancelled_at from docker_host_jobs where request_id=$1", [a.daemon])).rows,
  ).toEqual([{ outcome: "failed", cancelled_at: null }]);
  await a.age();
  await a.prune(1);
  expect(await a.adapter().observe(a.target)).toEqual({ kind: "unknown" });
  const { requestId } = await a.hosts.enqueueCleanup(a.owner, a.sandboxId, { operation: "delete" });
  expect(await a.poll()).toEqual({ operation: "delete", requestId, request: a.original });
  await a.ack(requestId, "completed");
  await a.age();
  expect(await a.prune()).toBe(2);
});

test("a snapshot stop retry keeps the original authorized admin attempt in the chain", async () => {
  const a = await stoppedSnapshot(true);
  await a.age();
  await a.prune(1);
  expect(await a.adapter().observe(a.target)).toMatchObject({ kind: "present", phase: "stopped" });
  expect(await a.operations()).toEqual(["create", "stop", "stop"]);
});

test("a delivered snapshot restore survives maintenance before adoption and supersedes its source", async () => {
  const a = await deliveredRestore();
  const { restore, replacement } = a;
  await a.ack(restore.requestId, "completed", replacement.machineId);
  await a.age();
  await a.prune(1);
  expect(await a.adapter().observe(replacement)).toMatchObject({ kind: "present", machine: replacement });
  expect(await a.hosts.attachMachineRestore(a.owner, a.claim)).toEqual(replacement);
  expect(await a.prune(1)).toBe(1);
  expect(await a.prune(1)).toBe(1);
  expect(await a.operations()).toEqual(["restore"]);
  expect(await a.adapter().observe(a.target)).toEqual({ kind: "unknown" });
  await a.hosts.cleaned(a.hostToken, a.installationId, { requestId: restore.requestId });
  expect(await a.prune(1)).toBe(1);
});

test("a snapshot restore cancelled before pickup releases its intent", async () => {
  const a = await queuedRestore();
  expect(await a.jobs.complete(a.claim, a.worker, { status: "fail", reason: "interrupted" })).toBe(true);
  expect(await a.poll()).toBeNull();
  await a.age();
  expect(await a.prune(1)).toBe(1);
  expect(await a.operations()).toEqual(["create", "stop"]);
});

test("a stop overtaking snapshot adoption retains the replacement for later HOME deletion", async () => {
  const a = await deliveredRestore();
  const { restore, replacement, sandboxId } = a;
  await a.ack(restore.requestId, "completed", replacement.machineId);
  expect(await a.jobs.complete(a.claim, a.worker, { status: "retry", after: now })).toBe(true);
  await a.hosts.enqueueStop(a.owner, sandboxId, crypto.randomUUID());
  await a.age();
  await a.prune(1);
  const run = () => runDockerStop(a.sql, ENCRYPTION_KEY, sandboxId);
  expect((await run()).status).toBe("retry");
  const stop = dockerMachineJobId(restore.requestId, "stop");
  expect(await a.poll()).toEqual({ operation: "stop", requestId: stop, request: restore.request });
  await a.ack(stop, "completed", replacement.machineId);
  expect((await run()).status).toBe("done");
  await a.age();
  expect(await a.prune()).toBe(2);
  expect(await a.adapter().observe(replacement)).toMatchObject({ kind: "present", phase: "stopped" });
  const { requestId } = await a.hosts.enqueueCleanup(a.owner, sandboxId, { operation: "delete" });
  expect(await a.poll()).toEqual({ operation: "delete", requestId, request: restore.request });
  await a.ack(requestId, "completed");
  await a.age();
  expect(await a.prune()).toBe(3);
});

test("a late restore ACK after failed resume redirects snapshot cleanup to the replacement", async () => {
  const a = await deliveredRestore();
  const { restore, replacement } = a;
  expect(await a.jobs.complete(a.claim, a.worker, { status: "fail", reason: "interrupted" })).toBe(true);
  expect(await a.poll()).toBeNull();
  expect(
    await failDockerStartup(a.sql, a.sandboxId, replacement.generation, "docker_startup_failed", "Interrupted"),
  ).toBe(true);
  await a.age();
  await a.prune(1);
  expect(await a.hosts.restoreRecoveryForHost(a.hostToken, a.installationId, [])).toEqual(restore);
  await a.ack(restore.requestId, "completed", replacement.machineId);
  await a.age();
  await a.prune(1);
  const { requestId } = await a.hosts.enqueueCleanup(a.owner, a.sandboxId, { operation: "delete" });
  await a.prune();
  expect(await a.poll()).toEqual({ requestId, operation: "delete", request: restore.request });
  await a.ack(requestId, "completed");
  await a.age();
  expect(await a.prune()).toBe(2);
});

test("a delivered restore without a machine ID fences predecessor cleanup only in its adoption window", async () => {
  const a = await deliveredRestore();
  await a.ack(a.restore.requestId, "completed");
  expect(
    await failDockerStartup(a.sql, a.sandboxId, a.replacement.generation, "docker_startup_failed", "Interrupted"),
  ).toBe(true);
  await a.age();
  await a.prune(1);
  expect(await a.adapter().observe(a.replacement)).toEqual({ kind: "unknown" });
  await expect(a.hosts.enqueueCleanup(a.owner, a.sandboxId, { operation: "delete" })).rejects.toMatchObject({
    outcome: "pending",
  });
  await a.db.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [a.sandboxId]);
  expect(await a.prune(1)).toBe(1);
  expect(await a.operations()).toEqual(["create", "stop"]);
});

test.each(["physical-only", "physical-and-retained"] as const)(
  "snapshot %s deletion never exposes a retained stop across single-row batches",
  async (scope) => {
    const a = await stoppedSnapshot();
    const removal = { ...a.target, scope };
    const remover = a.hosts.machine({ ...a.scope, actor: scope === "physical-only" ? a.owner : a.admin });
    const remove = async () => {
      await expect(remover.delete(removal)).rejects.toMatchObject({ outcome: "pending" });
      const job = await a.poll();
      expect(job).toMatchObject({
        operation: scope === "physical-only" ? "deletePhysical" : "delete",
        request: a.original,
      });
      return job!.requestId;
    };
    if (scope === "physical-only") {
      const first = await remove();
      await a.ack(first, "failed");
      await a.age();
      await a.prune(1);
      expect(await a.adapter().observe(a.target)).toEqual({ kind: "unknown" });
    }
    const requestId = await remove();
    await a.ack(requestId, "completed");
    const absent = { kind: "absent", receipt: { operation: "delete" } } as const;
    expect(await a.adapter().observe(a.target)).toEqual(absent);
    await a.age();
    await a.receipt("bootstrap", "failed");
    await a.receipt("delete", "completed", crypto.randomUUID());
    for (let i = 0; i < (scope === "physical-only" ? 3 : 2); i++) {
      expect(await a.prune(1)).toBe(1);
      expect(await a.adapter().observe(a.target)).toEqual(absent);
    }
    expect(await a.prune(1)).toBe(0);
    await remover.delete(removal);
    await a.hosts.cleaned(a.hostToken, a.installationId, { requestId: a.daemon });
    for (let i = 0; i < 3; i++) {
      expect(await a.prune(1)).toBe(1);
      expect((await a.adapter().observe(a.target)).kind).not.toBe("present");
    }
    expect(await a.operations()).toEqual([]);
  },
);

test("ordinary snapshot cleanup keeps its private descriptor through cancellation, late ACK and a long stop", async () => {
  const { db, sql, hosts, owner, hostToken, installationId, backing, prune } = await fixture();
  const snapshotId = crypto.randomUUID();
  const b = await backing(false, snapshotId);
  await hosts.submitMachineCreate(owner, {
    sandboxId: b.sandboxId,
    generation: 1,
    source: { kind: "snapshot", ref: snapshotId },
    computeTtlSeconds: 3600,
    size: null,
  });
  expect((await hosts.poll(hostToken, installationId))?.requestId).toBe(b.daemon);
  await cancelDockerLaunchMailbox(sql, b.sandboxId, "1");
  await db.query("update docker_host_jobs set completed_at=$2 where request_id=$1", [b.daemon, old]);
  expect(await prune()).toBe(0);
  await hosts.complete(hostToken, installationId, { requestId: b.daemon, outcome: "completed", machineId });
  await db.query("update sandboxes set status='stopped',lifecycle_generation=2,stopped_at=$2 where id=$1", [
    b.sandboxId,
    old,
  ]);
  await db.query("update docker_host_jobs set completed_at=$2 where request_id=$1", [b.daemon, old]);
  await b.receipt("stop");
  await b.receipt("bootstrap");
  expect(await prune()).toBe(1);
  const { requestId } = await hosts.enqueueCleanup(owner, b.sandboxId, { operation: "delete" });
  const job = await hosts.poll(hostToken, installationId);
  expect(job?.request.snapshot).toEqual({ id: snapshotId, ownerId: owner.userId, visibility: "private" });
  await hosts.complete(hostToken, installationId, { requestId, outcome: "completed" });
  await db.query("update docker_host_jobs set completed_at=$2 where request_id=$1", [requestId, old]);
  expect(await prune()).toBe(3);
  expect(await b.operations()).toEqual([]);
});

test("only the adopted snapshot restore survives until physical cleanup", async () => {
  const { db, backing, prune } = await fixture();
  const b = await backing(false, crypto.randomUUID());
  await b.receipt("create", "completed", crypto.randomUUID());
  await b.receipt("deletePhysical", "completed", crypto.randomUUID());
  await b.receipt("restore", "completed", b.daemon);
  await b.receipt("restore", "completed", crypto.randomUUID());
  expect(await prune()).toBe(3);
  expect((await db.query("select request_id from docker_host_jobs")).rows).toEqual([{ request_id: b.daemon }]);
  await db.query("update sandboxes set status='deleted',deleted_at=$2 where id=$1", [b.sandboxId, old]);
  expect(await prune()).toBe(1);
});

test("archive confirmation survives a delayed wake commit and releases every aged receipt in small batches", async () => {
  const { db, actors, actor, backing, detach, prune } = await fixture();
  const b = await backing();
  for (const op of cleanup) await b.receipt(op);
  await detach();
  await actors.transaction(async (tx) => actors.archive(tx, (await actors.read(tx, actor, true))!));
  await b.receipt("deleteDurableVolume", "failed");
  const removal = b.id("deleteDurableVolume");
  await db.query("update docker_host_jobs set cancelled_at=completed_at where request_id=$1", [removal]);
  expect(await prune()).toBe(0);
  await db.query("update docker_host_jobs set outcome='completed',cancelled_at=null where request_id=$1", [removal]);
  expect(await prune()).toBe(0);
  await db.query("update jobs set state='done' where durable_actor_id=$1 and kind='durable_wake'", [actor.id]);
  for (let count = 0; count < 4; count++) expect(await prune(1)).toBe(1);
  expect(await b.operations()).toEqual([]);
});

test("archive on a later unallocated binding releases prior evidence without resurrecting a skipped create", async () => {
  const { db, backing, detach, prune, actor } = await fixture();
  const prior = await backing();
  await prior.receipt("create");
  await detach();
  const last = await backing();
  for (const op of cleanup) await last.receipt(op);
  await detach();
  const failed = await backing();
  await failed.receipt("create", "failed");
  await detach();
  await db.query("update durable_agents set status='archived',generation=generation+1 where id=$1", [actor.id]);
  await db.query("update docker_host_jobs set completed_at=$2 where request_id=$1", [
    prior.daemon,
    cutoff.toISOString(),
  ]);
  await prior.receipt("deleteDurableVolume");
  await failed.receipt("deleteDurableVolume");
  await db.query(
    `update docker_host_jobs j set bound_actor_id=h.owner_id from docker_hosts h
     where h.id=j.host_id and j.request_id=$1`,
    [failed.id("deleteDurableVolume")],
  );
  await prune();
  expect(await last.operations()).toEqual([...cleanup]);
  expect(await failed.operations()).toEqual([]);
  await failed.receipt("deleteDurableVolume");
  await prune();
  expect(await last.operations()).toEqual([]);
  expect(await failed.operations()).toEqual(["deleteDurableVolume"]);
  await db.query("update docker_host_jobs set completed_at=$2 where request_id=$1", [prior.daemon, old]);
  expect(await prune(1)).toBe(1);
  expect(await prune(1)).toBe(1);
  expect((await db.query("select 1 from docker_host_jobs")).rows).toEqual([]);
});

test("launch payload counters exclude a durable Docker removal proof in the same batch", async () => {
  const { db, sql, backing, actor } = await fixture();
  const b = await backing();
  await b.receipt("create");
  await db.query("update sandboxes set status='failed',stopped_at=$2,lifecycle_generation=2 where id=$1", [
    b.sandboxId,
    old,
  ]);
  await db.query(
    `insert into jobs(kind,sandbox_id,org_id,generation,idem_key,state,deadline_at,max_attempts,created_at,
         request_owner_id,request_digest,outcome,payload_enc)
     select kind,$1,$2,generation,kind,'done',$3,1,$3,
       case when kind='launch' then $6::uuid end,case when kind='launch' then 'digest' end,
       case when kind='stop' then jsonb_build_object('docker_removed',$4::text) end,$5
     from (values ('launch',1),('launch_initial_turn',1),('stop',2)) as evidence(kind,generation)`,
    [b.sandboxId, actor.orgId, old, b.daemon, Buffer.alloc(40, 1), actor.ownerId],
  );
  expect(await pruneCompletedJobs(sql, cutoff, now)).toEqual({ jobsDeleted: 0, launchPayloadsCleared: 2 });
  const { rows } = await db.query(
    "select idem_key,outcome->>'docker_removed' as proof from jobs where sandbox_id=$1 and payload_enc is null order by kind",
    [b.sandboxId],
  );
  expect(rows).toEqual([
    { idem_key: "launch", proof: null },
    { idem_key: "launch_initial_turn", proof: null },
    { idem_key: "stop", proof: b.daemon },
  ]);
  expect(await pruneCompletedJobs(sql, cutoff, now)).toEqual({ jobsDeleted: 0, launchPayloadsCleared: 0 });
});

test("the exact stop proof survives owner withdrawal and archive until its allocation is pruned", async () => {
  const { db, sql, owner, backing, actor, actors, detach, prune: pruneHost } = await fixture();
  const b = await backing();
  await b.receipt("create");
  const ordinary = await backing(false);
  await db.query("update sandboxes set status='failed',stopped_at=$3,lifecycle_generation=2 where id in ($1,$2)", [
    b.sandboxId,
    ordinary.sandboxId,
    old,
  ]);
  await db.query(
    `insert into jobs(kind,sandbox_id,org_id,generation,idem_key,state,deadline_at,max_attempts,created_at,outcome,payload_enc)
     select kind,sandbox_id,$1,generation,label,state,$2,1,$2,jsonb_build_object('docker_removed',removed),$7
     from (values
       ('stop',$3::uuid,2,'proof','done',$4::text),
       ('stop',$3,1,'stale','done',$4),
       ('stop',$3,2,'unrelated','done',null),
       ('stop',$3,2,'wrong-machine','done',$6::text),
       ('stop',$3,2,'failure','failed',$4),
       ('resume',$3,2,'resume','done',$4),
       ('stop',$5::uuid,2,'ordinary','done',$6)
     ) as evidence(kind,sandbox_id,generation,label,state,removed)`,
    [actor.orgId, old, b.sandboxId, b.daemon, ordinary.sandboxId, ordinary.daemon, Buffer.alloc(40, 1)],
  );
  const prune = () => pruneCompletedJobs(sql, cutoff, now);
  await db.query("delete from members where org_id=$1 and user_id=$2", [owner.orgId, owner.userId]);
  expect(await pruneHost()).toBe(0);
  expect(await prune()).toEqual({ jobsDeleted: 6, launchPayloadsCleared: 0 });
  expect((await db.query("select idem_key,payload_enc is null as cleared from jobs where kind='stop'")).rows).toEqual([
    { idem_key: "proof", cleared: true },
  ]);
  await detach();
  expect((await prune()).jobsDeleted).toBe(0);
  await actors.transaction(async (tx) => actors.archive(tx, (await actors.read(tx, actor, true))!));
  expect((await prune()).jobsDeleted).toBe(0);
  await b.receipt("deleteDurableVolume");
  await db.query("update jobs set state='done' where durable_actor_id=$1 and kind='durable_wake'", [actor.id]);
  expect(await pruneHost()).toBe(1);
  expect((await prune()).jobsDeleted).toBe(1);
});

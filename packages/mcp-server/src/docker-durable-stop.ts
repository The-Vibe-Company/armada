import type { SandboxStatus, Sql } from "@armada/core";
import { cancelDockerLaunchMailbox } from "./docker-launch-mailbox.ts";
import type { Actor } from "./durable-agents-store.ts";
import type { createJobsStore } from "./jobs/store.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import { transitionSandbox } from "./sandbox-lifecycle.ts";

const actorFence = ["id", "orgId", "ownerId", "generation", "status"] as const;
type Owner = Pick<Actor, (typeof actorFence)[number] | "activeSandboxId">;
type Jobs = Pick<ReturnType<typeof createJobsStore>, "enqueue">;
export const DURABLE_DOCKER_STOP_ATTEMPTS = 30;

type Backing = Owner & {
  activeSandboxId: string;
  sandboxStatus: SandboxStatus;
  lifecycle: string;
  hostId: string;
  issuerId: string;
  revoked: boolean;
  installationId: string;
  daemonGeneration: string;
  machineGeneration: string;
  machineId: string;
  actorEpoch: string;
  attached: boolean;
  removed: boolean;
  pending: string | null;
};

type Allocation =
  | { machineId: string }
  | {
      pendingCreate: {
        launchId: string;
        actorGeneration: number;
        ownerEpoch: string;
        issuerFence: string;
        pickedUp: boolean | null;
      };
    };

export type DurableDockerStop = Pick<
  Backing,
  "hostId" | "installationId" | "ownerId" | "orgId" | "machineGeneration" | "daemonGeneration"
> & { durableDocker: string; expired: boolean; removeOnly?: true } & Allocation;

type HostCommand = {
  requestId: string;
  outcome: string | null;
  cancelled: boolean;
  ownerId: string;
  epoch: string;
  hostId: string;
  machineId: string | null;
  absentMachineId: string | null;
  inputHash: string;
};

// WARNING: The stop lease follows the sandbox generation. The daemon addresses the original create.
export async function durableDockerTarget(sql: Sql, jobId: string) {
  const { rows } = await sql.query<{
    machineGeneration: string;
    machineId: string | null;
    issuer: string;
    ownerEpoch: string | null;
    removalSource: string | null;
    commands: Partial<Record<"create" | "stop" | "delete", HostCommand>> | null;
  }>(
    `select b.machine_generation::text as "machineGeneration",c.result_machine_id as "machineId",
       h.owner_id as issuer,c.bound_actor_epoch::text as "ownerEpoch",p.id as "removalSource",
       (select jsonb_object_agg(r.bound_operation,jsonb_build_object(
          'requestId',r.request_id,'outcome',r.outcome,'cancelled',r.cancelled_at is not null,
          'ownerId',r.bound_actor_id,'epoch',r.bound_actor_epoch::text,'hostId',r.host_id,
          'machineId',r.result_machine_id,'absentMachineId',r.absent_machine_id,'inputHash',sha256(r.input_enc)))
        from (select distinct on (bound_operation) * from public.docker_host_jobs
          where bound_sandbox_id=s.id and bound_operation in ('create','stop','delete')
          order by bound_operation,position desc) r) as commands
     from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
     join public.docker_hosts h on h.id=s.docker_host_id and h.org_id=s.org_id and h.installation_id=s.docker_installation_id
       and h.hash is not null and h.registration_hash is null
     join public.docker_machine_bindings b on b.sandbox_id=s.id and b.host_id=h.id
       and b.installation_id=h.installation_id and b.daemon_generation=s.docker_generation
       and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
     left join public.docker_host_jobs c on c.request_id=b.daemon_generation and c.host_id=b.host_id
       and c.bound_operation='create' and c.bound_actor_id=s.owner_id and c.bound_sandbox_id=s.id
       and c.outcome='completed' and c.cancelled_at is null and c.result_machine_id ~ '^[0-9a-f]{64}$'
     left join public.jobs p on p.kind='stop' and p.state='done' and p.sandbox_id=s.id and p.org_id=s.org_id
       and p.generation=j.generation and p.outcome->>'docker_removal_job'=j.id::text
     where j.id=$1 and s.status in ('stopping','failed','stopped')
       and s.lifecycle_generation between b.machine_generation and b.machine_generation+1
       and (p.id is not null)=(j.request_owner_id is null and
         j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'stop',s.id,j.generation,'remove:'||b.daemon_generation))
       and not exists(select 1 from public.docker_machine_bindings newer where newer.sandbox_id=s.id
         and newer.machine_generation>b.machine_generation)
       and not exists(select 1 from public.jobs r where r.sandbox_id=s.id and r.kind='resume' and r.state in ('queued','leased'))
       and not exists(select 1 from public.docker_host_jobs r where r.bound_sandbox_id=s.id and r.bound_operation='restore')`,
    [jobId],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

export function durableStopOptions(orgId: string, now: () => number) {
  return { orgId, maxAttempts: DURABLE_DOCKER_STOP_ATTEMPTS, deadline: new Date(now() + 120_000) };
}

export async function lockCancelledDockerLaunch(
  tx: Sql,
  sandboxId: string,
  intent: Extract<DurableDockerStop, { pendingCreate: unknown }>,
) {
  const { pendingCreate } = intent;
  const { rows } = await tx.query(
    `select 1 from public.jobs where id=$1 and kind='launch' and sandbox_id=$2 and generation=$3
       and org_id=$4 and request_owner_id=$5 and outcome->>'docker_actor_epoch'=$6
       and outcome->>'docker_issuer_fence'=$7 and not (outcome ? 'docker_enrolment')
       and deadline_at<=clock_timestamp() for share`,
    [
      pendingCreate.launchId,
      sandboxId,
      intent.machineGeneration,
      intent.orgId,
      intent.ownerId,
      pendingCreate.ownerEpoch,
      pendingCreate.issuerFence,
    ],
  );
  return rows.length === 1;
}

export async function dockerBacking(tx: Sql, sandboxId: string, generation: number | string, includeRemoved = false) {
  const { rows } = await tx.query<Backing>(
    `select a.id,a.org_id as "orgId",a.owner_id as "ownerId",a.status,a.generation,s.id as "activeSandboxId",
       s.status as "sandboxStatus",s.lifecycle_generation::text as lifecycle,b.host_id as "hostId",
       h.owner_id as "issuerId",h.revoked_at is not null as revoked,
       b.installation_id as "installationId",b.daemon_generation as "daemonGeneration",
       b.machine_generation::text as "machineGeneration",c.result_machine_id as "machineId",
       c.bound_actor_epoch::text as "actorEpoch",
       (a.active_sandbox_id=s.id and a.generation=d.generation+case when a.status='archived' then 1 else 0 end
         and not exists(select 1 from public.durable_agent_sandboxes newer
           where newer.actor_id=a.id and newer.generation>d.generation)) as attached,
       (select j.id from public.jobs j where j.sandbox_id=s.id and j.org_id=s.org_id and j.generation=s.lifecycle_generation
         and j.kind='stop' and j.state in ('queued','leased') limit 1) as pending,
       (s.status in ('stopped','failed','deleted') and s.stopped_at is not null and (exists(
         select 1 from public.jobs j where j.sandbox_id=s.id and j.org_id=s.org_id and j.kind='stop'
           and j.generation=s.lifecycle_generation and j.state='done' and j.outcome->>'docker_removed'=b.daemon_generation::text
       ) or (s.status='deleted' and s.deleted_at is not null and exists(
         select 1 from public.sandbox_transitions t where t.sandbox_id=s.id and t.generation=s.lifecycle_generation
           and t.to_status='deleted' and t.actor='docker_host' and t.code in ('retention_elapsed','disk_pressure')
       )))) as removed
     from public.sandboxes s join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     join public.durable_agents a on a.id=d.actor_id and a.org_id=s.org_id and a.owner_id=s.owner_id
       and a.generation>=d.generation
       and a.provider='docker' and a.docker_host_id=s.docker_host_id and a.docker_installation_id=s.docker_installation_id
     join public.docker_hosts h on h.id=a.docker_host_id and h.installation_id=a.docker_installation_id
       and h.org_id=a.org_id and h.hash is not null and h.registration_hash is null
     join public.docker_machine_bindings b on b.host_id=h.id and b.installation_id=h.installation_id
       and b.sandbox_id=s.id and b.daemon_generation=s.docker_generation
     join public.docker_host_jobs c on c.request_id=b.daemon_generation and c.host_id=b.host_id and c.bound_sandbox_id=s.id
       and c.bound_actor_id=a.owner_id and c.bound_operation='create' and c.outcome='completed'
       and c.cancelled_at is null and c.result_machine_id ~ '^[0-9a-f]{64}$'
     where s.id=$1 and s.provider='docker' and s.lifecycle_generation=$2
       and s.lifecycle_generation between b.machine_generation and b.machine_generation+
         case when s.status='deleted' then 2 when s.status in ('stopping','failed','stopped') then 1 else 0 end
       and not exists(select 1 from public.docker_machine_bindings later where later.sandbox_id=s.id
         and later.machine_generation>b.machine_generation)
       and not exists(select 1 from public.jobs r where r.sandbox_id=s.id and r.kind='resume' and r.state in ('queued','leased'))
       and not exists(select 1 from public.docker_host_jobs r where r.bound_sandbox_id=s.id and r.bound_operation='restore')
     for update of s`,
    [sandboxId, generation],
  );
  const backing = rows[0];
  return backing?.attached || (includeRemoved && backing?.removed) ? backing : undefined;
}

export async function enqueueBackingStop(
  tx: Sql,
  jobs: Jobs,
  target: Omit<Backing, "status" | "issuerId" | "revoked" | "actorEpoch" | "machineId"> & Allocation,
  trigger: "wake" | "manual" | "expiry",
  now = Date.now,
  request?: { id: string; ownerId: string; digest: string },
) {
  if (target.pending) return target.pending;
  const sandboxId = target.activeSandboxId;
  if (!target.attached || target.removed || target.sandboxStatus === "deleted") return null;
  let generation = requireGenerationHeadroom(target.lifecycle, 0);
  if (["starting", "ready", "running"].includes(target.sandboxStatus)) {
    const drained = trigger === "wake" && target.sandboxStatus !== "starting";
    const moved = await transitionSandbox(tx, {
      sandboxId,
      expectedGeneration: requireGenerationHeadroom(generation, 1),
      fromStates: [target.sandboxStatus],
      toState: "stopping",
      actor: drained ? "finish" : "owner",
      code: drained ? "agent_finished" : "docker_stop_admitted",
      effects: [],
    });
    if (moved.kind === "conflict") return null;
    generation = moved.generation;
  }
  const { hostId, installationId, ownerId, orgId, machineGeneration, daemonGeneration } = target;
  await cancelDockerLaunchMailbox(tx, sandboxId, machineGeneration);
  const payload: DurableDockerStop = {
    durableDocker: target.id,
    hostId,
    installationId,
    ownerId,
    orgId,
    machineGeneration,
    daemonGeneration,
    ...("machineId" in target ? { machineId: target.machineId } : { pendingCreate: target.pendingCreate }),
    expired: trigger === "expiry",
  };
  const requestId = request?.id ?? `durable:${target.id}:${target.generation}:${trigger}`;
  const options = {
    ...durableStopOptions(orgId, now),
    ...(request && { request }),
    ...(trigger === "manual" && { manualStopActorId: target.id }),
  };
  return jobs.enqueue("stop", sandboxId, generation, requestId, payload, options, tx);
}

export const requestDurableDockerStop: (
  tx: Sql,
  jobs: Jobs,
  actor: Owner,
  sandboxGeneration: string | number,
  now?: () => number,
) => Promise<"removed" | "pending" | "unknown"> = async (tx, jobs, actor, sandboxGeneration, now = Date.now) => {
  if (!actor.activeSandboxId) return "unknown";
  const target = await dockerBacking(tx, actor.activeSandboxId, sandboxGeneration);
  if (!target || actorFence.some((field) => target[field] !== actor[field])) return "unknown";
  if (target.pending) return "pending";
  if (target.removed) return "removed";
  const jobId = await enqueueBackingStop(tx, jobs, target, "wake", now);
  if (!jobId) return "unknown";
  const { rows } = await tx.query("select 1 from public.jobs where id=$1 and state in ('queued','leased')", [jobId]);
  return rows.length ? "pending" : "unknown";
};

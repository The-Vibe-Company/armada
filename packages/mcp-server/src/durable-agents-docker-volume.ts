import type { Sql } from "@armada/core";
import type { Job } from "./jobs/runner.ts";
import { dockerStopPending, durableDockerDispatchBudget } from "./jobs/store.ts";

export function dockerDurableLaunchKey(actorId: string, generation: number) {
  return JSON.stringify(["docker-durable", actorId, generation]);
}

// WARNING: Wake and archive take the actor before membership, host and sandbox locks.
export async function lockDockerActor(tx: Sql, sandboxId: string) {
  await tx.query(
    `select a.id from public.durable_agent_sandboxes d
     join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id
     where d.sandbox_id=$1 for update of a`,
    [sandboxId],
  );
}

type Observation = Pick<Job, "lease_owner" | "lease_epoch">;

async function lockBacking(tx: Sql, sandboxId: string, launchId?: string, observation?: Observation) {
  const authority = observation
    ? `s.status in ('ready','running') and j.outcome ? 'docker_enrolment'
       and j.state='leased' and j.lease_owner=$3 and j.lease_epoch=$4 and j.lease_until>clock_timestamp()`
    : durableDockerDispatchBudget("j");
  const {
    rows: [grant],
  } = await tx.query<{
    actor_id: string;
    state_dir: string;
    docker_volume_initialized: boolean;
    authorized: boolean;
  }>(
    `select a.id as actor_id,a.state_dir,a.docker_volume_initialized,(${authority}) as authorized
     from public.sandboxes s
     join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.owner_id=s.owner_id
       and a.docker_host_id=s.docker_host_id and a.docker_installation_id=s.docker_installation_id
     join public.docker_hosts h on h.id=a.docker_host_id and h.installation_id=a.docker_installation_id and h.org_id=a.org_id
     join public.mcp_actor_epochs issuer on issuer.org_id=h.org_id and issuer.user_id=h.owner_id
     join public.mcp_actor_epochs owner on owner.org_id=a.org_id and owner.user_id=a.owner_id
     join public.docker_machine_bindings b on b.sandbox_id=s.id and b.machine_generation=s.lifecycle_generation
       and b.host_id=h.id and b.installation_id=h.installation_id and b.daemon_generation=s.docker_generation
     join public.jobs j on j.kind='launch' and j.sandbox_id=s.id and j.generation=b.machine_generation
       and j.org_id=a.org_id and j.request_owner_id=a.owner_id and j.outcome->>'docker_actor_epoch'=owner.epoch::text
       and j.outcome->>'docker_issuer_fence'=h.owner_id::text||':'||issuer.epoch::text
     where s.id=$1 and a.status='waking' and a.active_sandbox_id=s.id and a.generation=d.generation
       and s.credential_id is null and s.credential_version is null
       and s.visibility='private' and s.access_owner_id=a.owner_id and s.application_secret_tainted
       and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>clock_timestamp()
       and h.supports_durable_volume and h.draining_at is null and h.revoked_at is null and h.last_seen_at>now()-interval '90 seconds'
       and ($2::uuid is null or j.id=$2)
       and not ${dockerStopPending("s.id", "s.lifecycle_generation")} for share of j,issuer,owner`,
    [sandboxId, launchId ?? null, ...(observation ? [observation.lease_owner ?? null, observation.lease_epoch] : [])],
  );
  return grant;
}

export async function currentDockerBacking(tx: Sql, sandboxId: string, launchId: string, observation?: Observation) {
  const grant = await lockBacking(tx, sandboxId, launchId, observation);
  return grant?.authorized ? grant.actor_id : undefined;
}

export async function durableDockerVolume(tx: Sql, sandboxId: string) {
  const grant = await lockBacking(tx, sandboxId);
  if (!grant) return;
  if (!grant.authorized) return "exhausted" as const;
  return { actorId: grant.actor_id, mountPath: grant.state_dir, initialize: !grant.docker_volume_initialized };
}

export async function markDockerVolumeInitialized(tx: Sql, sandboxId: string, actorId: string) {
  const { rows } = await tx.query(
    `update public.durable_agents a set docker_volume_initialized=true
     from public.durable_agent_sandboxes d join public.sandboxes s on s.id=d.sandbox_id and s.org_id=d.org_id
     where d.sandbox_id=$1 and d.actor_id=$2 and a.id=d.actor_id and a.org_id=d.org_id and a.owner_id=s.owner_id
       and a.docker_host_id=s.docker_host_id and a.docker_installation_id=s.docker_installation_id
       and a.active_sandbox_id=s.id and (a.generation=d.generation or (a.status='archived' and a.generation=d.generation+1))
     returning a.id`,
    [sandboxId, actorId],
  );
  return rows.length === 1;
}

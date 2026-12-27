import { DOCKER_HOST_DRAINING_MESSAGE, ProviderError, type Sql } from "@armada/core";
import { DOCKER_DISK_FLOOR_BYTES, DOCKER_DISK_FLOOR_MESSAGE } from "../../core/src/docker-disk-policy.ts";
import { dockerResourcePolicy } from "../../core/src/docker-resources.ts";

export type DockerPolicyRow = {
  machine_cpus: number | null;
  machine_memory_bytes: number | string | null;
  sandbox_cpus: number | null;
  sandbox_memory_bytes: number | string | null;
  max_sandboxes: number | null;
  available_cpus?: number | null;
  available_memory_bytes?: number | string | null;
};
export function hostResourcePolicy(host: DockerPolicyRow, running = 0) {
  if (host.machine_cpus == null || host.machine_memory_bytes == null) return null;
  try {
    return dockerResourcePolicy(
      {
        cpus: Number(host.machine_cpus),
        memoryBytes: Number(host.machine_memory_bytes),
        ...(host.available_cpus == null || host.available_memory_bytes == null
          ? {}
          : {
              availableCpus: Number(host.available_cpus),
              availableMemoryBytes: Number(host.available_memory_bytes),
            }),
      },
      {
        ...(host.sandbox_cpus == null ? {} : { cpus: Number(host.sandbox_cpus) }),
        ...(host.sandbox_memory_bytes == null ? {} : { memoryBytes: Number(host.sandbox_memory_bytes) }),
        ...(host.max_sandboxes == null ? {} : { maxSandboxes: host.max_sandboxes }),
      },
      running,
    );
  } catch {
    throw new DockerLimitsRefused(
      "conflict",
      "Host hardware changed; stop its sandboxes and reset or adjust its resource limits.",
    );
  }
}
export class DockerLimitsRefused extends ProviderError {
  constructor(code: "conflict" | "invalid_request", message: string) {
    super({ provider: "docker", code, retryable: false, message });
  }
}

/** A draining host is a state refusal, not an authorization failure: name the uninstall that must finish. */
export class DockerHostDraining extends ProviderError {
  constructor() {
    super({
      provider: "docker",
      code: "host_draining",
      retryable: false,
      message: DOCKER_HOST_DRAINING_MESSAGE,
    });
  }
}

export class DockerHostFull extends ProviderError {
  constructor(name: string, running: number, capacity: number) {
    super({
      provider: "docker",
      code: "host_full",
      retryable: false,
      message: `Host ${name} is full: ${running}/${capacity} sandboxes running; stop one or raise the limit.`,
    });
  }
}

/** New reservations may allocate/pull; retained resume is CPU/memory admission only.
 * Missing telemetry retains older-daemon compatibility; the daemon always checks fresh proof locally. */
export async function admitDockerDisk(tx: Sql, hostId: string): Promise<void> {
  const host = (
    await tx.query<{ disk_free_bytes: number | string | null }>(
      "select disk_free_bytes from public.docker_hosts where id=$1",
      [hostId],
    )
  ).rows[0];
  if (host?.disk_free_bytes != null && Number(host.disk_free_bytes) < DOCKER_DISK_FLOOR_BYTES)
    throw new DockerLimitsRefused("conflict", DOCKER_DISK_FLOOR_MESSAGE);
}

/** Caller must hold the host row FOR UPDATE. Dispatch rechecks exclude only the sandbox
 * whose slot is being handed off. Even an expired final lease reserves capacity because
 * a renewal or an unattempted retry can still be committing without the host lock. */
export async function admitDockerCapacity(tx: Sql, hostId: string, candidateSandboxId?: string): Promise<void> {
  const host = (
    await tx.query<DockerPolicyRow & { name: string | null }>(
      "select name,machine_cpus,machine_memory_bytes,sandbox_cpus,sandbox_memory_bytes,max_sandboxes,available_cpus,available_memory_bytes from public.docker_hosts where id=$1",
      [hostId],
    )
  ).rows[0];
  if (!host || host.machine_cpus == null || host.machine_memory_bytes == null) return;
  const { rows } = await tx.query<{ running: string | number }>(
    `select (${DOCKER_CAPACITY_USAGE_SQL} where reserved.sandbox_id is distinct from $2::uuid) as running
     from public.docker_hosts h where h.id=$1`,
    [hostId, candidateSandboxId ?? null],
  );
  const running = Number(rows[0]?.running ?? 0);
  const capacity = hostResourcePolicy(host, running)!.capacity;
  if (running >= capacity) throw new DockerHostFull(host.name ?? hostId, running, capacity);
}

const pendingLaunchReservations = `select s.id as sandbox_id
  from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.org_id=s.org_id
    and j.kind='launch' and j.generation=s.lifecycle_generation and j.request_owner_id=s.owner_id
  join public.mcp_actor_epochs e on e.org_id=s.org_id and e.user_id=s.owner_id
  join public.mcp_actor_epochs i on i.org_id=h.org_id and i.user_id=h.owner_id
  left join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
  left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id
  where s.org_id=h.org_id and s.docker_host_id=h.id and s.docker_installation_id=h.installation_id
    and h.revoked_at is null and s.stopped_at is null and s.deleted_at is null
    and s.status='starting' and s.stop_requested_at is null and s.expires_at>clock_timestamp()
    and j.outcome->>'docker_actor_epoch'=e.epoch::text and j.state in ('queued','leased')
    and j.deadline_at>clock_timestamp()
    and (j.attempts<j.max_attempts or (j.attempts=j.max_attempts and j.state='leased'))
    and ((d.sandbox_id is null and not (j.outcome ? 'docker_issuer_fence'))
      or (a.status='waking' and a.active_sandbox_id=s.id and a.generation=d.generation
        and a.owner_id=s.owner_id and a.docker_host_id=h.id and a.docker_installation_id=h.installation_id
        and j.outcome->>'docker_issuer_fence'=h.owner_id::text||':'||i.epoch::text))
    and not exists(select 1 from public.docker_host_jobs c where c.host_id=h.id
      and c.bound_sandbox_id=s.id and c.bound_operation='create')`;

/** Only the newest start can reserve a slot. A cancelled durable create may have reached
 * the daemon. Even after failure or archive, the actor remains attached until physical
 * exit is confirmed or the mailbox proves that the daemon never picked up the create. */
const physicalReservations = `select start.bound_sandbox_id as sandbox_id from public.docker_host_jobs start
     join public.sandboxes s on s.id=start.bound_sandbox_id
     where s.stopped_at is null and s.deleted_at is null and start.host_id=h.id and start.bound_sandbox_id is not null
       and start.bound_operation in ('create','resume','restore')
       and (start.cancelled_at is null or (start.bound_operation='create' and exists(
         select 1 from public.durable_agent_sandboxes d
         join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id
         where d.sandbox_id=s.id and d.org_id=s.org_id and a.active_sandbox_id=s.id
           and a.docker_host_id=h.id and a.docker_installation_id=s.docker_installation_id)))
       and not exists (select 1 from public.docker_host_jobs newer
         where newer.host_id=start.host_id and newer.bound_sandbox_id=start.bound_sandbox_id
           and newer.bound_operation in ('create','resume','restore') and newer.position>start.position)
       and not exists (select 1 from public.docker_host_jobs stop
         where stop.host_id=start.host_id and stop.bound_sandbox_id=start.bound_sandbox_id
           and stop.position>start.position and stop.bound_operation in ('stop','delete')
           and stop.outcome='completed' and stop.cancelled_at is null)`;

export const DOCKER_CAPACITY_USAGE_SQL = `select count(distinct reserved.sandbox_id) as running
  from (${physicalReservations} union all ${pendingLaunchReservations}) reserved`;

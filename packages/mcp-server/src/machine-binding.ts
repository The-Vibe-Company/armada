import { isSandboxPlacementProvider, type SandboxPlacementProviderId, type Sql } from "@armada/core";
import { capabilities, type MachineCapabilities } from "@armada/core/machine-capabilities";
import type { DockerDurableLaunchPayload } from "./docker-durable-admission.ts";
import { durableDockerTarget } from "./docker-durable-stop.ts";
import type { Manifest } from "./docker-launch-placement.ts";
import { hash } from "./durable-agents-store.ts";
import type { LaunchResolver } from "./jobs/launch.ts";
import {
  type BoatAuthority,
  boatLaunchPayload,
  lockLaunchCleanupBinding,
  modalLaunchPayload,
} from "./jobs/modal-launch.ts";
import type { Job, JobKind, JobResult, JobStore } from "./jobs/runner.ts";
import { withJobLease } from "./jobs/store.ts";
import { unresolvedResume } from "./modal-launch-handoff.ts";
import { runtimeBridgeProfile } from "./provider-runtime-admission.ts";

type Placement =
  | { hostId: string; installationId: string; daemonGeneration: string }
  | { snapshot: string; authority: BoatAuthority }
  | { snapshot: string; workspace: string; environment: string; appId: string; imageId: string };

export interface MachineBinding {
  orgId: string;
  ownerId: string;
  sandboxId: string;
  generation: string;
  provider: SandboxPlacementProviderId;
  capabilities: MachineCapabilities;
  placement: Placement;
  actor: { id: string; generation: number } | null;
  current: boolean;
}

export interface StopBinding
  extends Pick<MachineBinding, "orgId" | "ownerId" | "sandboxId" | "generation" | "provider" | "capabilities"> {
  actor: {
    id: string;
    generation: number;
    currentGeneration: number;
    mountPath: string;
    volumeName: string;
    initialized: boolean;
  } | null;
  docker?: Awaited<ReturnType<typeof durableDockerTarget>>;
  allocation: { id: string; generation: number; key: string; stopped: boolean } | null;
  recordId: string;
  resuming: boolean;
  ownerIsMember: boolean;
  deadline: number;
  physical: { machineId: string; generation: number } | null;
  journal: StopBinding["physical"];
  host: (Extract<Placement, { hostId: string }> & { expiryReported: boolean }) | null;
}

// WARNING: A stop must still resolve after model account rotation, TTL or dispatch expiry.
export function resolveStopBinding(sql: Sql, job: Job) {
  return readStopBinding(sql, job, false);
}

export function sameStopTarget(bound: StopBinding, current: StopBinding) {
  const physical = bound.physical;
  if (
    physical &&
    (physical.machineId !== current.physical?.machineId || physical.generation !== current.physical.generation)
  )
    return false;
  const expected = physical ?? bound.journal;
  if (
    expected?.machineId &&
    (bound.journal || current.journal) &&
    (expected.machineId !== current.journal?.machineId || expected.generation !== current.journal.generation)
  )
    return false;
  return (
    bound.sandboxId === current.sandboxId &&
    ((bound.host !== null && !bound.actor) || bound.generation === current.generation) &&
    bound.recordId === current.recordId &&
    bound.orgId === current.orgId &&
    bound.ownerId === current.ownerId &&
    bound.provider === current.provider &&
    Object.is(bound.deadline, current.deadline) &&
    bound.actor?.id === current.actor?.id &&
    bound.actor?.generation === current.actor?.generation &&
    bound.actor?.currentGeneration === current.actor?.currentGeneration &&
    bound.actor?.mountPath === current.actor?.mountPath &&
    bound.actor?.volumeName === current.actor?.volumeName &&
    bound.actor?.initialized === current.actor?.initialized &&
    bound.allocation?.id === current.allocation?.id &&
    bound.allocation?.generation === current.allocation?.generation &&
    bound.allocation?.key === current.allocation?.key &&
    bound.docker?.machineGeneration === current.docker?.machineGeneration &&
    bound.docker?.machineId === current.docker?.machineId &&
    bound.docker?.issuer === current.docker?.issuer &&
    bound.docker?.ownerEpoch === current.docker?.ownerEpoch &&
    bound.docker?.removalSource === current.docker?.removalSource &&
    bound.docker?.commands === current.docker?.commands &&
    bound.host?.hostId === current.host?.hostId &&
    bound.host?.installationId === current.host?.installationId &&
    bound.host?.daemonGeneration === current.host?.daemonGeneration &&
    bound.host?.expiryReported === current.host?.expiryReported
  );
}

// WARNING: complete_job checks the live lease and clears its owner before calling commit under the same locks.
export async function assertStopSettlement(tx: Sql, job: Job, binding: StopBinding) {
  const current = await readStopBinding(tx, job, true);
  if (!current || !sameStopTarget(binding, current) || (binding.allocation && !current.allocation?.stopped))
    throw Error("Stop settlement target changed.");
}

const readStopBinding: (sql: Sql, job: Job, settling: boolean) => Promise<StopBinding | undefined> = async (
  sql,
  job,
  settling,
) => {
  const { sandbox_id: sandboxId, generation, lease_owner: owner } = job;
  if (job.kind !== "stop" || !sandboxId || !generation || !owner) return;
  const { rows } = await sql.query<{
    provider: string;
    org_id: string;
    owner_id: string;
    provider_sandbox_id: string;
    actor: StopBinding["actor"];
    allocation: StopBinding["allocation"];
    resuming: boolean;
    owner_is_member: boolean;
    deadline_at: Date;
    physical: StopBinding["physical"];
    journal: StopBinding["journal"];
    docker_host_id: string | null;
    docker_installation_id: string;
    docker_generation: string;
    expiry_reported: boolean;
  }>(
    `select s.provider,s.org_id,s.owner_id,s.provider_sandbox_id,
       case when a.id is not null then jsonb_build_object('id',a.id,'generation',d.generation,
         'currentGeneration',a.generation,'mountPath',a.state_dir,'volumeName',a.volume_name,
         'initialized',a.docker_volume_initialized) end as actor,
       case when l.id is not null then jsonb_build_object('id',l.id,'generation',l.generation,
         'key',l.outcome#>>'{modal_machine,key}','stopped',l.outcome#>>'{modal_machine,entry,phase}'='stopped'
           and l.outcome#>>'{modal_machine,entry,retain}'='false') end as allocation,
       ${unresolvedResume("s")} as resuming,j.deadline_at,j.outcome->'modal_physical' as physical,
       case when mm.id is not null then jsonb_build_object('machineId',mm.record->'physicalId','generation',mm.record->'generation') end as journal,
       exists(select 1 from public.members m where m.org_id=s.org_id and m.user_id=s.owner_id) as owner_is_member,
       s.docker_host_id,s.docker_installation_id,s.docker_generation,
       exists(select 1 from public.docker_machine_bindings b
         where b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
           and b.sandbox_id=s.id and b.daemon_generation=s.docker_generation
           and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
           and j.request_owner_id is null and j.idem_key::jsonb->>5 ~ '^expiry:[0-9a-f-]{36}$'
           and j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'stop',s.id,j.generation,j.idem_key::jsonb->>5)
       ) as expiry_reported
     from public.jobs j join public.sandboxes s
       on s.id=j.sandbox_id and s.lifecycle_generation=j.generation and s.org_id=j.org_id
     left join public.durable_agent_sandboxes d on d.sandbox_id=s.id
     left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.org_id=s.org_id
       and a.owner_id=s.owner_id and a.provider=s.provider::text and a.active_sandbox_id=s.id
       and a.generation=d.generation+case when a.status='archived' then 1 else 0 end
       and a.docker_host_id is not distinct from s.docker_host_id
       and a.docker_installation_id is not distinct from s.docker_installation_id
       and not exists(select 1 from public.durable_agent_sandboxes newer
         where newer.actor_id=a.id and newer.generation>d.generation)
     left join public.jobs l on a.id is not null and s.runtime_transport='dialout' and l.sandbox_id=s.id
       and l.org_id=s.org_id and l.kind='launch' and l.state='done' and l.request_owner_id=s.owner_id
       and l.generation in (j.generation,j.generation-1)
       and l.outcome#>>'{modal_machine,entry,machineId}'=s.provider_sandbox_id
       and l.outcome#>>'{modal_machine,entry,durableVolume}'='ready'
       and l.outcome#>>'{modal_machine,entry,durableVolumeMountPath}'=a.state_dir
     left join public.modal_machines mm on s.runtime_transport='dialout' and mm.id=s.provider_sandbox_id
       and mm.org_id=s.org_id and mm.owner_id=s.owner_id
     where j.id=$1 and j.kind='stop' and j.sandbox_id=$2 and j.generation=$3 and j.lease_epoch=$5
       and j.lease_owner is not distinct from $4 and ${settling ? "j.state<>'leased'" : "j.state='leased' and j.lease_until>clock_timestamp()"}
       and s.provider_sandbox_id is not null and s.deleted_at is null and (d.actor_id is null or a.id is not null)`,
    [job.id, sandboxId, generation, settling ? null : owner, job.lease_epoch],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || !isSandboxPlacementProvider(row.provider)) return;
  return {
    sandboxId,
    generation,
    provider: row.provider,
    capabilities: capabilities(row.provider),
    orgId: row.org_id,
    ownerId: row.owner_id,
    recordId: row.provider_sandbox_id,
    actor: row.actor,
    allocation: row.allocation,
    docker: row.actor && row.docker_host_id ? await durableDockerTarget(sql, job.id) : undefined,
    resuming: row.resuming,
    ownerIsMember: row.owner_is_member,
    deadline: new Date(row.deadline_at).getTime(),
    physical: row.physical,
    journal: row.journal,
    host: row.docker_host_id
      ? {
          hostId: row.docker_host_id,
          installationId: row.docker_installation_id,
          daemonGeneration: row.docker_generation,
          expiryReported: row.expiry_reported,
        }
      : null,
  };
};

interface Row {
  org_id: string;
  owner_id: string;
  provider: string;
  credential_id: string | null;
  credential_version: number | null;
  actor_id: string | null;
  actor_generation: number;
  actor_token_hash: string;
  actor_current: boolean;
  state_dir: string;
  volume_name: string;
  host_id: string | null;
  installation_id: string;
  daemon_generation: string;
  host_current: boolean;
  docker_image: string;
  docker_snapshot_id: string | null;
  actor_epoch: string | null;
  issuer_fence: string | null;
  snapshot_id: string | null;
  boat_runtime: boolean;
  boat_authority: BoatAuthority | null;
  runtime_transport: string | null;
  modal_workspace: string;
  environment: string;
  app_id: string;
}

// WARNING: Actor, sandbox and daemon generations are independent.
export const resolveLaunchBinding: (sql: Sql, job: Job) => Promise<MachineBinding | undefined> = async (sql, job) => {
  const { sandbox_id: sandboxId, generation, lease_owner: owner } = job;
  if (job.kind !== "launch" || !sandboxId || !generation || !owner) return;
  const { rows } = await sql.query<Row>(
    `select s.org_id,s.owner_id,s.provider,s.credential_id,s.credential_version,
       d.actor_id,d.generation as actor_generation,a.state_dir,a.volume_name,a.actor_token_hash,
       (a.active_sandbox_id=s.id and a.generation=d.generation) is true as actor_current,
       b.host_id,b.installation_id,b.daemon_generation,h.installation_id=b.installation_id as host_current,
       s.docker_image,s.docker_snapshot_id,j.outcome->>'docker_actor_epoch' as actor_epoch,
       j.outcome->>'docker_issuer_fence' as issuer_fence,j.outcome->'boat_authority' as boat_authority,
       snap.snapshot_id,s.boat_runtime,s.runtime_transport,g.modal_workspace,g.modal_environment as environment,g.modal_app_id as app_id
     from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
       and s.org_id=j.org_id and s.owner_id=j.request_owner_id
     left join public.durable_agent_sandboxes d on d.sandbox_id=s.id
     left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.org_id=s.org_id
       and a.owner_id=s.owner_id and a.provider=s.provider::text
       and a.docker_host_id is not distinct from s.docker_host_id
       and a.docker_installation_id is not distinct from s.docker_installation_id
     left join public.docker_hosts h on h.id=s.docker_host_id and h.org_id=s.org_id
     left join public.docker_machine_bindings b on b.sandbox_id=s.id and b.machine_generation=s.lifecycle_generation
       and b.host_id=h.id and b.installation_id=s.docker_installation_id and b.daemon_generation=s.docker_generation
       and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
     left join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id and g.provider=s.provider
     left join public.sandbox_source_snapshots snap on snap.sandbox_id=s.id and g.id is not null
     where j.id=$1 and j.kind='launch' and j.sandbox_id=$2 and j.generation=$3 and j.state='leased'
       and j.lease_owner=$4 and j.lease_epoch=$5 and j.lease_until>clock_timestamp()
       and j.payload_enc is not null and (d.actor_id is null or a.id is not null)`,
    [job.id, sandboxId, generation, owner, job.lease_epoch],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || !isSandboxPlacementProvider(row.provider)) return;
  const { provider, org_id: orgId, owner_id: ownerId } = row;
  const policy = capabilities(provider);
  const actor = row.actor_id ? { id: row.actor_id, generation: row.actor_generation } : null;
  const binding = { orgId, ownerId, sandboxId, generation, provider, capabilities: policy, actor };
  if (actor) {
    if (!policy.durableVolume || row.credential_id !== null || row.credential_version !== null) return;
  } else if (!row.credential_id || !row.credential_version) return;

  const payload = job.payload;
  if (!payload || typeof payload !== "object") return;
  if (policy.launchSource === "host") {
    const { host_id: hostId, installation_id: installationId, daemon_generation: daemonGeneration } = row;
    if (
      !hostId ||
      !row.actor_epoch ||
      !/^\d+$/.test(row.actor_epoch) ||
      row.boat_authority ||
      "boat" in payload ||
      "modal" in payload
    )
      return;
    const placement = { hostId, installationId, daemonGeneration };
    const matchesImage = (source: { hostId: string; image: string; snapshotId?: string }) =>
      source.hostId === hostId &&
      source.image === row.docker_image &&
      (source.snapshotId ?? null) === row.docker_snapshot_id;
    if (actor) {
      const admitted = payload as DockerDurableLaunchPayload;
      if (
        admitted.orgId !== orgId ||
        admitted.ownerId !== ownerId ||
        admitted.durableActor?.actorId !== actor.id ||
        admitted.actorGeneration !== actor.generation ||
        !row.issuer_fence ||
        admitted.issuerFence !== row.issuer_fence ||
        admitted.host?.installationId !== installationId ||
        !matchesImage(admitted.host)
      )
        return;
      const current = row.host_current && row.actor_current;
      if (current && !matchesActor(row, admitted.durableActor)) return;
      return { ...binding, placement, current };
    }
    const { request, credentialId, credentialVersion } = payload as Manifest;
    if (
      !row.host_current ||
      row.issuer_fence !== null ||
      "durableActor" in payload ||
      request?.requestId !== sandboxId ||
      request.org !== orgId ||
      request.provider !== provider ||
      !matchesImage(request) ||
      (credentialId ?? request.credentialId) !== row.credential_id ||
      credentialVersion !== row.credential_version
    )
      return;
    return { ...binding, placement, current: true };
  }

  const snapshot = row.snapshot_id;
  if (!snapshot || row.actor_epoch !== null || row.issuer_fence !== null) return;
  const profile = runtimeBridgeProfile(provider);
  if (profile?.placement === "boat-runtime") {
    if (!row.boat_runtime) return;
    const parsed = boatLaunchPayload.safeParse(payload);
    if (
      !parsed.success ||
      "modal" in payload ||
      parsed.data.snapshot !== snapshot ||
      parsed.data.allocation.source.ref !== snapshot
    )
      return;
    const authority = parsed.data.boat;
    const recorded = row.boat_authority;
    if (recorded && (recorded.scope !== authority.scope || recorded.backendId !== authority.backendId)) return;
    return { ...binding, placement: { snapshot, authority }, current: true };
  }
  if (profile?.placement !== "dialout" || row.boat_runtime) return;
  const parsed = modalLaunchPayload.safeParse(payload);
  if (!parsed.success || row.runtime_transport !== "dialout" || "boat" in payload || row.boat_authority) return;
  const { modal, allocation, durableActor } = parsed.data;
  if (
    parsed.data.snapshot !== snapshot ||
    modal.workspace !== row.modal_workspace ||
    modal.environment !== row.environment ||
    modal.appId !== row.app_id ||
    (actor
      ? !row.actor_current ||
        durableActor?.actorId !== actor.id ||
        !matchesActor(row, durableActor) ||
        allocation.durableVolume?.name !== row.volume_name ||
        allocation.durableVolume.mountPath !== row.state_dir
      : durableActor || allocation.durableVolume)
  )
    return;
  return { ...binding, placement: { snapshot, ...modal, imageId: allocation.source.ref }, current: true };
};

function matchesActor(row: Row, actor: DockerDurableLaunchPayload["durableActor"]) {
  return (
    actor.stateDir === row.state_dir &&
    typeof actor.actorToken === "string" &&
    hash(actor.actorToken) === row.actor_token_hash
  );
}

type LaunchAdapter = {
  ordinary?: JobKind["run"];
  durable?: JobKind["run"];
  inactive?: (job: Job) => JobResult;
};

export function createLaunchResolver(
  sql: Sql,
  jobs: Pick<JobStore, "inspect">,
  adapters: Partial<Record<SandboxPlacementProviderId, LaunchAdapter>>,
) {
  const resolve: LaunchResolver = async (job, { signal }) => {
    const binding = await resolveLaunchBinding(sql, job);
    signal.throwIfAborted();
    if (!job.lease_owner) return;
    // WARNING: An exhausted claim still needs the bound adapter to reconcile an earlier dispatch.
    const claim = await jobs.inspect(job, job.lease_owner);
    signal.throwIfAborted();
    if (claim === "lost" || claim === "stale") return claim;
    if (!binding) return;
    const adapter = adapters[binding.provider];
    if (!binding.current) {
      const inactive = adapter?.inactive;
      return inactive && (async () => inactive(job));
    }
    return binding.actor ? adapter?.durable : adapter?.ordinary;
  };
  return resolve;
}

// WARNING: A terminal launch has no live lease. Cleanup and stop must fence their own claims and physical generations.
export function createLaunchCleanupJob(
  sql: Sql,
  jobs: Pick<JobStore, "inspect">,
  adapters: Partial<Record<SandboxPlacementProviderId, JobKind["run"]>>,
  options: Pick<JobKind, "concurrency" | "drain">,
) {
  return {
    concurrency: options.concurrency,
    ...(options.drain ? { drain: () => options.drain!() } : {}),
    async run(job, context) {
      context.signal.throwIfAborted();
      if (!job.lease_owner) return { status: "fail", reason: "lease_lost" };
      const binding = await withJobLease(sql, job, (tx) => lockLaunchCleanupBinding(tx, job));
      const claim = await jobs.inspect(job, job.lease_owner);
      context.signal.throwIfAborted();
      if (claim === "lost" || claim === "stale")
        return { status: "fail", reason: claim === "lost" ? "lease_lost" : "stale_generation" };
      if (!binding) return { status: "fail", reason: "modal_launch_cleanup_target_changed" };
      const run = adapters[binding.provider];
      if (!run) throw new Error("Launch cleanup worker is unavailable.");
      return run(job, context);
    },
  } satisfies JobKind;
}

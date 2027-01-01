import { isDeepStrictEqual } from "node:util";
import { isSandboxPlacementProvider, type SandboxPlacementProviderId, type Sql } from "@armada/core";
import { capabilities, type MachineCapabilities } from "@armada/core/machine-capabilities";
import { RUNTIME_STARTUP_FAILURES } from "@armada/core/runtime";
import { decryptSecret } from "@armada/core/server";
import { modalAllocationIntent, modalDeploymentId } from "@armada/provider-modal";
import { dockerMachineJobId, parseDockerHostJob } from "../../core/src/docker-host-job.ts";
import type { SandboxView } from "./data.ts";
import type { DockerDurableLaunchPayload } from "./docker-durable-admission.ts";
import { durableDockerTarget } from "./docker-durable-stop.ts";
import { createDockerHostStore } from "./docker-host-store.ts";
import type { Manifest } from "./docker-launch-placement.ts";
import type { createDockerSandboxService } from "./docker-sandbox-service.ts";
import { hash, token } from "./durable-agents-store.ts";
import type { LaunchResolver } from "./jobs/launch.ts";
import {
  type BoatAuthority,
  boatLaunchPayload,
  durableModalLaunchTarget,
  lockLaunchCleanupBinding,
  modalLaunchPayload,
} from "./jobs/modal-launch.ts";
import type { Payload as ResumePayload } from "./jobs/resume.ts";
import { resumeOwnerAuthority, resumeReceiptMatches, resumeStartupFailure } from "./jobs/resume-authority.ts";
import type { Job, JobKind, JobResult, JobStore } from "./jobs/runner.ts";
import { withJobLease } from "./jobs/store.ts";
import { modalPhysicalKey, unresolvedResume } from "./modal-launch-handoff.ts";
import { runtimeBridgeProfile, usesHostLaunch } from "./provider-runtime-admission.ts";
import { liveRuntime } from "./runtime-enrolment.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";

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

type DockerSandbox = Awaited<ReturnType<ReturnType<typeof createDockerSandboxService>["get"]>>;
export type ResumeTarget = SandboxView | DockerSandbox;

export function isHostResume(target: ResumeTarget): target is DockerSandbox {
  return usesHostLaunch(target.provider);
}

// WARNING: Lock membership, account and host first. A credential change may advance only the sandbox generation.
export async function lockResumeBinding(tx: Sql, expected: ResumeTarget) {
  const host = isHostResume(expected) ? expected : undefined;
  const {
    rows: [row],
  } = await tx.query<{
    provider: string;
    provider_sandbox_id: string;
    generation: string;
    expires_at: Date;
    boat_runtime: boolean;
    runtime_transport: string | null;
    ordinary_docker_stop: boolean;
    conversation_ids: string[];
    task_prompt_id: string | null;
  }>(
    `select s.provider,s.provider_sandbox_id,s.lifecycle_generation::text as generation,s.expires_at,
       s.boat_runtime,s.runtime_transport,s.conversation_ids,s.task_prompt_id,
       (s.status_reason is null and exists(
         select 1 from public.sandbox_transitions t where t.sandbox_id=s.id
           and t.generation=s.lifecycle_generation and t.code='docker_stop_completed'
       )) as ordinary_docker_stop
     from public.sandboxes s
     where s.id=$1 and s.owner_id=$2 and s.org_id=$3 and s.credential_id=$4 and s.credential_version=$5
       and s.provider=$6 and s.provider_sandbox_id=$7 and s.lifecycle_generation=$8
       and s.harness=$9 and s.model is not distinct from $10 and s.reasoning_effort is not distinct from $11
       and s.status='stopped' and s.stopped_at is not null and s.stop_requested_at is null and s.deleted_at is null
       and not s.application_secret_tainted and s.activity_lease_id is null and s.activity_until is null
       and coalesce(s.reconcile_lease_until<=clock_timestamp(),true) and s.expires_at>clock_timestamp()
       and not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=s.id)
       and not exists(select 1 from public.jobs j where j.sandbox_id=s.id and j.kind='resume'
         and j.generation=s.lifecycle_generation+1)
       and (not s.boat_runtime or not exists(select 1 from public.jobs stop where stop.sandbox_id=s.id
         and stop.kind='stop' and stop.generation=s.lifecycle_generation and stop.state in ('queued','leased')))
       and s.docker_host_id is not distinct from $12 and s.docker_installation_id is not distinct from $13
       and s.docker_generation is not distinct from $14
       and (s.docker_host_id is null or (
         not exists(select 1 from public.docker_host_jobs d where d.bound_sandbox_id=s.id
           and d.bound_operation='delete' and d.outcome is null)
         and not exists(select 1 from public.docker_machine_bindings target where target.sandbox_id=s.id
           and target.machine_generation=s.lifecycle_generation+1)
         and exists(
           select 1 from public.docker_machine_bindings b join public.docker_host_jobs a
             on a.request_id=b.daemon_generation and a.host_id=b.host_id and a.bound_sandbox_id=b.sandbox_id
           where b.sandbox_id=s.id and b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
             and b.daemon_generation=s.docker_generation and b.machine_generation<=s.lifecycle_generation
             and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
             and a.bound_actor_id=s.owner_id and a.bound_operation in ('create','restore') and a.outcome='completed'
             and a.cancelled_at is null and a.result_machine_id is not null)))
     for update of s`,
    [
      expected.id,
      expected.ownerId,
      expected.orgId,
      expected.credentialId,
      expected.credentialVersion,
      expected.provider,
      expected.providerSandboxId,
      expected.lifecycleGeneration,
      expected.harness,
      expected.model,
      expected.reasoningEffort,
      host?.hostId ?? null,
      host?.installationId ?? null,
      host?.generation ?? null,
    ],
  );
  if (!row || !row.provider_sandbox_id || !isSandboxPlacementProvider(row.provider)) return;
  const policy = capabilities(row.provider);
  if (!policy.resumeAfterStop) return;
  const disk = policy.stopRetention === "disk";
  if (disk !== row.boat_runtime || (policy.stopRetention === "image" && row.runtime_transport !== "dialout")) return;
  const generation = requireGenerationHeadroom(row.generation, policy.stopRetention === "image" ? 1 : 2);
  return {
    provider: row.provider,
    generation,
    targetGeneration: generation + 1,
    expiresAt: new Date(row.expires_at),
    conversationId: row.conversation_ids.at(-1) ?? null,
    taskPromptId: row.task_prompt_id,
    boatMachineId: disk ? row.provider_sandbox_id : undefined,
    ordinaryDockerStop: policy.stopRetention === "container" && row.ordinary_docker_stop,
    capabilities: policy,
  };
}

async function fusedRestoreForCleanup(db: Sql, job: Job, actorEpoch: string, key: string, ticket: string) {
  const { rows } = await db.query<{
    replacement: string;
    current: string;
    machine: string;
    input_enc: Uint8Array<ArrayBuffer>;
  }>(
    `select b.daemon_generation as replacement,s.docker_generation as current,h.result_machine_id as machine,h.input_enc
     from public.sandboxes s join public.docker_hosts host on host.id=s.docker_host_id
       and host.org_id=s.org_id and host.installation_id=s.docker_installation_id
     join public.docker_machine_bindings b on b.sandbox_id=s.id and b.machine_generation=$2
       and b.host_id=host.id and b.installation_id=host.installation_id
     join public.docker_host_jobs h on h.request_id=b.daemon_generation and h.host_id=b.host_id
       and h.bound_sandbox_id=s.id and h.bound_operation='restore' and h.bound_actor_id=s.owner_id
       and h.bound_actor_epoch::text=$3 and h.outcome='completed' and h.cancelled_at is null
     where s.id=$1 and s.lifecycle_generation=$2 and h.result_machine_id is not null
     for share of host,b,h nowait`,
    [job.sandbox_id, job.generation, actorEpoch],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return;
  const { replacement, current, machine } = row;
  const saved = JSON.parse(await decryptSecret(row.input_enc, key));
  if (saved.bound !== 1 || saved.runnerJobId !== job.id || saved.lifecycleGeneration !== job.generation) return;
  const restore = parseDockerHostJob({ ...saved.job, requestId: replacement });
  if (
    restore.operation !== "restore" ||
    restore.request.sandboxId !== job.sandbox_id ||
    restore.request.generation !== replacement
  )
    return;
  const predecessor = restore.predecessor.request.generation;
  if (current !== predecessor && current !== replacement) return;
  const bootstrapId = dockerMachineJobId(replacement, "bootstrap");
  const {
    rows: [proof],
  } = await db.query<{ input_enc: Uint8Array<ArrayBuffer> }>(
    `select boot.input_enc from public.sandboxes s join public.docker_machine_bindings b
       on b.sandbox_id=s.id and b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
       and b.machine_generation<$2 and b.daemon_generation=$3
     join public.docker_host_jobs source on source.request_id=b.daemon_generation and source.host_id=b.host_id
       and source.bound_sandbox_id=s.id and source.bound_actor_id=s.owner_id and source.bound_operation in ('create','restore')
       and source.outcome='completed' and source.cancelled_at is null and source.result_machine_id=$4
     join public.docker_host_jobs boot on boot.request_id=$5 and boot.host_id=b.host_id
       and boot.bound_sandbox_id=s.id and boot.bound_operation='bootstrap' and boot.bound_actor_id=s.owner_id
       and boot.bound_actor_epoch::text=$6 and boot.outcome='completed' and boot.cancelled_at is null
     where s.id=$1 for share of b,source,boot nowait`,
    [job.sandbox_id, job.generation, predecessor, restore.predecessor.machineId, bootstrapId, actorEpoch],
  );
  if (!proof) return;
  const companion = JSON.parse(await decryptSecret(proof.input_enc, key));
  const boot = parseDockerHostJob({ ...companion.job, requestId: bootstrapId });
  if (companion.bound !== 1 || boot.operation !== "bootstrap" || !isDeepStrictEqual(boot.request, restore.request))
    return;
  const issued = JSON.parse(await decryptSecret(Buffer.from(ticket, "hex"), key));
  if (!isDeepStrictEqual(issued, { ...boot.bootstrap, machineId: machine })) return;
  return { machine, predecessor, replacement };
}

// WARNING: complete_job clears the lease owner and replaces outcome before the settlement callback.
export async function readResumeBinding(
  db: Sql,
  job: Job,
  input: ResumePayload,
  proof: { epoch: string; target: string; watermark: number },
  key: string,
  settled?: "done" | "failed",
) {
  if (job.kind !== "resume" || !job.lease_owner) return;
  const { rows } = await db.query<{
    provider: string;
    record_id: string;
    boat_runtime: boolean;
    runtime_transport: string | null;
    host_id: string | null;
    installation: string | null;
    attached: boolean;
    host_machine: string | null;
    deadline_at: Date;
    expires_at: Date;
    remaining: number;
    duration: number;
    cancelled: boolean;
    actor_epoch: string;
    restore_failure: string | null;
    docker_startup_diagnostic: unknown;
    boat_restore_dispatched: boolean;
    boat_restore_authority: string | null;
    boat_restore_observed: boolean;
    bootstrap_acknowledged: boolean;
    ticket: string | null;
    pending_hash: string | null;
    enrolled: boolean;
    source_valid: boolean;
    checkpoint_valid: boolean;
    startup_failure: { id: string; deferred: boolean } | null;
    restore_delivered: boolean | null;
    image: string | null;
    source_machine: string | null;
    source_generation: number;
    image_valid: boolean;
    active_machine: string | null;
    source: string;
    live: boolean;
  }>(
    `select s.provider,s.provider_sandbox_id as record_id,s.boat_runtime,s.runtime_transport,
       s.docker_host_id as host_id,s.docker_installation_id as installation,
       b.machine_generation=j.generation as attached,d.result_machine_id as host_machine,
       j.deadline_at,(a.outcome->>'expiresAt')::timestamptz as expires_at,
       ceil(extract(epoch from ((a.outcome->>'expiresAt')::timestamptz-clock_timestamp())))::double precision as remaining,
       ceil(extract(epoch from ((a.outcome->>'expiresAt')::timestamptz-j.created_at)))::double precision as duration,
       a.outcome->>'actorEpoch' as actor_epoch,a.outcome->>'restoreFailure' as restore_failure,
       j.outcome->'dockerStartupDiagnostic' as docker_startup_diagnostic,
       coalesce(a.outcome->>'boat_restore_dispatched'='true',false) as boat_restore_dispatched,
       a.outcome->>'boat_restore_authority' as boat_restore_authority,
       coalesce(a.outcome->>'boat_restore_observed'='true',false) as boat_restore_observed,
       coalesce(a.outcome->>'bootstrap_acknowledged'='true',false) as bootstrap_acknowledged,
       a.outcome->>'bootstrap_ticket_enc' as ticket,
       case when a.outcome->'restoreDelivered'='true'::jsonb then ${resumeReceiptMatches()} end as restore_delivered,
       case when r.lifecycle_generation=j.generation and r.enrolment_expires_at>clock_timestamp() then r.enrolment_hash end as pending_hash,
       r.lifecycle_generation=j.generation and r.runtime_hash is not null and r.epoch::text=$11::jsonb->>'target' as enrolled,
       ${liveRuntime("r", "s")} as live,
       case when s.status='failed' and r.lifecycle_generation=j.generation and r.runtime_hash is null
         and r.enrolment_hash is null and r.epoch::text=$11::jsonb->>'target'
         then ${resumeStartupFailure()} end as startup_failure,
       ((r.runtime_hash is null and (r.epoch+1)::text=$11::jsonb->>'target' and r.lifecycle_generation<=j.generation
           and (s.status<>'failed' or not exists(select 1 from public.sandbox_transitions t
             where t.sandbox_id=s.id and t.generation=j.generation and
               ((t.actor='runtime_enrolment' and t.code='runtime_enrolled')
                or (t.actor='lifecycle_runner' and t.code=any($15::text[]) and t.to_status='failed')))))
         or (s.status<>'failed' and r.runtime_hash is not null and r.lifecycle_generation=j.generation and r.epoch::text=$11::jsonb->>'target'))
         as source_valid,
       ($14::boolean or exists(select 1 from public.runtime_checkpoints c where c.sandbox_id=s.id
           and c.epoch::text=$11::jsonb->>'epoch' and c.watermark::text=$11::jsonb->>'watermark' and c.completed_at is not null))
         as checkpoint_valid,
       jsonb_build_array(s.provider,s.docker_host_id,s.docker_installation_id,
         case when s.docker_host_id is null then s.provider_sandbox_id end,m.scope,m.record->'runtimeCheckpoint',
         m.record->'recoveryImageId',a.outcome->'actorEpoch',a.outcome->'accountId',a.outcome->'accountVersion',j.deadline_at)::text as source,
       m.record->>'recoveryImageId' as image,m.record#>>'{runtimeCheckpoint,physicalId}' as source_machine,
       (m.record#>>'{runtimeCheckpoint,generation}')::int as source_generation,
       m.record#>>'{info,id}'=s.provider_sandbox_id and m.record->>'commonRuntime'='true'
         and m.record#>>'{runtimeCheckpoint,epoch}'=$11::jsonb->>'epoch'
         and m.record#>>'{runtimeCheckpoint,watermark}'=$11::jsonb->>'watermark'
         and case when m.record->>'phase'='stopped' then
           m.record->>'physicalId'=m.record#>>'{runtimeCheckpoint,physicalId}'
           and m.record->>'generation'=m.record#>>'{runtimeCheckpoint,generation}'
           and coalesce((m.record->>'runtimeResumeGeneration')::bigint<j.generation,true)
         else m.record->>'runtimeResumeGeneration'=j.generation::text
           and (m.record->>'generation')::bigint=(m.record#>>'{runtimeCheckpoint,generation}')::bigint+1
           and m.record->>'imageId'=m.record->>'recoveryImageId'
           and m.record->>'phase' in ('reserved','creating','booting','active') end as image_valid,
       case when m.record->>'phase'='active' then m.record->>'physicalId' end as active_machine,
       not coalesce(j.deadline_at>clock_timestamp() and j.attempts<=j.max_attempts
         and ${resumeOwnerAuthority("a", "s", settled ?? "dispatch")},false) as cancelled
     from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation and s.org_id=j.org_id
     cross join lateral (select coalesce($9::jsonb,j.outcome) as outcome) a
     left join public.runtime_enrolments r on r.sandbox_id=s.id
     left join lateral (
       select scope,record from public.modal_machines
       where id=s.provider_sandbox_id and org_id=s.org_id and owner_id=s.owner_id
       ${settled === "failed" ? "for share nowait" : ""}
     ) m on true
     left join public.docker_machine_bindings b on b.sandbox_id=s.id and b.host_id=s.docker_host_id
       and b.installation_id=s.docker_installation_id and b.daemon_generation=s.docker_generation and b.machine_generation<=j.generation
       and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
     left join public.docker_host_jobs d on d.host_id=b.host_id and d.request_id=b.daemon_generation
       and d.bound_sandbox_id=s.id and d.bound_actor_id=s.owner_id and d.bound_operation in ('create','restore')
       and d.outcome='completed' and d.cancelled_at is null
     where j.id=$1 and j.kind='resume' and s.id=$2 and j.generation=$3 and s.owner_id=$4 and s.org_id=$5
       and j.lease_epoch=$6 and j.lease_owner is not distinct from $7 and j.state=$8
       ${settled ? "" : "and j.lease_until>clock_timestamp()"}
       and j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'resume',s.id,j.generation,s.provider)
       and a.outcome->>'requestId'=$10 and a.outcome->'checkpoint'=$11::jsonb
       and a.outcome->>'boatMachineId' is not distinct from $12 and (a.outcome->>'withoutPrompt')::boolean=$13
       and not exists(select 1 from public.durable_agent_sandboxes ds where ds.sandbox_id=s.id)`,
    [
      job.id,
      job.sandbox_id,
      job.generation,
      input.ownerId,
      input.orgId,
      job.lease_epoch,
      settled ? null : job.lease_owner,
      settled ?? "leased",
      settled ? JSON.stringify(job.outcome) : null,
      input.requestId,
      JSON.stringify(proof),
      input.boatMachineId ?? null,
      !!input.withoutPrompt,
      !!input.retainedWorkspace,
      ["runtime_failed", ...Object.keys(RUNTIME_STARTUP_FAILURES)],
    ],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row?.record_id || !isSandboxPlacementProvider(row.provider)) return;
  const policy = capabilities(row.provider);
  const docker = policy.launchSource === "host";
  const disk = policy.stopRetention === "disk";
  if (
    !policy.resumeAfterStop ||
    (row.restore_failure && (!docker || row.startup_failure || row.enrolled)) ||
    disk !== row.boat_runtime ||
    (disk ? row.record_id !== input.boatMachineId : input.boatMachineId) ||
    docker !== !!row.host_id ||
    (!docker && (input.withoutPrompt || input.retainedWorkspace))
  )
    return;
  const image = policy.stopRetention === "image";
  const bound = !!(
    row.checkpoint_valid &&
    (!image || (row.runtime_transport === "dialout" && row.image_valid && row.image && row.source_machine)) &&
    (!docker || row.host_machine)
  );
  const machineId = docker ? (row.attached ? row.host_machine : null) : disk ? row.record_id : row.active_machine;
  const valid = bound && row.source_valid;
  let fused: Awaited<ReturnType<typeof fusedRestoreForCleanup>>;
  if (docker && (row.startup_failure?.deferred || (!row.attached && row.ticket && row.cancelled))) {
    if (!bound || !row.restore_delivered || !row.ticket) return;
    try {
      fused = await fusedRestoreForCleanup(db, job, row.actor_epoch, key, row.ticket);
    } catch {
      return;
    }
    if (!fused || (machineId && machineId !== fused.machine)) return;
  }
  const startupFailure =
    bound &&
    (machineId || fused) &&
    (!disk || (row.boat_restore_dispatched && row.boat_restore_observed && row.boat_restore_authority))
      ? row.startup_failure?.id
      : null;
  return { ...row, provider: row.provider, policy, docker, disk, valid, machineId, startupFailure, fused };
}

export interface StopBinding
  extends Pick<MachineBinding, "orgId" | "ownerId" | "sandboxId" | "generation" | "provider" | "capabilities"> {
  actor: {
    id: string;
    generation: number;
    currentGeneration: number;
    status: string;
    sandboxStatus: string;
    attached: boolean;
    mountPath: string;
    volumeName: string;
    initialized: boolean;
  } | null;
  docker?: Awaited<ReturnType<typeof durableDockerTarget>>;
  ordinaryModal: boolean;
  allocation: { id: string; generation: number; key: string; intent: string; stopped: boolean } | null;
  recordId: string;
  resuming: boolean;
  ownerIsMember: boolean;
  deadline: number;
  physical: { machineId: string; generation: number } | null;
  journal: StopBinding["physical"];
  host: (Extract<Placement, { hostId: string }> & { expiryReported: boolean; expiryRequest: string | null }) | null;
}

// WARNING: A stop must still resolve after model account rotation, TTL or dispatch expiry.
export async function resolveStopBinding(sql: Sql, job: Job, key: string) {
  const binding = await resolveStopClaim(sql, job, key);
  return binding && "disputed" in binding ? undefined : binding;
}

export function resolveStopClaim(sql: Sql, job: Job, key: string) {
  return readStopBinding(sql, job, key, false);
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
    bound.ordinaryModal === current.ordinaryModal &&
    bound.sandboxId === current.sandboxId &&
    ((bound.host !== null && !bound.actor) || bound.generation === current.generation) &&
    bound.recordId === current.recordId &&
    bound.orgId === current.orgId &&
    bound.ownerId === current.ownerId &&
    bound.provider === current.provider &&
    Object.is(bound.deadline, current.deadline) &&
    isDeepStrictEqual(bound.actor, current.actor) &&
    isDeepStrictEqual(bound.docker, current.docker) &&
    bound.allocation?.id === current.allocation?.id &&
    bound.allocation?.generation === current.allocation?.generation &&
    bound.allocation?.key === current.allocation?.key &&
    bound.allocation?.intent === current.allocation?.intent &&
    bound.host?.hostId === current.host?.hostId &&
    bound.host?.installationId === current.host?.installationId &&
    bound.host?.daemonGeneration === current.host?.daemonGeneration &&
    bound.host?.expiryRequest === current.host?.expiryRequest &&
    bound.host?.expiryReported === current.host?.expiryReported
  );
}

// WARNING: complete_job checks the live lease and clears its owner before calling commit under the same locks.
export async function assertStopSettlement(tx: Sql, job: Job, binding: StopBinding, key: string) {
  if (binding.allocation)
    await tx.query("select id from public.jobs where id=$1 for share nowait", [binding.allocation.id]);
  if (binding.actor) {
    // WARNING: The job store already locked the sandbox. Never wait behind an actor or host holding the opposite order.
    await tx.query("select id from public.durable_agents where id=$1 for share nowait", [binding.actor.id]);
  }
  if (binding.host && (binding.actor || binding.host.expiryReported))
    await tx.query("select id from public.docker_hosts where id=$1 for share nowait", [binding.host.hostId]);
  const current = await readStopBinding(tx, job, key, true);
  if (
    !current ||
    "disputed" in current ||
    !sameStopTarget(binding, current) ||
    (!binding.ordinaryModal && binding.allocation && !current.allocation?.stopped)
  )
    throw Error("Stop settlement target changed.");
}

export async function assertDisputedStop(tx: Sql, job: Job, key: string, deadline: number) {
  const current = await readStopBinding(tx, job, key, true);
  if (!current || !("disputed" in current) || !Object.is(current.deadline, deadline))
    throw Error("Stop dispute changed.");
}

async function readStopBinding(sql: Sql, job: Job, key: string, settling: boolean) {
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
    expiry_request: string | null;
    ordinary_modal: boolean;
    staged: boolean;
    contradictory: boolean;
    request_key: string | null;
    runtime_binding: string | null;
    source_attached: boolean;
    dedicated_modal: boolean;
    actor_token_hash: string;
    plan: Uint8Array<ArrayBuffer> | null;
    snapshot: string;
    app_id: string;
    environment: string;
    workspace: string;
  }>(
    `select s.provider,s.org_id,s.owner_id,s.provider_sandbox_id,
       j.request_owner_id is null and j.payload_enc is not null and
         j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'stop',s.id,j.generation,'actor:'||a.id) as dedicated_modal,
       j.request_owner_id is null and j.payload_enc is null and
         j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'stop',s.id,j.generation,'modal-stop') as ordinary_modal,
       j.outcome ? 'output' or j.outcome->'modal_capture_complete'='true'::jsonb as staged,
       (exists(select 1 from public.jobs other where other.sandbox_id=s.id and other.kind='launch'
         and other.outcome#>'{modal_machine,entry,durableVolume}' is not null and other.id is distinct from l.id)
       or exists(select 1 from (values (mm.record->'runtimeEvidence'),(mm.record->'processBaseline'),
         (mm.record->'runtimeCheckpoint')) proof(entry)
         where entry->'generation'=mm.record->'generation' and entry->>'physicalId'<>''
           and entry->>'physicalId'<>mm.record->>'physicalId')) as contradictory,
       mm.request_key,l.outcome#>>'{modal_machine,entry,runtimeBinding}' as runtime_binding,
       a.golden_id=s.golden_id or (a.golden_id is null and exists(
         select 1 from public.launch_template_revisions r join public.launch_templates t on t.id=r.template_id
         where t.org_id=s.org_id and t.id=a.template_id and r.revision=a.template_revision
           and r.definition->>'goldenId'=s.golden_id::text)) as source_attached,
       a.actor_token_hash,l.payload_enc as plan,snap.snapshot_id as snapshot,
       g.modal_app_id as app_id,g.modal_environment as environment,g.modal_workspace as workspace,
       case when a.id is not null then jsonb_build_object('id',a.id,'generation',d.generation,
         'status',a.status,'sandboxStatus',s.status,'currentGeneration',a.generation,'mountPath',a.state_dir,'volumeName',a.volume_name,
         'initialized',a.docker_volume_initialized,'attached',(a.active_sandbox_id=s.id
           and a.generation=d.generation+case when a.status='archived' then 1 else 0 end
           and not exists(select 1 from public.durable_agent_sandboxes newer
             where newer.actor_id=a.id and newer.generation>d.generation)) is true) end as actor,
       case when l.id is not null then jsonb_build_object('id',l.id,'generation',l.generation,
         'intent',l.outcome#>>'{modal_machine,entry,intent}',
         'key',l.outcome#>>'{modal_machine,key}','stopped',l.outcome#>>'{modal_machine,entry,phase}'='stopped'
           and l.outcome#>>'{modal_machine,entry,retain}'='false') end as allocation,
       ${unresolvedResume("s")} as resuming,j.deadline_at,j.outcome->'modal_physical' as physical,
       case when mm.id is not null then jsonb_build_object('machineId',mm.record->'physicalId','generation',mm.record->'generation') end as journal,
       exists(select 1 from public.members m where m.org_id=s.org_id and m.user_id=s.owner_id) as owner_is_member,
       s.docker_host_id,s.docker_installation_id,s.docker_generation,
       case when s.docker_host_id is not null and d.actor_id is null and j.request_owner_id is null
         and j.idem_key::jsonb->>5 ~ '^expiry:[0-9a-f-]{36}$'
         and j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'stop',s.id,j.generation,j.idem_key::jsonb->>5)
         then substr(j.idem_key::jsonb->>5,8) end as expiry_request,
       exists(select 1 from public.docker_machine_bindings b
         where b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
           and b.sandbox_id=s.id and b.daemon_generation=s.docker_generation
           and b.machine_generation between j.generation-case when s.status in ('stopping','stopped','failed') then 1 else 0 end and j.generation
           and s.provider_sandbox_id=concat('armada-',b.installation_id,'-',b.host_id,'-',s.id,'-',b.daemon_generation)
           and exists(select 1 from public.docker_hosts h where h.id=b.host_id and h.installation_id=b.installation_id
             and h.org_id=s.org_id)
       ) as expiry_reported
     from public.jobs j join public.sandboxes s
       on s.id=j.sandbox_id and s.lifecycle_generation=j.generation and s.org_id=j.org_id
     left join public.durable_agent_sandboxes d on d.sandbox_id=s.id
     left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.org_id=s.org_id
       and a.owner_id=s.owner_id and a.provider=s.provider::text
       and a.docker_host_id is not distinct from s.docker_host_id
       and a.docker_installation_id is not distinct from s.docker_installation_id
     left join public.jobs l on a.id is not null and s.runtime_transport='dialout' and l.sandbox_id=s.id
       and l.org_id=s.org_id and l.kind='launch' and l.state='done' and l.request_owner_id=s.owner_id
       and l.generation in (j.generation,j.generation-1)
       and l.outcome#>>'{modal_machine,entry,machineId}'=s.provider_sandbox_id
       and l.outcome#>>'{modal_machine,entry,durableVolume}'='ready'
       and l.outcome#>>'{modal_machine,entry,operation}'='create'
       and ((l.outcome#>>'{modal_machine,entry,phase}'='allocated' and l.outcome#>'{modal_machine,entry,retain}' is null)
         or (l.outcome#>>'{modal_machine,entry,phase}' in ('stopping','stopped')
           and l.outcome#>'{modal_machine,entry,retain}'='false'::jsonb))
       and l.generation=1 and l.request_digest=s.id::text
       and not exists(select 1 from public.jobs duplicate
         where duplicate.kind='launch' and duplicate.sandbox_id=s.id and duplicate.id<>l.id)
       and (l.outcome#>'{modal_machine,entry,durableVolumeMountPath}' is null
         or l.outcome#>>'{modal_machine,entry,durableVolumeMountPath}'=a.state_dir)
     left join public.sandbox_source_snapshots snap on l.id is not null and snap.sandbox_id=s.id
     left join public.goldens g on l.id is not null and g.id=s.golden_id and g.org_id=s.org_id and g.provider=s.provider
     left join lateral (select id,request_key,record from public.modal_machines where s.runtime_transport='dialout'
       and id=s.provider_sandbox_id and org_id=s.org_id and owner_id=s.owner_id
       ${settling ? "for share nowait" : ""}) mm on true
     where j.id=$1 and j.kind='stop' and j.sandbox_id=$2 and j.generation=$3 and j.lease_epoch=$5
       and j.lease_owner is not distinct from $4 and ${settling ? "j.state<>'leased'" : "j.state='leased' and j.lease_until>clock_timestamp()"}
       and s.provider_sandbox_id is not null and s.deleted_at is null and (d.actor_id is null or a.id is not null)`,
    [job.id, sandboxId, generation, settling ? null : owner, job.lease_epoch],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || !isSandboxPlacementProvider(row.provider)) return;
  if (row.actor && !row.docker_host_id && !row.actor.attached) return;
  const deadline = new Date(row.deadline_at).getTime();
  const disputed =
    row.ordinary_modal && row.physical && row.staged ? { disputed: true, sandboxId, generation, deadline } : undefined;
  if (
    row.contradictory ||
    (row.physical &&
      row.journal &&
      (row.physical.machineId !== row.journal.machineId || row.physical.generation !== row.journal.generation))
  )
    return disputed;
  if (row.actor && !row.docker_host_id) {
    const { actor, allocation, journal } = row;
    if (
      (!row.ordinary_modal && !row.dedicated_modal) ||
      !allocation?.key ||
      !row.plan ||
      !row.source_attached ||
      (journal && row.request_key !== sandboxId) ||
      ((row.ordinary_modal || row.runtime_binding !== null) &&
        row.runtime_binding !== hash(JSON.stringify(allocation.id))) ||
      (row.ordinary_modal && !journal) ||
      (journal && (journal.machineId !== row.provider_sandbox_id || journal.generation !== allocation.generation))
    )
      return disputed;
    const parsed = modalLaunchPayload.safeParse(JSON.parse(await decryptSecret(row.plan, key)));
    if (!parsed.success) return disputed;
    const { durableActor, allocation: plan, modal, snapshot } = parsed.data;
    if (!durableActor || !plan.durableVolume) return disputed;
    const deployment = modalDeploymentId(modal.environment, durableActor.controlUrl);
    if (
      durableActor.actorId !== actor.id ||
      modalPhysicalKey(modal.appId, deployment, sandboxId, allocation.generation) !== allocation.key ||
      modalAllocationIntent("create", { ...plan, durableVolume: plan.durableVolume }) !== allocation.intent ||
      durableActor.stateDir !== actor.mountPath ||
      durableActor.actorToken !== token(key, { id: actor.id, orgId: row.org_id }, actor.generation) ||
      hash(token(key, { id: actor.id, orgId: row.org_id }, actor.currentGeneration)) !== row.actor_token_hash ||
      plan.durableVolume.name !== actor.volumeName ||
      plan.durableVolume.mountPath !== actor.mountPath ||
      snapshot !== row.snapshot ||
      modal.appId !== row.app_id ||
      modal.workspace !== row.workspace ||
      modal.environment !== row.environment
    )
      return disputed;
  }
  const expiryReported =
    !!row.expiry_request &&
    (row.expiry_reported ||
      (await createDockerHostStore(sql, key).frozenExpiry(sandboxId, generation, row.expiry_request, settling)));
  return {
    sandboxId,
    generation,
    provider: row.provider,
    capabilities: capabilities(row.provider),
    orgId: row.org_id,
    ownerId: row.owner_id,
    recordId: row.provider_sandbox_id,
    actor: row.actor,
    ordinaryModal: row.ordinary_modal,
    allocation: row.allocation,
    docker: row.actor && row.docker_host_id ? await durableDockerTarget(sql, job.id) : undefined,
    resuming: row.resuming,
    ownerIsMember: row.owner_is_member,
    deadline,
    physical: row.physical,
    journal: row.journal,
    host: row.docker_host_id
      ? {
          hostId: row.docker_host_id,
          installationId: row.docker_installation_id,
          daemonGeneration: row.docker_generation,
          expiryReported,
          expiryRequest: row.expiry_request,
        }
      : null,
  } satisfies StopBinding;
}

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
    (!actor && (durableActor || allocation.durableVolume))
  )
    return;
  const placement = { snapshot, ...modal, imageId: allocation.source.ref };
  if (!actor) return { ...binding, placement, current: true };
  if (actor.id !== durableActor?.actorId) return;
  const target = await durableModalLaunchTarget(sql, job, parsed.data);
  if (!target || target.generation !== actor.generation || target.org_id !== orgId) return;
  return { ...binding, placement, current: !target.archived };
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
      if (runtimeBridgeProfile(binding.provider)?.placement === "dialout") {
        const reconcile = adapter?.durable;
        return reconcile && ((claim, context) => reconcile(claim, { ...context, canDispatch: async () => false }));
      }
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

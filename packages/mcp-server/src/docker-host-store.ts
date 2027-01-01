import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  DOCKER_IMAGE_UNAVAILABLE_MESSAGE,
  DOCKER_JOB_FAILURE_REASONS,
  DOCKER_LAUNCH_FAILURE_MESSAGES,
  DOCKER_SNAPSHOT_FAILURE_MESSAGES,
  type DockerHostSummary,
  type DockerJobFailureReason,
  OUTPUT_DIRECTORY,
  OUTPUT_MAX_READ_BYTES,
  ProviderError,
  type SandboxStatus,
  type Sql,
} from "@armada/core";
import {
  type DockerHostUpdatePolicy,
  type DockerHostUpdateResult,
  type DockerStartupDiagnostic,
  dockerStartupDiagnostic,
  isDockerHostUpdateResult,
  type parseDockerHostUpdateReport,
} from "@armada/core/contract";
import {
  decryptSecret,
  encryptSecret,
  isSnapshotBaselineTool,
  type Machine,
  type MachineIdentity,
  type MachineIncarnation,
  type MachineObservation,
  readOutputArchive,
  type SnapshotBaselineTool,
  VaultError,
} from "@armada/core/server";
import { DOCKER_HOST_TELEMETRY_FAILURE_REASONS } from "../../core/src/docker-api.ts";
import {
  type BootstrapDescriptor,
  canonicalDockerHostJob,
  type DockerHostJob,
  dockerMachineJobId,
  parseDockerHostJob,
} from "../../core/src/docker-host-job.ts";
import type { DockerHostResultTelemetry } from "../../core/src/docker-host-wire.ts";
import type { DockerHostResources } from "../../core/src/docker-resources.ts";
import { type DockerResourceOverrides, dockerResourcePolicy } from "../../core/src/docker-resources.ts";
import { TEMPLATE_PAUSE_HEAD, TEMPLATE_PAUSE_ID } from "./account-template-pause.ts";
import {
  admitDockerCapacity,
  DOCKER_CAPACITY_USAGE_SQL,
  DockerHostDraining,
  DockerHostFull,
  DockerLimitsRefused,
  type DockerPolicyRow,
  hostResourcePolicy,
} from "./docker-capacity.ts";
import {
  DURABLE_DOCKER_STOP_ATTEMPTS,
  type DurableDockerStop,
  dockerBacking,
  enqueueBackingStop,
  lockCancelledDockerLaunch,
} from "./docker-durable-stop.ts";
import { hostDrainingSql } from "./docker-host-drain.ts";
import { dockerHostVersionStatus, supportsDockerHostProtocol } from "./docker-host-version.ts";
import { bootstrapIdSql, cancelDockerLaunchMailbox, machineStartupMailbox } from "./docker-launch-mailbox.ts";
import {
  createDockerMachineAdapter,
  type DockerMachineMailbox,
  DockerMachinePending,
} from "./docker-machine-adapter.ts";
import { createDockerMachineGenerationBindings, projectDockerMachineInventory } from "./docker-machine-bindings.ts";
import { type DockerInventoryContainer, dockerInventoryDeploymentId } from "./docker-machine-inventory.ts";
import { authorizeSnapshotBuild, resolveDockerSnapshot } from "./docker-snapshot-data.ts";
import { durableChildCompleted } from "./durable-agents-children.ts";
import {
  dockerDurableLaunchKey,
  durableDockerVolume,
  lockDockerActor,
  markDockerVolumeInitialized,
} from "./durable-agents-docker-volume.ts";
import type { Actor as DurableActor } from "./durable-agents-store.ts";
import { resumeDispatchAuthority } from "./jobs/resume-authority.ts";
import type { Job as RunnerJob } from "./jobs/runner.ts";
import type { DockerStopIntent } from "./jobs/stop.ts";
import {
  ConflictingJobRequest,
  createJobsStore,
  dockerLaunchBudgetSpent,
  dockerStopPending,
  expireDurableDockerLaunch,
  JOBS_WAKE,
  jobRequestKey,
  recordDockerRestoreEvidence,
  recordDockerStartupPreparation,
  recordResumeBootstrapTicket,
  wakeSandboxJobs,
  withJobLease,
} from "./jobs/store.ts";
import { dockerPickupAllowed, lockOwnedLaunchAccount, ownedLaunchAccount } from "./launch-credit.ts";
import { recordLaunchStageForActivation } from "./launch-stage-record.ts";
import { collectOutputTransfers, DOCKER_RETAINED_OUTPUT_STOP, recordDockerOutputUpload } from "./output-transfers.ts";
import { noteAdmission } from "./request-observability.ts";
import { lockRuntimeAccount } from "./runtime-account-admission.ts";
import { createRuntimeEnrolments, scopedRuntimeSql } from "./runtime-enrolment.ts";
import { currentDockerRuntimeIssuer, unsettledRuntimeCommands } from "./runtime-idle-evidence.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import {
  adoptDockerRestoreForCleanup,
  attachDockerRestorePlacement,
  clearMissingDockerRetentionDeadlines,
  failDockerStartup,
  publishRuntimeReadiness,
  recordDockerCleanupReceipt,
  recordDockerRetentionDeadlines,
  transitionSandbox,
} from "./sandbox-lifecycle.ts";
import { enqueueStopOutput } from "./sandbox-outputs.ts";
import { broadcastTransactionWake, deferTransactionWake, eventFeedWakeKey } from "./wake-bus.ts";

type Actor = { userId: string; orgId: string };
type DurableCreateOwner = Pick<
  DurableActor,
  "id" | "orgId" | "ownerId" | "generation" | "status" | "activeSandboxId" | "dockerHostId" | "dockerInstallationId"
>;
type DurableCreateOutcome = "undispatched" | "pending" | "removed" | "unknown" | { machineId: string };
type ArchiveScope = Pick<DurableActor, "id" | "orgId" | "generation">;
type ArchiveJob = Extract<DockerHostJob, { operation: "deleteDurableVolume" }>;
type Job = DockerHostJob;
type StartupPreparation = Omit<BootstrapDescriptor, "enrolmentToken"> & {
  configuration: Record<string, unknown>;
  runnerId: string;
  credentialId: string;
  credentialVersion: number;
  resumeEpoch?: string;
};
type MachineHost = {
  startup?: StartupPreparation | undefined;
  hostId: string;
  installationId: string;
  actorEpoch?: string;
  canDispatch?: (tx: Sql, actorEpoch: string) => Promise<boolean>;
};
type RestoreClaim = Pick<RunnerJob, "id" | "sandbox_id" | "generation" | "lease_epoch">;
type DockerMachineOptions = MachineHost & {
  actor: Actor;
  inventory?: { hostToken: string; serverUrl: string; report: readonly DockerInventoryContainer[] };
  bootstrapDescriptor?: BootstrapDescriptor;
  restoreClaim?: RestoreClaim;
};
type BootstrapJob = Extract<Job, { operation: "bootstrap" | "resume" }>;
type RestoreJob = Extract<Job, { operation: "restore" }>;
type MachineCreateResult = { kind: "pending" | "unknown" } | { kind: "completed"; machine: MachineIdentity };
const dispatchPriority =
  "case when j.bound_operation in ('stop','delete') then 0 when j.bound_operation='restore' then 2 else 1 end,(j.snapshot_id is not null),j.position";

type Host = { id: string; org_id: string; owner_id: string };
type Bound = {
  snapshot_id?: string | null;
  bound_sandbox_id: string | null;
  bound_actor_id: string | null;
  bound_actor_epoch: string | null;
  bound_operation: string | null;
};
type StoredJob = Bound & {
  request_id: string;
  host_id: string;
  position: number | string;
  input_enc: Uint8Array<ArrayBuffer>;
  outcome: string | null;
  result_image_id?: string | null;
  result_machine_id?: string | null;
  absent_machine_id?: string | null;
  cancelled_at?: string | null;
};
function mailboxOutcome(receipt: StoredJob) {
  if (receipt.cancelled_at || receipt.outcome === "failed") return { kind: "unknown" } as const;
  return receipt.outcome === "completed"
    ? ({ kind: "completed", value: undefined } as const)
    : ({ kind: "pending" } as const);
}
type Sandbox = {
  id: string;
  org_id: string;
  owner_id: string;
  provider: string;
  provider_sandbox_id: string;
  docker_host_id: string;
  docker_installation_id: string;
  docker_generation: string;
  docker_image: string;
  docker_snapshot_id?: string | null;
  durable_actor_id?: string | null;
  effective_ttl_seconds: number;
  expires_at: Date | string;
  status: string;
  lifecycle_generation: string | number;
  credential_id: string | null;
  credential_version: number | null;
  harness: import("@armada/core").Harness;
  status_reason?: string | null;
  stop_requested_at: unknown;
  stopped_at?: unknown;
  deleted_at: unknown;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tokenPattern = /^[0-9a-f]{64}$/;

export class DockerHostDenied extends Error {
  constructor() {
    super("Docker host denied");
    this.name = "DockerHostDenied";
  }
}
class DockerLaunchExhausted extends DockerHostDenied {}

export class DockerHostUnavailable extends Error {
  constructor(cause: unknown) {
    super("Docker host unavailable", { cause });
    this.name = "DockerHostUnavailable";
  }
}
export class DockerHostPinned extends VaultError {
  constructor() {
    super("conflict", "Archive any actors pinned to this host, wait for cleanup, then retry uninstall.");
  }
}
function deny(): never {
  throw new DockerHostDenied();
}
function id(value: unknown): asserts value is string {
  if (typeof value !== "string" || !uuid.test(value)) deny();
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) deny();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) deny();
}
function hash(token: unknown): string {
  if (typeof token !== "string" || !tokenPattern.test(token)) deny();
  return createHash("sha256").update(token).digest("hex");
}
/** SQL predicate over job alias `j`: not reported running, not behind a running job of
 * its sandbox, and no second snapshot build while one runs. `$n` is the running uuid[].
 * Only a running job whose outcome is not yet recorded blocks: the daemon reports the
 * list once per held poll, and a job completed during the hold must free its sandbox
 * and the snapshot slot at once, not when the hold expires (#2561). */
function notRunning(n: number): string {
  return `not (j.request_id=any($${n}::uuid[])) and not exists(select 1 from public.docker_host_jobs r
    where r.host_id=j.host_id and r.request_id=any($${n}::uuid[]) and r.outcome is null
    and ((r.bound_sandbox_id=j.bound_sandbox_id
      and (j.bound_operation is distinct from 'restore' or r.bound_operation not in ('stop','delete','deletePhysical')))
      or (r.snapshot_id is not null and j.snapshot_id is not null)))`;
}
// Rank only deliverable startup work. Recheck the same pin under lock at final pickup.
function eligibleMachineLaunch(capability: number, pickup = false) {
  return `not exists(select 1 from public.jobs launch
    join public.docker_machine_bindings b on b.sandbox_id=launch.sandbox_id and b.machine_generation=launch.generation
    where launch.kind='launch' and launch.outcome ? 'docker_actor_epoch'
      and b.sandbox_id=j.bound_sandbox_id and b.host_id=j.host_id and ${machineStartupMailbox}
      and (not $${capability}::boolean or ${dockerLaunchBudgetSpent("launch")}
        or (not launch.outcome ? 'docker_issuer_fence' and exists(
          select 1 from public.sandboxes s where s.id=launch.sandbox_id and s.lifecycle_generation=launch.generation
            and s.status='starting' and not ${pickup ? lockOwnedLaunchAccount : ownedLaunchAccount}))
        or (launch.state in ('failed','done') and not (
          j.bound_operation='create' and ${dockerStopPending("launch.sandbox_id", "launch.generation", true)}
        ))))`;
}
function eligibleJob(physical: number, restore: number, bootstrap: number, durable: number, heldRetry = false) {
  const volume = heldRetry ? `($${durable}::boolean and h.supports_durable_volume)` : `$${durable}::boolean`;
  return `($${physical}::boolean or j.bound_operation is distinct from 'deletePhysical')
    and (${volume} or (j.bound_operation is distinct from 'deleteDurableVolume'
      and not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=j.bound_sandbox_id)))
    and ($${restore}::boolean or j.bound_operation is distinct from 'restore')
    and ($${bootstrap}::boolean or j.bound_operation is distinct from 'bootstrap' or not exists(
      select 1 from public.docker_machine_bindings b
      where b.sandbox_id=j.bound_sandbox_id and b.host_id=j.host_id and j.request_id=${bootstrapIdSql}))
    and ${eligibleMachineLaunch(bootstrap)}
    and (j.bound_operation is distinct from 'bootstrap' or not exists(
      select 1 from public.docker_machine_bindings b join public.docker_host_jobs a on a.request_id=b.daemon_generation
      join public.sandboxes s on s.id=b.sandbox_id
      where j.request_id=${bootstrapIdSql} and a.host_id=j.host_id
        and (a.outcome is null or (a.bound_operation='restore' and s.docker_generation<>b.daemon_generation))))
    and (j.bound_operation='restore' or not exists(
      select 1 from public.docker_host_jobs pending
      where pending.host_id=j.host_id and pending.bound_sandbox_id=j.bound_sandbox_id
        and pending.bound_operation='restore' and pending.outcome is null))`;
}

export { cancelDockerLaunchMailbox };

const archiveWakeSql = `w.kind='durable_wake' and w.durable_actor_id=a.id
  and w.idem_key=format('["internal","%s","durable_wake",null,null,"archive:%s"]',a.org_id,a.id)`;

export async function pruneCompletedDockerHostJobs(sql: Sql, cutoff: Date, batchLimit = 5000) {
  if (!Number.isFinite(cutoff.getTime())) throw new Error("Invalid retention cutoff.");
  if (!Number.isInteger(batchLimit) || batchLimit <= 0) throw new Error("Invalid retention batch limit.");
  const machineJobIdSql = (generation: string, operation: string) =>
    `left(encode(sha256(convert_to('docker-machine:'||${generation}::text||':'||${operation},'UTF8')),'hex'),32)::uuid`;
  const receiptActor = (job: "j" | "x") => `(${job}.bound_actor_id=p.owner_id or (
    -- Authorized admins can submit deterministic stop/delete attempts for ordinary snapshots.
    d.sandbox_id is null and p.docker_snapshot_id is not null and ${job}.bound_operation in ('stop','delete')
  ))`;
  const machineCleanupChainSql = (binding: "b" | "p", operation: string) => {
    const scope = `x.bound_sandbox_id=${binding}.sandbox_id and x.host_id=${binding}.host_id
      and ${binding === "b" ? "x.bound_actor_id=s.owner_id" : receiptActor("x")} and x.bound_operation=${operation}`;
    return `with recursive chain as (
      select x.request_id,x.position,x.outcome,x.cancelled_at from public.docker_host_jobs x
      where x.request_id=${machineJobIdSql(`${binding}.daemon_generation`, operation)} and ${scope}
      union all
      select x.request_id,x.position,x.outcome,x.cancelled_at from chain prev
      join public.docker_host_jobs x on x.request_id=${machineJobIdSql("prev.request_id", operation)}
      where x.position>prev.position and prev.outcome='failed' and prev.cancelled_at is null and ${scope}
    )`;
  };
  const archiveSettled = `a.status='archived' and a.active_sandbox_id is null and not exists (
    select 1 from public.jobs w where ${archiveWakeSql} and w.state in ('queued','leased')
  )`;
  const createRemains = `exists (
    select 1 from public.docker_host_jobs c
    join public.durable_agent_sandboxes h on h.sandbox_id=c.bound_sandbox_id and h.actor_id=d.actor_id
    where c.host_id=p.host_id and c.bound_actor_id=p.owner_id and c.bound_operation='create'
      and c.outcome is not null
  )`;
  const attachedBootstrap = `
    -- The daemon can report cleanup against its last bootstrap even after a failed start or lost ACK.
    a.active_sandbox_id=p.sandbox_id
    and a.generation=d.generation+case when a.status='archived' then 1 else 0 end
    and p.lifecycle_generation between p.machine_generation and p.machine_generation+
      case when p.status='deleted' then 2 when p.status in ('stopping','failed','stopped') then 1 else 0 end
    and not exists (select 1 from public.docker_machine_bindings newer where newer.sandbox_id=p.sandbox_id
      and newer.machine_generation>p.machine_generation)
    and exists (
      select 1 from public.docker_host_jobs c
      join public.docker_hosts h on h.id=c.host_id and h.org_id=p.org_id and h.installation_id=p.installation_id
      where c.request_id=p.daemon_generation and c.host_id=p.host_id and c.bound_sandbox_id=p.sandbox_id
        and c.bound_actor_id=p.owner_id and c.bound_actor_epoch=j.bound_actor_epoch and c.position<j.position
        and c.bound_operation='create' and c.outcome='completed' and c.cancelled_at is null and c.result_machine_id is not null
    )`;
  const pendingRestore = `exists (
    -- Before adoption even an ID-less receipt fences the source in reconcileRestoreStop.
    select 1 from public.docker_machine_bindings target
    where target.sandbox_id=p.sandbox_id and target.host_id=p.host_id and target.installation_id=p.installation_id
      and target.daemon_generation=j.request_id and target.machine_generation>p.machine_generation
      and target.machine_generation between p.lifecycle_generation-case
        when p.status in ('failed','stopping','stopped') then 1 else 0 end and p.lifecycle_generation
      and (j.outcome='completed' and j.cancelled_at is null or j.cancelled_at is not null and exists (
        select 1 from public.jobs w where w.sandbox_id=p.sandbox_id and w.org_id=p.org_id
          and w.kind='resume' and w.generation=target.machine_generation
          and coalesce(w.outcome->'evidence',w.outcome)->>'restoreDelivered'='true'
      ))
  )`;
  const snapshotCleanup = `exists (
    select 1 from public.docker_host_jobs c
    where c.request_id=p.daemon_generation and c.host_id=p.host_id and c.bound_sandbox_id=p.sandbox_id
      and c.bound_actor_id=p.owner_id and c.bound_operation in ('create','restore') and c.position<j.position
      and c.outcome='completed' and c.cancelled_at is null and c.result_machine_id is not null
      and (j.bound_operation<>'deletePhysical' or j.request_id=(
        -- Physical retries get fresh UUIDs. Mirror physicalRemovalReceipt within this allocation.
        select x.request_id from public.docker_host_jobs x
        where x.host_id=p.host_id and x.bound_sandbox_id=p.sandbox_id and x.bound_actor_id=p.owner_id
          and x.bound_operation='deletePhysical' and x.position>c.position
        order by (x.outcome is not distinct from 'completed' and x.cancelled_at is null) desc,x.position desc limit 1
      ))
  )`;
  const { rows } = await sql.query<{ count: number }>(
    `with placement as not materialized (
       select b.sandbox_id,b.host_id,b.installation_id,b.daemon_generation,b.machine_generation,s.org_id,s.owner_id,
              s.docker_snapshot_id,s.status,s.deleted_at,s.lifecycle_generation,
              -- A known machine (2) supersedes both kinds of evidence. A compensated
              -- create (1) supersedes only an earlier compensation, never a known machine.
              (select case
                 when c.outcome='completed' and c.cancelled_at is null and c.result_machine_id is not null then 2
                 when c.outcome='failed' and exists (
                   ${machineCleanupChainSql("b", "'delete'")}
                   select 1 from chain where outcome='completed' and cancelled_at is null and position>c.position
                 ) then 1 end
               from public.docker_host_jobs c
               where c.request_id=b.daemon_generation and c.host_id=b.host_id and c.bound_sandbox_id=s.id
                 and c.bound_actor_id=s.owner_id and c.bound_operation='create') as evidence,
              (select v.request_id from public.docker_host_jobs v
               where v.request_id=${machineJobIdSql("b.daemon_generation", "'deleteDurableVolume'")}
                 and v.host_id=b.host_id and v.bound_sandbox_id=s.id and v.bound_actor_id=s.owner_id
                 and v.bound_operation='deleteDurableVolume' and v.outcome='completed'
                 and v.cancelled_at is null) as volume_removal
       from public.sandboxes s
       join public.docker_machine_bindings b on b.sandbox_id=s.id and b.host_id=s.docker_host_id
         and b.installation_id=s.docker_installation_id and b.daemon_generation=s.docker_generation
     ), batch as (
       select j.ctid
       from public.docker_host_jobs j
       where j.outcome is not null
         and coalesce(j.completed_at, j.created_at) < $1::timestamptz
         and (j.bound_sandbox_id is null or j.bound_operation not in ('create','bootstrap','restore','stop','delete','deletePhysical','deleteDurableVolume')
           or not exists (
             select 1 from placement p
             left join public.durable_agent_sandboxes d on d.sandbox_id=p.sandbox_id
             left join lateral (
               select id,org_id,status,active_sandbox_id,generation from public.durable_agents
               where id=d.actor_id and org_id=d.org_id and org_id=p.org_id and owner_id=p.owner_id
                 and docker_host_id=p.host_id and docker_installation_id=p.installation_id and generation>=d.generation
               limit 1
             ) a on true
             where p.sandbox_id=j.bound_sandbox_id and p.host_id=j.host_id and ${receiptActor("j")}
               and case
                 when j.bound_operation='create' then j.request_id=p.daemon_generation
                 when j.bound_operation='restore' then d.sandbox_id is null and (
                   j.request_id=p.daemon_generation and j.outcome='completed' and j.cancelled_at is null
                   or ${pendingRestore}
                 )
                 when j.bound_operation='deletePhysical' then d.sandbox_id is null
                 when j.request_id=${machineJobIdSql("p.daemon_generation", "j.bound_operation")} then true
                 else (j.bound_operation='stop' or (d.sandbox_id is not null and j.bound_operation='delete')) and exists (
                   ${machineCleanupChainSql("p", "j.bound_operation")}
                   select 1 from chain where request_id=j.request_id
                 )
               end
               and case
                 -- Even a failed create can leave a HOME with the original snapshot labels.
                 when d.sandbox_id is null then p.docker_snapshot_id is not null and p.status<>'deleted'
                   and p.deleted_at is null and (j.bound_operation in ('create','restore')
                     or j.bound_operation in ('stop','delete','deletePhysical') and ${snapshotCleanup})
                 when a.id is null
                   or (j.bound_operation='deleteDurableVolume' and a.status<>'archived') then false
                 when j.bound_operation='bootstrap' then ${attachedBootstrap}
                 -- A cancellation can still receive a late authenticated ACK while attached.
                 when a.active_sandbox_id=p.sandbox_id then true
                 when j.bound_operation<>'deleteDurableVolume' and p.evidence is null then false
                 when j.bound_operation='stop' and p.evidence=1 then false
                 else not exists (
                   select 1 from public.durable_agent_sandboxes n
                   join public.docker_host_jobs e on e.bound_sandbox_id=n.sandbox_id
                     and e.host_id=p.host_id and e.bound_actor_id=p.owner_id
                     and (e.bound_operation='create' or (a.status='archived' and e.bound_operation='deleteDurableVolume'))
                   where n.actor_id=d.actor_id and n.generation between d.generation and a.generation
                     and exists (
                       select 1 from placement next
                       where next.sandbox_id=n.sandbox_id and next.org_id=p.org_id and next.owner_id=p.owner_id
                         and next.host_id=p.host_id and next.installation_id=p.installation_id
                         and ((n.generation>d.generation and next.evidence>=coalesce(p.evidence,0))
                           or (${archiveSettled} and next.volume_removal is not null
                             and (j.bound_operation<>'deleteDurableVolume' or not ${createRemains})))
                       offset 0
                     )
                 )
               end
         ))
       limit $2
       for update of j skip locked
     ), deleted as (
       delete from public.docker_host_jobs j
       using batch
       where j.ctid = batch.ctid
       returning 1
     )
     select count(*)::int as count from deleted`,
    [cutoff.toISOString(), batchLimit],
  );
  return rows[0]?.count ?? 0;
}

type MachineCleanupOperation = "stop" | "delete";
type CleanupReceipt = StoredJob & {
  retain: boolean | undefined;
  durableId: string | undefined;
  attempts: number;
};
type DurableCleanup = {
  id: string;
  lifecycle: string;
  jobId: string;
  daemonGeneration: string;
  dispatch(tx: Sql, operation: MachineCleanupOperation, retry: boolean): Promise<boolean>;
};
function isCleanupOperation(operation: string | null): operation is MachineCleanupOperation {
  return operation === "stop" || operation === "delete";
}

async function cleanupTarget(tx: Sql, sandboxId: string, generation: number | string, actor: Actor, durableId: string) {
  const backing = (await dockerBacking(tx, sandboxId, generation)) ?? deny();
  if (
    backing.id !== durableId ||
    backing.ownerId !== actor.userId ||
    backing.orgId !== actor.orgId ||
    !backing.pending ||
    !["stopping", "failed", "stopped"].includes(backing.sandboxStatus)
  )
    deny();
  return backing;
}

function generationFenced(operation: string | null) {
  return operation === "deletePhysical" || operation === "restore";
}
function input(job: Job): string {
  try {
    return canonicalDockerHostJob(job);
  } catch {
    return deny();
  }
}
function pickedUpEnvelope(job: Job) {
  return JSON.stringify({ bound: 1, job: JSON.parse(input(job)), durablePickedUp: true });
}

/** Internal service-role store, deliberately not mounted as a route or wired into placement.
 * Poll is at-least-once; a host must serialize execution per sandbox, report what it is
 * still executing, and deduplicate request IDs durably.
 * Only trusted bootstrap tickets and authorized snapshot definitions enter this mailbox; Docker argv is generated on the host, and model credentials never enter build jobs.
 */
export function createDockerHostStore(sql: Sql, key: string) {
  const stopJobs = createJobsStore(sql, key);
  async function transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    try {
      if (!sql.transaction) throw new Error("Docker host store requires transactions");
      return await sql.transaction(work);
    } catch (error) {
      if (
        error instanceof DockerHostDenied ||
        error instanceof DockerMachinePending ||
        error instanceof DockerHostDraining ||
        error instanceof DockerHostFull ||
        error instanceof DockerLimitsRefused ||
        error instanceof ProviderError ||
        error instanceof VaultError
      )
        throw error;
      throw new DockerHostUnavailable(error);
    }
  }
  async function admin(tx: Sql, actor: Actor) {
    exact(actor, ["userId", "orgId"]);
    id(actor.userId);
    id(actor.orgId);
    const result = await tx.query(
      `select 1 from public.members where org_id=$1 and user_id=$2 and role='admin' for share`,
      [actor.orgId, actor.userId],
    );
    if (!result.rows.length) deny();
  }
  async function owned(tx: Sql, actor: Actor, hostId: string) {
    await admin(tx, actor);
    id(hostId);
    const result = await tx.query<Host>(
      `select id,org_id,owner_id from public.docker_hosts where id=$1 and org_id=$2 and revoked_at is null for update`,
      [hostId, actor.orgId],
    );
    return result.rows[0] ?? deny();
  }
  async function authenticate(
    tx: Sql,
    hostToken: string,
    installationId: string,
    actorId?: string,
    refusalActors: readonly string[] = [],
  ) {
    id(installationId);
    const result = await tx.query<Host>(
      `select id,org_id,owner_id from public.docker_hosts
      where hash=$1 and installation_id=$2 and revoked_at is null`,
      [hash(hostToken), installationId],
    );
    const host = result.rows[0] ?? deny();
    const member = await tx.query<{ user_id: string }>(
      `select user_id from public.members where org_id=$1 and user_id=any($2::uuid[]) order by user_id for share`,
      [host.org_id, [host.owner_id, actorId ?? host.owner_id, ...refusalActors]],
    );
    if (!member.rows.some((row) => row.user_id === host.owner_id)) deny();
    // Membership -> host -> job is the lock order for every operation. Recheck the
    // credential after taking the host lock so a concurrent revoke cannot slip through.
    const locked = await tx.query<Host>(
      `select id,org_id,owner_id from public.docker_hosts where id=$1 and org_id=$2 and owner_id=$3
       and hash=$4 and installation_id=$5 and revoked_at is null for update`,
      [host.id, host.org_id, host.owner_id, hash(hostToken), installationId],
    );
    return locked.rows[0] ?? deny();
  }
  // Retained credentials accept physical facts, never new launch authority.
  async function reconcileHost(
    tx: Sql,
    hostToken: string,
    installationId: string,
    actorId?: string,
    refusalActors: readonly string[] = [],
  ) {
    id(installationId);
    const actorIds = actorId ? [actorId, ...refusalActors] : refusalActors;
    if (actorIds.length) {
      // Preserve membership -> host lock order for cleanup dispatch authorization.
      await tx.query(
        `select m.user_id from public.members m join public.docker_hosts h on h.org_id=m.org_id
         where h.hash=$1 and h.installation_id=$2 and (m.user_id=h.owner_id or m.user_id=any($3::uuid[])) order by m.user_id for share of m`,
        [hash(hostToken), installationId, actorIds],
      );
    }
    const result = await tx.query<Host>(
      `select id,org_id,owner_id from public.docker_hosts where hash=$1 and installation_id=$2 for update`,
      [hash(hostToken), installationId],
    );
    return result.rows[0] ?? deny();
  }
  async function insert(
    tx: Sql,
    hostId: string,
    job: Job,
    bound: Bound,
    lifecycleGeneration?: string,
    runnerJobId?: string,
    machineRetain?: boolean,
    machinePhysicalDelete?: true,
    retryAfter?: string,
    durable?: { id: string; partialCreateGeneration?: number; archiveGeneration?: number },
  ) {
    const durableId = durable?.id;
    const canonical = input(job);
    if (retryAfter && !durableId && (job.operation !== "stop" || !machineRetain || !lifecycleGeneration)) deny();
    if (
      isCleanupOperation(job.operation) &&
      (job.requestId === dockerMachineJobId(retryAfter ?? job.request.generation, job.operation)) !==
        (lifecycleGeneration !== undefined)
    )
      deny();
    // Deliberately incompatible with old strict mailbox readers: a mixed-version
    // server must fail closed, never deliver bound work without actor admission.
    const serialized = JSON.stringify({
      bound: 1,
      job: JSON.parse(canonical),
      lifecycleGeneration,
      runnerJobId,
      machineRetain,
      machinePhysicalDelete,
      retryAfter,
      durableId,
      partialCreateGeneration: durable?.partialCreateGeneration,
      archiveGeneration: durable?.archiveGeneration,
    });
    const metadata: Bound = { snapshot_id: null, ...bound };
    const inserted = await tx.query(
      `insert into public.docker_host_jobs(request_id,host_id,input_enc,bound_sandbox_id,bound_actor_id,bound_actor_epoch,bound_operation,snapshot_id)
       values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning request_id`,
      [
        job.requestId,
        hostId,
        await encryptSecret(serialized, key),
        metadata.bound_sandbox_id,
        metadata.bound_actor_id,
        metadata.bound_actor_epoch,
        metadata.bound_operation,
        metadata.snapshot_id ?? null,
      ],
    );
    const existing =
      (await tx.query<StoredJob>(`select * from public.docker_host_jobs where request_id=$1`, [job.requestId]))
        .rows[0] ?? deny();
    const saved = await decryptSecret(existing.input_enc, key);
    if (
      existing.host_id !== hostId ||
      (saved !== serialized &&
        !(job.operation === "create" && job.request.durableVolume && saved === pickedUpEnvelope(job))) ||
      Object.keys(metadata).some(
        (field) => String(existing[field as keyof Bound]) !== String(metadata[field as keyof Bound]),
      )
    )
      deny();
    // A conflicting row is a replay of an already admitted request: no new host work.
    if (inserted.rows.length) {
      // The SQL adapter publishes after the outer transaction commits, including
      // enqueues made through a scoped transaction owned by another service.
      await broadcastTransactionWake(tx, `host:${hostId}`);
      noteAdmission();
    }
    return { requestId: job.requestId };
  }
  async function readJob(row: StoredJob, expectedGeneration?: Sandbox["lifecycle_generation"]): Promise<Job> {
    return (await readStoredJob(row, expectedGeneration)).job;
  }

  async function readStoredJob(row: StoredJob, expectedGeneration?: Sandbox["lifecycle_generation"]) {
    let durablePickedUp = false;
    let archiveGeneration: number | undefined;
    let partialCreateGeneration: number | undefined;
    let pickup: string | undefined;
    let runnerJobId: string | undefined;
    let lifecycleGeneration: string | undefined;
    let machineRetain: boolean | undefined;
    let machinePhysicalDelete = false;
    let retryAfter: string | undefined;
    let durableId: string | undefined;
    const plaintext = await decryptSecret(row.input_enc, key).catch((error: unknown) => {
      if (row.bound_operation === "restore" && error instanceof DOMException && error.name === "OperationError") deny();
      throw error;
    });
    let stored: unknown;
    try {
      stored = JSON.parse(plaintext);
    } catch (error) {
      if (row.bound_operation === "restore") deny();
      throw error;
    }
    if (row.bound_sandbox_id !== null || row.snapshot_id) {
      if (!stored || typeof stored !== "object" || Array.isArray(stored)) deny();
      const fenced =
        generationFenced(row.bound_operation) ||
        (isCleanupOperation(row.bound_operation) && "lifecycleGeneration" in stored);
      const machineStop = fenced && row.bound_operation === "stop";
      if (fenced && isCleanupOperation(row.bound_operation) && "durableId" in stored) {
        id(stored.durableId);
        durableId = stored.durableId;
      }
      if (durableId && row.bound_operation === "delete" && "partialCreateGeneration" in stored) {
        const generation = stored.partialCreateGeneration;
        if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) deny();
        partialCreateGeneration = generation;
      }
      if (row.bound_operation === "deleteDurableVolume") {
        if (!("durableId" in stored) || !("archiveGeneration" in stored)) deny();
        id(stored.durableId);
        durableId = stored.durableId;
        const generation = stored.archiveGeneration;
        if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) deny();
        archiveGeneration = generation;
      }
      durablePickedUp =
        (row.bound_operation === "create" || !!partialCreateGeneration || !!archiveGeneration) &&
        "durablePickedUp" in stored;
      machinePhysicalDelete = row.bound_operation === "deletePhysical" && "machinePhysicalDelete" in stored;
      exact(stored, [
        "bound",
        "job",
        ...(durablePickedUp ? ["durablePickedUp"] : []),
        ...(partialCreateGeneration ? ["partialCreateGeneration"] : []),
        ...(archiveGeneration ? ["archiveGeneration"] : []),
        ...(fenced ? ["lifecycleGeneration"] : []),
        ...(machineStop ? ["machineRetain"] : []),
        ...(durableId ? ["durableId"] : []),
        ...((machineStop || (durableId && !archiveGeneration)) && "retryAfter" in stored ? ["retryAfter"] : []),
        ...(machinePhysicalDelete ? ["machinePhysicalDelete"] : []),
        ...(row.bound_operation === "restore" ? ["runnerJobId"] : []),
      ]);
      if (row.bound_operation === "restore") {
        id(stored.runnerJobId);
        runnerJobId = stored.runnerJobId;
      }
      if (stored.bound !== 1 || (machinePhysicalDelete && stored.machinePhysicalDelete !== true)) deny();
      if (durablePickedUp && stored.durablePickedUp !== true) deny();
      if ((partialCreateGeneration || archiveGeneration) && !durablePickedUp)
        pickup = JSON.stringify({ ...stored, durablePickedUp: true });
      if (machineStop) {
        if (typeof stored.machineRetain !== "boolean") deny();
        machineRetain = stored.machineRetain;
        if (durableId && machineRetain) deny();
      }
      if ("retryAfter" in stored) {
        id(stored.retryAfter);
        if (!machineRetain && !durableId) deny();
        retryAfter = stored.retryAfter;
      }
      if (fenced) {
        if (
          typeof stored.lifecycleGeneration !== "string" ||
          !/^[1-9][0-9]*$/.test(stored.lifecycleGeneration) ||
          (expectedGeneration !== undefined && stored.lifecycleGeneration !== String(expectedGeneration))
        )
          deny();
        lifecycleGeneration = stored.lifecycleGeneration;
      }
      stored = stored.job;
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) deny();
    let job: Job;
    try {
      job = parseDockerHostJob({ ...stored, requestId: row.request_id });
    } catch (error) {
      if (row.bound_operation === "restore") deny();
      throw error;
    }
    if ((generationFenced(job.operation) || job.request.durableVolume) && row.bound_sandbox_id === null) deny();
    if (durablePickedUp && !job.request.durableVolume) deny();
    if (durableId && job.request.durableVolume?.actorId !== durableId) deny();
    if (
      row.bound_sandbox_id !== null &&
      (job.request.sandboxId !== row.bound_sandbox_id || job.operation !== row.bound_operation)
    )
      deny();
    if (
      row.snapshot_id &&
      (job.operation !== "buildSnapshot" ||
        job.build.id !== row.snapshot_id ||
        job.build.ownerId !== row.bound_actor_id)
    )
      deny();
    const machineCleanup = isCleanupOperation(job.operation) && lifecycleGeneration !== undefined;
    if (
      isCleanupOperation(job.operation) &&
      machineCleanup &&
      job.requestId !== dockerMachineJobId(retryAfter ?? job.request.generation, job.operation)
    )
      deny();
    return {
      job,
      runnerJobId,
      lifecycleGeneration,
      machineCleanup,
      machineRetain,
      machinePhysicalDelete,
      durablePickedUp,
      durableId,
      partialCreateGeneration,
      archiveGeneration,
      pickup,
      retryAfter,
    };
  }
  async function sandbox(tx: Sql, sandboxId: string, host: Host, installationId: string) {
    const row = (
      await tx.query<Sandbox>(
        `select s.*,d.actor_id as durable_actor_id from public.sandboxes s
         left join public.durable_agent_sandboxes d on d.sandbox_id=s.id where s.id=$1
           and (d.actor_id is not null or not exists(select 1 from public.jobs j
             where j.kind='launch' and j.sandbox_id=s.id and j.outcome ? 'docker_issuer_fence'))
         for update of s`,
        [sandboxId],
      )
    ).rows[0];
    if (
      !row ||
      row.org_id !== host.org_id ||
      row.docker_host_id !== host.id ||
      row.docker_installation_id !== installationId ||
      row.provider_sandbox_id !== `armada-${installationId}-${host.id}-${row.id}-${row.docker_generation}`
    )
      deny();
    return row;
  }
  async function lockSandboxAdmission(
    tx: Sql,
    actor: Actor,
    sandboxId: string,
    operation: "create" | "stop" | "delete" | "restore" | "deletePhysical" | "bootstrap",
    scope?: MachineHost,
  ) {
    exact(actor, ["userId", "orgId"]);
    id(actor.userId);
    id(actor.orgId);
    id(sandboxId);
    const hint =
      (
        await tx.query<Sandbox & { issuer_id: string }>(
          `select s.*,h.owner_id as issuer_id from public.sandboxes s join public.docker_hosts h on h.id=s.docker_host_id
       where s.id=$1 and s.org_id=$2`,
          [sandboxId, actor.orgId],
        )
      ).rows[0] ?? deny();
    if (scope && (scope.hostId !== hint.docker_host_id || scope.installationId !== hint.docker_installation_id)) deny();
    if (
      operation === "create" ||
      operation === "bootstrap" ||
      operation === "delete" ||
      (operation === "stop" && !scope)
    )
      await lockDockerActor(tx, sandboxId);
    const members = await tx.query<{ user_id: string }>(
      `select user_id from public.members where org_id=$1 and user_id in ($2,$3,$4) order by user_id for update`,
      [actor.orgId, actor.userId, hint.issuer_id, hint.owner_id],
    );
    const locked = new Set(members.rows.map((m) => m.user_id));
    const cleanup = operation === "stop" || operation === "delete";
    if (!locked.has(actor.userId) || (!cleanup && !locked.has(hint.issuer_id))) deny();
    const host =
      (
        await tx.query<Host & { revoked: boolean; draining: boolean }>(
          `select id,org_id,owner_id,revoked_at is not null as revoked,draining_at is not null as draining from public.docker_hosts where id=$1 and org_id=$2 and owner_id=$3
       and installation_id=$4 and hash is not null and registration_hash is null and ($5::boolean or revoked_at is null) for update`,
          [hint.docker_host_id, actor.orgId, hint.issuer_id, hint.docker_installation_id, cleanup],
        )
      ).rows[0] ?? deny();
    const row = await sandbox(tx, sandboxId, host, hint.docker_installation_id);
    if (row.owner_id !== hint.owner_id || (row.durable_actor_id && (scope?.startup || operation === "restore"))) deny();
    return { host, row };
  }
  async function permission(tx: Sql, actor: Actor, row: Sandbox, operation: string, epoch?: string | null) {
    const member = (
      await tx.query<{ role: string; epoch: string }>(
        `select m.role,e.epoch::text from public.members m join public.mcp_actor_epochs e using(org_id,user_id)
       where m.org_id=$1 and m.user_id=$2`,
        [actor.orgId, actor.userId],
      )
    ).rows[0];
    if (
      !member ||
      row.org_id !== actor.orgId ||
      (epoch != null && member.epoch !== String(epoch)) ||
      (row.owner_id !== actor.userId && (!(operation === "stop" || operation === "delete") || member.role !== "admin"))
    )
      deny();
    return member.epoch;
  }
  async function fenceFreshStartup(tx: Sql, row: Sandbox) {
    const { rows } = await tx.query(`select 1 where ${dockerStopPending("$1", "$2")}`, [
      row.id,
      row.lifecycle_generation,
    ]);
    if (rows.length) deny();
  }
  async function state(tx: Sql, row: Sandbox, operation: string) {
    if (operation === "stop") return;
    if (operation === "deletePhysical") {
      if (!["failed", "deleted"].includes(row.status)) deny();
      return;
    }
    if (operation === "delete") {
      if (!["stopped", "failed", "deleted"].includes(row.status)) deny();
      return;
    }
    if (
      !(operation === "create" ? row.status === "starting" : ["starting", "ready", "running"].includes(row.status)) ||
      row.stop_requested_at !== null ||
      row.deleted_at !== null
    )
      deny();
    const live = await tx.query(`select 1 from public.sandboxes where id=$1 and expires_at>now()`, [row.id]);
    if (!live.rows.length) deny();
  }
  async function assertIdleStop(tx: Sql, row: Sandbox, hostId: string, sequence: string) {
    if (row.durable_actor_id || row.status !== "ready") deny();
    const pendingWork = await tx.query(
      `select 1 from public.docker_launch_manifests where sandbox_id=$1 and result_enc is null
             union all
             select 1 from public.account_turn_queue where sandbox_id=$1 and state in ('queued','dispatching')
             union all
             ${unsettledRuntimeCommands("$1", "$2", "$3")}
             union all select 1 from public.runtime_commands where sandbox_id=$1
               and starts_with(request_id,'docker_prompt_') and sequence>$4
             limit 1`,
      [row.id, row.lifecycle_generation, hostId, sequence],
    );
    if (pendingWork.rows.length) deny();
  }
  async function checkpointedStop(tx: Sql, row: Sandbox, checkpoint: string) {
    const proof = await tx.query<{ work_merged: boolean; epoch: string }>(
      `select p.merge_stop as work_merged,p.epoch::text from public.sandboxes s join public.runtime_enrolments r
       on r.sandbox_id=s.id and r.lifecycle_generation=s.lifecycle_generation and r.runtime_hash is not null
       join public.runtime_checkpoints p on p.sandbox_id=s.id and p.epoch=r.epoch
       where s.id=$1 and p.request_id=$2 and p.watermark is not null
       and ${currentDockerRuntimeIssuer("s.docker_host_id")}
       and p.watermark=(select coalesce(max(sequence),0) from public.runtime_events where sandbox_id=s.id)
       and s.status in ('ready','running') and s.stop_requested_at is null and s.expires_at>now()
       and s.activity_lease_id is null and not s.application_secret_tainted
       and (not exists(select 1 from public.account_turn_queue q where q.sandbox_id=s.id
         and q.state in ('queued','dispatching')) or (not p.merge_stop and exists(
            select 1 from public.account_turn_queue q where ${TEMPLATE_PAUSE_HEAD}
              and p.request_id=${TEMPLATE_PAUSE_ID} and q.queued_generation=s.lifecycle_generation)))`,
      [row.id, checkpoint],
    );
    return proof.rows[0] ?? deny();
  }
  async function machine(tx: Sql, row: Sandbox, operation: string) {
    const durableVolume =
      row.durable_actor_id && (operation === "create" || operation === "bootstrap")
        ? ((await durableDockerVolume(tx, row.id)) ?? deny())
        : undefined;
    if (durableVolume === "exhausted") throw new DockerLaunchExhausted();
    const original = (
      await tx.query<StoredJob & { actor_id: string | null; state_dir: string | null }>(
        `select j.*,d.actor_id,a.state_dir from public.docker_host_jobs j
         left join public.durable_agent_sandboxes d on d.sandbox_id=j.bound_sandbox_id
         left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id
         where j.bound_sandbox_id=$1
         and (bound_operation='create' or (bound_operation='restore' and request_id=$2 and outcome='completed'
           and cancelled_at is null))
         order by (bound_operation='restore') desc limit 1`,
        [row.id, row.docker_generation],
      )
    ).rows[0];
    if (!original) {
      if (row.durable_actor_id && !durableVolume) deny();
      if (operation !== "create" && (!isCleanupOperation(operation) || !(await currentMachineCleanup(tx, row)))) deny();
      // Cleanup and replay validate an existing sandbox's identity; a drain must not hide its source.
      const source =
        operation === "create" && row.docker_snapshot_id
          ? await resolveDockerSnapshot(tx, { userId: row.owner_id, orgId: row.org_id }, row.docker_snapshot_id, {
              allowDraining: true,
            })
          : undefined;
      if (
        source &&
        (source.image_id !== row.docker_image ||
          source.host_id !== row.docker_host_id ||
          source.installation_id !== row.docker_installation_id)
      )
        deny();
      return {
        ...(durableVolume && { durableVolume }),
        ...(source ? { snapshot: { id: source.id, ownerId: source.owner_id, visibility: source.visibility } } : {}),
        sandboxId: row.id,
        generation: row.docker_generation,
        image: row.docker_image,
        ttlSeconds: row.effective_ttl_seconds,
        expiresAt: new Date(row.expires_at).getTime(),
      };
    }
    const saved = await readJob(original);
    if (
      original.host_id !== row.docker_host_id ||
      (saved.request.durableVolume?.actorId ?? null) !== original.actor_id ||
      (original.actor_id &&
        (original.bound_actor_id !== row.owner_id ||
          original.request_id !== row.docker_generation ||
          saved.request.durableVolume?.mountPath !== original.state_dir)) ||
      (durableVolume && saved.request.durableVolume?.mountPath !== durableVolume.mountPath) ||
      (saved.operation !== "create" && saved.operation !== "restore") ||
      saved.request.sandboxId !== row.id ||
      saved.request.generation !== row.docker_generation ||
      saved.request.image !== row.docker_image ||
      (saved.request.snapshot?.id ?? null) !== (row.docker_snapshot_id ?? null) ||
      saved.request.expiresAt === undefined
    )
      deny();
    if (operation === "bootstrap" && original.outcome !== "completed") deny();
    return saved.request;
  }
  async function writeBoundCleanup(
    tx: Sql,
    row: Sandbox,
    operation: MachineCleanupOperation,
    requestId: string,
    actorId: string,
    actorEpoch: string,
  ) {
    return insert(
      tx,
      row.docker_host_id,
      { operation, requestId, request: await machine(tx, row, operation) },
      {
        bound_sandbox_id: row.id,
        bound_actor_id: actorId,
        bound_actor_epoch: actorEpoch,
        bound_operation: operation,
      },
    );
  }

  async function supersededLifecycle(
    tx: Sql,
    job: Pick<StoredJob, "bound_sandbox_id" | "request_id" | "position">,
    restoreOnly = false,
  ) {
    if (!restoreOnly) {
      const legacy = await tx.query(
        `select 1 from public.docker_host_jobs
         where bound_sandbox_id=$1 and position>$2
         and (bound_operation='bootstrap' and outcome is distinct from 'failed')
         limit 1`,
        [job.bound_sandbox_id, job.position],
      );
      if (legacy.rows.length) return true;
    }

    const { rows } = await tx.query<
      StoredJob & {
        target_generation: string;
        target_daemon_generation: string;
        source_daemon_generation: string;
      }
    >(
      `select later.*, target.machine_generation::text as target_generation,
         target.daemon_generation as target_daemon_generation, source.daemon_generation as source_daemon_generation
       from public.docker_host_jobs later
       join public.sandboxes s on s.id=later.bound_sandbox_id and s.docker_host_id=later.host_id
       join public.docker_machine_bindings target on target.sandbox_id=s.id
         and target.host_id=s.docker_host_id and target.installation_id=s.docker_installation_id
         and target.machine_generation between s.lifecycle_generation-case
           when s.status in ('failed','stopping','stopped') then 1 else 0 end and s.lifecycle_generation
         and target.daemon_generation<>s.docker_generation
       join public.docker_machine_bindings source on source.sandbox_id=s.id
         and source.host_id=s.docker_host_id and source.installation_id=s.docker_installation_id
         and source.daemon_generation=s.docker_generation and source.machine_generation<target.machine_generation
       where later.bound_sandbox_id=$1 and later.request_id<>$2 and later.bound_operation='restore'
         and (later.outcome is distinct from 'failed' or later.cancelled_at is not null)`,
      [job.bound_sandbox_id, job.request_id],
    );
    for (const row of rows) {
      try {
        const intent = await readJob(row, row.target_generation);
        if (
          intent.operation === "restore" &&
          intent.request.generation === row.target_daemon_generation &&
          intent.predecessor.request.generation === row.source_daemon_generation
        )
          return true;
      } catch (error) {
        if (!(error instanceof DockerHostDenied)) throw error;
      }
    }
    return false;
  }

  async function validateRestoreTarget(tx: Sql, logical: Sandbox, job: RestoreJob) {
    if (
      logical.durable_actor_id ||
      job.request.sandboxId !== logical.id ||
      logical.status !== "starting" ||
      logical.docker_generation !== job.predecessor.request.generation ||
      logical.docker_image !== job.request.image ||
      (logical.docker_snapshot_id ?? null) !== (job.request.snapshot?.id ?? null) ||
      new Date(logical.expires_at).getTime() !== job.request.expiresAt
    )
      deny();
    await state(tx, logical, "restore");
    await requireRestoreBindings(tx, logical, job);
  }

  async function requireRestoreBindings(
    tx: Sql,
    logical: Sandbox,
    job: RestoreJob,
    targetGeneration = logical.lifecycle_generation,
  ) {
    const bindings = await tx.query(
      `select 1 from public.docker_machine_bindings target join public.docker_machine_bindings source
         on source.sandbox_id=target.sandbox_id and source.host_id=target.host_id
         and source.installation_id=target.installation_id and source.machine_generation<target.machine_generation
       where target.sandbox_id=$1 and target.host_id=$2 and target.installation_id=$3
         and target.machine_generation=$4 and target.daemon_generation=$5 and source.daemon_generation=$6`,
      [
        logical.id,
        logical.docker_host_id,
        logical.docker_installation_id,
        targetGeneration,
        job.request.generation,
        job.predecessor.request.generation,
      ],
    );
    if (!bindings.rows.length) deny();
  }

  async function requireRestoreRunner(tx: Sql, runnerJobId: unknown, logical: Sandbox, leaseEpoch?: string) {
    id(runnerJobId);
    const { rows } = await tx.query(
      `select 1 from public.jobs j join public.sandboxes s on s.id=j.sandbox_id
       where j.id=$1 and j.org_id=$2 and j.sandbox_id=$3 and j.generation=$4
         and j.kind='resume' and s.lifecycle_generation=j.generation
         and not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=s.id)
         and case when $5::bigint is null then ${resumeDispatchAuthority("j", "s", true)}
           else j.state='leased' and j.lease_epoch=$5 and j.lease_until>clock_timestamp()
             and j.deadline_at>clock_timestamp() and j.attempts<=j.max_attempts end
       for update of j`,
      [runnerJobId, logical.org_id, logical.id, logical.lifecycle_generation, leaseEpoch ?? null],
    );
    if (!rows.length) deny();
  }

  async function enqueueRestore(tx: Sql, row: Sandbox, job: RestoreJob, bound: Bound, runnerJobId: string) {
    input(job);
    if (job.requestId !== job.request.generation) deny();
    if (job.request.ttlSeconds !== row.effective_ttl_seconds) deny();
    await validateRestoreTarget(tx, row, job);
    await verifyRestoreSource(tx, row, job);
    return insert(tx, row.docker_host_id, job, bound, String(row.lifecycle_generation), runnerJobId);
  }

  async function refuseDraining(tx: Sql, hostId: string) {
    const draining = await tx.query(
      `select 1 from public.docker_hosts where id=$1 and ${hostDrainingSql("docker_hosts")}`,
      [hostId],
    );
    if (draining.rows.length) throw new DockerHostDraining();
  }

  async function admitRestore(tx: Sql, row: StoredJob, host: Host, installationId: string, deliver = false) {
    const logical = await sandbox(tx, row.bound_sandbox_id ?? deny(), host, installationId);
    const { job, runnerJobId } = await readStoredJob(row, logical.lifecycle_generation);
    if (job.operation !== "restore") deny();
    id(runnerJobId);
    await permission(
      tx,
      { userId: row.bound_actor_id ?? deny(), orgId: host.org_id },
      logical,
      "restore",
      row.bound_actor_epoch,
    );
    await validateRestoreTarget(tx, logical, job);
    await requireRestoreRunner(tx, runnerJobId, logical);
    if (deliver) await recordDockerRestoreEvidence(tx, runnerJobId, { restoreDelivered: true });
    return job;
  }

  async function prepareStartup(tx: Sql, startup: StartupPreparation) {
    await recordDockerStartupPreparation(
      tx,
      startup.runnerId,
      Buffer.from(await encryptSecret(JSON.stringify(startup), key)).toString("hex"),
    );
  }

  async function deliverAllocation(tx: Sql, row: StoredJob, logical: Sandbox, job: Job, startup?: StartupPreparation) {
    if (
      !startup ||
      logical.credential_id !== startup.credentialId ||
      logical.credential_version !== startup.credentialVersion
    )
      return { job };
    await fenceFreshStartup(tx, logical);
    await refuseDraining(tx, row.host_id);
    const requestId = dockerMachineJobId(job.request.generation, "bootstrap");
    const existing = await machineJob(tx, logical, requestId, "bootstrap");
    if (existing) {
      const allocationBootstrap = await readJob(existing);
      if (allocationBootstrap.operation !== "bootstrap") deny();
      return { job, allocationBootstrap };
    }
    const enrolled = await tx.query(
      "select 1 from public.runtime_enrolments where sandbox_id=$1 and lifecycle_generation=$2",
      [logical.id, logical.lifecycle_generation],
    );
    if (enrolled.rows.length) return { job };
    const runner = await tx.query<{ deadline_at: Date }>(
      `select deadline_at from public.jobs where id=$1 and sandbox_id=$2 and generation=$3
       and state in ('queued','leased') and deadline_at>clock_timestamp() and attempts<=max_attempts for update`,
      [startup.runnerId, logical.id, logical.lifecycle_generation],
    );
    if (!runner.rows[0]) return { job };
    const { serverUrl, artifact, configuration, resumeEpoch } = startup;
    const ticket = await createRuntimeEnrolments(scopedRuntimeSql(tx), key, { allowDockerIssue: true }).issue({
      sandboxId: logical.id,
      ownerId: logical.owner_id,
      expectedGeneration: Number(logical.lifecycle_generation),
      dockerAllocationDeadline: runner.rows[0].deadline_at,
      configuration,
      ...(resumeEpoch ? { commandGrantExpiresAt: new Date(logical.expires_at).getTime() } : {}),
    });
    if (resumeEpoch && ticket.epoch !== resumeEpoch) deny();
    const allocationBootstrap: BootstrapJob = {
      operation: "bootstrap",
      requestId,
      request: job.request,
      bootstrap: { serverUrl, artifact, enrolmentToken: ticket.enrolmentToken },
    };
    await insert(tx, row.host_id, allocationBootstrap, {
      bound_sandbox_id: row.bound_sandbox_id,
      bound_actor_id: row.bound_actor_id,
      bound_actor_epoch: row.bound_actor_epoch,
      bound_operation: "bootstrap",
    });
    return { job, allocationBootstrap };
  }

  async function verifyRestoreSource(tx: Sql, logical: Sandbox, job: RestoreJob) {
    const { rows } = await tx.query<StoredJob>(
      `select * from public.docker_host_jobs where bound_sandbox_id=$1 and host_id=$2
       and bound_operation in ('create','restore') and outcome='completed'`,
      [logical.id, logical.docker_host_id],
    );
    for (const row of rows) {
      let allocation: Job;
      try {
        allocation = await readJob(row);
      } catch (error) {
        if (!(error instanceof DockerHostDenied)) throw error;
        continue;
      }
      if (
        allocation.request.generation === logical.docker_generation &&
        input({ ...job, predecessor: { ...job.predecessor, request: allocation.request } }) === input(job) &&
        allocation.request.snapshot?.ownerId === job.request.snapshot?.ownerId &&
        allocation.request.snapshot?.visibility === job.request.snapshot?.visibility &&
        allocation.request.snapshot?.id === job.request.snapshot?.id
      )
        return;
    }
    deny();
  }

  async function matchesMachineCreateGeneration(
    tx: Sql,
    row: Pick<
      Sandbox,
      "id" | "docker_host_id" | "docker_installation_id" | "docker_generation" | "lifecycle_generation"
    >,
    requestId: string,
  ) {
    if (requestId !== row.docker_generation) return true;
    const bindings = createDockerMachineGenerationBindings(tx, {
      hostId: row.docker_host_id,
      installationId: row.docker_installation_id,
    });
    return (await bindings.lookup({ sandboxId: row.id, generation: Number(row.lifecycle_generation) })) === requestId;
  }

  async function currentMachineCleanup(tx: Sql, row: Sandbox) {
    const generation = (
      await tx.query<{ machine_generation: string }>(
        `select machine_generation::text from public.docker_machine_bindings
         where sandbox_id=$1 and host_id=$2 and installation_id=$3 and daemon_generation=$4`,
        [row.id, row.docker_host_id, row.docker_installation_id, row.docker_generation],
      )
    ).rows[0]?.machine_generation;
    if (!generation) return undefined;
    const current = BigInt(row.lifecycle_generation);
    if (
      current === BigInt(generation) ||
      (["stopping", "stopped", "failed"].includes(row.status) && current === BigInt(generation) + 1n)
    )
      return generation;
    return undefined;
  }
  function restoreCleanupGeneration(row: Sandbox, generation: string) {
    return (
      String(row.lifecycle_generation) === generation ||
      (["stopping", "stopped", "failed"].includes(row.status) &&
        BigInt(row.lifecycle_generation) === BigInt(generation) + 1n)
    );
  }

  async function reconcileRestoreStop(tx: Sql, row: Sandbox) {
    const {
      rows: [resume],
    } = await tx.query<{ delivered: boolean; request_id: string | null; generation: string }>(
      `select coalesce((coalesce(w.outcome->'evidence',w.outcome)->>'restoreDelivered')::boolean,false) as delivered,
         h.request_id,w.generation::text
       from public.jobs w left join public.docker_machine_bindings b on b.sandbox_id=w.sandbox_id
         and b.machine_generation=w.generation and b.host_id=$3 and b.installation_id=$4
       left join public.docker_host_jobs h on h.request_id=b.daemon_generation
         and h.host_id=b.host_id and h.bound_sandbox_id=b.sandbox_id and h.bound_operation='restore'
       where w.sandbox_id=$1 and w.kind='resume' and w.generation between $2::bigint-case when $5::boolean then 1 else 0 end and $2::bigint
       order by w.generation desc limit 1`,
      [
        row.id,
        row.lifecycle_generation,
        row.docker_host_id,
        row.docker_installation_id,
        ["failed", "stopped", "stopping"].includes(row.status),
      ],
    );
    if (!resume) return undefined;
    const receipt = resume.request_id && (await machineJob(tx, row, resume.request_id, "restore"));
    if (!receipt || receipt.request_id === row.docker_generation) return receipt ? undefined : null;
    const { job } = await readStoredJob(receipt, resume.generation);
    if (job.operation !== "restore" || job.predecessor.request.generation !== row.docker_generation) deny();
    await requireRestoreBindings(tx, row, job, resume.generation);
    if (receipt.outcome === "completed" && receipt.result_machine_id && !receipt.cancelled_at) {
      if (
        !(await adoptDockerRestoreForCleanup(
          tx,
          row.id,
          row.lifecycle_generation,
          row.docker_generation,
          receipt.request_id,
        ))
      )
        deny();
      return { machineId: receipt.result_machine_id, generation: Number(resume.generation) };
    }
    if (!resume.delivered || (receipt.outcome === "failed" && !receipt.cancelled_at)) return null;
    throw new DockerMachinePending("pending");
  }

  async function allocationReceipt(
    tx: Sql,
    row: Pick<Sandbox, "id" | "docker_host_id" | "docker_generation">,
    daemonGeneration = row.docker_generation,
  ) {
    return (
      await tx.query<{ result_machine_id: string | null }>(
        `select result_machine_id from public.docker_host_jobs
         where request_id=$1 and host_id=$2 and bound_sandbox_id=$3
           and bound_operation in ('create','restore') and outcome='completed' and cancelled_at is null`,
        [daemonGeneration, row.docker_host_id, row.id],
      )
    ).rows[0]?.result_machine_id;
  }
  type PublicDeleteTransition = { id: string; from_status: SandboxStatus };
  async function durableCreateJournal(
    tx: Sql,
    sandboxId: string,
    replayReceipt: boolean | "peek" = false,
    archive?: ArchiveScope,
  ) {
    const peek = replayReceipt === "peek";
    const {
      rows: [binding],
    } = await tx.query<
      Sandbox & {
        durable_actor_id: string;
        actorStatus: DurableActor["status"];
        actorGeneration: number;
        backingGeneration: number;
        machineGeneration: string;
        stateDir: string;
        volumeInitialized: boolean;
        attached: boolean;
      }
    >(
      `select s.*,d.actor_id as durable_actor_id,d.generation as "backingGeneration",
         a.status as "actorStatus",a.generation as "actorGeneration",a.state_dir as "stateDir",
         b.machine_generation::text as "machineGeneration",a.docker_volume_initialized as "volumeInitialized",
         ((a.active_sandbox_id=s.id or ($2::boolean and a.active_sandbox_id is null))
           and a.generation=d.generation+case when a.status='archived' then 1 else 0 end) as attached
       from public.sandboxes s
       join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
       join public.durable_agents a on a.id=d.actor_id and a.org_id=s.org_id and a.owner_id=s.owner_id
         and a.provider='docker' and a.docker_host_id=s.docker_host_id and a.docker_installation_id=s.docker_installation_id
       join public.docker_hosts h on h.id=s.docker_host_id and h.installation_id=s.docker_installation_id and h.org_id=s.org_id
         and h.hash is not null and h.registration_hash is null
       join public.docker_machine_bindings b on b.sandbox_id=s.id and b.host_id=h.id
         and b.installation_id=h.installation_id and b.daemon_generation=s.docker_generation
       where s.id=$1 and s.provider='docker' and s.provider_sandbox_id=concat('armada-',h.installation_id,'-',h.id,'-',s.id,'-',s.docker_generation)
         and (case when $3::uuid is null then not exists(select 1 from public.durable_agent_sandboxes newer
           where newer.actor_id=d.actor_id and newer.generation>d.generation)
           else a.id=$3 and a.org_id=$4 and a.status='archived' and a.generation=$5 and d.generation<=a.generation
             and not exists(select 1 from public.docker_host_jobs p where p.bound_sandbox_id=s.id
               and p.outcome is null and p.bound_operation<>'deleteDurableVolume') end)
         and not exists(select 1 from public.docker_machine_bindings later where later.sandbox_id=s.id
           and later.machine_generation>b.machine_generation)
         and not exists(select 1 from public.docker_host_jobs r where r.bound_sandbox_id=s.id and r.bound_operation='restore')
         and not exists(select 1 from public.jobs j where j.sandbox_id=s.id and j.kind='resume' and j.state in ('queued','leased'))
       ${peek ? "" : "for update of s"}`,
      [sandboxId, replayReceipt === true, archive?.id ?? null, archive?.orgId ?? null, archive?.generation ?? null],
    );
    if (!binding) return;
    const row = {
      ...binding,
      fenced:
        binding.attached &&
        (binding.status === "deleted" ||
          (["failed", "stopping", "stopped"].includes(binding.status) && binding.deleted_at === null)),
    };
    let publicDelete: PublicDeleteTransition | undefined;
    if (row.status === "deleted") {
      const advance = BigInt(row.lifecycle_generation) - BigInt(row.machineGeneration);
      if (!row.deleted_at || !row.stopped_at || advance < 0n || advance > 2n) return;
      const cleanup = await tx.query<PublicDeleteTransition & { actor: string }>(
        `select id::text,actor,from_status from public.sandbox_transitions t where sandbox_id=$1 and generation=$2 and to_status='deleted'
         and ((actor='docker_host' and code in ('retention_elapsed','disk_pressure')
               and ($3::boolean or from_status in ('failed','stopping','stopped')))
           or ($4::boolean and actor='delete_job' and code='docker_delete_completed' and from_status in ('stopped','failed')
             and not exists(select 1 from public.sandbox_transitions n where n.sandbox_id=t.sandbox_id and n.id>t.id)))`,
        [row.id, row.lifecycle_generation, advance === 1n || !!archive, !peek],
      );
      const transition = cleanup.rows[0];
      if (!transition || cleanup.rows.length !== 1) return;
      if (transition.actor === "delete_job") publicDelete = transition;
      else if (advance === 0n) return;
    } else if ((await currentMachineCleanup(tx, row)) !== row.machineGeneration) return;
    const { rows } = await tx.query<StoredJob>(
      `select * from public.docker_host_jobs where request_id=$2
       or (bound_sandbox_id=$1 and bound_operation='create') ${peek ? "" : "for update"}`,
      [sandboxId, row.docker_generation],
    );
    const receipt = rows[0];
    if (!receipt) {
      if (row.status === "deleted") return;
      const evidence = await tx.query(
        `select 1 from public.docker_host_jobs where bound_sandbox_id=$1
         union all select 1 from public.sandbox_launch_stages where sandbox_id=$1
           and stage in ('provider_claimed','machine_started') limit 1`,
        [sandboxId],
      );
      return evidence.rows.length ? undefined : { row };
    }
    if (
      rows.length !== 1 ||
      receipt.request_id !== row.docker_generation ||
      receipt.host_id !== row.docker_host_id ||
      receipt.bound_sandbox_id !== row.id ||
      receipt.bound_operation !== "create" ||
      receipt.bound_actor_id !== row.owner_id
    )
      return;
    const { job, durablePickedUp } = await readStoredJob(receipt);
    if (
      (row.status === "deleted" && !durablePickedUp) ||
      job.request.durableVolume?.actorId !== row.durable_actor_id ||
      job.request.durableVolume.mountPath !== row.stateDir
    )
      return;
    await requireCurrentMachine(tx, row, job);
    const create = { ...receipt, durablePickedUp, request: job.request };
    if (publicDelete && !(await publicRemovalReceipt(tx, row, create, publicDelete))) return;
    return { row, create };
  }

  async function publicRemovalReceipt(
    tx: Sql,
    row: DurableCreateJournal["row"],
    create: NonNullable<DurableCreateJournal["create"]>,
    deleted?: PublicDeleteTransition,
  ) {
    if (
      !row.volumeInitialized ||
      create.outcome !== "completed" ||
      create.cancelled_at ||
      !tokenPattern.test(create.result_machine_id ?? "")
    )
      return;
    const machine = await dockerBacking(tx, row.id, row.lifecycle_generation, true);
    if (!machine?.removed || machine.pending || machine.machineId !== create.result_machine_id) return;
    // WARNING: Machine.stop can consume a confirmed compensation. Otherwise the chain must begin with a stop.
    let partial: boolean;
    let deletion: CleanupReceipt;
    try {
      partial = await hasPartialDelete(tx, row);
      const { removal } = await durableCleanupReceipts(tx, row, create, partial ? "delete" : "stop");
      if (removal?.outcome !== "completed" || removal.cancelled_at) return;
      deletion = removal;
    } catch (error) {
      if (error instanceof DockerHostDenied) return;
      throw error;
    }
    const launchKey = dockerDurableLaunchKey(row.durable_actor_id, row.backingGeneration);
    const proof = await tx.query(
      `select 1 from public.sandbox_transitions t join public.jobs j on j.sandbox_id=t.sandbox_id
         and j.kind='launch' and j.generation=$4 and j.org_id=$5 and j.request_owner_id=$6
         and j.outcome->>'docker_actor_epoch'=$7 and j.idem_key=$9
         and j.outcome->>'docker_issuer_fence' ~ ('^'||$11::text||':[0-9]+$')
       left join lateral (
         select id,generation,from_status,to_status,actor,code from public.sandbox_transitions a
         where a.sandbox_id=t.sandbox_id and a.id<t.id
         order by a.id desc limit 1
       ) prior on prior.generation=t.generation and prior.to_status=t.from_status
       where t.sandbox_id=$1 and t.generation=$2 and t.to_status=$3
         and not exists(select 1 from public.sandbox_transitions n
           where n.sandbox_id=t.sandbox_id and n.id>t.id and n.id is distinct from $12::bigint)
         and ((t.generation=j.generation+1 and t.from_status='stopping' and t.to_status='stopped'
           and t.actor='lifecycle_runner' and t.code='docker_stop_completed'
           and prior.from_status in ('starting','ready','running')
           and (not $10::boolean or (prior.from_status='starting' and prior.actor='owner'))
           and ((prior.actor='owner' and prior.code='docker_stop_admitted') or (prior.actor='finish' and prior.code='agent_finished')))
           or (t.generation=j.generation+1 and t.from_status in ('starting','ready','running')
             and t.to_status='failed' and t.actor='docker_host'
             and (not $10::boolean or (t.from_status='starting' and t.code in ('docker_startup_failed','docker_host_retired'))))
           or (t.generation=j.generation and not $10::boolean and j.state='done' and prior.id is not null
             and t.from_status in ('ready','running') and t.to_status='failed'
             and t.actor='lifecycle_runner' and t.code='durable_actor_unhealthy'
             and exists(select 1 from public.sandbox_transitions r join public.runtime_enrolments e
               on e.sandbox_id=r.sandbox_id and e.lifecycle_generation=r.generation
               and e.docker_issuer_fence=j.outcome->>'docker_issuer_fence'
               where r.sandbox_id=t.sandbox_id
               and r.id<t.id and r.generation=t.generation and r.from_status='starting' and r.to_status='ready'
               and r.actor='runtime_enrolment' and r.code='runtime_enrolled')))
         and not exists(select 1 from public.docker_host_jobs p where p.bound_sandbox_id=t.sandbox_id
           and p.outcome is null and (not $8::boolean or p.bound_operation<>'deleteDurableVolume'))`,
      [
        row.id,
        row.lifecycle_generation,
        deleted?.from_status ?? row.status,
        row.machineGeneration,
        row.org_id,
        row.owner_id,
        create.bound_actor_epoch,
        row.actorStatus === "archived",
        jobRequestKey(row.org_id, "launch", row.owner_id, launchKey),
        partial,
        machine.issuerId,
        deleted?.id ?? null,
      ],
    );
    return proof.rows.length === 1 ? deletion : undefined;
  }

  async function pendingCreateStop(tx: Sql, sandboxId: string, host: Host) {
    const { row, create } = (await durableCreateJournal(tx, sandboxId)) ?? deny();
    const { status, backingGeneration, machineGeneration } = row;
    if (
      !row.attached ||
      (status !== "starting" && status !== "stopping") ||
      (status === "starting" && row.actorStatus !== "waking") ||
      (status === "stopping" && !row.fenced) ||
      create?.outcome === "completed" ||
      create?.result_machine_id
    )
      deny();
    const {
      rows: [grant],
    } = await tx.query<{ id: string; epoch: string; issuerFence: string }>(
      `select j.id,owner.epoch::text,j.outcome->>'docker_issuer_fence' as "issuerFence" from public.jobs j
       join public.mcp_actor_epochs owner on owner.org_id=j.org_id and owner.user_id=j.request_owner_id
       join public.mcp_actor_epochs issuer on issuer.org_id=j.org_id and issuer.user_id=$5
       where j.sandbox_id=$1 and j.kind='launch' and j.generation=$2 and j.org_id=$3 and j.request_owner_id=$4
         and j.outcome->>'docker_actor_epoch'=owner.epoch::text
         and j.outcome->>'docker_issuer_fence'=issuer.user_id::text||':'||issuer.epoch::text
         and (j.state in ('queued','leased') or $6::boolean)
       for share of j,owner,issuer`,
      [sandboxId, machineGeneration, row.org_id, row.owner_id, host.owner_id, status === "stopping"],
    );
    if (!grant || (create && String(create.bound_actor_epoch) !== grant.epoch)) deny();
    return {
      id: row.durable_actor_id,
      generation: backingGeneration,
      activeSandboxId: sandboxId,
      orgId: row.org_id,
      ownerId: row.owner_id,
      hostId: row.docker_host_id,
      installationId: row.docker_installation_id,
      lifecycle: String(row.lifecycle_generation),
      sandboxStatus: status,
      machineGeneration,
      daemonGeneration: row.docker_generation,
      attached: row.attached,
      removed: false,
      pending: null,
      pendingCreate: {
        launchId: grant.id,
        actorGeneration: backingGeneration,
        ownerEpoch: grant.epoch,
        issuerFence: grant.issuerFence,
        pickedUp: create?.durablePickedUp ?? null,
      },
    } as const;
  }

  async function machineCleanupReceipt(
    tx: Sql,
    row: Sandbox,
    // WARNING: Use durableCleanupReceipts when a late allocation can split a delete chain with a stop.
    operation: MachineCleanupOperation,
  ) {
    let requestId = dockerMachineJobId(row.docker_generation, operation);
    let latest: CleanupReceipt | undefined;
    const generation = await currentMachineCleanup(tx, row);
    if (!generation) return undefined;
    for (let attempts = 1; ; attempts++) {
      const receipt = await machineJob(tx, row, requestId, operation);
      if (!receipt || (await supersededLifecycle(tx, receipt))) return latest;
      const delivered = await readStoredJob(receipt);
      if (!delivered.machineCleanup || delivered.lifecycleGeneration !== generation) return latest;
      await requireCurrentMachine(tx, row, delivered.job);
      latest = { ...receipt, retain: delivered.machineRetain, durableId: delivered.durableId, attempts };
      if (
        receipt.outcome !== "failed" ||
        receipt.cancelled_at ||
        (!latest.retain && !delivered.durableId && !row.durable_actor_id)
      )
        return latest;
      requestId = dockerMachineJobId(requestId, operation);
    }
  }
  async function reclaimCancelledCleanup(tx: Sql, receipt: StoredJob, durableId: string) {
    const envelope: Record<string, unknown> = JSON.parse(await decryptSecret(receipt.input_enc, key));
    envelope.durableId = durableId;
    if (receipt.bound_operation === "stop") envelope.machineRetain = false;
    const { rows } = await tx.query(
      `update public.docker_host_jobs set input_enc=$3,outcome=null,completed_at=null,cancelled_at=null
       where request_id=$1 and host_id=$2 and bound_operation in ('stop','delete')
         and input_enc=$4 and bound_sandbox_id=$5 and bound_actor_id=$6 and bound_actor_epoch=$7
         and outcome='failed' and cancelled_at is not null
         and result_machine_id is null and absent_machine_id is null returning request_id`,
      [
        receipt.request_id,
        receipt.host_id,
        await encryptSecret(JSON.stringify(envelope), key),
        receipt.input_enc,
        receipt.bound_sandbox_id,
        receipt.bound_actor_id,
        receipt.bound_actor_epoch,
      ],
    );
    if (!rows.length) deny();
    await broadcastTransactionWake(tx, `host:${receipt.host_id}`);
    noteAdmission();
  }
  async function hasPartialDelete(tx: Sql, row: Pick<Sandbox, "id" | "docker_host_id" | "docker_generation">) {
    const {
      rows: [first],
    } = await tx.query<StoredJob>(
      `select * from public.docker_host_jobs where bound_sandbox_id=$1 and bound_operation='delete' order by position limit 1`,
      [row.id],
    );
    if (!first) return false;
    if (
      first.host_id !== row.docker_host_id ||
      first.request_id !== dockerMachineJobId(row.docker_generation, "delete")
    )
      deny();
    return !!(await readStoredJob(first)).partialCreateGeneration;
  }
  async function compensatingDelete(tx: Sql, receipt: StoredJob, delivered: Awaited<ReturnType<typeof readStoredJob>>) {
    if (delivered.partialCreateGeneration) return true;
    if (receipt.bound_operation !== "delete" || !delivered.durableId || !delivered.retryAfter) return false;
    return hasPartialDelete(tx, {
      id: delivered.job.request.sandboxId,
      docker_host_id: receipt.host_id,
      docker_generation: delivered.job.request.generation,
    });
  }
  type DurableCreateJournal = NonNullable<Awaited<ReturnType<typeof durableCreateJournal>>>;
  async function durableCleanupReceipts(
    tx: Sql,
    row: DurableCreateJournal["row"],
    create: NonNullable<DurableCreateJournal["create"]>,
    first: MachineCleanupOperation = "delete",
    through?: string,
  ) {
    const compensating = first === "delete";
    const { rows } = await tx.query<StoredJob>(
      `select * from public.docker_host_jobs where bound_sandbox_id=$1 and bound_operation in ('stop','delete')
       order by position limit $2`,
      [row.id, compensating ? 2 * DURABLE_DOCKER_STOP_ATTEMPTS + 1 : null],
    );
    if (rows[0] && (rows[0].bound_operation !== first || (await supersededLifecycle(tx, rows[0])))) deny();
    let removal: CleanupReceipt | undefined;
    let stopped: CleanupReceipt | undefined;
    for (const receipt of rows) {
      const operation = receipt.bound_operation;
      if (!isCleanupOperation(operation)) deny();
      const previous = operation === "stop" ? stopped : removal;
      const attempts = (previous?.attempts ?? 0) + 1;
      if (
        (compensating && attempts > DURABLE_DOCKER_STOP_ATTEMPTS) ||
        (previous && (previous.outcome !== "failed" || previous.cancelled_at)) ||
        receipt.request_id !== dockerMachineJobId(previous?.request_id ?? row.docker_generation, operation) ||
        receipt.host_id !== row.docker_host_id ||
        receipt.bound_actor_id !== row.owner_id ||
        String(receipt.bound_actor_epoch) !== String(create.bound_actor_epoch) ||
        BigInt(receipt.position) <= BigInt(create.position)
      )
        deny();
      const delivered = await readStoredJob(receipt, row.machineGeneration);
      if (
        !delivered.machineCleanup ||
        delivered.durableId !== row.durable_actor_id ||
        delivered.retryAfter !== previous?.request_id ||
        input(delivered.job) !== input({ operation, requestId: receipt.request_id, request: create.request })
      )
        deny();
      if (delivered.partialCreateGeneration) {
        if (
          stopped ||
          delivered.partialCreateGeneration !== row.backingGeneration ||
          (receipt.outcome !== null && !receipt.cancelled_at && !delivered.durablePickedUp)
        )
          deny();
      } else {
        if (
          (removal ? removal.outcome !== "failed" || removal.cancelled_at : compensating) ||
          create.outcome !== "completed" ||
          create.cancelled_at ||
          !tokenPattern.test(create.result_machine_id ?? "")
        )
          deny();
        if (operation === "stop") {
          if (
            delivered.machineRetain !== false ||
            (receipt.result_machine_id && receipt.result_machine_id !== create.result_machine_id) ||
            (receipt.absent_machine_id && receipt.absent_machine_id !== create.result_machine_id)
          )
            deny();
        } else if (stopped?.outcome !== "completed" || stopped.cancelled_at) deny();
      }
      const current = { ...receipt, retain: delivered.machineRetain, durableId: delivered.durableId, attempts };
      if (operation === "stop") stopped = current;
      else removal = current;
      if (receipt.request_id === through && receipt.outcome === "failed" && !receipt.cancelled_at) break;
    }
    return { stopped, removal };
  }
  async function currentPartialDelete(tx: Sql, deletion: StoredJob, peek = false) {
    const recorded = deletion.outcome !== null && !deletion.cancelled_at;
    const journal = await durableCreateJournal(tx, deletion.bound_sandbox_id ?? deny(), peek ? "peek" : recorded);
    if (!journal?.row.fenced || !journal.create?.durablePickedUp || !journal.create.outcome) return false;
    const { row, create } = journal;
    // WARNING: Machine.stop must still consume this exact delete if the create ID arrived after handoff.
    const { removal } = await durableCleanupReceipts(tx, row, create, "delete", deletion.request_id);
    return removal?.request_id === deletion.request_id && !removal.cancelled_at;
  }
  async function confirmedCompensation(tx: Sql, sandboxId: string) {
    const journal = await durableCreateJournal(tx, sandboxId);
    if (!journal?.row.fenced || !journal.create?.durablePickedUp) return false;
    const { row, create } = journal;
    const { removal: deletion } = await durableCleanupReceipts(tx, row, create);
    return deletion?.outcome === "completed" && !deletion.cancelled_at;
  }
  // WARNING: Check leading deletes without locks. The actor must be locked before any sandbox.
  async function peekHostJob(tx: Sql, predicate: string, params: unknown[], priority: string) {
    const { rows } = await tx.query<StoredJob>(
      `with ranked as (
         select j.request_id,count(*) filter (where j.bound_operation is distinct from 'delete') over (
           order by ${priority} rows between unbounded preceding and 1 preceding
         ) as earlier_jobs
         from public.docker_host_jobs j join public.docker_hosts h on h.id=j.host_id
         where h.hash=$1 and h.installation_id=$2 and j.outcome is null and ${predicate}
       )
       select j.* from ranked r join public.docker_host_jobs j on j.request_id=r.request_id
       where r.earlier_jobs=0 order by ${priority}`,
      params,
    );
    const blocked: string[] = [];
    for (const hint of rows) {
      if (hint.bound_operation !== "delete") return { hint, blocked };
      try {
        if (
          !(await compensatingDelete(tx, hint, await readStoredJob(hint))) ||
          (await currentPartialDelete(tx, hint, true))
        )
          return { hint, blocked };
      } catch (error) {
        if (!(error instanceof DockerHostDenied)) throw error;
      }
      blocked.push(hint.request_id);
    }
    return { hint: undefined, blocked };
  }
  async function stopOutcome(tx: Sql, sandboxId: string, generation: string, intent: DockerStopIntent) {
    const row = (
      await tx.query<Sandbox>(
        `select * from public.sandboxes where id=$1 and provider='docker' and lifecycle_generation=$2
            and status in ('stopping','stopped','failed') and docker_host_id=$3 and docker_installation_id=$4 and docker_generation=coalesce($5,docker_generation) for update`,
        [sandboxId, generation, intent.hostId, intent.installationId, intent.daemonGeneration ?? null],
      )
    ).rows[0];
    if (!row) return "unknown";
    if (row.stopped_at != null) return "stopped";
    const machineId = await allocationReceipt(tx, row);
    if (!machineId || (intent.machineId && machineId !== intent.machineId)) return "unknown";
    const receipt = await machineCleanupReceipt(tx, row, "stop");
    if (!receipt || receipt.request_id === intent.retryAfter) return "unknown";
    if (receipt.outcome === "failed" || receipt.cancelled_at) return "refused";
    if (receipt.outcome !== "completed") return "unknown";
    if (!receipt.retain) return "refused";
    if (receipt.absent_machine_id === machineId) return "retention_lost";
    if (receipt.absent_machine_id || (await physicalRemovalReceipt(tx, row, machineId))) return "refused";
    if (!receipt.result_machine_id) return "retention_unknown";
    return receipt.result_machine_id === machineId ? "stopped" : "refused";
  }
  async function settleLateStop(tx: Sql, sandboxId: string, generation: string, intent: DockerStopIntent) {
    const outcome = await stopOutcome(tx, sandboxId, generation, intent);
    if (outcome !== "stopped" && outcome !== "retention_lost") return;
    const settled = await recordDockerCleanupReceipt(
      tx,
      sandboxId,
      Number(generation),
      outcome === "stopped" ? "stop" : "stop_retention_lost",
    );
    if (settled.kind === "applied") {
      await durableChildCompleted(tx, key, sandboxId, "stopped");
      await enqueueStopOutput(tx, stopJobs, sandboxId, intent.actor.orgId, settled.generation, true);
    }
  }
  async function readFailedStop(tx: Sql, row: Sandbox) {
    const {
      rows: [stop],
    } = await tx.query<{ generation: string; reason: string | null; payload_enc: string }>(
      `select j.generation::text as generation,j.outcome->>'reason' as reason,encode(j.payload_enc,'hex') as payload_enc
       from public.jobs j where j.sandbox_id=$1 and j.kind='stop' and j.generation=$2 and j.org_id=$3
         and j.state='failed' and j.payload_enc is not null
         and not exists(select 1 from public.jobs l where l.sandbox_id=j.sandbox_id and l.kind='stop'
           and l.generation=j.generation and l.state in ('queued','leased'))
       order by j.created_at desc,j.id desc limit 1`,
      [row.id, row.lifecycle_generation, row.org_id],
    );
    if (!stop) return;
    const intent = JSON.parse(await decryptSecret(Uint8Array.from(Buffer.from(stop.payload_enc, "hex")), key)) as
      | DockerStopIntent
      | DurableDockerStop
      | { expired: true };
    return { generation: stop.generation, reason: stop.reason, intent };
  }
  async function settleAbandonedStop(tx: Sql, row: Sandbox) {
    const stop = await readFailedStop(tx, row);
    if (stop && !("expired" in stop.intent)) await settleLateStop(tx, row.id, stop.generation, stop.intent);
  }
  async function physicalRemovalReceipt(tx: Sql, row: Sandbox, machineId: string, machineOnly = false) {
    const { rows } = await tx.query<StoredJob>(
      `select * from public.docker_host_jobs where host_id=$1 and bound_sandbox_id=$2
       and bound_operation='deletePhysical'
       order by (outcome is not distinct from 'completed' and cancelled_at is null) desc, position desc`,
      [row.docker_host_id, row.id],
    );
    for (const receipt of rows) {
      const { job, machinePhysicalDelete } = await readStoredJob(receipt);
      if (
        (!machineOnly || machinePhysicalDelete) &&
        job.operation === "deletePhysical" &&
        job.request.generation === row.docker_generation &&
        job.machineId === machineId
      )
        return receipt;
    }
    return undefined;
  }
  async function machineJob(tx: Sql, row: Sandbox, requestId: string, operation: Job["operation"]) {
    return (
      await tx.query<StoredJob>(
        `select * from public.docker_host_jobs
         where request_id=$1 and host_id=$2 and bound_sandbox_id=$3 and bound_operation=$4`,
        [requestId, row.docker_host_id, row.id, operation],
      )
    ).rows[0];
  }

  async function runtimeEnrolled(
    tx: Sql,
    row: Pick<Sandbox, "id" | "lifecycle_generation" | "docker_host_id">,
    requireCurrentIssuer = false,
  ) {
    const result = await tx.query(
      `select 1 from public.runtime_enrolments r
       where sandbox_id=$1 and lifecycle_generation=$2 and runtime_hash is not null
         and (not $3::boolean or ${currentDockerRuntimeIssuer("$4")})`,
      [row.id, row.lifecycle_generation, requireCurrentIssuer, row.docker_host_id],
    );
    return result.rows.length > 0;
  }

  async function machineBootstrapped(tx: Sql, row: Sandbox) {
    const receipt = await machineJob(tx, row, dockerMachineJobId(row.docker_generation, "bootstrap"), "bootstrap");
    if (!receipt || ((receipt.outcome !== "completed" || receipt.cancelled_at) && !(await runtimeEnrolled(tx, row))))
      return undefined;
    const job = await readJob(receipt);
    if (job.operation !== "bootstrap") deny();
    if (row.durable_actor_id) {
      if (receipt.cancelled_at || receipt.bound_actor_id !== row.owner_id || receipt.bound_actor_epoch === null)
        return undefined;
      const owner = { orgId: row.org_id, userId: row.owner_id };
      await permission(tx, owner, row, "bootstrap", receipt.bound_actor_epoch);
      await requireCurrentMachine(tx, row, job);
    }
    return {
      operation: "bootstrap",
      bindingRef: createHash("sha256").update(job.bootstrap.enrolmentToken).digest("hex"),
    } as const;
  }

  const observedAllocation: (
    tx: Sql,
    row: Sandbox,
    request: MachineIncarnation & { machineId?: string },
  ) => Promise<MachineObservation> = async (tx, row, request) => {
    const unknown = { kind: "unknown" } as const;
    if (!Number.isSafeInteger(request.generation) || Number(row.lifecycle_generation) !== request.generation)
      return unknown;
    try {
      await state(tx, row, "bootstrap");
    } catch (error) {
      if (error instanceof DockerHostDenied) return unknown;
      throw error;
    }
    const bindings = createDockerMachineGenerationBindings(tx, {
      hostId: row.docker_host_id,
      installationId: row.docker_installation_id,
    });
    const daemonGeneration = await bindings.lookup(request);
    if (!daemonGeneration) return unknown;
    const machineId = await allocationReceipt(tx, row, daemonGeneration);
    if (!machineId || (request.machineId !== undefined && request.machineId !== machineId)) return unknown;
    const identity = { sandboxId: row.id, generation: request.generation, machineId };
    if (daemonGeneration !== row.docker_generation) {
      const receipt = await machineJob(tx, row, daemonGeneration, "restore");
      if (!receipt) return unknown;
      const job = await readJob(receipt, row.lifecycle_generation);
      if (job.operation !== "restore") return unknown;
      await validateRestoreTarget(tx, row, job);
      return {
        kind: "present",
        machine: identity,
        phase: "starting",
        receipt: { operation: "resume", machine: identity },
      };
    }
    const bootstrap = await machineBootstrapped(tx, row);
    const operation = (await machineJob(tx, row, daemonGeneration, "restore")) ? "resume" : "create";
    return {
      kind: "present",
      machine: identity,
      phase: row.status === "starting" ? "starting" : "running",
      receipt: bootstrap ?? { operation, machine: identity },
    };
  };
  async function requireCurrentMachine(tx: Sql, logical: Sandbox, delivered: Job) {
    if (delivered.operation === "deleteDurableVolume") deny();
    const frozen = await machine(tx, logical, "stop");
    if (input(delivered) !== input({ ...delivered, request: frozen })) deny();
    return logical;
  }
  async function boundMachine(tx: Sql, job: StoredJob, host: Host, installationId: string) {
    const logical = await sandbox(tx, job.bound_sandbox_id ?? deny(), host, installationId);
    const delivered = await readJob(
      job,
      job.bound_operation === "deletePhysical" ? logical.lifecycle_generation : undefined,
    );
    return requireCurrentMachine(tx, logical, delivered);
  }

  async function currentOrSupersededMachine(tx: Sql, job: StoredJob, host: Host, installationId: string) {
    const logical = await sandbox(tx, job.bound_sandbox_id ?? deny(), host, installationId);
    const delivered = await readJob(job);
    if (delivered.request.generation === logical.docker_generation)
      return requireCurrentMachine(tx, logical, delivered);

    const receipt =
      (
        await tx.query<StoredJob>(
          `select * from public.docker_host_jobs where request_id=$1 and host_id=$2 and bound_sandbox_id=$3
         and bound_operation='restore' and outcome='completed' and cancelled_at is null`,
          [logical.docker_generation, host.id, logical.id],
        )
      ).rows[0] ?? deny();
    const { job: restore, lifecycleGeneration } = await readStoredJob(receipt);
    if (restore.operation !== "restore" || restore.request.generation !== receipt.request_id || !lifecycleGeneration)
      deny();
    await requireRestoreBindings(tx, logical, restore, lifecycleGeneration);
    const predecessor = await tx.query(
      `select 1 from public.docker_machine_bindings where sandbox_id=$1 and host_id=$2 and installation_id=$3
       and daemon_generation=$4 and machine_generation<$5`,
      [logical.id, host.id, installationId, delivered.request.generation, lifecycleGeneration],
    );
    if (!predecessor.rows.length) deny();
    return undefined;
  }
  async function startupFailed(
    tx: Sql,
    row: Sandbox,
    job: StoredJob,
    reason?: DockerJobFailureReason,
    diagnostic?: DockerStartupDiagnostic,
  ) {
    const operation = job.bound_operation;
    const message =
      reason === "disk_full"
        ? DOCKER_LAUNCH_FAILURE_MESSAGES.disk
        : reason === "image_unavailable" && operation === "create"
          ? DOCKER_IMAGE_UNAVAILABLE_MESSAGE
          : DOCKER_LAUNCH_FAILURE_MESSAGES.startup;
    if (operation !== "create" && operation !== "bootstrap") return false;
    if (operation === "create" && !(await matchesMachineCreateGeneration(tx, row, job.request_id))) return false;
    if (await supersededLifecycle(tx, job)) return false;
    if (
      operation === "bootstrap" &&
      job.request_id === dockerMachineJobId(row.docker_generation, "bootstrap") &&
      (await runtimeEnrolled(tx, row))
    )
      return false;
    return failDockerStartup(tx, row.id, row.lifecycle_generation, "docker_startup_failed", message, diagnostic);
  }
  /** Retire queued work the server can no longer dispatch. This is cancellation,
   * never physical evidence: a bound startup becomes failed without stopped_at,
   * and stop/delete jobs stay dispatchable through reconcileHost. The caller
   * holds the host lock, so no concurrent enqueue or ACK can interleave. */
  async function retireUndispatchable(tx: Sql, hostId: string, reason: { sandbox: string; snapshot: string }) {
    await tx.query(
      `update public.docker_snapshots set status='failed',image_id=null,failure_reason=$2
       where host_id=$1 and status='building'`,
      [hostId, reason.snapshot],
    );
    const startups = await tx.query<
      Pick<StoredJob, "request_id" | "position" | "bound_operation"> &
        Pick<
          Sandbox,
          "id" | "docker_host_id" | "docker_installation_id" | "docker_generation" | "lifecycle_generation"
        > & {
          bound_sandbox_id: string;
        }
    >(
      `select j.request_id,j.position,j.bound_sandbox_id,j.bound_operation,s.id,s.docker_host_id,s.docker_installation_id,
         s.docker_generation,s.lifecycle_generation::text
       from public.docker_host_jobs j
       join public.sandboxes s on s.id=j.bound_sandbox_id and s.docker_host_id=j.host_id
       where j.host_id=$1 and j.outcome is null
         and j.bound_operation in ('create','bootstrap') for update of j`,
      [hostId],
    );
    for (const startup of startups.rows) {
      if (
        startup.bound_operation === "create" &&
        !(await matchesMachineCreateGeneration(tx, startup, startup.request_id))
      )
        continue;
      if (await supersededLifecycle(tx, startup)) continue;
      const failed = await failDockerStartup(
        tx,
        startup.bound_sandbox_id,
        startup.lifecycle_generation,
        "docker_host_retired",
        reason.sandbox,
      );
      if (!failed) await expireDurableDockerLaunch(tx, startup.bound_sandbox_id, String(startup.lifecycle_generation));
    }
    await tx.query(
      `update public.docker_host_jobs set outcome='failed',completed_at=now(),cancelled_at=now()
       where host_id=$1 and outcome is null
         and (bound_operation is null or bound_operation not in ('stop','delete','deleteDurableVolume'))`,
      [hostId],
    );
  }
  type RetentionReport = {
    retentionSeconds: number;
    nextCleanupAt: string | null;
    deadlines?: { sandboxId: string; generation: string; deadline: string }[];
  };

  type UpdateReport = ReturnType<typeof parseDockerHostUpdateReport>;
  async function updateOffer(tx: Sql, host: Host, target: string, report: UpdateReport) {
    const row = (
      await tx.query<{
        update_policy: DockerHostUpdatePolicy;
        pinned_version: string | null;
        update_requested: boolean;
        draining: boolean;
      }>(
        `select update_policy,pinned_version,update_requested,(${hostDrainingSql("h")}) as draining
       from public.docker_hosts h where id=$1`,
        [host.id],
      )
    ).rows[0];
    if (!row) return deny();
    if (report) {
      const result = {
        ...report,
        at: report.at ?? new Date().toISOString(),
        daemonAt: report.at,
      } satisfies DockerHostUpdateResult & { daemonAt: string | null };
      await tx.query(
        `update public.docker_hosts set last_update_result=jsonb_set(
           $2::jsonb,'{daemonAt}',coalesce(to_jsonb($3::text),last_update_result->'daemonAt','null'::jsonb))
         where id=$1
         and (last_update_result->>'daemonAt' is null
           or (last_update_result->>'daemonAt')::timestamptz < $3::timestamptz
           or ($3::timestamptz is null and
             string_to_array($2::jsonb->>'version','.')::integer[] >
             string_to_array(last_update_result->>'version','.')::integer[]))
         and (last_update_result - array['at','daemonAt'] is distinct from $2::jsonb - array['at','daemonAt']
           or ($3::timestamptz is not null and last_update_result->>'daemonAt' is distinct from $2::jsonb->>'daemonAt'))`,
        [host.id, JSON.stringify(result), report.at],
      );
    }
    const offer =
      !row.draining &&
      (row.update_policy === "pinned"
        ? row.pinned_version === target
        : row.update_policy === "automatic" || row.update_requested);
    if (row.update_requested && offer)
      await tx.query("update public.docker_hosts set update_requested=false where id=$1", [host.id]);
    return { updatePolicy: row.update_policy, ...(offer ? { targetVersion: target } : {}) };
  }
  async function retentionForHost(tx: Sql, host: Host, report?: RetentionReport) {
    if (report) {
      await tx.query(
        "update public.docker_hosts set reported_retention_seconds=$2,next_cleanup_at=case when retention_seconds is null or retention_seconds=$2 then $3::timestamptz else null end where id=$1",
        [host.id, report.retentionSeconds, report.nextCleanupAt],
      );
      // A host that speaks this protocol reports every obligation it holds.
      // Clear deadlines it no longer holds (resumed, deleted, lost state) so a
      // stale one cannot fence a resume the daemon would never delete.
      // Persist the exact deadline the daemon will delete at, keyed to the
      // generation it belongs to. A stale report for a superseded generation
      // must not fence a newer one, so match on the current generation.
      if (report.deadlines) {
        for (const entry of report.deadlines) {
          id(entry.sandboxId);
          id(entry.generation);
          if (!Number.isFinite(Date.parse(entry.deadline))) deny();
        }
        await clearMissingDockerRetentionDeadlines(tx, host.id, report.deadlines);
        await recordDockerRetentionDeadlines(tx, host.id, report.deadlines);
      }
    }
    const retention = await tx.query<{ retention_seconds: number | null }>(
      "select retention_seconds from public.docker_hosts where id=$1",
      [host.id],
    );
    return { hostId: host.id, retentionSeconds: retention.rows[0]?.retention_seconds ?? undefined };
  }
  async function restoreRecoveryForHost(tx: Sql, host: Host, installationId: string, running: readonly string[]) {
    const {
      rows: [row],
    } = await tx.query<StoredJob>(
      `select h.* from public.docker_host_jobs h
       join public.docker_machine_bindings b on b.daemon_generation=h.request_id and b.host_id=h.host_id
       join public.jobs j on j.sandbox_id=b.sandbox_id and j.generation=b.machine_generation and j.kind='resume'
       where h.host_id=$1 and h.bound_operation='restore' and h.cancelled_at is not null
         and b.installation_id=$2 and b.sandbox_id=h.bound_sandbox_id and not(h.request_id=any($3::uuid[]))
         and coalesce(j.outcome->'evidence',j.outcome)->>'restoreDelivered'='true'
       order by h.position limit 1`,
      [host.id, installationId, running],
    );
    if (!row) return undefined;
    const job = await readJob(row);
    if (job.operation !== "restore") deny();
    return job;
  }
  async function pendingStartsForHost(tx: Sql, host: Host, installationId: string, supportsRestore: boolean) {
    const rows = (
      await tx.query<{ bound_sandbox_id: string; docker_generation: string }>(
        `select distinct s.id as bound_sandbox_id,s.docker_generation
         from public.docker_host_jobs j join public.sandboxes s on s.id=j.bound_sandbox_id
         where j.host_id=$1 and j.outcome is null and j.bound_operation ='bootstrap'
           and not exists(select 1 from public.docker_machine_bindings b
             where b.sandbox_id=s.id and b.host_id=j.host_id and j.request_id=${bootstrapIdSql}
               and b.machine_generation<>s.lifecycle_generation)
           and s.provider='docker' and s.docker_host_id=$1 and s.docker_installation_id=$2
         order by s.id`,
        [host.id, installationId],
      )
    ).rows;
    const pending = new Map(
      rows.map(({ bound_sandbox_id: sandboxId, docker_generation: generation }) => [
        `${sandboxId}/${generation}`,
        { sandboxId, generation },
      ]),
    );
    if (supportsRestore) {
      const restores = await tx.query<StoredJob>(
        `select j.* from public.docker_host_jobs j
         where j.host_id=$1 and j.bound_operation='restore' and j.outcome is null order by j.position`,
        [host.id],
      );
      for (const row of restores.rows) {
        try {
          const job = await admitRestore(tx, row, host, installationId);
          for (const { sandboxId, generation } of [job.request, job.predecessor.request]) {
            pending.set(`${sandboxId}/${generation}`, { sandboxId, generation });
          }
        } catch (error) {
          if (!(error instanceof DockerHostDenied)) throw error;
        }
      }
    }
    return [...pending.values()];
  }
  async function limitsForHost(tx: Sql, host: Host) {
    const row = (
      await tx.query<DockerPolicyRow>(
        "select machine_cpus,machine_memory_bytes,sandbox_cpus,sandbox_memory_bytes,max_sandboxes,available_cpus,available_memory_bytes from public.docker_hosts where id=$1",
        [host.id],
      )
    ).rows[0]!;
    try {
      return hostResourcePolicy(row)?.perSandbox;
    } catch (error) {
      if (error instanceof DockerLimitsRefused) return undefined;
      throw error;
    }
  }
  async function heartbeat(tx: Sql, hostId: string) {
    await tx.query("update public.docker_hosts set last_seen_at=now() where id=$1", [hostId]);
  }
  async function lockResultActor(tx: Sql, hostToken: string, installationId: string, requestId: string) {
    id(installationId);
    const peek = (
      await tx.query<Pick<StoredJob, "bound_sandbox_id" | "bound_actor_id" | "snapshot_id" | "bound_operation">>(
        `select j.bound_sandbox_id,j.bound_actor_id,j.snapshot_id,j.bound_operation
         from public.docker_host_jobs j join public.docker_hosts h on h.id=j.host_id
         where j.request_id=$1 and h.hash=$2 and h.installation_id=$3`,
        [requestId, hash(hostToken), installationId],
      )
    ).rows[0];
    if (peek?.bound_sandbox_id && ["create", "delete", "deleteDurableVolume"].includes(peek.bound_operation ?? ""))
      await lockDockerActor(tx, peek.bound_sandbox_id);
    return peek;
  }
  async function matchesPendingStop(
    tx: Sql,
    journal: NonNullable<Awaited<ReturnType<typeof durableCreateJournal>>>,
    generation: string | null,
    intent: Extract<DurableDockerStop, { pendingCreate: unknown }>,
  ) {
    const { row, create } = journal;
    const { pendingCreate } = intent;
    return (
      row.fenced &&
      row.status === "stopping" &&
      String(row.lifecycle_generation) === generation &&
      BigInt(row.lifecycle_generation) === BigInt(row.machineGeneration) + 1n &&
      row.machineGeneration === intent.machineGeneration &&
      row.docker_generation === intent.daemonGeneration &&
      row.docker_host_id === intent.hostId &&
      row.docker_installation_id === intent.installationId &&
      row.durable_actor_id === intent.durableDocker &&
      row.org_id === intent.orgId &&
      row.owner_id === intent.ownerId &&
      row.backingGeneration === pendingCreate.actorGeneration &&
      (create?.durablePickedUp ?? null) === pendingCreate.pickedUp &&
      (!create || (String(create.bound_actor_epoch) === pendingCreate.ownerEpoch && !!create.outcome)) &&
      (await lockCancelledDockerLaunch(tx, row.id, intent))
    );
  }

  // WARNING: Call only from the claim-fenced wake/archive transaction after fencing sandbox dispatch.
  const reconcileDurableCreate: (
    tx: Sql,
    actor: DurableCreateOwner,
    sandboxGeneration: string | number,
  ) => Promise<DurableCreateOutcome> = async (tx, actor, sandboxGeneration) => {
    const sandboxId = actor.activeSandboxId;
    if (!sandboxId || !actor.dockerHostId || !actor.dockerInstallationId) return "unknown";
    await lockDockerActor(tx, sandboxId);
    const host = await tx.query(
      "select id from public.docker_hosts where id=$1 and org_id=$2 and installation_id=$3 for update",
      [actor.dockerHostId, actor.orgId, actor.dockerInstallationId],
    );
    if (!host.rows.length) return "unknown";
    const journal = await durableCreateJournal(tx, sandboxId);
    if (!journal?.row.fenced) return "unknown";
    const { row } = journal;
    if (
      row.durable_actor_id !== actor.id ||
      row.org_id !== actor.orgId ||
      row.owner_id !== actor.ownerId ||
      row.actorGeneration !== actor.generation ||
      row.actorStatus !== actor.status ||
      row.docker_host_id !== actor.dockerHostId ||
      row.docker_installation_id !== actor.dockerInstallationId ||
      String(row.lifecycle_generation) !== String(sandboxGeneration)
    )
      return "unknown";
    if (row.status === "stopping") {
      const pending = await tx.query(`select 1 where ${dockerStopPending("$1", "$2")}`, [sandboxId, sandboxGeneration]);
      if (pending.rows.length) return "pending";
      const stop = await readFailedStop(tx, row);
      if (stop && "pendingCreate" in stop.intent) {
        // WARNING: Even an expired stop settles non-delivery itself. Only a picked-up create needs compensation.
        if (
          stop.reason !== "stop_dispatch_deadline" ||
          !journal.create?.durablePickedUp ||
          !(await matchesPendingStop(tx, journal, stop.generation, stop.intent))
        )
          return "unknown";
      } else if (!journal.create?.result_machine_id) return "unknown";
    }
    await cancelDockerLaunchMailbox(tx, sandboxId, row.machineGeneration);
    const proof = await reconcileCreateReceipt(tx, journal);
    if (row.status !== "stopping" || proof !== "removed") return proof;
    const generation = requireGenerationHeadroom(row.lifecycle_generation, 0);
    const settled = await recordDockerCleanupReceipt(tx, sandboxId, generation, "stop");
    return settled.kind === "applied" ? proof : "unknown";
  };

  const reconcileCreateReceipt: (
    tx: Sql,
    journal: NonNullable<Awaited<ReturnType<typeof durableCreateJournal>>>,
    canDispatch?: (tx: Sql) => Promise<boolean>,
  ) => Promise<DurableCreateOutcome> = async (tx, journal, canDispatch) => {
    const { row, create } = journal;
    if (!create) return "undispatched";
    if (!create.durablePickedUp)
      return (create.outcome === null || create.cancelled_at) && !create.result_machine_id ? "undispatched" : "unknown";
    if (create.outcome === "completed" || create.result_machine_id) {
      if (create.outcome !== "completed" || create.cancelled_at || !create.result_machine_id) return "unknown";
      if (row.status === "deleted" && (await hasPartialDelete(tx, row))) {
        // WARNING: Returning a known ID for a cleaned backing lets the worker detach before the delete ACK.
        const { removal: deletion } = await durableCleanupReceipts(tx, row, create);
        if (!deletion || deletion.cancelled_at) return "unknown";
        if (deletion.outcome === null) return "pending";
      }
      return { machineId: create.result_machine_id };
    }

    const { removal: previous } = await durableCleanupReceipts(tx, row, create);
    if (previous?.cancelled_at) return "unknown";
    if (previous?.outcome === "completed") return "removed";
    if (previous?.outcome === null) return "pending";
    if (previous && previous.attempts >= DURABLE_DOCKER_STOP_ATTEMPTS) return "unknown";
    if (canDispatch && !(await canDispatch(tx))) return "pending";
    const retryAfter = previous?.request_id;
    await insert(
      tx,
      row.docker_host_id,
      {
        requestId: dockerMachineJobId(retryAfter ?? row.docker_generation, "delete"),
        operation: "delete",
        request: create.request,
      },
      {
        bound_sandbox_id: row.id,
        bound_actor_id: row.owner_id,
        bound_actor_epoch: create.bound_actor_epoch,
        bound_operation: "delete",
      },
      row.machineGeneration,
      undefined,
      undefined,
      undefined,
      retryAfter,
      { id: row.durable_actor_id, partialCreateGeneration: row.backingGeneration },
    );
    return "pending";
  };

  async function archiveRemovalConfirmed(
    tx: Sql,
    row: DurableCreateJournal["row"],
    create: NonNullable<DurableCreateJournal["create"]>,
  ) {
    const allocated = create.outcome === "completed";
    if (
      allocated ? create.cancelled_at || !tokenPattern.test(create.result_machine_id ?? "") : create.result_machine_id
    )
      return false;
    const machine = allocated ? await dockerBacking(tx, row.id, row.lifecycle_generation, true) : undefined;
    if (machine?.pending) return false;
    if (!allocated || (await hasPartialDelete(tx, row))) {
      const { removal, stopped } = await durableCleanupReceipts(tx, row, create);
      if (!removal || removal.cancelled_at || removal.outcome === null) return false;
      if (machine?.removed && row.status === "deleted") return true;
      return removal.outcome === "completed" && (!stopped || !!machine?.removed);
    }
    if (machine?.removed && row.status === "deleted") return true;
    const deletion = await machineCleanupReceipt(tx, row, "delete");
    if (
      deletion?.outcome !== "completed" ||
      deletion.cancelled_at ||
      deletion.bound_actor_id !== row.owner_id ||
      String(deletion.bound_actor_epoch) !== String(create.bound_actor_epoch) ||
      BigInt(deletion.position) <= BigInt(create.position)
    )
      return false;
    if (!machine?.removed) return false;
    const stop = await machineCleanupReceipt(tx, row, "stop");
    return (
      stop?.outcome === "completed" &&
      !stop.cancelled_at &&
      stop.bound_actor_id === row.owner_id &&
      (!stop.durableId || String(stop.bound_actor_epoch) === String(create.bound_actor_epoch)) &&
      (!stop.result_machine_id || stop.result_machine_id === machine.machineId) &&
      (!stop.absent_machine_id || stop.absent_machine_id === machine.machineId) &&
      BigInt(stop.position) > BigInt(create.position) &&
      BigInt(stop.position) < BigInt(deletion.position)
    );
  }

  // WARNING: Lock the actor before the host, including when replaying a detached archive.
  async function archiveTarget(tx: Sql, scope: ArchiveScope, hostId?: string) {
    const {
      rows: [actor],
    } = await tx.query<{ active_sandbox_id: string | null; docker_volume_initialized: boolean }>(
      `select a.active_sandbox_id,a.docker_volume_initialized from public.durable_agents a
       join public.docker_hosts h on h.id=a.docker_host_id and h.installation_id=a.docker_installation_id
         and h.org_id=a.org_id and h.hash is not null and h.registration_hash is null
       where a.id=$1 and a.org_id=$2 and a.generation=$3 and a.status='archived' and a.provider='docker'
         and ($4::uuid is null or h.id=$4) for update of h`,
      [scope.id, scope.orgId, scope.generation, hostId ?? null],
    );
    if (!actor) return;
    const { rows } = await tx.query<{ sandbox_id: string; generation: number }>(
      `select sandbox_id,generation from public.durable_agent_sandboxes
       where actor_id=$1 and org_id=$2 order by generation desc`,
      [scope.id, scope.orgId],
    );
    if (actor.active_sandbox_id && actor.active_sandbox_id !== rows[0]?.sandbox_id) return;
    for (const [index, backing] of rows.entries()) {
      if (backing.generation === rows[index + 1]?.generation) return;
      const journal = await durableCreateJournal(tx, backing.sandbox_id, false, scope);
      if (!journal || !["failed", "stopped", "deleted"].includes(journal.row.status)) return;
      const { row, create } = journal;
      if (!create || !create.durablePickedUp) {
        if (create && (!create.cancelled_at || create.result_machine_id)) return;
        if (row.stopped_at) {
          // WARNING: Only launch evidence survives pruning of both the stop job and a never-delivered create.
          const proof = await tx.query(
            `select 1 from public.jobs where sandbox_id=$1 and org_id=$2 and request_owner_id=$3
               and kind='launch' and generation=$4 and outcome->>'docker_undispatched'=$5`,
            [row.id, row.org_id, row.owner_id, row.machineGeneration, row.docker_generation],
          );
          if (row.status !== "stopped" || !proof.rows.length) return;
        }
        continue;
      }
      if (
        !create.request.durableVolume ||
        !create.outcome ||
        (create.outcome === "completed" && !actor.docker_volume_initialized) ||
        !(await archiveRemovalConfirmed(tx, row, create))
      )
        return;
      const job: ArchiveJob = {
        requestId: dockerMachineJobId(row.docker_generation, "deleteDurableVolume"),
        operation: "deleteDurableVolume",
        request: { ...create.request, durableVolume: create.request.durableVolume },
      };
      return { kind: "bound" as const, row, job, epoch: create.bound_actor_epoch, generation: scope.generation };
    }
    if (!actor.docker_volume_initialized) return { kind: "unallocated" as const };
  }

  function matchesArchive(
    target: Extract<Awaited<ReturnType<typeof archiveTarget>>, { kind: "bound" }>,
    receipt: StoredJob,
    saved: Awaited<ReturnType<typeof readStoredJob>>,
  ) {
    return (
      !receipt.cancelled_at &&
      receipt.host_id === target.row.docker_host_id &&
      receipt.bound_actor_id === target.row.owner_id &&
      String(receipt.bound_actor_epoch) === String(target.epoch) &&
      receipt.request_id === target.job.requestId &&
      saved.archiveGeneration === target.generation &&
      input(saved.job) === input(target.job)
    );
  }

  async function archiveDelivery(tx: Sql, receipt: StoredJob, host: Host) {
    const saved = await readStoredJob(receipt);
    if (!saved.archiveGeneration || !saved.durableId) return;
    const scope = { id: saved.durableId, orgId: host.org_id, generation: saved.archiveGeneration };
    const target = await archiveTarget(tx, scope, host.id);
    if (target?.kind === "bound" && matchesArchive(target, receipt, saved)) return saved;
  }

  const store = {
    deleteDurableVolume(scope: ArchiveScope, canDispatch: (tx: Sql) => Promise<boolean>) {
      return transaction(async (tx) => {
        if (!Number.isSafeInteger(scope.generation) || scope.generation < 1) return false;
        const locked = await tx.query(
          "select id from public.durable_agents where id=$1 and org_id=$2 and generation=$3 and status='archived' for update",
          [scope.id, scope.orgId, scope.generation],
        );
        if (!locked.rows.length) return false;
        const target = await archiveTarget(tx, scope);
        if (target === undefined || !(await canDispatch(tx))) return false;
        if (target.kind === "unallocated") return true;
        const { job, row, epoch } = target;
        const receipt = await machineJob(tx, row, job.requestId, job.operation);
        if (receipt) {
          const saved = await readStoredJob(receipt);
          return matchesArchive(target, receipt, saved) && saved.durablePickedUp && receipt.outcome === "completed";
        }
        await insert(
          tx,
          row.docker_host_id,
          job,
          {
            bound_sandbox_id: row.id,
            bound_actor_id: row.owner_id,
            bound_actor_epoch: epoch,
            bound_operation: job.operation,
          },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { id: scope.id, archiveGeneration: scope.generation },
        );
        return false;
      });
    },
    list(actor: Actor): Promise<DockerHostSummary[]> {
      return transaction(async (tx) => {
        exact(actor, ["userId", "orgId"]);
        id(actor.userId);
        id(actor.orgId);
        const member = await tx.query(`select 1 from public.members where org_id=$1 and user_id=$2 for share`, [
          actor.orgId,
          actor.userId,
        ]);
        if (!member.rows.length) deny();
        const hosts = await tx.query<{
          id: string;
          state: DockerHostSummary["state"];
          created_at: Date | string;
          last_seen_at: Date | string | null;
          revoked_at: Date | string | null;
          sandboxes: number;
          owner_id: string;
          resource_policy_version: number | null;
          sandbox_cpus: number | null;
          sandbox_memory_bytes: string | number | null;
          max_sandboxes: number | null;
          available_cpus: number | null;
          available_memory_bytes: number | string | null;
          machine_cpus: number | null;
          machine_memory_bytes: number | string | null;
          running: number;
          daemon_version: string | null;
          daemon_protocol: number | null;
          update_policy: DockerHostUpdatePolicy;
          pinned_version: string | null;
          update_requested: boolean;
          last_update_result: unknown;
          name: string | null;
          retention_seconds: number | null;
          reported_retention_seconds: number | null;
          next_cleanup_at: Date | string | null;
          disk_free_bytes: number | string | null;
          stopped_sandbox_bytes: number | string | null;
        }>(
          `select h.id,
            case when h.revoked_at is not null then 'revoked'
              when h.installation_id is null then 'pending'
              when ${hostDrainingSql("h")} then 'draining'
              when h.hash is not null and h.registration_hash is null
                and exists(select 1 from public.members m where m.org_id=h.org_id and m.user_id=h.owner_id)
                and h.last_seen_at>now()-interval '90 seconds' then 'online'
              else 'offline' end as state,
            h.retention_seconds,h.reported_retention_seconds,h.next_cleanup_at,h.disk_free_bytes,h.stopped_sandbox_bytes,h.created_at,h.last_seen_at,h.revoked_at,h.daemon_version,h.daemon_protocol,h.name,h.owner_id,h.resource_policy_version,h.machine_cpus,h.machine_memory_bytes,h.available_cpus,h.available_memory_bytes,h.sandbox_cpus,h.sandbox_memory_bytes,h.max_sandboxes,
            h.update_policy,h.pinned_version,h.update_requested,h.last_update_result - 'daemonAt' as last_update_result,
            (${DOCKER_CAPACITY_USAGE_SQL})::integer as running,
            (select count(*)::integer from public.sandboxes s
              where s.org_id=h.org_id and s.docker_host_id=h.id
                and s.provider='docker' and s.status<>'deleted') as sandboxes
          from public.docker_hosts h where h.org_id=$1
            and (h.installation_id is not null or h.revoked_at is not null or h.registration_expires_at>now())
          order by h.created_at,h.id`,
          [actor.orgId],
        );
        return hosts.rows.map((host) => ({
          id: host.id,
          name: host.name,
          state: host.state,
          createdAt: new Date(host.created_at).toISOString(),
          lastSeenAt: host.last_seen_at === null ? null : new Date(host.last_seen_at).toISOString(),
          revokedAt: host.revoked_at === null ? null : new Date(host.revoked_at).toISOString(),
          running: host.running,
          resources: (() => {
            try {
              return hostResourcePolicy(host, host.running);
            } catch (error) {
              if (error instanceof DockerLimitsRefused) return null;
              throw error;
            }
          })(),
          diskFreeBytes: host.disk_free_bytes == null ? null : Number(host.disk_free_bytes),
          stoppedSandboxBytes: host.stopped_sandbox_bytes == null ? null : Number(host.stopped_sandbox_bytes),
          retentionSeconds: host.reported_retention_seconds ?? null,
          retentionOverrideSeconds: host.retention_seconds ?? null,
          nextCleanupAt: host.next_cleanup_at == null ? null : new Date(host.next_cleanup_at).toISOString(),
          canManageLimits: host.owner_id === actor.userId,
          limitsSupported: host.resource_policy_version === 1,
          sandboxes: host.sandboxes,
          version: host.daemon_version,
          versionStatus: dockerHostVersionStatus(host.daemon_version, host.pinned_version ?? undefined),
          protocol: host.daemon_protocol,
          updatePolicy: host.update_policy,
          pinnedVersion: host.pinned_version,
          updateRequested: host.update_requested,
          lastUpdateResult: isDockerHostUpdateResult(host.last_update_result) ? host.last_update_result : null,
          upgradeRequired: !supportsDockerHostProtocol(host.daemon_protocol),
        }));
      });
    },
    configureUpdate(
      actor: Actor,
      hostId: string,
      command: { policy: DockerHostUpdatePolicy; pinnedVersion: string | null } | "now",
    ) {
      return transaction(async (tx) => {
        const host = await owned(tx, actor, hostId);
        if (command === "now") {
          await tx.query("update public.docker_hosts set update_requested=true where id=$1", [host.id]);
        } else {
          await tx.query(
            "update public.docker_hosts set update_policy=$2,pinned_version=$3,update_requested=false where id=$1",
            [host.id, command.policy, command.pinnedVersion],
          );
        }
      });
    },
    finishPoll(
      hostToken: string,
      installationId: string,
      supportsRestore: boolean,
      supportsLimits: boolean,
      offerRequest?: { target: string; report: UpdateReport },
    ) {
      return transaction(async (tx) => {
        const active = offerRequest
          ? await authenticate(tx, hostToken, installationId).catch((error: unknown) => {
              if (!(error instanceof DockerHostDenied)) throw error;
            })
          : undefined;
        const host = active ?? (await reconcileHost(tx, hostToken, installationId));
        const pendingStarts = await pendingStartsForHost(tx, host, installationId, supportsRestore);
        const limits = supportsLimits ? await limitsForHost(tx, host) : undefined;
        const offer =
          active && offerRequest ? await updateOffer(tx, host, offerRequest.target, offerRequest.report) : {};
        return { pendingStarts, limits, offer };
      });
    },
    setRetention(actor: Actor, hostId: string, retentionSeconds: number) {
      if (!Number.isInteger(retentionSeconds) || retentionSeconds < 0 || retentionSeconds > 31536000)
        throw new DockerLimitsRefused("invalid_request", "Retention must be 0..31536000 seconds.");
      return transaction(async (tx) => {
        id(actor.userId);
        id(actor.orgId);
        id(hostId);
        const member = await tx.query("select 1 from public.members where org_id=$1 and user_id=$2 for share", [
          actor.orgId,
          actor.userId,
        ]);
        if (!member.rows.length) deny();
        const changed = await tx.query(
          "update public.docker_hosts set retention_seconds=$4,next_cleanup_at=null where id=$1 and org_id=$2 and owner_id=$3 and revoked_at is null returning id",
          [hostId, actor.orgId, actor.userId, retentionSeconds],
        );
        if (!changed.rows.length) deny();
        return { retentionSeconds };
      });
    },
    retentionForHost(hostToken: string, installationId: string, report?: RetentionReport) {
      return transaction(async (tx) =>
        retentionForHost(tx, await reconcileHost(tx, hostToken, installationId), report),
      );
    },
    machineInventory(
      hostToken: string,
      installationId: string,
      serverUrl: string,
      report: readonly DockerInventoryContainer[],
      expectedHostId?: string,
    ) {
      return {
        async *listInventory(signal?: AbortSignal) {
          signal?.throwIfAborted();
          const entries = await transaction(async (tx) => {
            const { id: hostId } = await authenticate(tx, hostToken, installationId);
            if (expectedHostId && hostId !== expectedHostId) deny();
            const deploymentId = dockerInventoryDeploymentId(serverUrl, hostId, installationId);
            return Array.fromAsync(
              projectDockerMachineInventory(tx, { hostId, installationId, deploymentId }, report, signal),
            );
          });
          signal?.throwIfAborted();
          for (const entry of entries) {
            signal?.throwIfAborted();
            yield entry;
          }
        },
      } satisfies Required<Pick<Machine, "listInventory">>;
    },
    async collectibleSnapshotImages(
      hostToken: string,
      installationId: string,
      candidates: { id: string; generation: string; image_id: string }[],
    ) {
      return transaction(async (tx) => {
        const host = await authenticate(tx, hostToken, installationId);
        const { rows } = await tx.query<{ id: string }>(
          `update public.docker_snapshots s
           set config=jsonb_set(s.config,'{_retiredImage}',to_jsonb(c.image_id))
           from jsonb_to_recordset($4::jsonb) as c(id uuid,generation uuid,image_id text)
           where s.host_id=$1 and s.org_id=$2 and s.installation_id=$3 and s.id=c.id and s.generation=c.generation
             and s.status='failed' and s.config ? '_retiredImage' and coalesce(s.config->>'_retiredImage',c.image_id)=c.image_id
             and not exists(select 1 from public.sandboxes b where b.deleted_at is null
               and (b.docker_snapshot_id=s.id or (b.docker_host_id=s.host_id and b.docker_installation_id=s.installation_id and b.docker_image=c.image_id)))
           returning s.id`,
          [host.id, host.org_id, installationId, JSON.stringify(candidates)],
        );
        return rows.map(({ id }) => id);
      });
    },
    async inventoryOwnership(hostToken: string, installationId: string, sandboxIds: readonly string[]) {
      return transaction(async (tx) => {
        const host = await authenticate(tx, hostToken, installationId);
        await heartbeat(tx, host.id);
        const { rows } = await tx.query<{
          id: string;
          status: SandboxStatus;
          generation: string;
          provider_sandbox_id: string;
        }>(
          `select id,status,docker_generation as generation,provider_sandbox_id from public.sandboxes
           where provider='docker' and org_id=$1 and docker_host_id=$2 and docker_installation_id=$3
             and id=any($4::uuid[])
             and provider_sandbox_id=concat('armada-',docker_installation_id,'-',docker_host_id,'-',id,'-',docker_generation)`,
          [host.org_id, host.id, installationId, sandboxIds],
        );
        return { hostId: host.id, rows };
      });
    },
    /**
     * Read-only recheck for a held poll (#2561): whether polling could return work. It takes no lock and
     * writes nothing, so an idle held poll does not repeat their host
     * reconciliation and heartbeat writes every second; the caller runs the
     * full poll only when this is true. A false positive costs one full poll.
     */
    async mayHaveWork(
      hostToken: string,
      installationId: string,
      skipSnapshots: boolean,
      running: readonly string[],
      supportsPhysicalDelete = false,
      supportsRestore = false,
      supportsMachineBootstrap = false,
      supportsLimits = false,
      supportsDurableVolume = false,
    ): Promise<boolean> {
      try {
        const { hint } = await peekHostJob(
          sql,
          `(h.revoked_at is null or j.bound_operation='deleteDurableVolume')
           and (not $3::boolean or j.snapshot_id is null) and ${notRunning(4)} and ${eligibleJob(5, 6, 7, 9, true)}
           and ($8::boolean or j.bound_operation in ('stop','delete','deleteDurableVolume')
             or (h.sandbox_cpus is null and h.sandbox_memory_bytes is null and h.max_sandboxes is null))`,
          [
            hash(hostToken),
            installationId,
            skipSnapshots,
            running,
            supportsPhysicalDelete,
            supportsRestore,
            supportsMachineBootstrap,
            supportsLimits,
            supportsDurableVolume,
          ],
          "j.bound_operation is not distinct from 'delete',j.position",
        );
        return !!hint;
      } catch (error) {
        throw new DockerHostUnavailable(error);
      }
    },
    restoreRecoveryForHost(hostToken: string, installationId: string, running: readonly string[]) {
      return transaction(async (tx) =>
        restoreRecoveryForHost(tx, await reconcileHost(tx, hostToken, installationId), installationId, running),
      );
    },
    /** Every generation with a queued resume/bootstrap, so the daemon fences all of them, not only the head job. */
    pendingStartsForHost(hostToken: string, installationId: string, supportsRestore = false) {
      return transaction(async (tx) =>
        pendingStartsForHost(tx, await reconcileHost(tx, hostToken, installationId), installationId, supportsRestore),
      );
    },
    limitsForHost(hostToken: string, installationId: string) {
      return transaction(async (tx) => limitsForHost(tx, await reconcileHost(tx, hostToken, installationId)));
    },
    setLimits(actor: Actor, hostId: string, patch: DockerResourceOverrides & { auto?: true }) {
      return transaction(async (tx) => {
        exact(actor, ["userId", "orgId"]);
        id(actor.userId);
        id(actor.orgId);
        id(hostId);
        if (
          !patch ||
          typeof patch !== "object" ||
          Array.isArray(patch) ||
          Object.keys(patch).some((k) => !["cpus", "memoryBytes", "maxSandboxes", "auto"].includes(k)) ||
          Object.keys(patch).length === 0 ||
          (patch.auto !== undefined && (patch.auto !== true || Object.keys(patch).length !== 1))
        )
          throw new DockerLimitsRefused("invalid_request", "Provide CPU, memory or max sandboxes, or auto alone.");
        if (Object.entries(patch).some(([key, value]) => key !== "auto" && typeof value !== "number"))
          throw new DockerLimitsRefused("invalid_request", "Resource overrides must be numbers.");
        const member = await tx.query("select 1 from public.members where org_id=$1 and user_id=$2 for update", [
          actor.orgId,
          actor.userId,
        ]);
        if (!member.rows.length) deny();
        const host =
          (
            await tx.query<DockerPolicyRow & { resource_policy_version: number | null }>(
              "select machine_cpus,machine_memory_bytes,sandbox_cpus,sandbox_memory_bytes,max_sandboxes,resource_policy_version,available_cpus,available_memory_bytes from public.docker_hosts where id=$1 and org_id=$2 and owner_id=$3 and revoked_at is null for update",
              [hostId, actor.orgId, actor.userId],
            )
          ).rows[0] ?? deny();
        if (host.resource_policy_version !== 1 || host.machine_cpus == null || host.machine_memory_bytes == null)
          throw new DockerLimitsRefused(
            "conflict",
            "Unknown resource policy support — upgrade the host and wait for its heartbeat.",
          );
        const busy = (
          await tx.query<{ running: string; pending: boolean }>(
            `select (${DOCKER_CAPACITY_USAGE_SQL}) as running, exists(select 1 from public.docker_host_jobs j
            where j.host_id=h.id and j.outcome is null) as pending from public.docker_hosts h where h.id=$1`,
            [hostId],
          )
        ).rows[0]!;
        const next = patch.auto
          ? {}
          : {
              ...(host.sandbox_cpus == null ? {} : { cpus: Number(host.sandbox_cpus) }),
              ...(host.sandbox_memory_bytes == null ? {} : { memoryBytes: Number(host.sandbox_memory_bytes) }),
              ...(host.max_sandboxes == null ? {} : { maxSandboxes: host.max_sandboxes }),
              ...patch,
            };
        let resources: ReturnType<typeof dockerResourcePolicy>;
        try {
          resources = dockerResourcePolicy(
            { cpus: Number(host.machine_cpus), memoryBytes: Number(host.machine_memory_bytes) },
            next,
          );
        } catch (error) {
          throw new DockerLimitsRefused(
            "invalid_request",
            error instanceof Error ? error.message : "Invalid resource limits.",
          );
        }
        const current = (() => {
          try {
            return hostResourcePolicy(host);
          } catch {
            return null;
          }
        })();
        const resourceChange =
          !current ||
          current.perSandbox.cpus !== resources.perSandbox.cpus ||
          current.perSandbox.memoryBytes !== resources.perSandbox.memoryBytes;
        if (resourceChange && (Number(busy.running) > 0 || busy.pending))
          throw new DockerLimitsRefused(
            "conflict",
            "Stop all host sandboxes and finish pending jobs/builds before changing CPU or memory limits.",
          );
        if (Number(busy.running) > resources.capacity)
          throw new DockerLimitsRefused(
            "conflict",
            "Stop sandboxes before lowering capacity below current running reservations.",
          );
        await tx.query(
          "update public.docker_hosts set sandbox_cpus=$2,sandbox_memory_bytes=$3,max_sandboxes=$4 where id=$1",
          [hostId, next.cpus ?? null, next.memoryBytes ?? null, next.maxSandboxes ?? null],
        );
        return {
          resources: hostResourcePolicy(
            {
              ...host,
              sandbox_cpus: next.cpus ?? null,
              sandbox_memory_bytes: next.memoryBytes ?? null,
              max_sandboxes: next.maxSandboxes ?? null,
            },
            Number(busy.running),
          )!,
        };
      });
    },
    issueRegistration(actor: Actor, name?: string) {
      if (
        name !== undefined &&
        (typeof name !== "string" || name !== name.trim() || !name || name.length > 64 || /[\p{C}]/u.test(name))
      )
        deny();
      return transaction(async (tx) => {
        await admin(tx, actor);
        const hostId = randomUUID(),
          registrationToken = randomBytes(32).toString("hex");
        const issued = await tx.query<{ registration_expires_at: Date | string }>(
          `insert into public.docker_hosts(id,org_id,owner_id,registration_hash,registration_expires_at,name)
          values($1,$2,$3,$4,now()+interval '5 minutes',$5) returning registration_expires_at`,
          [hostId, actor.orgId, actor.userId, hash(registrationToken), name ?? null],
        );
        return {
          hostId,
          registrationToken,
          expiresAt: new Date(issued.rows[0]!.registration_expires_at).toISOString(),
        };
      });
    },
    exchangeRegistration(registrationToken: string, installationId: string) {
      return transaction(async (tx) => {
        id(installationId);
        const result = await tx.query<Host>(
          `select id,org_id,owner_id from public.docker_hosts
          where registration_hash=$1 and registration_expires_at>now() and revoked_at is null`,
          [hash(registrationToken)],
        );
        const host = result.rows[0] ?? deny();
        await admin(tx, { userId: host.owner_id, orgId: host.org_id });
        const locked = await tx.query<Host>(
          `select id,org_id,owner_id from public.docker_hosts where id=$1 and org_id=$2 and owner_id=$3
           and registration_hash=$4 and registration_expires_at>now() and revoked_at is null for update`,
          [host.id, host.org_id, host.owner_id, hash(registrationToken)],
        );
        if (!locked.rows.length) deny();
        const hostToken = randomBytes(32).toString("hex");
        await tx.query(`update public.docker_hosts set registration_hash=null,installation_id=$2,hash=$3 where id=$1`, [
          host.id,
          installationId,
          hash(hostToken),
        ]);
        return { hostId: host.id, hostToken };
      });
    },
    reuseRegistration(registrationToken: string, existingHostId: string) {
      return transaction(async (tx) => {
        id(existingHostId);
        const tokenHash = hash(registrationToken);
        const pending = await tx.query<Host>(
          `select id,org_id,owner_id from public.docker_hosts
           where registration_hash=$1 and registration_expires_at>now() and revoked_at is null
             and installation_id is null and hash is null`,
          [tokenHash],
        );
        const ticket = pending.rows[0] ?? deny();
        // Match exchangeRegistration's membership -> host lock order and recheck
        // after locking: concurrent token exchange/revocation cannot reuse authority.
        await admin(tx, { userId: ticket.owner_id, orgId: ticket.org_id });
        const locked = await tx.query<Host>(
          `select id,org_id,owner_id from public.docker_hosts
           where id=$1 and org_id=$2 and owner_id=$3 and registration_hash=$4
             and registration_expires_at>now() and revoked_at is null
             and installation_id is null and hash is null for update`,
          [ticket.id, ticket.org_id, ticket.owner_id, tokenHash],
        );
        if (!locked.rows.length) deny();
        const target = await tx.query<{ id: string; name: string | null }>(
          `select id,name from public.docker_hosts
           where id=$1 and org_id=$2 and owner_id=$3 and installation_id is not null
             and hash is not null and registration_hash is null and revoked_at is null for update`,
          [existingHostId, ticket.org_id, ticket.owner_id],
        );
        const host = target.rows[0] ?? deny();
        // Cancel only the unused ticket. Existing machine authority is immutable.
        await tx.query(
          `update public.docker_hosts set registration_hash=null,registration_expires_at=now() where id=$1`,
          [ticket.id],
        );
        return { hostId: host.id, name: host.name };
      });
    },
    revoke(actor: Actor, hostId: string) {
      return transaction(async (tx) => {
        await owned(tx, actor, hostId);
        // Revocation fences authentication, so queued startup and snapshot work can
        // never be dispatched. Retire it now instead of leaving sandboxes starting
        // and capacity reserved forever; physical cleanup remains an admin action.
        await retireUndispatchable(tx, hostId, {
          sandbox: DOCKER_LAUNCH_FAILURE_MESSAGES.hostUnavailable,
          snapshot: DOCKER_SNAPSHOT_FAILURE_MESSAGES.retired,
        });
        await tx.query(`update public.docker_hosts set revoked_at=now(),registration_hash=null where id=$1`, [hostId]);
      });
    },
    enqueueSnapshot(actor: Actor, hostId: string, job: Extract<Job, { operation: "buildSnapshot" }>) {
      return transaction(async (tx) => {
        exact(actor, ["userId", "orgId"]);
        id(actor.userId);
        id(actor.orgId);
        id(hostId);
        input(job);
        const hint =
          (
            await tx.query<Host>("select id,org_id,owner_id from public.docker_hosts where id=$1 and org_id=$2", [
              hostId,
              actor.orgId,
            ])
          ).rows[0] ?? deny();
        await tx.query(
          "select user_id from public.members where org_id=$1 and user_id in ($2,$3) order by user_id for update",
          [actor.orgId, actor.userId, hint.owner_id],
        );
        const host =
          (
            await tx.query<Host & { installation_id: string }>(
              `select id,org_id,owner_id,installation_id from public.docker_hosts where id=$1 and org_id=$2 and hash is not null and revoked_at is null and not ${hostDrainingSql("docker_hosts")} for update`,
              [hostId, actor.orgId],
            )
          ).rows[0] ?? deny();
        const snapshot = await authorizeSnapshotBuild(tx, host.id, host.installation_id, job);
        if (snapshot.owner_id !== actor.userId) deny();
        return insert(tx, host.id, job, {
          snapshot_id: snapshot.id,
          bound_sandbox_id: null,
          bound_actor_id: actor.userId,
          bound_actor_epoch: String(snapshot.actor_epoch),
          bound_operation: "buildSnapshot",
        });
      });
    },
    enqueueStop(
      actor: Actor,
      sandboxId: string,
      requestId: string | undefined,
      options: { checkpoint?: string; idleSequence?: string } = {},
    ) {
      if (requestId !== undefined) id(requestId);
      return transaction(async (tx) => {
        const { host, row } = await lockSandboxAdmission(tx, actor, sandboxId, "stop");
        const actorEpoch = await permission(tx, actor, row, "stop");
        if (row.deleted_at !== null || row.status === "stopped" || row.stopped_at != null) return null;
        if (row.durable_actor_id && options.idleSequence !== undefined) deny();
        const early =
          row.durable_actor_id && !(await allocationReceipt(tx, row))
            ? await pendingCreateStop(tx, sandboxId, host)
            : undefined;
        const request =
          requestId && !options.checkpoint
            ? { ownerId: actor.userId, digest: `${sandboxId}:${options.idleSequence !== undefined}` }
            : undefined;
        const requestKey = request && requestId ? jobRequestKey(actor.orgId, "stop", actor.userId, requestId) : null;
        const {
          rows: [prior],
        } = await tx.query<{ id: string; state: string; idem_key: string; request_digest: string | null }>(
          `select id,state,idem_key,request_digest from public.jobs where sandbox_id=$1 and generation=$2 and kind='stop'
           and (state in ('queued','leased','failed') or
             (state='done' and idem_key=$3 and outcome ? 'docker_removal_job'))
           order by (state='done') desc,(state='failed'),created_at desc,id desc limit 1`,
          [row.id, row.lifecycle_generation, row.durable_actor_id ? requestKey : null],
        );
        if (prior && prior.state !== "failed") {
          if (request && (prior.idem_key !== requestKey || prior.request_digest !== request.digest)) deny();
          return prior.id;
        }
        if (host.draining) throw new DockerHostDraining();
        const inFlight = await tx.query(
          `select 1 from public.docker_host_jobs where bound_sandbox_id=$1 and host_id=$2
           and bound_operation='stop' and outcome is null limit 1`,
          [row.id, host.id],
        );
        if (inFlight.rows.length) deny();
        const proof = options.checkpoint ? await checkpointedStop(tx, row, options.checkpoint) : undefined;
        if (options.idleSequence !== undefined) await assertIdleStop(tx, row, host.id, options.idleSequence);
        if (row.durable_actor_id) {
          const target = early ?? (await dockerBacking(tx, row.id, row.lifecycle_generation)) ?? deny();
          const manual = request && requestId ? { id: requestId, ...request } : undefined;
          try {
            return await enqueueBackingStop(tx, stopJobs, target, "manual", Date.now, manual);
          } catch (error) {
            if (early && error instanceof ConflictingJobRequest) deny();
            throw error;
          }
        }
        const machineId = await allocationReceipt(tx, row);
        const bound = machineId && (await currentMachineCleanup(tx, row));
        const resume = await tx.query(
          "select 1 from public.jobs where kind='resume' and sandbox_id=$1 and generation between $2::bigint-case when $3::boolean then 1 else 0 end and $2::bigint",
          [row.id, row.lifecycle_generation, row.status === "failed"],
        );
        if (!bound && row.status !== "starting" && !resume.rows.length) deny();
        const previous = bound ? await machineCleanupReceipt(tx, row, "stop") : undefined;
        const retryAfter =
          previous?.outcome === "failed" && !previous.cancelled_at && previous.retain ? previous.request_id : undefined;
        const deadline = new Date(Date.now() + 120_000);
        const exitPending = ["failed", "stopping"].includes(row.status);
        const payload: DockerStopIntent = {
          actor,
          actorEpoch,
          ...(bound && machineId && !resume.rows.length ? { machineId, daemonGeneration: row.docker_generation } : {}),
          generation: requireGenerationHeadroom(row.lifecycle_generation, exitPending ? 0 : 2),
          ...(exitPending ? { exitPending: true } : {}),
          ...(retryAfter ? { retryAfter } : {}),
          hostId: host.id,
          installationId: row.docker_installation_id,
          captureUntil: deadline.getTime() - 98_000,
          ...(proof && options.checkpoint
            ? {
                checkpoint: options.checkpoint,
                workMerged: proof.work_merged,
                runtimeEpoch: proof.epoch,
              }
            : options),
        };
        const job = await createJobsStore(sql, key).enqueueWithDisposition(
          "stop",
          sandboxId,
          payload.generation,
          options.checkpoint && prior ? `${options.checkpoint}:${prior.id}` : (requestId ?? randomUUID()),
          payload,
          {
            orgId: actor.orgId,
            maxAttempts: 8,
            deadline,
            ...(request ? { request } : {}),
          },
          tx,
        );
        if (job.inserted) await broadcastTransactionWake(tx, JOBS_WAKE);
        return job.id;
      });
    },
    async pendingLaunchPrompt(sandboxId: string, intent: DockerStopIntent, tx: Sql = sql) {
      const { rows } = await tx.query(
        `select 1 from public.jobs launch
         join public.runtime_enrolments e on e.sandbox_id=launch.sandbox_id and e.lifecycle_generation=launch.generation
         join public.runtime_commands c on c.sandbox_id=e.sandbox_id and c.epoch=e.epoch
         where launch.sandbox_id=$1 and launch.generation=$2 and launch.kind='launch'
           and launch.state in ('queued','leased') and launch.outcome ? 'docker_actor_epoch'
           and launch.outcome->>'docker_receipt' is null and e.runtime_hash is not null
           and starts_with(c.request_id,'docker_prompt_')
           and clock_timestamp()<to_timestamp($3::double precision/1000) limit 1`,
        [sandboxId, intent.generation, intent.captureUntil],
      );
      return rows.length > 0;
    },
    async lockStop(tx: Sql, sandboxId: string, intent: DockerStopIntent) {
      const { host, row } = await lockSandboxAdmission(tx, intent.actor, sandboxId, "stop", intent);
      await permission(tx, intent.actor, row, "stop", intent.actorEpoch);
      if (
        String(row.lifecycle_generation) !== String(intent.generation) ||
        (intent.daemonGeneration !== undefined && row.docker_generation !== intent.daemonGeneration)
      )
        deny();
      if (intent.checkpoint) {
        const proof = await checkpointedStop(tx, row, intent.checkpoint);
        if (proof.work_merged !== intent.workMerged || proof.epoch !== intent.runtimeEpoch) deny();
      }
      if (intent.idleSequence !== undefined) await assertIdleStop(tx, row, host.id, intent.idleSequence);
      if (await store.pendingLaunchPrompt(sandboxId, intent, tx)) throw new DockerMachinePending("pending");
      const restored = await reconcileRestoreStop(tx, row);
      if (restored !== undefined) return restored;
      const machineGeneration = Number(await currentMachineCleanup(tx, row));
      const machineId = await allocationReceipt(tx, row);
      if (!machineId || !Number.isSafeInteger(machineGeneration)) {
        if (
          row.status === "starting" &&
          !(
            await tx.query(
              "select 1 from public.docker_host_jobs where bound_sandbox_id=$1 and bound_operation in ('create','restore') limit 1",
              [sandboxId],
            )
          ).rows.length
        )
          return null;
        throw new DockerMachinePending("unknown");
      }
      if (intent.machineId && intent.machineId !== machineId) deny();
      return { machineId, generation: machineGeneration };
    },
    stopOutcome(sandboxId: string, generation: string, intent: DockerStopIntent) {
      return transaction((tx) => stopOutcome(tx, sandboxId, generation, intent));
    },
    settleLateStop,
    machineCleanup(actor: Actor, scope?: MachineHost & { retryAfter?: string; durable?: DurableCleanup }) {
      const unknown = { kind: "unknown" } as const;
      return {
        async observe(request) {
          request.signal?.throwIfAborted();
          return transaction<MachineObservation>(async (tx) => {
            const { host, row } = await lockSandboxAdmission(tx, actor, request.sandboxId, "stop", scope);
            await permission(tx, actor, row, "stop", scope?.actorEpoch);
            if (host.revoked) return unknown;
            if (
              scope &&
              !(
                await tx.query(
                  `select 1 from public.docker_hosts where id=$1 and last_seen_at>now()-interval '90 seconds'`,
                  [host.id],
                )
              ).rows.length
            )
              return unknown;
            const machineId = await allocationReceipt(tx, row);
            if (!machineId || (await currentMachineCleanup(tx, row)) !== String(request.generation))
              return scope ? observedAllocation(tx, row, request) : unknown;
            if (request.machineId !== undefined && request.machineId !== machineId) return unknown;
            const removal = await machineCleanupReceipt(tx, row, "delete");
            if (removal) {
              return removal.outcome === "completed" && !removal.cancelled_at
                ? { kind: "absent", receipt: { operation: "delete" } }
                : unknown;
            }
            const physical = await physicalRemovalReceipt(tx, row, machineId);
            if (physical)
              return scope && physical.outcome === "completed" && !physical.cancelled_at
                ? { kind: "absent", receipt: { operation: "delete" } }
                : unknown;
            if (row.status === "deleted") return unknown;
            const stopped = await machineCleanupReceipt(tx, row, "stop");
            if (!stopped) return scope ? observedAllocation(tx, row, request) : unknown;
            if (
              stopped.outcome !== "completed" ||
              stopped.retain !== true ||
              stopped.cancelled_at ||
              stopped.result_machine_id !== machineId
            )
              return unknown;
            const machine = { sandboxId: request.sandboxId, generation: request.generation, machineId };
            return {
              kind: "present",
              machine,
              phase: "stopped",
              receipt: {
                operation: "stop",
                retained: {
                  sandboxId: machine.sandboxId,
                  generation: machine.generation,
                  kind: "container",
                  ref: machineId,
                },
              },
            };
          }).catch((error: unknown) => {
            if (scope && (error instanceof DockerHostDenied || error instanceof DockerHostUnavailable)) return unknown;
            throw error;
          });
        },
        async stop(request) {
          request.signal?.throwIfAborted();
          const result = await transaction(async (tx) => {
            const { sandboxId, generation, machineId, retain } = request;
            const service = scope?.durable;
            if (service) {
              await lockDockerActor(tx, sandboxId);
              await tx.query("select id from public.docker_hosts where id=$1 for update", [scope.hostId]);
            }
            const backing = service
              ? await cleanupTarget(tx, sandboxId, service.lifecycle, actor, service.id)
              : undefined;
            if (
              backing &&
              (retain ||
                backing.pending !== service?.jobId ||
                backing.hostId !== scope?.hostId ||
                backing.installationId !== scope.installationId ||
                backing.daemonGeneration !== service.daemonGeneration ||
                backing.machineId !== machineId)
            )
              deny();
            const hostBinding = backing && {
              id: backing.hostId,
              org_id: backing.orgId,
              owner_id: backing.issuerId,
              revoked: backing.revoked,
            };
            const { host, row } =
              backing && hostBinding
                ? { host: hostBinding, row: await sandbox(tx, sandboxId, hostBinding, backing.installationId) }
                : await lockSandboxAdmission(tx, actor, sandboxId, "stop", scope);
            const epoch = backing?.actorEpoch ?? (await permission(tx, actor, row, "stop", scope?.actorEpoch));
            if (
              !/^[a-f0-9]{64}$/.test(machineId) ||
              (await allocationReceipt(tx, row)) !== machineId ||
              (await currentMachineCleanup(tx, row)) !== String(generation)
            )
              deny();
            let partial: Awaited<ReturnType<typeof durableCleanupReceipts>> | undefined;
            if (backing && (await hasPartialDelete(tx, row))) {
              const journal = await durableCreateJournal(tx, sandboxId);
              if (
                !journal?.row.fenced ||
                !journal.create?.durablePickedUp ||
                journal.create.result_machine_id !== machineId
              )
                deny();
              partial = await durableCleanupReceipts(tx, journal.row, journal.create);
            }
            const stopped = partial ? partial.stopped : await machineCleanupReceipt(tx, row, "stop");
            if (stopped && stopped.retain !== retain && !backing) deny();
            const removal = partial ? partial.removal : await machineCleanupReceipt(tx, row, "delete");
            if (
              backing &&
              ((stopped?.result_machine_id && stopped.result_machine_id !== machineId) ||
                [stopped, removal].some(
                  (r) =>
                    r &&
                    (r.bound_actor_id !== backing.ownerId ||
                      String(r.bound_actor_epoch) !== backing.actorEpoch ||
                      (r.durableId && r.durableId !== backing.id)),
                ))
            )
              deny();
            if (removal && !(backing && removal.outcome === "failed"))
              return !retain && removal.outcome === "completed" && !removal.cancelled_at ? null : undefined;
            if (row.status === "deleted") deny();
            const confirmedStop = stopped?.outcome === "completed" && !stopped.cancelled_at;
            if (confirmedStop && retain) {
              if (
                host.revoked ||
                stopped.result_machine_id !== machineId ||
                (await physicalRemovalReceipt(tx, row, machineId))
              )
                return undefined;
              return { sandboxId, generation, kind: "container" as const, ref: machineId };
            }
            const operation = confirmedStop ? "delete" : "stop";
            const previous = confirmedStop ? removal : stopped;
            if (previous && previous.outcome !== "failed") return undefined;
            if (partial && previous && previous.attempts >= DURABLE_DOCKER_STOP_ATTEMPTS) deny();
            if (
              previous &&
              !backing &&
              (previous.cancelled_at || !previous.retain || scope?.retryAfter !== previous.request_id)
            )
              return undefined;
            if (previous?.cancelled_at && previous.durableId) deny();
            const allocation = await machine(tx, row, operation);
            request.signal?.throwIfAborted();
            if (service && !(await service.dispatch(tx, operation, !!previous))) return undefined;
            if (backing && previous?.cancelled_at) {
              await reclaimCancelledCleanup(tx, previous, backing.id);
              return undefined;
            }
            const retryAfter = previous?.request_id;
            await insert(
              tx,
              host.id,
              {
                requestId: dockerMachineJobId(retryAfter ?? row.docker_generation, operation),
                operation,
                request: allocation,
              },
              {
                bound_sandbox_id: sandboxId,
                bound_actor_id: actor.userId,
                bound_actor_epoch: epoch,
                bound_operation: operation,
              },
              String(generation),
              undefined,
              operation === "stop" ? retain : undefined,
              undefined,
              retryAfter,
              backing,
            );
            return undefined;
          });
          if (result === undefined) {
            if (scope) throw new DockerMachinePending("unknown");
            throw new Error("Docker Machine stop outcome is unknown.");
          }
          return result;
        },
      } satisfies Pick<Machine, "stop" | "observe">;
    },
    // WARNING: Fence new creates and cancel the mailbox under the same sandbox lock before detaching.
    async durableCreateEvidence(tx: Sql, sandboxId: string, generation: string) {
      const journal = await durableCreateJournal(tx, sandboxId);
      if (journal?.row.machineGeneration !== generation || journal.row.status === "deleted")
        return "uncertain" as const;
      const receipt = journal.create;
      if (!receipt) return "undispatched" as const;
      if (!receipt.durablePickedUp && receipt.cancelled_at && !receipt.result_machine_id)
        return "undispatched" as const;
      if (
        receipt.durablePickedUp &&
        receipt.outcome === "completed" &&
        !receipt.cancelled_at &&
        receipt.result_machine_id
      )
        return { machineId: receipt.result_machine_id };
      return "uncertain" as const;
    },
    reconcileDurableCreate,
    reconcilePendingStop(
      job: RunnerJob,
      intent: Extract<DurableDockerStop, { pendingCreate: unknown }>,
      canDispatch: (tx: Sql) => Promise<boolean>,
    ) {
      const sandboxId = job.sandbox_id ?? deny();
      return withJobLease(
        sql,
        job,
        async (tx) => {
          const journal = (await durableCreateJournal(tx, sandboxId)) ?? deny();
          if (job.kind !== "stop" || !(await matchesPendingStop(tx, journal, job.generation, intent))) deny();
          return reconcileCreateReceipt(tx, journal, canDispatch);
        },
        async (tx) => {
          await lockDockerActor(tx, sandboxId);
          await tx.query("select id from public.docker_hosts where id=$1 for update", [intent.hostId]);
        },
      );
    },
    async submitMachineCreate(actor: Actor, request: Parameters<Machine["create"]>[0], scope?: MachineHost) {
      const { sandboxId, generation, source, computeTtlSeconds, signal } = request;
      signal?.throwIfAborted();
      return transaction<MachineCreateResult>(async (tx) => {
        if (!Number.isSafeInteger(generation) || generation < 1 || request.size !== null) deny();
        const { host, row } = await lockSandboxAdmission(tx, actor, sandboxId, "create", scope);
        if (
          String(row.lifecycle_generation) !== String(generation) ||
          !(await matchesMachineCreateGeneration(tx, row, row.docker_generation))
        )
          deny();
        const epoch = await permission(tx, actor, row, "create");
        const requestId = row.docker_generation;
        const existing = (
          await tx.query<StoredJob>(
            `select * from public.docker_host_jobs where bound_sandbox_id=$1 and bound_operation='create'`,
            [sandboxId],
          )
        ).rows[0];
        if (existing && existing.request_id !== requestId) deny();
        if (!existing) {
          await fenceFreshStartup(tx, row);
          await refuseDraining(tx, host.id);
          await state(tx, row, "create");
          if (scope?.canDispatch && !(await scope.canDispatch(tx, epoch))) deny();
        }
        const allocation = await machine(tx, row, "create");
        if (
          allocation.ttlSeconds !== computeTtlSeconds ||
          (allocation.snapshot
            ? source.kind !== "snapshot" || source.ref !== allocation.snapshot.id
            : source.kind !== "image" || source.ref !== allocation.image)
        )
          deny();
        signal?.throwIfAborted();
        await insert(
          tx,
          host.id,
          { operation: "create", requestId, request: allocation },
          {
            bound_sandbox_id: sandboxId,
            bound_actor_id: actor.userId,
            bound_actor_epoch: epoch,
            bound_operation: "create",
          },
        );
        if (!existing && scope?.startup) await prepareStartup(tx, scope.startup);
        if (!existing || existing.outcome === null) return { kind: "pending" };
        if (existing.cancelled_at !== null || existing.outcome !== "completed" || !existing.result_machine_id)
          return { kind: "unknown" };
        return { kind: "completed", machine: { sandboxId, generation, machineId: existing.result_machine_id } };
      });
    },
    async resumeMachineTarget(actor: Actor, claim: RestoreClaim) {
      return transaction(async (tx) => {
        const { host, row } = await lockSandboxAdmission(tx, actor, claim.sandbox_id ?? deny(), "restore");
        if (String(row.lifecycle_generation) !== claim.generation) deny();
        await requireRestoreRunner(tx, claim.id, row, claim.lease_epoch);
        const target = await createDockerMachineGenerationBindings(tx, {
          hostId: host.id,
          installationId: row.docker_installation_id,
        }).lookup({ sandboxId: row.id, generation: Number(claim.generation) });
        const receipt = target ? await machineJob(tx, row, target, "restore") : undefined;
        const saved = receipt && (await readStoredJob(receipt));
        const prior =
          saved?.runnerJobId === claim.id && saved.job.operation === "restore" ? saved.job.predecessor : undefined;
        const source = prior?.request.generation ?? row.docker_generation;
        const machineId = prior?.machineId ?? (await allocationReceipt(tx, row));
        const binding = (
          await tx.query<{ generation: string }>(
            `select machine_generation::text as generation from public.docker_machine_bindings
             where sandbox_id=$1 and host_id=$2 and installation_id=$3 and daemon_generation=$4`,
            [row.id, host.id, row.docker_installation_id, source],
          )
        ).rows[0];
        if (!binding || !machineId || BigInt(binding.generation) >= BigInt(row.lifecycle_generation)) deny();
        return {
          hostId: host.id,
          installationId: row.docker_installation_id,
          queued: Boolean(receipt),
          ttl: row.effective_ttl_seconds,
          expiresAt: new Date(row.expires_at).getTime(),
          predecessor: {
            kind: "container" as const,
            sandboxId: row.id,
            generation: Number(binding.generation),
            ref: machineId,
          },
        };
      });
    },
    async attachMachineRestore(
      actor: Actor,
      claim: RestoreClaim,
      intent?: { scope: MachineHost; request: Parameters<Machine["resume"]>[0] },
    ) {
      const result = await transaction(async (tx) => {
        const { host, row } = await lockSandboxAdmission(
          tx,
          actor,
          claim.sandbox_id ?? deny(),
          "restore",
          intent?.scope,
        );
        const generation = Number(claim.generation);
        if (
          !Number.isSafeInteger(generation) ||
          generation < 1 ||
          String(row.lifecycle_generation) !== claim.generation
        )
          deny();
        const bindings = createDockerMachineGenerationBindings(tx, {
          hostId: host.id,
          installationId: row.docker_installation_id,
        });
        await requireRestoreRunner(tx, claim.id, row, claim.lease_epoch);
        const incarnation = { sandboxId: row.id, generation };
        const requestId = intent ? await bindings.bind(incarnation) : ((await bindings.lookup(incarnation)) ?? deny());
        const receipt = (
          await tx.query<StoredJob>(
            `select * from public.docker_host_jobs
             where request_id=$1 and host_id=$2 and bound_sandbox_id=$3 and bound_operation='restore'`,
            [requestId, host.id, row.id],
          )
        ).rows[0];
        if (!receipt && intent) {
          const { request, scope } = intent;
          const predecessor = request.predecessor;
          if (
            request.sandboxId !== row.id ||
            request.generation !== generation ||
            request.size !== null ||
            request.computeTtlSeconds !== row.effective_ttl_seconds ||
            predecessor.sandboxId !== row.id ||
            predecessor.generation >= generation ||
            predecessor.kind !== "container" ||
            (await bindings.lookup(predecessor)) !== row.docker_generation ||
            (await allocationReceipt(tx, row)) !== predecessor.ref
          )
            deny();
          const epoch = await permission(tx, actor, row, "restore");
          await fenceFreshStartup(tx, row);
          await requireRestoreRunner(tx, claim.id, row);
          await refuseDraining(tx, host.id);
          await admitDockerCapacity(tx, host.id);
          if (scope.canDispatch && !(await scope.canDispatch(tx, epoch))) deny();
          const source = await machine(tx, row, "restore");
          request.signal?.throwIfAborted();
          await enqueueRestore(
            tx,
            row,
            {
              operation: "restore",
              requestId,
              request: {
                ...source,
                generation: requestId,
                ttlSeconds: request.computeTtlSeconds,
                expiresAt: new Date(row.expires_at).getTime(),
              },
              predecessor: { request: source, machineId: predecessor.ref },
            },
            {
              bound_sandbox_id: row.id,
              bound_actor_id: actor.userId,
              bound_actor_epoch: epoch,
              bound_operation: "restore",
            },
            claim.id,
          );
          if (scope.startup) await prepareStartup(tx, scope.startup);
          return "pending" as const;
        }
        if (!receipt || receipt.cancelled_at !== null) deny();
        const { job, runnerJobId } = await readStoredJob(receipt, row.lifecycle_generation);
        if (
          job.operation !== "restore" ||
          job.request.generation !== requestId ||
          runnerJobId !== claim.id ||
          receipt.bound_actor_id !== actor.userId ||
          receipt.bound_actor_epoch == null
        )
          deny();
        await permission(tx, actor, row, "restore", receipt.bound_actor_epoch);
        await refuseDraining(tx, host.id);
        await requireRestoreBindings(tx, row, job);
        if (intent) {
          const { request } = intent;
          const source = await bindings.lookup(request.predecessor);
          if (
            request.sandboxId !== row.id ||
            request.generation !== generation ||
            request.size !== null ||
            request.computeTtlSeconds !== job.request.ttlSeconds ||
            request.predecessor.sandboxId !== row.id ||
            request.predecessor.kind !== "container" ||
            request.predecessor.ref !== job.predecessor.machineId ||
            source !== job.predecessor.request.generation
          )
            deny();
          if (intent.scope.canDispatch && !(await intent.scope.canDispatch(tx, String(receipt.bound_actor_epoch))))
            deny();
          request.signal?.throwIfAborted();
        }
        if (intent && receipt.outcome === null) return "pending" as const;
        if (intent && receipt.outcome === "completed" && !receipt.result_machine_id)
          throw new DockerMachinePending("unknown");
        if (receipt.outcome !== "completed" || !receipt.result_machine_id) deny();
        const enrolled = await runtimeEnrolled(tx, row, true);
        const bootstrap =
          enrolled && (await machineJob(tx, row, dockerMachineJobId(requestId, "bootstrap"), "bootstrap"));
        const placement = await attachDockerRestorePlacement(tx, claim, {
          hostId: host.id,
          installationId: row.docker_installation_id,
          predecessor: job.predecessor.request.generation,
          replacement: requestId,
          enrolled: Boolean(bootstrap && bootstrap.outcome === "completed" && !bootstrap.cancelled_at),
        });
        if (!placement) deny();
        if (enrolled) await publishRuntimeReadiness(tx, row.id, String(row.lifecycle_generation), "bootstrap");
        return {
          sandboxId: row.id,
          generation,
          machineId: receipt.result_machine_id,
        } satisfies MachineIdentity;
      });
      if (result === "pending") throw new DockerMachinePending("pending");
      return result;
    },
    enqueueCleanup(
      actor: Actor,
      sandboxId: string,
      selection: { operation: MachineCleanupOperation; requestId?: string | undefined },
      authorizeDelete?: (tx: Sql) => Promise<void>,
    ) {
      return transaction(async (tx) => {
        const { operation } = selection;
        if (!isCleanupOperation(operation)) deny();
        if (operation === "delete")
          await tx.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
            `docker-cleanup:${sandboxId}:delete`,
          ]);
        const admission = await lockSandboxAdmission(tx, actor, sandboxId, operation);
        const { host } = admission;
        let { row } = admission;
        if (operation === "delete") {
          await authorizeDelete?.(tx);
          if (await reconcileRestoreStop(tx, row)) row = await sandbox(tx, sandboxId, host, row.docker_installation_id);
        }
        const epoch = await permission(tx, actor, row, operation);
        if (row.durable_actor_id) {
          const target = (await dockerBacking(tx, sandboxId, row.lifecycle_generation, true)) ?? deny();
          if (target.removed) {
            if (operation === "delete") {
              const journal = await durableCreateJournal(tx, sandboxId, true);
              const receipt =
                journal?.row.fenced &&
                journal.create?.durablePickedUp &&
                (await publicRemovalReceipt(tx, journal.row, journal.create));
              if (!receipt) throw new VaultError("conflict", "Docker sandbox removal is unconfirmed.");
              const result = await recordDockerCleanupReceipt(tx, sandboxId, Number(target.lifecycle), operation);
              if (result.kind !== "applied") deny();
              return { requestId: receipt.request_id };
            }
            const receipt = await machineCleanupReceipt(tx, row, "delete");
            if (receipt?.outcome !== "completed" || receipt.cancelled_at) deny();
            return { requestId: receipt.request_id };
          }
          if (authorizeDelete) deny();
          return { requestId: (await enqueueBackingStop(tx, stopJobs, target, "manual")) ?? deny() };
        }
        let requestId = selection.requestId;
        if (operation === "delete") {
          const {
            rows: [pending],
          } = await tx.query<{ request_id: string; bound_actor_id: string }>(
            `select request_id,bound_actor_id from public.docker_host_jobs where bound_sandbox_id=$1
             and bound_operation='delete' and outcome is null order by position limit 1`,
            [sandboxId],
          );
          if (pending) {
            if (!authorizeDelete) return { requestId: pending.request_id };
            if (pending.bound_actor_id !== actor.userId || (requestId && requestId !== pending.request_id))
              throw new VaultError("conflict", "Docker sandbox cleanup is pending. Retry the same request.");
            requestId = pending.request_id;
          }
        }
        requestId ??= randomUUID();
        id(requestId);
        const known =
          (await tx.query("select 1 from public.docker_host_jobs where request_id=$1", [requestId])).rows.length > 0;
        if (!known) await state(tx, row, operation);
        if (!known && host.draining && operation === "stop" && ["starting", "ready", "running"].includes(row.status)) {
          requireGenerationHeadroom(row.lifecycle_generation, 2);
          const result = await transitionSandbox(tx, {
            sandboxId,
            expectedGeneration: row.lifecycle_generation,
            fromStates: ["starting", "ready", "running"],
            toState: "stopping",
            actor: "owner",
            code: "docker_stop_admitted",
            effects: [],
          });
          if (result.kind === "conflict") deny();
        }
        return writeBoundCleanup(tx, row, operation, requestId, actor.userId, epoch);
      });
    },
    async unregister(hostToken: string, installationId: string): Promise<boolean> {
      const drain = await transaction(async (tx) => {
        id(installationId);
        const host = await reconcileHost(tx, hostToken, installationId);
        // WARNING: Admission takes this host lock. Locking actors here would reverse the wake's lock order.
        const pinned = await tx.query(
          `select 1 from public.durable_agents a
           where a.docker_host_id=$1 and a.docker_installation_id=$2 and a.org_id=$3
             and (a.status<>'archived' or a.active_sandbox_id is not null or not exists (
               select 1 from public.jobs w where ${archiveWakeSql} and w.org_id=a.org_id and w.state='done'
             )) limit 1`,
          [host.id, installationId, host.org_id],
        );
        if (pinned.rows.length) throw new DockerHostPinned();
        const members = await tx.query("select 1 from public.members where org_id=$1 and user_id=$2", [
          host.org_id,
          host.owner_id,
        ]);
        // A retried uninstall continues the same drain; the flag fences admission until the
        // uninstall completes, with no deadline that could re-admit work while cleanup is queued.
        await tx.query(`update public.docker_hosts set draining_at=now() where id=$1`, [host.id]);
        await tx.query(
          `update public.docker_host_jobs set outcome='failed',completed_at=now(),cancelled_at=now()
           where host_id=$1 and outcome is null and bound_operation in ('deletePhysical','restore')`,
          [host.id],
        );
        // WARNING: Archived backings outlive their receipts. Never enqueue ordinary stops for that history.
        const retained = await tx.query<{ id: string; status: string }>(
          `select s.id,s.status from public.sandboxes s where s.docker_host_id=$1 and s.status<>'deleted'
           and not exists (
             select 1 from public.durable_agent_sandboxes d
             join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id
             where d.sandbox_id=s.id and d.org_id=s.org_id and a.owner_id=s.owner_id and d.generation<=a.generation
               and a.docker_host_id=s.docker_host_id and a.docker_installation_id=s.docker_installation_id
               and a.docker_installation_id=$2
           ) order by s.id`,
          [host.id, installationId],
        );
        // Retirement must not wait forever on launch work that can no longer be
        // dispatched. This is cancellation, never evidence of physical cleanup.
        const active = await tx.query("select 1 from public.docker_hosts where id=$1 and revoked_at is null", [
          host.id,
        ]);
        if (!members.rows.length || !active.rows.length) {
          await retireUndispatchable(tx, host.id, {
            sandbox: DOCKER_LAUNCH_FAILURE_MESSAGES.hostUnavailable,
            snapshot: DOCKER_SNAPSHOT_FAILURE_MESSAGES.retired,
          });
        }
        const pending = await tx.query(
          `select 1 from public.docker_host_jobs where host_id=$1 and outcome is null
           union all
           select 1 from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
            where s.docker_host_id=$1 and j.kind='stop' and j.state in ('queued','leased') limit 1`,
          [host.id],
        );
        if (!retained.rows.length && !pending.rows.length) {
          // The uninstall completed: retire the host and end the drain in the same transaction, so its snapshots
          // report the revoked state instead of asking the user to retry an uninstall that already finished.
          await tx.query(
            `update public.docker_hosts set revoked_at=now(),registration_hash=null,draining_at=null where id=$1`,
            [host.id],
          );
          return null;
        }
        return { host, rows: pending.rows.length || !members.rows.length ? [] : retained.rows };
      });
      if (drain === null) return true;
      // Reuse normal bound cleanup admission and physical ACK reconciliation, never
      // fabricate a deleted state from server intent or delete unlabelled resources.
      for (const row of drain.rows) {
        const operation = ["stopped", "failed"].includes(row.status) ? "delete" : "stop";
        const hex = createHash("sha256").update(`uninstall:${installationId}:${row.id}:${operation}`).digest("hex");
        const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
        await store.enqueueCleanup({ userId: drain.host.owner_id, orgId: drain.host.org_id }, row.id, {
          operation,
          requestId,
        });
      }
      return false;
    },
    async pollHost(
      hostToken: string,
      installationId: string,
      version?: string,
      skipSnapshots = false,
      resources?: DockerHostResources,
      resourcePolicyVersion?: 1,
      diskFreeBytes?: number | null,
      stoppedSandboxBytes?: number | null,
      /** Request IDs the daemon reports as still executing (#2561). */
      running: readonly string[] = [],
      protocol?: number | null,
      supportsPhysicalDelete = false,
      supportsRestore = false,
      preferStartup = false,
      supportsMachineBootstrap = false,
      supportsRestoreRecovery?: boolean,
      details?: {
        createBootstrap?: boolean;
        supportsDurableVolume?: boolean;
        heldRetry?: boolean;
        retention?: RetentionReport | undefined;
        offer?: { target: string; report: UpdateReport } | undefined;
        onHost?: ((hostId: string) => void) | undefined;
        deferIdleResponse?: boolean;
      },
    ) {
      const durable = details?.supportsDurableVolume === true;
      // When the daemon fills its exclusion window, more archives may still lack local removal proof.
      const priority = preferStartup
        ? `case when j.bound_operation in ('create','bootstrap') then 0
                when j.bound_operation='deleteDurableVolume' then 2 else 1 end,${dispatchPriority}`
        : dispatchPriority;
      async function pickup(
        tx: Sql,
        host: Host & { supports_durable_volume: boolean },
        hint: StoredJob | undefined,
        startup: StartupPreparation | undefined,
        blocked: string[],
      ) {
        const supportsVolume = durable && (!details?.heldRetry || host.supports_durable_volume);
        await tx.query(
          `update public.docker_hosts set last_seen_at=now(),daemon_version=$2,resource_policy_version=$3,available_cpus=$10,available_memory_bytes=$11,disk_free_bytes=$4,stopped_sandbox_bytes=$5,daemon_protocol=coalesce($6::integer,daemon_protocol),
             restore_recovery_supported=coalesce($7::boolean,restore_recovery_supported),
             machine_cpus=coalesce($8::double precision,machine_cpus),machine_memory_bytes=coalesce($9::bigint,machine_memory_bytes)
             where id=$1`,
          [
            host.id,
            version ?? null,
            resourcePolicyVersion ?? null,
            diskFreeBytes ?? null,
            stoppedSandboxBytes ?? null,
            protocol ?? null,
            supportsRestoreRecovery ?? null,
            resources?.cpus ?? null,
            resources?.memoryBytes ?? null,
            resources?.availableCpus ?? null,
            resources?.availableMemoryBytes ?? null,
          ],
        );
        await tx.query(
          "update public.docker_snapshots set status='failed',image_id=null,failure_reason=$2 where host_id=$1 and status='building' and build_expires_at<=now()",
          [host.id, DOCKER_SNAPSHOT_FAILURE_MESSAGES.expired],
        );
        await tx.query(
          "update public.docker_host_jobs j set outcome='failed',completed_at=now() from public.docker_snapshots s where j.snapshot_id=s.id and j.host_id=$1 and j.outcome is null and s.status='failed'",
          [host.id],
        );
        // Older servers acknowledged failed startup without terminalizing the
        // logical row. Reconcile that saved fact without replaying the machine.
        const histories = (
          await tx.query<StoredJob>(
            `select j.* from public.docker_host_jobs j join public.sandboxes s on s.id=j.bound_sandbox_id
             where j.host_id=$1 and j.outcome='failed' and j.bound_operation in ('create','bootstrap')
             and s.provider='docker' and s.docker_host_id=$1 and s.docker_installation_id=$2
             and s.status in ('starting','ready','running') order by j.position`,
            [host.id, installationId],
          )
        ).rows;
        for (const historical of histories) {
          let verified: Sandbox | undefined;
          try {
            verified = await boundMachine(tx, historical, host, installationId);
          } catch {
            // Corrupt history is not authority and must not starve later
            // valid facts or ordinary pending work.
          }
          if (verified && (await startupFailed(tx, verified, historical))) break;
        }
        const row = (
          await tx.query<StoredJob>(
            `select j.*
            from public.docker_host_jobs j where j.host_id=$1 and j.outcome is null and not (j.request_id=any($8::uuid[]))
            and (not $2::boolean or j.snapshot_id is null) and ${notRunning(3)} and ${eligibleJob(4, 5, 6, 7)} order by ${priority} limit 1`,
            [
              host.id,
              skipSnapshots,
              running,
              supportsPhysicalDelete,
              supportsRestore,
              supportsMachineBootstrap,
              supportsVolume,
              blocked,
            ],
          )
        ).rows[0];
        if (!row || row.request_id !== hint?.request_id) return null;
        if (row.bound_operation === "deleteDurableVolume") {
          if (!supportsVolume || !row.bound_sandbox_id || row.bound_sandbox_id !== hint.bound_sandbox_id) return null;
          const archive = await archiveDelivery(tx, row, host);
          if (!archive) return null;
          if (archive.pickup)
            await tx.query("update public.docker_host_jobs set input_enc=$2 where request_id=$1", [
              row.request_id,
              await encryptSecret(archive.pickup, key),
            ]);
          return { job: archive.job };
        }
        if (!["stop", "delete"].includes(row.bound_operation ?? "")) {
          const policyRow = (
            await tx.query<DockerPolicyRow>(
              "select machine_cpus,machine_memory_bytes,sandbox_cpus,sandbox_memory_bytes,max_sandboxes,available_cpus,available_memory_bytes from public.docker_hosts where id=$1",
              [host.id],
            )
          ).rows[0]!;
          try {
            const policy = hostResourcePolicy(policyRow);
            if (policy?.mode === "manual" && resourcePolicyVersion !== 1) return null;
          } catch (error) {
            if (error instanceof DockerLimitsRefused) return null;
            throw error;
          }
        }
        if (row.snapshot_id) {
          try {
            const job = await readJob(row);
            if (job.operation !== "buildSnapshot") deny();
            await authorizeSnapshotBuild(tx, host.id, installationId, job);
          } catch (error) {
            // A drain is a state refusal, not lost authorization: persist the uninstall reason the user can act on.
            const draining = error instanceof DockerHostDraining;
            if (
              !draining &&
              !(error instanceof DockerHostDenied) &&
              !(error instanceof VaultError && error.code === "forbidden")
            )
              throw error;
            await tx.query(
              "update public.docker_snapshots set status='failed',image_id=null,failure_reason=$2 where id=$1 and status='building'",
              [
                row.snapshot_id,
                draining ? DOCKER_SNAPSHOT_FAILURE_MESSAGES.draining : DOCKER_SNAPSHOT_FAILURE_MESSAGES.authorization,
              ],
            );
            await tx.query(
              "update public.docker_host_jobs set outcome='failed',completed_at=now() where request_id=$1 and outcome is null",
              [row.request_id],
            );
            return null;
          }
        }
        let verified: Sandbox | undefined;
        if (row.bound_sandbox_id) {
          let supersededPlacement = false;
          try {
            if (row.bound_operation === "restore") {
              if (!supportsRestore) return null;
              const restore = await admitRestore(tx, row, host, installationId, true);
              const logical = await sandbox(tx, restore.request.sandboxId, host, installationId);
              return deliverAllocation(tx, row, logical, restore, startup);
            }
            const logical = generationFenced(row.bound_operation)
              ? await boundMachine(tx, row, host, installationId)
              : await currentOrSupersededMachine(tx, row, host, installationId);
            if (
              !logical ||
              (row.bound_operation === "create" && !(await matchesMachineCreateGeneration(tx, logical, row.request_id)))
            ) {
              supersededPlacement = true;
              deny();
            }
            verified = logical;
            const actor = { userId: row.bound_actor_id ?? deny(), orgId: host.org_id };
            const delivered = isCleanupOperation(row.bound_operation) ? await readStoredJob(row) : undefined;
            const durableId = delivered?.durableId;
            const compensation = delivered && (await compensatingDelete(tx, row, delivered));
            if (compensation && !(await currentPartialDelete(tx, row))) return null;
            // WARNING: After authenticated cleanup only the exact existing compensation can be replayed.
            if (durableId && !delivered?.partialCreateGeneration && !(compensation && logical.status === "deleted")) {
              const backing = await cleanupTarget(tx, logical.id, logical.lifecycle_generation, actor, durableId);
              if (backing.actorEpoch !== String(row.bound_actor_epoch)) deny();
            } else if (!durableId)
              await permission(tx, actor, logical, row.bound_operation ?? deny(), row.bound_actor_epoch);
            if (delivered?.machineCleanup) {
              if (
                (!compensation && delivered.lifecycleGeneration !== (await currentMachineCleanup(tx, logical))) ||
                (await supersededLifecycle(tx, row))
              ) {
                supersededPlacement = true;
                deny();
              }
            } else if (row.bound_operation !== "deletePhysical" || !(await readStoredJob(row)).machinePhysicalDelete)
              await state(tx, logical, row.bound_operation ?? deny());
            if (row.bound_operation !== "deletePhysical") await machine(tx, logical, row.bound_operation ?? deny());
            if (
              !logical.durable_actor_id &&
              logical.status === "starting" &&
              (row.bound_operation === "create" || row.bound_operation === "bootstrap") &&
              !(await dockerPickupAllowed(tx, logical.id))
            )
              return null;
            // Create pickup belongs to activation 1. Resume timing comes from its durable host claim.
            if (row.bound_operation === "create" && !logical.durable_actor_id)
              await recordLaunchStageForActivation(tx, logical.id, 1, "provider_claimed");
          } catch (error) {
            // WARNING: Cancelling on expiry would erase an enrolment that the launch worker can still verify.
            if (error instanceof DockerLaunchExhausted) return null;
            if (!(error instanceof DockerHostDenied)) throw error;
            if (verified) {
              const failed = await startupFailed(tx, verified, row);
              if (
                !failed &&
                verified.durable_actor_id &&
                (row.bound_operation === "create" || row.bound_operation === "bootstrap")
              )
                await expireDurableDockerLaunch(tx, verified.id, String(verified.lifecycle_generation));
            }
            await tx.query(
              `update public.docker_host_jobs set outcome='failed',completed_at=now(),
               cancelled_at=case when $2 or bound_operation in ('stop','deletePhysical','restore') then now() else cancelled_at end
               where request_id=$1 and outcome is null`,
              [row.request_id, supersededPlacement || !!verified?.durable_actor_id],
            );
            return null;
          }
        }
        const { job, durablePickedUp, pickup } = await readStoredJob(row);
        if (job.request.durableVolume && (!supportsVolume || !verified)) return null;
        if ((job.operation === "deletePhysical" && !supportsPhysicalDelete) || job.operation === "restore") return null;
        if (job.operation === "create" || job.operation === "bootstrap") {
          const eligible = await tx.query(
            `select 1 from public.docker_host_jobs j where j.request_id=$1 and j.outcome is null and ${eligibleMachineLaunch(2, true)} for update`,
            [job.requestId, supportsMachineBootstrap],
          );
          if (!eligible.rows.length) return null;
        }
        if ((job.operation === "create" && job.request.durableVolume) || pickup) {
          if (!durablePickedUp) {
            await tx.query("update public.docker_host_jobs set input_enc=$2 where request_id=$1", [
              row.request_id,
              await encryptSecret(pickup ?? pickedUpEnvelope(job), key),
            ]);
            // WARNING: After pruning, archive treats provider_claimed alone as evidence of possible delivery.
            if (job.operation === "create")
              await recordLaunchStageForActivation(tx, job.request.sandboxId, 1, "provider_claimed");
          }
          return { job };
        }
        return verified && job.operation === "create" ? deliverAllocation(tx, row, verified, job, startup) : { job };
      }
      const result = await transaction(async (tx) => {
        id(installationId);
        const credential = [hash(hostToken), installationId];
        const identified =
          (
            await tx.query<Host>(
              "select id,org_id,owner_id from public.docker_hosts where hash=$1 and installation_id=$2",
              credential,
            )
          ).rows[0] ?? deny();
        details?.onHost?.(identified.id);
        // Stop and delete normally precede queued startup and snapshot work.
        // Running jobs block their own sandbox and builds block other builds,
        // leaving unrelated work eligible so a slow launch does not delay the next (#2561).
        // Stop intent fences every later startup, so an absent-resource ACK cannot admit a queued create.
        // Peek before member/host locks: never acquire a late actor lock behind the host.
        const { hint, blocked } = await peekHostJob(
          tx,
          `(not $3::boolean or j.snapshot_id is null) and ${notRunning(4)} and ${eligibleJob(5, 6, 7, 8, details?.heldRetry)}
             and (j.bound_operation in ('stop','delete','deleteDurableVolume') or
               (h.revoked_at is null and exists(select 1 from public.members m where m.org_id=h.org_id and m.user_id=h.owner_id)))`,
          [
            hash(hostToken),
            installationId,
            skipSnapshots,
            running,
            supportsPhysicalDelete,
            supportsRestore,
            supportsMachineBootstrap,
            durable,
          ],
          priority,
        );
        if (
          hint?.bound_sandbox_id &&
          ["create", "bootstrap", "delete", "deleteDurableVolume"].includes(hint.bound_operation ?? "")
        )
          await lockDockerActor(tx, hint.bound_sandbox_id);
        const startup =
          details?.createBootstrap && hint && (hint.bound_operation === "create" || hint.bound_operation === "restore")
            ? (
                await tx.query<Parameters<typeof lockRuntimeAccount>[2] & { ciphertext: string | null }>(
                  `select w.outcome->>'docker_startup_enc' as ciphertext,
                    s.id,s.org_id as "orgId",s.harness,s.credential_id as "credentialId",s.credential_version as "credentialVersion"
                   from public.docker_machine_bindings b join public.jobs w on w.sandbox_id=b.sandbox_id
                   join public.sandboxes s on s.id=b.sandbox_id and s.owner_id=$4
                   where b.daemon_generation=$1 and b.host_id=$3 and w.generation=b.machine_generation and w.kind=$2
                     and not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=s.id)`,
                  [
                    hint.request_id,
                    hint.bound_operation === "restore" ? "resume" : "launch",
                    identified.id,
                    hint.bound_actor_id,
                  ],
                )
              ).rows[0]
            : undefined;
        // Membership -> credential -> host is the shared lock order.
        const members = await tx.query<{ user_id: string }>(
          "select user_id from public.members where org_id=$1 and user_id=any($2::uuid[]) order by user_id for " +
            (startup?.ciphertext ? "update" : "share"),
          [identified.org_id, [identified.owner_id, hint?.bound_actor_id ?? identified.owner_id]],
        );
        let prepared: StartupPreparation | undefined;
        if (
          startup?.ciphertext &&
          hint?.bound_actor_id &&
          members.rows.some((m) => m.user_id === hint.bound_actor_id)
        ) {
          const candidate: StartupPreparation | undefined = await decryptSecret(
            Buffer.from(startup.ciphertext, "hex"),
            key,
          )
            .then(JSON.parse)
            .catch(() => undefined);
          if (
            candidate &&
            candidate.credentialId === startup.credentialId &&
            candidate.credentialVersion === startup.credentialVersion
          ) {
            try {
              const actor = { userId: hint.bound_actor_id };
              const allowBorrow = hint.bound_operation === "restore";
              await lockRuntimeAccount(tx, actor, startup, "Pinned account unavailable.", undefined, allowBorrow);
              prepared = candidate;
            } catch (error) {
              if (!(error instanceof VaultError)) throw error;
            }
          }
        }
        const host =
          (
            await tx.query<Host & { revoked_at: unknown; supports_durable_volume: boolean }>(
              "select id,org_id,owner_id,revoked_at,supports_durable_volume from public.docker_hosts where hash=$1 and installation_id=$2 and id=$3 for update",
              [...credential, identified.id],
            )
          ).rows[0] ?? deny();
        const active = host.revoked_at === null && members.rows.some(({ user_id }) => user_id === host.owner_id);
        if ((active || !durable) && !details?.heldRetry && host.supports_durable_volume !== durable) {
          await tx.query("update public.docker_hosts set supports_durable_volume=$2 where id=$1", [host.id, durable]);
          host.supports_durable_volume = durable;
        }
        // A revoked host or a removed owner can no longer pick up new startup work.
        // Retire jobs under the host lock, keeping stop/delete dispatchable for
        // retained credentials and preserving already delivered restore recovery.
        if (!active)
          await retireUndispatchable(tx, host.id, {
            sandbox: DOCKER_LAUNCH_FAILURE_MESSAGES.hostUnavailable,
            snapshot: DOCKER_SNAPSHOT_FAILURE_MESSAGES.retired,
          });
        const canDispatch =
          active ||
          (hint?.bound_sandbox_id && ["stop", "delete", "deleteDurableVolume"].includes(hint.bound_operation ?? ""));
        const retention = details
          ? await retentionForHost(tx, host, details.retention)
          : { hostId: host.id, retentionSeconds: undefined };
        const delivery = canDispatch ? await pickup(tx, host, hint, prepared, blocked) : null;
        const job = delivery?.job ?? null;
        const restoreRecovery =
          details && supportsRestoreRecovery
            ? await restoreRecoveryForHost(tx, host, installationId, running)
            : undefined;
        // Deny outside the transaction so retirement of undispatchable jobs commits.
        if (!canDispatch && !restoreRecovery) return null;
        const respond = details && (!details.deferIdleResponse || job || restoreRecovery);
        const pendingStarts = respond ? await pendingStartsForHost(tx, host, installationId, supportsRestore) : [];
        const limits = respond && resourcePolicyVersion === 1 ? await limitsForHost(tx, host) : undefined;
        const offer =
          respond && active && details.offer
            ? await updateOffer(tx, host, details.offer.target, details.offer.report)
            : {};
        return {
          ...retention,
          job,
          ...(delivery?.allocationBootstrap && { allocationBootstrap: delivery.allocationBootstrap }),
          restoreRecovery,
          pendingStarts,
          limits,
          offer,
        };
      });
      return result ?? deny();
    },
    cleaned(
      hostToken: string,
      installationId: string,
      result: { requestId: string; cleanupReason?: "retention_elapsed" | "disk_pressure" },
    ) {
      return transaction(async (tx) => {
        exact(result, ["requestId", ...(result.cleanupReason === undefined ? [] : ["cleanupReason"])]);
        if (
          result.cleanupReason !== undefined &&
          !["retention_elapsed", "disk_pressure"].includes(result.cleanupReason)
        )
          deny();
        id(result.requestId);
        await lockResultActor(tx, hostToken, installationId, result.requestId);
        const host = await reconcileHost(tx, hostToken, installationId);
        await heartbeat(tx, host.id);
        const job =
          (
            await tx.query<StoredJob>("select * from public.docker_host_jobs where host_id=$1 and request_id=$2", [
              host.id,
              result.requestId,
            ])
          ).rows[0] ?? deny();
        if (
          !job.bound_sandbox_id ||
          job.bound_operation === "buildSnapshot" ||
          job.bound_operation === "deletePhysical"
        )
          deny();
        let logical: Sandbox | undefined;
        if (job.bound_operation === "restore") {
          logical = await sandbox(tx, job.bound_sandbox_id, host, installationId);
          const { job: restore, lifecycleGeneration } = await readStoredJob(job);
          if (restore.operation !== "restore" || restore.request.generation !== job.request_id || !lifecycleGeneration)
            deny();
          if (!restoreCleanupGeneration(logical, lifecycleGeneration)) return;
          if (job.outcome !== "completed" || job.cancelled_at) deny();
          await requireRestoreBindings(tx, logical, restore, lifecycleGeneration);
          if (logical.docker_generation !== restore.request.generation) {
            if (logical.docker_generation !== restore.predecessor.request.generation) return;
            if (logical.status === "starting") deny();
            if (
              !job.result_machine_id ||
              !(await adoptDockerRestoreForCleanup(
                tx,
                logical.id,
                logical.lifecycle_generation,
                logical.docker_generation,
                restore.request.generation,
              ))
            )
              deny();
          }
        } else {
          logical = await currentOrSupersededMachine(tx, job, host, installationId);
          if (logical?.durable_actor_id) {
            const allocated = await allocationReceipt(tx, logical);
            if (!allocated && job.bound_operation !== "create") deny();
            if (job.bound_operation === "create" && (!allocated || (await hasPartialDelete(tx, logical)))) {
              const journal = await durableCreateJournal(tx, logical.id, logical.status === "deleted");
              if (!journal?.create?.durablePickedUp || !journal.row.attached) deny();
            }
          }
          if (
            !logical ||
            (job.bound_operation === "create" &&
              ["starting", "ready", "running"].includes(logical.status) &&
              !(await matchesMachineCreateGeneration(tx, logical, job.request_id)))
          )
            return;
        }
        // Status repeats across lifecycles; mailbox ordering identifies which
        // lifecycle owns this fact even after a later resume has stopped again.
        if (await supersededLifecycle(tx, job)) return;
        // Physical cleanup is an authenticated machine fact, not owner delete intent.
        const transition = await transitionSandbox(tx, {
          sandboxId: logical.id,
          expectedGeneration: logical.lifecycle_generation,
          fromStates: ["starting", "ready", "running", "stopping", "stopped", "failed", "deleted"],
          toState: "deleted",
          actor: "docker_host",
          code: result.cleanupReason ?? "retention_elapsed",
          effects: [],
        });
        if (transition.kind === "conflict") deny();
      });
    },
    async retainedOutputs(
      hostToken: string,
      installationId: string,
      requestId: string,
      body: ReadableStream<Uint8Array> | null,
      signal: AbortSignal,
    ): Promise<202 | 204> {
      function authorize(expectedGeneration?: string) {
        return transaction(async (tx) => {
          id(requestId);
          const restoreReceipt = (
            await tx.query<StoredJob & { placed_generation: string | null }>(
              `select j.*,s.docker_generation as placed_generation from public.docker_host_jobs j
               join public.docker_hosts h on h.id=j.host_id
               left join public.sandboxes s on s.id=j.bound_sandbox_id and s.docker_host_id=h.id
                 and s.docker_installation_id=h.installation_id and s.org_id=h.org_id
               where j.request_id=$1 and j.bound_operation='restore' and h.hash=$2 and h.installation_id=$3`,
              [requestId, hash(hostToken), installationId],
            )
          ).rows[0];
          if (restoreReceipt) {
            const restore = await readJob(restoreReceipt);
            if (restore.operation !== "restore" || restore.request.generation !== requestId) deny();
            if (restoreReceipt.placed_generation !== restore.request.generation) return;
          }
          const host = await authenticate(tx, hostToken, installationId);
          const job =
            (
              await tx.query<StoredJob>(
                `select * from public.docker_host_jobs where host_id=$1 and request_id=$2
               and bound_operation in ('create','bootstrap','restore') and bound_sandbox_id is not null`,
                [host.id, requestId],
              )
            ).rows[0] ?? deny();
          let logical: Sandbox | undefined;
          if (job.bound_operation === "restore") {
            logical = await sandbox(tx, job.bound_sandbox_id ?? deny(), host, installationId);
            const { job: restore, lifecycleGeneration } = await readStoredJob(job);
            if (restore.operation !== "restore" || restore.request.generation !== requestId || !lifecycleGeneration)
              deny();
            if (logical.docker_generation !== requestId) return;
            if (job.outcome !== "completed" || job.cancelled_at) deny();
            await requireRestoreBindings(tx, logical, restore, lifecycleGeneration);
          } else {
            logical = await currentOrSupersededMachine(tx, job, host, installationId);
            if (!logical) return;
          }
          if (await supersededLifecycle(tx, job, true)) return;
          const predicate = `id=$1 and not application_secret_tainted and ${DOCKER_RETAINED_OUTPUT_STOP}`;
          const row = (
            await tx.query<{ id: string; generation: string; provider_sandbox_id: string }>(
              `select id,lifecycle_generation::text as generation,provider_sandbox_id from public.sandboxes
               where ${predicate} and ($2::bigint is null or lifecycle_generation=$2::bigint)`,
              [logical.id, expectedGeneration ?? null],
            )
          ).rows[0];
          if (!row) return;
          const scan = expectedGeneration === undefined ? null : await recordDockerOutputUpload(tx, row.id);
          return { ...row, scan };
        });
      }
      const admitted = await authorize();
      if (!admitted) return 204;
      if (!body) return 202;
      const root = OUTPUT_DIRECTORY.slice(OUTPUT_DIRECTORY.lastIndexOf("/") + 1);
      const snapshot = await readOutputArchive(body, signal, { root });
      signal.throwIfAborted();
      // Claim after the entire copy is validated. A failed or truncated copy cannot supersede
      // an in-progress publication or modify the prior downloadable snapshot.
      const row = await authorize(admitted.generation);
      if (!row?.scan) return 204;
      await collectOutputTransfers(
        sql,
        {
          outputReadBytes: OUTPUT_MAX_READ_BYTES,
          listOutputEntries: async () => snapshot.entries,
          readOutputChunk: async ({ chunk: { entry, offset, length } }) =>
            snapshot.files.get(entry.name)?.subarray(offset, offset + (length ?? OUTPUT_MAX_READ_BYTES)) ?? null,
        },
        row.id,
        { sandboxId: row.provider_sandbox_id, signal },
        row.scan,
        key,
        { generation: row.generation, mode: "docker-retained" },
      );
      return 204;
    },
    async frozenExpiry(sandboxId: string, generation: string, requestId: string, settling: boolean) {
      if (!uuid.test(requestId)) return false;
      const { rows } = await sql.query<StoredJob & { org_id: string; installation_id: string; owner_id: string }>(
        `select j.*,h.org_id,h.installation_id,h.owner_id from public.sandboxes s
         join public.docker_hosts h on h.id=s.docker_host_id and h.org_id=s.org_id
           and h.installation_id=s.docker_installation_id
         join public.docker_host_jobs j on j.host_id=h.id and j.bound_sandbox_id=s.id
           and j.request_id=$3 and j.bound_operation in ('create','bootstrap') and j.bound_actor_id=s.owner_id
         join public.docker_host_jobs c on c.host_id=h.id and c.bound_sandbox_id=s.id
           and c.bound_operation='create' and c.bound_actor_id=s.owner_id and c.request_id<>s.docker_generation
         where s.id=$1 and s.lifecycle_generation=$2 and s.provider='docker'
           and not exists(select 1 from public.docker_machine_bindings b where b.sandbox_id=s.id)
         ${settling ? "for share of h,j,c nowait" : ""}`,
        [sandboxId, generation, requestId],
      );
      const [receipt] = rows;
      if (rows.length !== 1 || !receipt) return false;
      const row = await boundMachine(
        sql,
        receipt,
        { id: receipt.host_id, org_id: receipt.org_id, owner_id: receipt.owner_id },
        receipt.installation_id,
      );
      return (
        !row.durable_actor_id &&
        String(row.lifecycle_generation) === generation &&
        !(await supersededLifecycle(sql, receipt, true))
      );
    },
    expired(hostToken: string, installationId: string, result: { requestId: string }) {
      return transaction(async (tx) => {
        exact(result, ["requestId"]);
        id(result.requestId);
        const host = await reconcileHost(tx, hostToken, installationId);
        await heartbeat(tx, host.id);
        const job =
          (
            await tx.query<StoredJob>(`select * from public.docker_host_jobs where host_id=$1 and request_id=$2`, [
              host.id,
              result.requestId,
            ])
          ).rows[0] ?? deny();
        let logical: Sandbox | undefined;
        if (job.bound_operation === "restore") {
          logical = await sandbox(tx, job.bound_sandbox_id ?? deny(), host, installationId);
          const { job: restore, lifecycleGeneration } = await readStoredJob(job);
          if (restore.operation !== "restore" || restore.request.generation !== job.request_id || !lifecycleGeneration)
            deny();
          if (logical.status === "deleted") return;
          const attached = logical.docker_generation === restore.request.generation;
          if (!restoreCleanupGeneration(logical, lifecycleGeneration)) return;
          await requireRestoreBindings(tx, logical, restore, lifecycleGeneration);
          if (attached) {
            if (job.outcome !== "completed" || job.cancelled_at) deny();
          } else {
            if (logical.docker_generation !== restore.predecessor.request.generation) deny();
            if (job.outcome === "failed" && !job.cancelled_at) return;
            if (job.outcome !== "completed" || !job.result_machine_id || job.cancelled_at) return false;
            if (
              !(await adoptDockerRestoreForCleanup(
                tx,
                logical.id,
                logical.lifecycle_generation,
                logical.docker_generation,
                restore.request.generation,
              ))
            )
              deny();
          }
        } else {
          if (job.bound_operation !== "create" && job.bound_operation !== "bootstrap") deny();
          logical = await currentOrSupersededMachine(tx, job, host, installationId);
          if (!logical) return;
          if (
            job.bound_operation === "create" &&
            ["starting", "ready", "running"].includes(logical.status) &&
            !(await matchesMachineCreateGeneration(tx, logical, job.request_id))
          )
            return;
          if (logical.status === "deleted" || (await supersededLifecycle(tx, job, true))) return;
        }
        if (logical.durable_actor_id) {
          const target = await dockerBacking(tx, logical.id, logical.lifecycle_generation, true);
          if (!target || target.removed) return target?.removed ?? false;
          await enqueueBackingStop(tx, stopJobs, target, "expiry");
          return false;
        }
        if (
          logical.stopped_at != null &&
          logical.stop_requested_at != null &&
          (logical.status === "failed" ||
            ["expired", "agent_finished", "work_merged"].includes(logical.status_reason ?? ""))
        )
          return true;
        // A report is physical evidence. ACK only after the worker commits, so the daemon
        // keeps its expiry report and retained-output upload pending across server crashes.
        const jobs = createJobsStore(sql, key);
        const expiryAdvances = ["stopped", "failed"].includes(logical.status) ? 0 : 1;
        const { id: jobId, inserted } = await jobs.enqueueWithDisposition(
          "stop",
          logical.id,
          requireGenerationHeadroom(logical.lifecycle_generation, expiryAdvances),
          `expiry:${result.requestId}`,
          { expired: true, orgId: logical.org_id },
          { orgId: logical.org_id, maxAttempts: 8, deadline: new Date(Date.now() + 120_000) },
          tx,
        );
        if (inserted) await broadcastTransactionWake(tx, JOBS_WAKE);
        const {
          rows: [expiry],
        } = await tx.query<{ state: string }>("select state::text from public.jobs where id=$1", [jobId]);
        return expiry?.state === "done";
      });
    },
    complete(
      hostToken: string,
      installationId: string,
      result: {
        requestId: string;
        outcome: "completed" | "failed";
        reason?: DockerJobFailureReason;
        imageId?: string;
        machineId?: string;
        absentMachineId?: string;
        bootstrapOutcome?: "completed" | "failed";
        baselineVersion?: number;
        baselineTool?: SnapshotBaselineTool;
        missingRefIndex?: number;
        retained?: true;
        telemetry?: DockerHostResultTelemetry;
      },
    ) {
      return transaction(async (tx) => {
        exact(result, [
          "requestId",
          "outcome",
          ...(result.reason !== undefined ? ["reason"] : []),
          ...(result.imageId !== undefined ? ["imageId"] : []),
          ...(result.machineId !== undefined ? ["machineId"] : []),
          ...(result.absentMachineId !== undefined ? ["absentMachineId"] : []),
          ...(result.bootstrapOutcome !== undefined ? ["bootstrapOutcome"] : []),
          ...(result.baselineVersion !== undefined ? ["baselineVersion"] : []),
          ...(result.baselineTool !== undefined ? ["baselineTool"] : []),
          ...(result.missingRefIndex !== undefined ? ["missingRefIndex"] : []),
          ...(result.retained !== undefined ? ["retained"] : []),
          ...(result.telemetry !== undefined ? ["telemetry"] : []),
        ]);
        const startupReason = DOCKER_HOST_TELEMETRY_FAILURE_REASONS.find((reason) => reason === result.reason);
        if (
          result.reason !== undefined &&
          (!DOCKER_JOB_FAILURE_REASONS.includes(result.reason) ||
            (result.outcome !== "failed" && !(startupReason && result.bootstrapOutcome === "failed")))
        )
          deny();
        id(result.requestId);
        if (result.outcome !== "completed" && result.outcome !== "failed") deny();
        if (result.retained !== undefined && (result.retained !== true || result.outcome !== "failed")) deny();
        const peek = await lockResultActor(tx, hostToken, installationId, result.requestId);
        const host = peek?.bound_sandbox_id
          ? await reconcileHost(
              tx,
              hostToken,
              installationId,
              (peek.bound_operation === "stop" && result.retained) || result.bootstrapOutcome
                ? (peek.bound_actor_id ?? undefined)
                : undefined,
            )
          : await authenticate(
              tx,
              hostToken,
              installationId,
              peek?.snapshot_id ? (peek.bound_actor_id ?? undefined) : undefined,
            );
        await heartbeat(tx, host.id);
        const hint =
          (
            await tx.query<StoredJob>(`select * from public.docker_host_jobs where host_id=$1 and request_id=$2`, [
              host.id,
              result.requestId,
            ])
          ).rows[0] ?? deny();
        let logical: Sandbox | undefined;
        let restore: Awaited<ReturnType<typeof readStoredJob>> | undefined;
        let supersededPlacement = false;
        if (hint.bound_sandbox_id && hint.bound_operation !== "deleteDurableVolume") {
          if (generationFenced(hint.bound_operation)) restore = await readStoredJob(hint);
          else {
            logical = await currentOrSupersededMachine(tx, hint, host, installationId);
            supersededPlacement = logical === undefined;
          }
        }
        const jobs = await tx.query<StoredJob>(
          `select * from public.docker_host_jobs where host_id=$1 and request_id=$2 for update`,
          [host.id, result.requestId],
        );
        const job = jobs.rows[0] ?? deny();
        const operation = job.bound_operation;
        if (
          operation === "deleteDurableVolume" &&
          (result.retained ||
            peek?.bound_sandbox_id !== job.bound_sandbox_id ||
            !(await archiveDelivery(tx, job, host))?.durablePickedUp)
        )
          deny();
        if (operation === "create" && logical?.durable_actor_id) {
          const current =
            logical.status === "deleted"
              ? result.outcome === "completed" && (await confirmedCompensation(tx, logical.id))
              : await currentMachineCleanup(tx, logical);
          if (
            !(await readStoredJob(job)).durablePickedUp ||
            !current ||
            (result.outcome === "completed" && !result.machineId) ||
            result.bootstrapOutcome !== undefined
          )
            deny();
          if (
            result.outcome === "completed" &&
            job.outcome !== "completed" &&
            !(await markDockerVolumeInitialized(tx, logical.id, logical.durable_actor_id))
          )
            deny();
        }
        const allocation = operation === "create" || operation === "restore";
        const bootstrapOperation = operation === "bootstrap" || operation === "resume";
        const telemetry = result.telemetry;
        if (
          ((telemetry || startupReason) && (!job.bound_sandbox_id || !(allocation || bootstrapOperation))) ||
          ((telemetry?.imagePullMs !== undefined || telemetry?.createMs !== undefined) && !allocation) ||
          (telemetry?.startMs !== undefined && !(allocation || operation === "resume")) ||
          (telemetry?.bootstrapMs !== undefined && !(bootstrapOperation || result.bootstrapOutcome)) ||
          (telemetry?.containerState && result.outcome !== "failed" && result.bootstrapOutcome !== "failed") ||
          (result.reason === "bootstrap_failed" && !(bootstrapOperation || result.bootstrapOutcome === "failed"))
        )
          deny();
        const cleanup = isCleanupOperation(job.bound_operation);
        const delivery = cleanup ? await readStoredJob(job) : undefined;
        if (
          delivery &&
          (await compensatingDelete(tx, job, delivery)) &&
          (!logical ||
            (delivery.partialCreateGeneration && !delivery.durablePickedUp) ||
            !(await currentPartialDelete(tx, job)))
        )
          deny();
        const machineCleanup = delivery?.machineCleanup;
        if (
          result.machineId !== undefined &&
          (result.outcome !== "completed" ||
            typeof result.machineId !== "string" ||
            !/^[a-f0-9]{64}$/.test(result.machineId) ||
            !job.bound_sandbox_id ||
            (job.bound_operation !== "create" && job.bound_operation !== "restore" && job.bound_operation !== "stop"))
        )
          deny();
        if (result.absentMachineId !== undefined) {
          if (
            result.outcome !== "completed" ||
            result.machineId !== undefined ||
            !/^[a-f0-9]{64}$/.test(result.absentMachineId) ||
            job.bound_operation !== "stop" ||
            !job.bound_sandbox_id
          )
            deny();
          const { request } = await readJob(job);
          const allocatedId = await allocationReceipt(tx, {
            id: job.bound_sandbox_id,
            docker_host_id: host.id,
            docker_generation: request.generation,
          });
          if (allocatedId !== result.absentMachineId) deny();
        }
        if (job.bound_operation === "stop" && result.machineId !== undefined && logical) {
          const allocatedId = await allocationReceipt(tx, logical);
          if (allocatedId && allocatedId !== result.machineId) deny();
        }
        const bootstrap =
          (job.bound_operation === "create" || job.bound_operation === "restore") && job.bound_sandbox_id
            ? (
                await tx.query<StoredJob>(
                  `select * from public.docker_host_jobs where request_id=$1 and host_id=$2
             and bound_sandbox_id=$3 and bound_operation='bootstrap' for update`,
                  [dockerMachineJobId(job.request_id, "bootstrap"), host.id, job.bound_sandbox_id],
                )
              ).rows[0]
            : undefined;
        const generation = restore?.lifecycleGeneration ?? logical?.lifecycle_generation;
        const bootstrapped =
          result.bootstrapOutcome === "failed" &&
          bootstrap?.bound_sandbox_id &&
          (bootstrap.outcome === "completed" ||
            (generation &&
              (await runtimeEnrolled(
                tx,
                {
                  id: bootstrap.bound_sandbox_id,
                  lifecycle_generation: generation,
                  docker_host_id: host.id,
                },
                true,
              ))))
            ? "completed"
            : result.bootstrapOutcome;
        if (
          bootstrapped !== undefined &&
          (!bootstrap ||
            !result.machineId ||
            result.outcome !== "completed" ||
            (result.bootstrapOutcome !== "completed" && result.bootstrapOutcome !== "failed") ||
            (bootstrap.outcome && !bootstrap.cancelled_at && bootstrap.outcome !== bootstrapped))
        )
          deny();
        if (
          bootstrap &&
          bootstrap.outcome === null &&
          (bootstrapped || result.outcome === "failed" || job.cancelled_at)
        ) {
          await tx.query("update public.docker_host_jobs set outcome=$2,completed_at=now() where request_id=$1", [
            bootstrap.request_id,
            bootstrapped ?? "failed",
          ]);
        }
        // A cancelled job's server outcome is not a machine fact. The first host
        // receipt replaces it; after that, terminal facts are immutable.
        if (
          job.outcome !== null &&
          job.cancelled_at === null &&
          (job.outcome !== result.outcome ||
            (job.result_image_id ?? null) !== (result.imageId ?? null) ||
            (result.machineId !== undefined && job.result_machine_id !== result.machineId) ||
            (result.absentMachineId !== undefined && job.absent_machine_id !== result.absentMachineId))
        )
          deny();
        // A retired snapshot build is already failed and its build authorization is
        // gone. A matching failure is a harmless no-op; a completed receipt would
        // claim a publication that can never happen, so reject it.
        if (
          job.snapshot_id &&
          job.cancelled_at !== null &&
          (result.outcome !== "failed" || result.imageId !== undefined)
        )
          deny();
        if (result.reason === "snapshot_build_failed" && !job.snapshot_id) deny();
        if (
          result.baselineTool !== undefined &&
          (result.reason !== "snapshot_build_failed" || !isSnapshotBaselineTool(result.baselineTool))
        )
          deny();
        if (
          result.baselineVersion !== undefined &&
          (!job.snapshot_id ||
            result.outcome !== "completed" ||
            !Number.isSafeInteger(result.baselineVersion) ||
            result.baselineVersion < 1 ||
            result.baselineVersion > 2147483647)
        )
          deny();
        if (
          result.missingRefIndex !== undefined &&
          (!job.snapshot_id ||
            result.reason !== "snapshot_build_failed" ||
            result.baselineTool !== undefined ||
            !Number.isInteger(result.missingRefIndex) ||
            result.missingRefIndex < 1)
        )
          deny();
        if (job.snapshot_id) {
          const parsed = await readJob(job);
          if (
            parsed.operation !== "buildSnapshot" ||
            (result.outcome === "completed"
              ? !/^sha256:[0-9a-f]{64}$/.test(result.imageId ?? "")
              : result.imageId !== undefined)
          )
            deny();
          if (result.missingRefIndex !== undefined && result.missingRefIndex > parsed.build.config.repos.length) deny();
          if (job.outcome === null) {
            let eligible = false,
              draining = false,
              baselineMissing = false;
            if (result.outcome === "completed") {
              try {
                const snapshot = await authorizeSnapshotBuild(tx, host.id, installationId, parsed);
                baselineMissing = (result.baselineVersion ?? 0) < (snapshot.required_baseline_version ?? 0);
                eligible = !baselineMissing;
              } catch (error) {
                if (error instanceof DockerHostDraining) draining = true;
                else if (!(error instanceof VaultError && error.code === "forbidden")) throw error;
              }
            }
            await tx.query(
              "update public.docker_snapshots set status=$2,image_id=$3,failure_reason=$4,baseline_version=$5,baseline_failure_tool=$6,missing_ref_index=$7 where id=$1 and status='building'",
              [
                job.snapshot_id,
                eligible ? "ready" : "failed",
                eligible ? result.imageId : null,
                eligible
                  ? null
                  : draining
                    ? DOCKER_SNAPSHOT_FAILURE_MESSAGES.draining
                    : baselineMissing
                      ? DOCKER_SNAPSHOT_FAILURE_MESSAGES.baseline
                      : result.outcome === "completed"
                        ? DOCKER_SNAPSHOT_FAILURE_MESSAGES.authorization
                        : result.reason === "disk_full"
                          ? DOCKER_SNAPSHOT_FAILURE_MESSAGES.disk
                          : DOCKER_SNAPSHOT_FAILURE_MESSAGES.build,
                eligible ? (result.baselineVersion ?? null) : null,
                result.baselineTool ?? null,
                result.missingRefIndex ?? null,
              ],
            );
          }
        } else if (result.imageId !== undefined) deny();
        const failedStartup = result.outcome === "failed" || bootstrapped === "failed";
        const diagnostic =
          failedStartup && (startupReason || telemetry?.containerState)
            ? dockerStartupDiagnostic.parse({ ...telemetry?.containerState, reason: startupReason })
            : undefined;
        if (job.bound_operation === "restore") {
          const runnerJobId = restore?.runnerJobId;
          const newReceipt = job.outcome === null || job.cancelled_at != null || bootstrap?.outcome === null;
          if (runnerJobId && newReceipt && failedStartup)
            await recordDockerRestoreEvidence(tx, runnerJobId, {
              restoreFailure: result.reason ?? "restore_failed",
              ...(diagnostic && { dockerStartupDiagnostic: diagnostic }),
            });
          else if (runnerJobId && bootstrap && !bootstrap.cancelled_at && job.outcome === null && result.machineId) {
            const companion = await readJob(bootstrap);
            if (companion.operation !== "bootstrap") deny();
            const sealed = await encryptSecret(
              JSON.stringify({ ...companion.bootstrap, machineId: result.machineId }),
              key,
            );
            await recordResumeBootstrapTicket(tx, runnerJobId, Buffer.from(sealed).toString("hex"));
          }
        }
        const staleRestorePredecessor =
          supersededPlacement || (logical !== undefined && (await supersededLifecycle(tx, job, true)));
        if (logical && !staleRestorePredecessor) {
          if (result.outcome === "failed") await startupFailed(tx, logical, job, result.reason, diagnostic);
          else if (bootstrap && bootstrapped === "failed")
            await startupFailed(tx, logical, bootstrap, result.reason, diagnostic);
        }
        // Persist terminal receipts below, but never replay old stop/delete
        // effects onto a lifecycle admitted after that job.
        const staleCleanup =
          staleRestorePredecessor ||
          ((job.bound_operation === "stop" || job.bound_operation === "delete") &&
            (await supersededLifecycle(tx, job)));
        if (result.outcome === "completed" && job.bound_sandbox_id && !staleCleanup) {
          // #2560: the host created and started the container. A create job only exists for the inserted row, so it
          // belongs to the launch (activation 1): a replayed or late create ACK must never date a later resume. A
          // resume restores inside its bootstrap job, so its machine start is the bootstrap's first report instead
          // (see runtime-progress).
          if (job.bound_operation === "create")
            await recordLaunchStageForActivation(tx, job.bound_sandbox_id, 1, "machine_started");
          if (logical && isCleanupOperation(job.bound_operation) && !machineCleanup) {
            const settled = await recordDockerCleanupReceipt(
              tx,
              logical.id,
              Number(logical.lifecycle_generation),
              job.bound_operation,
            );
            if (job.bound_operation === "stop" && settled.kind === "applied")
              await durableChildCompleted(tx, key, logical.id, "stopped");
          }
          // A self-finish stop is a durable cleanup intent, not retained idle compute.
          // Enqueue removal in this same ACK transaction; a lost ACK can safely repair it.
          if (!machineCleanup && job.bound_operation === "stop" && logical?.status_reason === "agent_finished") {
            const current = await sandbox(tx, logical.id, host, installationId);
            const known = await tx.query(
              `select 1 from public.docker_host_jobs where bound_sandbox_id=$1
               and bound_operation='delete' and outcome is distinct from 'failed' limit 1`,
              [logical.id],
            );
            const member = await tx.query("select 1 from public.members where org_id=$1 and user_id=$2", [
              logical.org_id,
              logical.owner_id,
            ]);
            if (current.status === "stopped" && !known.rows.length && member.rows.length) {
              const epoch = await permission(
                tx,
                { userId: logical.owner_id, orgId: logical.org_id },
                current,
                "delete",
              );
              await writeBoundCleanup(tx, current, "delete", randomUUID(), current.owner_id, epoch);
            }
          }
        }
        if (job.outcome === null || job.cancelled_at !== null) {
          await tx.query(
            `update public.docker_host_jobs set outcome=$2,completed_at=now(),result_image_id=$3,result_machine_id=$4,
             absent_machine_id=$5,cancelled_at=null where request_id=$1`,
            [
              result.requestId,
              result.outcome,
              result.imageId ?? null,
              result.machineId ?? null,
              result.absentMachineId ?? null,
            ],
          );
          if (
            machineCleanup &&
            job.bound_operation === "stop" &&
            result.outcome === "completed" &&
            logical &&
            !staleCleanup
          )
            await settleAbandonedStop(tx, logical);
          if (
            logical &&
            !staleCleanup &&
            job.cancelled_at === null &&
            job.bound_operation === "create" &&
            bootstrapped === "completed" &&
            (await runtimeEnrolled(tx, logical, true))
          )
            await publishRuntimeReadiness(tx, logical.id, String(logical.lifecycle_generation), "allocation");
          if (job.bound_sandbox_id) {
            await wakeSandboxJobs(tx, job.bound_sandbox_id, ["launch", "resume", "stop"]);
            await broadcastTransactionWake(tx, JOBS_WAKE);
            deferTransactionWake(tx, eventFeedWakeKey(job.bound_sandbox_id));
            if (telemetry || startupReason)
              return {
                hostId: host.id,
                requestId: job.request_id,
                sandboxId: job.bound_sandbox_id,
                operation,
              };
          }
        }
      });
    },
  };

  return {
    ...store,
    async poll(...args: Parameters<typeof store.pollHost>): Promise<Job | null> {
      return (await store.pollHost(...args)).job;
    },
    machine(options: DockerMachineOptions) {
      const { actor, hostId, installationId, inventory, bootstrapDescriptor, restoreClaim } = options;
      const scope = {
        hostId,
        installationId,
        startup: options.startup,
        ...(options.canDispatch && { canDispatch: options.canDispatch }),
      };
      const descriptor = bootstrapDescriptor && structuredClone(bootstrapDescriptor);
      const claim = restoreClaim && { ...restoreClaim };
      return createDockerMachineAdapter({
        ...store.machineCleanup(actor, scope),
        ...(inventory &&
          store.machineInventory(inventory.hostToken, installationId, inventory.serverUrl, inventory.report, hostId)),
        async create(request) {
          const result = await store.submitMachineCreate(actor, request, scope);
          return result.kind === "completed" ? { kind: "completed", value: result.machine } : result;
        },
        async bootstrap(request) {
          const { sandboxId, generation, machineId, bindingRef, signal } = request;
          signal?.throwIfAborted();
          if (!tokenPattern.test(machineId)) deny();
          return transaction(async (tx) => {
            const { row } = await lockSandboxAdmission(tx, actor, sandboxId, "bootstrap", scope);
            if (
              String(row.lifecycle_generation) !== String(generation) ||
              (await currentMachineCleanup(tx, row)) !== String(generation) ||
              (await allocationReceipt(tx, row)) !== machineId
            )
              deny();
            const epoch = await permission(tx, actor, row, "bootstrap");
            if (scope.canDispatch && !(await scope.canDispatch(tx, epoch))) deny();
            const requestId = dockerMachineJobId(row.docker_generation, "bootstrap");
            const existing = await machineJob(tx, row, requestId, "bootstrap");
            const allocation = await machine(tx, row, "bootstrap");
            if (existing) {
              const saved = await readJob(existing);
              if (
                saved.operation !== "bootstrap" ||
                existing.bound_actor_id !== actor.userId ||
                String(existing.bound_actor_epoch) !== epoch ||
                createHash("sha256").update(saved.bootstrap.enrolmentToken).digest("hex") !== bindingRef ||
                (descriptor && input(saved) !== input({ ...saved, bootstrap: descriptor })) ||
                input(saved) !== input({ ...saved, request: allocation })
              )
                deny();
              if (await runtimeEnrolled(tx, row)) return { kind: "completed", value: undefined };
              return mailboxOutcome(existing);
            }
            if (!descriptor || createHash("sha256").update(descriptor.enrolmentToken).digest("hex") !== bindingRef)
              deny();
            await fenceFreshStartup(tx, row);
            await refuseDraining(tx, hostId);
            await state(tx, row, "bootstrap");
            const prior = await tx.query<StoredJob>(
              `select * from public.docker_host_jobs where host_id=$1 and bound_sandbox_id=$2 and bound_operation='bootstrap'`,
              [hostId, sandboxId],
            );
            for (const job of prior.rows) {
              if ((await readJob(job)).request.generation === row.docker_generation) deny();
            }
            const ticket = await tx.query<{ sandbox_id: string }>(
              `select sandbox_id from public.runtime_enrolments where enrolment_hash=$1`,
              [bindingRef],
            );
            if (ticket.rows[0]?.sandbox_id !== sandboxId) deny();
            return createRuntimeEnrolments(scopedRuntimeSql(tx), key).withBootstrap(
              descriptor.enrolmentToken,
              async (_tx, session, ticketGeneration) => {
                if (session.sandboxId !== sandboxId || ticketGeneration !== String(generation)) deny();
                signal?.throwIfAborted();
                await insert(
                  tx,
                  hostId,
                  { operation: "bootstrap", requestId, request: allocation, bootstrap: descriptor },
                  {
                    bound_sandbox_id: sandboxId,
                    bound_actor_id: actor.userId,
                    bound_actor_epoch: epoch,
                    bound_operation: "bootstrap",
                  },
                );
                return { kind: "pending" };
              },
            );
          });
        },
        async resume(request) {
          request.signal?.throwIfAborted();
          if (!claim) deny();
          return { kind: "completed", value: await store.attachMachineRestore(actor, claim, { scope, request }) };
        },
        async delete(request) {
          const { sandboxId, generation, machineId, signal } = request;
          signal?.throwIfAborted();
          if (
            !tokenPattern.test(machineId) ||
            (request.scope !== "physical-only" && request.scope !== "physical-and-retained")
          )
            deny();
          return transaction(async (tx) => {
            const physical = request.scope === "physical-only";
            const operation = physical ? "deletePhysical" : "delete";
            const { row } = await lockSandboxAdmission(tx, actor, sandboxId, operation, scope);
            const epoch = await permission(tx, actor, row, operation);
            if (
              (await currentMachineCleanup(tx, row)) !== String(generation) ||
              (await allocationReceipt(tx, row)) !== machineId
            )
              deny();
            const requestId = physical ? randomUUID() : dockerMachineJobId(row.docker_generation, "delete");
            const existing = physical
              ? await physicalRemovalReceipt(tx, row, machineId, true)
              : await machineJob(tx, row, requestId, operation);
            if (existing) {
              const outcome = mailboxOutcome(existing);
              if (!physical || outcome.kind !== "unknown") return outcome;
            }
            if (physical) await refuseDraining(tx, hostId);
            const allocation = await machine(tx, row, operation);
            signal?.throwIfAborted();
            await insert(
              tx,
              hostId,
              physical
                ? { operation: "deletePhysical", requestId, request: allocation, machineId }
                : { operation: "delete", requestId, request: allocation },
              {
                bound_sandbox_id: sandboxId,
                bound_actor_id: actor.userId,
                bound_actor_epoch: epoch,
                bound_operation: operation,
              },
              physical ? String(row.lifecycle_generation) : String(generation),
              undefined,
              undefined,
              physical ? true : undefined,
            );
            return { kind: "pending" };
          });
        },
      } satisfies DockerMachineMailbox);
    },
  };
}

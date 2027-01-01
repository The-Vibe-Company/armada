import { decryptSecret, encryptSecret, type Sql, toBytea } from "@armada/core/server";
import type { ModalMachineJournal } from "@armada/provider-modal";
import {
  ACCEPTED_RUNTIME_RESUME,
  DISPATCH_ABANDONED,
  DISPATCHING_TURN_CANCELLED,
  failTurnReceipt,
  lockTurnReceiptWrites,
  NATIVE_DISPATCH_UNCERTAIN,
  QUEUED_DISPATCH_EVIDENCE,
  QUEUED_TURN_CANCELLED,
  RUNTIME_LANE,
  resetAbandonedTurn,
  TURN_DISPATCH_BUDGET_EXPIRED,
  turnJobRequest,
  UNCERTAIN_DISPATCH_MESSAGE,
} from "../account-turn-recovery.ts";
import type { ModalLaunchHandoff } from "../modal-launch-handoff.ts";
import { unresolvedResume } from "../modal-launch-handoff.ts";
import { PERIODIC_OUTPUT_CANDIDATE } from "../output-transfers.ts";
import {
  bestEffortLog,
  type ClaimSettlement,
  noteJobGeneration,
  noteTurnOutcome,
  recordJobAdmission,
  trackJobCommit,
} from "../request-observability.ts";
import { deferTransactionWake, runtimeWakes } from "../wake-bus.ts";
import { DURABLE_WAKE, type Job, type JobStore, MODAL_INITIAL_TURN } from "./runner.ts";

export const JOBS_WAKE = "jobs";
export const OUTPUTS_CAPTURE = "outputs_capture";

export async function wakeExitedArchive(tx: Sql, id: string, generation: number | string) {
  await tx.query(
    `update public.jobs j set state='queued',run_after=clock_timestamp()
     from public.sandboxes s join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and d.generation=a.generation-1
     where s.id=$1 and s.lifecycle_generation=$2 and s.runtime_transport='dialout' and s.stopped_at is not null
       and a.status='archived' and a.active_sandbox_id=s.id and a.owner_id=s.owner_id
       and j.durable_actor_id=a.id and j.org_id=a.org_id and j.kind='durable_wake' and j.state='done'
       and j.idem_key::jsonb->>5=('archive:'||a.id::text)`,
    [id, generation],
  );
}

export function recordDurableLaunchIntent(tx: Sql, id: string, generation: number | string, stopAt?: string) {
  return tx.query(
    `update public.jobs j set outcome=j.outcome||jsonb_build_object(
       'durable_intent',case when $3::timestamptz is not null or s.stop_requested_at is not null then 'stop' else 'launch' end,
       'durable_stop_at',coalesce($3::timestamptz,s.stop_requested_at))
     from public.sandboxes s join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     where s.id=$1 and s.lifecycle_generation=$2 and s.runtime_transport='dialout' and s.status='failed'
       and j.sandbox_id=s.id and j.org_id=s.org_id and j.generation=s.lifecycle_generation
       and j.request_owner_id=s.owner_id and j.kind='launch' and j.state='failed'
       and j.outcome->>'reason'=s.status_reason`,
    [id, generation, stopAt ?? null],
  );
}

export function carryTurnJobs(tx: Sql, id: string, generation: number | string, requests: string[]) {
  return tx.query(
    `update public.jobs set generation=$2 where sandbox_id=$1 and kind='turn_dispatch' and state in ('queued','leased')
      and generation<$2 and idem_key::jsonb->>5=any($3::text[])`,
    [id, generation, requests],
  );
}

export function dockerStopPending(sandboxId: string, generation: string, requireDispatchBudget = false) {
  const budget = requireDispatchBudget
    ? `and stop.deadline_at > clock_timestamp()
       and (stop.attempts < stop.max_attempts or
         (stop.state='leased' and stop.lease_until > clock_timestamp() and stop.attempts = stop.max_attempts))`
    : "";
  return `exists(select 1 from public.jobs stop
    where stop.sandbox_id=${sandboxId} and stop.generation=${generation}
      and stop.kind='stop' and stop.state in ('queued','leased') ${budget})`;
}

export function durableManualStopAt(
  sandboxId: string,
  orgId: string,
  actorId: string,
  generation: string,
  admissionClock?: string,
) {
  // WARNING: At admission use the pending and completed job indexes. Only stops at or beyond the clock can advance it.
  const relevant = admissionClock
    ? `and (stop.state in ('queued','leased') or (stop.state in ('done','failed') and stop.created_at>=${admissionClock}))`
    : "";
  return `(select ${admissionClock ? "max" : "min"}(stop.created_at) from public.jobs stop
    where stop.sandbox_id=${sandboxId} and stop.org_id=${orgId} and stop.kind='stop' ${relevant}
      and (stop.request_owner_id is not null or
        stop.idem_key::jsonb->>5=concat('durable:',${actorId}::uuid,':',${generation}::int,':manual')))`;
}

export function durableDockerDispatchBudget(job: "j" | "launch") {
  return `${job}.state in ('queued','leased') and ${job}.deadline_at>clock_timestamp()
    and (${job}.attempts<${job}.max_attempts or
      (${job}.attempts=${job}.max_attempts and ${job}.state='leased' and ${job}.lease_until>clock_timestamp()))`;
}

export function dockerLaunchBudgetSpent(job: "j" | "launch") {
  return `(case when ${job}.outcome ? 'docker_issuer_fence' then not (${durableDockerDispatchBudget(job)})
    else ${job}.deadline_at<=clock_timestamp() or ${job}.attempts>${job}.max_attempts end)`;
}

export function dockerLaunchDispatchAllowed(sandboxId: string, generation: string, scope: "all" | "durable" = "all") {
  const grant = scope === "durable" ? "docker_issuer_fence" : "docker_actor_epoch";
  return `not exists(select 1 from public.jobs j where j.kind='launch' and j.sandbox_id=${sandboxId}
           and j.generation=${generation} and j.outcome ? '${grant}'
           and (${dockerLaunchBudgetSpent("j")} or j.state in ('failed','done') or not exists(
             select 1 from public.mcp_actor_epochs e where e.org_id=j.org_id and e.user_id=j.request_owner_id
               and e.epoch::text=j.outcome->>'docker_actor_epoch')))`;
}

export async function recordDockerEnrolment(
  tx: Sql,
  launchId: string,
  sandboxId: string,
  generation: string,
  ticketExpiry: string,
  receipt: string,
) {
  const { rows } = await tx.query(
    `update public.jobs j set outcome=j.outcome||jsonb_build_object('docker_enrolment',$5::text)
     from public.sandboxes s where j.id=$1 and j.kind='launch' and j.sandbox_id=$2 and j.generation=$3
       and s.id=j.sandbox_id and s.lifecycle_generation=j.generation and s.status='ready'
       and s.expires_at>clock_timestamp() and $4::timestamptz>clock_timestamp()
       and ${durableDockerDispatchBudget("j")} and not ${dockerStopPending("s.id", "s.lifecycle_generation")}
     returning j.id`,
    [launchId, sandboxId, generation, ticketExpiry, receipt],
  );
  return rows.length === 1;
}

export async function expireDurableDockerLaunch(tx: Sql, sandboxId: string, generation: string) {
  // WARNING: Cancellation also revokes observation, even if both mailbox requests have already completed.
  await tx.query(
    `update public.jobs j set deadline_at=least(j.deadline_at,clock_timestamp()),outcome=j.outcome-'docker_enrolment'
     where j.kind='launch' and j.sandbox_id=$1 and j.generation=$2 and j.state in ('queued','leased')
       and j.outcome ? 'docker_issuer_fence'
       and exists(select 1 from public.sandboxes s where s.id=j.sandbox_id for update of s)`,
    [sandboxId, generation],
  );
}

export function jobRequestKey(orgId: string, kind: string, ownerId: string, key: string) {
  return JSON.stringify(["request", orgId, kind, ownerId, key]);
}

export async function recordDockerLaunchEvidence(
  tx: Sql,
  jobId: string,
  evidence:
    | {
        docker_actor_epoch: string;
        docker_issuer_fence?: string;
        docker_launch_repositories?: import("@armada/core/contract").DockerLaunchRepositories;
      }
    | { docker_receipt: string }
    | { docker_undispatched: string },
) {
  await tx.query(
    "update public.jobs set outcome=coalesce(outcome,'{}'::jsonb)||$2::jsonb where id=$1 and kind='launch'",
    [jobId, JSON.stringify(evidence)],
  );
}

export class ConflictingJobRequest extends Error {
  constructor() {
    super("Conflicting job request.");
  }
}

type AuthorizeJournalCreate = (write: (tx: Sql) => Promise<boolean>) => Promise<boolean | undefined>;

type JobRow = Omit<Job, "payload"> & { payload_enc: string | null };

const fence = "j.id = $1 and j.lease_owner = $2 and j.lease_epoch = $3 and j.lease_until > clock_timestamp()";
const claimIdentity = (job: Job, owner: string) => [job.id, owner, job.lease_epoch];
const claimKey = (job: Job, owner: string) => [...claimIdentity(job, owner), job.generation];

const adjacentRuntimeDispatch = () => `(q.state = 'dispatching'
  and q.dispatch_generation = s.lifecycle_generation - 1
  and s.provider in ('boat','modal','docker') and ${RUNTIME_LANE})`;

const noAdjacentDispatchEvidence = () => `(s.activity_lease_id is distinct from q.request_id
  and not ${QUEUED_DISPATCH_EVIDENCE})`;

const OBSOLETE_RUNTIME_PROMPT = `(s.activity_lease_id is distinct from q.request_id
  and (s.provider <> 'docker' or not exists(select 1 from public.docker_host_jobs dj
      where dj.bound_sandbox_id = s.id and dj.request_id = q.request_id))
  and exists(
    select 1 from public.runtime_commands c
    join public.runtime_enrolments e on e.sandbox_id = c.sandbox_id
    where c.sandbox_id = s.id and c.request_id = (case when s.provider = 'docker' then 'docker_prompt_' else 'follow_' end) || q.request_id::text
      and c.result_enc is not null and c.epoch < e.epoch
      and e.runtime_hash is not null and e.lifecycle_generation = s.lifecycle_generation
  )
  and not exists(
    select 1 from public.runtime_resumes r where r.sandbox_id = s.id and r.request_id = q.request_id
  ))`;

const CURRENT_DOCKER_PROMPT_COMMAND = `(s.provider = 'docker' and exists(
  select 1 from public.runtime_commands c
  join public.runtime_enrolments e on e.sandbox_id = c.sandbox_id and e.epoch = c.epoch
  join public.docker_hosts h on h.id = s.docker_host_id and h.org_id = s.org_id
    and h.installation_id = s.docker_installation_id
  join public.members m on m.org_id = h.org_id and m.user_id = h.owner_id
  join public.mcp_actor_epochs a on a.org_id = m.org_id and a.user_id = m.user_id
  where c.sandbox_id = s.id and c.request_id = 'docker_prompt_' || q.request_id::text
    and e.runtime_hash is not null
    and e.lifecycle_generation = s.lifecycle_generation
    and e.docker_issuer_fence = h.owner_id::text || ':' || a.epoch::text
    and h.hash is not null and h.registration_hash is null and h.revoked_at is null
))`;

export function queryWithJobLease<T>(sql: Sql, job: Job, statement: string, params: unknown[] = []) {
  return sql.query<T>(
    `with locked_sandbox as materialized (
       select id, org_id, owner_id, provider, runtime_transport, boat_runtime, credential_id, credential_version,
              provider_sandbox_id, stop_requested_at, deleted_at, expires_at, status
       from public.sandboxes where id=$1 and lifecycle_generation=$2 for update
     ), locked_job as materialized (
       select id, sandbox_id, org_id, request_owner_id, outcome, lease_until, lease_owner, deadline_at, attempts, max_attempts
       from public.jobs where sandbox_id=(select id from locked_sandbox)
         and id=$3 and lease_epoch=$4 and generation=$2 and kind=$5 for update
     )
     ${statement}`,
    [job.sandbox_id, job.generation, job.id, job.lease_epoch, job.kind, ...params],
  );
}

export async function withJobLease<T>(
  sql: Sql,
  job: Job,
  write: (tx: Sql) => Promise<T>,
  lockPrerequisites?: (tx: Sql) => Promise<unknown>,
) {
  if (!sql.transaction) throw new Error("Job checkpoint requires a transaction.");
  return sql.transaction(async (tx) => {
    await lockPrerequisites?.(tx);
    const { rows } = await queryWithJobLease(tx, job, "select id from locked_job where lease_until>clock_timestamp()");
    if (rows.length) return write(tx);
  });
}

export async function mergeStopOutcome(tx: Sql, jobId: string, outcome: Record<string, unknown>) {
  await tx.query("update public.jobs set outcome=coalesce(outcome,'{}'::jsonb)||$2::jsonb where id=$1", [
    jobId,
    JSON.stringify(outcome),
  ]);
}

export async function recordBoatRestoreDispatch(tx: Sql, jobId: string, providerAuthority: string) {
  const { rows } = await tx.query(
    `update public.jobs set outcome=outcome||jsonb_build_object('boat_restore_dispatched',true,'boat_restore_authority',$2::text)
      where id=$1 and kind='resume' and not (outcome ? 'boat_restore_dispatched') returning id`,
    [jobId, providerAuthority],
  );
  return rows.length > 0;
}

export function recordBoatRestoreObserved(tx: Sql, jobId: string) {
  return tx.query(
    `update public.jobs set outcome=outcome||'{"boat_restore_observed":true}'::jsonb
      where id=$1 and kind='resume' and outcome ? 'boat_restore_dispatched'`,
    [jobId],
  );
}

export async function recordResumeAuthority(
  tx: Sql,
  id: string,
  generation: number,
  requestId: string,
  expiresAt: string,
  checkpoint: object,
  boatMachineId?: string,
  withoutPrompt = false,
) {
  const { rows } = await tx.query<{ id: string }>(
    `update public.jobs j set outcome=jsonb_build_object('requestId',$3::text,'expiresAt',$4::text,
       'accountId',s.credential_id,'accountVersion',s.credential_version,'actorEpoch',e.epoch::text,'checkpoint',$5::jsonb,'withoutPrompt',$7::boolean)
       || case when $6::text is not null then jsonb_build_object('boatMachineId',$6::text) else '{}'::jsonb end
     from public.sandboxes s join public.mcp_actor_epochs e on e.org_id=s.org_id and e.user_id=s.owner_id
     where s.id=$1 and j.sandbox_id=s.id and j.kind='resume' and j.generation=$2 returning j.id`,
    [id, generation, requestId, expiresAt, JSON.stringify(checkpoint), boatMachineId ?? null, withoutPrompt],
  );
  if (rows.length === 1) recordJobAdmission(tx, rows[0]!.id, generation);
  return rows.length === 1;
}

export function recordDockerRestoreEvidence(
  tx: Sql,
  jobId: string,
  evidence:
    | { restoreDelivered: true }
    | { restoreFailure: string; dockerStartupDiagnostic?: import("@armada/core/contract").DockerStartupDiagnostic },
) {
  return tx.query(
    `update public.jobs set outcome=outcome||$2::jsonb where id=$1 and kind='resume' and state in ('queued','leased')`,
    [jobId, JSON.stringify(evidence)],
  );
}

export function recordDockerStartupPreparation(tx: Sql, jobId: string, ciphertext: string) {
  return tx.query(
    "update public.jobs set outcome=outcome||jsonb_build_object('docker_startup_enc',$2::text) where id=$1 and kind in ('launch','resume')",
    [jobId, ciphertext],
  );
}

export function recordResumeBootstrapTicket(tx: Sql, jobId: string, ciphertext: string) {
  return tx.query(
    "update public.jobs set outcome=outcome||jsonb_build_object('bootstrap_ticket_enc',$2::text) where id=$1 and kind='resume'",
    [jobId, ciphertext],
  );
}

export function recordResumeBootstrapAcknowledged(tx: Sql, jobId: string) {
  return tx.query(
    `update public.jobs set outcome=outcome||'{"bootstrap_acknowledged":true}'::jsonb
      where id=$1 and kind='resume'`,
    [jobId],
  );
}

async function scheduleJobsWake(tx: Sql) {
  if (deferTransactionWake(tx, JOBS_WAKE)) return;
  const deferred = await tx.transaction?.(async (raw) => deferTransactionWake(raw, JOBS_WAKE));
  if (!deferred) runtimeWakes.notify(JOBS_WAKE);
}

export async function wakeSandboxJobs(
  tx: Sql,
  sandboxId: string,
  kinds: readonly string[],
  generation?: string | number,
) {
  await tx.query(
    `with due as (
       select id from public.jobs
       where sandbox_id = $1 and kind = any($2::text[]) and state = 'queued'
         and ($3::bigint is null or generation = $3::bigint)
         and run_after > clock_timestamp()
       order by id
       for update skip locked
     )
     update public.jobs j set run_after = clock_timestamp()
     from due where j.id = due.id`,
    [sandboxId, [...kinds], generation ?? null],
  );
  await scheduleJobsWake(tx);
}

export async function wakeEnrolledSandboxJobs(
  tx: Sql,
  sandboxId: string,
  generation: string | number,
  kinds: readonly string[],
) {
  const { rows } = await tx.query(
    `with due as (
       select j.id from public.jobs j
       where j.sandbox_id = $1 and j.kind = any($2::text[]) and j.state = 'queued'
         and j.generation = $3::bigint
         and exists(
           select 1 from public.runtime_enrolments e
           where e.sandbox_id = j.sandbox_id and e.lifecycle_generation = j.generation and e.runtime_hash is not null
         )
       order by j.id
       for update skip locked
     )
     update public.jobs j set run_after = least(j.run_after, clock_timestamp())
     from due where j.id = due.id
     returning j.id`,
    [sandboxId, [...kinds], generation],
  );
  if (rows.length) await scheduleJobsWake(tx);
}

export function clearStopCapture(tx: Sql, jobId: string, sandboxId: string, generation: string) {
  return tx.query(
    "update public.jobs set outcome=outcome-'output' where id=$1 and sandbox_id=$2 and generation=$3 and kind='stop'",
    [jobId, sandboxId, generation],
  );
}

export async function adoptObservedModalAllocation(tx: Sql, job: Job, machineId: string) {
  const { rows } = await tx.query(
    `update public.jobs set outcome=case
       when outcome #>> '{modal_machine,entry,phase}'='allocated' then outcome
       else jsonb_set(outcome,'{modal_machine,entry}',outcome #> '{modal_machine,entry}' ||
         jsonb_build_object('phase','allocated','machineId',$3::text,
           'revision',(outcome #>> '{modal_machine,entry,revision}')::int+1))
       end
     where id=$1 and kind='launch' and lease_epoch=$2 and lease_until>clock_timestamp()
       and outcome #>> '{modal_machine,entry,operation}'='create'
       and outcome #>> '{modal_machine,entry,durableVolume}' is distinct from 'provisioning'
       and ((outcome #>> '{modal_machine,entry,phase}'='creating'
             and outcome #>> '{modal_machine,entry,machineId}' is null)
         or (outcome #>> '{modal_machine,entry,phase}'='allocated'
             and outcome #>> '{modal_machine,entry,machineId}'=$3))
     returning id`,
    [job.id, job.lease_epoch, machineId],
  );
  return rows.length > 0;
}

export async function clearUnboundCreatingModalMachine(tx: Sql, job: Job, checkpoint?: object) {
  const { rows } = await tx.query(
    `update public.jobs set outcome=outcome-'modal_machine'
     where id=$1 and lease_epoch=$2 and lease_until>clock_timestamp()
       and case when $3::jsonb is null then outcome #>> '{modal_machine,entry,durableVolume}' is distinct from 'provisioning'
                else outcome->'modal_machine'=$3::jsonb end
       and outcome #>> '{modal_machine,entry,operation}'='create'
       and outcome #>> '{modal_machine,entry,phase}'='creating'
       and outcome #>> '{modal_machine,entry,machineId}' is null
     returning id`,
    [job.id, job.lease_epoch, checkpoint ? JSON.stringify(checkpoint) : null],
  );
  return rows.length === 1;
}

// WARNING: Record the replay token inside the fenced ticket issuance transaction.
export async function recordModalBootstrapTicket(
  tx: Sql,
  job: Job,
  token: string,
  encryptionKey: string,
  machineId: string,
  handoff: ModalLaunchHandoff | undefined,
  boatKeyDigest?: string,
  boatAuthority?: { scope: string; backendId: string },
) {
  const sealed = await encryptSecret(token, encryptionKey);
  const { rows } = await tx.query(
    `update public.jobs set outcome=outcome ||
       jsonb_strip_nulls(jsonb_build_object('bootstrap_ticket_enc',$2::text,'boat_authority_sha256',$6::text,'boat_authority',$7::jsonb,
         'modal_handoff',coalesce(outcome->'modal_handoff',$3::jsonb)))
     where id=$1 and lease_epoch=$4 and lease_until>clock_timestamp()
       and outcome #>> '{modal_machine,entry,machineId}'=$5
       and (outcome->'modal_handoff' is not null
         or (($3::jsonb is not null or $6::text is not null) and outcome->'bootstrap_ticket_enc' is null))
     returning id`,
    [
      job.id,
      Buffer.from(sealed).toString("base64"),
      handoff ? JSON.stringify(handoff) : null,
      job.lease_epoch,
      machineId,
      boatKeyDigest ?? null,
      boatAuthority ? JSON.stringify(boatAuthority) : null,
    ],
  );
  return rows.length === 1;
}

// WARNING: Only call inside a fenced job completion after requeueing the job.
export async function rescheduleRecurringJob(tx: Sql, job: Job, after: Date) {
  await tx.query("update public.jobs set attempts=0,run_after=$2 where id=$1", [job.id, after]);
}

// WARNING: Under the actor lock, only the oldest event could run. Other jobs can have polled it before this claim.
export async function resetLaterWakeAttempts(tx: Sql, orgId: string, actorId: string, eventId: string) {
  await tx.query(
    `update public.jobs j set attempts=0
     from public.durable_agent_events settled, public.durable_agent_events later
     where settled.org_id=$1 and settled.actor_id=$2 and settled.id=$3 and settled.status in ('acked','failed')
       and later.org_id=settled.org_id and later.actor_id=settled.actor_id and later.status='queued'
       and (later.created_at,later.id)>(settled.created_at,settled.id)
       and j.org_id=$1 and j.durable_actor_id=$2 and j.kind='durable_wake' and j.state='queued'
       and j.attempts>0 and j.idem_key::jsonb->>5=later.id::text`,
    [orgId, actorId, eventId],
  );
}

const PERMANENTLY_TERMINAL_SANDBOX_SQL = `(
  s.id is null
  or s.status = 'deleted'
  or (s.status = 'failed' and s.stopped_at is not null)
  or (s.status = 'stopped' and s.expires_at <= $2::timestamptz)
) and not exists (
  select 1 from public.jobs pending
  where pending.sandbox_id = j.sandbox_id
    and pending.state in ('queued', 'leased')
)`;

// The delivery trigger uses the delivery UUID as the webhook job ID. Completion
// updates outcome, leaving this private identity intact across retries.
export async function preserveWebhookAliases(
  tx: Sql,
  aliases: {
    sandbox_id: string;
    request_id: string;
    native_prompt_id: string;
    org_id: string;
    owner_id: string;
    queued_generation: string;
  }[],
  key: string,
) {
  const saved = [];
  for (const alias of aliases)
    saved.push({ ...alias, evidence: toBytea(await encryptSecret(JSON.stringify(alias), key)) });
  await tx.query(
    `update public.jobs j set payload_enc=a.evidence
     from jsonb_to_recordset($1::jsonb) as a(sandbox_id uuid,request_id uuid,native_prompt_id text,
       org_id uuid,owner_id uuid,queued_generation bigint,evidence bytea)
     join public.account_turn_queue q on q.sandbox_id=a.sandbox_id and q.request_id=a.request_id
       and q.org_id=a.org_id and q.owner_id=a.owner_id and q.queued_generation=a.queued_generation
       and q.native_prompt_id=a.native_prompt_id and q.result_enc is null
     join public.outbound_webhook_endpoints e on e.org_id=a.org_id
     join public.outbound_webhook_deliveries d on d.endpoint_id=e.id
       and d.payload->>'sandboxId'=a.sandbox_id::text and d.payload->>'promptId'=a.native_prompt_id
     where j.id=d.id and j.kind='webhook' and j.org_id=a.org_id and j.payload_enc is null`,
    [JSON.stringify(saved)],
  );
}

export async function pruneCompletedJobs(sql: Sql, cutoff: Date, now: Date = new Date(), batchLimit = 5000) {
  if (!Number.isFinite(cutoff.getTime()) || !Number.isFinite(now.getTime())) {
    throw new Error("Invalid retention timestamp.");
  }
  if (!Number.isInteger(batchLimit) || batchLimit <= 0) {
    throw new Error("Invalid retention batch limit.");
  }
  const cutoffIso = cutoff.toISOString();
  const nowIso = now.toISOString();
  const durableRemoval = `j.kind='stop' and j.state='done' and exists (
    select 1 from public.durable_agent_sandboxes d
    join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.generation>=d.generation
    join public.docker_machine_bindings b on b.sandbox_id=d.sandbox_id
      and b.host_id=a.docker_host_id and b.installation_id=a.docker_installation_id
    where d.sandbox_id=s.id and d.org_id=s.org_id and a.owner_id=s.owner_id
      and b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id
      and b.daemon_generation=s.docker_generation and s.stopped_at is not null
      and j.org_id=s.org_id and j.generation=s.lifecycle_generation
      and j.generation between b.machine_generation and b.machine_generation+case when s.status='deleted' then 2 else 1 end
      and j.outcome->>'docker_removed'=b.daemon_generation::text
      and (a.active_sandbox_id=s.id or exists (
        select 1 from public.docker_host_jobs c where c.request_id=b.daemon_generation
          and c.host_id=b.host_id and c.bound_sandbox_id=s.id and c.bound_actor_id=s.owner_id
          and c.bound_operation='create' and c.outcome='completed' and c.cancelled_at is null
          and c.result_machine_id is not null
      ))
  )`;
  const { rows: deleted } = await sql.query<{ count: number }>(
    `with batch as (
       select j.ctid
       from public.jobs j
       left join public.sandboxes s on s.id = j.sandbox_id
       where j.state in ('done', 'failed')
         and j.created_at < $1::timestamptz
         and (
           (
             j.kind in (
               'outputs_capture',
               'pr_scan',
               'webhook',
               'turn_dispatch',
               'delete',
               'snapshot_retirement',
               'golden_build',
               'trigger'
             )
             and not exists (select 1 from public.trigger_deliveries td where td.job_id = j.id)
           )
           or (
             j.kind in ('stop', 'resume', 'langfuse_export')
             and (j.sandbox_id is null or (${PERMANENTLY_TERMINAL_SANDBOX_SQL}))
             and not (${durableRemoval})
           )
         )
       limit $3
       for update of j skip locked
     ), removed as (
       delete from public.jobs j
       using batch
       where j.ctid = batch.ctid
       returning 1
     )
     select count(*)::int as count from removed`,
    [cutoffIso, nowIso, batchLimit],
  );
  // WARNING: Deleting an initial turn receipt breaks routine reconciliation by job ID.
  const { rows: scrubbed } = await sql.query<{ count: number }>(
    `with batch as (
       select j.ctid
       from public.jobs j
       left join public.sandboxes s on s.id = j.sandbox_id
       where (j.kind = 'launch' or (j.kind = $4 and s.org_id = j.org_id) or (${durableRemoval}))
         and j.state in ('done', 'failed')
         and j.payload_enc is not null
         and j.created_at < $1::timestamptz
         and ${PERMANENTLY_TERMINAL_SANDBOX_SQL}
       limit $3
       for update of j skip locked
     ), cleared as (
       update public.jobs j
       set payload_enc = null
       from batch
       where j.ctid = batch.ctid
         and j.payload_enc is not null
       returning j.kind
     )
     select count(*) filter (where kind in ('launch', $4))::int as count from cleared`,
    [cutoffIso, nowIso, batchLimit, MODAL_INITIAL_TURN],
  );
  return {
    jobsDeleted: deleted[0]?.count ?? 0,
    launchPayloadsCleared: scrubbed[0]?.count ?? 0,
  };
}

interface EnqueueOptions {
  orgId: string;
  maxAttempts: number;
  deadline?: Date;
  runAfter?: Date;
  request?: { ownerId: string; digest: string };
  durableActorId?: string;
  manualStopActorId?: string;
}

type TurnCommit = (tx: Sql) => Promise<void>;

export class ExhaustedTurn {
  readonly reason = TURN_DISPATCH_BUDGET_EXPIRED;
  readonly unattempted = true;
  status: "fail" | "done" = "fail";

  constructor(
    readonly inspect: (tx: Sql) => Promise<TurnCommit | undefined>,
    public commit: TurnCommit,
  ) {}

  async reconcile(tx: Sql) {
    const publish = await this.inspect(tx);
    if (publish) {
      this.status = "done";
      this.commit = publish;
    }
  }
}

export function createJobsStore(sql: Sql, encryptionKey?: string) {
  type TurnClaim = { job?: Job; settlement?: ClaimSettlement };
  async function reconcileTurnClaim(job: Job, owner: string, phase: "claim" | "no_dispatch" | "after_handler") {
    const { sandboxId, requestId } = turnJobRequest(job);
    if (!sql.transaction) throw new Error("Turn claim reconciliation requires a transaction.");
    const claim = claimKey(job, owner);
    const retiring = phase !== "claim";
    try {
      return await sql.transaction<TurnClaim>(async (tx) => {
        const settled = (settlement: ClaimSettlement) => {
          if (!retiring) trackJobCommit(tx, settlement);
          return settlement;
        };
        await lockTurnReceiptWrites(tx);
        await tx.query(
          "select id from public.credentials where id=(select account_id from public.account_turn_queue where sandbox_id=$1 and request_id=$2) for update",
          [sandboxId, requestId],
        );
        await tx.query("select id from public.sandboxes where id = $1 for update", [sandboxId]);
        const {
          rows: [receipt],
        } = await tx.query<{ state: string; uncertain: boolean }>(
          `select state, failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}' as uncertain from public.account_turn_queue
           where sandbox_id = $1 and request_id = $2 for update`,
          [sandboxId, requestId],
        );
        if (!receipt || receipt.state === "admitted" || receipt.state === "failed") {
          const { rows } = await tx.query(
            `update public.jobs j set state = 'done', lease_owner = null, lease_until = null
             where ${fence} and (j.generation = $4 or $5::boolean) returning j.id`,
            [...claim, retiring],
          );
          if (!rows.length) return { job };
          if (!receipt) return { job, settlement: settled({ outcome: "done" }) };
          const turnOutcome = receipt.state === "admitted" ? "admitted" : receipt.uncertain ? "uncertain" : "denied";
          return { job, settlement: settled({ outcome: "done", turnOutcome }) };
        }
        const {
          rows: [sandbox],
        } = await tx.query<{
          generation: string;
          cancelled: boolean;
          queued_with_evidence: boolean;
          native_uncertain: boolean;
          abandoned: boolean;
          unrecoverable_dispatch: boolean;
          defer_dispatch_until: string | null;
          resuming: boolean;
        }>(
          `select s.lifecycle_generation::text as generation,
                  case when q.state = 'queued' then ${QUEUED_TURN_CANCELLED}
                       else ${DISPATCHING_TURN_CANCELLED} end as cancelled,
                  (q.state = 'queued' and ${QUEUED_DISPATCH_EVIDENCE}) as queued_with_evidence,
                  (q.state = 'dispatching' and (q.dispatch_until is null or q.dispatch_until <= clock_timestamp())
                    and ${NATIVE_DISPATCH_UNCERTAIN}) as native_uncertain,
                  (q.state = 'dispatching' and ${DISPATCH_ABANDONED}
                    and (s.lifecycle_generation = $3 or s.status in ('ready','running'))) as abandoned,
                  (q.state = 'dispatching' and (q.dispatch_generation is null
                    or q.dispatch_generation < s.lifecycle_generation - 1
                    or (${adjacentRuntimeDispatch()} and s.status in ('ready','running')
                      and (q.dispatch_until is null or q.dispatch_until <= statement_timestamp())
                      and (${noAdjacentDispatchEvidence()} or ${OBSOLETE_RUNTIME_PROMPT}))))
                    as unrecoverable_dispatch,
                  ${unresolvedResume("s")} as resuming,
                  case when ${unresolvedResume("s")} then (statement_timestamp()+interval '1 second')::text
                    when q.state='dispatching' and isfinite(q.dispatch_until)
                      and q.dispatch_until > statement_timestamp()
                    then q.dispatch_until::text
                  end as defer_dispatch_until
           from public.sandboxes s join public.account_turn_queue q on q.sandbox_id = s.id
           where s.id = $1 and q.request_id = $2`,
          [sandboxId, requestId, job.generation],
        );
        if (sandbox?.resuming && sandbox.defer_dispatch_until && !sandbox.cancelled) {
          const { rows } = await tx.query<{ generation: string }>(
            `update public.jobs j set state='queued',lease_owner=null,lease_until=null,run_after=$4,
               attempts=greatest(attempts-1,0) where ${fence} returning j.generation::text`,
            [...claimIdentity(job, owner), sandbox.defer_dispatch_until],
          );
          return {
            settlement: rows[0]
              ? settled({ outcome: "retry", turnOutcome: "deferred", generation: rows[0].generation })
              : { outcome: "lost" },
          };
        }
        if (sandbox?.cancelled || sandbox?.queued_with_evidence || sandbox?.native_uncertain) {
          const reason = sandbox.cancelled
            ? "cancelled_receipt"
            : sandbox.queued_with_evidence
              ? "queued_dispatch_evidence"
              : "native_dispatch_uncertain";
          const retired = await retireClaim(tx, job, owner, sandbox.generation, reason);
          if (!retired) return { job, settlement: { outcome: "lost" } };
          const uncertain = reason === "native_dispatch_uncertain";
          await failTurnReceipt(tx, sandboxId, requestId, uncertain);
          return {
            job,
            settlement: settled({
              outcome: "fail",
              generation: retired.generation,
              turnOutcome: uncertain ? "uncertain" : "denied",
            }),
          };
        }
        let reset = false;
        if (!retiring && sandbox?.abandoned) {
          const { rows } = await tx.query(
            `select j.id from public.jobs j where ${fence} and j.generation = $4 and j.generation <= $5 for update`,
            [...claim, sandbox.generation],
          );
          if (rows.length) reset = await resetAbandonedTurn(tx, sandboxId, requestId);
        }
        if (receipt.state === "queued" || sandbox?.generation !== job.generation) {
          const {
            rows: [updated],
          } = await tx.query<{ generation: string }>(
            `update public.jobs j set generation = s.lifecycle_generation,
               state = case when $6::boolean then 'queued' else j.state end,
               lease_owner = case when $6 then null else j.lease_owner end,
               lease_until = case when $6 then null else j.lease_until end,
               attempts = case when $7::boolean then j.attempts - 1 else j.attempts end
             from public.sandboxes s join public.account_turn_queue q on q.sandbox_id = s.id
             where ${fence} and (j.generation = $4 or $6) and q.request_id = $5 and s.id = j.sandbox_id
               and s.lifecycle_generation > j.generation
               and s.deleted_at is null and s.stop_requested_at is null and s.expires_at > now()
               and ((q.state = 'queued' and s.status in ('ready','running') and not ${QUEUED_DISPATCH_EVIDENCE})
                 or (q.state = 'dispatching' and ${RUNTIME_LANE}
                   and s.status in ('starting','ready','running')
                   and q.dispatch_generation in (s.lifecycle_generation, s.lifecycle_generation - 1)
                   and (${ACCEPTED_RUNTIME_RESUME}
                     or (q.dispatch_until <= clock_timestamp()
                     and (s.activity_lease_id = q.request_id
                       or (s.activity_lease_id is null and s.status in ('ready','running')
                         and (${CURRENT_DOCKER_PROMPT_COMMAND} or (s.provider in ('boat','modal') and exists(
                           select 1 from public.runtime_commands c
                           join public.runtime_enrolments e on e.sandbox_id = c.sandbox_id and e.epoch = c.epoch
                           where c.sandbox_id = s.id and c.request_id = 'follow_' || q.request_id::text
                             and c.result_enc is not null and e.runtime_hash is not null
                             and e.lifecycle_generation = s.lifecycle_generation
                         )))))))))
             returning j.generation::text`,
            [...claim, requestId, retiring, phase === "no_dispatch"],
          );
          if (updated) return { job: { ...job, generation: updated.generation } };
          if (reset) throw new Error("Abandoned turn reset lost its generation fence.");
        }
        if (retiring && sandbox?.defer_dispatch_until) {
          const { rows } = await tx.query(
            `update public.jobs j set state = 'queued', lease_owner = null, lease_until = null, run_after = $4,
               attempts = case when $6::boolean then j.attempts - 1 else j.attempts end
             where ${fence} and j.generation < $5 returning j.id`,
            [...claimIdentity(job, owner), sandbox.defer_dispatch_until, sandbox.generation, phase === "no_dispatch"],
          );
          if (rows.length) return { job };
        }
        if (
          retiring &&
          (await retireClaim(tx, job, owner, sandbox?.generation ?? null)) &&
          sandbox?.unrecoverable_dispatch
        )
          await failTurnReceipt(tx, sandboxId, requestId, true);
        return { job };
      });
    } catch (error) {
      const fields = error as { errno?: string; code?: string } | null;
      if ((fields?.errno ?? fields?.code) !== "55P03") throw error;
      if (phase === "after_handler") return { job };
      const { rows } = await sql.query(
        `update public.jobs j set state = 'queued', lease_owner = null, lease_until = null,
             attempts = attempts - 1, run_after = clock_timestamp() + interval '1 second'
           where ${fence} and j.generation = $4 returning j.id`,
        claim,
      );
      if (!rows.length) return { job };
      const settlement: ClaimSettlement = { outcome: "retry", turnOutcome: "deferred" };
      if (!retiring) trackJobCommit(sql, settlement);
      return { job, settlement };
    }
  }

  async function retireClaim(
    tx: Sql,
    job: Job,
    owner: string,
    generation: string | null,
    reason:
      | "stale_generation"
      | "cancelled_receipt"
      | "queued_dispatch_evidence"
      | "docker_wake_failed"
      | "native_dispatch_uncertain" = "stale_generation",
  ) {
    const { rows } = await tx.query<{ generation: string }>(
      `update public.jobs j set state = 'failed', lease_owner = null, lease_until = null,
         outcome = coalesce(case when kind in ('launch','resume') and jsonb_typeof(outcome)='object'
                                 then outcome - 'bootstrap_ticket_enc' - 'modal_handoff' - 'boat_authority_sha256' - 'docker_startup_enc' - 'docker_enrolment' else outcome end, '{}'::jsonb) || jsonb_build_object('reason', $6::text)
       where ${fence} and (j.kind = 'turn_dispatch' or j.generation = $4)
         and (j.generation is distinct from $5 or $6 <> 'stale_generation') returning j.generation::text`,
      [...claimKey(job, owner), generation, reason],
    );
    return rows[0];
  }

  async function withLockedJobGeneration<T>(
    job: Job,
    owner: string,
    work: (db: Sql, generation: string | null) => Promise<T>,
    lockPrerequisites?: (tx: Sql) => Promise<void>,
  ) {
    if (job.kind !== "turn_dispatch" && job.kind !== "stop" && job.kind !== "resume") return work(sql, job.generation);
    if (!sql.transaction) throw new Error("Job fencing requires a transaction.");
    return sql.transaction(async (tx) => {
      await lockPrerequisites?.(tx);
      await tx.query("select id from public.sandboxes where id = $1 for update", [job.sandbox_id]);
      const { rows } = await tx.query<{ generation: string }>(
        `select j.generation::text from public.jobs j
         join public.sandboxes s on s.id = j.sandbox_id and s.lifecycle_generation = j.generation
         where ${fence} and j.kind = $4`,
        [...claimIdentity(job, owner), job.kind],
      );
      if (rows[0]) return work(tx, rows[0].generation);
      if (lockPrerequisites)
        throw new Error(
          job.kind === "stop" ? "Stop job lease is no longer current." : "Turn job lease is no longer current.",
        );
    });
  }

  function modalMachineJournal(
    job: Job,
    journalJobId: string,
    isCurrent: ((tx: Sql) => Promise<boolean>) | undefined,
    mayWrite: (
      revision: number | undefined,
      next: Parameters<ModalMachineJournal["compareAndSet"]>[2],
    ) => ((tx: Sql) => Promise<boolean>) | undefined,
    checkpointPath = "{modal_machine}",
    createIfAuthorized?: AuthorizeJournalCreate,
  ) {
    return {
      async read(key) {
        type Row = { checkpoint: { key: string; entry: Awaited<ReturnType<ModalMachineJournal["read"]>> } | null };
        const checkpoint = isCurrent
          ? await withJobLease(sql, job, async (tx) => {
              if (!(await isCurrent(tx))) return;
              const { rows } = await tx.query<Row>(
                `select outcome #> $2::text[] as checkpoint from public.jobs where id=$1
                 and exists (select 1 from public.jobs claim where claim.id=$3 and claim.lease_until>clock_timestamp())`,
                [journalJobId, checkpointPath, job.id],
              );
              return rows[0]?.checkpoint;
            })
          : (
              await queryWithJobLease<Row>(
                sql,
                job,
                "select outcome #> $6::text[] as checkpoint from locked_job where lease_until>clock_timestamp()",
                [checkpointPath],
              )
            ).rows[0]?.checkpoint;
        if (checkpoint === undefined) throw new Error("Modal machine journal claim is no longer current.");
        if (checkpoint && checkpoint.key !== key) throw new Error("Modal launch journal key changed.");
        return checkpoint?.entry;
      },
      async compareAndSet(key, revision, next) {
        if (next.revision !== (revision ?? 0) + 1) return false;
        const guard = mayWrite(revision, next);
        const update = (offset: number, lease: string) => `update public.jobs set outcome=jsonb_set(
               case when outcome is null then '{}'::jsonb
                    when jsonb_typeof(outcome) = 'object' then outcome
                    else jsonb_build_object('result', outcome) end,
               $${offset + 1}::text[], $${offset + 2}::jsonb)
             where ${lease}
               and (outcome #> $${offset + 1}::text[] is null or (outcome #> $${offset + 1}::text[])->>'key' = $${offset + 3})
               and ((outcome #> $${offset + 1}::text[])->'entry'->>'revision')::integer is not distinct from $${offset + 4}::integer
             returning id`;
        const params = [checkpointPath, JSON.stringify({ key, entry: next }), key, revision ?? null];
        const write = async (tx: Sql) => {
          const { rows } = await tx.query(
            update(
              0,
              `id=$5 and exists (
               select 1 from public.jobs claim where claim.id=$6 and claim.lease_until>clock_timestamp()
             )`,
            ),
            [...params, journalJobId, job.id],
          );
          return rows.length > 0;
        };
        if (createIfAuthorized && revision === undefined && next.phase === "creating")
          return (await createIfAuthorized(write)) ?? false;
        if (!isCurrent && !guard) {
          const { rows } = await queryWithJobLease(
            sql,
            job,
            update(5, "id=(select id from locked_job where lease_until>clock_timestamp())"),
            params,
          );
          return rows.length > 0;
        }
        return (
          (await withJobLease(sql, job, async (tx) => {
            if ((isCurrent && !(await isCurrent(tx))) || (guard && !(await guard(tx)))) return false;
            return write(tx);
          })) ?? false
        );
      },
    } satisfies ModalMachineJournal;
  }

  async function enqueueWithDisposition(
    kind: string,
    sandboxId: string | null,
    generation: number | null,
    idemKey: string,
    payload: unknown,
    options: EnqueueOptions,
    tx?: Sql,
  ) {
    const db = tx ?? sql;
    const { orgId, request, deadline, runAfter, maxAttempts, durableActorId } = options;
    const key = request
      ? jobRequestKey(orgId, kind, request.ownerId, idemKey)
      : JSON.stringify(["internal", orgId, kind, sandboxId, generation, idemKey]);
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) throw new Error("Job payload must be JSON.");
    const sealed = payload === null ? null : toBytea(await encryptSecret(serialized, encryptionKey));
    const manualStopActorId = kind === "stop" ? options.manualStopActorId : undefined;
    const createdAt = manualStopActorId
      ? `(select greatest(clock_timestamp(),last_event_at) from public.durable_agents
           where id=$13 and org_id=$6 and active_sandbox_id=$2)`
      : "default";
    const { rows: insertedRows } = await db.query<{ id: string }>(
      `insert into public.jobs
           (kind, sandbox_id, generation, idem_key, payload_enc, org_id, max_attempts, deadline_at,
            request_owner_id, request_digest, run_after, durable_actor_id, created_at)
         values ($1,$2,$3,$4,$5::text::bytea,$6,$7,$8,$9,$10,coalesce($11,now()),$12,${createdAt})
         on conflict (idem_key) do nothing returning id`,
      [
        kind,
        sandboxId,
        generation,
        key,
        sealed,
        orgId,
        maxAttempts,
        deadline ?? null,
        request?.ownerId ?? null,
        request?.digest ?? null,
        runAfter ?? null,
        durableActorId ?? null,
        ...(manualStopActorId ? [manualStopActorId] : []),
      ],
    );
    if (insertedRows[0]) {
      recordJobAdmission(db, insertedRows[0].id, generation, !tx);
      if (!runAfter && !deferTransactionWake(db, JOBS_WAKE)) {
        if (!tx || tx === sql) runtimeWakes.notify(JOBS_WAKE);
        else await tx.transaction?.(async (raw) => deferTransactionWake(raw, JOBS_WAKE));
      }
      return { id: insertedRows[0].id, inserted: true };
    }
    const { rows: existingRows } = await db.query<{ id: string }>(
      `select id from public.jobs where idem_key = $1 and request_digest is not distinct from $2`,
      [key, request?.digest ?? null],
    );
    if (!existingRows[0]) throw new ConflictingJobRequest();
    return { id: existingRows[0].id, inserted: false };
  }

  async function claimNext(
    kinds: readonly string[],
    limits: readonly number[],
    owner: string,
    seconds: number,
    onSettlement?: (job: Job, settlement: ClaimSettlement) => void,
  ) {
    let remainingKinds = kinds;
    let remainingLimits = limits;
    while (true) {
      if (remainingKinds.length === 0 && remainingLimits.length === 0) return;
      const claimStartedAt = performance.now();
      const { rows } = await sql.query<JobRow & { dispatch_budget_ms: number | null }>(
        `select id, kind, sandbox_id, generation::text, lease_epoch::text, attempts, max_attempts, outcome,
                case when kind = 'boat_runtime_extend' and lease_until = deadline_at
                     then (1000 * extract(epoch from deadline_at - statement_timestamp()))::double precision
                end as dispatch_budget_ms,
                encode(payload_enc, 'hex') as payload_enc
         from public.claim_next_job($1::text[],$2::integer[],$3,$4)`,
        [[...remainingKinds], [...remainingLimits], owner, seconds],
      );
      if (!rows[0]) return;
      const { payload_enc, dispatch_budget_ms, ...job } = rows[0];
      const payload =
        payload_enc === null
          ? null
          : JSON.parse(await decryptSecret(Uint8Array.from(Buffer.from(payload_enc, "hex")), encryptionKey));
      const claimed = {
        ...job,
        lease_owner: owner,
        payload,
        ...(dispatch_budget_ms == null
          ? {}
          : { dispatchBudgetMs: Math.floor(dispatch_budget_ms - (performance.now() - claimStartedAt)) }),
      };
      if (claimed.kind !== "turn_dispatch") return claimed;
      const { job: reconciled, settlement }: TurnClaim = await reconcileTurnClaim(claimed, owner, "claim");
      if (settlement && onSettlement) bestEffortLog(() => onSettlement(claimed, settlement));
      if (reconciled) return reconciled;
      const deferredIndex = remainingKinds.indexOf("turn_dispatch");
      if (deferredIndex < 0 || deferredIndex + 1 >= remainingKinds.length) return;
      remainingKinds = remainingKinds.slice(deferredIndex + 1);
      remainingLimits = remainingLimits.slice(deferredIndex + 1);
    }
  }

  return {
    modalLaunchJournal(job: Job, createIfAuthorized?: AuthorizeJournalCreate) {
      if (job.kind !== "launch" || !job.sandbox_id || !job.generation) {
        throw new Error("Modal machine journal requires a launch claim.");
      }
      return modalMachineJournal(job, job.id, undefined, () => undefined, "{modal_machine}", createIfAuthorized);
    },
    modalDurableVolumeJournal(job: Job, allocationJobId = job.id, assertTarget?: (tx: Sql) => Promise<void>) {
      const wake = job.kind === DURABLE_WAKE && allocationJobId === job.id;
      if ((!wake && (job.kind !== "stop" || allocationJobId === job.id)) || !job.sandbox_id || !job.generation)
        throw new Error("Modal durable volume journal requires a wake or stop claim.");
      return modalMachineJournal(
        job,
        allocationJobId,
        async (tx) => {
          const { rows } = await tx.query(
            `select 1 from public.sandboxes s join public.jobs claim on claim.sandbox_id=s.id
             join public.jobs allocation on allocation.sandbox_id=s.id and allocation.org_id=claim.org_id
             where s.provider='modal' and s.org_id=claim.org_id and claim.id=$1 and allocation.id=$2
               and ($3 or (
                 allocation.kind in ('launch', $4) and allocation.state='done'
                 and allocation.generation in (claim.generation, claim.generation-1)
                 and allocation.outcome #>> '{modal_machine,entry,durableVolume}'='ready'
               )) for update of allocation`,
            [job.id, allocationJobId, wake, DURABLE_WAKE],
          );
          await assertTarget?.(tx);
          return rows.length > 0;
        },
        () => undefined,
      );
    },
    modalFailedLaunchJournal(
      job: Job,
      launchJobId: string,
      isCurrent: (tx: Sql) => Promise<boolean>,
      canDispatch: (tx: Sql) => Promise<boolean>,
    ) {
      if (job.kind !== "delete" || !job.sandbox_id || !job.generation) {
        throw new Error("Modal failed launch journal requires a delete claim.");
      }
      return modalMachineJournal(
        job,
        launchJobId,
        isCurrent,
        (_revision, next) => (next.phase === "deleted" ? undefined : canDispatch),
        "{evidence,modal_machine}",
      );
    },
    enqueueWithDisposition,
    async enqueueOutputCaptures() {
      const { rows } = await sql.query(
        `with candidates as (
           select id, org_id, lifecycle_generation, created_at,
             replace(json_build_array('internal',org_id,$1::text,id,lifecycle_generation,'periodic')::text, ', ', ',') as idem
           from public.sandboxes where ${PERIODIC_OUTPUT_CANDIDATE}
         )
         insert into public.jobs(kind, sandbox_id, generation, idem_key, org_id, max_attempts)
         select $1, id, lifecycle_generation, idem, org_id, 2147483646 from candidates
         where not exists (select 1 from public.jobs where idem_key=candidates.idem)
         order by created_at, id limit 128
         on conflict (idem_key) do nothing returning id`,
        [OUTPUTS_CAPTURE],
      );
      if (rows.length && !deferTransactionWake(sql, JOBS_WAKE)) runtimeWakes.notify(JOBS_WAKE);
    },
    async enqueue(...args: Parameters<typeof enqueueWithDisposition>) {
      return (await enqueueWithDisposition(...args)).id;
    },
    claimNext,
    claim(kind: string, owner: string, seconds: number, concurrency: number) {
      return claimNext([kind], [concurrency], owner, seconds);
    },
    async inspect(job, owner, tx?: Sql) {
      const { rows } = await (tx ?? sql).query<{ state: "dispatch" | "reconcile" | "stale" }>(
        `select case when j.generation is not null and s.lifecycle_generation is distinct from j.generation
                       then 'stale'
                     when j.attempts > j.max_attempts or j.deadline_at <= clock_timestamp()
                       or (j.kind='launch' and s.provider='docker' and ${dockerStopPending("s.id", "j.generation")})
                       then 'reconcile'
                     else 'dispatch' end as state
         from public.jobs j left join public.sandboxes s on s.id = j.sandbox_id
         where ${fence} and (j.kind = 'turn_dispatch' or j.generation is not distinct from $4) ${tx ? "for update of j" : ""}`,
        claimKey(job, owner),
      );
      return rows[0]?.state ?? "lost";
    },
    async retireStale(job, owner, phase) {
      if (job.generation === null) return;
      if (job.kind === "turn_dispatch") {
        await reconcileTurnClaim(job, owner, phase ?? "after_handler");
        return;
      }
      if (!sql.transaction) throw new Error("Job retirement requires a transaction.");
      await sql.transaction(async (tx) => {
        const { rows: sandboxRows } = await tx.query<{ generation: string }>(
          "select lifecycle_generation::text as generation from public.sandboxes where id = $1 for update",
          [job.sandbox_id],
        );
        await retireClaim(tx, job, owner, sandboxRows[0]?.generation ?? null);
      });
    },
    async handoffGeneration(job, owner, handoff) {
      if ((job.kind !== "turn_dispatch" && job.kind !== "stop") || job.generation === null)
        throw new Error("This job cannot hand off its generation.");
      const generation = await withLockedJobGeneration(
        job,
        owner,
        async (tx, current) => {
          const claim = [...claimIdentity(job, owner), current];
          const { rows } = await tx.query(
            `select j.id from public.jobs j where ${fence} and j.generation = $4
             and j.attempts <= j.max_attempts and (j.deadline_at is null or j.deadline_at > clock_timestamp())
           for update`,
            claim,
          );
          if (current !== job.generation || !rows[0]) throw new Error("Job cannot admit another generation.");
          await handoff.advance(tx, job);
          const updated = await tx.query<{ generation: string }>(
            `update public.jobs j set generation = s.lifecycle_generation from public.sandboxes s
           where ${fence} and j.generation = $4 and s.id = j.sandbox_id
             and s.lifecycle_generation = j.generation + 1
             and (j.deadline_at is null or j.deadline_at > clock_timestamp())
           returning j.generation::text`,
            claim,
          );
          if (!updated.rows[0])
            throw new Error(
              job.kind === "stop"
                ? "Stop admission did not advance its fenced generation."
                : "Turn admission did not advance its fenced generation.",
            );
          return updated.rows[0].generation;
        },
        handoff.lockPrerequisites,
      );
      if (generation === undefined)
        throw new Error(
          job.kind === "stop" ? "Stop job lease is no longer current." : "Turn job lease is no longer current.",
        );
      if (job.kind === "stop") job.generation = generation;
      return generation;
    },
    async renew(job, owner, seconds) {
      return (
        (await withLockedJobGeneration(job, owner, async (db, generation) => {
          const { rows } = await db.query<{ renewed: boolean }>("select public.renew_job($1,$2,$3,$4,$5) as renewed", [
            ...claimIdentity(job, owner),
            generation,
            seconds,
          ]);
          return rows[0]?.renewed === true;
        })) ?? false
      );
    },
    async complete(job, owner, result) {
      const outcome = result.outcome === undefined ? null : JSON.stringify(result.outcome);
      const refundAttempt = result.status === "retry" && result.unattempted;
      const complete = async (db: Sql, generation: string | null) => {
        noteJobGeneration(generation);
        if (job.kind === "turn_dispatch" && result instanceof ExhaustedTurn) {
          const { requestId } = turnJobRequest(job);
          // WARNING: Check under the sandbox lock because a draining replica can admit after the claim.
          const { rows: deferred } = await db.query(
            `update public.jobs j set state='queued', lease_owner=null, lease_until=null,
               run_after=q.dispatch_until, attempts=attempts-1
             from public.account_turn_queue q
             where ${fence} and j.generation=$4
               and q.sandbox_id=j.sandbox_id and q.request_id=$5 and q.state='dispatching'
               and isfinite(q.dispatch_until) and q.dispatch_until>clock_timestamp()
             returning j.id`,
            [...claimIdentity(job, owner), generation, requestId],
          );
          if (deferred.length) {
            noteTurnOutcome("deferred");
            trackJobCommit(db);
            return true;
          }
          await result.reconcile(db);
        }
        const state = result.status === "retry" ? "queued" : result.status === "fail" ? "failed" : "done";
        const { rows } = await db.query<{ completed: boolean }>(
          `select public.complete_job($1,$2,$3,$4,$5,
             case when $5 = 'failed' and kind = '${DURABLE_WAKE}'
                  then coalesce(evidence, '{}'::jsonb) || jsonb_build_object('reason', $8::text)
                  when $5 = 'failed' and evidence ? 'docker_actor_epoch'
                  then evidence || jsonb_build_object('reason', $8::text)
                  when $5 = 'failed' and kind = 'stop' then
                    (case when boat_stop then coalesce(evidence, '{}'::jsonb) else '{}'::jsonb end)
                       || jsonb_build_object('reason', $8::text)
                  when $5 = 'failed' then jsonb_build_object('reason', $8::text, 'evidence', evidence)
                  else evidence end, $7) as completed
           from (
             select kind, exists(select 1 from public.sandboxes s where s.id=jobs.sandbox_id and s.provider='boat') as boat_stop, case when kind = 'launch' and $6::jsonb is not null
                         then jsonb_build_object('result', $6::jsonb) ||
                           case when outcome ? 'docker_issuer_fence'
                                then jsonb_build_object('docker_actor_epoch', outcome->'docker_actor_epoch',
                                                        'docker_issuer_fence', outcome->'docker_issuer_fence')
                                else '{}'::jsonb end ||
                           case when outcome->'modal_machine' is null then '{}'::jsonb
                                else jsonb_build_object('modal_machine', outcome->'modal_machine') end ||
                           case when $5 = 'queued' and outcome ? 'modal_handoff'
                                then jsonb_build_object('modal_handoff', outcome->'modal_handoff')
                                else '{}'::jsonb end ||
                           case when $5 = 'queued' and outcome ? 'boat_authority_sha256'
                                then jsonb_build_object('boat_authority_sha256', outcome->'boat_authority_sha256', 'boat_authority', outcome->'boat_authority')
                                else '{}'::jsonb end
                         when kind = '${DURABLE_WAKE}' and $6::jsonb is not null
                           then jsonb_build_object('result', $6::jsonb) ||
                             case when outcome->'modal_machine' is null then '{}'::jsonb
                                  else jsonb_build_object('modal_machine', outcome->'modal_machine') end
                         when kind = 'launch' and $5 <> 'queued' and jsonb_typeof(outcome) = 'object'
                           then outcome - 'bootstrap_ticket_enc' - 'modal_handoff' - 'boat_authority_sha256' - 'docker_startup_enc' - 'docker_enrolment'
                         when kind = 'resume' and outcome ? 'restoreDelivered' then
                           coalesce($6::jsonb, case when $5='queued' then outcome else outcome - 'docker_startup_enc' end)
                             || jsonb_build_object('restoreDelivered', true)
                         else coalesce($6::jsonb, outcome) end as evidence
             from public.jobs where id = $1
           ) data`,
          [
            ...claimIdentity(job, owner),
            generation,
            state,
            outcome,
            result.status === "retry" ? result.after : null,
            result.status === "fail" ? result.reason : null,
          ],
        );
        if (rows[0]?.completed) {
          if (refundAttempt) await db.query("update public.jobs set attempts = attempts - 1 where id = $1", [job.id]);
          await result.commit?.(db);
          trackJobCommit(db);
        }
        return rows[0]?.completed === true;
      };
      if (job.kind === "turn_dispatch" || job.kind === "resume" || job.kind === "stop")
        return (await withLockedJobGeneration(job, owner, complete)) ?? false;
      const confirmLaunch = job.kind === "launch" && result.status !== "fail" && result.confirmLaunch;
      // WARNING: Lock the sandbox before reading evidence or a retry can overwrite a concurrent enrolment.
      const durableRetry =
        job.kind === "launch" &&
        result.status === "retry" &&
        typeof job.outcome === "object" &&
        job.outcome !== null &&
        "docker_issuer_fence" in job.outcome;
      if (result.commit || refundAttempt || confirmLaunch || durableRetry) {
        if (!sql.transaction) throw new Error("Job completion requires a transaction.");
        return sql.transaction(async (tx) => {
          if (confirmLaunch && !(await confirmLaunch(tx))) return false;
          if (job.kind === "launch" && job.sandbox_id && (result.commit || durableRetry)) {
            await tx.query("select id from public.sandboxes where id = $1 for update", [job.sandbox_id]);
          }
          return complete(tx, job.generation);
        });
      }
      return complete(sql, job.generation);
    },
  } satisfies JobStore & {
    claim: (kind: string, owner: string, seconds: number, concurrency: number) => Promise<Job | undefined>;
    enqueue: (...args: Parameters<typeof enqueueWithDisposition>) => Promise<string>;
    enqueueWithDisposition: typeof enqueueWithDisposition;
    enqueueOutputCaptures: () => Promise<void>;
    modalLaunchJournal: (job: Job, createIfAuthorized?: AuthorizeJournalCreate) => ModalMachineJournal;
    modalDurableVolumeJournal: (
      job: Job,
      allocationJobId?: string,
      assertTarget?: (tx: Sql) => Promise<void>,
    ) => ModalMachineJournal;
    modalFailedLaunchJournal: (
      job: Job,
      launchJobId: string,
      isCurrent: (tx: Sql) => Promise<boolean>,
      canDispatch: (tx: Sql) => Promise<boolean>,
    ) => ModalMachineJournal;
  };
}

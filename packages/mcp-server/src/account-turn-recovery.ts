import { modalLaunchSetupKeySql, type Sql } from "@armada/core/server";
import { OWNER_STOP_MESSAGE } from "./account-turn-queue-sql.ts";
import type { Job } from "./jobs/runner.ts";
import { unresolvedResume } from "./modal-launch-handoff.ts";

export const TURN_DISPATCH_BUDGET_EXPIRED = "dispatch_budget_expired";

export function turnJobRequest(job: Job) {
  const { kind, sandbox_id, payload } = job;
  if (
    kind !== "turn_dispatch" ||
    !sandbox_id ||
    !payload ||
    typeof payload !== "object" ||
    !("requestId" in payload) ||
    typeof payload.requestId !== "string"
  )
    throw new Error("Turn job is missing its sandbox or request ID.");
  return { sandboxId: sandbox_id, requestId: payload.requestId };
}

export async function lockTurnReceiptWrites(tx: Sql) {
  // WARNING: Startup model repair can block a lock upgrade while waiting for the receipt row.
  await tx.query("set local lock_timeout = '750ms'");
  await tx.query("lock table public.account_turn_queue in row exclusive mode");
}

function deferredDockerLaunch(sandbox: string, pending = false) {
  return `exists(select 1 from public.docker_launch_manifests launch
    where launch.sandbox_id=${sandbox}.id and launch.async_launch${pending ? " and launch.result_enc is null" : ""})`;
}

export const LAUNCH_PENDING = `(exists(select 1 from public.jobs setup
  where setup.idem_key=${modalLaunchSetupKeySql()} and setup.state in ('queued','leased')) or ${deferredDockerLaunch("s", true)})`;

function idleStopPending(sandbox: string) {
  return `(${sandbox}.status='stopping' and ${sandbox}.stop_requested_at is not null
    and ${sandbox}.status_reason is not distinct from 'idle_paused'
    and exists (
      select 1 from (
        select to_status, actor, code, generation from public.sandbox_transitions
        where sandbox_id=${sandbox}.id order by id desc limit 1
      ) latest
      where latest.generation=${sandbox}.lifecycle_generation and latest.to_status='stopping'
        and latest.actor='idle'
        and ((${sandbox}.provider is not distinct from 'docker' and latest.code='docker_idle_paused')
          or (latest.code='runtime_checkpoint_idle_paused'
            and ((${sandbox}.provider is not distinct from 'boat' and ${sandbox}.boat_runtime is true)
              or (${sandbox}.provider is not distinct from 'modal' and ${sandbox}.runtime_transport is not distinct from 'dialout'))))
    ))`;
}

export const IDLE_STOP_PENDING = idleStopPending("s");

export function initialLaunchPending(sandbox: string, requestId = "null") {
  return `(exists(select 1 from public.jobs setup where setup.idem_key=${modalLaunchSetupKeySql(sandbox)}
    and setup.id is distinct from ${requestId}
    and (setup.state in ('queued','leased') or exists(
      select 1 from public.account_turn_queue initial
      where initial.sandbox_id=${sandbox}.id and initial.request_id=setup.id
        and initial.state in ('queued','dispatching'))))
    or ${deferredDockerLaunch(sandbox, true)})`;
}

export function initialLaunchFailed(sandbox: string) {
  return `exists(select 1 from public.jobs setup
    where setup.idem_key=${modalLaunchSetupKeySql(sandbox)} and setup.state='failed')`;
}

function lifecycleBlocksTurn(sandbox: string, turn: string) {
  return `(${idleStopPending(sandbox)} or ${unresolvedResume(sandbox)} or ${initialLaunchFailed(sandbox)}
    or ${initialLaunchPending(sandbox, `${turn}.request_id`)})`;
}

export const TURN_LIFECYCLE_WAITING = lifecycleBlocksTurn("s", "q");

export const TURN_FIFO_ELIGIBLE = `((s.provider is distinct from 'docker' and not exists(
  select 1 from public.jobs wake where wake.sandbox_id=s.id and wake.kind='resume'
    and wake.generation=s.lifecycle_generation and q.queued_generation=wake.generation-1
)) or q.state<>'queued'
  or not exists(select 1 from public.account_turn_queue prior
    where prior.sandbox_id=q.sandbox_id and prior.state='queued' and prior.sequence<q.sequence))
  and (exists(select 1 from public.credentials c where c.id=q.account_id and c.max_agents is null)
  or not exists(select 1 from public.account_turn_queue earlier join public.sandboxes target on target.id=earlier.sandbox_id
    where earlier.account_id=q.account_id and earlier.state='queued'
      and earlier.model is not distinct from q.model and earlier.sequence<q.sequence
      and not ${lifecycleBlocksTurn("target", "earlier")}))`;

export const ACCEPTED_RUNTIME_RESUME = `exists(
  select 1 from public.runtime_resumes r where r.sandbox_id=s.id and r.request_id=q.request_id and r.receipt is not null
)`;
export const RUNTIME_REQUEST_EVIDENCE = `(s.activity_lease_id=q.request_id
  or exists(select 1 from public.runtime_commands c where c.sandbox_id=s.id and c.request_id in ('follow_'||q.request_id::text,'docker_prompt_'||q.request_id::text,'resume_'||q.request_id::text))
  or ${ACCEPTED_RUNTIME_RESUME}
  or exists(select 1 from public.docker_host_jobs j where j.bound_sandbox_id=s.id and j.request_id=q.request_id))`;
export const QUEUED_DISPATCH_EVIDENCE = `(q.native_prompt_id is not null
  or (s.task_prompt_id=q.request_id::text) is true or (${RUNTIME_REQUEST_EVIDENCE}) is true)`;
export const RUNTIME_LANE = `(s.provider='docker' or s.boat_runtime or s.runtime_transport='dialout')`;
export const TURN_RECOVERY_ELIGIBLE = `(not ${unresolvedResume("s")} and q.dispatch_until<=now() and q.dispatch_generation is not null
  and ((${RUNTIME_LANE} and ${RUNTIME_REQUEST_EVIDENCE})
    or (s.lifecycle_generation=q.dispatch_generation and s.activity_lease_id is null
      and not coalesce(${RUNTIME_REQUEST_EVIDENCE},false))))`;
export const UNSETTLED_TASK = `(s.task_prompt_id is not null
  and (s.status='running' or (s.status='ready' and ${RUNTIME_LANE} and (s.provider<>'docker' or ${deferredDockerLaunch("s")})))
  and not exists(select 1 from public.runtime_idle_turns t
    where t.sandbox_id=s.id and t.prompt_id=s.task_prompt_id and t.settled))
  or (s.status in ('ready','running') and ${RUNTIME_LANE} and exists(
    select 1 from public.account_turn_queue prior
    join public.runtime_enrolments e on e.sandbox_id=prior.sandbox_id and e.lifecycle_generation=prior.dispatch_generation
    join public.runtime_commands c on c.sandbox_id=e.sandbox_id and c.epoch=e.epoch
      and c.request_id in ('follow_'||prior.request_id::text,'docker_prompt_'||prior.request_id::text)
    where prior.sandbox_id=s.id and prior.dispatch_generation=s.lifecycle_generation
      and prior.account_id=s.credential_id and prior.credential_version=s.credential_version
      and prior.org_id=s.org_id and prior.owner_id=s.owner_id
      and (prior.state='failed' or (prior.state='admitted' and c.result_enc is not null
        and c.accepted_prompt_id::text=prior.native_prompt_id and not exists(
          select 1 from public.runtime_idle_turns idle
          where idle.sandbox_id=s.id and idle.prompt_id=prior.native_prompt_id and idle.settled)))))`;

export const NATIVE_DISPATCH_UNCERTAIN = `(not coalesce(${RUNTIME_LANE},false)
  and (s.lifecycle_generation is distinct from q.dispatch_generation
    or s.activity_lease_id is not null or ${QUEUED_DISPATCH_EVIDENCE}))`;
export const DISPATCH_ABANDONED = `((q.dispatch_until is null or q.dispatch_until <= clock_timestamp())
  and s.stop_requested_at is null and s.deleted_at is null and s.expires_at > clock_timestamp()
  and (s.status in ('ready','running') or (s.status='stopped' and s.lifecycle_generation=q.queued_generation))
  and s.lifecycle_generation=q.dispatch_generation
  and s.activity_lease_id is null and not ${QUEUED_DISPATCH_EVIDENCE})`;
export const CANCELLED_TURN_MESSAGE = "Queued prompt was cancelled.";
export const UNCERTAIN_DISPATCH_MESSAGE = "Dispatch outcome uncertain; inspect sandbox history before resending.";

const CONFIRMED_STOP_MESSAGE = "Dispatch cancelled by confirmed stop.";

export const UNPUBLISHED_FOLLOWUP = `(q.state='dispatching' or (q.state='failed'
  and q.failure_reason in ('${UNCERTAIN_DISPATCH_MESSAGE}','${CANCELLED_TURN_MESSAGE}','${CONFIRMED_STOP_MESSAGE}','${OWNER_STOP_MESSAGE}')))
  and q.result_enc is null and q.native_prompt_id is not null`;
export const FOLLOWUP_COMMAND = `c.sandbox_id=q.sandbox_id
  and c.request_id in ('follow_'||q.request_id::text,'docker_prompt_'||q.request_id::text)`;

export async function discardRejectedAliases(
  tx: Sql,
  rejected: { sandbox_id: string; request_id: string; native_prompt_id: string }[],
) {
  if (!rejected.length) return;
  await tx.query(
    `update public.account_turn_queue q set native_prompt_id=null
     from jsonb_to_recordset($1::jsonb) as r(sandbox_id uuid,request_id uuid,native_prompt_id text)
     where q.sandbox_id=r.sandbox_id and q.request_id=r.request_id and q.native_prompt_id=r.native_prompt_id
       and q.dispatch_generation is null and ${UNPUBLISHED_FOLLOWUP}`,
    [JSON.stringify(rejected)],
  );
}

const TURN_LIFECYCLE_CANCELLED = `(s.deleted_at is not null or s.expires_at <= now()
  or (s.status = 'stopped' and s.lifecycle_generation <> q.queued_generation))`;

export const QUEUED_TURN_CANCELLED = `(${TURN_LIFECYCLE_CANCELLED}
  or (not (${IDLE_STOP_PENDING} and s.lifecycle_generation=q.queued_generation)
    and (s.stop_requested_at is not null
      or (s.status not in ('ready','running','stopped') and not (s.status='starting' and (${LAUNCH_PENDING} or ${unresolvedResume("s")})))))
  or ${initialLaunchFailed("s")})`;
export const DISPATCHING_TURN_CANCELLED = `(${TURN_LIFECYCLE_CANCELLED}
  or s.stop_requested_at is not null or s.status in ('deleted','stopping','failed'))`;

export async function failTurnReceipt(tx: Sql, sandboxId: string, requestId: string, uncertain = false) {
  await tx.query(
    `update public.account_turn_queue q set state='failed', failure_reason=case
       when $3 then '${UNCERTAIN_DISPATCH_MESSAGE}'
       when q.state='dispatching' then '${CONFIRMED_STOP_MESSAGE}'
       when ${QUEUED_DISPATCH_EVIDENCE}
         then 'Queued receipt already has dispatch evidence; inspect sandbox history before resending.'
       else 'Queued prompt cannot start: sandbox stopped, deleted, expired, or stopping.' end,
       dispatch_until=case when $3 then null else q.dispatch_until end
     from public.sandboxes s
     where q.sandbox_id=$1 and q.request_id=$2 and q.state in ('queued','dispatching') and s.id=q.sandbox_id`,
    [sandboxId, requestId, uncertain],
  );
}

export async function resetAbandonedTurn(tx: Sql, sandboxId: string, requestId: string) {
  const { rows } = await tx.query(
    `with retried as (update public.account_turn_queue q set state='queued',
       dispatch_generation=null,dispatch_until=null,failure_reason=null
       from public.sandboxes s where s.id=q.sandbox_id
       and q.sandbox_id=$1 and q.request_id=$2 and q.state='dispatching'
       and ${DISPATCH_ABANDONED} returning q.sandbox_id,q.account_id),
     released as (delete from public.account_agent_reservations r using retried q
       where r.sandbox_id=q.sandbox_id and r.account_id=q.account_id)
     select sandbox_id from retried`,
    [sandboxId, requestId],
  );
  return rows.length > 0;
}

export async function resetResumeTurn(tx: Sql, id: string, requestId: string, generation: string) {
  const { rows } = await tx.query(
    `update public.account_turn_queue q set state='queued',dispatch_until=null,dispatch_generation=null
       where q.sandbox_id=$1 and q.request_id=$2 and q.state='dispatching'
         and q.queued_generation=$3::bigint-1 returning q.request_id`,
    [id, requestId, generation],
  );
  if (!rows.length) throw new Error("The resume turn changed before handoff.");
  await tx.query("delete from public.account_agent_reservations where sandbox_id=$1", [id]);
}

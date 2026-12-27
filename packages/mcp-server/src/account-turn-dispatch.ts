import { API_FAILURE_STATUS, type CredentialKind, type Harness } from "@armada/core";
import { sandboxOperations } from "@armada/core/contract";
import {
  decryptSecret,
  encryptSecret,
  failureDiagnostic,
  modalLaunchSetupKeySql,
  type Sql,
  VaultError,
} from "@armada/core/server";
import { budgetError, sandboxBudgetRefusal, supportsApiBudget } from "./account-budget-admission.ts";
import { AccountCapacityRefusal, admitAccountCapacity } from "./account-capacity.ts";
import { hasTemplatePause, type TemplatePause, templatePauseTarget } from "./account-template-pause.ts";
import { hasTemplateSteps, readTemplateTurn, templateTurnChange } from "./account-template-turn.ts";
import type { Caller } from "./caller.ts";
import { type Job, type JobKind, MODAL_INITIAL_TURN } from "./jobs/runner.ts";
import { type LaunchAuthority, launchAuthorityCurrent } from "./jobs/template-launch-authority.ts";
import { unresolvedResume } from "./modal-launch-handoff.ts";
import { continueRequest, recordOperatorDiagnostic } from "./request-observability.ts";
import { RuntimeCheckpointRejected } from "./runtime-checkpoint.ts";
import type { RuntimeFollowupInput } from "./runtime-followup.ts";
import type { RuntimeTurnClaim } from "./runtime-resume.ts";
import { ToolApiError } from "./tool-api.ts";
import { ResumeTurnDeferred, ToolError } from "./tool-error.ts";
import { runtimeWakes, SANDBOX_ADMISSION_WAKE } from "./wake-bus.ts";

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
const RUNTIME_REQUEST_EVIDENCE = `(s.activity_lease_id=q.request_id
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
export const UNSETTLED_TASK = `s.task_prompt_id is not null
  and (s.status='running' or (s.status='ready' and ${RUNTIME_LANE} and (s.provider<>'docker' or ${deferredDockerLaunch("s")})))
  and not exists(select 1 from public.runtime_idle_turns t
    where t.sandbox_id=s.id and t.prompt_id=s.task_prompt_id and t.settled)`;

export const NATIVE_DISPATCH_UNCERTAIN = `(not coalesce(${RUNTIME_LANE},false)
  and (s.lifecycle_generation is distinct from q.dispatch_generation
    or s.activity_lease_id is not null or ${QUEUED_DISPATCH_EVIDENCE}))`;
export const DISPATCH_ABANDONED = `((q.dispatch_until is null or q.dispatch_until <= clock_timestamp())
  and s.stop_requested_at is null and s.deleted_at is null and s.expires_at > clock_timestamp()
  and (s.status in ('ready','running') or (s.status='stopped' and s.lifecycle_generation=q.queued_generation))
  and s.lifecycle_generation=q.dispatch_generation
  and s.activity_lease_id is null and not ${QUEUED_DISPATCH_EVIDENCE})`;
export const UNCERTAIN_DISPATCH_MESSAGE = "Dispatch outcome uncertain; inspect sandbox history before resending.";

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
       when q.state='dispatching' then 'Dispatch cancelled by confirmed stop.'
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

const dispatchRefusalCodes = new Set([
  ...Object.keys(API_FAILURE_STATUS),
  ...sandboxOperations.sendPrompt.errors,
  "missing_credential",
]);

type DispatchEntry = {
  ordered?: boolean;
  account_id: string;
  sandbox_id: string;
  sequence: string;
  request_id: string;
  input_enc: Uint8Array<ArrayBuffer>;
};

type AdmissionEntry = DispatchEntry & {
  actor_epoch: string;
  credential_version: number;
  model: string | null;
  org_id: string;
  owner_id: string;
  queued_generation: string;
  state: string;
};

type TurnClaim = { job: Job; canDispatch(tx?: Sql): Promise<boolean> };

class TurnAdmissionLeaseLost extends Error {}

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

type TurnPolicyOptions = { key: string; pause?: TemplatePause | undefined; signal: AbortSignal };

export async function admitClaimedAccountTurn(
  sql: Sql,
  claim: TurnClaim,
  clock: () => number = Date.now,
  options?: TurnPolicyOptions,
) {
  const { sandboxId, requestId } = turnJobRequest(claim.job);
  const {
    rows: [candidate],
  } = await sql.query<AdmissionEntry>(
    `select q.*, (${hasTemplateSteps("q.sandbox_id")}
      and not exists(select 1 from public.jobs j where j.id=q.request_id and j.sandbox_id=q.sandbox_id and j.kind='${MODAL_INITIAL_TURN}')) as ordered
      from public.account_turn_queue q where q.sandbox_id=$1 and q.request_id=$2 and q.state in ('queued','dispatching')`,
    [sandboxId, requestId],
  );
  if (!candidate) return null;
  const result = await admitAccountTurn(sql, candidate, claim, clock, options?.key);
  if (!result || !("pause" in result)) return result;
  if (!options?.pause) throw new VaultError("unavailable", "Template account pause is unavailable.");
  try {
    await options.pause(result.pause, { canDispatch: claim.canDispatch, signal: options.signal });
  } catch (error) {
    if (error instanceof RuntimeCheckpointRejected) {
      await sql.transaction!(async (tx) => {
        const live = await tx.query(
          "select id from public.sandboxes where id=$1 and lifecycle_generation=$2 for update",
          [sandboxId, claim.job.generation],
        );
        if (live.rows.length && (await claim.canDispatch(tx)))
          await refuseQueuedTurn(
            tx,
            candidate,
            "The runtime refused the account change checkpoint. Inspect the sandbox before retrying.",
          );
      });
    } else if (!(error instanceof VaultError && ["conflict", "unavailable"].includes(error.code))) throw error;
  }
  return null;
}

function refuseQueuedTurn(tx: Sql, candidate: AdmissionEntry, reason: string) {
  return tx.query(
    "update public.account_turn_queue set state='failed',failure_reason=$3 where sandbox_id=$1 and request_id=$2 and state='queued'",
    [candidate.sandbox_id, candidate.request_id, reason],
  );
}

async function admitAccountTurn(
  sql: Sql,
  candidate: AdmissionEntry,
  claim: TurnClaim,
  clock: () => number,
  key?: string,
) {
  if (!sql.transaction) throw new VaultError("unavailable", "Transactional account admission unavailable.");
  const recovering = candidate.state === "dispatching";
  return sql
    .transaction(async (tx) => {
      await lockTurnReceiptWrites(tx);
      const policy =
        candidate.ordered && !recovering
          ? await readTemplateTurn(tx, candidate.sandbox_id, candidate.owner_id, candidate.org_id)
          : undefined;
      const member = (
        await tx.query<{ role: "admin" | "member"; epoch: string }>(
          `select m.role,e.epoch::text from public.members m join public.mcp_actor_epochs e using(org_id,user_id)
     where m.org_id=$1 and m.user_id=$2 for share of m`,
          [candidate.org_id, candidate.owner_id],
        )
      ).rows[0];
      if (policy)
        await tx.query(
          `select id from public.credentials where id=any($1::uuid[]) and
          ((scope='user' and owner_id=$2) or (scope='org' and owner_id=$3)) order by id for update`,
          [policy.definition.accountSteps!.map((step) => step.credentialId), candidate.owner_id, candidate.org_id],
        );
      else await tx.query("select id from public.credentials where id=$1 for update", [candidate.account_id]);
      const {
        rows: [live],
      } = await tx.query<{ generation: string }>(
        "select lifecycle_generation::text as generation from public.sandboxes where id=$1 for update",
        [candidate.sandbox_id],
      );
      if (!live || live.generation !== claim.job.generation || !(await claim.canDispatch(tx))) return null;
      const current = await tx.query<{ eligible: boolean }>(
        `select (${TURN_FIFO_ELIGIBLE}) as eligible from public.account_turn_queue q join public.sandboxes s on s.id=q.sandbox_id
      where q.sandbox_id=$1 and q.request_id=$2 and q.state=$3 and q.account_id=$4 and q.credential_version=$5
      and (q.state<>'queued' or not ${TURN_LIFECYCLE_WAITING})
      and (not $6::boolean or not exists(select 1 from public.account_turn_queue earlier where
        earlier.sandbox_id=q.sandbox_id and earlier.state='queued' and earlier.sequence<q.sequence))
      for update of q`,
        [
          candidate.sandbox_id,
          candidate.request_id,
          candidate.state,
          candidate.account_id,
          candidate.credential_version,
          !!policy,
        ],
      );
      if (!current.rows.length) return null;
      const valid = await tx.query<{
        id: string;
        runtime: boolean;
        status: string;
        kind: CredentialKind;
        harness: Harness;
        model: string | null;
      }>(
        `select s.id,c.kind,s.harness,s.model,s.status,${RUNTIME_LANE} as runtime from public.sandboxes s join public.credentials c on c.id=s.credential_id
     where s.id=$1 and s.owner_id=$2 and s.org_id=$3 and s.credential_id=$4 and s.credential_version=$5
     and ($8::boolean or (c.version=$5 and c.status='active' and (c.expires_at is null or c.expires_at>now())
     and ((c.scope='user' and c.owner_id=$2) or (c.scope='org' and c.owner_id=$3))))
     and s.deleted_at is null and s.stop_requested_at is null and s.expires_at>now()
     and (s.status<>'stopped' or s.lifecycle_generation=$7::bigint)
     and (s.status in ('ready','running','stopped') or ($6::boolean and s.status='starting')) for update of s`,
        [
          candidate.sandbox_id,
          candidate.owner_id,
          candidate.org_id,
          candidate.account_id,
          candidate.credential_version,
          recovering,
          candidate.queued_generation,
          !!policy,
        ],
      );
      const refuse = async (reason: string) => {
        await refuseQueuedTurn(tx, candidate, reason);
        if (!(await claim.canDispatch(tx))) throw new TurnAdmissionLeaseLost();
        return null;
      };
      if (
        !member ||
        member.epoch !== String(candidate.actor_epoch) ||
        !valid.rows.length ||
        (candidate.ordered && !recovering && !policy)
      )
        return refuse("Authorization or sandbox lifecycle changed.");
      if (recovering) {
        const { rows } = await tx.query(
          `select q.request_id from public.account_turn_queue q join public.sandboxes s on s.id=q.sandbox_id
           where q.sandbox_id=$1 and q.request_id=$2
             and (${DISPATCH_ABANDONED} or ${TURN_RECOVERY_ELIGIBLE} or ${ACCEPTED_RUNTIME_RESUME})`,
          [candidate.sandbox_id, candidate.request_id],
        );
        if (!rows.length) return null;
        if (await resetAbandonedTurn(tx, candidate.sandbox_id, candidate.request_id)) {
          if (!(await claim.canDispatch(tx))) throw new TurnAdmissionLeaseLost();
          return null;
        }
      }
      if (recovering && !valid.rows[0]!.runtime) return null;
      const busy = await tx.query(
        `select 1 from public.account_turn_queue where sandbox_id=$1 and state='dispatching'
     union all select 1 from public.sandboxes s where s.id=$1 and (s.reconcile_lease_until>now() or s.activity_lease_id is not null
     or (${UNSETTLED_TASK})) limit 1`,
        [candidate.sandbox_id],
      );
      if (!recovering && busy.rows.length) return null;
      const target = valid.rows[0]!;
      let changing = false;
      if (policy) {
        const id = candidate.sandbox_id;
        const requestId = candidate.request_id;
        try {
          const pending = target.status !== "stopped" && (await hasTemplatePause(tx, id, requestId));
          if (!pending) changing = !!(await templateTurnChange(tx, policy, id, key, clock));
          if (pending || changing) {
            if (!target.runtime)
              return refuse("This sandbox cannot safely change template accounts. Launch a new sandbox.");
            if (target.status !== "stopped") {
              const pause = await templatePauseTarget(tx, id, requestId, live.generation);
              if (!pause) return refuse("No retained runtime checkpoint is available for this account change.");
              if (pause.busy || !(await claim.canDispatch(tx))) return null;
              return { pause };
            }
          }
        } catch (error) {
          if (error instanceof AccountCapacityRefusal) return null;
          if (
            error instanceof VaultError &&
            [
              "budget_exhausted",
              "budget_unavailable",
              "pricing_unknown",
              "credential_binding_unsupported",
              "account_low_quota",
              "credential_refused",
            ].includes(error.code)
          )
            return refuse(error.message);
          throw error;
        }
      }
      // WARNING: A changed stopped binding reserves the selected capacity in the atomic resume handoff.
      if (!changing && !current.rows[0]!.eligible) return null;
      if (!recovering && !changing && supportsApiBudget(target.kind)) {
        const refusal = await sandboxBudgetRefusal(
          tx,
          candidate.sandbox_id,
          { credentialId: candidate.account_id, credentialVersion: candidate.credential_version },
          target.harness,
          candidate.model ?? target.model,
          clock,
        );
        if (refusal) return refuse(budgetError(refusal).message);
      }
      try {
        if (!recovering && !changing)
          await admitAccountCapacity(tx, candidate.account_id, candidate.sandbox_id, candidate.model ?? undefined);
        else if (recovering)
          await tx.query(
            "insert into public.account_agent_reservations(sandbox_id,account_id,model) values($1,$2,$3) on conflict(sandbox_id) do nothing",
            [candidate.sandbox_id, candidate.account_id, candidate.model],
          );
      } catch (error) {
        if (error instanceof VaultError && error.code === "conflict") return null;
        throw error;
      }
      const {
        rows: [claimed],
      } = await tx.query<{ dispatch_until: string }>(
        `update public.account_turn_queue
         set dispatch_generation=case when state='queued' then
           (select lifecycle_generation from public.sandboxes where id=$1) else dispatch_generation end,
           state='dispatching',dispatch_until=clock_timestamp()+interval '15 minutes'
         where sandbox_id=$1 and request_id=$2 and state=$3 returning dispatch_until::text`,
        [candidate.sandbox_id, candidate.request_id, candidate.state],
      );
      if (!(await claim.canDispatch(tx))) throw new TurnAdmissionLeaseLost();
      if (!claimed) return null;
      return {
        entry: { ...candidate, dispatch_until: claimed.dispatch_until },
        caller: {
          userId: candidate.owner_id,
          via: "service" as const,
          orgs: [{ orgId: candidate.org_id, role: member.role }],
        },
      };
    })
    .catch((error: unknown) => {
      const lockError = error as { errno?: string; code?: string } | null;
      if (error instanceof TurnAdmissionLeaseLost || (lockError?.errno ?? lockError?.code) === "55P03") return null;
      throw error;
    });
}

export type DispatchTurn = (caller: Caller, input: RuntimeFollowupInput, claim?: RuntimeTurnClaim) => Promise<unknown>;

export const TURN_DISPATCH_BUDGET_EXPIRED = "dispatch_budget_expired";

export function createTurnDispatchJob(
  sql: Sql,
  key: string,
  dispatch: DispatchTurn,
  now = Date.now,
  pause?: TemplatePause,
) {
  return {
    concurrency: 32,
    async run(job, context) {
      const { sandboxId, requestId } = turnJobRequest(job);
      if (!(await context.canDispatch()))
        return {
          status: "fail",
          reason: TURN_DISPATCH_BUDGET_EXPIRED,
          unattempted: true,
          async commit(tx) {
            // WARNING: Waiting for the receipt here can deadlock with receipt-first claim reconciliation.
            await tx.query("lock table public.account_turn_queue in row exclusive mode nowait");
            await tx.query(
              `with locked as materialized (
                 select sandbox_id, request_id from public.account_turn_queue
                 where sandbox_id=$1 and request_id=$2 and state in ('queued','dispatching') for update nowait
               )
               update public.account_turn_queue q set state='failed', dispatch_until=null,
                 failure_reason=case when q.state='dispatching' or ${QUEUED_DISPATCH_EVIDENCE}
                   then '${UNCERTAIN_DISPATCH_MESSAGE}'
                   else 'Queued prompt could not start before its dispatch budget expired.' end
               from locked join public.sandboxes s on s.id=locked.sandbox_id
               where q.sandbox_id=locked.sandbox_id and q.request_id=locked.request_id`,
              [sandboxId, requestId],
            );
          },
        };
      const claim = { job, canDispatch: context.canDispatch, handoffGeneration: context.handoffGeneration };
      const admitted = await admitClaimedAccountTurn(sql, claim, now, { key, pause, signal: context.signal });
      if (admitted) await dispatchAccountTurn(sql, key, admitted.entry, admitted.caller, dispatch, claim);
      const {
        rows: [receipt],
      } = await sql.query<{ state: string }>(
        "select state from public.account_turn_queue where sandbox_id=$1 and request_id=$2",
        [sandboxId, requestId],
      );
      if (!receipt || receipt.state === "admitted" || receipt.state === "failed") return { status: "done" };
      if (!admitted) return { status: "retry", after: new Date(now() + 1_000), unattempted: true };
      // WARNING: A receipt back in the queue holds later prompts of a capped account, so it never waits longer.
      const wait = receipt.state === "queued" ? 1_000 : Math.min(1_000 * 2 ** (job.attempts - 1), 30_000);
      return { status: "retry", after: new Date(now() + wait) };
    },
  } satisfies JobKind;
}

export function publishAccountTurnReceipt(tx: Sql, sandboxId: string, requestId: string, result: Uint8Array) {
  return tx.query(
    `with admitted as (update public.account_turn_queue set state='admitted',result_enc=$3,failure_reason=null
        where sandbox_id=$1 and request_id=$2 and state='dispatching' returning sandbox_id)
      delete from public.account_agent_reservations r using admitted a where r.sandbox_id=a.sandbox_id`,
    [sandboxId, requestId, result],
  );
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

class TurnSettlementLeaseLost extends Error {}

type AdmittedEntry = DispatchEntry & { dispatch_until: string };

async function lockTurnReceiptWrites(tx: Sql) {
  // WARNING: Startup model repair can block a lock upgrade while waiting for the receipt row.
  await tx.query("set local lock_timeout = '750ms'");
  await tx.query("lock table public.account_turn_queue in row exclusive mode");
}

async function settleAccountTurn<T>(sql: Sql, entry: AdmittedEntry, claim: TurnClaim, write: (tx: Sql) => Promise<T>) {
  if (!sql.transaction) throw new VaultError("unavailable", "Transactional turn settlement unavailable.");
  try {
    return await sql.transaction(async (tx) => {
      await lockTurnReceiptWrites(tx);
      await tx.query("select id from public.credentials where id=$1 for update", [entry.account_id]);
      await tx.query("select id from public.sandboxes where id=$1 for update", [entry.sandbox_id]);
      if (!(await claim.canDispatch(tx))) return;
      const receipt = await tx.query(
        `select request_id from public.account_turn_queue
         where sandbox_id=$1 and request_id=$2 and state='dispatching'
           and dispatch_until=$3::timestamptz and dispatch_until>clock_timestamp() for update`,
        [entry.sandbox_id, entry.request_id, entry.dispatch_until],
      );
      if (!receipt.rows.length) return;
      const result = await write(tx);
      if (!(await claim.canDispatch(tx))) throw new TurnSettlementLeaseLost();
      const {
        rows: [deadline],
      } = await tx.query<{ live: boolean }>("select $1::timestamptz > clock_timestamp() as live", [
        entry.dispatch_until,
      ]);
      if (!deadline?.live) throw new TurnSettlementLeaseLost();
      return result;
    });
  } catch (error) {
    const lock = error as { errno?: string; code?: string } | null;
    if (!(error instanceof TurnSettlementLeaseLost) && (lock?.errno ?? lock?.code) !== "55P03") throw error;
  }
}

export async function dispatchAccountTurn(
  sql: Sql,
  key: string,
  entry: AdmittedEntry,
  caller: Caller,
  dispatch: DispatchTurn,
  claim: TurnClaim & RuntimeTurnClaim,
) {
  const { sandboxId, requestId } = turnJobRequest(claim.job);
  if (sandboxId !== entry.sandbox_id || requestId !== entry.request_id)
    throw new Error("Turn job does not own the dispatch receipt.");
  let correlationId: string | undefined;
  let phase = "decrypt";
  try {
    const {
      correlationId: savedCorrelationId,
      launchAuthority,
      id,
      request_id,
      prompt,
      model,
      reasoning_effort,
    } = JSON.parse(await decryptSecret(entry.input_enc, key)) as RuntimeFollowupInput & {
      correlationId?: string;
      launchAuthority?: LaunchAuthority;
    };
    correlationId = savedCorrelationId;
    phase = "dispatch_fence";
    if (id.toLowerCase() !== entry.sandbox_id || request_id !== entry.request_id)
      throw new Error("Encrypted turn input does not match its receipt.");
    if (!(await claim.canDispatch())) return;
    phase = "send";
    const assertLaunchAuthority = async (tx: Sql) => {
      if (!launchAuthority || (await launchAuthorityCurrent(tx, id, launchAuthority))) return;
      const saved = await tx.query(
        `select 1 from public.runtime_commands c join public.sandboxes s on s.id=c.sandbox_id
         join public.runtime_enrolments e on e.sandbox_id=c.sandbox_id and e.epoch=c.epoch
         where c.sandbox_id=$1 and c.request_id=$2 and e.lifecycle_generation=s.lifecycle_generation`,
        [id, `follow_${request_id}`],
      );
      if (!saved.rows.length) throw new VaultError("forbidden", "Initial launch turn authorization changed.");
    };
    const checkLaunchAuthority = async (tx?: Sql) => {
      if (tx || !launchAuthority?.childOperationId) return assertLaunchAuthority(tx ?? sql);
      if (!sql.transaction) throw new VaultError("unavailable", "Transactional launch authority unavailable.");
      return sql.transaction(assertLaunchAuthority);
    };
    const guarded = launchAuthority
      ? {
          ...claim,
          async canDispatch(tx?: Sql) {
            await checkLaunchAuthority(tx);
            return claim.canDispatch(tx);
          },
        }
      : claim;
    await checkLaunchAuthority();
    const result = await continueRequest(correlationId, () =>
      dispatch(caller, { id, request_id, prompt, model: entry.ordered ? undefined : model, reasoning_effort }, guarded),
    );
    phase = "publish_receipt";
    const resultEnc = await encryptSecret(JSON.stringify(result), key);
    await settleAccountTurn(sql, entry, claim, (tx) =>
      publishAccountTurnReceipt(tx, entry.sandbox_id, entry.request_id, resultEnc),
    );
    runtimeWakes.notify(SANDBOX_ADMISSION_WAKE);
  } catch (error) {
    if (phase === "publish_receipt" || phase === "dispatch_fence") throw error;
    const origin = error instanceof ToolApiError ? (error.cause ?? error) : error;
    if (origin instanceof ResumeTurnDeferred) return;
    const refusalCode =
      error instanceof ToolApiError || error instanceof VaultError || error instanceof ToolError
        ? error.code
        : undefined;
    const dbError = origin as { errno?: string; code?: string } | null;
    const lockContended = (dbError?.errno ?? dbError?.code) === "55P03";
    const secretRefused =
      (error instanceof ToolApiError || error instanceof VaultError) &&
      error.code === "conflict" &&
      (error.message === "Template launch refused: secret_unavailable." ||
        error.message === "Template launch refused: secret_version_changed.");
    const rejected = await settleAccountTurn(sql, entry, claim, async (tx) => {
      const unchanged = await tx.query<{ stopped_runtime: boolean }>(
        `select (s.status='stopped' and coalesce(${RUNTIME_LANE},false)) as stopped_runtime from public.sandboxes s
        join public.account_turn_queue q on q.sandbox_id=s.id and q.request_id=$2
        where s.id=$1 and q.state='dispatching' and s.lifecycle_generation=q.dispatch_generation
        and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>now()
        and ((s.activity_lease_id is null and (s.status in ('ready','running')
          or ($3 and (s.provider='modal' or s.boat_runtime) and s.status='stopped')))
          or ($4 and s.status='stopped' and coalesce(${RUNTIME_LANE},false)))
        and not coalesce(${RUNTIME_REQUEST_EVIDENCE},false)
        for update of s,q`,
        [entry.sandbox_id, entry.request_id, secretRefused, refusalCode !== undefined],
      );
      const target = unchanged.rows[0];
      if (target) {
        const retry =
          !target.stopped_runtime &&
          !secretRefused &&
          (lockContended ||
            (origin instanceof VaultError && (origin.code === "conflict" || origin.code === "unavailable")));
        await tx.query(
          `with retried as (update public.account_turn_queue set state=$3,failure_reason=$4,dispatch_generation=null,dispatch_until=null
          where sandbox_id=$1 and request_id=$2 and state='dispatching' returning sandbox_id)
          delete from public.account_agent_reservations r using retried q where r.sandbox_id=q.sandbox_id`,
          [
            entry.sandbox_id,
            entry.request_id,
            retry ? "queued" : "failed",
            retry
              ? null
              : "Queued prompt rejected before dispatch; inspect sandbox and account settings before resending.",
          ],
        );
        return !retry;
      } else {
        await tx.query(
          `update public.account_turn_queue q set failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}',
           state=case when coalesce(${RUNTIME_LANE},false) then q.state else 'failed' end,
           dispatch_until=case when not coalesce(${RUNTIME_LANE},false) then null
             when ${RUNTIME_REQUEST_EVIDENCE} then now() else q.dispatch_until end
           from public.sandboxes s where s.id=q.sandbox_id and q.sandbox_id=$1 and q.request_id=$2 and q.state='dispatching'`,
          [entry.sandbox_id, entry.request_id],
        );
      }
      return false;
    });
    if (rejected) {
      const diagnostic = failureDiagnostic(origin);
      const errorClass =
        origin instanceof ToolApiError
          ? "ToolApiError"
          : origin instanceof ToolError
            ? "ToolError"
            : diagnostic.errorClass;
      recordOperatorDiagnostic(
        `account_turn.dispatch.${phase}`,
        { ...diagnostic, errorClass },
        {
          sandboxId: entry.sandbox_id,
          operationSequence: String(entry.sequence),
          correlationId: correlationId ?? null,
          code: refusalCode && dispatchRefusalCodes.has(refusalCode) ? refusalCode : undefined,
        },
      );
    }
  }
}

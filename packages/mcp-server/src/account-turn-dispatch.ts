import { API_FAILURE_STATUS, type CredentialKind, type Harness } from "@armada/core";
import { sandboxOperations } from "@armada/core/contract";
import {
  accountCapacityModelSql,
  decryptSecret,
  encryptSecret,
  failureDiagnostic,
  ProviderError,
  type Sql,
  TemplateLaunchRefusal,
  VaultError,
} from "@armada/core/server";
import { budgetError, sandboxBudgetRefusal, supportsApiBudget } from "./account-budget-admission.ts";
import { AccountCapacityRefusal, admitAccountCapacity } from "./account-capacity.ts";
import { hasTemplatePause, type TemplatePause, templatePauseTarget } from "./account-template-pause.ts";
import { hasTemplateSteps, readTemplateTurn, templateTurnChange } from "./account-template-turn.ts";
import { type createTurnExecutor, requireSendResult } from "./account-turn-execute.ts";
import { type CommandEntry, publishAccountTurnReceipt, publishCommand } from "./account-turn-receipt.ts";
import {
  ACCEPTED_RUNTIME_RESUME,
  CANCELLED_TURN_MESSAGE,
  DISPATCH_ABANDONED,
  failTurnReceipt,
  lockTurnReceiptWrites,
  QUEUED_DISPATCH_EVIDENCE,
  RUNTIME_LANE,
  RUNTIME_REQUEST_EVIDENCE,
  resetAbandonedTurn,
  TURN_FIFO_ELIGIBLE,
  TURN_LIFECYCLE_WAITING,
  TURN_RECOVERY_ELIGIBLE,
  turnJobRequest,
  UNCERTAIN_DISPATCH_MESSAGE,
  UNSETTLED_TASK,
} from "./account-turn-recovery.ts";
import { apiFailureCode } from "./api-failure.ts";
import type { Caller } from "./caller.ts";
import { DataError } from "./data-error.ts";
import { type Job, type JobKind, MODAL_INITIAL_TURN } from "./jobs/runner.ts";
import { createJobsStore, ExhaustedTurn } from "./jobs/store.ts";
import { type LaunchAuthority, launchAuthorityCurrent } from "./jobs/template-launch-authority.ts";
import { continueRequest, noteTurnOutcome, recordOperatorDiagnostic } from "./request-observability.ts";
import { RuntimeCheckpointRejected } from "./runtime-checkpoint.ts";
import { commandOutcome } from "./runtime-commands.ts";
import { liveRuntime } from "./runtime-enrolment.ts";
import type { RuntimeFollowupInput } from "./runtime-followup.ts";
import { unsettledRuntimeCommands } from "./runtime-idle-evidence.ts";
import type { RuntimeTurnClaim } from "./runtime-resume.ts";
import { boundedSandboxCall } from "./sandbox-call.ts";
import { refuseConversationSelector, SINGLE_CONVERSATION_GUIDANCE } from "./sandbox-conversation.ts";
import { restoreFirstConversation } from "./sandbox-lifecycle.ts";
import { ResumeTurnDeferred, ToolError } from "./tool-error.ts";
import { runtimeWakes, SANDBOX_ADMISSION_WAKE } from "./wake-bus.ts";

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
  window: string | null;
  dispatch_generation: string | null;
  credential_version: number;
  model: string | null;
  org_id: string;
  owner_id: string;
  queued_generation: string;
  state: string;
};

function identity(q: AdmissionEntry) {
  return [q.sequence, q.org_id, q.owner_id, q.actor_epoch, q.dispatch_generation, q.input_enc];
}

type TurnClaim = { job: Job; reconcileOnly?: boolean; canDispatch(tx?: Sql): Promise<boolean> };

class TurnAdmissionLeaseLost extends Error {}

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
    `select q.*,q.dispatch_until::text as window, (${hasTemplateSteps("q.sandbox_id")}
      and not exists(select 1 from public.jobs j where j.id=q.request_id and j.sandbox_id=q.sandbox_id and j.kind='${MODAL_INITIAL_TURN}')) as ordered
      from public.account_turn_queue q where q.sandbox_id=$1 and q.request_id=$2 and q.state in ('queued','dispatching')`,
    [sandboxId, requestId],
  );
  if (!candidate || (claim.reconcileOnly && candidate.state !== "dispatching")) return null;
  const result = await admitAccountTurn(sql, candidate, claim, clock, options?.key, options?.signal);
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

async function settleCommand(tx: Sql, entry: AdmissionEntry, key: string) {
  const receipt = await commandOutcome(tx, entry, key);
  if (!receipt) return false;
  return publishCommand(tx, entry, key, receipt);
}

type FailedTurn = CommandEntry & { failure_reason: string };

async function settleFailedTurns(tx: Sql, sandboxId: string, generation: string, key: string) {
  const { rows } = await tx.query<FailedTurn>(
    `select q.sandbox_id,q.request_id,q.dispatch_generation::text,q.failure_reason
     from public.account_turn_queue q
     where q.sandbox_id=$1 and q.dispatch_generation=$2 and q.state='failed'
       and q.failure_reason in ($3,$4) and q.result_enc is null
     order by q.sequence for update`,
    [sandboxId, generation, UNCERTAIN_DISPATCH_MESSAGE, CANCELLED_TURN_MESSAGE],
  );
  for (const turn of rows) {
    const receipt = await commandOutcome(tx, turn, key, true);
    if (receipt) await settleFailedTurn(tx, turn, key, receipt);
  }
  return rows.length > 0;
}

async function settleFailedTurn(tx: Sql, turn: FailedTurn, key: string, receipt: Parameters<typeof publishCommand>[3]) {
  const { sandbox_id: sandboxId, dispatch_generation: generation } = turn;
  if (turn.failure_reason === UNCERTAIN_DISPATCH_MESSAGE || receipt === "busy") {
    await publishCommand(tx, turn, key, receipt, true);
  } else if (receipt.runtime?.kind === "armada") {
    await restoreFirstConversation(
      tx,
      sandboxId,
      turn.request_id,
      receipt.runtime.epoch,
      receipt.promptId,
      receipt.conversationId,
    );
    await tx.query(
      `with settled as (
           update public.account_turn_queue q set dispatch_generation=null,dispatch_until=null
           where q.sandbox_id=$1 and q.request_id=$2 and q.dispatch_generation=$3 and q.native_prompt_id=$4
             and exists(select 1 from public.runtime_idle_turns t
               where t.sandbox_id=q.sandbox_id and t.prompt_id=q.native_prompt_id and t.settled)
           returning sandbox_id,account_id)
         delete from public.account_agent_reservations r using settled a
         where r.sandbox_id=a.sandbox_id and r.account_id=a.account_id
           and not exists(select 1 from public.account_turn_queue other
             where other.sandbox_id=a.sandbox_id and other.state='dispatching')`,
      [sandboxId, turn.request_id, generation, receipt.promptId],
    );
  }
}

// WARNING: After locking the waiter, blocking on another sandbox or issuer can invert the admission lock order.
async function settleIdleCapacity(
  tx: Sql,
  waiter: string,
  epoch: string,
  accountId: string,
  model: string | undefined,
  settle: (turn: FailedTurn) => Promise<boolean>,
) {
  const lockHolds = (exclude: string | null) =>
    tx.query<(FailedTurn | { sandbox_id: null }) & { sequence: string; count: number }>(
      `with holds as (
       select array_agg(q.sequence order by q.sequence) as ids from public.sandboxes s
       join public.account_turn_queue q on q.sandbox_id=s.id and q.account_id=s.credential_id
       join public.credentials c on c.id=q.account_id and c.version=q.credential_version
       join public.members m on m.org_id=q.org_id and m.user_id=q.owner_id
       join public.mcp_actor_epochs a on a.org_id=m.org_id and a.user_id=m.user_id and a.epoch=q.actor_epoch
       where s.org_id=q.org_id and s.stopped_at is null and s.expires_at>now()
         and s.credential_id=$1 and s.deleted_at is null and s.id<>$2
         and s.status in ('ready','running') and s.activity_lease_id is null and s.stop_requested_at is null
         and q.state='failed' and q.dispatch_generation=s.lifecycle_generation and q.result_enc is null
         and q.model=s.model and q.owner_id=s.owner_id and q.credential_version=s.credential_version
         and exists(select 1 from public.runtime_idle_turns t where t.sandbox_id=s.id and t.prompt_id=q.native_prompt_id and t.settled)
         and q.failure_reason in ($3,$4) and q.native_prompt_id is not null
         and ($5::text is null or ${accountCapacityModelSql("c", "q.model")}=${accountCapacityModelSql("c", "$5::text")})
     ), chosen as (
       select unnest(case when $7::bigint is null then array[ids[1+($6::bigint-1)%cardinality(ids)]]
         else array_remove(ids,$7) end) as sequence, cardinality(ids) as count from holds
     ), locked as (
     select q.sandbox_id,q.request_id,q.dispatch_generation::text,q.failure_reason,q.sequence
     from chosen join public.account_turn_queue q using(sequence)
     join public.sandboxes s on s.id=q.sandbox_id and s.owner_id=q.owner_id and s.org_id=q.org_id
       and s.credential_id=q.account_id and s.credential_version=q.credential_version
       and s.lifecycle_generation=q.dispatch_generation and s.model=q.model
     join public.credentials c on c.id=q.account_id and c.version=q.credential_version
       and c.status='active' and (c.expires_at is null or c.expires_at>now())
       and ((c.scope='org' and c.owner_id=q.org_id) or (c.scope='user' and c.owner_id=q.owner_id))
     join public.members m on m.org_id=q.org_id and m.user_id=q.owner_id
     join public.mcp_actor_epochs a on a.org_id=m.org_id and a.user_id=m.user_id and a.epoch=q.actor_epoch
     where q.account_id=$1 and q.sandbox_id<>$2 and q.state='failed' and q.dispatch_generation is not null
       and ($5::text is null or ${accountCapacityModelSql("c", "q.model")}=${accountCapacityModelSql("c", "$5::text")})
       and q.failure_reason in ($3,$4) and q.result_enc is null and q.native_prompt_id is not null
       and s.status in ('ready','running') and s.stopped_at is null and s.deleted_at is null
       and s.stop_requested_at is null and s.activity_lease_id is null and s.expires_at>now()
     for update of s,q nowait for share of m,a,c nowait
     )
     select chosen.sequence::text,chosen.count,locked.sandbox_id,locked.request_id,locked.dispatch_generation,locked.failure_reason
     from chosen left join locked using(sequence) where chosen.sequence is not null`,
      [accountId, waiter, UNCERTAIN_DISPATCH_MESSAGE, CANCELLED_TURN_MESSAGE, model ?? null, epoch, exclude],
    );
  const [turn] = (await lockHolds(null)).rows;
  if (!turn) return;
  // WARNING: Lock revalidation can discard the chosen row without raising NOWAIT contention.
  if (turn.sandbox_id !== null) {
    if (await settle(turn)) return { settled: true, pending: turn.count > 1 };
    if (BigInt(epoch) < turn.count) return { settled: false, pending: true };
  }
  if (turn.count === 1) return;
  // WARNING: An earlier lease can predate the ACK or lose a lock. Confirm only before a terminal mixed refusal.
  return {
    settled: false,
    pending: false,
    async confirm() {
      for (const other of (await lockHolds(turn.sequence)).rows) {
        if (other.sandbox_id !== null && (await settle(other))) return { pending: other.count > 1 };
      }
    },
  };
}

async function settleIdleHold(tx: Sql, turn: FailedTurn, key: string) {
  // WARNING: A pre-lock snapshot can miss renewed activity or a concurrent runtime event.
  const idle = await tx.query(
    `select 1 from public.sandboxes s
       join public.runtime_enrolments r on r.sandbox_id=s.id and r.lifecycle_generation=s.lifecycle_generation
       join public.runtime_idle_evidence evidence on evidence.sandbox_id=s.id
       join public.account_turn_queue q on q.sandbox_id=s.id and q.request_id=$2
       where s.id=$1 and ${liveRuntime("r", "s", true)}
         and not evidence.unknown_turn and evidence.prompt_projection_sequence=evidence.sequence
         and evidence.sequence=(select max(sequence) from public.runtime_events where sandbox_id=s.id)
         and (s.task_prompt_id is null or s.task_prompt_id=q.native_prompt_id)
         and exists(select 1 from public.runtime_idle_turns t
           where t.sandbox_id=s.id and t.prompt_id=q.native_prompt_id and t.settled)
         and not exists(select 1 from public.runtime_idle_turns t where t.sandbox_id=s.id and not t.settled)
         and not exists(select 1 from public.account_turn_queue other where other.sandbox_id=s.id and other.state='dispatching')
         and not exists(${unsettledRuntimeCommands("s.id", "s.lifecycle_generation")}) for share of r nowait`,
    [turn.sandbox_id, turn.request_id],
  );
  const receipt = idle.rows.length && (await commandOutcome(tx, turn, key, true));
  if (!receipt || receipt === "busy") return false;
  await settleFailedTurn(tx, turn, key, receipt);
  return true;
}

async function admitAccountTurn(
  sql: Sql,
  candidate: AdmissionEntry,
  claim: TurnClaim,
  clock: () => number,
  key?: string,
  signal?: AbortSignal,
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
      const current = await tx.query<{ eligible: boolean; expired: boolean }>(
        `select (${TURN_FIFO_ELIGIBLE}) as eligible,
        (q.dispatch_until is null or q.dispatch_until<=clock_timestamp()) as expired
        from public.account_turn_queue q join public.sandboxes s on s.id=q.sandbox_id
        join public.jobs j on j.id=$7 and j.org_id=q.org_id and j.sandbox_id=q.sandbox_id
          and j.kind='turn_dispatch' and j.lease_epoch=$8 and j.generation=s.lifecycle_generation
          and j.idem_key::jsonb->>5=q.request_id::text
      where q.sandbox_id=$1 and q.request_id=$2 and q.state=$3 and q.account_id=$4 and q.credential_version=$5
      and q.sequence=$9 and q.org_id=$10 and q.owner_id=$11 and q.actor_epoch=$12
      and q.dispatch_generation is not distinct from $13::bigint and q.input_enc=$14 and q.dispatch_until is not distinct from $15::timestamptz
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
          claim.job.id,
          claim.job.lease_epoch,
          ...identity(candidate),
          candidate.window,
        ],
      );
      if (!current.rows.length) return null;
      if (claim.reconcileOnly) {
        if (key && current.rows[0]!.expired) await settleCommand(tx, candidate, key);
        if (!(await claim.canDispatch(tx))) throw new TurnAdmissionLeaseLost();
        return null;
      }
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
      let settled = false;
      const guardAdmission = async () => {
        if (!(await claim.canDispatch(tx)) || (settled && signal?.aborted)) throw new TurnAdmissionLeaseLost();
      };
      const defer = async () => {
        if (settled) await guardAdmission();
        return null;
      };
      const refuse = async (reason: string) => {
        if (!recovering) await refuseQueuedTurn(tx, candidate, reason);
        else if (key && current.rows[0]!.expired && !(await settleCommand(tx, candidate, key)))
          await failTurnReceipt(tx, candidate.sandbox_id, candidate.request_id, true);
        await guardAdmission();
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
      if (!recovering && key && valid.rows[0]!.runtime && valid.rows[0]!.status !== "stopped") {
        const inspected = await settleFailedTurns(tx, candidate.sandbox_id, live.generation, key);
        if (inspected && !(await claim.canDispatch(tx))) throw new TurnAdmissionLeaseLost();
      }
      const busy = await tx.query(
        `select 1 from public.account_turn_queue where sandbox_id=$1 and state='dispatching'
     union all select 1 from public.sandboxes s where s.id=$1 and (s.reconcile_lease_until>now() or s.activity_lease_id is not null
     or (${UNSETTLED_TASK})) limit 1`,
        [candidate.sandbox_id],
      );
      if (!recovering && busy.rows.length) return null;
      const target = valid.rows[0]!;
      const inspected = new Set<string>();
      const recover = async (accountId: string, model: string | undefined) => {
        const limit = JSON.stringify([accountId, model]);
        if (!key || inspected.has(limit)) return;
        inspected.add(limit);
        return settleIdleCapacity(tx, candidate.sandbox_id, claim.job.lease_epoch, accountId, model, async (turn) => {
          if (!(await settleIdleHold(tx, turn, key))) return false;
          settled = true;
          await guardAdmission();
          return true;
        });
      };
      let changing = false;
      if (policy) {
        const id = candidate.sandbox_id;
        const requestId = candidate.request_id;
        try {
          const pending = target.status !== "stopped" && (await hasTemplatePause(tx, id, requestId));
          if (!pending) changing = !!(await templateTurnChange(tx, policy, id, key, clock, recover));
          if (pending || changing) {
            if (!target.runtime)
              return refuse("This sandbox cannot safely change template accounts. Launch a new sandbox.");
            if (target.status !== "stopped") {
              const pause = await templatePauseTarget(tx, id, requestId, live.generation);
              if (!pause) return refuse("No retained runtime checkpoint is available for this account change.");
              await guardAdmission();
              if (pause.busy) return null;
              return { pause };
            }
          }
        } catch (error) {
          if (error instanceof AccountCapacityRefusal) return defer();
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
      if (!changing && !current.rows[0]!.eligible) return defer();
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
          await admitAccountCapacity(
            tx,
            candidate.account_id,
            candidate.sandbox_id,
            candidate.model ?? undefined,
            policy ? undefined : async (model) => !!(await recover(candidate.account_id, model))?.settled,
          );
        else if (recovering)
          await tx.query(
            "insert into public.account_agent_reservations(sandbox_id,account_id,model) values($1,$2,$3) on conflict(sandbox_id) do nothing",
            [candidate.sandbox_id, candidate.account_id, candidate.model],
          );
      } catch (error) {
        if (!(error instanceof VaultError && error.code === "conflict")) throw error;
        return defer();
      }
      const {
        rows: [claimed],
      } = await tx.query<{ dispatch_until: string; dispatch_generation: string }>(
        `update public.account_turn_queue
         set dispatch_generation=case when state='queued' then
           (select lifecycle_generation from public.sandboxes where id=$1) else dispatch_generation end,
           state='dispatching',dispatch_until=clock_timestamp()+interval '15 minutes'
         where sandbox_id=$1 and request_id=$2 and state=$3 returning dispatch_until::text,dispatch_generation::text`,
        [candidate.sandbox_id, candidate.request_id, candidate.state],
      );
      await guardAdmission();
      if (!claimed) return null;
      return {
        entry: { ...candidate, ...claimed, jobId: claim.job.id, leaseEpoch: claim.job.lease_epoch },
        caller: {
          userId: candidate.owner_id,
          via: "service" as const,
          orgs: [{ orgId: candidate.org_id, role: member.role }],
        },
      };
    })
    .catch((error: unknown) => {
      const lockError = error as { errno?: string; code?: string } | null;
      if (error instanceof TurnAdmissionLeaseLost) return null;
      // WARNING: Returning null on contention lets an exhausted claim fail an uninspected receipt.
      if (!claim.reconcileOnly && (lockError?.errno ?? lockError?.code) === "55P03") return null;
      throw error;
    });
}

export type DispatchTurn = ReturnType<typeof createTurnExecutor>;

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
      if (!(await context.canDispatch())) {
        const owner = job.lease_owner;
        if (owner && !context.signal.aborted) {
          const store = createJobsStore(sql);
          const canDispatch = async (tx?: Sql) =>
            !context.signal.aborted && (await store.inspect(job, owner, tx)) === "reconcile";
          const recovery = { job, canDispatch, reconcileOnly: true };
          await admitClaimedAccountTurn(sql, recovery, now, { key, signal: context.signal });
        }
        return new ExhaustedTurn(
          async (tx) => {
            // WARNING: The window can expire or a reply can arrive after admission inspection.
            const {
              rows: [turn],
            } = await tx.query<CommandEntry & { state: string }>(
              `select q.sandbox_id,q.request_id,q.dispatch_generation::text,q.state
               from public.account_turn_queue q join public.jobs j
                 on j.sandbox_id=q.sandbox_id and j.org_id=q.org_id and j.kind='turn_dispatch'
                 and j.idem_key::jsonb->>5=q.request_id::text
               where q.sandbox_id=$1 and q.request_id=$2 and j.id=$3 and j.lease_epoch=$4 and j.generation=$5
               for update of q nowait`,
              [sandboxId, requestId, job.id, job.lease_epoch, job.generation],
            );
            if (!turn) throw new Error("Exhausted turn receipt changed.");
            if (turn.state === "admitted") return async () => noteTurnOutcome("admitted");
            if (turn.state === "failed" && turn.dispatch_generation === null)
              return async () => noteTurnOutcome("denied");
            if (turn.state !== "dispatching") return;
            const receipt = await commandOutcome(tx, turn, key);
            if (!receipt) return;
            return async (locked) => {
              await locked.query("lock table public.account_turn_queue in row exclusive mode nowait");
              const outcome = await publishCommand(locked, turn, key, receipt);
              noteTurnOutcome(outcome === "admitted" ? "admitted" : "denied");
            };
          },
          async (tx) => {
            // WARNING: Waiting for the receipt here can deadlock with receipt-first claim reconciliation.
            await tx.query("lock table public.account_turn_queue in row exclusive mode nowait");
            const { rows } = await tx.query<{ uncertain: boolean }>(
              `update public.account_turn_queue q set state='failed', dispatch_until=null,
                 failure_reason=case when q.state='dispatching' or ${QUEUED_DISPATCH_EVIDENCE}
                   then '${UNCERTAIN_DISPATCH_MESSAGE}'
                   else 'Queued prompt could not start before its dispatch budget expired.' end
               from public.sandboxes s where s.id=q.sandbox_id
                 and q.sandbox_id=$1 and q.request_id=$2 and q.state in ('queued','dispatching')
               returning q.failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}' as uncertain`,
              [sandboxId, requestId],
            );
            if (rows[0]) noteTurnOutcome(rows[0].uncertain ? "uncertain" : "denied");
          },
        );
      }
      const claim = { job, canDispatch: context.canDispatch, handoffGeneration: context.handoffGeneration };
      const admitted = await admitClaimedAccountTurn(sql, claim, now, { key, pause, signal: context.signal });
      if (admitted) await dispatchAccountTurn(sql, key, admitted.entry, admitted.caller, dispatch, claim);
      const {
        rows: [receipt],
      } = await sql.query<{ state: string; uncertain: boolean }>(
        `select state, failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}' as uncertain
         from public.account_turn_queue where sandbox_id=$1 and request_id=$2`,
        [sandboxId, requestId],
      );
      if (receipt)
        noteTurnOutcome(
          receipt.uncertain
            ? "uncertain"
            : receipt.state === "admitted"
              ? "admitted"
              : receipt.state === "failed"
                ? "denied"
                : "deferred",
        );
      if (!receipt || receipt.state === "admitted" || receipt.state === "failed") return { status: "done" };
      if (!admitted) return { status: "retry", after: new Date(now() + 1_000), unattempted: true };
      // WARNING: A receipt back in the queue holds later prompts of a capped account, so it never waits longer.
      const wait = receipt.state === "queued" ? 1_000 : Math.min(1_000 * 2 ** (job.attempts - 1), 30_000);
      return { status: "retry", after: new Date(now() + wait) };
    },
  } satisfies JobKind;
}

class TurnSettlementLeaseLost extends Error {}

type AdmittedEntry = AdmissionEntry & { dispatch_until: string; jobId: string; leaseEpoch: string };

async function settleAccountTurn<T>(
  sql: Sql,
  entry: AdmittedEntry,
  claim: TurnClaim,
  write: (tx: Sql, currentActor: boolean) => Promise<T>,
) {
  if (!sql.transaction) throw new VaultError("unavailable", "Transactional turn settlement unavailable.");
  try {
    return await sql.transaction(async (tx) => {
      await lockTurnReceiptWrites(tx);
      await tx.query("select id from public.credentials where id=$1 for update", [entry.account_id]);
      await tx.query("select id from public.sandboxes where id=$1 for update", [entry.sandbox_id]);
      if (!(await claim.canDispatch(tx))) return;
      const receipt = await tx.query<{ current_actor: boolean }>(
        `select exists(select 1 from public.members m join public.mcp_actor_epochs e using(org_id,user_id)
           where m.org_id=q.org_id and m.user_id=q.owner_id and e.epoch=q.actor_epoch) as current_actor
         from public.account_turn_queue q join public.jobs j on j.sandbox_id=q.sandbox_id
         join public.sandboxes s on s.id=q.sandbox_id and s.org_id=q.org_id and s.owner_id=q.owner_id
           and s.lifecycle_generation=j.generation
         where q.sandbox_id=$1 and q.request_id=$2 and q.state='dispatching'
           and q.dispatch_until=$3::timestamptz and q.dispatch_until>clock_timestamp()
           and q.sequence=$4 and q.org_id=$5 and q.owner_id=$6 and q.actor_epoch=$7 and q.account_id=$10
           and j.id=$11 and j.lease_epoch=$12 and j.org_id=q.org_id and j.kind='turn_dispatch'
           and j.idem_key::jsonb->>5=q.request_id::text
           and (q.dispatch_generation=$8 or (q.dispatch_generation is null and (s.stopped_at is not null or s.deleted_at is not null)))
           and q.credential_version=$13 and q.input_enc=$9 for update of q`,
        [
          entry.sandbox_id,
          entry.request_id,
          entry.dispatch_until,
          ...identity(entry),
          entry.account_id,
          entry.jobId,
          entry.leaseEpoch,
          entry.credential_version,
        ],
      );
      if (!receipt.rows[0]) return;
      const result = await write(tx, receipt.rows[0].current_actor);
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

function dispatchFailureCode(error: unknown) {
  const code = apiFailureCode(error);
  if (code) return code;
  if (error instanceof VaultError || error instanceof ToolError || error instanceof ProviderError) return error.code;
  if (error instanceof DataError) return error.code === "unavailable" ? "dependency_unavailable" : error.code;
  return undefined;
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
  if (
    sandboxId !== entry.sandbox_id ||
    requestId !== entry.request_id ||
    claim.job.id !== entry.jobId ||
    claim.job.lease_epoch !== entry.leaseEpoch ||
    caller.userId !== entry.owner_id
  )
    throw new Error("Turn job does not own the dispatch receipt.");
  let correlationId: string | undefined;
  let phase = "decrypt";
  let handoffRefused = false;
  try {
    const saved = JSON.parse(await decryptSecret(entry.input_enc, key)) as RuntimeFollowupInput & {
      correlationId?: string;
      launchAuthority?: LaunchAuthority;
    };
    const { launchAuthority, id, request_id, prompt, model, reasoning_effort } = saved;
    correlationId = saved.correlationId;
    phase = "dispatch_fence";
    if (id.toLowerCase() !== entry.sandbox_id || request_id !== entry.request_id)
      throw new Error("Encrypted turn input does not match its receipt.");
    if (!(await claim.canDispatch())) return;
    phase = "send";
    try {
      refuseConversationSelector(saved);
    } catch {
      throw new ToolError("conflict", SINGLE_CONVERSATION_GUIDANCE);
    }
    const input = sandboxOperations.sendPrompt.input.body.safeParse({
      id,
      request_id,
      prompt,
      model: entry.ordered ? undefined : model,
      reasoning_effort,
    });
    if (!input.success) throw new ToolError("internal", "Invalid queued send input.");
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
    const checkActor = async (tx: Sql) => {
      const { rows } = await tx.query(
        `select 1 from public.members m join public.mcp_actor_epochs e using(org_id,user_id)
        join public.sandboxes s on s.org_id=m.org_id and s.owner_id=m.user_id
        join public.account_turn_queue q on q.sandbox_id=s.id and q.org_id=m.org_id and q.owner_id=m.user_id
        where q.sequence=$1 and m.org_id=$2 and m.user_id=$3 and e.epoch=$4 and q.dispatch_generation=$5
          and q.input_enc=$6 and s.id=$7 and q.request_id=$8 and q.actor_epoch=e.epoch
          and q.state='dispatching' and q.dispatch_until=$9 and q.dispatch_until>clock_timestamp()`,
        [...identity(entry), sandboxId, requestId, entry.dispatch_until],
      );
      if (!rows.length) throw new VaultError("forbidden", "Turn authority changed.");
    };
    const guarded: RuntimeTurnClaim = {
      async canDispatch(tx) {
        await checkLaunchAuthority(tx);
        await checkActor(tx ?? sql);
        return claim.canDispatch(tx);
      },
      async handoffGeneration(handoff) {
        try {
          return await claim.handoffGeneration({
            ...handoff,
            async advance(tx, job) {
              await checkActor(tx);
              await handoff.advance(tx, job);
            },
          });
        } catch (error) {
          handoffRefused = true;
          throw error;
        }
      },
    };
    await checkLaunchAuthority();
    await checkActor(sql);
    const result = await continueRequest(correlationId, () =>
      boundedSandboxCall(() => dispatch(caller, input.data, guarded)),
    );
    requireSendResult(result, { id: sandboxId, request_id: requestId });
    phase = "publish_receipt";
    const resultEnc = await encryptSecret(JSON.stringify(result), key);
    await settleAccountTurn(sql, entry, claim, async (tx, currentActor) => {
      if (currentActor) await publishAccountTurnReceipt(tx, entry.sandbox_id, entry.request_id, resultEnc, result);
      else if (!(await settleCommand(tx, entry, key))) await failTurnReceipt(tx, sandboxId, requestId, true);
    });
    runtimeWakes.notify(SANDBOX_ADMISSION_WAKE);
  } catch (error) {
    if (phase === "publish_receipt" || phase === "dispatch_fence") throw error;
    if (error instanceof ResumeTurnDeferred) return;
    const refusalCode = dispatchFailureCode(error);
    const dbError = error as { errno?: string; code?: string } | null;
    const lockContended = (dbError?.errno ?? dbError?.code) === "55P03";
    const secretRefused =
      error instanceof TemplateLaunchRefusal &&
      (error.reason === "secret_unavailable" || error.reason === "secret_version_changed");
    const outcome = await settleAccountTurn(sql, entry, claim, async (tx, currentActor) => {
      const receipt = await commandOutcome(tx, entry, key);
      if (receipt && (!currentActor || receipt === "busy")) return publishCommand(tx, entry, key, receipt);
      const unchanged = await tx.query<{ stopped_runtime: boolean }>(
        `select (s.status='stopped' and coalesce(${RUNTIME_LANE},false)) as stopped_runtime from public.sandboxes s
        join public.account_turn_queue q on q.sandbox_id=s.id and q.request_id=$2
        where s.id=$1 and q.state='dispatching' and s.lifecycle_generation=q.dispatch_generation
        and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>now()
        and s.activity_lease_id is null
        and (s.status in ('ready','running') or (s.status='stopped'
            and (($3 and (s.provider='modal' or s.boat_runtime)) or ($4 and coalesce(${RUNTIME_LANE},false)))
            and q.queued_generation=s.lifecycle_generation
            and not exists(select 1 from public.runtime_resumes r where r.sandbox_id=s.id and r.request_id=q.request_id)
            and not exists(select 1 from public.jobs j where j.sandbox_id=s.id and j.kind='resume'
              and j.outcome->>'requestId'=q.request_id::text)))
        and not ${QUEUED_DISPATCH_EVIDENCE}
        for update of s,q`,
        [entry.sandbox_id, entry.request_id, secretRefused, handoffRefused || refusalCode !== undefined],
      );
      const target = unchanged.rows[0];
      if (target) {
        const retry =
          currentActor &&
          !target.stopped_runtime &&
          !secretRefused &&
          (lockContended ||
            (error instanceof VaultError && (error.code === "conflict" || error.code === "unavailable")));
        await tx.query(
          `with retried as (update public.account_turn_queue set state=$3,failure_reason=$4,dispatch_generation=null,dispatch_until=null
          where sandbox_id=$1 and request_id=$2 and state='dispatching' returning sandbox_id,account_id)
          delete from public.account_agent_reservations r using retried q where r.sandbox_id=q.sandbox_id and r.account_id=q.account_id
          and not exists(select 1 from public.account_turn_queue other where other.sandbox_id=q.sandbox_id and other.request_id<>$2 and other.state='dispatching')`,
          [
            entry.sandbox_id,
            entry.request_id,
            retry ? "queued" : "failed",
            retry
              ? null
              : "Queued prompt rejected before dispatch; inspect sandbox and account settings before resending.",
          ],
        );
        return retry ? "queued" : "failed";
      } else if (!currentActor) {
        await failTurnReceipt(tx, sandboxId, requestId, true);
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
      return "uncertain";
    });
    if (outcome === "failed") {
      const diagnostic = failureDiagnostic(error);
      const errorClass = error instanceof ToolError ? "ToolError" : diagnostic.errorClass;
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

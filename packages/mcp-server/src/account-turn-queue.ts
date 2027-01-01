import { createHash, randomUUID } from "node:crypto";
import type { SendResult } from "@armada/core/contract";
import {
  ACCOUNT_WORKING_PREDICATE,
  accountCapacityModelSql,
  accountWorkingCountSql,
  decryptSecret,
  encryptSecret,
  type Harness,
  modalLaunchSetupKeySql,
  resolveModelChoice,
  type Sql,
  VaultError,
} from "@armada/core/server";
import { hasTemplatePause } from "./account-template-pause.ts";
import { hasTemplateSteps } from "./account-template-turn.ts";
import { dispatchTurn, requireSendResult, type TurnContext } from "./account-turn-execute.ts";
import {
  CANCELLED_TURN_MESSAGE,
  IDLE_STOP_PENDING,
  LAUNCH_PENDING,
  lockTurnReceiptWrites,
  TURN_LIFECYCLE_WAITING,
  UNCERTAIN_DISPATCH_MESSAGE,
  UNSETTLED_TASK,
} from "./account-turn-recovery.ts";
import type { Caller } from "./caller.ts";
import { UUID } from "./control-input.ts";
import { DOCKER_SEND_REFUSAL, DOCKER_SEND_REQUEST } from "./docker-send-request-schema.ts";
import { assertModalLaunchSetup } from "./jobs/modal-launch-setup.ts";
import type { JobContext } from "./jobs/runner.ts";
import { createJobsStore } from "./jobs/store.ts";
import type { LaunchAuthority } from "./jobs/template-launch-authority.ts";
import { unresolvedResume } from "./modal-launch-handoff.ts";
import { canRepeatPinnedRuntimeSettings, usesHostLaunch } from "./provider-runtime-admission.ts";
import { LATE_PROOF, type PromptMapping, queuedPromptAliases, validatedNativeId } from "./queued-prompt-ids.ts";
import { currentRequestId } from "./request-observability.ts";
import type { RuntimeFollowupInput } from "./runtime-followup.ts";
import { historicalRuntimeResumeReceipt } from "./runtime-resume-receipts.ts";
import { checkSandboxControl, sandboxControlRefusal } from "./sandbox-control-refusal.ts";
import { ToolError } from "./tool-error.ts";

export async function admitTurn(
  context: TurnContext & { accountTurns?: Pick<AccountTurnQueue, "accept"> },
  input: RuntimeFollowupInput,
) {
  await checkSandboxControl(context, input.id, "send");
  if (context.accountTurns) {
    const accepted = await context.accountTurns.accept(context.caller, input);
    if (accepted !== null) return accepted;
  }
  return dispatchTurn(context, input, "direct");
}

type Entry = {
  model: string | null;
  sequence: string;
  queued_generation: string;
  failure_reason: string | null;
  sandbox_id: string;
  request_id: string;
  account_id: string;
  owner_id: string;
  org_id: string;
  actor_epoch: string;
  credential_version: number;
  input_hash: string;
  input_enc: Uint8Array<ArrayBuffer>;
  state: string;
  result_enc: Uint8Array<ArrayBuffer> | null;
  native_prompt_id: string | null;
  conversation_id: string;
};
type DispatchJobEntry = Pick<Entry, "sandbox_id" | "request_id" | "org_id" | "queued_generation">;

const LATE_ACCEPTANCE = `q.state='failed' and q.failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}'
  and q.native_prompt_id is not null and exists (
    select 1 from public.runtime_commands c where c.sandbox_id=q.sandbox_id
      and c.request_id in ('follow_'||q.request_id::text,'docker_prompt_'||q.request_id::text,'resume_'||q.request_id::text)
      and c.accepted_prompt_id::text=q.native_prompt_id)`;

function normalizedTurnInput(input: RuntimeFollowupInput & { request_id: string }) {
  return {
    id: input.id,
    request_id: input.request_id,
    prompt: input.prompt,
    model: input.model,
    reasoning_effort: input.reasoning_effort,
  };
}

export function accountTurnInputDigest(input: RuntimeFollowupInput & { request_id: string }) {
  return createHash("sha256")
    .update(JSON.stringify(normalizedTurnInput(input)))
    .digest("hex");
}

/** Durable encrypted sends. Account locking serializes FIFO admission across server replicas.
 * Native dispatches are never retried: native providers have no idempotent prompt protocol.
 * Runtime-backed lanes reconcile the same durable request under a bounded dispatch lease.
 * An uncertain dispatch retains its slot until lifecycle evidence or an owner stop resolves it. */
export function createAccountTurnQueue(sql: Sql, key: string) {
  const jobs = createJobsStore(sql, key);
  function enqueueDispatchJob(entry: DispatchJobEntry, tx: Sql) {
    return jobs.enqueue(
      "turn_dispatch",
      entry.sandbox_id,
      Number(entry.queued_generation),
      entry.request_id,
      { requestId: entry.request_id },
      { orgId: entry.org_id, maxAttempts: 8 },
      tx,
    );
  }
  async function waitingMessage(accountId: string, sandboxId: string, requestId: string) {
    const model = accountCapacityModelSql("c", "coalesce(q.model,s.model)");
    const row = (
      await sql.query<{
        name: string;
        max_agents: number | null;
        model: string | null;
        model_limit: number | null;
        model_working: string;
        working: string;
        busy: boolean;
        has_slot: boolean;
      }>(
        `select c.name,c.max_agents,${model} as model,(c.model_limits->>${model})::integer as model_limit,${accountWorkingCountSql("c.id", "$2", "coalesce(q.model,s.model)")} as model_working,${accountWorkingCountSql("c.id")} as working,
          (${TURN_LIFECYCLE_WAITING} or s.reconcile_lease_until>now() or s.activity_lease_id is not null
            or (${UNSETTLED_TASK})
            or exists(select 1 from public.account_turn_queue active where active.sandbox_id=s.id and active.state='dispatching')) as busy,
          ((${ACCOUNT_WORKING_PREDICATE}) or exists(
            select 1 from public.account_agent_reservations r where r.sandbox_id=s.id and r.account_id=c.id)) as has_slot
          from public.credentials c join public.sandboxes s on s.credential_id=c.id left join public.account_turn_queue q on q.sandbox_id=s.id and q.request_id=$3::uuid where c.id=$1 and s.id=$2`,
        [accountId, sandboxId, requestId],
      )
    ).rows[0];
    if (row?.busy) return "Prompt accepted; waiting for the current sandbox turn or dispatch to finish.";
    if (row && row.max_agents !== null && !row.has_slot && Number(row.working) >= row.max_agents)
      return `Waiting for a free agent slot on account ${row.name} (${row.working}/${row.max_agents}).`;
    if (row && row.model_limit != null && !row.has_slot && Number(row.model_working) >= row.model_limit)
      return `Waiting for a free agent slot for model ${row.model} on account ${row.name} (${row.model_working}/${row.model_limit}).`;
    return "Prompt accepted; waiting for sandbox dispatch, not an account slot.";
  }
  async function persist(
    caller: Caller,
    input: RuntimeFollowupInput & { request_id: string },
    initialLaunch?: {
      generation: string;
      canDispatch: JobContext["canDispatch"];
      authority?: LaunchAuthority | undefined;
    },
    resumeOnly = false,
    readRetainedReceipt = false,
  ) {
    if (!UUID.test(input.id)) throw new VaultError("not_found", "No owned sandbox.");
    const requestId = input.request_id;
    const normalized = normalizedTurnInput(input);
    const hash = accountTurnInputDigest(input);
    // The first insert owns correlation. Keep it outside the idempotency hash.
    const sealed = await encryptSecret(
      JSON.stringify({
        ...normalized,
        correlationId: currentRequestId(),
        ...(initialLaunch?.authority ? { launchAuthority: initialLaunch.authority } : {}),
      }),
      key,
    );
    if (!sql.transaction) throw new VaultError("unavailable", "Transactional account admission unavailable.");
    return sql.transaction(async (tx) => {
      const target = (
        await tx.query<{
          status: string;
          status_reason: string | null;
          preservation_note: string | null;
          application_secret_tainted: boolean;
          expires_at: string | null;
          harness: Harness;
          provider: string;
          boat_runtime: boolean;
          runtime_transport: string | null;
          model: string | null;
          reasoning_effort: string | null;
          credential_id: string | null;
          credential_version: number;
          org_id: string;
          launch_setup_state: string | null;
          ordered: boolean;
        }>(
          `select s.status,s.status_reason,s.preservation_note,s.application_secret_tainted,s.expires_at,s.harness,s.provider,s.boat_runtime,
                  s.runtime_transport,s.model,s.reasoning_effort,s.credential_id,s.credential_version,s.org_id,
                  (not $3::boolean and ${hasTemplateSteps("s.id")}) as ordered,
                  case when not $3::boolean then (
                    select j.state from public.jobs j where j.idem_key=${modalLaunchSetupKeySql()}
                  ) end as launch_setup_state
           from public.sandboxes s
           join public.members m on m.org_id=s.org_id and m.user_id=$2
           where s.id=$1 and s.owner_id=$2 and s.deleted_at is null`,
          [input.id, caller.userId, initialLaunch !== undefined],
        )
      ).rows[0];
      if (!target || !caller.orgs.some((org) => org.orgId === target.org_id))
        throw new VaultError("not_found", "No owned sandbox.");
      if (readRetainedReceipt && (target.boat_runtime || target.runtime_transport === "dialout")) {
        const historical = await historicalRuntimeResumeReceipt(tx, caller, {
          id: input.id,
          requestId,
          prompt: input.prompt,
        });
        if (historical) {
          const repeatPinned = canRepeatPinnedRuntimeSettings(target.provider);
          if (
            (input.model !== undefined && (!repeatPinned || input.model !== target.model)) ||
            (input.reasoning_effort !== undefined &&
              (!repeatPinned || input.reasoning_effort !== target.reasoning_effort))
          )
            throw new VaultError("invalid", "Runtime follow-up uses the launch model and effort.");
          return { historical };
        }
        const {
          rows: [accepted],
        } = await tx.query<Entry>(
          `select q.* from public.account_turn_queue q join public.mcp_actor_epochs e
             on e.org_id=q.org_id and e.user_id=q.owner_id and e.epoch=q.actor_epoch
           join public.jobs j on j.sandbox_id=q.sandbox_id and j.generation=q.queued_generation+1
             and j.kind='resume' and j.state='done' and j.generation=q.dispatch_generation
           where q.sandbox_id=$1 and q.request_id=$2 and q.owner_id=$3 and q.org_id=$4 and q.result_enc is not null`,
          [input.id, requestId, caller.userId, target.org_id],
        );
        if (accepted) {
          if (accepted.input_hash !== hash)
            throw new VaultError("conflict", "Reuse the original request_id and identical input.");
          return accepted;
        }
      }
      const refusal = sandboxControlRefusal(
        {
          ...target,
          statusReason: target.status_reason,
          preservationNote: target.preservation_note,
          applicationSecretTainted: target.application_secret_tainted,
          expiresAt: target.expires_at,
          boatRuntime: target.boat_runtime,
          modalTransport: target.runtime_transport,
        },
        new Date(),
      );
      if (refusal) throw new VaultError("conflict", refusal);
      if (target.launch_setup_state === "failed") assertModalLaunchSetup(target.launch_setup_state);
      // Docker admission rules apply to the normalized request before anything is persisted. A keyless
      // send keeps its server-generated request_id, as installed clients (earlier iOS builds) rely on.
      const hostLaunch = usesHostLaunch(target.provider);
      const enrolled = target.boat_runtime || target.runtime_transport === "dialout" || hostLaunch;
      if (hostLaunch && !DOCKER_SEND_REQUEST.safeParse(normalized).success)
        throw new ToolError("invalid_request", DOCKER_SEND_REFUSAL);
      if (!input.prompt.trim()) throw new VaultError("invalid", "The prompt is empty.");
      if (!target.credential_id) return null;
      if (enrolled) {
        const repeatPinned = canRepeatPinnedRuntimeSettings(target.provider);
        if (
          (input.model !== undefined && (!repeatPinned || input.model !== target.model)) ||
          (input.reasoning_effort !== undefined &&
            (!repeatPinned || input.reasoning_effort !== target.reasoning_effort))
        )
          throw new VaultError("invalid", "Runtime follow-up uses the launch model and effort.");
        if (Buffer.byteLength(input.prompt) > 262144) throw new VaultError("invalid", "The prompt is too large.");
      }
      if (!enrolled && (input.model !== undefined || input.reasoning_effort !== undefined)) {
        resolveModelChoice(
          target.harness,
          { model: input.model, reasoningEffort: input.reasoning_effort },
          target.model && target.reasoning_effort
            ? { model: target.model, reasoningEffort: target.reasoning_effort }
            : undefined,
        );
      }
      if (target.boat_runtime && (resumeOnly || target.status === "stopped")) {
        await lockTurnReceiptWrites(tx);
      }
      const member = (
        await tx.query<{ epoch: string }>(
          `select e.epoch::text from public.members m join public.mcp_actor_epochs e using(org_id,user_id)
         where m.org_id=$1 and m.user_id=$2 for share of m`,
          [target.org_id, caller.userId],
        )
      ).rows[0];
      if (!member) throw new VaultError("not_found", "Sandbox membership was revoked.");
      const credential = await tx.query(
        `select id from public.credentials where id=$1 and version=$2 and status='active'
         and (expires_at is null or expires_at>now())
         and ((scope='user' and owner_id=$3) or (scope='org' and owner_id=$4)) for update`,
        [target.credential_id, target.credential_version, caller.userId, target.org_id],
      );
      if (!credential.rows.length && !target.ordered)
        throw new VaultError("not_found", "Pinned account is no longer authorized.");
      if (initialLaunch) {
        const { rows: sandboxes } = await tx.query(
          `select id from public.sandboxes
           where id=$1 and lifecycle_generation=$2 and org_id=$3 and owner_id=$4
             and (runtime_transport='dialout' or boat_runtime) and provider_sandbox_id is not null
             and status in ('ready','running') and stop_requested_at is null and deleted_at is null
             and expires_at>clock_timestamp() for update`,
          [input.id, initialLaunch.generation, target.org_id, caller.userId],
        );
        if (!sandboxes.length) return null;
        // WARNING: Read after locking because ticket rotation can change the receipt without updating the sandbox.
        const { rows: enrolled } = await tx.query(
          `select sandbox_id from public.runtime_enrolments
           where sandbox_id=$1 and lifecycle_generation=$2 and runtime_hash is not null`,
          [input.id, initialLaunch.generation],
        );
        if (!enrolled.length || !(await initialLaunch.canDispatch(tx))) return null;
      }
      let saved = (
        await tx.query<Entry>("select * from public.account_turn_queue where sandbox_id=$1 and request_id=$2", [
          input.id,
          requestId,
        ])
      ).rows[0];
      if (
        saved &&
        (saved.owner_id !== caller.userId || saved.input_hash !== hash || String(saved.actor_epoch) !== member.epoch)
      )
        throw new VaultError("conflict", "Reuse the original request_id and identical input.");
      if (!saved) {
        const sandbox = await tx.query<Record<string, unknown> & { conversation_ids: string[] }>(
          `select id,status,provider,status_reason,preservation_note,application_secret_tainted,expires_at,boat_runtime,runtime_transport,conversation_ids, ${unresolvedResume("s")} as resuming from public.sandboxes s where id=$1 and credential_id=$2 and credential_version=$3
           and deleted_at is null and expires_at>now()
           and (status='stopping' or (stop_requested_at is null
             and (status in ('ready','running','stopped') or (status='starting' and (${LAUNCH_PENDING} or ${unresolvedResume("s")}))))) for update`,
          [input.id, target.credential_id, target.credential_version],
        );
        const locked = sandbox.rows[0];
        if (!locked || (resumeOnly && locked.status !== "stopped" && !locked.resuming))
          throw new VaultError("conflict", "Sandbox cannot accept a retained resume prompt.");
        if (locked.status === "stopping") {
          // WARNING: Reading the journal before taking the lock can miss a concurrent stop admission.
          const pending = await tx.query(
            `select 1 from public.sandboxes s where id=$1 and expires_at>clock_timestamp() and ${IDLE_STOP_PENDING}`,
            [input.id],
          );
          if (!pending.rows.length) throw new VaultError("conflict", "Sandbox cannot accept a queued prompt.");
        } else if (locked.status !== "stopped" && !locked.resuming) {
          const checkpoint = (
            await tx.query<{ merge_stop: boolean }>(
              `select p.merge_stop from public.runtime_checkpoints p join public.runtime_enrolments r
               on r.sandbox_id=p.sandbox_id and r.epoch=p.epoch where p.sandbox_id=$1`,
              [input.id],
            )
          ).rows[0];
          if (checkpoint && !(target.ordered && !checkpoint.merge_stop && (await hasTemplatePause(tx, input.id))))
            throw new VaultError(
              "conflict",
              checkpoint.merge_stop
                ? "Sandbox is stopping after its pull requests were merged."
                : "Sandbox is checkpointing. Wait for a confirmed retained stop before sending.",
            );
        }
        const lockedRefusal = sandboxControlRefusal(
          {
            status: String(locked.status),
            provider: String(locked.provider),
            statusReason: locked.status_reason as string | null,
            preservationNote: locked.preservation_note as string | null,
            applicationSecretTainted: !!locked.application_secret_tainted,
            expiresAt: locked.expires_at as string | null,
            boatRuntime: !!locked.boat_runtime,
            modalTransport: locked.runtime_transport as string | null,
          },
          new Date(),
        );
        if (lockedRefusal) throw new VaultError("conflict", lockedRefusal);
        const currentConversation = locked.conversation_ids.at(-1);
        saved = (
          await tx.query<Entry>(
            `insert into public.account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,input_hash,input_enc,conversation_id,model,queued_generation)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,(select lifecycle_generation from public.sandboxes where id=$1)-$12) returning *`,
            [
              input.id,
              requestId,
              target.credential_id,
              caller.userId,
              target.org_id,
              member.epoch,
              target.credential_version,
              hash,
              sealed,
              currentConversation ?? `first_${requestId}`,
              input.model ?? target.model,
              locked.resuming ? 1 : 0,
            ],
          )
        ).rows[0]!;
        await enqueueDispatchJob(saved, tx);
        if (initialLaunch && !(await initialLaunch.canDispatch(tx)))
          throw new Error("Modal initial turn lost its job lease before queue commit.");
      }
      return saved;
    });
  }
  const accept: (
    caller: Caller,
    input: RuntimeFollowupInput,
    options?: { resumeOnly?: boolean },
  ) => Promise<SendResult | null> = async (caller, input, { resumeOnly = false } = {}) => {
    const requestId = input.request_id?.toLowerCase() ?? randomUUID();
    const entry = await persist(
      caller,
      { ...input, request_id: requestId },
      undefined,
      resumeOnly,
      Boolean(input.request_id),
    ).catch((error: unknown) => {
      const lock = error as { errno?: string; code?: string } | null;
      if ((lock?.errno ?? lock?.code) === "55P03")
        throw new VaultError("conflict", "Sandbox admission is busy. Retry with the same request ID.");
      throw error;
    });
    if (!entry) return null;
    if ("historical" in entry) return entry.historical;
    if (entry.result_enc) {
      const receipt: unknown = JSON.parse(await decryptSecret(entry.result_enc, key));
      requireSendResult(receipt);
      return receipt;
    }
    if (entry.state === "failed" && entry.failure_reason === UNCERTAIN_DISPATCH_MESSAGE)
      throw new VaultError("conflict", "Dispatch receipt uncertain. Check status with the original request ID.");
    if (entry.state === "failed")
      throw new VaultError("conflict", "Queued prompt was cancelled; inspect sandbox status.");
    return {
      id: input.id,
      requestId,
      promptId: requestId,
      conversationId: entry.conversation_id,
      status: "queued",
      statusMessage: await waitingMessage(entry.account_id, input.id, entry.request_id),
    };
  };
  return {
    accept,
    async acceptInitialLaunch(
      caller: Caller,
      input: { id: string; request_id: string; prompt: string },
      generation: string,
      canDispatch: JobContext["canDispatch"],
      authority?: LaunchAuthority,
    ) {
      return Boolean(await persist(caller, input, { generation, canDispatch, authority }));
    },
    async cancelQueued(caller: Caller, sandboxId: string) {
      if (!UUID.test(sandboxId)) return;
      await sql.query(
        `update public.account_turn_queue q set state='failed',failure_reason='${CANCELLED_TURN_MESSAGE}'
        from public.sandboxes s join public.members m on m.org_id=s.org_id and m.user_id=$2
        where q.sandbox_id=s.id and s.id=$1 and s.owner_id=$2 and q.owner_id=$2 and q.state in ('queued','dispatching')
        and s.org_id=any($3::uuid[])`,
        [sandboxId, caller.userId, caller.orgs.map((org) => org.orgId)],
      );
    },
    // Keep provider journals and accounting native; translate only at the public boundary.
    async publicPromptIdsBatch(caller: Caller, requests: { sandboxId: string; nativeIds: string[] }[]) {
      const ids = new Map<string, Map<string, string>>();
      const wanted = new Map(
        requests
          .filter((r) => r.nativeIds.length && UUID.test(r.sandboxId))
          .map((r) => [r.sandboxId, new Set(r.nativeIds)]),
      );
      if (!wanted.size) return ids;
      const rows = (
        await sql.query<PromptMapping>(
          `select q.sandbox_id,q.request_id,q.result_enc,q.native_prompt_id,proof.* from public.account_turn_queue q
         join public.members m on m.org_id=q.org_id and m.user_id=$2
         join public.sandboxes s on s.id=q.sandbox_id
         ${LATE_PROOF}
         where q.sandbox_id=any($1::uuid[]) and (s.visibility='org' or s.owner_id=$2) and q.org_id=any($3::uuid[])
         and (q.result_enc is not null or (${LATE_ACCEPTANCE})) order by q.sequence`,
          [[...wanted.keys()], caller.userId, caller.orgs.map((org) => org.orgId)],
        )
      ).rows;
      const bySandbox = new Map<string, typeof rows>();
      for (const row of rows) {
        const group = bySandbox.get(row.sandbox_id) ?? [];
        group.push(row);
        bySandbox.set(row.sandbox_id, group);
      }
      for (const [sandboxId, nativeIds] of wanted) {
        const receipts = bySandbox.get(sandboxId.toLowerCase()) ?? [];
        const aliases = await queuedPromptAliases(receipts, key);
        for (const row of receipts) {
          if (row.result_enc || !row.native_prompt_id || !nativeIds.has(row.native_prompt_id)) continue;
          const nativeId = await validatedNativeId(row, key);
          if (nativeId) aliases.set(nativeId, row.request_id);
        }
        ids.set(sandboxId, new Map([...aliases].filter(([nativeId]) => nativeIds.has(nativeId))));
      }
      return ids;
    },
    async publicPromptIds(caller: Caller, sandboxId: string, nativeIds: string[]) {
      return (
        (await this.publicPromptIdsBatch(caller, [{ sandboxId, nativeIds }])).get(sandboxId) ??
        new Map<string, string>()
      );
    },
    async status(caller: Caller, sandboxId: string, promptId?: string) {
      if (!UUID.test(sandboxId) || (promptId && !UUID.test(promptId))) return null;
      promptId = promptId?.toLowerCase();
      const row = (
        await sql.query<Entry & PromptMapping>(
          `select q.sandbox_id,q.org_id,q.account_id,q.request_id,q.conversation_id,q.state,q.failure_reason,q.result_enc,
         proof.*,case when ${LATE_ACCEPTANCE} then q.native_prompt_id end as native_prompt_id
         from public.account_turn_queue q join public.members m on m.org_id=q.org_id and m.user_id=$2
         join public.sandboxes s on s.id=q.sandbox_id
         ${LATE_PROOF}
         where q.sandbox_id=$1 and (s.visibility='org' or s.owner_id=$2) and ($3::uuid is null or q.request_id=$3::uuid)
         order by q.sequence desc limit 1`,
          [sandboxId, caller.userId, promptId || null],
        )
      ).rows[0];
      if (!row || !caller.orgs.some((org) => org.orgId === row.org_id) || (promptId && row.request_id !== promptId))
        return null;
      const nativePromptId: string | null = row.result_enc
        ? JSON.parse(await decryptSecret(row.result_enc, key)).promptId
        : await validatedNativeId(row, key);
      if (nativePromptId) return { nativePromptId, ...(!promptId ? { publicPromptId: row.request_id } : {}) };
      return {
        requestId: row.request_id,
        conversationId: row.conversation_id,
        failed: row.state === "failed",
        message:
          row.state === "failed"
            ? (row.failure_reason ?? "Queued prompt was cancelled.")
            : row.state === "dispatching"
              ? "Prompt dispatch is pending; inspect status before sending another request."
              : await waitingMessage(row.account_id, row.sandbox_id, row.request_id),
      };
    },
  };
}
export type AccountTurnQueue = ReturnType<typeof createAccountTurnQueue>;

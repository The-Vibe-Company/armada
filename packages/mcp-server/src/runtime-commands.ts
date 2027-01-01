import type { RunnerRequest } from "@armada/agent-runtime";
import { PROMPT_STATUSES, type Sql } from "@armada/core";
import { sandboxOperations } from "@armada/core/contract";
import { decryptSecret, encryptSecret } from "@armada/core/server";
import { type CommandEntry, publishCommand } from "./account-turn-receipt.ts";
import { CANCELLED_TURN_MESSAGE, RUNTIME_LANE, UNCERTAIN_DISPATCH_MESSAGE } from "./account-turn-recovery.ts";
import { UUID } from "./control-input.ts";
import type { Route } from "./http.ts";
import { dockerStopPending } from "./jobs/store.ts";
import { lockOwnedLaunchAccount } from "./launch-credit.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import {
  currentRequestId,
  noteAdmission,
  observeProviderCall,
  recordOperatorDiagnostic,
} from "./request-observability.ts";
import {
  authorityExtensionPrefix,
  dispatchableRuntimeCommand,
  liveAuthorityExtension,
} from "./runtime-authority-extension.ts";
import {
  type createRuntimeEnrolments,
  liveRuntime,
  RuntimeEnrolmentDenied,
  type RuntimeOwnerScope,
} from "./runtime-enrolment.ts";
import { runtimeHttpFailure } from "./runtime-http-failure.ts";
import { expiredRuntimeRead, runtimeRead, runtimeReadDeadline, runtimeReadQueueBusy } from "./runtime-reads.ts";
import { logWorkspaceCommand } from "./runtime-workspace-diagnostics.ts";
import { recordDockerPromptAccepted, settleRuntimeTurn } from "./sandbox-lifecycle.ts";
import {
  deferTransactionWake,
  EVENT_NOTIFY_CHANNEL,
  remoteReplyKey,
  runtimeNotifyPayload,
  runtimeWakes,
  waitForTimeout,
} from "./wake-bus.ts";

const MAX_COMMAND = 1048576;
const MAX_REPLY = MAX_COMMAND * 2;
const DELIVERY_LOCK_TIMEOUT_MS = 2000;

export class RuntimeCommandConflict extends Error {
  override readonly name: string = "RuntimeCommandConflict";

  constructor() {
    super("runtime_command_conflict");
  }
}
/** Refused before admission: no row exists for this request ID, so nothing can execute. */
export class RuntimeCommandRefused extends RuntimeCommandConflict {
  override readonly name = "RuntimeCommandRefused";
}
export class RuntimeCommandPending extends Error {
  override readonly name = "RuntimeCommandPending";

  constructor() {
    super("runtime_command_pending");
  }
}
async function assertAdmittedClaim(tx: Sql, assertClaim?: (tx: Sql) => Promise<void>) {
  try {
    await assertClaim?.(tx);
  } catch (error) {
    if (error instanceof RuntimeCommandRefused) throw new RuntimeCommandConflict();
    throw error;
  }
}

interface RuntimeCommandReply {
  epoch: string;
  requestId: string;
  status: number;
  body: Record<string, unknown>;
}
interface Clock {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}
const clock: Clock = {
  now: () => Date.now(),
  wait: waitForTimeout,
};
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function readRuntimeCommandSuccess(reply: RuntimeCommandReply, epoch: string, requestId: string) {
  if (
    reply.epoch === epoch &&
    reply.requestId === requestId &&
    reply.status === 200 &&
    reply.body.version === 1 &&
    reply.body.requestId === requestId &&
    record(reply.body.result) &&
    !Object.hasOwn(reply.body, "error")
  )
    return reply.body.result;
}

export function readDockerPromptReceipt(reply: RuntimeCommandReply, epoch: string, requestId: string) {
  const result = readRuntimeCommandSuccess(reply, epoch, requestId);
  if (!result) return;
  const { promptId, conversationId } = result;
  const status = PROMPT_STATUSES.find((candidate) => candidate === result.status);
  if (
    typeof promptId === "string" &&
    UUID.test(promptId) &&
    promptId === promptId.toLowerCase() &&
    typeof conversationId === "string" &&
    UUID.test(conversationId) &&
    conversationId === conversationId.toLowerCase() &&
    status
  )
    return { promptId, conversationId, status };
}

export type CommandEvidence = Pick<CommandEntry, "sandbox_id" | "request_id"> & {
  command_id: string;
  epoch: string;
  input_enc: Uint8Array<ArrayBuffer>;
  request_enc: Uint8Array<ArrayBuffer>;
  reply_enc: Uint8Array<ArrayBuffer> | null;
  matches_native: boolean;
  unambiguous: boolean;
  accepted_id: string | null;
  provider: string;
  conversation_ids: string[];
};

function queuedInGeneration(generation: string) {
  return `(q.queued_generation=${generation} or
    (q.queued_generation=${generation}-1 and exists(
      select 1 from public.sandbox_transitions t
      where t.sandbox_id=q.sandbox_id and t.generation=${generation}
        and t.actor='resume_admission' and t.code='runtime_resume_job_admitted' and t.to_status='starting'
    )))`;
}

// A stopped credential change advances generation without a state transition.
// Only a completed checkpoint matching the next resume can bridge that gap.
// Physical stop can clear dispatch_generation before the worker retires.
const RETAINED_COMMAND = `q.dispatch_generation is null and c.epoch<=e.epoch
  and exists(
    select 1 from public.sandbox_transitions stopped
    join public.sandbox_transitions wake on wake.sandbox_id=stopped.sandbox_id and wake.id>stopped.id
      and wake.generation>stopped.generation and wake.generation<=s.lifecycle_generation
      and wake.actor='resume_admission' and wake.code='runtime_resume_job_admitted' and wake.to_status='starting'
    left join public.runtime_checkpoints checkpoint on checkpoint.sandbox_id=stopped.sandbox_id
      and checkpoint.epoch=c.epoch and checkpoint.completed_at between c.created_at and stopped.at
    where stopped.sandbox_id=q.sandbox_id and stopped.actor='lifecycle_runner'
      and stopped.to_status='stopped' and c.created_at<=stopped.at
      and ${queuedInGeneration("stopped.generation-1")}
      and ((stopped.code='owner_stop_settled' and q.state='failed' and checkpoint.epoch is not null)
        or (stopped.code='docker_stop_completed' and wake.from_status='stopped'
          and (q.state='failed' or (q.state='dispatching' and exists(
            select 1 from public.runtime_idle_turns t
            where t.sandbox_id=q.sandbox_id and t.prompt_id=q.native_prompt_id and t.settled
          )))
          and not exists(select 1 from public.sandbox_transitions intervening
            where intervening.sandbox_id=stopped.sandbox_id and intervening.id>stopped.id and intervening.id<wake.id)
          and exists(
            select 1 from public.jobs j
            cross join lateral (select coalesce(j.outcome->'evidence',j.outcome)->'checkpoint' as proof) resume
            where j.sandbox_id=wake.sandbox_id and j.org_id=q.org_id and j.kind='resume' and j.generation=wake.generation
              and resume.proof->>'epoch'=c.epoch::text and resume.proof->>'target'=(c.epoch+1)::text
              and ((checkpoint.epoch is null and wake.generation=stopped.generation+1)
                or resume.proof->>'watermark'=checkpoint.watermark::text)
          )))
      and not exists(select 1 from public.sandbox_transitions prior
        where prior.sandbox_id=stopped.sandbox_id and prior.id<stopped.id and prior.at>c.created_at
          and prior.to_status='starting')
  )`;

export function commandEvidence(purpose: "dispatch" | "projection" | "history") {
  const currentBinding = "q.account_id=s.credential_id and q.credential_version=s.credential_version";
  const retiredDispatch = `q.dispatch_generation is null and s.stopped_at is not null
    and e.lifecycle_generation<s.lifecycle_generation`;
  const binding = purpose === "history" ? `((${currentBinding}) or (${retiredDispatch}))` : currentBinding;
  const generation =
    purpose !== "dispatch"
      ? `e.lifecycle_generation<=s.lifecycle_generation and (
           q.dispatch_generation=e.lifecycle_generation or
           (q.dispatch_generation is null and (s.stopped_at is not null or
             (q.failure_reason='${CANCELLED_TURN_MESSAGE}' and exists(
               select 1 from public.runtime_idle_turns t
               where t.sandbox_id=q.sandbox_id and t.prompt_id=q.native_prompt_id and t.settled
             ))) and ${queuedInGeneration("e.lifecycle_generation")})
         )`
      : "e.lifecycle_generation=s.lifecycle_generation and q.dispatch_generation=s.lifecycle_generation";
  const enrolled = `c.epoch=e.epoch and ${binding} and ${generation}`;
  const matching = purpose === "history" ? `((${enrolled}) or (${RETAINED_COMMAND}))` : enrolled;
  return `select q.input_enc,c.request_id as command_id,c.epoch::text,c.request_enc,c.result_enc as reply_enc,c.accepted_prompt_id::text as accepted_id,
      (c.accepted_prompt_id::text is not distinct from q.native_prompt_id or (q.state='failed' and q.native_prompt_id is null)) as matches_native,
      s.provider,s.conversation_ids,count(*) over()=1 as unambiguous
    from public.runtime_enrolments e
    join public.runtime_commands c on c.sandbox_id=e.sandbox_id
    where e.sandbox_id=s.id and ${RUNTIME_LANE}
      and q.org_id=s.org_id and q.owner_id=s.owner_id and ${matching}
      and c.request_id in ('docker_prompt_'||q.request_id::text,'follow_'||q.request_id::text)
    limit 1`;
}

// WARNING: Replaying a send can acquire activity or publish a task under revoked authority.
export async function commandOutcome(
  tx: Sql,
  entry: Pick<CommandEntry, "sandbox_id" | "request_id">,
  key: string,
  late = false,
) {
  const { rows } = await tx.query<CommandEvidence>(
    `select q.sandbox_id,q.request_id,proof.* from public.account_turn_queue q
       join public.sandboxes s on s.id=q.sandbox_id
       cross join lateral (${commandEvidence("dispatch")}) proof
       where q.sandbox_id=$1 and q.request_id=$2 and q.state=$3`,
    [entry.sandbox_id, entry.request_id, late ? "failed" : "dispatching"],
  );
  if (rows[0]) return readCommandOutcome(rows[0], key);
}

export async function readCommandOutcome(command: CommandEvidence, key: string, purpose: "read" | "prune" = "read") {
  if (!command.unambiguous || !command.reply_enc || !command.matches_native) return;
  let inputText: string, requestText: string, replyText: string;
  try {
    inputText = await decryptSecret(command.input_enc, key);
    requestText = await decryptSecret(command.request_enc, key);
    replyText = await decryptSecret(command.reply_enc, key);
  } catch (error) {
    if (purpose === "prune") throw error;
    return;
  }
  try {
    const saved = JSON.parse(inputText);
    const request = JSON.parse(requestText);
    const reply = JSON.parse(replyText);
    const host = usesHostLaunch(command.provider);
    const conversation = request.input.conversationId ?? (host ? reply.body?.result?.conversationId : undefined);
    if (command.command_id !== (host ? "docker_prompt_" : "follow_") + command.request_id) return;
    if (
      saved.id.toLowerCase() !== command.sandbox_id ||
      saved.request_id !== command.request_id ||
      request.version !== 1 ||
      request.op !== "prompt" ||
      request.requestId !== command.command_id ||
      request.sandboxId !== command.sandbox_id ||
      request.input.sandboxId !== command.sandbox_id ||
      request.input.text !== saved.prompt ||
      (command.conversation_ids.length > 0 && conversation !== command.conversation_ids.at(-1)) ||
      (!host && !command.conversation_ids.length && request.input.conversationId !== `first_${command.request_id}`)
    )
      return;
    if (
      command.accepted_id === null &&
      reply.epoch === command.epoch &&
      reply.requestId === command.command_id &&
      reply.status === 409 &&
      (reply.body?.error === "conversation_busy" || reply.body?.error === "native_auth_writer_busy") &&
      (Object.keys(reply.body).length === 1 ||
        (host &&
          reply.body.version === 1 &&
          reply.body.requestId === command.command_id &&
          Object.keys(reply.body).length === 3))
    )
      return "busy";
    const read = host ? readDockerPromptReceipt : readRuntimeCommandSuccess;
    const accepted = read(reply, command.epoch, command.command_id);
    if (
      !accepted ||
      accepted.promptId !== command.accepted_id ||
      (request.input.conversationId !== undefined && request.input.conversationId !== accepted.conversationId)
    )
      return;
    const receipt = sandboxOperations.sendPrompt.output.safeParse({
      id: command.sandbox_id,
      requestId: command.request_id,
      promptId: accepted.promptId,
      conversationId: accepted.conversationId,
      status: accepted.status,
      runtime: { kind: "armada", epoch: command.epoch },
    });
    if (receipt.success) return receipt.data;
  } catch {
    return undefined;
  }
}

async function settleLateCommand(tx: Sql, sandboxId: string, requestId: string, key: string) {
  const {
    rows: [turn],
  } = await tx.query<CommandEntry>(
    `select sandbox_id,request_id,dispatch_generation::text from public.account_turn_queue
       where sandbox_id=$1 and request_id=$2 and state='failed' and failure_reason=$3
         and dispatch_generation is not null for update`,
    [sandboxId, requestId, UNCERTAIN_DISPATCH_MESSAGE],
  );
  if (!turn) return false;
  const receipt = await commandOutcome(tx, turn, key, true);
  if (receipt) await publishCommand(tx, turn, key, receipt, true);
  return true;
}

function requestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
async function body(request: Request): Promise<unknown> {
  if (!request.body) throw new RuntimeCommandConflict();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.byteLength;
    if (length > MAX_REPLY) throw new RuntimeCommandConflict();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RuntimeCommandConflict();
  }
}

/** All payload I/O is under the existing member -> sandbox -> epoch transaction fence. */
export function createRuntimeCommands(
  authority: ReturnType<typeof createRuntimeEnrolments>,
  key: string,
  time: Clock = clock,
  pollShutdown?: AbortSignal,
) {
  async function enqueueCommand(
    ownerId: string,
    request: RunnerRequest,
    expectedEpoch?: string,
    assertClaim?: (tx: Sql) => Promise<void>,
    resolveSkillpackKey?: (tx: Sql) => Promise<string>,
    extensionLeaseEpoch?: string,
  ) {
    if (request.version !== 1 || !requestId(request.requestId) || typeof request.op !== "string")
      throw new RuntimeCommandRefused();
    if (
      request.op === "extendCommandAuthority"
        ? extensionLeaseEpoch === undefined
        : request.requestId.startsWith(authorityExtensionPrefix)
    )
      throw new RuntimeCommandRefused();
    const resourceDeadline = /^resources_(\d{1,16})_/.exec(request.requestId)?.[1];
    if (request.op === "resourceObservation" ? !resourceDeadline : request.requestId.startsWith("resources_"))
      throw new RuntimeCommandRefused();
    const gitWork = request.op === "readGitWork";
    if (gitWork && (!assertClaim || !/^outputs_\d{1,16}_git_[a-f0-9]{32}$/.test(request.requestId)))
      throw new RuntimeCommandRefused();
    if (
      request.op === "readOutputs" || gitWork
        ? !/^outputs_\d{1,16}_/.test(request.requestId)
        : request.requestId.startsWith("outputs_")
    )
      throw new RuntimeCommandRefused();
    if (resolveSkillpackKey && (request.op !== "installSkills" || request.input.key !== undefined))
      throw new RuntimeCommandRefused();
    const serialize = (skillpackKey?: string) =>
      JSON.stringify(
        request.op === "installSkills" && skillpackKey !== undefined
          ? { ...request, input: { ...request.input, key: skillpackKey } }
          : request,
      );
    const original = serialize();
    const encode = (command: string) =>
      extensionLeaseEpoch === undefined ? command : JSON.stringify({ command, extensionLeaseEpoch });
    if (Buffer.byteLength(original) > MAX_COMMAND) throw new RuntimeCommandRefused();
    const sealed = resolveSkillpackKey ? undefined : await encryptSecret(encode(original), key);
    const wakeKeys = [`socket:${request.sandboxId}`, `poll:${request.sandboxId}`];
    let deferred = false;
    const admitted = await authority.withOwner(request.sandboxId, ownerId, async (tx, scope) => {
      const isExtension = extensionLeaseEpoch !== undefined;
      if (!isExtension) await assertClaim?.(tx);
      // Application-secret taint forbids file egress: never admit or replay an output read (row
      // locked here). A stored reply may predate the taint, and a read has no effect to reconcile.
      if (
        (request.op === "readOutputs" || gitWork) &&
        (await tx.query("select 1 from public.sandboxes where id=$1 and application_secret_tainted", [scope.sandboxId]))
          .rows.length
      )
        throw new RuntimeCommandRefused();
      // The durable request identity decides first. A row with this ID was admitted and may have
      // executed, so no fence below may report it as a definite refusal.
      const previous = (
        await tx.query<{ epoch: string; request_enc: Uint8Array<ArrayBuffer> }>(
          request.op === "exec" && UUID.test(request.requestId)
            ? "select epoch::text,request_enc from public.runtime_commands where sandbox_id=$1 and lower(request_id)=lower($2)"
            : "select epoch::text,request_enc from public.runtime_commands where sandbox_id=$1 and request_id=$2",
          [scope.sandboxId, request.requestId],
        )
      ).rows[0];
      if (previous) {
        if (isExtension) await assertAdmittedClaim(tx, assertClaim);
        if (previous.epoch !== scope.epoch || (expectedEpoch !== undefined && scope.epoch !== expectedEpoch))
          throw new RuntimeCommandConflict();
        const encoded = await decryptSecret(previous.request_enc, key);
        const extension = extensionLeaseEpoch === undefined ? undefined : JSON.parse(encoded);
        const stored = extension ? extension.command : encoded;
        const storedKey = resolveSkillpackKey ? JSON.parse(stored).input?.key : undefined;
        if (resolveSkillpackKey && typeof storedKey !== "string") throw new RuntimeCommandConflict();
        if (stored !== serialize(storedKey)) throw new RuntimeCommandConflict();
        // An identical replay in the current epoch reconciles with the stored command: it adds no
        // work, so the checkpoint fence does not apply and the caller reads the stored reply.
        const rebound = extension && extension.extensionLeaseEpoch !== extensionLeaseEpoch;
        if (rebound) {
          const updated = await tx.query(
            `update public.runtime_commands set request_enc=$3
             where sandbox_id=$1 and request_id=$2 and result_enc is null returning request_id,pg_catalog.pg_notify($4,$5)`,
            [
              scope.sandboxId,
              request.requestId,
              sealed,
              EVENT_NOTIFY_CHANNEL,
              runtimeNotifyPayload("command", scope.sandboxId),
            ],
          );
          if (updated.rows.length) {
            for (const wakeKey of wakeKeys) deferred = deferTransactionWake(tx, wakeKey);
          }
        }
        if (isExtension) await assertAdmittedClaim(tx, assertClaim);
        else await assertClaim?.(tx);
        return { epoch: scope.epoch, requestId: request.requestId, provider: scope.provider, fresh: Boolean(rebound) };
      }
      // Every fence below refuses new work before any row is written: a definite refusal.
      if (isExtension) await assertClaim?.(tx);
      if (expectedEpoch !== undefined && scope.epoch !== expectedEpoch) throw new RuntimeCommandRefused();
      const privateDeadline = gitWork ? runtimeReadDeadline(request.requestId) : resourceDeadline;
      if (
        privateDeadline !== undefined &&
        (Number(privateDeadline) <= time.now() || (await runtimeReadQueueBusy(tx, scope.sandboxId, time.now(), 0)))
      )
        throw new RuntimeCommandRefused();
      // Checkpoint intent fences every mutation entry point, including Docker.
      if (
        ![
          "checkpoint",
          "scrubOrchestratorEpoch",
          "events",
          "health",
          "getPrompt",
          "getExec",
          "observeOrchestrator",
          "readOutputs",
        ].includes(request.op) &&
        (
          await tx.query("select 1 from public.runtime_checkpoints where sandbox_id=$1 and epoch=$2", [
            scope.sandboxId,
            scope.epoch,
          ])
        ).rows.length
      )
        throw new RuntimeCommandRefused();
      const serialized = resolveSkillpackKey ? serialize(await resolveSkillpackKey(tx)) : original;
      // Include BOTH published wire envelopes, not merely the inner RunnerRequest.
      // A head-of-line command must always fit the client's 1 MiB JSON/frame cap.
      const overhead =
        Math.max(
          Buffer.byteLength(JSON.stringify({ epoch: scope.epoch, command: null })),
          Buffer.byteLength(JSON.stringify({ type: "command", epoch: scope.epoch, request: null })),
        ) - 4; // Replace the JSON null with the already serialized command.
      if (Buffer.byteLength(serialized) + overhead > MAX_COMMAND) throw new RuntimeCommandRefused();
      await tx.query(
        "insert into public.runtime_commands(sandbox_id,request_id,epoch,request_enc,correlation_id) values($1,$2,$3,$4,$5) returning pg_catalog.pg_notify($6,$7)",
        [
          scope.sandboxId,
          request.requestId,
          scope.epoch,
          sealed ?? (await encryptSecret(serialized, key)),
          request.op === "prompt" ? (currentRequestId() ?? null) : null,
          EVENT_NOTIFY_CHANNEL,
          runtimeNotifyPayload("command", scope.sandboxId),
        ],
      );
      await assertClaim?.(tx);
      for (const wakeKey of wakeKeys) deferred = deferTransactionWake(tx, wakeKey);
      noteAdmission();
      return { epoch: scope.epoch, requestId: request.requestId, provider: scope.provider, fresh: true };
    });
    if (admitted.fresh && !deferred) for (const wakeKey of wakeKeys) runtimeWakes.notify(wakeKey);
    return admitted;
  }
  function enqueue(
    ownerId: string,
    request: RunnerRequest,
    expectedEpoch?: string,
    assertClaim?: (tx: Sql) => Promise<void>,
    resolveSkillpackKey?: (tx: Sql) => Promise<string>,
  ) {
    return enqueueCommand(ownerId, request, expectedEpoch, assertClaim, resolveSkillpackKey);
  }
  /** Keep admission fenced through synchronous socket enqueue; never await network I/O here. */
  async function withNext<T>(
    token: string,
    epoch: string,
    use: (value: { epoch: string; command: RunnerRequest | null }) => Promise<T>,
    lockTimeoutMs?: number,
  ) {
    return authority.withSession(
      token,
      epoch,
      async (tx, scope, generation) => {
        const rows = (
          await tx.query<{ request_id: string; request_enc: Uint8Array<ArrayBuffer> }>(
            `select request_id,request_enc from public.runtime_commands c where sandbox_id=$1 and epoch=$2 and result_enc is null
           and not ${expiredRuntimeRead("request_id", "$3")}
           and not (starts_with(request_id,'outputs_') and exists(select 1 from public.sandboxes s
             where s.id=c.sandbox_id and s.application_secret_tainted))
           and not (${runtimeRead("request_id")} and exists(select 1 from public.runtime_commands later
             where later.sandbox_id=c.sandbox_id and later.epoch=c.epoch and later.sequence>c.sequence
             and later.result_enc is not null))
           and ${dispatchableRuntimeCommand("c.sandbox_id", "c.epoch", "c.request_id")}
           order by sequence limit 2`,
            [scope.sandboxId, scope.epoch, String(time.now())],
          )
        ).rows;
        // At most one row can match the pending job. A predecessor's command
        // yields to the successor's fresh health probe until re-admitted.
        for (const row of rows) {
          const encoded = JSON.parse(await decryptSecret(row.request_enc, key));
          if (expired(row.request_id)) continue;
          if (encoded.op === "prompt" && row.request_id.startsWith("docker_prompt_")) {
            const receiptOnly = await tx.query(
              `select 1 from public.jobs j where j.sandbox_id=$1 and j.generation=$2 and j.kind='launch'
              and j.outcome ? 'docker_actor_epoch' and j.outcome->>'docker_receipt' is null
              and (j.deadline_at<=clock_timestamp() or j.attempts>j.max_attempts or j.state in ('failed','done')
                or ${dockerStopPending("j.sandbox_id", "j.generation")}
                or (not j.outcome ? 'docker_issuer_fence' and not exists(
                  select 1 from public.sandboxes s where s.id=j.sandbox_id and s.lifecycle_generation=j.generation
                    and s.org_id=j.org_id and s.owner_id=j.request_owner_id and ${lockOwnedLaunchAccount}))
                or not exists(select 1 from public.mcp_actor_epochs e
                  where e.org_id=j.org_id and e.user_id=j.request_owner_id
                    and e.epoch::text=j.outcome->>'docker_actor_epoch'))`,
              [scope.sandboxId, generation],
            );
            if (receiptOnly.rows.length) {
              return use({
                epoch: scope.epoch,
                command: {
                  version: 1,
                  sandboxId: scope.sandboxId,
                  requestId: row.request_id,
                  op: "getPrompt",
                  promptId: row.request_id,
                },
              });
            }
          }
          if (!row.request_id.startsWith(authorityExtensionPrefix))
            return use({ epoch: scope.epoch, command: encoded });
          const current = await tx.query(
            `select 1 where ${liveAuthorityExtension("$1::uuid", "$2::bigint", "$3::text", "$4::bigint")}`,
            [scope.sandboxId, scope.epoch, row.request_id, encoded.extensionLeaseEpoch],
          );
          if (current.rows.length) return use({ epoch: scope.epoch, command: JSON.parse(encoded.command) });
        }
        return use({ epoch: scope.epoch, command: null });
      },
      undefined,
      lockTimeoutMs,
    );
  }
  function headSql(id: string, epoch: string, at: string) {
    return `select c.request_id from public.runtime_commands c
         where c.sandbox_id=${id} and c.epoch=${epoch} and c.result_enc is null
           and not ${expiredRuntimeRead("c.request_id", at)}
           and not (starts_with(c.request_id,'outputs_') and exists(select 1 from public.sandboxes s
             where s.id=c.sandbox_id and s.application_secret_tainted))
           and not (${runtimeRead("c.request_id")} and exists(select 1 from public.runtime_commands later
             where later.sandbox_id=c.sandbox_id and later.epoch=c.epoch and later.sequence>c.sequence
             and later.result_enc is not null))
           and ${dispatchableRuntimeCommand("c.sandbox_id", "c.epoch", "c.request_id")}
         order by c.sequence limit 1`;
  }
  async function pendingHeads(scopes: { sandboxId: string; epoch: string }[]) {
    if (!scopes.length) return [];
    const { rows } = await authority.query<{ request_id: string | null }>(
      `select (${headSql("scope.id", "scope.epoch", "$2")}) as request_id
       from jsonb_to_recordset($1::jsonb) as scope(id uuid,epoch bigint,position integer)
       order by scope.position`,
      [
        JSON.stringify(scopes.map(({ sandboxId, epoch }, position) => ({ id: sandboxId, epoch, position }))),
        String(time.now()),
      ],
    );
    return rows.map(({ request_id }) => request_id);
  }
  async function isResultPending(ownerId: string, sandboxId: string, id: string, expectedEpoch: string) {
    const row = (
      await authority.query<{
        command_epoch: string;
        has_result: boolean;
        current_epoch: string | null;
        live: boolean;
      }>(
        `select c.epoch::text as command_epoch,
                c.result_enc is not null as has_result,
                r.epoch::text as current_epoch,
                (s.owner_id = $3::uuid and ${liveRuntime("r", "s")}) as live
         from public.runtime_commands c
         join public.sandboxes s on s.id = c.sandbox_id
         left join public.runtime_enrolments r on r.sandbox_id = c.sandbox_id
           and r.lifecycle_generation = s.lifecycle_generation
         where c.sandbox_id = $1 and c.request_id = $2`,
        [sandboxId, id, ownerId],
      )
    ).rows[0];
    return Boolean(
      row && !row.has_result && row.command_epoch === expectedEpoch && row.current_epoch === expectedEpoch && row.live,
    );
  }
  function expired(id: string) {
    const deadline = runtimeReadDeadline(id);
    return deadline !== undefined && deadline <= time.now();
  }
  async function next(token: string, epoch: string) {
    const value = await withNext(token, epoch, async (value) => value);
    return value.command && expired(value.command.requestId) ? { epoch: value.epoch, command: null } : value;
  }
  async function complete(token: string, epoch: string, value: unknown) {
    const started = time.now();
    if (
      !record(value) ||
      value.epoch !== epoch ||
      !requestId(value.requestId) ||
      typeof value.status !== "number" ||
      !Number.isInteger(value.status) ||
      value.status < 200 ||
      value.status > 599 ||
      !record(value.body) ||
      Object.keys(value).some((k) => !["epoch", "requestId", "status", "body"].includes(k))
    )
      throw new RuntimeCommandConflict();
    if (value.body.requestId !== undefined && value.body.requestId !== value.requestId)
      throw new RuntimeCommandConflict();
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > MAX_REPLY) throw new RuntimeCommandConflict();
    const candidate = record(value.body.result) ? value.body.result.promptId : undefined;
    let acceptedPromptId =
      value.status < 300 && typeof candidate === "string" && UUID.test(candidate) ? candidate : null;
    let sealed = await encryptSecret(serialized, key);
    const { sandboxId, ...receipt } = await authority.withSession(token, epoch, async (tx, scope, generation) => {
      // Keep the ordered acknowledgement even if the caller's deadline or the taint fence
      // invalidated the read. No reader can use these bytes now.
      const readDeadline = runtimeReadDeadline(String(value.requestId));
      const output = String(value.requestId).startsWith("outputs_");
      if (output || readDeadline !== undefined) {
        const tainted =
          output &&
          (
            await tx.query("select 1 from public.sandboxes where id=$1 and application_secret_tainted", [
              scope.sandboxId,
            ])
          ).rows.length > 0;
        if (tainted || (readDeadline !== undefined && readDeadline <= time.now())) {
          acceptedPromptId = null;
          sealed = await encryptSecret(
            JSON.stringify({
              epoch: value.epoch,
              requestId: value.requestId,
              status: 410,
              body: {
                requestId: value.requestId,
                error: tainted ? "application_secret_tainted" : output ? "output_timeout" : "resource_timeout",
              },
            }),
            key,
          );
        }
      }
      let promptId: string | null = null;
      let requestedConversation: string | undefined;
      let dockerReadiness = false;
      if (acceptedPromptId || String(value.requestId).startsWith("docker_ready_")) {
        const command = (
          await tx.query<{ request_enc: Uint8Array<ArrayBuffer> }>(
            `select request_enc from public.runtime_commands
             where sandbox_id=$1 and request_id=$2 and epoch=$3 and result_enc is null`,
            [scope.sandboxId, value.requestId, scope.epoch],
          )
        ).rows[0];
        if (command) {
          const request: RunnerRequest = JSON.parse(await decryptSecret(command.request_enc, key));
          dockerReadiness = request.op === "health" && request.requestId.startsWith("docker_ready_");
          if (request.op === "prompt") {
            promptId = acceptedPromptId;
            requestedConversation = request.input.conversationId;
          }
        }
      }
      const row = (
        await tx.query<{ request_id: string; result_enc: Uint8Array<ArrayBuffer> }>(
          `update public.runtime_commands set result_enc=coalesce(result_enc,$4),
           accepted_prompt_id=case when result_enc is null then $5::uuid else accepted_prompt_id end
         where sandbox_id=$1 and request_id=$2 and epoch=$3 returning request_id,result_enc,pg_catalog.pg_notify($6,$7)`,
          [
            scope.sandboxId,
            value.requestId,
            scope.epoch,
            sealed,
            promptId,
            EVENT_NOTIFY_CHANNEL,
            runtimeNotifyPayload("reply", scope.sandboxId),
          ],
        )
      ).rows[0];
      if (!row) throw new RuntimeCommandConflict();
      // Use the first durable reply, including on replay. A stop may already
      // have cancelled the queue entry; it cannot erase accepted turn identity.
      const reply = JSON.parse(await decryptSecret(row.result_enc, key));
      if (dockerReadiness) {
        await authority.confirmDockerRestore(
          tx,
          scope,
          generation,
          readRuntimeCommandSuccess(reply, scope.epoch, row.request_id),
        );
      }
      const result = reply.body?.result;
      const queued = /^(?:follow_|docker_prompt_|resume_)([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(
        row.request_id,
      );
      const late =
        queued?.[1] &&
        !row.request_id.startsWith("resume_") &&
        (await settleLateCommand(tx, scope.sandboxId, queued[1], key));
      if (!late && queued && typeof result?.promptId === "string" && reply.status >= 200 && reply.status < 300) {
        await tx.query(
          `update public.account_turn_queue set native_prompt_id=coalesce(native_prompt_id,$3)
           where sandbox_id=$1 and request_id=$2::uuid`,
          [scope.sandboxId, queued[1], result.promptId],
        );
      }
      if (row.request_id.startsWith("docker_prompt_")) {
        const accepted = promptId && readDockerPromptReceipt(reply, scope.epoch, row.request_id);
        if (accepted && (requestedConversation === undefined || requestedConversation === accepted.conversationId))
          await recordDockerPromptAccepted(tx, scope.sandboxId, generation, accepted);
        await settleRuntimeTurn(tx, scope.sandboxId, generation, key);
      }
      return { sandboxId: scope.sandboxId, epoch: scope.epoch, requestId: row.request_id };
    });
    const acknowledged = time.now();
    logWorkspaceCommand({ sandboxId, epoch: receipt.epoch }, receipt.requestId, "result_acknowledged", acknowledged, {
      durationMs: acknowledged - started,
    });
    runtimeWakes.notify(`reply:${sandboxId}:${receipt.epoch}:${receipt.requestId}`);
    runtimeWakes.notify(`reply:${sandboxId}:${receipt.requestId}`);
    runtimeWakes.notify(`socket:${sandboxId}`);
    return receipt;
  }
  async function result(
    ownerId: string,
    sandboxId: string,
    id: string,
    expectedEpoch?: string,
    assertReceiptClaim?: (tx: Sql) => Promise<void>,
  ) {
    if (!requestId(id)) throw new RuntimeCommandConflict();
    return authority.withOwner(sandboxId, ownerId, async (tx, scope) => {
      const row = (
        await tx.query<{ epoch: string; result_enc: Uint8Array<ArrayBuffer> | null }>(
          "select epoch::text,result_enc from public.runtime_commands where sandbox_id=$1 and request_id=$2",
          [sandboxId, id],
        )
      ).rows[0];
      if (!row) return { state: "missing" as const };
      if (expectedEpoch !== undefined && (scope.epoch !== expectedEpoch || row.epoch !== expectedEpoch))
        return { state: "superseded" as const };
      if (row.result_enc) {
        const reply = JSON.parse(await decryptSecret(row.result_enc, key)) as RuntimeCommandReply;
        if (assertReceiptClaim) await assertAdmittedClaim(tx, assertReceiptClaim);
        return { state: "finished" as const, reply };
      }
      return { state: row.epoch === scope.epoch ? ("pending" as const) : ("superseded" as const) };
    });
  }
  /** Await one durable identity; timeout/abort never cancel or replay admitted work.
   * The caller retains requestId and can reconcile with result (or call again
   * with the exact same request). No transaction is held across the wait.
   *
   * This is the shared request-correlated observation point for awaited runtime commands: one
   * `runtime.<op>` record per call, attributed to the provider of the locked sandbox, `ok` only
   * for a validated reply (`accept` adds a caller check), and none for a retry answered by a stored
   * reply. Callers keep their public fallbacks.
   * Docker launch, send, resume and preview runtime routes admit some commands in their own
   * transaction (enqueue + result); those are recorded by the enclosing Docker provider record.
   */
  type CallOptions = {
    signal?: AbortSignal;
    timeoutMs?: number;
    strictDeadline?: true;
    expectedEpoch?: string;
    assertClaim?: (tx: Sql) => Promise<void>;
    resolveSkillpackKey?: (tx: Sql) => Promise<string>;
    accept?: (reply: RuntimeCommandReply) => boolean;
  };

  function call(ownerId: string, request: RunnerRequest, options: CallOptions = {}): Promise<RuntimeCommandReply> {
    return callPrepared(ownerId, request.op, async () => ({ request, options }), undefined, request.sandboxId);
  }

  function callAuthorityExtension(
    ownerId: string,
    request: Extract<RunnerRequest, { op: "extendCommandAuthority" }>,
    options: CallOptions & {
      expectedEpoch: string;
      leaseEpoch: string;
      assertClaim: NonNullable<CallOptions["assertClaim"]>;
    },
  ) {
    const assertClaim = async (tx: Sql) => {
      await options.assertClaim(tx);
      const live = await tx.query(
        `select 1 where ${liveAuthorityExtension("$1::uuid", "$2::bigint", "$3::text", "$4::bigint")}`,
        [request.sandboxId, options.expectedEpoch, request.requestId, options.leaseEpoch],
      );
      if (!live.rows.length) throw new RuntimeCommandRefused();
    };
    return callCommand(
      ownerId,
      request.op,
      async () => ({ request, options: { ...options, assertClaim } }),
      undefined,
      request.sandboxId,
      options.leaseEpoch,
    );
  }

  function callPrepared(
    ownerId: string,
    operation: RunnerRequest["op"],
    prepare: () => Promise<{ request: RunnerRequest; options: CallOptions }>,
    knownProvider?: RuntimeOwnerScope["provider"],
    knownSandboxId?: string,
  ) {
    return callCommand(ownerId, operation, prepare, knownProvider, knownSandboxId);
  }

  /** Admit under the caller's authority transaction, then wait after it commits. */
  async function callCommand(
    ownerId: string,
    operation: RunnerRequest["op"],
    prepare: () => Promise<{ request: RunnerRequest; options: CallOptions }>,
    knownProvider?: RuntimeOwnerScope["provider"],
    knownSandboxId?: string,
    extensionLeaseEpoch?: string,
  ): Promise<RuntimeCommandReply> {
    let provider = knownProvider;
    let sandboxId = knownSandboxId;
    let acceptReply: (reply: RuntimeCommandReply) => boolean = () => false;
    return observeProviderCall(
      () => provider,
      `runtime.${operation}`,
      async () => {
        const { request, options } = await prepare();
        sandboxId = request.sandboxId;
        acceptReply = (reply) =>
          reply.status === 200 &&
          reply.body.version === 1 &&
          reply.body.requestId === request.requestId &&
          reply.body.error === undefined &&
          (options.accept?.(reply) ?? true);
        const timeout = options.timeoutMs ?? 120_000;
        if (
          !Number.isSafeInteger(timeout) ||
          timeout < 1 ||
          timeout > (request.op === "workspaceExec" ? 610_000 : request.op === "exec" ? 630_000 : 120_000)
        )
          throw new RuntimeCommandRefused();
        const signal = options.signal ?? new AbortController().signal;
        signal.throwIfAborted();
        const started = time.now();
        const deadline = started + timeout;
        const wake = runtimeWakes.watch(
          `reply:${request.sandboxId}:${request.requestId}`,
          remoteReplyKey(request.sandboxId),
        );
        let scope: { sandboxId: string; epoch: string } | undefined;
        let admittedAt = started;
        let resultReads = 0;
        let resultReadMs = 0;
        let observed = false;
        try {
          const admitted = await enqueueCommand(
            ownerId,
            request,
            options.expectedEpoch,
            options.assertClaim,
            options.resolveSkillpackKey,
            extensionLeaseEpoch,
          );
          provider = admitted.provider;
          scope = { sandboxId: request.sandboxId, epoch: admitted.epoch };
          admittedAt = time.now();
          logWorkspaceCommand(
            scope,
            request.requestId,
            admitted.fresh ? "admitted" : "admission_replayed",
            admittedAt,
            {
              durationMs: admittedAt - started,
            },
          );
          let waitFirst = admitted.fresh;
          const interval = request.op === "readOutputs" && request.part ? 100 : 250;
          const waitForReply = async () => {
            const remaining = deadline - time.now();
            if (remaining <= 0) throw new RuntimeCommandPending();
            const recheck = interval === 250 && remaining > 2000 && runtimeWakes.isNotifyHealthy() ? 1000 : interval;
            await wake.wait(signal, Math.min(recheck, remaining), time.wait.bind(time));
          };
          while (true) {
            signal.throwIfAborted();
            if (waitFirst) {
              waitFirst = false;
              await waitForReply();
              signal.throwIfAborted();
            }
            const readAt = time.now();
            if (await isResultPending(ownerId, request.sandboxId, request.requestId, admitted.epoch)) {
              resultReadMs += time.now() - readAt;
              signal.throwIfAborted();
              noteAdmission();
              await waitForReply();
              continue;
            }
            resultReads++;
            const response = await result(
              ownerId,
              request.sandboxId,
              request.requestId,
              admitted.epoch,
              request.op === "extendCommandAuthority" ? options.assertClaim : undefined,
            ).finally(() => {
              resultReadMs += time.now() - readAt;
            });
            signal.throwIfAborted();
            if (response.state === "finished") {
              if (options.strictDeadline && time.now() >= deadline) throw new RuntimeCommandPending();
              observed = true;
              return response.reply;
            }
            if (response.state !== "pending") throw new RuntimeCommandConflict();
            // Waiting on a live reply is runtime work even for a retried ID; a stored reply is not.
            noteAdmission();
            await waitForReply();
          }
        } finally {
          wake.close();
          if (scope) {
            const ended = time.now();
            logWorkspaceCommand(scope, request.requestId, observed ? "observed" : "wait_ended", ended, {
              durationMs: ended - admittedAt,
              resultReads,
              resultReadMs,
            });
          }
        }
      },
      (reply) => {
        if (acceptReply(reply)) return true;
        recordOperatorDiagnostic(
          `runtime.${operation}`,
          {
            errorClass: "RuntimeCommandReply",
            message: `Runtime reply rejected (HTTP ${reply.status})`,
            stack: [],
          },
          { sandboxId },
        );
        return false;
      },
      { replayable: true, sandboxId: () => sandboxId },
    );
  }
  const route: Route = async (request) => {
    const path = new URL(request.url).pathname;
    if (!["/api/runtime/poll", "/api/runtime/results"].includes(path)) return null;
    const headers = { "cache-control": "no-store" };
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "POST" } });
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1] ?? "";
    const epoch = request.headers.get("x-armada-runtime-epoch") ?? "";
    try {
      const value = await body(request);
      if (path === "/api/runtime/results") return Response.json(await complete(token, epoch, value), { headers });
      if (!record(value) || value.epoch !== epoch || Object.keys(value).some((k) => k !== "epoch"))
        throw new RuntimeCommandConflict();
      const deadline = time.now() + 20000;
      const idle = pollShutdown ? AbortSignal.any([request.signal, pollShutdown]) : request.signal;
      const draining = () => pollShutdown?.aborted && !request.signal.aborted;
      let wake: ReturnType<typeof runtimeWakes.watch> | undefined;
      try {
        while (!request.signal.aborted) {
          const live = await authority.checkSession(
            token,
            epoch,
            request.signal,
            headSql("r.sandbox_id", "r.epoch", "$3"),
            [String(time.now())],
          );
          if (!wake) {
            wake = runtimeWakes.watch(`poll:${live.scope.sandboxId}`);
            if (!live.head) continue;
          }
          if (live.head) {
            const response = await authority.slot(
              () => withNext(token, epoch, async (value) => value, DELIVERY_LOCK_TIMEOUT_MS),
              request.signal,
            );
            if (response.command && !expired(response.command.requestId)) {
              logWorkspaceCommand(
                { sandboxId: response.command.sandboxId, epoch: response.epoch },
                response.command.requestId,
                "sent_poll",
                time.now(),
              );
              return Response.json(response, { headers });
            }
            if (response.command && deadline > time.now() && !draining()) continue;
          }
          const remaining = deadline - time.now();
          if (remaining <= 0 || draining())
            return Response.json({ epoch: live.scope.epoch, command: null }, { headers });
          await wake.wait(
            idle,
            Math.min(runtimeWakes.isNotifyHealthy() ? 5000 : 1000, remaining),
            time.wait.bind(time),
          );
        }
      } finally {
        wake?.close();
      }
      return new Response(null, { status: 499, headers });
    } catch (error) {
      const status =
        error instanceof RuntimeEnrolmentDenied ? 401 : error instanceof RuntimeCommandConflict ? 409 : 503;
      return runtimeHttpFailure(status, status === 409 ? "runtime_command_conflict" : undefined);
    }
  };
  return {
    enqueue,
    pendingHeads,
    next,
    withNext,
    complete,
    result,
    call,
    callPrepared,
    callAuthorityExtension,
    route,
  };
}

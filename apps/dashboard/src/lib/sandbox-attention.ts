import type { PromptStatus, Sandbox, SandboxStatus } from "@armada/core";
import { describeSandboxFailure, isRecord } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { projectChat } from "./chat.ts";
import {
  attentionSequence,
  type ChatEvent,
  conversationReadDirection,
  isActiveStatus,
  parseAttentionPage,
} from "./events.ts";
import { describeFailure } from "./failure.ts";
import type { sandboxGateway } from "./gateway.ts";
import { formatDuration, readLifecycle } from "./lifecycle.ts";
import { type OutcomeView, outcomeView, type PreservationView, parseTaskOutcome, preservationView } from "./outcome.ts";
import { parsePullRequests } from "./pull-requests.ts";

/** Existing attention and recovery semantics, now shown on the authorized sandbox detail rather than a separate board. */
/** Under this much time left, a live sandbox's deadline is highlighted and its unfinished work needs the operator. */
const EXPIRY_WARNING_SECONDS = 30 * 60;

/** A prompt longer than this is not carried to the page for a one-click resend: it is resent from its conversation. */
const RESEND_MAX_CHARS = 16_000;
const PREVIEW_SUFFIX = "… [truncated]";
function couldBePreview(text: string) {
  if (!text.endsWith(PREVIEW_SUFFIX)) return false;
  const prefix = text.slice(0, -PREVIEW_SUFFIX.length);
  if (prefix.length === 15_999 || prefix.length === 16_000 || prefix.includes("[REDACTED]")) return true;
  try {
    return JSON.stringify(JSON.parse(prefix)) === prefix;
  } catch {
    return false;
  }
}

/** What a one-click "Continue" sends to an agent that finished without reporting an outcome. */
export const CONTINUE_PROMPT =
  "Continue where you stopped. When the work is done or you need a decision, report the outcome (ready to merge or blocked).";

/** What the events say about the agent's work. */
export type TurnSummary = {
  status: PromptStatus | null;
  /** Why the latest turn failed, as the server reported it. */
  reason: string | null;
  /** The latest turn's prompt id: an acknowledgement holds for this turn, not the next. */
  promptId?: string | null;
  /** The latest prompt as sent, for a one-click resend; null when it is too long to carry or has no text. */
  prompt?: string | null;
  hasFinalReply?: boolean;
};

export function summarizeEvents(events: readonly ChatEvent[], currentConversation?: string) {
  const { items, running } = projectChat(
    currentConversation
      ? events.filter((event) => !event.conversationId || event.conversationId === currentConversation)
      : events,
  );
  let status: PromptStatus | null = null;
  let reason: string | null = null;
  let promptId: string | null = null;
  let prompt: TurnSummary["prompt"] = null;
  let hasFinalReply = false;
  for (const item of items) {
    if (item.kind === "user") {
      status = item.status;
      reason = item.reason ?? null;
      promptId = item.promptId ?? null;
      const text = couldBePreview(item.text) ? "" : item.text.trim();
      prompt = text && text.length <= RESEND_MAX_CHARS ? text : null;
      hasFinalReply = false;
    } else if (
      (item.promptId ?? null) === promptId &&
      (item.kind === "assistant" || item.kind === "tool" || item.kind === "steer")
    ) {
      hasFinalReply = item.kind === "assistant" && !item.streaming && Boolean(item.text.trim());
    }
  }
  if (running) {
    status = "running";
    reason = null;
  }
  return {
    status,
    reason,
    promptId,
    prompt,
    hasFinalReply,
  } satisfies TurnSummary;
}

/**
 * The state column. `kind` orders and colours the row; `label` is what it reads. The structured outcome the agent
 * reported for its latest finished turn (#742) refines that turn into `ready` (to merge) or `blocked`.
 */
type AttentionStateKind = "failed" | "blocked" | "ready" | "finished" | "interrupted" | "idle" | "working" | "stopped";

type AttentionState = {
  kind: AttentionStateKind;
  label: string;
  /** For a failure: the known explanation's title and hint, or the reason as reported. */
  failure: { title: string; hint: string | null; fix: { href: string; label: string } | null } | null;
  /** For an interruption: what interrupted the turn, as reported. Never shown as an error. */
  interruption?: string | null;
  /** For `ready` and `blocked`: the reported outcome (its pull request and commit, or its reason). */
  outcome?: OutcomeView | null;
};

/**
 * Reasons that say the turn was cut short by something outside the agent's work, and that sending the same prompt
 * again continues it: the box moved to another machine, the provider restarted, the turn was interrupted.
 */
const RECOVERABLE = [
  /moved to a new machine/i,
  /send it again/i,
  /\binterrupted\b/i,
  /\b(?:provider|harness|runtime|machine|box|server) (?:was )?restart(?:ed|ing)?\b/i,
];

export function isRecoverableReason(reason: string | null | undefined): boolean {
  return Boolean(reason && RECOVERABLE.some((pattern) => pattern.test(reason)));
}

/** What is recorded on the sandbox row itself, beside its status. */
type Recorded = {
  statusReason: string | null;
  lifecycleError: string | null;
};

/**
 * The sandbox's status says whether the machine is up; the latest turn says what the agent is doing on it.
 *
 * A failure is shown as an error only while it is the latest state: a failed turn followed by one that finished is
 * history, not a failure; a reason that only says the turn was cut short (the box moved, a restart, an interrupted
 * launch) reads as an interruption to resend, never as an error. A failed sandbox cannot run another turn, and the
 * server records a stop on it by itself once the machine is gone, so it stays a failure until the viewer acknowledges
 * it or a newer run of the same work item replaces it.
 *
 * A reported outcome (ready to merge, or blocked) stands for the latest finished turn, on a live or a stopped machine:
 * the server clears it when a new turn starts, so a turn in flight or a failed one still wins over it.
 */
export function attentionState(
  status: SandboxStatus,
  turn: TurnSummary | null,
  recorded: Recorded = { statusReason: null, lifecycleError: null },
  outcome: OutcomeView | null = null,
): AttentionState {
  const settled = turn?.status !== "queued" && turn?.status !== "running" && turn?.status !== "failed";
  if (status === "failed") {
    const reason = (turn?.status === "failed" ? turn.reason : null) ?? recorded.statusReason ?? recorded.lifecycleError;
    const help: import("./failure.ts").FailureHelp = describeFailure(reason) ?? describeSandboxFailure(reason);
    const state: AttentionState = isRecoverableReason(reason)
      ? interrupted("The sandbox was interrupted. Launch a new sandbox to continue.")
      : {
          kind: "failed",
          label: "Failed",
          failure: { ...help, fix: help.fix ?? null },
        };
    // The machine died after the agent reported its outcome: the pull request it names is still there to merge.
    return outcome && settled ? { ...state, outcome } : state;
  }
  if (status === "stopping") return { kind: "stopped", label: "Stopping", failure: null };
  if (status === "starting") return { kind: "working", label: "Starting", failure: null };
  if (outcome && settled && status !== "deleted")
    return { kind: outcome.kind, label: outcome.label, failure: null, outcome };
  if (status === "stopped" || status === "deleted") return { kind: "stopped", label: "Stopped", failure: null };
  switch (turn?.status ?? null) {
    case "queued":
      return { kind: "working", label: "Queued", failure: null };
    case "running":
      return { kind: "working", label: "Working", failure: null };
    case "failed":
      return isRecoverableReason(turn?.reason)
        ? interrupted(turn?.reason ?? null)
        : failed(turn?.reason ?? null, "Turn failed");
    case "finished":
      return { kind: "finished", label: "Finished", failure: null };
    case "interrupted":
      return interrupted(null);
    default:
      // No turn read: `running` means the server saw one in flight; `ready` means the agent waits for a prompt.
      return status === "running"
        ? { kind: "working", label: "Working", failure: null }
        : { kind: "idle", label: turn ? "Waiting for a prompt" : "Ready", failure: null };
  }
}

function interrupted(reason: string | null): AttentionState {
  return { kind: "interrupted", label: "Interrupted", failure: null, interruption: reason };
}

function failed(reason: string | null, fallback: string): AttentionState {
  const help = describeFailure(reason);
  return {
    kind: "failed",
    label: "Failed",
    failure: help
      ? { title: help.title, hint: help.hint, fix: help.fix ?? null }
      : { title: reason ?? fallback, hint: null, fix: null },
  };
}

/** The time left before the deadline Armada holds a live sandbox to. */
type ExpiryView = { text: string; urgent: boolean; seconds: number };

export function expiryView(status: SandboxStatus, expiresAt: string | null, now: Date): ExpiryView | null {
  if (!isActiveStatus(status) || !expiresAt) return null;
  const deadline = Date.parse(expiresAt);
  if (Number.isNaN(deadline)) return null;
  const seconds = Math.floor((deadline - now.getTime()) / 1000);
  if (seconds <= 0) return { text: "Past deadline", urgent: true, seconds };
  return { text: `${formatDuration(seconds)} left`, urgent: seconds < EXPIRY_WARNING_SECONDS, seconds };
}

/**
 * Why a row needs the operator, in the order the board lists them. `null` needs nothing: a live agent at work or
 * waiting for its first prompt, or an ended sandbox with nothing left in it.
 */
export type Attention = "ready" | "blocked" | "failed" | "interrupted" | "unconcluded" | "expiring";

/**
 * - ready, blocked: the agent reported it (#742), on a live or a stopped machine;
 * - failed: a real failure, the latest state of its sandbox ({@link attentionState});
 * - interrupted: a turn cut short that the same prompt resumes, on a live machine;
 * - unconcluded: a live agent whose turn finished without an outcome or a final reply, or a sandbox stopped mid-turn
 *   whose unpushed work was preserved;
 * - expiring: a live agent still at work whose deadline is under {@link EXPIRY_WARNING_SECONDS}.
 */
export function attentionOf(
  state: AttentionState,
  status: SandboxStatus,
  turn: TurnSummary | null,
  expiry: ExpiryView | null,
  preservation: PreservationView | null,
): Attention | null {
  switch (state.kind) {
    case "ready":
      // GitHub confirms the reported pull request merged: nothing is left for the operator to merge.
      return state.outcome?.kind === "ready" && state.outcome.merged ? null : "ready";
    case "blocked":
    case "failed":
      return state.kind;
    case "interrupted":
      // An ended sandbox cannot be resent to: it needs the operator only for the work it preserved.
      if (isActiveStatus(status)) return "interrupted";
      return preservation?.kind === "preserved" ? "unconcluded" : null;
    case "finished":
      return turn?.hasFinalReply ? null : "unconcluded";
    case "stopped": {
      // Unread events cannot show the turn concluded: preserved work then still needs a look.
      const midTurn = turn === null || (turn.status !== "finished" && turn.status !== null);
      return preservation?.kind === "preserved" && midTurn ? "unconcluded" : null;
    }
    case "working":
      return expiry?.urgent ? "expiring" : null;
    case "idle":
      return null;
  }
}

export function sandboxAttention(
  sandbox: Pick<Sandbox, "id" | "status"> &
    Partial<
      Pick<Sandbox, "status_reason" | "task_outcome" | "preservation_note" | "expires_at" | "lifecycle_error">
    > & { pull_requests?: unknown },
  turn: TurnSummary | null,
  now: Date,
) {
  const lifecycle = readLifecycle(sandbox);
  const outcome = parseTaskOutcome(sandbox.task_outcome);
  const state = attentionState(
    sandbox.status,
    turn,
    {
      statusReason: sandbox.status_reason ?? null,
      lifecycleError: lifecycle.lifecycleError,
    },
    outcomeView(outcome, parsePullRequests(sandbox.pull_requests)),
  );
  const expiry = expiryView(sandbox.status, lifecycle.expiresAt, now);
  const preservation = preservationView(sandbox.preservation_note, sandbox.status, sandbox.id, true);
  const attention = attentionOf(state, sandbox.status, turn, expiry, preservation);
  return {
    state,
    expiry,
    attention,
    ackKey: ackKey(sandbox.id, [
      attention ?? "",
      turn?.promptId ?? "",
      JSON.stringify(outcome),
      state.failure?.title ?? "",
      sandbox.preservation_note ?? "",
    ]),
    resend: attention === "interrupted" ? (turn?.prompt ?? null) : null,
  };
}

/** `<sandbox id>.<8 hex>`: the sandbox and a short fingerprint of the state an acknowledgement covers. */
function ackKey(sandboxId: string, parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const char of parts.join("\u0000")) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${sandboxId}.${hash.toString(16).padStart(8, "0")}`;
}

type AttentionSandbox = Parameters<typeof sandboxAttention>[0] &
  Pick<Sandbox, "conversation_ids" | "boat_runtime" | "provider" | "runtime_transport">;

function needsAttentionTurn(sandbox: AttentionSandbox) {
  if (sandbox.status === "ready" || sandbox.status === "running") return true;
  const outcome = parseTaskOutcome(sandbox.task_outcome);
  if (sandbox.status === "failed") return capabilities(sandbox.provider).launchSource !== "host" || !!outcome;
  if (sandbox.status !== "stopped" || !outcome) return false;
  if (preservationView(sandbox.preservation_note, sandbox.status, sandbox.id, true)?.kind === "preserved") return false;
  const view = outcomeView(outcome, parsePullRequests(sandbox.pull_requests));
  return view?.kind === "blocked" || (view?.kind === "ready" && !view.merged && !!view.pr?.href);
}

const PAGE_LIMIT = 500;
const INCOMPLETE_PROMPT = "Stored prompt state is incomplete; live data may be stale.";

type Logs = ReturnType<typeof sandboxGateway>["logs"];

function needsRecoveryProof(turn: TurnSummary) {
  if (turn.status === "failed") return isRecoverableReason(turn.reason);
  return turn.status === "finished" || turn.status === "interrupted";
}

const MAX_UTF8_BYTES_PER_CODE_UNIT = 3;
function ambiguousLoss(
  page: NonNullable<ReturnType<typeof parseAttentionPage>>,
  conversation: string | undefined,
  turn: TurnSummary,
) {
  const { events } = page;
  if (!events.some((e) => e.kind === "other" && e.type === "event_truncated")) return false;
  if (page.source !== "armada-runtime") return true;
  const key = (e: ChatEvent) => JSON.stringify([e.conversationId, e.promptId]);
  const prompts = new Map<string, number>();
  events.forEach((e, i) => {
    if (e.kind === "prompt") prompts.set(key(e), i);
  });
  return events.some((event, position) => {
    if (event.kind !== "other" || event.type !== "event_truncated") return false;
    if (!event.promptId || !event.conversationId || !isRecord(event.data)) return true;
    const data = event.data;
    if (
      (data.originalKind !== "message" && data.originalKind !== "other" && data.originalKind !== "steer") ||
      typeof data.bytes !== "number" ||
      !Number.isSafeInteger(data.bytes) ||
      data.bytes * MAX_UTF8_BYTES_PER_CODE_UNIT <= 262_144 ||
      (data.terminal !== undefined && (data.terminal !== true || data.originalKind !== "message")) ||
      Object.keys(data).some((key) => !["originalKind", "bytes", "terminal"].includes(key))
    )
      return true;
    if (conversation && event.conversationId !== conversation) return false;
    const index = prompts.get(key(event));
    if (index === undefined) return true;
    if (!data.terminal || turn.promptId !== event.promptId || !needsRecoveryProof(turn)) return false;
    const prompt = events[index];
    if (index <= position || prompt?.kind !== "prompt") return true;
    return prompt.status !== "failed" && prompt.status !== "interrupted";
  });
}

export function createAttentionReader({
  readLogsOperation,
  MAX_LOG_PAGES,
}: Pick<typeof import("@armada/core/contract"), "readLogsOperation" | "MAX_LOG_PAGES">) {
  const parsePage = (value: unknown, limit: number) =>
    parseAttentionPage(readLogsOperation.output.safeParse(value).data, limit);
  async function readForwardHistory(logs: Logs, id: string, runtime: boolean) {
    const value = await logs(id, null, { all: true, limit: PAGE_LIMIT, ...(runtime ? { maxBytes: 262_144 } : {}) });
    if (!isRecord(value) || value.hasMore !== false) return null;
    return parsePage(value, MAX_LOG_PAGES * PAGE_LIMIT);
  }

  async function readRuntimeHistory(logs: Logs, sandbox: AttentionSandbox) {
    const { id } = sandbox;
    const raw = await logs(id, null, { direction: "backward", limit: PAGE_LIMIT, maxBytes: 1_048_576 });
    const first = parsePage(raw, PAGE_LIMIT);
    if (first?.source !== "armada-runtime") return null;
    if (!first.events.length && first.cursor === null && !first.olderCursor && !first.hasMore) return first;
    const newest = attentionSequence(first.cursor, id);
    const oldest = attentionSequence(first.olderCursor ?? null, id);
    if (newest === null || oldest === null || oldest > newest) return null;
    const span = newest - oldest + 1n;
    if (span < first.events.length || span > PAGE_LIMIT) return null;
    const hasOlderEntries = oldest > 1n;
    if (first.hasMore !== hasOlderEntries) return null;
    if (!first.hasMore && first.threadStatus?.statusMessage !== INCOMPLETE_PROMPT) return first;

    // WARNING: Only the server can deduplicate across pages before filtering private events.
    const full = await readForwardHistory(logs, id, true);
    if (full?.source !== first.source || full.olderCursor !== undefined) return null;
    const end = attentionSequence(full.cursor, id);
    if (end === null || end < newest || end < full.events.length) return null;
    const unknownPrompt = (e: ChatEvent) =>
      e.kind === "prompt" && e.conversationId && !sandbox.conversation_ids.includes(e.conversationId);
    if (end > newest && full.events.some(unknownPrompt)) return null;
    if (end === newest) {
      const tail = new Map(first.events.map((event) => [event.id, event]));
      for (const event of full.events) {
        const observed = tail.get(event.id);
        if (!observed) continue;
        if (JSON.stringify(observed) !== JSON.stringify(event)) return null;
        tail.delete(event.id);
      }
      if (tail.size) return null;
    }
    return full;
  }

  return async function readAttentionTurn(logs: Logs, sandbox: AttentionSandbox) {
    if (!needsAttentionTurn(sandbox)) return null;
    const { id } = sandbox;
    const conversation = sandbox.conversation_ids.at(-1);
    const page =
      conversationReadDirection(sandbox, "history") === "backward"
        ? await readRuntimeHistory(logs, sandbox)
        : await readForwardHistory(logs, id, false);
    if (!page || sandbox.conversation_ids.at(-1) !== conversation) return null;
    const turn = summarizeEvents(page.events, conversation);
    if (ambiguousLoss(page, conversation, turn)) return null;
    if (page.threadStatus?.statusMessage === INCOMPLETE_PROMPT && needsRecoveryProof(turn)) return null;
    const prompt = page.threadStatus?.prompt;
    if (
      (sandbox.status === "running" || sandbox.status === "ready") &&
      (page.runtimeFailure || (page.threadStatus && !["ready", "running"].includes(page.threadStatus.status)))
    )
      return null;
    if (
      turn.status !== "running" &&
      isRecord(prompt) &&
      (prompt.state === "running" || prompt.state === "queued") &&
      (!conversation ||
        !prompt.conversationId ||
        prompt.conversationId === conversation ||
        !sandbox.conversation_ids.includes(String(prompt.conversationId)))
    )
      return null;
    return turn;
  };
}

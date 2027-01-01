import type { PromptStatus, Sandbox, SandboxStatus } from "@armada/core";
import { describeSandboxFailure, isRecord } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { projectChat } from "./chat.ts";
import { type ChatEvent, conversationReadDirection, isActiveStatus, parseAttentionPage } from "./events.ts";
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
  if (text.includes("[REDACTED]")) return true;
  if (!text.endsWith(PREVIEW_SUFFIX)) return false;
  const prefix = text.slice(0, -PREVIEW_SUFFIX.length);
  if (prefix.length === 15_999 || prefix.length === 16_000) return true;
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
function ambiguousHistory(page: NonNullable<ReturnType<typeof parseAttentionPage>>, ids: string[], turn: TurnSummary) {
  const { events } = page;
  const conversation = ids.at(-1);
  const known = new Set(ids);
  const key = (e: ChatEvent) => JSON.stringify([e.conversationId, e.promptId, e.promptId ? null : e.id]);
  const prompts = new Map<string, number>();
  let selected = false;
  for (const [index, event] of events.entries()) {
    if (event.kind !== "prompt") continue;
    const owner = key(event);
    if (conversation && event.conversationId && !known.has(event.conversationId)) {
      if (selected && !prompts.has(owner)) return true;
    } else if (
      (!event.conversationId || event.conversationId === conversation) &&
      (event.promptId ?? null) === turn.promptId
    )
      selected = true;
    prompts.set(owner, index);
  }
  return events.some((event, position) => {
    if (event.kind !== "other" || event.type !== "event_truncated") return false;
    if (page.source !== "armada-runtime" || !event.promptId || !event.conversationId || !isRecord(event.data))
      return true;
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

type HistoryPage = NonNullable<ReturnType<typeof parseAttentionPage>>;

function historical(id: unknown, ids: string[]) {
  return typeof id === "string" && ids.includes(id) && id !== ids.at(-1);
}

// WARNING: Receipt IDs can change between reads and private upserts disappear after deduplication.
function confirmedAliases(first: HistoryPage, full: HistoryPage, ids: string[], turn: TurnSummary) {
  const byId = new Map(full.events.map((event, index) => [event.id, index]));
  let lastPosition = -1;
  const aliases = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const seen of first.events) {
    if (historical(seen.conversationId, ids)) continue;
    if (seen.kind === "other" && seen.type !== "event_truncated" && !seen.promptId) continue;
    const index = byId.get(seen.id);
    if (index === undefined) return null;
    const current = full.events[index];
    if (!current || seen.kind !== current.kind || seen.conversationId !== current.conversationId) return null;
    if (seen.kind === "prompt" && current.kind === "prompt" && seen.text && seen.text !== current.text) return null;
    if (seen.kind === "other" && current.kind === "other" && seen.type !== current.type) return null;
    if (!seen.promptId || !current.promptId) {
      if (seen.promptId !== current.promptId) return null;
      continue;
    }
    if (seen.kind === "prompt" && current.promptId === turn.promptId) {
      if (index < lastPosition && (seen.status === "running" || seen.status === "queued")) return null;
      lastPosition = Math.max(lastPosition, index);
    }
    const alias = aliases.get(seen.promptId);
    const owner = owners.get(current.promptId);
    if ((alias && alias !== current.promptId) || (owner && owner !== seen.promptId)) return null;
    aliases.set(seen.promptId, current.promptId);
    owners.set(current.promptId, seen.promptId);
  }
  return aliases;
}

function conflictsWithTurn(
  page: HistoryPage,
  full: HistoryPage,
  turn: TurnSummary,
  ids: string[],
  aliases?: Map<string, string>,
) {
  const prompt = page.threadStatus?.prompt;
  if (prompt == null) return page.settled === false;
  if (!isRecord(prompt)) return true;
  if (historical(prompt.conversationId, ids)) return false;
  if (prompt.reason != null && typeof prompt.reason !== "string") return true;
  if (typeof prompt.promptId !== "string" || !prompt.promptId.trim()) return true;
  const alias = aliases?.get(prompt.promptId);
  if (!alias && aliases && Array.from(aliases.values()).includes(prompt.promptId)) return true;
  const id = alias ?? prompt.promptId;
  if (prompt.conversationId != null && prompt.conversationId !== ids.at(-1)) return true;
  if (prompt.state === "finished" || prompt.state === "interrupted" || prompt.state === "failed")
    return (
      id !== turn.promptId &&
      (page.settled === false ||
        !full.events.some(
          (event) => event.kind === "prompt" && event.promptId === id && event.conversationId === prompt.conversationId,
        ))
    );
  if (prompt.state !== "running" && prompt.state !== "queued") return true;
  if (!prompt.conversationId || full.source !== "armada-runtime") return true;
  const earlier = id !== turn.promptId;
  if (earlier && !aliases) return true;

  // WARNING: latestPromptEvent ranks clocks, which can run backward within a turn.
  const seen = aliases && new Map(page.events.map((event) => [event.id, event]));
  let anchored = false;
  let latestByClock: Extract<ChatEvent, { kind: "prompt" }> | undefined;
  let last: typeof latestByClock;
  let newResolution = false;
  for (const event of full.events) {
    if (event.conversationId !== prompt.conversationId) continue;
    const previous = seen?.get(event.id);
    if (event.kind !== "prompt") {
      if (previous && event.promptId === id) anchored = true;
      continue;
    }
    if (earlier && event.promptId === turn.promptId) break;
    if (previous) anchored = true;
    if (event.promptId !== id) continue;
    last = event;
    if (!latestByClock || event.at >= latestByClock.at) latestByClock = event;
    newResolution =
      anchored &&
      (!previous || (previous.kind === "prompt" && (previous.status === "queued" || previous.status === "running")));
  }
  if (!last || !latestByClock || last.status === "queued" || last.status === "running") return true;
  if (earlier) return !newResolution;
  if (last.status !== turn.status) return true;
  if (newResolution) return false;
  return latestByClock.status !== prompt.state && !(latestByClock.status === "queued" && prompt.state === "running");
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

  async function readRuntimeHistory(logs: Logs, id: string) {
    const raw = await logs(id, null, { direction: "backward", limit: PAGE_LIMIT, maxBytes: 1_048_576 });
    const first = parsePage(raw, PAGE_LIMIT);
    if (first?.source !== "armada-runtime") return null;
    if (first.cursor === null && first.olderCursor === undefined) return { page: first, first: null };
    if (!first.cursor?.trim() || !first.olderCursor?.trim()) return null;
    if (!first.hasMore && first.threadStatus?.statusMessage !== INCOMPLETE_PROMPT) return { page: first, first: null };
    // WARNING: Only the server can deduplicate before filtering and resolve public prompt IDs for the entire read.
    const full = await readForwardHistory(logs, id, true);
    return full?.source === first.source && full.cursor?.trim() && full.olderCursor === undefined
      ? { page: full, first }
      : null;
  }

  return async function readAttentionTurn(logs: Logs, sandbox: AttentionSandbox) {
    if (!needsAttentionTurn(sandbox)) return null;
    const { id } = sandbox;
    const conversation = sandbox.conversation_ids.at(-1);
    const history =
      conversationReadDirection(sandbox, "history") === "backward"
        ? await readRuntimeHistory(logs, id)
        : { page: await readForwardHistory(logs, id, false), first: null };
    if (!history?.page || sandbox.conversation_ids.at(-1) !== conversation) return null;
    const { page, first } = history;
    const turn = summarizeEvents(page.events, conversation);
    if (turn.status === "failed" && !isRecoverableReason(turn.reason)) return turn;
    if (ambiguousHistory(page, sandbox.conversation_ids, turn)) return null;
    if (page.threadStatus?.statusMessage === INCOMPLETE_PROMPT && turn.status !== "running") return null;

    if (
      (sandbox.status === "running" || sandbox.status === "ready") &&
      [first, page].some(
        (read) =>
          read?.runtimeFailure || (read?.threadStatus && !["ready", "running"].includes(read.threadStatus.status)),
      )
    )
      return null;
    if (turn.status !== "running") {
      const ids = sandbox.conversation_ids;
      if (conflictsWithTurn(page, page, turn, ids)) return null;
      if (first) {
        const aliases = confirmedAliases(first, page, ids, turn);
        if (!aliases || conflictsWithTurn(first, page, turn, ids, aliases)) return null;
      }
    }
    return turn;
  };
}

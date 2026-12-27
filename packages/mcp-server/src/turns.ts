import type { MachineSizeEvidence, PlanLimit } from "@armada/core";
import {
  type AgentEvent,
  dedupeEvents,
  type ModelRateLimit,
  modelRateLimit,
  observedPromptOutcome,
  type PromptOutcome,
  type Provider,
  readPromptEvents,
  reportedTurnUsage,
  type SandboxInfo,
  type SandboxPlacementProviderId,
  type SandboxPullRequest,
  type SandboxStatus,
  type SandboxUsage,
  type TaskOutcome,
  type TurnModelEvidence,
  type TurnTokenUsage,
  turnModelEvidence,
  usageUnavailableReason,
} from "@armada/core";
import { VaultError } from "@armada/core/server";
import { completedUsageTurns } from "./account-spend.ts";
import type { SandboxView, ServerSandboxPatch, ServerSandboxStore } from "./data.ts";
import { DataError } from "./data-error.ts";
import { retainsDiskOnStop, runtimeBridgeProfile, runtimeBridgeTarget } from "./provider-runtime-admission.ts";

export const INTERRUPTED_LAUNCH_REASON =
  "Launch interrupted before completion; provider cleanup is retried until confirmed.";
export const MODAL_LAUNCH_FAILURE = "modal_launch_failed";

export function isFailedModalLaunch(sandbox: Pick<SandboxView, "status" | "statusReason">) {
  return sandbox.status === "failed" && sandbox.statusReason === MODAL_LAUNCH_FAILURE;
}

export function isInterruptedLaunch(sandbox: Pick<SandboxView, "status" | "statusReason">): boolean {
  return sandbox.status === "failed" && sandbox.statusReason === INTERRUPTED_LAUNCH_REASON;
}

// Registration is not readiness. Only the launch owner (or lifecycle recovery
// after its lease expires) may publish completion; status must remain readable.
export function isStatusReadFenced(sandbox: SandboxView): boolean {
  return (
    sandbox.status === "starting" ||
    sandbox.status === "stopping" ||
    Boolean(sandbox.stopRequestedAt) ||
    isInterruptedLaunch(sandbox) ||
    isFailedModalLaunch(sandbox) ||
    (sandbox.status === "failed" && sandbox.stoppedAt !== null)
  );
}

const EVENT_PAGE_LIMIT = 200;
const EVENT_PAGES = 50;
/** How often `wait` asks the provider again. */
export const WAIT_POLL_MS = 1000;

export interface PromptReport {
  rateLimit?: ModelRateLimit | null;
  requestedModel?: string | null;
  observedModel?: string | null;
  modelSelectionReason?: TurnModelEvidence["modelSelectionReason"];
  modelSelectionMessage?: string | null;
  promptId: string;
  conversationId: string | null;
  state: PromptOutcome["state"];
  /** Why the turn failed or was interrupted, from the prompt event or the usage-limit or expired-login event. */
  reason: string | null;
  limit?: PlanLimit;
}

export interface StatusReport {
  statusMessage?: string | null;
  /** Opaque launch reference (#2568); absent when none was given. */
  externalRef?: string;
  usage?: SandboxUsage | null;
  preservationNote?: string | null;
  taskOutcome?: TaskOutcome | null;
  pullRequests?: SandboxPullRequest[];
  credentialId?: string | null;
  credentialVersion?: number | null;
  id: string;
  provider: SandboxPlacementProviderId;
  golden: string | null;
  visibility: SandboxView["visibility"];
  harness: SandboxView["harness"];
  /** Persisted native repository directory; not an access boundary. */
  repositoryDir: string | null;
  machineSize: MachineSizeEvidence | null;
  /** Requested next-send default; not evidence of execution. */
  model: string | null;
  skills?: SandboxView["skills"];
  reasoningEffort: string | null;
  /** Armada's status, after this read. */
  status: SandboxStatus;
  /** Why it failed, as recorded. Null unless the status is failed. */
  statusReason: string | null;
  /** The provider's own state name, or null once the sandbox is deleted. */
  providerState: string | null;
  conversationIds: string[];
  expiresAt: string | null;
  providerExpiresAt: string | null;
  /** The turn asked about, or the latest one. Null before the first prompt. */
  prompt: PromptReport | null;
  /** The agent is not working: nothing more will happen until the next send. */
  settled: boolean;
}

const hasReportedCounters = (row: TurnTokenUsage) =>
  [row.inputTokens, row.outputTokens, row.cachedTokens, row.cacheWriteTokens, row.reasoningTokens].some(
    (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
  );

type StatusReader = Pick<Provider, "id" | "getPrompt" | "events"> &
  Partial<Pick<Provider, "get">> & {
    journal?: {
      promptId: string | null;
      unfinished: boolean;
      turnModel: { requestedModel: string | null; evidence: unknown } | null;
      usage: SandboxUsage | null;
    };
  };

export function hasConfirmedStop(sandbox: Pick<SandboxView, "status" | "stopRequestedAt" | "stoppedAt">) {
  return (
    (sandbox.status === "stopped" || sandbox.status === "failed") &&
    !sandbox.stopRequestedAt &&
    Boolean(sandbox.stoppedAt)
  );
}

export function downTurnState(sandbox: Pick<SandboxView, "status" | "statusReason">) {
  if (sandbox.status === "failed") return "failed" as const;
  return ["agent_finished", "idle_paused", "work_merged"].includes(sandbox.statusReason ?? "")
    ? ("finished" as const)
    : ("interrupted" as const);
}

export function unfinishedTurnOutcome(sandbox: SandboxView, info?: SandboxInfo) {
  const machine = info ? info.state : sandbox.status;
  const down = !sandbox.stopRequestedAt && (machine === "stopped" || machine === "failed");
  const state = !down ? "running" : machine === "failed" ? "failed" : downTurnState(sandbox);
  const outcome: PromptOutcome =
    state === "failed"
      ? { state, reason: (info && failureReason(info)) ?? sandbox.statusReason ?? "The machine failed." }
      : { state };
  return outcome;
}

/**
 * Reads where a sandbox is and records it. The prompt's status comes from `getPrompt` (events are
 * rewritten in place); a turn boat calls `finished` after a usage limit or an expired login is `failed`.
 * Runtime prompt activity is reported separately from the enrolled machine state.
 */
export async function readStatus(
  provider: StatusReader | null,
  store: ServerSandboxStore,
  sandbox: SandboxView,
  options: {
    promptId?: string;
    now: Date;
    stored?: boolean;
    onState?: (value: StatusReport) => void;
    signal?: AbortSignal;
  },
): Promise<StatusReport> {
  if (isStatusReadFenced(sandbox)) return report(sandbox, sandbox.status, null, null, null);

  if (sandbox.status === "deleted" || provider === null) {
    return report({ ...sandbox, statusReason: null }, "deleted", null, null, null);
  }

  const { signal } = options;
  const authorized = sandbox;
  signal?.throwIfAborted();
  const info = await provider.get?.(sandbox.providerSandboxId, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  const stored = options.stored || !info;
  if (retainsDiskOnStop(provider.id) && info?.state === "stopped" && info.retainedSnapshot !== "usable")
    return report(sandbox, "stopping", info, null, info.expiresAt ?? null);
  const target = options.promptId
    ? { promptId: options.promptId, conversationId: null }
    : sandbox.taskPromptId
      ? { promptId: sandbox.taskPromptId, conversationId: null }
      : await latestPrompt(provider, sandbox.providerSandboxId, false, signal);
  const observed = (prompt: PromptReport | null) => {
    if (!options.onState || signal?.aborted) return;
    options.onState(projectStatus(sandbox, info, prompt).report);
  };
  let prompt: PromptReport | null = null;
  let ended = false;
  const history: StatusReader = provider.journal
    ? { ...provider, events: (page) => provider.events({ ...page, limit: 1000, maxBytes: 1_048_576 }) }
    : provider;
  if (target) {
    let recorded: { requestedModel: string | null; evidence: unknown } | null = null;
    try {
      recorded =
        provider.journal?.promptId === target.promptId
          ? provider.journal.turnModel
          : ((await store.readTurnModel?.(sandbox.id, target.promptId)) ?? null);
    } catch {
      /* Telemetry unavailable: neutral unknown. */
    }
    const cached = recorded?.evidence as
      | (TurnModelEvidence & {
          terminalOutcome?: PromptOutcome;
          rateLimit?: ModelRateLimit | null;
        })
      | null;
    const request = {
      sandboxId: sandbox.providerSandboxId,
      promptId: target.promptId,
      ...(signal ? { signal } : {}),
      ...(target.conversationId ? { conversationId: target.conversationId } : {}),
    };
    let rateLimit: ModelRateLimit | null = null;
    let outcome: PromptOutcome;
    let evidence: TurnModelEvidence;
    let cacheOutcome = false;
    // Terminal observations survive provider history retention. Never substitute the sandbox default.
    signal?.throwIfAborted();
    if (cached?.terminalOutcome) {
      ended = true;
      outcome = cached.terminalOutcome;
      rateLimit = cached.rateLimit ?? null;
      evidence = {
        requestedModel: cached.requestedModel,
        observedModel: cached.observedModel,
        modelSelectionReason: cached.modelSelectionReason,
        modelSelectionMessage: cached.modelSelectionMessage,
      };
    } else {
      const state = await provider.getPrompt(request);
      signal?.throwIfAborted();
      outcome =
        state.status === "running" || state.status === "queued"
          ? unfinishedTurnOutcome(sandbox, info)
          : observedPromptOutcome(state.status, target.promptId, []);
      observed({
        ...target,
        state: outcome.state,
        reason: "reason" in outcome ? (outcome.reason ?? null) : null,
      });
      if (state.status === "running" || state.status === "queued") {
        let events: AgentEvent[] = [];
        try {
          events = provider.journal
            ? (await provider.events({ ...request, direction: "backward", limit: EVENT_PAGE_LIMIT })).events
            : (await readPromptEvents(provider, request)).events;
        } catch (error) {
          if (error instanceof VaultError) throw error;
          /* Status remains available when history is unavailable. */
        }
        rateLimit = modelRateLimit(events, target.promptId, options.now.getTime(), outcome.state === "running");
        evidence = turnModelEvidence(events, {
          promptId: target.promptId,
          requestedModel: recorded?.requestedModel ?? null,
          complete: false,
        });
        // A running turn is not a model-selection failure.
        evidence.modelSelectionReason = null;
        evidence.modelSelectionMessage = null;
      } else {
        ended = true;
        let events: AgentEvent[] = [];
        let complete = false;
        try {
          const read = await readPromptEvents(history, request);
          events = read.events;
          complete = read.complete;
        } catch (error) {
          if (error instanceof VaultError) throw error;
          /* Missing history cannot prove exact-model execution. */
        }
        rateLimit = modelRateLimit(events, target.promptId, options.now.getTime(), false);
        outcome = observedPromptOutcome(state.status, request.promptId, events);
        evidence = turnModelEvidence(events, {
          promptId: target.promptId,
          requestedModel: recorded?.requestedModel ?? null,
          complete,
        });
        const verified = evidence.modelSelectionReason !== "model_selection_unverified";
        const final = Boolean(provider.journal) || (verified && !stored);
        cacheOutcome = !!recorded && complete && final;
      }
    }
    const selectionFailed =
      outcome.state === "finished" &&
      recorded?.requestedModel != null &&
      evidence.modelSelectionReason === "model_selection_mismatch";
    prompt = {
      ...evidence,
      rateLimit,
      ...(!selectionFailed && outcome.state === "failed" && outcome.limit ? { limit: outcome.limit } : {}),
      ...target,
      state: selectionFailed ? "failed" : outcome.state,
      reason: selectionFailed
        ? evidence.modelSelectionReason
        : outcome.state === "failed" || outcome.state === "interrupted"
          ? (outcome.reason ?? null)
          : null,
    };
    observed(prompt);
    signal?.throwIfAborted();
    try {
      if (cacheOutcome) {
        await store.recordTurnModelEvidence?.(sandbox.id, target.promptId, {
          ...evidence,
          terminalOutcome: outcome,
          rateLimit,
        });
      }
    } catch {
      /* Status stays available. The next observation can retry telemetry storage. */
    }
    signal?.throwIfAborted();
    try {
      if (info)
        await store.recordAccountRateLimit?.(
          sandbox.id,
          target.promptId,
          outcome.state === "running" && rateLimit?.waiting && rateLimit.message.startsWith("Rate limited by")
            ? rateLimit.retryAt
            : null,
        );
    } catch {
      /* A telemetry write cannot change turn status. Existing retry evidence expires on its own. */
    }
  } else observed(null);

  // Stored Modal history already contains native counters; project it without waking compute.
  if (provider.journal) sandbox = { ...sandbox, usage: provider.journal.usage };
  const uncollected = provider.journal
    ? ended && !sandbox.usage?.turns.some((turn) => turn.promptId === prompt?.promptId)
    : prompt
      ? prompt.state !== "running"
      : sandbox.status !== "running";
  signal?.throwIfAborted();
  if (store.recordUsage && uncollected) {
    await collectSandboxUsage(history, store, sandbox, prompt?.promptId, signal);
    signal?.throwIfAborted();
    const refreshed = await store.get(sandbox.id);
    if (refreshed?.usage) sandbox = { ...sandbox, usage: refreshed.usage };
  }

  signal?.throwIfAborted();
  const projected = projectStatus(sandbox, info, prompt);
  // Stored projections never acquire activity/lifecycle leases or publish over a
  // concurrent admission. The existing lifecycle worker refreshes physical state.
  if (!info || stored || !projected.record) return projected.report;
  const {
    reason,
    report: { status: next },
  } = projected;
  if (next !== sandbox.status || reason !== sandbox.statusReason) {
    const patch: ServerSandboxPatch = {
      status: next,
      statusReason: reason,
      ...(sandbox.lifecycleGeneration === undefined ? {} : { expectedGeneration: sandbox.lifecycleGeneration }),
      ...(next === "stopped" || (next === "failed" && info.physicalExitConfirmed)
        ? { stoppedAt: (info.stoppedAt ?? options.now).toISOString() }
        : {}),
      ...((sandbox.status === "ready" || sandbox.status === "running") && (next === "stopped" || next === "failed")
        ? { providerObservation: { fromState: sandbox.status } }
        : {}),
    };
    try {
      await store.update(sandbox.id, patch);
    } catch (error) {
      if (!(error instanceof DataError && error.code === "sandbox_not_ready")) throw error;
      // Observation is not an activity: a concurrent lifecycle owner wins, but
      // must not turn an authorized read into a lease conflict or stale publish.
      if (!signal?.aborted) options.onState?.({ ...recordedStatus(authorized), settled: false });
      const current = await store.get(sandbox.id);
      if (!current) throw error;
      const recovered = {
        ...recordedStatus(current),
        settled:
          !current.stopRequestedAt &&
          (current.status === "stopped" ||
            current.status === "deleted" ||
            (current.status === "failed" && current.stoppedAt !== null)),
      };
      if (!signal?.aborted) options.onState?.(recovered);
      return recovered;
    }
  }
  const refreshed = store.recordUsage ? await store.get(sandbox.id) : null;
  return refreshed?.usage
    ? projectStatus({ ...sandbox, usage: refreshed.usage }, info, prompt).report
    : projected.report;
}

function projectStatus(sandbox: SandboxView, info: SandboxInfo | undefined, prompt: PromptReport | null) {
  const runtime = runtimeBridgeTarget(sandbox);
  const liveRuntime = runtime && (sandbox.status === "ready" || sandbox.status === "running");
  if (!info || (runtime && !(liveRuntime && (info.state === "failed" || info.state === "stopped")))) {
    const status = liveRuntime && info?.state === "stopping" ? "stopping" : sandbox.status;
    return { record: false as const, report: report(sandbox, status, info ?? null, prompt, info?.expiresAt ?? null) };
  }
  const next = nextStatus(sandbox.status, info, prompt);
  const reason =
    next === "failed"
      ? (failureReason(info) ?? sandbox.statusReason)
      : (next === "stopped" || next === "stopping") &&
          ["expired", "idle_paused", "agent_finished", "work_merged"].includes(sandbox.statusReason ?? "")
        ? sandbox.statusReason
        : null;
  return {
    record: true as const,
    reason,
    report: report({ ...sandbox, statusReason: reason }, next, info, prompt, info.expiresAt ?? null),
  };
}

function failureReason(info: SandboxInfo): string | null {
  if (info.state === "failed") return info.error ?? `The machine failed (${info.providerState}).`;
  return null;
}

function nextStatus(current: SandboxStatus, info: SandboxInfo, prompt: PromptReport | null): SandboxStatus {
  if (info.state === "stopped") return current === "failed" && !prompt ? "failed" : "stopped";
  if (info.state === "stopping") return current === "failed" && !prompt ? "failed" : "stopping";
  if (info.state === "failed") return "failed";
  if (current === "stopping") return "stopping";
  if (info.state === "starting") return current === "running" ? "running" : "starting";
  if (!prompt) return current === "starting" ? "ready" : current === "running" ? "running" : current;
  switch (prompt.state) {
    case "running":
      return "running";
    default:
      return "ready";
  }
}

/** A database-only observation: absent provider and turn evidence stays unknown. */
export function recordedStatus(sandbox: SandboxView): StatusReport {
  return report(sandbox, sandbox.status, null, null, null);
}

function report(
  sandbox: SandboxView,
  status: SandboxStatus,
  info: SandboxInfo | null,
  prompt: PromptReport | null,
  expiresAt: Date | null,
): StatusReport {
  const machineDown = status === "stopped" || status === "deleted" || (status === "failed" && !sandbox.stopRequestedAt);
  const collectionFenced = machineDown || status === "stopping" || sandbox.stopRequestedAt != null;
  return {
    usage:
      sandbox.usage && runtimeBridgeProfile(sandbox.provider)?.usageNeedsActiveCompute && collectionFenced
        ? {
            ...sandbox.usage,
            turns: sandbox.usage.turns.map((row) =>
              hasReportedCounters(row) || row.unavailableReason
                ? row
                : { ...row, unavailableReason: usageUnavailableReason("compute_inactive") },
            ),
          }
        : (sandbox.usage ?? null),
    taskOutcome: sandbox.taskOutcome ?? null,
    pullRequests: sandbox.pullRequests ?? [],
    id: sandbox.id,
    provider: sandbox.provider,
    ...(sandbox.externalRef ? { externalRef: sandbox.externalRef } : {}),
    golden: sandbox.golden,
    visibility: sandbox.visibility,
    harness: sandbox.harness,
    repositoryDir: sandbox.repositoryDir ?? null,
    machineSize: sandbox.machineSize ?? null,
    model: sandbox.model,
    skills: sandbox.skills ?? [],
    reasoningEffort: sandbox.reasoningEffort,
    credentialId: sandbox.credentialId ?? null,
    credentialVersion: sandbox.credentialVersion ?? null,
    status,
    statusReason:
      status === "stopping"
        ? (sandbox.lifecycleError ?? sandbox.statusReason)
        : status === "failed" || status === "stopped"
          ? sandbox.statusReason
          : null,
    providerState: info?.providerState ?? null,
    conversationIds: sandbox.conversationIds,
    preservationNote: [sandbox.preservationNote, info?.stopNote].filter(Boolean).join("; ") || null,
    expiresAt: sandbox.expiresAt ?? null,
    providerExpiresAt: expiresAt ? expiresAt.toISOString() : null,
    prompt,
    settled:
      !sandbox.stopRequestedAt &&
      status !== "stopping" &&
      (machineDown || (prompt ? prompt.state !== "running" : status !== "running" && status !== "starting")),
  };
}

/** The newest turn of the sandbox, from its prompt events. */
export async function latestPrompt(
  provider: Pick<Provider, "events">,
  sandboxId: string,
  complete = false,
  signal?: AbortSignal,
): Promise<{ promptId: string; conversationId: string | null } | null> {
  let latest: AgentEvent | undefined;
  let cursor: string | undefined;
  for (let page = 0; page < EVENT_PAGES; page++) {
    signal?.throwIfAborted();
    const read = await provider.events({
      sandboxId,
      direction: "backward",
      limit: EVENT_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
      ...(signal ? { signal } : {}),
    });
    latest = latestPromptEvent(read.events);
    if (latest || !read.hasMore) break;
    if (!read.olderCursor || read.olderCursor === cursor) {
      if (complete) throw new Error("Cannot prove latest turn: provider event cursor did not advance.");
      break;
    }
    cursor = read.olderCursor;
  }
  return latest?.promptId ? { promptId: latest.promptId, conversationId: latest.conversationId ?? null } : null;
}

async function allEvents(
  provider: Pick<Provider, "events">,
  sandboxId: string,
  complete = false,
  maxPages?: number,
  signal?: AbortSignal,
): Promise<AgentEvent[]> {
  const all: AgentEvent[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  for (let page = 0; maxPages === undefined ? complete || page < EVENT_PAGES : page < maxPages; page++) {
    signal?.throwIfAborted();
    const read = await provider.events({
      sandboxId,
      ...(cursor ? { cursor } : {}),
      limit: EVENT_PAGE_LIMIT,
      ...(signal ? { signal } : {}),
    });
    all.push(...read.events);
    if (!read.hasMore) break;
    if (!read.cursor || cursors.has(read.cursor) || read.cursor === cursor) {
      if (complete) throw new Error("Cannot prove latest turn: provider event cursor did not advance.");
      break;
    }
    if (complete && maxPages !== undefined && page === maxPages - 1)
      throw new Error("Complete event history exceeds the read budget.");
    cursors.add(read.cursor);
    cursor = read.cursor;
  }
  return dedupeEvents(all);
}

export async function withinBudget<T>(signal: AbortSignal, work: () => Promise<T>) {
  if (signal.aborted) return undefined;
  const spent = Promise.withResolvers<undefined>();
  const expire = () => spent.resolve(undefined);
  signal.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([spent.promise, work()]);
  } finally {
    signal.removeEventListener("abort", expire);
  }
}

/** One deadline covers all polls. Zero requests one observation without polling. */
export async function waitSettled<T extends StatusReport>(
  read: (signal?: AbortSignal) => Promise<T>,
  options: {
    timeoutMs: number;
    now: () => Date;
    sleep: (ms: number) => Promise<void>;
    budget?: AbortSignal;
    fallback?: () => T | undefined;
  },
): Promise<T & { timedOut: boolean }> {
  if (options.timeoutMs <= 0) {
    const status = await read();
    return { ...status, timedOut: !status.settled };
  }
  const deadline = options.now().getTime() + options.timeoutMs;
  const budget = options.budget ?? AbortSignal.timeout(options.timeoutMs);
  let last: T | undefined;
  for (;;) {
    const status = await withinBudget(budget, () => read(budget));
    const left = deadline - options.now().getTime();
    if (!status || budget.aborted || left <= 0) {
      const known = last ?? options.fallback?.();
      if (!known) throw new VaultError("unavailable", "Sandbox status was unavailable before the wait deadline.");
      return { ...known, timedOut: true };
    }
    if (status.settled) return { ...status, timedOut: false };
    last = status;
    await withinBudget(budget, () => options.sleep(Math.min(WAIT_POLL_MS, left)));
    if (budget.aborted || options.now().getTime() >= deadline) return { ...last, timedOut: true };
  }
}

/** Best-effort, bounded usage pull shared by terminal observation and controlled stop.
 * Keep persisted rows when provider history or the guest is temporarily unavailable. */
export async function collectSandboxUsage(
  provider: StatusReader,
  store: ServerSandboxStore,
  sandbox: SandboxView,
  targetPromptId?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!store.recordUsage) return;
  targetPromptId ??= sandbox.taskPromptId ?? undefined;
  try {
    const history = await allEvents(provider, sandbox.providerSandboxId, true, EVENT_PAGES, signal).catch(() => null);
    if (signal?.aborted) return;
    const events = history ?? [];
    const collected = reportedTurnUsage(events);
    const observations = [...collected.turns];
    const retained = (await store.get(sandbox.id))?.usage ?? sandbox.usage;
    const rows = new Map((retained?.turns ?? []).map((row) => [JSON.stringify([row.promptId, row.model]), row]));
    for (const row of collected.turns) rows.set(JSON.stringify([row.promptId, row.model]), row);
    // An admitted but unmeasured target is a real turn, not a falsely complete subtotal.
    if (targetPromptId && ![...rows.values()].some((row) => row.promptId === targetPromptId)) {
      rows.set(JSON.stringify([targetPromptId, null]), {
        promptId: targetPromptId,
        model: null,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
      });
    }
    const measuredPrompts = new Set(
      [...rows.values()].filter((row) => row.model !== null && hasReportedCounters(row)).map((row) => row.promptId),
    );
    for (const [key, row] of rows) {
      if (
        row.model === null &&
        measuredPrompts.has(row.promptId) &&
        [row.inputTokens, row.outputTokens, row.cachedTokens, row.cacheWriteTokens, row.reasoningTokens].every(
          (value) => value == null,
        )
      )
        rows.delete(key);
    }
    const knownTurns = Math.max(
      retained?.turnCount ?? 0,
      collected.turnCount,
      targetPromptId ? 1 : 0,
      new Set([...rows.values()].map((r) => r.promptId)).size,
    );
    const hasReliableCompletionTime =
      runtimeBridgeProfile(provider.id)?.reliableCompletionTime !== "runtime-only" || sandbox.boatRuntime;
    if (signal?.aborted) return;
    await store.recordUsage(
      sandbox.id,
      {
        turnCount: history === null && knownTurns === 0 ? null : knownTurns,
        turns: [...rows.values()],
      },
      {
        observations,
        ...(hasReliableCompletionTime ? { completed: completedUsageTurns(events) } : {}),
      },
    );
  } catch {
    /* Optional telemetry never changes lifecycle success. */
  }
}

/** Timestamp order with the last encountered body winning ties, without reordering the stream. */
export function latestPromptEvent(events: readonly AgentEvent[]): AgentEvent | undefined {
  let latest: AgentEvent | undefined;
  for (const event of events) {
    if (event.kind === "prompt" && event.promptId && (!latest || event.at >= latest.at)) latest = event;
  }
  return latest;
}

import { type AgentEvent, idlePauseMessage, observedPromptOutcome } from "@armada/core";
import {
  DEFAULT_WAIT_SECONDS,
  sandboxIdInput as id,
  LOGS_OUTPUT,
  MAX_LOG_PAGES,
  SANDBOX_STATUSES,
  sandboxOperations,
} from "@armada/core/contract";
import { type Provider, ProviderError, type SandboxStatus, VaultError } from "@armada/core/server";
import * as z from "zod";
import { publicSandboxStatusOf, type SandboxView } from "./data.ts";
import { readEventPages } from "./event-pagination.ts";
import { publicLogEvents } from "./model-usage.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { ToolError } from "./tool-error.ts";
import type { ToolRegistrar } from "./tool-registration.ts";
import type { ToolContext } from "./tools.ts";
import {
  downTurnState,
  hasConfirmedStop,
  isStatusReadFenced,
  latestPromptEvent,
  type PromptReport,
  readStatus,
  recordedStatus,
  type StatusReport,
  unfinishedTurnOutcome,
  waitSettled,
  withinBudget,
} from "./turns.ts";

export { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "@armada/core/contract";

type VisibleSandbox = (sandboxId: string) => Promise<SandboxView>;

const LIVE_STATUS_BUDGET_MS = 2000;

export function logicalExpiry(expiresAt: string | null | undefined, now: Date) {
  const deadline = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const timeLeftSeconds = Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now.getTime()) / 1000)) : null;
  return {
    expiresAt: expiresAt ?? null,
    timeLeftSeconds,
    expiringSoon: timeLeftSeconds !== null && timeLeftSeconds <= 300,
  };
}

export function registerListTool(context: ToolContext, tool: ToolRegistrar) {
  const { caller, data } = context;
  tool("list", sandboxOperations.listSandboxes.tool, async (args) => {
    const statuses: readonly SandboxStatus[] = args.status ?? SANDBOX_STATUSES.filter((name) => name !== "deleted");
    const limit = args.limit ?? 25;
    const page = args.page ?? 1;
    const { rows, total } = await data.sandboxes.list({
      statuses,
      limit,
      page,
      ...(args.idPrefix === undefined ? {} : { idPrefix: args.idPrefix }),
      ...(args.harness === undefined ? {} : { harness: args.harness }),
      ...(args.golden === undefined ? {} : { goldenId: args.golden }),
      ...(args.owner === undefined ? {} : { ownerId: args.owner === "me" ? caller.userId : args.owner }),
      ...(args.externalRef === undefined ? {} : { externalRef: args.externalRef }),
    });
    const hasMore = page * limit < total;
    return {
      total,
      page,
      limit,
      hasMore,
      nextPage: hasMore && page < 1_000_000 ? page + 1 : null,
      sandboxes: rows.map((row) => ({
        ...row,
        ...logicalExpiry(row.expiresAt, context.now()),
        statusMessage: idlePauseMessage(row, context.now()),
      })),
    };
  });
}

export function registerStatusTools(
  context: ToolContext,
  tool: ToolRegistrar,
  visible: VisibleSandbox,
  measure: NonNullable<ToolContext["measure"]>,
) {
  const { caller, data } = context;
  const statusOf = async (
    sandboxId: string,
    promptId: string | undefined,
    options: {
      stored?: boolean;
      allowRecordedFallback?: boolean;
      recorded?: boolean;
      signal?: AbortSignal;
      onVisible?: (report: StatusReport) => void;
      onState?: (report: StatusReport) => void;
      publicIds?: Map<string, string>;
      row?: SandboxView | null | undefined;
    } = {},
  ) => {
    const { stored, allowRecordedFallback, recorded, signal } = options;
    const currentTurn = promptId === undefined;
    const [queued, row] = await Promise.all([
      context.accountTurns?.status(caller, sandboxId, promptId),
      options.row !== undefined
        ? options.row
        : measure("sandbox_read", () => data.sandboxes.get(sandboxId, { publicStatus: true })),
    ]);
    signal?.throwIfAborted();
    if (queued && "nativePromptId" in queued) {
      const publicId = promptId ?? queued.publicPromptId;
      if (publicId) options.publicIds?.set(queued.nativePromptId, publicId);
      promptId = queued.nativePromptId;
    }
    const waiting = queued && !("nativePromptId" in queued) ? queued : undefined;
    if (waiting?.requestId) options.publicIds?.set(waiting.requestId, waiting.requestId);
    const routed =
      !row || usesHostLaunch(row.provider)
        ? await context.dockerControls?.invoke(
            caller,
            "status",
            {
              id: sandboxId,
              ...(promptId && !waiting ? { prompt_id: promptId } : {}),
              ...(recorded ? { recorded: true } : {}),
            },
            signal
              ? {
                  signal,
                  onVisible: (status) => options.onVisible?.({ ...status, providerExpiresAt: null, prompt: null }),
                }
              : undefined,
          )
        : undefined;
    const queuePatch = waiting
      ? {
          statusMessage: waiting.message,
          settled: waiting.failed ?? false,
          prompt: {
            promptId: waiting.requestId!,
            conversationId: waiting.conversationId!,
            state: waiting.failed ? ("failed" as const) : ("running" as const),
            reason: waiting.message,
          },
        }
      : {};
    if (routed?.handled) {
      const report = routed.result as StatusReport;
      return { ...report, ...logicalExpiry(report.expiresAt, context.now()), providerExpiresAt: null, ...queuePatch };
    }
    if (signal && !row) throw new ToolError("not_found", `No sandbox with id '${sandboxId}' that you can see.`);
    const found = row ?? (await visible(sandboxId));
    const confirmedStop = hasConfirmedStop(found);
    const fenced = found.status === "deleted" || isStatusReadFenced(found);
    const enrolled = found.status === "ready" || found.status === "running";
    const jobReader =
      enrolled || (!recorded && (confirmedStop || (!waiting && !fenced)))
        ? await context.modalJobReader?.(found)
        : null;
    signal?.throwIfAborted();
    const enrolledStatus = enrolled
      ? jobReader
        ? jobReader.enrolledStatus
        : fenced || usesHostLaunch(found.provider)
          ? undefined
          : publicSandboxStatusOf(found)
      : undefined;
    const setupPending = enrolledStatus === "starting";
    if (setupPending || enrolledStatus === "failed")
      return {
        ...recordedStatus(found),
        ...logicalExpiry(found.expiresAt, context.now()),
        status: enrolledStatus,
        statusReason: setupPending ? null : (jobReader?.setupFailure ?? null),
        settled: !setupPending,
        statusMessage: jobReader
          ? setupPending
            ? "Modal launch setup is still in progress."
            : "Modal launch setup failed."
          : setupPending
            ? "Launch setup is still in progress."
            : "Launch setup failed.",
        ...(currentTurn ? {} : queuePatch),
      };
    const stopEvidence = (status: SandboxStatus) =>
      jobReader?.stopConfirmed(status) ? { providerState: "stopped" } : {};
    if (waiting)
      return {
        ...recordedStatus(found),
        ...logicalExpiry(found.expiresAt, context.now()),
        ...queuePatch,
        ...stopEvidence(found.status),
      };
    if (recorded) {
      const report = recordedStatus(found);
      return {
        ...report,
        settled: report.settled && (jobReader?.settled ?? true),
        ...logicalExpiry(found.expiresAt, context.now()),
        statusMessage: `Recorded state only; use armada info ${sandboxId} --live for provider and prompt details.`,
      };
    }
    const live = async () => {
      const storedProvider = stored ? context.storedProviders?.[found.provider] : undefined;
      const provider = fenced
        ? null
        : (jobReader ?? (storedProvider ? await storedProvider(found) : await context.provider(found)));
      const result = await measure("state", () =>
        readStatus(provider, data.sandboxes, found, {
          stored: storedProvider !== undefined,
          ...(signal ? { signal } : {}),
          ...(promptId ? { promptId } : {}),
          ...(options.onState && !jobReader ? { onState: options.onState } : {}),
          now: context.now(),
        }),
      );
      return {
        ...result,
        settled: result.settled && (!jobReader || !currentTurn || jobReader.settled),
        ...logicalExpiry(result.expiresAt, context.now()),
        statusMessage: idlePauseMessage(result, context.now()),
        ...stopEvidence(result.status),
      };
    };
    if (!signal || fenced) return live();
    const fallback = (statusMessage: string) => {
      const journal = jobReader?.journal;
      const open = journal?.promptId && journal.unfinished && (!promptId || promptId === journal.promptId);
      const outcome = open ? unfinishedTurnOutcome(found) : undefined;
      const prompt =
        journal?.promptId && outcome
          ? {
              promptId: journal.promptId,
              conversationId: null,
              state: outcome.state,
              reason: "reason" in outcome ? (outcome.reason ?? null) : null,
            }
          : null;
      return {
        ...recordedStatus(found),
        prompt,
        settled: confirmedStop,
        ...logicalExpiry(found.expiresAt, context.now()),
        statusMessage,
        ...stopEvidence(found.status),
      };
    };
    if (jobReader) options.onVisible?.(fallback(""));
    if (!allowRecordedFallback) return live();
    try {
      return await live();
    } catch (error) {
      if (jobReader || !(error instanceof ProviderError)) throw error;
      return fallback("Provider observation unavailable; showing recorded state.");
    }
  };

  function observation(
    args: { id: string; prompt_id?: string | undefined; recorded?: boolean | undefined },
    timeoutMs?: number,
  ) {
    const ms = timeoutMs || LIVE_STATUS_BUDGET_MS;
    const signal = context.liveStatusBudget?.(ms) ?? AbortSignal.timeout(ms);
    const publicIds = new Map<string, string>();
    let known: (StatusReport & ReturnType<typeof logicalExpiry>) | undefined;
    const onVisible = (report: StatusReport) => {
      known = {
        ...report,
        ...logicalExpiry(report.expiresAt, context.now()),
        statusMessage: timeoutMs
          ? "Wait deadline reached before live details were available. Showing recorded state."
          : "Live details did not answer within 2 seconds; showing recorded state.",
      };
    };
    const read = async () => {
      const lookup = () => measure("sandbox_read", () => data.sandboxes.get(args.id, { publicStatus: true }));
      const row = timeoutMs || signal.aborted ? await lookup() : await withinBudget(signal, lookup);
      if (row && !usesHostLaunch(row.provider))
        onVisible({
          ...recordedStatus(row),
          status: publicSandboxStatusOf(row),
          settled: row.status === "deleted" || hasConfirmedStop(row),
        });
      const observe = () =>
        statusOf(args.id, args.prompt_id, {
          row,
          stored: timeoutMs === undefined && args.recorded === undefined,
          recorded: args.recorded === true,
          allowRecordedFallback: !timeoutMs && !args.recorded,
          signal,
          publicIds,
          onVisible,
          onState: (report) => {
            known = {
              ...report,
              ...logicalExpiry(report.expiresAt, context.now()),
              statusMessage: idlePauseMessage(report, context.now()),
            };
          },
        });
      if (timeoutMs) {
        signal.throwIfAborted();
        return observe();
      }
      const result = await withinBudget(signal, observe);
      if (result) return result;
      if (known) return known;
      throw new VaultError("unavailable", "Sandbox status was unavailable before the deadline.");
    };
    const enrich = async <T extends StatusReport>(report: T) => {
      const ids = [
        ...(report.prompt ? [report.prompt.promptId] : []),
        ...(report.usage?.turns.map((turn) => turn.promptId) ?? []),
      ].filter((id) => !publicIds.has(id));
      const map = ids.length && context.accountTurns?.publicPromptIds;
      const [aliases, billingAccount, launch] = await Promise.all([
        map ? withinBudget(signal, () => context.accountTurns!.publicPromptIds(caller, args.id, ids)) : undefined,
        context.sandboxBillingAccount ? withinBudget(signal, () => context.sandboxBillingAccount!(args.id)) : undefined,
        timeoutMs === undefined && data.sandboxes.launchTiming
          ? withinBudget(signal, () => data.sandboxes.launchTiming!(args.id))
          : undefined,
      ]);
      if (map || publicIds.size) {
        const resolve = (id: string) => publicIds.get(id) ?? (map && !aliases ? undefined : (aliases?.get(id) ?? id));
        if (report.prompt) {
          const promptId = resolve(report.prompt.promptId);
          report.prompt = promptId ? { ...report.prompt, promptId } : null;
        }
        if (report.usage)
          report.usage = {
            ...report.usage,
            turns: report.usage.turns.flatMap((turn) => {
              const promptId = resolve(turn.promptId);
              return promptId ? [{ ...turn, promptId }] : [];
            }),
          };
      }
      return {
        ...report,
        ...(billingAccount !== undefined && { billingAccount }),
        ...(launch !== undefined && { launch }),
      };
    };
    return { signal, read, enrich, fallback: () => known };
  }

  const readStatusTool = tool(
    "status",
    sandboxOperations.sandboxStatus.tool,
    async (args) => {
      const current = observation(args);
      return current.enrich(await current.read());
    },
    true,
  );

  const waitTool = tool(
    "wait",
    sandboxOperations.waitSandbox.tool,
    async (args) => {
      const timeoutMs = (args.timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
      const current = observation(args, timeoutMs);
      return current.enrich(
        await waitSettled(current.read, {
          timeoutMs,
          budget: current.signal,
          fallback: current.fallback,
          now: context.now,
          sleep: context.sleep,
        }),
      );
    },
    true,
  );

  return { statusOf, readStatusTool, waitTool };
}

export function registerLogsTool(
  context: ToolContext,
  tool: ToolRegistrar,
  visible: VisibleSandbox,
  surface: "mcp" | "rest",
) {
  tool(
    "logs",
    {
      title: "Read events",
      description:
        "The agent's events oldest first: prompts (with status and failure reason), messages and tool calls, " +
        "steers. The default is one bounded page (100 events). Set all to read every available page (up to " +
        `${MAX_LOG_PAGES} pages) in one response. Pass the returned cursor as since_cursor to read only what is new. ` +
        "An event read twice has the same id and the newer body; each id appears once per response.",
      input: {
        id,
        since_cursor: z.string().min(1).optional().describe("The cursor of the previous page."),
        limit: z.number().int().min(1).max(500).optional(),
        all: z.boolean().optional().describe("Read up to 100 pages. Use forward direction only."),
        direction: z.enum(["forward", "backward"]).optional(),
        maxBytes: z.number().int().min(256).max(1048576).optional(),
        coalesce: z.boolean().optional(),
      },
      output: {
        ...LOGS_OUTPUT,
        settled:
          surface === "rest"
            ? LOGS_OUTPUT.settled.describe("Whether the current turn has settled. Use status or wait for live probes.")
            : LOGS_OUTPUT.settled.describe("Whether the current turn has settled. Use status for live probes."),
      },
      readOnly: true,
    },
    async (args) => {
      const found = await visible(args.id);
      if (found.status === "deleted") throw new ToolError("conflict", "Sandbox is deleted.");
      const resolveProvider = context.logProvider ?? context.storedProviders?.[found.provider] ?? context.provider;
      const provider = await resolveProvider(found);
      const durableSettled =
        "followSettled" in provider && typeof provider.followSettled === "function"
          ? await (provider.followSettled as (fenceEvents?: boolean) => Promise<boolean | undefined>)(false)
          : undefined;
      const page = await readLogs(provider, found.providerSandboxId, {
        ...(args.since_cursor ? { since_cursor: args.since_cursor } : {}),
        ...(args.limit ? { limit: args.limit } : {}),
        ...(args.all ? { all: true } : {}),
        ...(args.direction ? { direction: args.direction } : {}),
        ...(args.maxBytes ? { maxBytes: args.maxBytes } : {}),
        ...(args.coalesce !== undefined ? { coalesce: args.coalesce } : {}),
      });
      const { threadStatus, settled } = buildLogsThreadStatus(found, page.rawEvents, context.now(), durableSettled);
      return {
        ...page.response,
        events: page.response.events.map((item) => ({ ...item })),
        threadStatus,
        settled,
      };
    },
  );
}

export function buildLogsThreadStatus(
  sandbox: SandboxView,
  events: readonly AgentEvent[],
  now: Date,
  durableSettled?: boolean,
) {
  const latest = latestPromptEvent(events);
  const terminal = sandbox.status === "stopped" || sandbox.status === "failed" || sandbox.status === "deleted";
  const terminalState =
    sandbox.status === "stopped" && durableSettled === true ? ("finished" as const) : downTurnState(sandbox);
  let prompt: PromptReport | null = null;
  if (
    latest?.kind === "prompt" &&
    latest.promptId &&
    (!sandbox.taskPromptId || latest.promptId === sandbox.taskPromptId)
  ) {
    const outcome = observedPromptOutcome(latest.status, latest.promptId, events);
    const state =
      outcome.state === "running"
        ? terminal
          ? terminalState
          : durableSettled === true
            ? ("finished" as const)
            : outcome.state
        : outcome.state;
    const reason = outcome.state === "failed" || outcome.state === "interrupted" ? (outcome.reason ?? null) : null;
    prompt = {
      promptId: latest.promptId,
      conversationId: latest.conversationId ?? null,
      state,
      reason: state === "failed" || state === "interrupted" ? reason : null,
      ...(outcome.state === "failed" && outcome.limit ? { limit: outcome.limit } : {}),
    };
  } else if (sandbox.taskPromptId && (durableSettled !== undefined || sandbox.status === "running" || terminal)) {
    prompt = {
      promptId: sandbox.taskPromptId,
      conversationId: sandbox.conversationIds?.at(-1) ?? null,
      state: terminal ? terminalState : durableSettled ? "finished" : "running",
      reason: null,
    };
  }
  const down =
    sandbox.status === "stopped" ||
    sandbox.status === "deleted" ||
    (sandbox.status === "failed" && !sandbox.stopRequestedAt);
  const baseSettled =
    !sandbox.stopRequestedAt &&
    sandbox.status !== "stopping" &&
    (down || (prompt ? prompt.state !== "running" : sandbox.status !== "running" && sandbox.status !== "starting"));
  return {
    threadStatus: {
      status: sandbox.status,
      statusMessage: idlePauseMessage(sandbox, now),
      prompt,
      usage: sandbox.usage ?? null,
    },
    settled: durableSettled === undefined ? baseSettled : baseSettled && durableSettled,
  };
}

async function readLogs(
  provider: Pick<Provider, "events">,
  sandboxId: string,
  args: {
    since_cursor?: string;
    limit?: number;
    all?: boolean;
    direction?: "forward" | "backward";
    maxBytes?: number;
    coalesce?: boolean;
  },
) {
  const { events, cursor, hasMore, olderCursor, source, runtimeFailure } = await readEventPages(
    (cursor) =>
      provider.events({
        sandboxId,
        ...(args.direction ? { direction: args.direction } : {}),
        ...(args.maxBytes ? { maxBytes: args.maxBytes } : {}),
        ...(args.coalesce !== undefined ? { coalesce: args.coalesce } : {}),
        ...(cursor ? { cursor } : {}),
        ...(args.limit ? { limit: args.limit } : {}),
      }),
    args.since_cursor,
    args.all === true,
  );
  return {
    rawEvents: events,
    response: {
      ...(olderCursor ? { olderCursor } : {}),
      ...(source ? { source } : {}),
      ...(runtimeFailure ? { runtimeFailure } : {}),
      events: publicLogEvents(events),
      cursor,
      hasMore,
    },
  };
}

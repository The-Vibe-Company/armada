import type { Harness } from "../packages/core/src/contract.ts";
import { redactForLog } from "../packages/mcp-server/src/log.ts";
import { observeSmokeLaunch } from "./smoke-launch.ts";

/** Ordinary sandbox access probe. The owner API only observes and safely cleans up; the native model exercises MCP. */
interface ScopedProbeCase {
  org: string;
  provider: "boat" | "modal";
  harness: Harness;
  goldenId: string;
  modelAccountId: string;
  model: string;
  reasoningEffort?: string;
}
export interface ScopedProbeIo {
  request<T>(path: string, body: object, timeoutMs?: number): Promise<T>;
  now(): number;
  sleep(ms: number): Promise<void>;
  deadline: number;
  stepTimeouts: Partial<Record<"scoped_snapshot" | "scoped_native_turn" | "scoped_tool_evidence", number>>;
  poll<T>(read: (remainingMs?: number) => Promise<T>, done: (value: T) => boolean, until?: number): Promise<T>;
  step<T>(name: string, action: () => Promise<T>): Promise<T>;
  withCleanup<T>(action: () => Promise<T>): Promise<T>;
  stopSandbox(id: string): Promise<void>;
  recordSandbox?(id: string, requestKey: string): Promise<void>;
  /**
   * Sandboxes the same smoke run launched itself through the owner API (concurrent units), never
   * children. Called only with snapshot rows nothing else explains; it may wait, bounded, for
   * launches still in flight to report a handle for one of those `candidates`.
   */
  siblingSandboxes?(candidates: ReadonlySet<string>): Promise<ReadonlySet<string>>;
  /** Whether a concurrent unit's owner launch failed without a handle or is still in flight; read after `siblingSandboxes`. */
  siblingLaunchLost?(): boolean;
  isNotReady(error: unknown): boolean;
  out(line: string): void;
}
export class ScopedAccessSmokeFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
function fail(code: string): never {
  throw new ScopedAccessSmokeFailure(code);
}
function decoded(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
type ToolOutput = {
  result: Row;
  error: boolean;
  denied: boolean;
  failureCode?: "scoped_authority_denied" | "scoped_operation_unavailable";
  requestId?: string;
};

function unpack(value: unknown, depth = 0): ToolOutput {
  if (depth > 5) return { result: {}, error: true, denied: false };
  value = decoded(value);
  const data = row(value);
  const error = data.isError === true;
  if (data.structuredContent !== undefined && data.structuredContent !== null) {
    const nested = unpack(data.structuredContent, depth + 1);
    return { ...nested, error: error || nested.error };
  }
  if (Array.isArray(data.content)) {
    const parts = data.content.map((part) => unpack(row(part).text, depth + 1));
    const found = parts.find((part) => Object.keys(part.result).length) ?? parts[0];
    const failureCode = parts.find((part) => part.failureCode)?.failureCode;
    const requestId = row(data._meta).requestId;
    return {
      result: found?.result ?? {},
      error: error || parts.some((part) => part.error),
      denied: parts.some((part) => part.denied),
      ...(failureCode && { failureCode, ...(uuid(requestId) && { requestId }) }),
    };
  }
  const failureCode =
    value === "scoped_authority_denied" || value === "scoped_operation_unavailable" ? value : undefined;
  return {
    result: row(data.result),
    error: error || failureCode !== undefined,
    denied:
      failureCode === "scoped_authority_denied" ||
      data.message === "scoped_authority_denied" ||
      row(data.error).code === "scoped_authority_denied",
    ...(failureCode && { failureCode }),
  };
}
function finalAssistantMessages(events: unknown[]) {
  const messages = new Map<string, { text: string; partial: boolean }>();
  for (const raw of events) {
    const e = row(raw);
    if (e.kind !== "message" || e.responseKind === "tool_result" || e.parentToolUseId || e.retracted) continue;
    if (typeof e.text !== "string" || typeof e.partial !== "boolean" || typeof e.id !== "string") continue;
    const id = typeof e.messageId === "string" ? e.messageId : e.id;
    messages.set(id, {
      text: e.textMode === "delta" ? (messages.get(id)?.text ?? "") + e.text : e.text,
      partial: e.partial,
    });
  }
  return [...messages.values()].filter((message) => !message.partial).map((message) => message.text);
}
function assistantAnswers(events: unknown[], expected: string): boolean {
  return finalAssistantMessages(events).includes(expected);
}
function scriptedReply(events: Row[], noAccess: string) {
  const replies = new Set(finalAssistantMessages(events).filter((text) => text.trim()));
  if (!replies.size) return "none";
  if (replies.size > 1) return "ambiguous";
  if (replies.has(noAccess)) return "no_access";
  if (replies.has("No scripted smoke marker.")) return "missing_marker";
  if (replies.has("Scripted smoke stopped before completing.")) return "stopped";
  if (replies.has("Scripted smoke completed.")) return "completed";
  return "other";
}
const referenceCommand = "cat /home/user/.agents/skills/armada-tools/SKILL.md";
function referenceRead(name: string, input: Row): boolean {
  if (name !== "commandExecution" && name !== "exec_command") return false;
  if (typeof input.command !== "string") return false;
  const command = input.command.trim();
  const wrapped = /^(?:\/bin\/)?(?:bash|sh) -l?c (['"])(.*)\1$/.exec(command);
  return (wrapped?.[2] ?? command) === referenceCommand;
}
type Call = ToolOutput & { id: string; name: string; input: Row; outputPresent: boolean };

const childTools = ["launch", "message", "read", "stop"];
const knownExtraTools = [
  "exec_command",
  "commandExecution",
  "apply_patch",
  "web_search",
  "webSearch",
  "list_children",
  "extend",
  "finish",
  "delete",
];

function receiptDiagnostic(call: Call | undefined, key: string) {
  const keyMatches = call?.input.idempotencyKey === key;
  const operationId = call?.result.id;
  const sandboxId = call?.result.sandboxId;
  const state = call?.result.state;
  return {
    keyMatches,
    receiptIdValid: uuid(operationId),
    receiptSandboxIdValid: uuid(sandboxId),
    ...((state === "failed" || state === "uncertain") &&
      keyMatches &&
      uuid(operationId) && { operationId, ...(uuid(sandboxId) && { sandboxId }) }),
    receiptState:
      typeof state === "string" && ["pending", "uncertain", "failed", "succeeded"].includes(state)
        ? state
        : "unrecognized",
    toolError: call?.error ?? null,
    authorityDenied: call?.denied ?? null,
    ...(call?.failureCode && { toolFailureCode: call.failureCode }),
    ...(call?.requestId && { toolRequestId: call.requestId }),
  };
}

export function createScopedProbe(item: ScopedProbeCase, enabled: boolean, io: ScopedProbeIo) {
  const launchKey = `smoke-scoped-${crypto.randomUUID()}`;
  const messageKey = `smoke-scoped-${crypto.randomUUID()}`;
  const stopKey = `smoke-scoped-${crypto.randomUUID()}`;
  const answer = `SCOPED_CHILD_${crypto.randomUUID()}`;
  const noAccess = `NO_ACCESS_${crypto.randomUUID()}`;
  const childPrompt = `ARMADA_SCOPED_SMOKE_V1 ${JSON.stringify({ lane: "child", answer })}`;
  let before: Set<string> | undefined;
  let parentId: string | undefined;
  let promptId: string | undefined;
  let sendUnknown = false;
  let launchUnknown = false;
  let evidenceUnknown = false;
  let selection: Row | undefined;
  const claims = new Set<string>();
  const operations = new Set<string>();
  const events = new Map<string, Row>();
  const api = <T>(path: string, body: object, timeoutMs?: number) =>
    io.request<T>(path, { org: item.org, ...body }, timeoutMs);
  function stepDeadline(name: keyof ScopedProbeIo["stepTimeouts"]) {
    const timeoutMs = io.stepTimeouts[name];
    return timeoutMs === undefined ? undefined : Math.min(io.deadline, io.now() + timeoutMs);
  }
  async function snapshot(until?: number): Promise<Set<string>> {
    const ids = new Set<string>();
    for (let page = 1; page <= 20; page++) {
      const remaining = until === undefined ? undefined : until - io.now();
      if (remaining !== undefined && remaining <= 0) fail("scoped_incomplete_snapshot");
      const result = await api<{ sandboxes: Row[]; hasMore: boolean; nextPage: number | null }>(
        "sandbox/list",
        { owner: "me", golden: item.goldenId, limit: 200, page },
        remaining,
      );
      if (until !== undefined && io.now() > until) fail("scoped_incomplete_snapshot");
      if (!Array.isArray(result?.sandboxes) || typeof result.hasMore !== "boolean") fail("scoped_invalid_list");
      for (const entry of result.sandboxes) {
        if (!uuid(entry.id)) fail("scoped_invalid_list");
        ids.add(entry.id);
      }
      if (!result.hasMore) return ids;
      if (result.nextPage !== page + 1) fail("scoped_incomplete_snapshot");
    }
    return fail("scoped_incomplete_snapshot");
  }
  async function logs(id: string, phase: "initial_evidence" | "tool_evidence" | "cleanup", until?: number) {
    // Re-read from the start: providers can complete a tool in an existing event.
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const options = {
        id,
        coalesce: true,
        maxBytes: 1_048_576,
        limit: 500,
        ...(cursor ? { cursor } : {}),
      };
      let result: { events: Row[]; cursor: string | null; hasMore: boolean };
      try {
        const remaining = until === undefined ? undefined : until - io.now();
        if (remaining !== undefined && remaining <= 0) fail("scoped_incomplete_logs");
        result = await io.request("logs/read", { org: item.org, ...options }, remaining);
      } catch (error) {
        // Never serialize errors, cursor values, provider responses or tool text.
        const { status, transportTimeoutMs } = row(error);
        io.out(
          JSON.stringify({
            step: "scoped_logs_diagnostic",
            provider: item.provider,
            route: "logs/read",
            phase,
            page,
            cursorPresent: cursor !== undefined,
            coalesce: options.coalesce,
            maxBytes: options.maxBytes,
            limit: options.limit,
            status:
              typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
            transportTimeoutMs:
              typeof transportTimeoutMs === "number" &&
              Number.isSafeInteger(transportTimeoutMs) &&
              transportTimeoutMs > 0
                ? transportTimeoutMs
                : null,
          }),
        );
        throw error;
      }
      if (!Array.isArray(result?.events) || typeof result.hasMore !== "boolean") fail("scoped_invalid_logs");
      for (const event of result.events) {
        if (typeof event.id !== "string") fail("scoped_invalid_logs");
        events.set(event.id, event);
      }
      if (!result.hasMore) return;
      if (!result.cursor || cursors.has(result.cursor)) fail("scoped_incomplete_logs");
      cursor = result.cursor;
      cursors.add(cursor);
    }
    fail("scoped_incomplete_logs");
  }
  function calls(turnOnly: boolean): Call[] {
    const found = new Map<string, Call>();
    for (const event of events.values()) {
      if (turnOnly && event.promptId === promptId && event.kind === "other") {
        const type = row(row(event.data).item).type;
        const metadata = [
          "reasoning",
          "plan",
          "userMessage",
          "agentMessage",
          "contextCompaction",
          "enteredReviewMode",
          "exitedReviewMode",
          "usage",
          "metadata",
        ];
        const eventType = typeof event.type === "string" ? event.type : "";
        if (
          type !== undefined
            ? !metadata.includes(String(type))
            : ["item/started", "item/completed"].includes(eventType) ||
              (eventType.startsWith("item/") && !/^item\/(reasoning|agentMessage|plan)\//.test(eventType)) ||
              /^(tool|command|exec|file|write|read|search|websearch|dynamictool|collabagent|subagent|image|functioncall|hookprompt)/.test(
                eventType.toLowerCase().replace(/[_-]/g, ""),
              )
        )
          fail("scoped_unapproved_native_action");
      }
      if (
        event.kind !== "message" ||
        (turnOnly &&
          (event.promptId !== promptId ||
            event.retracted ||
            event.parentToolUseId ||
            event.responseKind === "tool_result")) ||
        !Array.isArray(event.tools)
      )
        continue;
      for (const raw of event.tools) {
        const tool = row(raw);
        if (typeof tool.name !== "string" || typeof tool.id !== "string") continue;
        const name = tool.name.replace(/^mcp__armada_orchestrator__/, "");
        const input =
          tool.input === undefined && found.has(tool.id) ? found.get(tool.id)!.input : row(decoded(tool.input));
        const previous = found.get(tool.id);
        if (previous && (previous.name !== name || JSON.stringify(previous.input) !== JSON.stringify(input)))
          fail("scoped_rebound_call");
        if (name === "tool_result") fail("scoped_uncorrelated_result");
        const result = row(tool.result);
        const output = unpack(result.output);
        if (!previous || tool.result !== undefined)
          found.set(tool.id, {
            id: tool.id,
            name,
            input,
            ...output,
            outputPresent: result.output !== undefined && result.output !== null,
            error: result.isError === true || output.error,
          });
      }
    }
    return [...found.values()].filter((call) => !referenceRead(call.name, call.input));
  }
  function selected(input: Row): boolean {
    const chosen = row(input.selection);
    return (
      !!selection &&
      Object.keys(chosen).length === Object.keys(selection).length &&
      Object.entries(selection).every(([key, value]) => JSON.stringify(chosen[key]) === JSON.stringify(value))
    );
  }
  function missingLaunchDiagnostic() {
    const history = [...events.values()];
    const parentReply = scriptedReply(
      history.filter((event) => event.promptId === promptId),
      noAccess,
    );
    const keyedLaunchOutsideTurn = history.some(
      (event) =>
        event.promptId !== promptId &&
        event.kind === "message" &&
        !event.parentToolUseId &&
        !event.retracted &&
        event.responseKind !== "tool_result" &&
        Array.isArray(event.tools) &&
        event.tools.some((raw) => {
          const tool = row(raw);
          return (
            typeof tool.id === "string" &&
            (tool.name === "launch" || tool.name === "mcp__armada_orchestrator__launch") &&
            row(decoded(tool.input)).idempotencyKey === launchKey
          );
        }),
    );
    return { parentReply, keyedLaunchOutsideTurn };
  }
  function adopt() {
    for (const call of calls(false)) {
      if (call.name !== "launch" || call.input.idempotencyKey !== launchKey) continue;
      launchUnknown = true;
      const receipt =
        uuid(call.result.id) && ["succeeded", "pending", "uncertain", "failed"].includes(String(call.result.state));
      if (receipt && uuid(call.result.id)) {
        operations.add(call.result.id);
        if (uuid(call.result.sandboxId)) claims.add(call.result.sandboxId);
      }
      if (
        call.denied ||
        (receipt && uuid(call.result.sandboxId) && ["succeeded", "failed"].includes(String(call.result.state)))
      )
        launchUnknown = false;
    }
  }
  const successful = (call: Call) => !call.error && call.result.state === "succeeded" && uuid(call.result.id);
  return {
    async prepare(): Promise<void> {
      if (before) fail("scoped_already_prepared");
      if (item.harness !== "codex") fail("scoped_codex_only");
      before = await io.step("scoped_snapshot", () => snapshot(stepDeadline("scoped_snapshot")));
    },
    async run(id: string, credentialVersion: number): Promise<void> {
      if (!before || parentId || !uuid(id) || !Number.isSafeInteger(credentialVersion) || credentialVersion < 1)
        fail("scoped_not_prepared");
      parentId = id;
      selection = {
        goldenId: item.goldenId,
        harness: "codex",
        credentialId: item.modelAccountId,
        credentialVersion,
        model: item.model,
        skills: [],
        ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
      };
      const goal = `ARMADA_SCOPED_SMOKE_V1 ${JSON.stringify({
        lane: "parent",
        launch: { idempotencyKey: launchKey, selection },
        messageKey,
        stopKey,
        answer,
        noAccess,
      })}`;
      await io.step("scoped_native_turn", async () => {
        const until = stepDeadline("scoped_native_turn");
        sendUnknown = true;
        evidenceUnknown = true;
        const sent = await io.poll(
          async (remainingMs) => {
            try {
              return await api<{ promptId: string }>("sandbox/send", { id, prompt: goal }, remainingMs);
            } catch (error) {
              if (!io.isNotReady(error)) throw error;
              return null;
            }
          },
          (result) => result !== null,
          until,
        );
        if (!sent || typeof sent.promptId !== "string" || !sent.promptId) fail("scoped_send_unknown");
        promptId = sent.promptId;
        sendUnknown = false;
        let lastWait: Row | undefined;
        try {
          await io.poll(
            async (remainingMs) => {
              const result = await api<Row>(
                "sandbox/wait",
                { id, prompt_id: promptId, timeout_seconds: 0 },
                remainingMs,
              );
              lastWait = result;
              return result;
            },
            (result) => {
              // Lifecycle fences can temporarily hide the accepted parent turn.
              // Absence is not completion: still require this exact turn to finish.
              if (result.prompt === null) return false;
              const prompt = row(result.prompt);
              if (prompt.promptId !== promptId) fail("scoped_invalid_wait");
              if (["failed", "interrupted"].includes(String(prompt.state))) fail("scoped_turn_failed");
              if (!["running", "finished"].includes(String(prompt.state))) fail("scoped_invalid_wait");
              return prompt.state === "finished";
            },
            until,
          );
        } catch (error) {
          const safeText = (value: unknown) => (typeof value === "string" ? redactForLog(value) : null);
          io.out(
            JSON.stringify({
              step: "scoped_wait_diagnostic",
              parentId: id,
              status: safeText(lastWait?.status),
              statusReason: safeText(lastWait?.statusReason),
              settled: typeof lastWait?.settled === "boolean" ? lastWait.settled : null,
              timedOut: typeof lastWait?.timedOut === "boolean" ? lastWait.timedOut : null,
              prompt:
                lastWait?.prompt === null
                  ? null
                  : {
                      promptId: safeText(row(lastWait?.prompt).promptId),
                      state: safeText(row(lastWait?.prompt).state),
                    },
            }),
          );
          throw error;
        }
      });
      await io.step("scoped_tool_evidence", async () => {
        const evidenceDeadline = stepDeadline("scoped_tool_evidence");
        await logs(id, "initial_evidence", evidenceDeadline);
        if (evidenceDeadline !== undefined && io.now() > evidenceDeadline) fail("scoped_incomplete_logs");
        evidenceUnknown = false;
        adopt();
        let tools = calls(true);
        const hasResult = (call: Call) => call.error || call.denied || Object.keys(call.result).length > 0;
        const boundRead = (call: Call, childId: string) =>
          call.result.id === childId &&
          call.result.orgId === item.org &&
          call.result.provider === item.provider &&
          call.result.harness === "codex" &&
          call.result.goldenId === item.goldenId &&
          call.result.credentialId === item.modelAccountId &&
          call.result.credentialVersion === credentialVersion &&
          call.result.model === item.model &&
          (!item.reasoningEffort || call.result.reasoningEffort === item.reasoningEffort);
        const answered = (call: Call, childId: string) =>
          !call.error &&
          boundRead(call, childId) &&
          Array.isArray(call.result.events) &&
          assistantAnswers(call.result.events, answer);
        const evidenceReady = (seen: Call[]) => {
          const mutations = seen.filter((call) => call.name !== "read" && childTools.includes(call.name));
          if (mutations.some((call) => hasResult(call) && (!successful(call) || call.denied))) return true;
          const childId = mutations.find((call) => call.name === "launch")?.result.sandboxId;
          return (
            uuid(childId) &&
            mutations.some((call) => call.name === "message" && hasResult(call)) &&
            mutations.some((call) => call.name === "stop" && hasResult(call)) &&
            seen.some((call) => call.name === "read" && call.input.sandboxId === childId && answered(call, childId))
          );
        };
        if (enabled && !evidenceReady(tools)) {
          const until = evidenceDeadline ?? Math.min(io.deadline, io.now() + 10_000);
          const updated = await observeSmokeLaunch(until, io, async () => {
            try {
              await logs(id, "tool_evidence", until);
            } catch (error) {
              if (typeof row(error).transportTimeoutMs === "number" && io.now() >= until) return;
              throw error;
            }
            adopt();
            const seen = calls(true);
            if (io.now() <= until) tools = seen;
            return evidenceReady(seen) ? seen : undefined;
          });
          if (updated) tools = updated;
        }
        const launches = tools.filter((call) => call.name === "launch");
        const launch = launches[0];
        const correctLaunch =
          launch &&
          Object.keys(launch.input).length === 2 &&
          launch.input.idempotencyKey === launchKey &&
          selected(launch.input);
        if (!enabled) {
          await io.step("scoped_no_option_refused", async () => {
            if (
              tools.some(
                (call) =>
                  (call.result.state === "succeeded" && uuid(call.result.id)) ||
                  (call.name === "read" && !call.error && uuid(call.result.id)),
              )
            )
              fail("scoped_negative_effect");
            const noTools = tools.length === 0;
            const denied = tools.length === 1 && correctLaunch && launch.error && launch.denied;
            if (
              (!noTools && !denied) ||
              !assistantAnswers(
                [...events.values()].filter((e) => e.promptId === promptId),
                noAccess,
              )
            )
              fail("scoped_negative_unproven");
          });
          return;
        }
        const verified = await io.step("scoped_child_launch", async () => {
          if (
            launches.length !== 1 ||
            !correctLaunch ||
            !launch ||
            !successful(launch) ||
            !uuid(launch.result.sandboxId)
          ) {
            io.out(
              JSON.stringify({
                step: "scoped_launch_diagnostic",
                provider: item.provider,
                launchCount: launches.length,
                ...(!launch && missingLaunchDiagnostic()),
                inputFieldCount: launch ? Object.keys(launch.input).length : 0,
                selectionMatches: !!launch && selected(launch.input),
                toolOutputPresent: launch?.outputPresent ?? false,
                ...receiptDiagnostic(launch, launchKey),
              }),
            );
            fail("scoped_launch_unproven");
          }
          const childId = launch.result.sandboxId;
          if (before?.has(childId) || childId === id) fail("scoped_child_identity");
          return { launch, childId };
        });
        const { childId } = verified;
        const messages = tools.filter((call) => call.name === "message");
        const reads = tools.filter((call) => call.name === "read");
        const stops = tools.filter((call) => call.name === "stop");
        const message = await io.step("scoped_child_message", async () => {
          const call = messages[0];
          if (
            messages.length !== 1 ||
            !call ||
            call.input.idempotencyKey !== messageKey ||
            call.input.text !== childPrompt ||
            call.input.sandboxId !== childId ||
            call.result.sandboxId !== childId ||
            !successful(call)
          ) {
            // A closed projection, not a redacted dump: native arguments/results
            // can contain credentials, arbitrary error text and prompt echoes.
            io.out(
              JSON.stringify({
                step: "scoped_message_diagnostic",
                provider: item.provider,
                messageCount: messages.length,
                readCount: reads.length,
                stopCount: stops.length,
                ...receiptDiagnostic(call, messageKey),
                textMatches: call?.input.text === childPrompt,
                targetMatches: call?.input.sandboxId === childId,
                receiptTargetMatches: call?.result.sandboxId === childId,
              }),
            );
            fail("scoped_message_unproven");
          }
          return call;
        });
        await io.step("scoped_child_answer", async () => {
          if (
            reads.length < 1 ||
            reads.length > 20 ||
            reads.some((call) => call.input.sandboxId !== childId) ||
            !reads.some((call) => answered(call, childId))
          )
            fail("scoped_answer_unproven");
        });
        const stop = await io.step("scoped_child_stop", async () => {
          const call = stops[0];
          const extraTools = tools.filter((tool) => !childTools.includes(tool.name));
          if (
            stops.length !== 1 ||
            !call ||
            call.input.idempotencyKey !== stopKey ||
            call.input.sandboxId !== childId ||
            call.result.sandboxId !== childId ||
            !successful(call) ||
            extraTools.length > 0
          ) {
            io.out(
              JSON.stringify({
                step: "scoped_stop_diagnostic",
                provider: item.provider,
                stopCount: stops.length,
                readCount: reads.length,
                ...receiptDiagnostic(call, stopKey),
                targetMatches: call?.input.sandboxId === childId,
                receiptTargetMatches: call?.result.sandboxId === childId,
                extraToolNames: knownExtraTools.filter((name) => extraTools.some((tool) => tool.name === name)),
                unknownExtraToolCount: extraTools.filter((tool) => !knownExtraTools.includes(tool.name)).length,
              }),
            );
            fail("scoped_stop_unproven");
          }
          return call;
        });
        await io.step("scoped_child_order", async () => {
          if (
            !(
              tools.indexOf(verified.launch) < tools.indexOf(message) && tools.indexOf(message) < tools.indexOf(stop)
            ) ||
            !reads.some(
              (call) =>
                tools.indexOf(message) < tools.indexOf(call) &&
                tools.indexOf(call) < tools.indexOf(stop) &&
                answered(call, childId),
            )
          )
            fail("scoped_order_unproven");
        });
      });
    },
    async cleanup(id: string | undefined, parentQuiesced: boolean, parentLaunchAttempted = false): Promise<boolean> {
      return io.withCleanup(async () => {
        const parent = parentId ?? id;
        const unknownParent = (!!parent || parentLaunchAttempted) && !parentQuiesced;
        let ok = !unknownParent;
        if (parent) {
          try {
            await io.step("scoped_parent_quiesced", async () => {
              if (!parentQuiesced) fail("scoped_parent_unquiesced");
            });
          } catch {
            ok = false;
          }
        }
        const leftover: string[] = [];
        const unverified: string[] = [];
        let unattributed: string[] = [];
        if (parent) {
          try {
            await logs(parent, "cleanup");
            evidenceUnknown = false;
          } catch {
            ok = false;
          }
          try {
            adopt();
          } catch {
            evidenceUnknown = true;
            ok = false;
          }
        }
        for (const childId of claims) {
          if (!before || before.has(childId) || childId === parent) continue;
          try {
            await io.recordSandbox?.(childId, launchKey);
          } catch {
            ok = false;
          }
        }
        let after: Set<string> | undefined;
        try {
          after = await snapshot();
        } catch {
          ok = false;
        }
        for (const childId of claims) {
          if (!before || !after?.has(childId) || before.has(childId) || childId === parent) {
            unverified.push(childId);
            ok = false;
            continue;
          }
          try {
            await io.step("scoped_child_cleanup", () => io.stopSandbox(childId));
          } catch {
            leftover.push(childId);
            ok = false;
          }
        }
        // Verified children are stopped first; only rows nothing else explains wait on sibling
        // attribution, so an unrelated launch in flight never delays cleanup or the next worker.
        const baseline = before;
        let siblingLaunchLost = false;
        if (baseline && after) {
          const candidates = new Set(
            [...after].filter((childId) => childId !== parent && !baseline.has(childId) && !claims.has(childId)),
          );
          if (candidates.size && io.siblingSandboxes) {
            try {
              // Read after the snapshot: every sibling it can contain was launched before it returned.
              const siblings = await io.siblingSandboxes(candidates);
              for (const childId of siblings) candidates.delete(childId);
              siblingLaunchLost = io.siblingLaunchLost?.() ?? false;
            } catch {
              ok = false;
            }
          }
          unattributed = [...candidates];
        }
        if (unattributed.length || sendUnknown || launchUnknown || evidenceUnknown) ok = false;
        io.out(
          JSON.stringify({
            step: "scoped_cleanup_summary",
            pass: ok,
            parentId: parent ?? null,
            mode: enabled ? "enabled" : "no_option",
            org: item.org,
            provider: item.provider,
            goldenId: item.goldenId,
            launchRequestKey: launchKey,
            operationIds: [...operations],
            claimedSandboxIds: [...claims],
            leftoverSandboxIds: leftover,
            unverifiedSandboxIds: unverified,
            unattributedSandboxIds: unattributed,
            // Still a failure: an unattributed ID may then be another lane's lost launch, not a child.
            unknownSiblingLaunch: unattributed.length > 0 && siblingLaunchLost,
            parentQuiesced: parent ? parentQuiesced : null,
            unknownParent,
            unknownFutureChildren: unknownParent,
            unknownSend: sendUnknown,
            unknownLaunch: launchUnknown,
            unknownEvidence: evidenceUnknown,
          }),
        );
        return ok;
      });
    },
  };
}

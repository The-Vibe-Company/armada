import { modelThrottle } from "./model-rate-limit.ts";
import type { McpConfiguration } from "./protocol.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function tokenCounts(value: unknown) {
  if (!record(value) || !record(value.cache)) return undefined;
  if (
    !count(value.input) ||
    !count(value.output) ||
    !count(value.reasoning) ||
    !count(value.cache.read) ||
    !count(value.cache.write)
  )
    return undefined;
  return {
    input: value.input,
    output: value.output,
    reasoning: value.reasoning,
    cacheRead: value.cache.read,
    cacheWrite: value.cache.write,
  };
}

function finalizedStep(info: Record<string, unknown>, parsedTokens: ReturnType<typeof tokenCounts>) {
  const completed = record(info.time) && count(info.time.completed) && absent(info.error);
  const hasValidFinish = typeof info.finish === "string" && info.finish !== "" && info.finish !== "error";
  const hasNonZeroTokens =
    parsedTokens !== undefined &&
    parsedTokens.input +
      parsedTokens.output +
      parsedTokens.reasoning +
      parsedTokens.cacheRead +
      parsedTokens.cacheWrite >
      0;
  return completed && (hasValidFinish || (absent(info.finish) && hasNonZeroTokens));
}

/** The ACP prompt response contains only the final model step in this pin. Exported native messages own full-turn usage. */
export function exportedTurnUsage(saved: unknown, baseline: Set<string>) {
  const missing = {
    model: null,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  };
  if (!record(saved) || !Array.isArray(saved.messages)) return missing;
  const totals = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const models = new Set<string>(),
    ids = new Set<string>();
  let measured = 0;
  for (const message of saved.messages) {
    if (!record(message) || !record(message.info)) return missing;
    const info = message.info;
    if (info.role !== "assistant") continue;
    if (typeof info.id !== "string") return missing;
    if (baseline.has(info.id)) continue;
    if (ids.has(info.id)) return missing;
    ids.add(info.id);
    if (!absent(info.time) && (!record(info.time) || (!absent(info.time.completed) && !count(info.time.completed))))
      return missing;
    if (!absent(info.finish) && typeof info.finish !== "string") return missing;
    const parsedTokens = absent(info.tokens) ? undefined : tokenCounts(info.tokens);
    if (!absent(info.tokens) && !parsedTokens) return missing;
    if (!finalizedStep(info, parsedTokens)) continue;
    if (
      !parsedTokens ||
      typeof info.providerID !== "string" ||
      !info.providerID ||
      typeof info.modelID !== "string" ||
      !info.modelID
    )
      return missing;
    measured++;
    models.add(`${info.providerID}/${info.modelID}`);
    totals.inputTokens += parsedTokens.input;
    // Native OpenCode output excludes reasoning; Armada's output includes that subset.
    totals.outputTokens += parsedTokens.output + parsedTokens.reasoning;
    totals.reasoningTokens += parsedTokens.reasoning;
    totals.cachedTokens += parsedTokens.cacheRead;
    totals.cacheWriteTokens += parsedTokens.cacheWrite;
    if (Object.values(totals).some((value) => !count(value))) return missing;
  }
  return measured ? { model: models.size === 1 ? [...models][0] : null, ...totals } : missing;
}

export function exportedReasoningOnly(
  saved: unknown,
  baseline: Set<string>,
  usage: ReturnType<typeof exportedTurnUsage>,
) {
  if (!usage.reasoningTokens || usage.outputTokens !== usage.reasoningTokens) return false;
  if (!record(saved) || !record(saved.info) || typeof saved.info.id !== "string" || !Array.isArray(saved.messages))
    return false;
  for (const message of saved.messages) {
    if (!record(message) || !record(message.info)) return false;
    const info = message.info;
    if (typeof info.id !== "string") return false;
    if (info.role !== "assistant" || baseline.has(info.id)) continue;
    if (
      info.sessionID !== saved.info.id ||
      !Array.isArray(message.parts) ||
      (!absent(info.finish) && info.finish !== "stop" && info.finish !== "length") ||
      !finalizedStep(info, tokenCounts(info.tokens))
    )
      return false;
    for (const part of message.parts) {
      if (!record(part)) return false;
      if (part.type === "text" && typeof part.text === "string" && !part.text.trim()) continue;
      if (part.type !== "reasoning" && part.type !== "step-start" && part.type !== "step-finish") return false;
    }
  }
  return true;
}

/** Native export, not ACP display titles, owns successful shell evidence. */
export function exportedToolProofs(saved: unknown, baseline: Set<string>, mcp?: McpConfiguration) {
  if (!record(saved) || !record(saved.info) || typeof saved.info.id !== "string" || !Array.isArray(saved.messages))
    return [];
  const proofs: { type: "armada/opencodeShell" | "armada/opencodeMcp"; data: Record<string, unknown> }[] = [],
    ids = new Set<string>(),
    calls = new Set<string>();
  for (const message of saved.messages) {
    if (!record(message) || !record(message.info) || typeof message.info.id !== "string" || !message.info.id) return [];
    const id = message.info.id;
    const info = message.info;
    if (ids.has(id)) return [];
    ids.add(id);
    if (baseline.has(id) || info.role !== "assistant") continue;
    if (info.sessionID !== saved.info.id) return [];
    if (!Array.isArray(message.parts)) return [];
    if (!record(info.time) || !count(info.time.completed)) {
      if (!absent(info.time) && (!record(info.time) || !absent(info.time.completed))) return [];
      if (message.parts.some((part) => record(part) && part.type === "tool")) return [];
      continue;
    }
    for (const part of message.parts) {
      if (!record(part) || part.type !== "tool" || typeof part.tool !== "string") continue;
      const nativeTool = part.tool;
      const shell = nativeTool === "bash" || nativeTool === "shell";
      const servers = Object.keys(mcp?.servers ?? {}).filter((name) =>
        nativeTool.startsWith(`${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_`),
      );
      if (!shell && servers.length !== 1) continue;
      if (part.sessionID !== saved.info.id || part.messageID !== id) return [];
      if (typeof part.callID !== "string" || !part.callID || calls.has(part.callID)) return [];
      calls.add(part.callID);
      const state = part.state;
      if (
        !record(state) ||
        state.status !== "completed" ||
        !record(state.input) ||
        typeof state.output !== "string" ||
        Buffer.byteLength(JSON.stringify(state.input)) > 262144 ||
        Buffer.byteLength(state.output) > 65536 ||
        !record(state.metadata) ||
        state.metadata.truncated !== false
      )
        continue;
      const identity = { version: 1, nativeMessageId: id, callId: part.callID };
      if (!shell) {
        if (!mcp?.revision) continue;
        proofs.push({
          type: "armada/opencodeMcp",
          data: {
            ...identity,
            server: servers[0],
            configurationRevision: mcp.revision,
            nativeToolName: nativeTool,
            input: state.input,
            result: { output: state.output, isError: false },
          },
        });
        continue;
      }
      if (
        typeof state.input.command !== "string" ||
        state.metadata.exit !== 0 ||
        (state.metadata.timeout !== undefined && state.metadata.timeout !== false)
      )
        continue;
      proofs.push({
        type: "armada/opencodeShell",
        data: {
          version: 1,
          nativeMessageId: id,
          callId: part.callID,
          tool: part.tool,
          command: state.input.command,
          output: state.output,
          exitCode: 0,
          truncated: false,
        },
      });
    }
  }
  return proofs;
}

export { record as isOpenCodeRecord };

/** ACP drops HTTP metadata; the last new native assistant error is the authoritative terminal evidence. */
export function exportedModelThrottle(saved: unknown, baseline: Set<string>) {
  if (!record(saved) || !Array.isArray(saved.messages)) return;
  const assistant = saved.messages
    .filter(
      (message: unknown) =>
        record(message) &&
        record(message.info) &&
        message.info.role === "assistant" &&
        typeof message.info.id === "string" &&
        !baseline.has(message.info.id),
    )
    .at(-1);
  if (
    !record(assistant) ||
    !record(assistant.info) ||
    !record(assistant.info.error) ||
    assistant.info.error.name !== "APIError"
  )
    return;
  return modelThrottle(assistant.info.error);
}

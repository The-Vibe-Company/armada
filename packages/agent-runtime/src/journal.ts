import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AgentEvent, PromptStatus } from "@armada/core";
import { describePromptFailure, HARNESSES, isFinalPromptStatus, PROMPT_STATUSES, planLimitData } from "@armada/core";
import { HarnessError } from "./errors.ts";
import { checkpointIdentity, checkpointIdentityKey } from "./identity.ts";
import type { CheckpointIdentity, StoredPrompt } from "./protocol.ts";
import { createRedactor, createShortSecretTextRedactor } from "./state.ts";

const MAX_EVENT_BYTES = 262144;
const MAX_COLLISION_ALIASES = MAX_EVENT_BYTES / 4;
// SQLite reads the first occurrence of a key, JSON.parse the last. Removing the
// same paths twice must not change anything the second time. Drop large payloads first.
function repeatedKeys(payload: string[], keys: string[]) {
  const paths = (fields: string[]) => fields.map((field) => `'$.${field}'`).join(",");
  const once = paths([...payload, ...keys]);
  return `json_remove(body,${once}) IS NOT json_remove(body,${once},${paths(keys)})`;
}
const invalidBody = "NOT json_valid(body) OR instr(CAST(body AS BLOB), x'00') > 0";
const finalStatuses = PROMPT_STATUSES.filter(isFinalPromptStatus)
  .map((value) => `'${value}'`)
  .join(",");
const unsettledPrompt = `CASE
  WHEN status NOT IN (${finalStatuses}) THEN 1
  WHEN ${invalidBody} THEN 1
  WHEN json_extract(body,'$.status') IS NOT status OR json_extract(body,'$.promptId') IS NOT id
    OR json_extract(body,'$.conversationId') IS NOT conversation THEN 1
  ELSE ${repeatedKeys(["request"], ["status", "promptId", "conversationId"])} END`;
const processCheck = `CASE
  WHEN ${invalidBody} THEN 'inspect'
  WHEN json_extract(body,'$.status') IS NOT 'exited' THEN 'inspect'
  WHEN ${repeatedKeys(["stdout", "stderr"], ["status", "quiesced"])} THEN 'inspect'
  WHEN json_type(body,'$.quiesced') IS 'true' THEN 'quiesced'
  ELSE 'exited' END`;
type BodyTable = "events" | "prompts" | "requests" | "processes";
const CLAUDE_RESULT_PAYLOAD_FIELDS = [
  "result",
  "errors",
  "structured_output",
  "permission_denials",
  "deferred_tool_use",
  "local_command",
  "resume_reason",
  "origin",
  "session_id",
  "uuid",
  "user_message_uuid",
  "user_message_uuids",
  "stop_reason",
] as const;

function isCodexQuotaDiagnostic(type: string) {
  return type === "account/rateLimits/read" || type === "account/rateLimits/updated";
}

function isStructuredDiagnostic(type: string) {
  return (
    type === "armada/opencodeShell" ||
    type === "armada/opencodeMcp" ||
    type === "armada/turnUsage" ||
    type === "result" ||
    type === "usage_report" ||
    type === "rate_limit_event" ||
    type === "antigravity/quota" ||
    type === "model/rerouted" ||
    Object.hasOwn(terminalDiagnosticShapes, type) ||
    isCodexQuotaDiagnostic(type)
  );
}

function truncatedEvent(
  event: Pick<AgentEvent, "id" | "at" | "conversationId" | "promptId" | "kind">,
  bytes: number,
  terminal = false,
) {
  return JSON.stringify({
    id: event.id,
    at: event.at,
    conversationId: event.conversationId,
    promptId: event.promptId,
    kind: "other",
    type: "event_truncated",
    data: { originalKind: event.kind, bytes, ...(terminal ? { terminal: true } : {}) },
  });
}

/** Cut a preview without splitting a surrogate pair into a lone UTF-16 code unit. */
function boundedPreview(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = limit > 0 && /[\uD800-\uDBFF]/.test(text[limit - 1] ?? "") ? limit - 1 : limit;
  return text.slice(0, end);
}

export function toolIdentifier(value: string, fallback = "tool") {
  return boundedPreview(value.replaceAll("\0", ""), 256) || fallback;
}

export function toolCallIdentifier(value: string) {
  if (value.length <= 256) return toolIdentifier(value);
  const suffix = createHash("sha256").update(value).digest("hex").slice(0, 16);
  return `${boundedPreview(value, 256 - suffix.length - 1)}-${suffix}`;
}

function maskText(original: string, scrubbed: string, mask: (text: string) => string) {
  const short = mask(original);
  if (short === original || short === scrubbed) return scrubbed;
  return original === scrubbed ? short : "[REDACTED]";
}

const protocolText = {
  events: new Set(["id", "kind", "conversationId", "promptId"]),
  prompts: new Set(["promptId", "conversationId", "request/sandboxId", "request/conversationId", "request/harness"]),
  processes: new Set(["identity/boot", "identity/start"]),
  requests: new Set([
    "requestId",
    "result/promptId",
    "result/conversationId",
    "result/generation",
    "result/physicalGeneration",
    "result/nativeSessionId",
    "result/state",
    "result/evidence",
    "result/restoredFrom/epoch",
    "result/restoredFrom/conversationId",
    "result/identity/boot",
    "result/identity/start",
  ]),
  transcript: new Set([
    "type",
    "uuid",
    "parentUuid",
    "sessionId",
    "payload/id",
    "payload/session_id",
    "payload/type",
    "payload/role",
    "payload/model",
    "payload/call_id",
    "payload/content/#/type",
    "message/id",
    "message/type",
    "message/role",
    "message/model",
    "message/content/#/type",
    "message/content/#/id",
    "message/content/#/tool_use_id",
    "info/id",
    "info/projectID",
    "info/directory",
    "messages/#/info/id",
    "messages/#/info/sessionID",
    "messages/#/info/parentID",
    "messages/#/info/role",
    "messages/#/info/modelID",
    "messages/#/info/providerID",
    "messages/#/parts/#/id",
    "messages/#/parts/#/messageID",
    "messages/#/parts/#/sessionID",
    "messages/#/parts/#/type",
    "messages/#/parts/#/callID",
    "messages/#/parts/#/tool",
    "messages/#/parts/#/state/status",
  ]),
};
type RedactionContext = keyof typeof protocolText;
const runtimeErrorCodes = new Set([
  "not_found",
  "no_running_turn",
  "invalid_request",
  "invalid_cursor",
  "invalid_cwd",
  "unsupported_fast_model",
  "invalid_effort",
  "invalid_native_resume",
  "native_resume_unsupported",
  "builder_model_prompts_forbidden",
  "invalid_operation",
  "invalid_harness_protocol",
  "workspace_request_invalid",
  "unselected_runtime_harness",
  "conversation_harness_mismatch",
  "conversation_busy",
  "native_resume_unavailable",
  "native_session_identity_changed",
  "native_resume_in_progress",
  "workspace_launch_only",
  "skills_install_denied",
  "native_auth_writer_busy",
  "checkpoint_in_progress",
  "workspace_setup_in_progress",
  "skills_install_in_progress",
  "request_outcome_unknown",
  "unauthorized",
]);
const controlStatuses = new Set<string>([
  ...PROMPT_STATUSES,
  "exited",
  "running_after_restart",
  "unknown_after_restart",
]);

const maskJsonText: (
  original: unknown,
  scrubbed: unknown,
  mask: ((text: string) => string) | undefined,
  context?: RedactionContext,
  path?: string,
) => unknown = (original, scrubbed, mask, context, path = "") => {
  if (typeof original === "string" && typeof scrubbed === "string") {
    if (
      ((context === "events" || context === "prompts" || context === "processes" || context === "requests") &&
        (path === "status" || path === "result/status") &&
        controlStatuses.has(original)) ||
      (context === "requests" && path === "error" && runtimeErrorCodes.has(original)) ||
      (context === "events" &&
        path === "reason" &&
        (original === "runner_restarted_outcome_unknown" ||
          original === "native_auth_state_unacknowledged" ||
          describePromptFailure(original) !== null))
    )
      return original;
    return !mask || (context !== undefined && protocolText[context].has(path))
      ? scrubbed
      : maskText(original, scrubbed, mask);
  }
  if (context === undefined && mask && (typeof original === "number" || typeof original === "boolean"))
    return maskPayload(original, mask);
  if (Array.isArray(original) && Array.isArray(scrubbed))
    return scrubbed.map((value, index) => maskJsonText(original[index], value, mask, context, `${path}/#`));
  if (!original || typeof original !== "object" || !scrubbed || typeof scrubbed !== "object") return scrubbed;
  const source = original as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(scrubbed).map(([key, value]) => {
      const segment = key.replaceAll("/", "~1").replaceAll("#", "~2");
      const name = context === undefined && mask ? mask(key) : key;
      return [name, maskJsonText(source[key], value, mask, context, path ? `${path}/${segment}` : segment)];
    }),
  );
};

const maskPayload: (value: unknown, mask: (text: string) => string) => unknown = (value, mask) => {
  if (typeof value === "string") return mask(value);
  if (typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    const masked = mask(text);
    return text === masked ? value : "[REDACTED]";
  }
  if (Array.isArray(value)) return value.map((item) => maskPayload(item, mask));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [mask(key), maskPayload(item, mask)]));
  return value;
};

function maskPayloadField(
  source: Record<string, unknown>,
  data: Record<string, unknown>,
  key: string,
  mask: (text: string) => string,
) {
  if (source[key] === undefined) return;
  const replacement = maskPayload(source[key], mask);
  const before = JSON.stringify(source[key]);
  const after = JSON.stringify(data[key]);
  const masked = JSON.stringify(replacement);
  if (masked !== before && masked !== after) data[key] = before === after ? replacement : "[REDACTED]";
}

type PayloadShape = {
  fields?: Readonly<Record<string, PayloadShape | null>>;
  entries?: PayloadShape;
  items?: PayloadShape;
  strict?: boolean;
};

const claudeModelUsage = {
  entries: {
    fields: {
      inputTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      reasoningTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      cacheCreationEphemeral5mInputTokens: null,
      cacheCreationEphemeral1hInputTokens: null,
      webSearchRequests: null,
      costUSD: null,
      contextWindow: null,
      maxOutputTokens: null,
      canonicalModel: null,
      provider: null,
      costBasis: null,
    },
  },
};

const claudeUsageCounters = {
  cache_creation: { fields: { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: null } },
  cache_creation_input_tokens: null,
  cache_read_input_tokens: null,
  input_tokens: null,
  output_tokens: null,
};

const claudeUsage = {
  fields: {
    ...claudeUsageCounters,
    fallback_credit: { fields: { status: { fields: { type: null, reason: null, remove_to_redeem: null } } } },
    inference_geo: null,
    iterations: { items: { fields: { ...claudeUsageCounters, model: null, type: null } } },
    output_tokens_details: { fields: { thinking_tokens: null } },
    server_tool_use: { fields: { web_fetch_requests: null, web_search_requests: null } },
    service_tier: null,
    speed: null,
  },
};

const claudeUsageReport = {
  fields: {
    session: {
      fields: {
        total_cost_usd: null,
        total_api_duration_ms: null,
        total_duration_ms: null,
        total_lines_added: null,
        total_lines_removed: null,
        model_usage: claudeModelUsage,
      },
    },
    rate_limits: {
      fields: {
        limits: {
          items: {
            fields: {
              kind: null,
              group: null,
              percent: null,
              resets_at: null,
              scope: {
                fields: {
                  model: { fields: { display_name: null } },
                  surface: { fields: { display_name: null } },
                },
              },
              severity: null,
              is_active: null,
            },
          },
        },
        extra_usage: {
          fields: { is_enabled: null, monthly_limit: null, used_credits: null, utilization: null, currency: null },
        },
      },
    },
  },
};

const quotaWindow = { fields: { usedPercent: null, windowDurationMins: null, resetsAt: null } };
const quotaSnapshot = {
  fields: {
    limitId: null,
    limitName: null,
    primary: quotaWindow,
    secondary: quotaWindow,
    credits: { fields: { hasCredits: null, unlimited: null, balance: null } },
    planType: null,
    rateLimitReachedType: null,
  },
};
const quotaPayload = {
  fields: {
    rateLimits: quotaSnapshot,
    rateLimitsByLimitId: { entries: quotaSnapshot },
    ordinaryUsageAllowed: null,
  },
};
const claudeRateLimitEvent: PayloadShape = {
  strict: true,
  fields: {
    rate_limit_info: {
      strict: true,
      fields: {
        status: null,
        resetsAt: null,
        rateLimitType: null,
        utilization: null,
        overageStatus: null,
        overageResetsAt: null,
        overageDisabledReason: null,
        isUsingOverage: null,
        overageInUse: null,
        overageEnabled: null,
        surpassedThreshold: null,
        limitScope: null,
        errorCode: null,
      },
    },
  },
};
const antigravityQuota: PayloadShape = {
  strict: true,
  fields: {
    buckets: {
      strict: true,
      items: {
        strict: true,
        fields: {
          modelId: null,
          label: null,
          remainingFraction: null,
          resetTime: null,
          tokenType: null,
        },
      },
    },
  },
};
const terminalDiagnosticShapes: Readonly<Record<string, PayloadShape>> = {
  "turn/completed": {
    fields: {
      threadId: null,
      turn: {
        fields: {
          id: null,
          status: null,
          error: {
            fields: { message: null, codexErrorInfo: null, additionalDetails: null, misalignment: null },
          },
        },
      },
    },
  },
  "armada/modelRateLimit": {
    fields: { retryCount: null, delayMs: null, totalWaitMs: null, reason: null, message: null },
  },
  usage_limit: { fields: { code: null, resetsAt: null } },
};
const turnUsagePayload = {
  fields: {
    model: null,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  },
};

const maskShapedPayload: (
  original: unknown,
  scrubbed: unknown,
  mask: (text: string) => string,
  shape?: PayloadShape | null,
) => unknown = (original, scrubbed, mask, shape) => {
  if (Array.isArray(original) && Array.isArray(scrubbed)) {
    return original.map((item, index) => maskShapedPayload(item, scrubbed[index], mask, shape?.items));
  }
  if (
    original &&
    typeof original === "object" &&
    !Array.isArray(original) &&
    scrubbed &&
    typeof scrubbed === "object" &&
    !Array.isArray(scrubbed)
  ) {
    const fields = shape?.fields;
    const values = scrubbed as Record<string, unknown>;
    const collapseMarkers = (text: string) => text.replace(/\[+REDACTED\]+/g, "[REDACTED]");
    const maskKey = (key: string) => {
      const masked = mask(key);
      if (masked === key) return key;
      const collapsed = collapseMarkers(masked);
      return collapseMarkers(mask(collapsed)) === collapsed ? collapsed : "[REDACTED]";
    };
    const entries = Object.entries(original).flatMap(([key, value]) => {
      const fixed = fields && Object.hasOwn(fields, key);
      if (shape?.strict && !fixed) return [];
      return [
        {
          key,
          maskedKey: fixed ? key : maskKey(key),
          value: maskShapedPayload(value, values[key], mask, fixed ? fields[key] : shape?.entries),
        },
      ];
    });
    if (!shape?.entries) return Object.fromEntries(entries.map(({ maskedKey, value }) => [maskedKey, value]));

    const reserved = new Set(entries.map(({ maskedKey }) => maskedKey));
    const output = new Map(
      entries.filter(({ key, maskedKey }) => key === maskedKey).map(({ key, value }) => [key, value]),
    );
    let nextAlias = 0;
    for (const { key, maskedKey, value } of entries) {
      if (key === maskedKey) continue;
      if (!output.has(maskedKey)) {
        output.set(maskedKey, value);
        continue;
      }
      let alias: string | undefined;
      while (nextAlias < MAX_COLLISION_ALIASES && !alias) {
        const ordinal = nextAlias++;
        const candidates = [`[REDACTED]#${ordinal + 1}`, String.fromCodePoint(0xf0000 + ordinal)];
        alias = candidates.find((candidate) => !reserved.has(candidate) && maskKey(candidate) === candidate);
      }
      if (alias !== undefined) {
        reserved.add(alias);
        output.set(alias, value);
      }
    }
    return Object.fromEntries(output);
  }
  if (original !== scrubbed) {
    if (typeof original !== "string" || typeof scrubbed !== "string") return scrubbed;
    return maskText(original, scrubbed, mask);
  }
  return maskPayload(original, mask);
};

function maskProofData(
  original: unknown,
  scrubbed: unknown,
  mask: ((text: string) => string) | undefined,
  maskInput: (text: string) => string,
) {
  if (!original || typeof original !== "object" || !scrubbed || typeof scrubbed !== "object") return scrubbed;
  const source = original as Record<string, unknown>;
  const data = scrubbed as Record<string, unknown>;
  for (const key of ["command", "output", "server", "nativeToolName", "nativeMessageId", "callId"]) {
    const before = source[key];
    const after = data[key];
    if (mask && typeof before === "string" && typeof after === "string") data[key] = maskText(before, after, mask);
  }
  if (source.tool === "bash" || source.tool === "shell") data.tool = source.tool;
  maskPayloadField(source, data, "input", maskInput);
  if (mask && source.result && data.result) {
    const before = (source.result as { output?: unknown }).output;
    const result = data.result as { output?: unknown };
    if (typeof before === "string" && typeof result.output === "string")
      result.output = maskText(before, result.output, mask);
  }
  return data;
}

export class Journal {
  readonly db: Database;
  readonly redact: (text: string, context?: RedactionContext) => string;
  private dynamicRedactor = createRedactor([]);
  private shortWordRedactor = createRedactor([]);
  private readonly redactProtocol: (text: string) => string;
  private applicationSecrets = new Set<string>();
  private hasApplicationSecrets = false;
  private redactShortApplicationText: ((text: string) => string) | undefined;
  registerSecrets(values: readonly string[]) {
    this.dynamicRedactor.register(values);
  }
  registerApplicationSecrets(values: readonly string[]) {
    this.registerSecrets(values.filter((value) => value.length >= 8));
    this.shortWordRedactor.register(values.filter((value) => value.length < 8));
    this.hasApplicationSecrets ||= values.some(Boolean);
    for (const value of values) if (value.length > 0 && value.length < 8) this.applicationSecrets.add(value);
    this.redactShortApplicationText = createShortSecretTextRedactor([...this.applicationSecrets]);
  }
  get hasShortApplicationSecrets() {
    return this.applicationSecrets.size > 0;
  }
  redactLiteralText(text: string) {
    const scrubbed: string = JSON.parse(this.redact(JSON.stringify(text)));
    return scrubbed;
  }
  redactCommandOutput(capture: { text: string; truncated: boolean }, limit: number) {
    const mask = this.redactShortApplicationText;
    if (this.hasApplicationSecrets && capture.truncated) return { text: "[REDACTED]", truncated: true };
    const scrubbed: string = JSON.parse(this.redactProtocol(JSON.stringify(this.redactProtocol(capture.text))));
    const text = mask ? maskText(capture.text, scrubbed, mask) : scrubbed;
    if (text.length > limit) return { text: "[REDACTED]", truncated: true };
    return { text, truncated: capture.truncated };
  }
  constructor(path: string, redact: (text: string) => string) {
    this.redactProtocol = (text) => this.shortWordRedactor(this.dynamicRedactor(redact(text)));
    this.redact = (text, context) => {
      const scrubbed = this.dynamicRedactor(redact(text));
      const mask = this.redactShortApplicationText;
      if (!mask && (!context || scrubbed === text)) return scrubbed;
      if (!/^\s*["{[]/.test(text)) return mask ? maskText(text, scrubbed, mask) : scrubbed;
      let original: unknown;
      try {
        original = JSON.parse(text);
      } catch {
        return mask ? maskText(text, scrubbed, mask) : scrubbed;
      }
      return JSON.stringify(maskJsonText(original, JSON.parse(scrubbed), mask, context));
    };
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY, conversation TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS sessions(conversation TEXT PRIMARY KEY,harness TEXT NOT NULL,session TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS processes(pid INTEGER PRIMARY KEY,body TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS prompts_by_conversation ON prompts(conversation);
 CREATE INDEX IF NOT EXISTS prompt_checks ON prompts(${unsettledPrompt});
 CREATE INDEX IF NOT EXISTS process_checks ON processes(${processCheck});`);
  }
  // The listener only schedules work, so a synchronous transaction can commit before it runs.
  onAppend: ((sequence: number) => void) | undefined;
  append(event: AgentEvent): number {
    const terminalSnapshot = event.kind === "message" && !event.partial && event.textMode === "snapshot";
    // Control events must retain their identity, status and failure reason. Bound only
    // the display preview, after redaction, so JSON escaping cannot erase the event.
    let control = event;
    if (
      (event.kind === "prompt" || event.kind === "steer") &&
      Buffer.byteLength(this.redact(JSON.stringify(event))) > MAX_EVENT_BYTES
    )
      control = { ...event, text: `${boundedPreview(this.redact(event.text), 16000)}… [truncated]` };
    let body = this.eventBody(control, true);
    const oversized = Buffer.byteLength(body) > MAX_EVENT_BYTES;
    if (oversized) {
      const scrubbed = JSON.parse(body) as AgentEvent;
      body = truncatedEvent({ ...scrubbed, kind: event.kind }, body.length, terminalSnapshot);
    }
    const sequence = Number(this.db.query("INSERT INTO events(body) VALUES(?)").run(body).lastInsertRowid);
    this.onAppend?.(sequence);
    // A terminal snapshot is an answer receipt. Never acknowledge a finished answer whose full text
    // was replaced by a truncation marker (including size growth caused by secret redaction).
    if (oversized && terminalSnapshot) throw new HarnessError("invalid_harness_protocol");
    return sequence;
  }
  private eventBody(event: AgentEvent, appending: boolean) {
    const mask = this.redactShortApplicationText;
    const serialized = JSON.stringify(event);
    const shaped =
      event.kind === "message" ||
      (event.kind === "other" && (event.type === "harness_stderr" || isStructuredDiagnostic(event.type)));
    const body = shaped ? this.redactProtocol(serialized) : this.redact(serialized, "events");
    if (event.kind === "prompt") return JSON.stringify({ ...JSON.parse(body), kind: event.kind, status: event.status });
    if (event.kind === "steer") return JSON.stringify({ ...JSON.parse(body), kind: event.kind });
    if (event.kind === "message") {
      const scrubbed = JSON.parse(body) as typeof event;
      scrubbed.kind = event.kind;
      if (event.textMode !== undefined) scrubbed.textMode = event.textMode;
      if (event.responseKind !== undefined) scrubbed.responseKind = event.responseKind;
      if (mask)
        scrubbed.text = appending && event.textMode === "delta" ? "" : maskText(event.text, scrubbed.text, mask);
      scrubbed.tools = scrubbed.tools.map((tool, index) => {
        const original = event.tools[index]!;
        const field = (before: string, after: string) => {
          const text = mask ? maskText(before, after, mask) : after;
          return text.includes("\0") ? this.redactLiteralText(text.replaceAll("\0", "")) : text;
        };
        return {
          ...tool,
          id: toolCallIdentifier(field(original.id, tool.id)),
          name: toolIdentifier(field(original.name, tool.name)),
          ...(tool.server === undefined ? {} : { server: toolIdentifier(field(original.server!, tool.server)) }),
          ...(mask && tool.input !== undefined ? { input: maskPayload(tool.input, mask) } : {}),
          ...(mask && tool.result ? { result: { ...tool.result, output: maskPayload(tool.result.output, mask) } } : {}),
        };
      });
      return JSON.stringify(scrubbed);
    }
    if (event.kind !== "other") return body;
    const scrubbed = { ...JSON.parse(body), kind: event.kind };
    if (event.type === "harness_stderr") {
      const diagnostic = scrubbed as typeof event & { data?: { text?: unknown } | null };
      diagnostic.type = event.type;
      const original = (event.data as { text?: unknown } | null)?.text;
      if (mask && typeof original === "string" && typeof diagnostic.data?.text === "string")
        diagnostic.data.text = maskText(original, diagnostic.data.text, mask);
      const redacted = JSON.stringify(diagnostic);
      return Buffer.byteLength(redacted) <= MAX_EVENT_BYTES
        ? redacted
        : JSON.stringify({ ...diagnostic, data: { truncated: true } });
    }
    if (isStructuredDiagnostic(event.type)) {
      scrubbed.type = event.type;
      const maskField = (text: string) => {
        const literal: string = JSON.parse(this.redactProtocol(JSON.stringify(text)));
        return mask ? maskText(text, literal, mask) : literal;
      };
      if (event.type === "result") {
        if (event.data && typeof event.data === "object" && scrubbed.data && typeof scrubbed.data === "object") {
          const source = event.data as Record<string, unknown>;
          const generic = JSON.parse(this.redact(serialized, "events")).data;
          const shapedFields = new Set<string>([
            ...CLAUDE_RESULT_PAYLOAD_FIELDS,
            "modelUsage",
            "usage",
            "total_cost_usd",
          ]);
          for (const [key, value] of Object.entries(generic)) if (!shapedFields.has(key)) scrubbed.data[key] = value;
          for (const key of CLAUDE_RESULT_PAYLOAD_FIELDS) maskPayloadField(source, scrubbed.data, key, maskField);
          if (Object.hasOwn(source, "modelUsage"))
            scrubbed.data.modelUsage = maskShapedPayload(
              source.modelUsage,
              scrubbed.data.modelUsage,
              maskField,
              claudeModelUsage,
            );
          if (Object.hasOwn(source, "usage"))
            scrubbed.data.usage = maskShapedPayload(source.usage, scrubbed.data.usage, maskField, claudeUsage);
          maskPayloadField(source, scrubbed.data, "total_cost_usd", maskField);

          const result = JSON.stringify(scrubbed);
          if (Buffer.byteLength(result) <= MAX_EVENT_BYTES) return result;
          for (const key of CLAUDE_RESULT_PAYLOAD_FIELDS) delete scrubbed.data[key];
          scrubbed.data.outputTruncated = true;
          if (Buffer.byteLength(JSON.stringify(scrubbed)) > MAX_EVENT_BYTES) {
            delete scrubbed.data.usage;
            if (Buffer.byteLength(JSON.stringify(scrubbed)) > MAX_EVENT_BYTES) {
              for (const usage of Object.values(scrubbed.data.modelUsage ?? {})) {
                if (!usage || typeof usage !== "object" || Array.isArray(usage)) continue;
                const fields = usage as Record<string, unknown>;
                delete fields.canonicalModel;
                delete fields.provider;
              }
            }
          }
        }
      } else if (event.type === "usage_report") {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, claudeUsageReport);
      } else if (event.type === "rate_limit_event") {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, claudeRateLimitEvent);
      } else if (event.type === "antigravity/quota") {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, antigravityQuota);
      } else if (isCodexQuotaDiagnostic(event.type)) {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, quotaPayload);
      } else if (event.type === "armada/turnUsage") {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, turnUsagePayload);
      } else if (Object.hasOwn(terminalDiagnosticShapes, event.type)) {
        scrubbed.data = maskShapedPayload(event.data, scrubbed.data, maskField, terminalDiagnosticShapes[event.type]);
        if (event.type === "usage_limit") {
          const limit = planLimitData(event.data);
          if (limit) scrubbed.data.code = limit.code;
        } else if (
          event.type === "armada/modelRateLimit" &&
          (event.data as { reason?: unknown } | null | undefined)?.reason === "model_provider_retry"
        ) {
          scrubbed.data.reason = "model_provider_retry";
        }
      } else if (event.type === "model/rerouted") {
        maskPayloadField({ data: event.data }, scrubbed, "data", maskField);
      } else {
        scrubbed.data = maskProofData(event.data, scrubbed.data, mask, maskField);
      }
      const diagnostic = JSON.stringify(scrubbed);
      return !appending && Buffer.byteLength(diagnostic) > MAX_EVENT_BYTES
        ? truncatedEvent(scrubbed, diagnostic.length)
        : diagnostic;
    }
    if (event.type === "event_truncated") return JSON.stringify({ ...scrubbed, type: event.type });
    scrubbed.type = this.redactLiteralText(event.type);
    if (mask) {
      const baseline = JSON.parse(this.redactProtocol(serialized)).data;
      scrubbed.data = maskShapedPayload(event.data, baseline, (text) => this.redactLiteralText(text));
    }
    const diagnostic = JSON.stringify(scrubbed);
    return !appending && Buffer.byteLength(diagnostic) > MAX_EVENT_BYTES
      ? truncatedEvent(scrubbed, diagnostic.length)
      : diagnostic;
  }
  private sanitizeEvent(body: string) {
    let event: AgentEvent;
    try {
      event = JSON.parse(body);
    } catch {
      return this.redact(body);
    }
    return event?.kind === "message" || event?.kind === "other" || event?.kind === "prompt" || event?.kind === "steer"
      ? this.eventBody(event, false)
      : this.redact(body);
  }
  transition(prompt: StoredPrompt, status: PromptStatus, reason?: string) {
    this.db.transaction(() => {
      this.db
        .query("INSERT OR REPLACE INTO prompts VALUES(?,?,?,?)")
        .run(
          prompt.promptId,
          prompt.conversationId,
          status,
          this.redact(JSON.stringify({ ...prompt, status }), "prompts"),
        );
      this.append({
        id: crypto.randomUUID(),
        at: Date.now(),
        kind: "prompt",
        promptId: prompt.promptId,
        conversationId: prompt.conversationId,
        text: prompt.request.text,
        status,
        ...(reason ? { reason } : {}),
      });
    })();
  }
  prompts(): StoredPrompt[] {
    return (this.db.query("SELECT body FROM prompts").all() as { body: string }[]).map((r) => JSON.parse(r.body));
  }
  matchesHarness(conversation: string, harness: string) {
    if (this.db.query("SELECT 1 FROM sessions WHERE conversation=? AND harness<>?").get(conversation, harness))
      return false;
    const row = this.db
      .query("SELECT id,body FROM prompts WHERE conversation=? ORDER BY rowid LIMIT 1")
      .get(conversation) as { id: string; body: string } | null;
    if (!row) return true;
    const prompt = JSON.parse(row.body) as StoredPrompt;
    if (prompt.promptId !== row.id || prompt.conversationId !== conversation) throw Error("invalid_prompt_identity");
    return prompt.request.harness === harness;
  }
  *restartPrompts() {
    for (const { body, recordId } of this.records("prompts", `${unsettledPrompt}=1`)) {
      const prompt = JSON.parse(body) as StoredPrompt;
      if (
        (prompt.status !== "running" && prompt.status !== "queued") ||
        !this.db
          .query("SELECT 1 FROM prompts WHERE rowid=? AND id=? AND conversation=? AND status=?")
          .get(recordId, prompt.promptId, prompt.conversationId, prompt.status)
      )
        throw Error("invalid_prompt_identity");
      yield prompt;
    }
  }
  *processRows(scope: "activity" | "checkpoint") {
    // Exited leaders can leave descendants. Only a verified quiescence check can skip those at checkpoint.
    const where = scope === "activity" ? `${processCheck}='inspect'` : `${processCheck} IN ('inspect','exited')`;
    for (const { body, recordId } of this.records("processes", where)) {
      const pid = Number(recordId);
      if (!Number.isSafeInteger(pid)) throw Error("invalid_process_identity");
      yield { pid, body };
    }
  }
  get(id: string): StoredPrompt | undefined {
    if (typeof id !== "string") return undefined;
    const row = this.db.query("SELECT body FROM prompts WHERE id=?").get(id) as { body: string } | null;
    if (!row) return undefined;
    const prompt = JSON.parse(row.body) as StoredPrompt;
    return prompt.promptId === id ? prompt : undefined;
  }
  session(conversation: string): string | undefined {
    return (
      this.db.query("SELECT session FROM sessions WHERE conversation=?").get(conversation) as { session: string } | null
    )?.session;
  }
  saveSession(conversation: string, harness: string, session: string, previousId?: string) {
    if (
      !conversation ||
      conversation.length > 256 ||
      !session ||
      session.length > 256 ||
      !(HARNESSES as readonly string[]).includes(harness) ||
      this.redactProtocol(conversation) !== conversation ||
      this.redactProtocol(session) !== session
    )
      throw Error("invalid_native_session_identity");
    if (previousId !== undefined) {
      // Only Codex hydration recovery can replace the native thread of a conversation.
      const updated =
        harness === "codex" &&
        this.db
          .query("UPDATE sessions SET session=? WHERE conversation=? AND harness=? AND session=? RETURNING session")
          .get(session, conversation, harness, previousId);
      if (!updated) throw Error("native_session_identity_changed");
      return;
    }
    const saved = this.db
      .query(`INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(conversation) DO UPDATE SET
      harness=excluded.harness,session=excluded.session
      WHERE sessions.harness=excluded.harness AND sessions.session=excluded.session RETURNING session`)
      .get(conversation, harness, session);
    if (!saved) throw Error("native_session_identity_changed");
  }
  events(after = 0, limit = 100, conversation?: string) {
    const rows = this.db
      .query(
        "SELECT seq,body FROM events WHERE seq>? AND (? IS NULL OR json_extract(body,'$.conversationId')=?) ORDER BY seq LIMIT ?",
      )
      .all(after, conversation ?? null, conversation ?? null, limit) as { seq: number; body: string }[];
    return rows.map((r) => ({ sequence: r.seq, event: JSON.parse(r.body) as AgentEvent }));
  }

  *pendingEvents(after: number, before: number) {
    const statement = this.db.prepare<{ seq: number; body: string }, [number, number]>(
      "SELECT seq,body FROM events WHERE seq>? AND seq<? ORDER BY seq LIMIT 100",
    );
    try {
      for (const row of statement.iterate(after, before))
        yield { sequence: row.seq, event: JSON.parse(row.body) as AgentEvent };
    } finally {
      statement.finalize();
    }
  }

  redactEvent(event: AgentEvent) {
    return JSON.parse(this.eventBody(event, false)) as AgentEvent;
  }

  highWatermark(): number {
    return (this.db.query("SELECT coalesce(max(seq),0) AS n FROM events").get() as { n: number }).n;
  }

  get ack() {
    const value = Number(
      (this.db.query("SELECT value FROM metadata WHERE key='ack'").get() as { value: string } | null)?.value ?? 0,
    );
    if (!Number.isSafeInteger(value) || value < 0) throw Error("invalid_ingest_ack_metadata");
    return value;
  }
  set ack(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) throw Error("invalid_ingest_ack");
    this.db.query("INSERT OR REPLACE INTO metadata VALUES('ack',?)").run(String(value));
  }
  private assertNoLegacySeals() {
    for (const row of this.db.query("SELECT key FROM metadata WHERE key LIKE 'checkpoint:%'").all() as {
      key: string;
    }[])
      if (!/^checkpoint:v2:[a-f0-9]{64}$/.test(row.key)) throw Error("checkpoint_identity_ambiguous");
  }
  assertRestoreSource(identity: CheckpointIdentity): CheckpointIdentity | undefined {
    this.assertNoLegacySeals();
    const target = checkpointIdentity(identity),
      row = this.db.query("SELECT value FROM metadata WHERE key='runner:identity'").get() as { value: string } | null;
    if (!row) {
      for (const table of ["prompts", "sessions", "events", "requests", "processes", "metadata"])
        if (this.db.query(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw Error("checkpoint_identity_ambiguous");
      return undefined;
    }
    let source: CheckpointIdentity;
    try {
      source = checkpointIdentity(JSON.parse(row.value));
    } catch {
      throw Error("checkpoint_identity_ambiguous");
    }
    if (source.sandboxId !== target.sandboxId) {
      const seal = this.db
        .query("SELECT value FROM metadata WHERE key=?")
        .get(`checkpoint:v2:${checkpointIdentityKey(source)}`) as { value: string } | null;
      if (seal?.value !== "complete") throw Error("checkpoint_source_not_quiescent");
      if (
        this.db.query("SELECT id FROM prompts LIMIT 1").get() ||
        this.db.query("SELECT conversation FROM sessions LIMIT 1").get() ||
        this.db.query("SELECT seq FROM events LIMIT 1").get()
      )
        throw Error("golden_runner_history_not_empty");
    }
    return source;
  }
  bindIdentity(identity: CheckpointIdentity) {
    this.assertRestoreSource(identity);
    this.db
      .query("INSERT OR REPLACE INTO metadata VALUES('runner:identity',?)")
      .run(JSON.stringify(checkpointIdentity(identity)));
  }
  /** A sealed empty checkpoint is distinct from fresh or rolled-back storage. */
  requireCheckpoint(identity: CheckpointIdentity, watermark: number, conversationId: string | null) {
    const source = this.assertRestoreSource(identity);
    const seal = this.db
      .query("SELECT value FROM metadata WHERE key=?")
      .get(`checkpoint:v2:${checkpointIdentityKey(identity)}`) as { value: string } | null;
    const high = this.highWatermark();
    if (
      !source ||
      checkpointIdentityKey(source) !== checkpointIdentityKey(identity) ||
      seal?.value !== "complete" ||
      !Number.isSafeInteger(watermark) ||
      watermark < 0 ||
      high !== watermark ||
      this.ack !== watermark ||
      (conversationId === null
        ? this.db.query("SELECT 1 FROM prompts LIMIT 1").get() !== null ||
          this.db.query("SELECT conversation FROM sessions LIMIT 1").get() !== null
        : !this.session(conversationId)) ||
      this.db.query(`SELECT 1 FROM prompts WHERE ${unsettledPrompt}=1 LIMIT 1`).get() !== null
    )
      throw Error("resume_checkpoint_mismatch");
  }
  checkpointPending(identity: CheckpointIdentity): boolean {
    this.assertRestoreSource(identity);
    const scope = checkpointIdentity(identity),
      key = `checkpoint:v2:${checkpointIdentityKey(scope)}`;
    if (this.db.query("SELECT value FROM metadata WHERE key=?").get(key) !== null) return true;
    return false;
  }
  checkpointFence(identity: CheckpointIdentity, phase: "preparing" | "complete") {
    if (!this.assertRestoreSource(identity)) throw Error("checkpoint_identity_ambiguous");
    this.checkpointPending(identity);
    this.db
      .query("INSERT OR REPLACE INTO metadata VALUES(?,?)")
      .run(`checkpoint:v2:${checkpointIdentityKey(identity)}`, phase);
  }
  private *records(table: BodyTable, where = "1") {
    const first = this.db.query(
      `SELECT CAST(rowid AS TEXT) AS recordId,body FROM ${table} WHERE ${where} ORDER BY rowid LIMIT 1`,
    );
    const next = this.db.query(
      `SELECT CAST(rowid AS TEXT) AS recordId,body FROM ${table} WHERE rowid>? AND ${where} ORDER BY rowid LIMIT 1`,
    );
    let cursor: string | undefined;
    for (;;) {
      const row = (cursor === undefined ? first.get() : next.get(cursor)) as {
        recordId: string;
        body: string;
      } | null;
      if (!row) return;
      cursor = row.recordId;
      yield row;
    }
  }
  sanitize() {
    this.db.transaction(() => {
      for (const table of ["events", "prompts", "requests", "processes"] as const) {
        const update = this.db.query(`UPDATE ${table} SET body=? WHERE rowid=?`);
        for (const row of this.records(table)) {
          const clean = table === "events" ? this.sanitizeEvent(row.body) : this.redact(row.body, table);
          if (clean !== row.body) update.run(clean, row.recordId);
        }
      }
    })();
    this.flush();
    this.db.exec("VACUUM");
    this.flush();
  }
  flush() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  close() {
    this.db.close();
  }
}

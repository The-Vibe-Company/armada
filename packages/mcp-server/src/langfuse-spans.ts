import { createHash } from "node:crypto";
import {
  type AgentEvent,
  describePromptFailure,
  isFinalPromptStatus,
  isModelOutput,
  type ResourceProject,
  type SandboxPullRequest,
  type TaskOutcome,
  type ToolCall,
  type TurnTokenUsage,
  VERSION,
} from "@armada/core";
import { isKnownLangfuseArmadaModel } from "./langfuse-models.ts";
import { redactCredentials } from "./log.ts";

export interface LangfuseSandboxContext {
  orgId?: string | null | undefined;
  ownerId?: string | null | undefined;
  ownerEmail?: string | null | undefined;
  provider?: string | null | undefined;
  harness?: string | null | undefined;
  requestedModel?: string | null | undefined;
  reasoningEffort?: string | null | undefined;
  repositoryDir?: string | null | undefined;
  externalRef?: string | null | undefined;
  goldenName?: string | null | undefined;
  templateName?: string | null | undefined;
  orchestratorId?: string | null | undefined;
  parentSandboxId?: string | null | undefined;
  baselineVersion?: number | null | undefined;
  dockerHostName?: string | null | undefined;
  machineSize?: string | null | undefined;
  startupMs?: number | null | undefined;
  resourceProject?: ResourceProject | null | undefined;
  pullRequests?: SandboxPullRequest[] | null | undefined;
  taskOutcome?: TaskOutcome | null | undefined;
  pullRequestReports?:
    | Record<string, { state?: string; prNumber?: number; prUrl?: string; headSha?: string }>
    | null
    | undefined;
  pullRequestSource?: { repositories?: { url: string; dir?: string; branch?: string }[] } | null | undefined;
  repositories?: { url: string; dir?: string; branch?: string }[] | null | undefined;
  pullRequestScan?:
    | {
        pushes?: Record<string, [string, string[]][]>;
        discovered?: { repository: string; number: number }[];
        heads?: Record<string, Record<string, Record<string, string>>>;
      }
    | null
    | undefined;
}
export interface LangfuseScorePayload {
  id: string;
  traceId: string;
  name:
    | "turn_success"
    | "tool_error_rate"
    | "ttft_ms"
    | "pr_linked"
    | "startup_ms"
    | "rate_limited"
    | "steered"
    | "pr_merged";
  value: number;
  dataType: "BOOLEAN" | "NUMERIC";
}

type PromptEvent = Extract<AgentEvent, { kind: "prompt" }>;
type Scrubber = (value: unknown) => unknown;
type PrInfo = { prUrl?: string; prNumber?: number; prRepo?: string; prState?: "open" | "merged" | "closed" };
type Resolved = PrInfo & { baselineVersion?: number } & Partial<
    Record<
      | "branch"
      | "headSha"
      | "repo"
      | "repoUrl"
      | "templateName"
      | "goldenName"
      | "externalRef"
      | "provider"
      | "harness"
      | "ownerId"
      | "ownerEmail"
      | "orgId"
      | "requestedModel"
      | "reasoningEffort"
      | "orchestratorId"
      | "parentSandboxId"
      | "dockerHostName"
      | "machineSize",
      string
    >
  >;

const ROOT_MAX = 64 * 1024;
const TOOL_MAX = 32 * 1024;
const STATUS_MAX = 512;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "error"]);
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_URL =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:[/?#].*)?$/i;
const PR_SCAN =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/gi;
const SHA = /^[a-f0-9]{7,40}$/i;
const PR_STATES = new Set(["open", "merged", "closed"]);
const DIMS = [
  ["inputTokens", "input"],
  ["outputTokens", "output"],
  ["cachedTokens", "cache_read_input_tokens"],
  ["cacheWriteTokens", "cache_creation_input_tokens"],
  ["reasoningTokens", "reasoning"],
] as const;
const OUTPUT_INCLUDES_REASONING = new Set(["codex", "opencode", "claude", "antigravity"]);
const EXTRA_ERROR_CODES = new Set([
  "context_length_exceeded",
  "harness_process_lost",
  "harness_timeout",
  "invalid_harness_protocol",
]);
const nonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const roundCost = (v: number) => Number(v.toPrecision(12));
const parseRate = (v: unknown) => (v != null && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);

export function normalizeUsageDetails(rows: readonly TurnTokenUsage[], harness: string | undefined) {
  const out: Record<string, number> = {};
  const add = (k: string, v: number) => {
    out[k] = (out[k] ?? 0) + v;
  };
  for (const r of rows) {
    const [rIn, rOut, rC, rW, rR] = DIMS.map(([k]) => nonNeg(r[k]));
    if (rIn !== undefined) add("input", Math.max(0, rIn - (harness === "codex" ? (rC ?? 0) + (rW ?? 0) : 0)));
    if (rOut !== undefined)
      add("output", Math.max(0, rOut - (harness && OUTPUT_INCLUDES_REASONING.has(harness) ? (rR ?? 0) : 0)));
    if (rC !== undefined) add("cache_read_input_tokens", rC);
    if (rW !== undefined) add("cache_creation_input_tokens", rW);
    if (rR !== undefined) add("reasoning", rR);
  }
  return out;
}

function computeCostDetails(rows: readonly TurnTokenUsage[], harness: string | undefined) {
  if (!rows.length || !rows.every((r) => r.pricing?.usd != null && Number.isFinite(Number(r.pricing.usd))))
    return undefined;
  const total = roundCost(rows.reduce((s, r) => s + Number(r.pricing!.usd), 0));
  const sums: Record<string, number> = {};
  const add = (k: string, tok: number, rate: number | undefined) => {
    if (tok > 0 && rate === undefined) return false;
    if (rate !== undefined) sums[k] = (sums[k] ?? 0) + (tok * rate) / 1e6;
    return true;
  };
  for (const row of rows) {
    const snap = row.pricing?.snapshot;
    const rates = snap?.rates;
    const src = row.pricing?.inputs ?? row;
    const [rIn, rOut, rC, rW, rR] = DIMS.map(([k]) => nonNeg(src[k]));
    if (!rates || rIn === undefined || rOut === undefined) return { total };
    const uncached = harness === "codex" ? Math.max(0, rIn - (rC ?? 0) - (rW ?? 0)) : rIn;
    const [outR, rsnR, cwR] = [parseRate(rates.output), parseRate(rates.reasoning), parseRate(rates.cacheWrite)];
    if (!add("input", uncached, parseRate(rates.input))) return { total };
    if (rsnR !== undefined && rR !== undefined) {
      if (!add("output", Math.max(0, rOut - rR), outR) || !add("reasoning", rR, rsnR)) return { total };
    } else if (!add("output", rOut, outR)) return { total };
    if (rC !== undefined && !add("cache_read_input_tokens", rC, parseRate(rates.cacheRead))) return { total };
    if (rW !== undefined) {
      const d = src.cacheWriteTokensByTtl;
      const split =
        rW > 0 &&
        harness === "claude" &&
        d &&
        !d.conflicted &&
        snap.source === "models.dev" &&
        nonNeg(d.fiveMinute) !== undefined &&
        nonNeg(d.oneHour) !== undefined &&
        d.fiveMinute! + d.oneHour! === rW;
      const ok = split
        ? add("cache_creation_input_tokens", d.fiveMinute!, cwR) &&
          add("cache_creation_input_tokens", d.oneHour!, parseRate(rates.cacheWriteOneHour))
        : add("cache_creation_input_tokens", rW, cwR);
      if (!ok) return { total };
    }
  }
  return { ...Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, roundCost(v)])), total };
}

function safeErrorCode(reason: string | undefined) {
  const s = nonEmptyString(reason);
  if (!s || !/^[a-z_]+(?::[a-z_]+)?$/.test(s)) return undefined;
  return EXTRA_ERROR_CODES.has(s) || describePromptFailure(s) !== null ? s : undefined;
}

function isRateLimitEvent(e: AgentEvent) {
  if (e.kind === "prompt") {
    const code = safeErrorCode(e.reason)?.split(":")[0] ?? e.limit?.code;
    return code === "rate_limited" || code === "usage_limit_exceeded";
  }
  if (e.kind !== "other") return false;
  if (e.type === "usage_limit") return true;
  if (e.type === "armada/modelRateLimit")
    return (e.data as { reason?: unknown } | null | undefined)?.reason !== "model_provider_retry";
  if (e.type !== "rate_limit_event" || !e.data || typeof e.data !== "object") return false;
  const d = e.data as Record<string, unknown>;
  const info =
    d.rate_limit_info && typeof d.rate_limit_info === "object" ? (d.rate_limit_info as Record<string, unknown>) : d;
  return info.status === "rejected";
}

const hash = (s: string, n: number) => createHash("sha256").update(s).digest("hex").slice(0, n);
const nano = (at: number) => (BigInt(Math.max(0, Math.trunc(at))) * 1000000n).toString();
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const scrub: Scrubber = (v) => {
  if (typeof v === "string") return redactCredentials(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactCredentials(k), scrub(x)]));
  return v;
};
const realModel = (m: string | null | undefined) => {
  const s = typeof m === "string" ? m.trim() : "";
  return s && s.toLowerCase() !== "default" ? s : undefined;
};
const normalizeEmail = (e: string | null | undefined) => {
  const s = typeof e === "string" ? e.trim().toLowerCase() : "";
  return s || undefined;
};
const validRepo = (r: string | undefined) => {
  const [a, b] = r && REPO_NAME.test(r) ? r.split("/") : [];
  return a && b && a !== "." && a !== ".." && b !== "." && b !== ".." ? r : undefined;
};
const parseRepo = (u: string | null | undefined) =>
  typeof u === "string" ? validRepo(REPO_URL.exec(u.trim())?.[1]) : undefined;
const makePr = (repo: string | undefined, raw: unknown) => {
  const prRepo = validRepo(repo);
  const prNumber = typeof raw === "number" ? raw : Number(raw);
  return prRepo && Number.isSafeInteger(prNumber) && prNumber > 0
    ? { prRepo, prNumber, prUrl: `https://github.com/${prRepo}/pull/${prNumber}` }
    : undefined;
};
const parsePr = (u: string | undefined) => {
  const m = typeof u === "string" ? PR_URL.exec(u.trim()) : null;
  return m ? makePr(m[1], Number(m[2])) : undefined;
};

function boundedScrub(raw: unknown, maxBytes: number) {
  if (raw === undefined) return undefined;
  const s = scrub(raw);
  const text = typeof s === "string" ? s : JSON.stringify(s);
  if (text === undefined) return undefined;
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const cut = buf.subarray(0, end).toString("utf8");
  return { text: cut.endsWith("\ufffd") ? cut.slice(0, -1) : cut, truncated: true };
}

function isToolTerminal(tool: ToolCall) {
  if (tool.result !== undefined) return true;
  return "status" in tool && typeof tool.status === "string" && TERMINAL_TOOL_STATUSES.has(tool.status.toLowerCase());
}

function nonEmptyString(value: unknown) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractTextBlock(item: unknown) {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object") return undefined;
  const rec = item as Record<string, unknown>;
  if (typeof rec.text === "string") return rec.text.trim();
  if (
    rec.content &&
    typeof rec.content === "object" &&
    typeof (rec.content as Record<string, unknown>).text === "string"
  )
    return ((rec.content as Record<string, unknown>).text as string).trim();
  return undefined;
}

function extractErrorDetail(output: unknown) {
  if (output === null || output === undefined) return undefined;
  if (typeof output === "string") return nonEmptyString(output);
  if (Array.isArray(output)) {
    const blocks = output.map(extractTextBlock);
    const texts = blocks.filter((text): text is string => Boolean(text));
    if (texts.length) return texts.join("\n");
    if (output.length > 0 && blocks.every((text) => text !== undefined)) return undefined;
    return output.length ? output : undefined;
  }
  if (typeof output === "object") {
    const obj = output as Record<string, unknown>;
    const nestedError =
      obj.error && typeof obj.error === "object"
        ? nonEmptyString((obj.error as Record<string, unknown>).message)
        : undefined;
    const direct =
      nonEmptyString(obj.message) ??
      nonEmptyString(obj.error) ??
      nestedError ??
      nonEmptyString(obj.reason) ??
      (typeof obj.code === "number" && Number.isFinite(obj.code) ? String(obj.code) : nonEmptyString(obj.code));
    if (direct !== undefined) return direct;
    return Object.keys(obj).length ? output : undefined;
  }
  return String(output);
}

function formatStatusMessage(raw: unknown, fallback: string) {
  const scrubbed = boundedScrub(raw, STATUS_MAX)?.text.trim();
  return scrubbed || fallback;
}

function scanEventsPr(events: readonly AgentEvent[]) {
  let found: { prRepo: string; prNumber: number; prUrl: string } | undefined;
  const check = (raw: unknown) => {
    const text = typeof raw === "string" ? raw : raw && typeof raw === "object" ? JSON.stringify(raw) : "";
    for (const m of text ? text.matchAll(PR_SCAN) : []) found = makePr(m[1], Number(m[2])) ?? found;
  };
  for (const e of events) {
    if (e.kind === "prompt") check(e.text);
    else if (e.kind === "message" && !e.retracted) {
      check(e.text);
      for (const t of e.tools) {
        check(t.input);
        check(t.result?.output);
      }
    }
  }
  return found;
}

export function resolveLangfuseContext(
  ctx: LangfuseSandboxContext = {},
  events: readonly AgentEvent[] = [],
  opts: { promptId?: string; contentWithheld?: boolean } = {},
) {
  const trusted = !opts.contentWithheld;
  const repos = ctx.pullRequestSource?.repositories?.length
    ? ctx.pullRequestSource.repositories
    : (ctx.repositories ?? []);
  const src = repos.length === 1 ? repos[0] : (repos.find((r) => r.dir && r.dir === ctx.repositoryDir) ?? repos[0]);
  const baseRepo =
    parseRepo(src?.url) ?? repos.map((r) => parseRepo(r.url)).find(Boolean) ?? parseRepo(ctx.resourceProject?.url);
  const outReady = ctx.taskOutcome?.state === "ready" ? ctx.taskOutcome : undefined;
  const confirmed = (ctx.pullRequests ?? []).filter(
    (p) => validRepo(p.repository) && Number.isSafeInteger(p.number) && p.number > 0,
  );
  let pr: PrInfo = {};
  let branch: string | undefined;
  let headSha: string | undefined;

  if (confirmed.length) {
    const outPr = trusted ? parsePr(outReady?.prUrl) : undefined;
    const outNum = trusted ? (outPr?.prNumber ?? outReady?.prNumber) : undefined;
    const byOut = outNum
      ? confirmed.find(
          (p) => p.number === outNum && (!outPr || p.repository.toLowerCase() === outPr.prRepo.toLowerCase()),
        )
      : undefined;
    const picked =
      byOut ?? [...confirmed].sort((a, b) => (Date.parse(b.checkedAt) || 0) - (Date.parse(a.checkedAt) || 0))[0]!;
    pr = {
      ...makePr(picked.repository, picked.number),
      ...(PR_STATES.has(picked.state) ? { prState: picked.state } : {}),
    };
    if (trusted && picked.headBranch) branch = picked.headBranch;
  } else if (trusted) {
    const reports = Object.entries(ctx.pullRequestReports ?? {});
    const isPromptKey = (k: string) => Boolean(opts.promptId) && k.slice(k.indexOf(":") + 1) === opts.promptId;
    const cands = [
      ...reports.filter(([k]) => isPromptKey(k)).map(([, v]) => v),
      ...(outReady ? [outReady] : []),
      ...[...reports]
        .reverse()
        .filter(([k]) => !isPromptKey(k))
        .map(([, v]) => v),
    ];
    for (const c of cands) {
      if (c.prUrl !== undefined) {
        const p = parsePr(c.prUrl);
        if (!p) continue;
        pr = p;
      } else if (typeof c.prNumber === "number" && Number.isSafeInteger(c.prNumber) && c.prNumber > 0) {
        pr = makePr(baseRepo, c.prNumber) ?? { prNumber: c.prNumber };
      } else {
        continue;
      }
      if (c.headSha && SHA.test(c.headSha)) headSha = c.headSha;
      break;
    }
    if (!pr.prUrl && !pr.prNumber) {
      const disc = [...(ctx.pullRequestScan?.discovered ?? [])]
        .reverse()
        .map((d) => makePr(d.repository, d.number))
        .find(Boolean);
      pr = disc ?? scanEventsPr(opts.promptId ? events.filter((e) => e.promptId === opts.promptId) : events) ?? {};
    }
  }

  const repo = pr.prRepo ?? baseRepo;
  const repoUrl = repo ? `https://github.com/${repo}` : undefined;
  if (trusted) {
    const key = repo?.toLowerCase();
    const pushes = key ? ctx.pullRequestScan?.pushes?.[key] : Object.values(ctx.pullRequestScan?.pushes ?? {})[0];
    branch = branch ?? pushes?.[0]?.[0] ?? src?.branch ?? ctx.resourceProject?.branch ?? undefined;
    const dirs = key ? ctx.pullRequestScan?.heads?.[key] : undefined;
    const dirMap = dirs ? (ctx.repositoryDir && dirs[ctx.repositoryDir]) || Object.values(dirs)[0] : undefined;
    const sha =
      (branch ? (dirMap?.[branch] ?? pushes?.find(([ref]) => ref === branch)?.[1]?.[0]) : undefined) ??
      outReady?.headSha;
    if (!headSha && sha && SHA.test(sha)) headSha = sha;
  }

  const fields: Record<string, unknown> = {
    ...pr,
    branch,
    headSha,
    repo,
    repoUrl,
    templateName: ctx.templateName || undefined,
    goldenName: ctx.goldenName || undefined,
    externalRef: ctx.externalRef || undefined,
    provider: ctx.provider || undefined,
    harness: ctx.harness || undefined,
    ownerId: ctx.ownerId || undefined,
    ownerEmail: normalizeEmail(ctx.ownerEmail),
    orgId: ctx.orgId || undefined,
    requestedModel: trusted ? realModel(ctx.requestedModel) : undefined,
    reasoningEffort: trusted ? ctx.reasoningEffort || undefined : undefined,
    orchestratorId: ctx.orchestratorId || undefined,
    parentSandboxId: ctx.parentSandboxId || undefined,
    baselineVersion:
      typeof ctx.baselineVersion === "number" && Number.isFinite(ctx.baselineVersion) ? ctx.baselineVersion : undefined,
    dockerHostName: nonEmptyString(ctx.dockerHostName),
    machineSize: nonEmptyString(ctx.machineSize),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Resolved;
}

function collectTurn(
  sandboxId: string,
  end: PromptEvent,
  events: readonly AgentEvent[],
  ctx: LangfuseSandboxContext,
  withheld?: string,
) {
  const promptId = end.promptId!;
  const history = events.filter((e) => e.promptId === promptId);
  const start = history.find((e): e is PromptEvent => e.kind === "prompt" && e.status === "running");
  const startAt = start?.at || end.at;
  const messages = new Map<string, string>();
  type ToolEntry = {
    spanKey: string;
    parentToolUseId?: string | undefined;
    first: number;
    last: number;
    tool: ToolCall;
  };
  const tools: ToolEntry[] = [];
  const activeTools = new Map<string, ToolEntry>();
  const toolOccurrences = new Map<string, number>();
  let firstAt: number | undefined;
  let msgModel: string | undefined;
  let eventsTruncatedCount = 0;
  let rateLimited = isRateLimitEvent(end);
  let steered = false;
  for (const e of history) {
    if (isRateLimitEvent(e)) rateLimited = true;
    if (e.kind === "steer") {
      steered = true;
      continue;
    }
    if (e.kind === "other" && e.type === "event_truncated") {
      eventsTruncatedCount++;
      continue;
    }
    if (e.kind !== "message") continue;
    if (isModelOutput(e) && !e.parentToolUseId) {
      msgModel ??= realModel(e.model);
      if (e.text.length > 0 || e.tools.length === 0) {
        const id = e.messageId ?? e.id;
        const next = e.textMode === "delta" ? (messages.get(id) ?? "") + e.text : e.text;
        if (next.length > 0 || messages.has(id)) messages.set(id, next);
      }
      if (
        (e.text.length > 0 || e.tools.some((t) => t.name !== "tool_result")) &&
        e.at > 0 &&
        (firstAt === undefined || e.at < firstAt)
      )
        firstAt = e.at;
    }
    for (const t of e.tools) {
      const prev = activeTools.get(t.id);
      const isResultFrame = e.responseKind === "tool_result" || t.name === "tool_result";
      const startsNew = !prev || (isToolTerminal(prev.tool) && !isResultFrame);
      if (startsNew) {
        const occurrence = (toolOccurrences.get(t.id) ?? 0) + 1;
        toolOccurrences.set(t.id, occurrence);
        const entry: ToolEntry = {
          spanKey: occurrence === 1 ? t.id : `${t.id}\0${occurrence}`,
          parentToolUseId: e.parentToolUseId,
          first: e.at,
          last: e.at,
          tool: { ...t },
        };
        tools.push(entry);
        activeTools.set(t.id, entry);
      } else {
        const server = t.server ?? prev.tool.server;
        const name = isResultFrame || t.result !== undefined ? prev.tool.name : t.name;
        const input = t.input !== undefined ? t.input : prev.tool.input;
        const result = t.result ?? prev.tool.result;
        prev.parentToolUseId ??= e.parentToolUseId;
        prev.first = Math.min(prev.first, e.at);
        prev.last = Math.max(prev.last, e.at);
        prev.tool = {
          ...prev.tool,
          ...t,
          ...(server !== undefined ? { server } : {}),
          ...(result !== undefined ? { result } : {}),
          input,
          name,
        };
      }
    }
  }
  const turnKey = `${sandboxId}/${promptId}`;
  const endAt = Math.max(startAt, end.at);
  const timingComplete = Boolean(start?.at && end.at > startAt);
  const validFirst =
    timingComplete && firstAt !== undefined && firstAt >= startAt && firstAt <= endAt ? firstAt : undefined;
  return {
    promptId,
    start,
    startAt,
    endAt,
    timingComplete,
    durationMs: start?.at && end.at >= startAt ? end.at - startAt : undefined,
    turnKey,
    traceId: langfuseTurnTraceId(sandboxId, promptId),
    rootSpanId: hash(turnKey, 16),
    messages,
    msgModel,
    tools,
    toolCount: tools.length,
    toolErrorCount: tools.filter((t) => t.tool.result?.isError).length,
    eventsTruncatedCount,
    rateLimited,
    steered,
    ttftMs: validFirst !== undefined ? validFirst - startAt : undefined,
    completionStartTime: validFirst !== undefined ? new Date(validFirst).toISOString() : undefined,
    resolved: resolveLangfuseContext(ctx, history, { promptId, contentWithheld: Boolean(withheld) }),
  };
}

function encodeAttrs(values: Record<string, unknown>, tags: readonly string[]) {
  const attrs: { key: string; value: { stringValue?: string; arrayValue?: { values: { stringValue: string }[] } } }[] =
    [];
  for (const [key, raw] of Object.entries(values)) {
    if (raw === undefined) continue;
    const v = scrub(raw);
    attrs.push({ key, value: { stringValue: typeof v === "string" ? v : JSON.stringify(v) } });
  }
  if (tags.length) {
    attrs.push({
      key: "langfuse.trace.tags",
      value: { arrayValue: { values: tags.map((t) => ({ stringValue: redactCredentials(t) })) } },
    });
  }
  return attrs;
}

export function langfuseSpans(
  sandboxId: string,
  events: AgentEvent[],
  turns: TurnTokenUsage[],
  full: boolean,
  marks: { historyUnavailable?: boolean; contentWithheld?: string } = {},
  context: LangfuseSandboxContext = {},
) {
  const spans = [];
  const trusted = !marks.contentWithheld;
  const exportFull = full && trusted;
  for (const end of events) {
    if (end.kind !== "prompt" || !isFinalPromptStatus(end.status) || !end.promptId) continue;
    const f = collectTurn(sandboxId, end, events, context, marks.contentWithheld);
    const byModel = new Map<string, TurnTokenUsage[]>();
    for (const row of turns) {
      if (row.promptId !== f.promptId) continue;
      const k = realModel(row.model) ?? "";
      byModel.set(k, [...(byModel.get(k) ?? []), row]);
    }
    const groups = [...byModel.entries()]
      .map(([key, rows]) => ({ key, model: key || (byModel.size === 1 ? f.msgModel : undefined), rows }))
      .filter(
        (g) =>
          g.model ||
          g.rows.some(
            (r) =>
              DIMS.some(([d]) => r[d] != null) || (r.pricing?.usd != null && Number.isFinite(Number(r.pricing.usd))),
          ),
      );
    const executedModels = trusted
      ? [...new Set(groups.map((g) => g.model).filter((m): m is string => Boolean(m)))]
      : [];
    const r = f.resolved;
    const repoPart = r.prRepo || r.repo;
    const subj =
      repoPart && r.prNumber
        ? `${repoPart} #${r.prNumber}`
        : r.prNumber
          ? `PR #${r.prNumber}`
          : r.repo || r.templateName || r.goldenName;
    const traceName = !trusted
      ? "Armada sandbox"
      : r.harness && subj
        ? `${r.harness} · ${subj}`
        : subj || (r.harness ? `${r.harness} · sandbox` : "Armada sandbox");
    const rawTags = [
      r.provider && `provider:${r.provider}`,
      r.harness && `harness:${r.harness}`,
      `status:${end.status}`,
      trusted && r.repo && `repo:${r.repo}`,
      trusted && (r.prUrl || r.prNumber) && "pr_linked",
      trusted && r.templateName && `template:${r.templateName}`,
      trusted && r.goldenName && `golden:${r.goldenName}`,
      ...(trusted ? executedModels.map((m) => `model:${m}`) : []),
      marks.contentWithheld && "content_withheld",
    ];
    const tags = [...new Set(rawTags.filter((t): t is string => Boolean(t)))];
    const traceAttrs: Record<string, unknown> = {
      "langfuse.trace.name": traceName,
      "langfuse.session.id": sandboxId,
      "langfuse.user.id": r.ownerEmail ?? r.ownerId,
      "langfuse.release": VERSION,
      ...Object.fromEntries(
        Object.entries(r)
          .filter(([k]) => k !== "ownerId" && k !== "ownerEmail")
          .map(([k, v]) => [`langfuse.trace.metadata.${snake(k)}`, v]),
      ),
      "langfuse.trace.metadata.owner_id": r.ownerId,
      "langfuse.trace.metadata.user_email": r.ownerEmail,
      "langfuse.trace.metadata.prompt_id": trusted ? f.promptId : undefined,
      "langfuse.trace.metadata.executed_models": executedModels.length ? executedModels : undefined,
      "langfuse.trace.metadata.status": end.status,
      "langfuse.trace.metadata.tool_count": f.toolCount,
      "langfuse.trace.metadata.tool_error_count": f.toolErrorCount,
      "langfuse.trace.metadata.turn_duration_ms": f.durationMs,
      "langfuse.trace.metadata.ttft_ms": f.ttftMs,
    };
    const mk = (
      spanId: string,
      parentSpanId: string | undefined,
      name: string,
      s: number,
      e: number,
      err: boolean,
      obs: Record<string, unknown>,
      statusMessage?: string,
    ) => ({
      traceId: f.traceId,
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name,
      kind: 1,
      startTimeUnixNano: nano(s),
      endTimeUnixNano: nano(Math.max(s, e)),
      status: err ? { code: 2, message: statusMessage || "error" } : { code: 1 },
      attributes: encodeAttrs(
        {
          ...(!parentSpanId ? traceAttrs : {}),
          ...Object.fromEntries(Object.entries(obs).map(([k, v]) => [`langfuse.observation.${k}`, v])),
        },
        !parentSpanId ? tags : [],
      ),
    });

    const turnErr = end.status !== "finished";
    const safeReason = safeErrorCode(end.reason);
    const turnErrorCode = safeReason ?? (end.status === "failed" ? "turn_failed" : `turn_${end.status}`);
    const turnStatusMessage = turnErr
      ? exportFull
        ? formatStatusMessage(nonEmptyString(end.reason), turnErrorCode)
        : turnErrorCode
      : undefined;
    const rootIn = exportFull ? boundedScrub(f.start?.text || end.text || undefined, ROOT_MAX) : undefined;
    const outText = [...f.messages.values()].filter((m) => m.length > 0).join("\n");
    const rootOut = exportFull && outText ? boundedScrub(outText, ROOT_MAX) : undefined;
    const rootLevel =
      end.status === "failed" ? "ERROR" : end.status !== "finished" || f.toolErrorCount > 0 ? "WARNING" : "DEFAULT";
    spans.push(
      mk(
        f.rootSpanId,
        undefined,
        trusted && r.harness ? `${r.harness} turn` : "Armada turn",
        f.startAt,
        f.endAt,
        turnErr,
        {
          type: "agent",
          level: rootLevel,
          input: rootIn?.text,
          output: rootOut?.text,
          "metadata.status": end.status,
          "metadata.duration_ms": f.durationMs,
          "metadata.timing_incomplete": f.timingComplete ? undefined : true,
          "metadata.history_unavailable": marks.historyUnavailable || undefined,
          "metadata.content_withheld": marks.contentWithheld,
          "metadata.events_truncated_count": f.eventsTruncatedCount > 0 ? f.eventsTruncatedCount : undefined,
          "metadata.failure_reason": exportFull ? end.reason : end.status === "failed" ? turnErrorCode : safeReason,
          "metadata.input_truncated": rootIn?.truncated ? true : undefined,
          "metadata.output_truncated": rootOut?.truncated ? true : undefined,
        },
        turnStatusMessage,
      ),
    );
    for (const [idx, g] of groups.entries()) {
      const usageDetails = normalizeUsageDetails(g.rows, r.harness);
      const costDetails = computeCostDetails(g.rows, r.harness);
      const modelName = g.model && (trusted || isKnownLangfuseArmadaModel(g.model)) ? g.model : undefined;
      spans.push(
        mk(
          hash(`${f.turnKey}/gen/${g.key || idx}`, 16),
          f.rootSpanId,
          trusted && g.model ? redactCredentials(g.model) : "generation",
          f.startAt,
          f.endAt,
          turnErr,
          {
            type: "generation",
            level: end.status === "failed" ? "ERROR" : "DEFAULT",
            "model.name": modelName,
            usage_details: Object.keys(usageDetails).length ? usageDetails : undefined,
            cost_details: costDetails,
            completion_start_time: f.completionStartTime,
            "metadata.harness": r.harness,
            "metadata.provider": r.provider,
            "metadata.org_id": r.orgId,
            "metadata.owner_id": r.ownerId,
            "metadata.user_email": r.ownerEmail,
            "metadata.repo": trusted ? r.repo : undefined,
            "metadata.repo_url": trusted ? r.repoUrl : undefined,
            "metadata.template_name": trusted ? r.templateName : undefined,
            "metadata.usage": trusted ? g.rows : undefined,
          },
          turnStatusMessage,
        ),
      );
    }
    const toolKeys = new Set(f.tools.map((t) => t.spanKey));
    for (const t of f.tools) {
      const toolIn = exportFull ? boundedScrub(t.tool.input, TOOL_MAX) : undefined;
      const toolOut = exportFull ? boundedScrub(t.tool.result?.output, TOOL_MAX) : undefined;
      const toolErr = Boolean(t.tool.result?.isError);
      const toolStatusMessage = toolErr
        ? exportFull
          ? formatStatusMessage(extractErrorDetail(t.tool.result?.output), "tool_error")
          : "tool_error"
        : undefined;
      const parentSpanId =
        t.parentToolUseId && t.parentToolUseId !== t.spanKey && toolKeys.has(t.parentToolUseId)
          ? hash(`${f.turnKey}/${t.parentToolUseId}`, 16)
          : f.rootSpanId;
      spans.push(
        mk(
          hash(`${f.turnKey}/${t.spanKey}`, 16),
          parentSpanId,
          trusted ? redactCredentials(t.tool.name) : "tool",
          t.first,
          t.last,
          toolErr,
          {
            type: "tool",
            level: toolErr ? "ERROR" : "DEFAULT",
            input: toolIn?.text,
            output: toolOut?.text,
            "metadata.mcp_server": trusted && t.tool.server ? t.tool.server : undefined,
            "metadata.duration_ms": Math.max(0, t.last - t.first),
            "metadata.input_truncated": toolIn?.truncated ? true : undefined,
            "metadata.output_truncated": toolOut?.truncated ? true : undefined,
          },
          toolStatusMessage,
        ),
      );
    }
  }
  return spans;
}

export function langfuseTurnTraceId(sandboxId: string, promptId: string) {
  return hash(`${sandboxId}/${promptId}`, 32);
}

const prScore = (sandboxId: string, promptId: string, name: "pr_linked" | "pr_merged", value: boolean) => {
  const traceId = langfuseTurnTraceId(sandboxId, promptId);
  return {
    id: hash(`${traceId}:${name}`, 32),
    traceId,
    name,
    value: value ? 1 : 0,
    dataType: "BOOLEAN" as const,
  } satisfies LangfuseScorePayload;
};

export const langfusePrLinkedScore = (sandboxId: string, promptId: string, linked: boolean) =>
  prScore(sandboxId, promptId, "pr_linked", linked);

export const langfusePrMergedScore = (sandboxId: string, promptId: string, merged: boolean) =>
  prScore(sandboxId, promptId, "pr_merged", merged);

export function langfuseTurnScores(
  sandboxId: string,
  events: readonly AgentEvent[],
  context: LangfuseSandboxContext = {},
  marks: { contentWithheld?: string } = {},
) {
  const scores: LangfuseScorePayload[] = [];
  let turnIndex = 0;
  for (const end of events) {
    if (end.kind !== "prompt" || !isFinalPromptStatus(end.status) || !end.promptId) continue;
    const f = collectTurn(sandboxId, end, events, context, marks.contentWithheld);
    const add = (name: LangfuseScorePayload["name"], value: number, dataType: LangfuseScorePayload["dataType"]) =>
      scores.push({ id: hash(`${f.traceId}:${name}`, 32), traceId: f.traceId, name, value, dataType });
    add("turn_success", end.status === "finished" ? 1 : 0, "BOOLEAN");
    if (f.toolCount > 0) add("tool_error_rate", Number((f.toolErrorCount / f.toolCount).toFixed(4)), "NUMERIC");
    if (f.ttftMs !== undefined) add("ttft_ms", f.ttftMs, "NUMERIC");
    scores.push(langfusePrLinkedScore(sandboxId, f.promptId, Boolean(f.resolved.prUrl || f.resolved.prNumber)));
    const startup = turnIndex === 0 ? nonNeg(context.startupMs) : undefined;
    if (startup !== undefined) add("startup_ms", Math.round(startup), "NUMERIC");
    if (f.rateLimited) add("rate_limited", 1, "BOOLEAN");
    if (f.steered) add("steered", 1, "BOOLEAN");
    turnIndex++;
  }
  return scores;
}

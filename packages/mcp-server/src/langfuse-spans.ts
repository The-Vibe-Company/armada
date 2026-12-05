import { createHash } from "node:crypto";
import {
  type AgentEvent,
  isFinalPromptStatus,
  type ResourceProject,
  type SandboxPullRequest,
  type TaskOutcome,
  type ToolCall,
  type TurnTokenUsage,
  VERSION,
} from "@armada/core";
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
  name: "turn_success" | "tool_error_rate" | "ttft_ms" | "pr_linked";
  value: number;
  dataType: "BOOLEAN" | "NUMERIC";
}

type PromptEvent = Extract<AgentEvent, { kind: "prompt" }>;
type Scrubber = (value: unknown) => unknown;
type PrInfo = { prUrl?: string; prNumber?: number; prRepo?: string; prState?: "open" | "merged" | "closed" };
type Resolved = PrInfo &
  Partial<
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
      | "reasoningEffort",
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

function normalizeUsageDetails(rows: readonly TurnTokenUsage[], harness: string | undefined) {
  const sum = (key: (typeof DIMS)[number][0]) =>
    rows.length && rows.every((row) => typeof row[key] === "number")
      ? rows.reduce((s, row) => s + (row[key] as number), 0)
      : undefined;
  const rawInput = sum("inputTokens");
  const rawOutput = sum("outputTokens");
  const cached = sum("cachedTokens");
  const cacheWrite = sum("cacheWriteTokens");
  const reasoning = sum("reasoningTokens");
  const inputSubset = harness === "codex" ? (cached ?? 0) + (cacheWrite ?? 0) : 0;
  const outputSubset = harness && OUTPUT_INCLUDES_REASONING.has(harness) ? (reasoning ?? 0) : 0;
  const input = rawInput !== undefined && rawInput >= inputSubset ? rawInput - inputSubset : undefined;
  const output = rawOutput !== undefined && rawOutput >= outputSubset ? rawOutput - outputSubset : undefined;
  const out: Record<string, number> = {};
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cached !== undefined) out.cache_read_input_tokens = cached;
  if (cacheWrite !== undefined) out.cache_creation_input_tokens = cacheWrite;
  if (reasoning !== undefined) out.reasoning = reasoning;
  return out;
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
  type ToolEntry = { spanKey: string; first: number; last: number; tool: ToolCall };
  const tools: ToolEntry[] = [];
  const activeTools = new Map<string, ToolEntry>();
  const toolOccurrences = new Map<string, number>();
  let firstAt: number | undefined;
  let msgModel: string | undefined;
  for (const e of history) {
    if (e.kind !== "message") continue;
    if (!e.retracted && e.responseKind !== "tool_result") {
      msgModel ??= realModel(e.model);
      if (e.text.length > 0 || e.tools.length === 0) {
        const id = e.messageId ?? e.id;
        const next = e.textMode === "delta" ? (messages.get(id) ?? "") + e.text : e.text;
        if (next.length > 0 || messages.has(id)) messages.set(id, next);
        if (e.text.length > 0 && e.at > 0 && (firstAt === undefined || e.at < firstAt)) firstAt = e.at;
      }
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
        { ...traceAttrs, ...Object.fromEntries(Object.entries(obs).map(([k, v]) => [`langfuse.observation.${k}`, v])) },
        tags,
      ),
    });

    const turnErr = end.status !== "finished";
    const turnErrorCode = end.status === "failed" ? "turn_failed" : `turn_${end.status}`;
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
          "metadata.timing_incomplete": f.timingComplete ? undefined : true,
          "metadata.history_unavailable": marks.historyUnavailable || undefined,
          "metadata.content_withheld": marks.contentWithheld,
          "metadata.failure_reason": exportFull ? end.reason : end.status === "failed" ? "turn_failed" : undefined,
          "metadata.input_truncated": rootIn?.truncated ? true : undefined,
          "metadata.output_truncated": rootOut?.truncated ? true : undefined,
        },
        turnStatusMessage,
      ),
    );
    for (const [idx, g] of groups.entries()) {
      const usageDetails = normalizeUsageDetails(g.rows, r.harness);
      const costs = g.rows.map((row) => row.pricing?.usd);
      const costDetails =
        costs.length && costs.every((c) => c != null && Number.isFinite(Number(c)))
          ? { total: costs.reduce((s, c) => s + Number(c), 0) }
          : undefined;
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
            "model.name": trusted ? g.model : undefined,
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
    for (const t of f.tools) {
      const toolIn = exportFull ? boundedScrub(t.tool.input, TOOL_MAX) : undefined;
      const toolOut = exportFull ? boundedScrub(t.tool.result?.output, TOOL_MAX) : undefined;
      const toolErr = Boolean(t.tool.result?.isError);
      const toolStatusMessage = toolErr
        ? exportFull
          ? formatStatusMessage(extractErrorDetail(t.tool.result?.output), "tool_error")
          : "tool_error"
        : undefined;
      spans.push(
        mk(
          hash(`${f.turnKey}/${t.spanKey}`, 16),
          f.rootSpanId,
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

export function langfusePrLinkedScore(sandboxId: string, promptId: string, linked: boolean) {
  const traceId = langfuseTurnTraceId(sandboxId, promptId);
  return {
    id: hash(`${traceId}:pr_linked`, 32),
    traceId,
    name: "pr_linked" as const,
    value: linked ? 1 : 0,
    dataType: "BOOLEAN" as const,
  } satisfies LangfuseScorePayload;
}

export function langfuseTurnScores(
  sandboxId: string,
  events: readonly AgentEvent[],
  context: LangfuseSandboxContext = {},
  marks: { contentWithheld?: string } = {},
) {
  const scores: LangfuseScorePayload[] = [];
  for (const end of events) {
    if (end.kind !== "prompt" || !isFinalPromptStatus(end.status) || !end.promptId) continue;
    const f = collectTurn(sandboxId, end, events, context, marks.contentWithheld);
    const add = (name: LangfuseScorePayload["name"], value: number, dataType: LangfuseScorePayload["dataType"]) =>
      scores.push({ id: hash(`${f.traceId}:${name}`, 32), traceId: f.traceId, name, value, dataType });
    add("turn_success", end.status === "finished" ? 1 : 0, "BOOLEAN");
    if (f.toolCount > 0) add("tool_error_rate", Number((f.toolErrorCount / f.toolCount).toFixed(4)), "NUMERIC");
    if (f.ttftMs !== undefined) add("ttft_ms", f.ttftMs, "NUMERIC");
    scores.push(langfusePrLinkedScore(sandboxId, f.promptId, Boolean(f.resolved.prUrl || f.resolved.prNumber)));
  }
  return scores;
}

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type PlanLimit, planLimitData } from "@armada/core";

const API = "https://cloudcode-pa.googleapis.com/v1internal:";
const USER_AGENT = "antigravity/acp/1.3.0";
const LOAD_BODY = '{"metadata":{"ideType":"ANTIGRAVITY","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"}}';
const MAX_TOKEN = 32 * 1024;
const MAX_UNIX_SEC = 253_402_300_799;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const QUOTA_RE =
  /\b(?:RESOURCE_EXHAUSTED|usage_limit_exceeded|usageLimitExceeded|sessionBudgetExceeded|quota\s+exceeded|quota\s+exhausted)\b/i;
const RATE_RE = /\b(?:rate_limited|rateLimitExceeded|rate[\s_-]?limit(?:ed)?)\b|(?<![-\d])429\b/i;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function classify(s: string) {
  if (QUOTA_RE.test(s)) return "usage_limit_exceeded" as const;
  if (RATE_RE.test(s)) return "rate_limited" as const;
  return null;
}

export type QuotaFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

export function readAntigravityAccessToken(tokenDir: string) {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
    fd = openSync(join(tokenDir, "antigravity-oauth-token"), flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_TOKEN) return null;
    const buf = Buffer.allocUnsafe(MAX_TOKEN + 1);
    let off = 0;
    while (off <= MAX_TOKEN) {
      const n = readSync(fd, buf, off, buf.length - off, null);
      if (n <= 0) break;
      off += n;
    }
    if (off > MAX_TOKEN) return null;
    const parsed: unknown = JSON.parse(buf.subarray(0, off).toString("utf8"));
    const t = isObj(parsed) && isObj(parsed.token) ? parsed.token.access_token : undefined;
    return typeof t === "string" && t && t.length <= 8192 && !/[\s\p{Cc}\p{Cs}]/u.test(t) ? t : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
}

type SanitizedBucket = {
  modelId: string;
  label?: string;
  remainingFraction: number;
  resetTime?: string;
  tokenType?: string;
};

function sanitizeBucket(raw: unknown, idKey: "modelId" | "bucketId") {
  if (!isObj(raw)) return null;
  const modelId = typeof raw[idKey] === "string" ? raw[idKey].trim() : "";
  const f = raw.remainingFraction;
  if (!modelId || modelId.length > 256 || typeof f !== "number" || !Number.isFinite(f) || f < 0 || f > 1) return null;
  const rt = typeof raw.resetTime === "string" ? raw.resetTime.trim() : "";
  const rawType = idKey === "bucketId" ? raw.window : raw.tokenType;
  const tt = typeof rawType === "string" ? rawType.trim() : "";
  const rawLabel = idKey === "bucketId" ? raw.displayName : raw.label;
  const lb = typeof rawLabel === "string" ? rawLabel.trim() : "";
  return {
    modelId,
    ...(lb && lb.length <= 120 ? { label: lb } : {}),
    remainingFraction: f,
    ...(rt && rt.length <= 64 && Number.isFinite(Date.parse(rt)) ? { resetTime: rt } : {}),
    ...(tt && tt.length <= 64 ? { tokenType: tt } : {}),
  } satisfies SanitizedBucket;
}

function parseSummaryBuckets(body: unknown) {
  if (!isObj(body) || !Array.isArray(body.groups)) return null;
  const buckets: SanitizedBucket[] = [];
  for (let g = 0; g < Math.min(body.groups.length, 32) && buckets.length < 64; g++) {
    const group = body.groups[g];
    if (!isObj(group) || !Array.isArray(group.buckets)) continue;
    for (let i = 0; i < Math.min(group.buckets.length, 64) && buckets.length < 64; i++) {
      const item = sanitizeBucket(group.buckets[i], "bucketId");
      if (item) buckets.push(item);
    }
  }
  return buckets.length ? { buckets } : null;
}

function parseBuckets(body: unknown) {
  if (!isObj(body) || !Array.isArray(body.buckets)) return null;
  const buckets: SanitizedBucket[] = [];
  for (let i = 0; i < Math.min(body.buckets.length, 256) && buckets.length < 64; i++) {
    const item = sanitizeBucket(body.buckets[i], "modelId");
    if (item) buckets.push(item);
  }
  return buckets.length ? { buckets } : null;
}

export function createAntigravityQuotaProbe(options: {
  tokenDir: string;
  fetch?: QuotaFetch | undefined;
  now?: (() => number) | undefined;
  minIntervalMs?: number | undefined;
  timeoutMs?: number | undefined;
  onAccessToken?: ((token: string) => void) | undefined;
}) {
  const fetcher: QuotaFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const minIntervalMs = options.minIntervalMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let lastProbeAt: number | null = null;
  let projectResolved = false;
  let project: string | undefined;

  return async function probe(probeOptions?: { force?: boolean }) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const startedAt = now();
      if (!probeOptions?.force && lastProbeAt !== null && startedAt - lastProbeAt < minIntervalMs) return null;
      const token = readAntigravityAccessToken(options.tokenDir);
      if (!token) return null;
      lastProbeAt = startedAt;
      try {
        options.onAccessToken?.(token);
      } catch {}
      const ac = new AbortController();
      const timedOut = new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          ac.abort();
          rej(new Error("timeout"));
        }, timeoutMs);
      });
      timedOut.catch(() => {});
      const post = async (endpoint: string, body: string) => {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        };
        const res = await Promise.race([
          fetcher(`${API}${endpoint}`, { method: "POST", headers, body, signal: ac.signal }),
          timedOut,
        ]);
        if (!res.ok) return null;
        const text = await Promise.race([res.text(), timedOut]);
        return Buffer.byteLength(text) > 256 * 1024 ? null : (JSON.parse(text) as unknown);
      };
      if (!projectResolved) {
        const loaded = await post("loadCodeAssist", LOAD_BODY).catch(() => null);
        if (ac.signal.aborted) return null;
        if (loaded !== null) {
          projectResolved = true;
          const raw = isObj(loaded) ? loaded.cloudaicompanionProject : undefined;
          let id = "";
          if (typeof raw === "string") id = raw;
          else if (isObj(raw) && typeof raw.id === "string") id = raw.id;
          if (id.trim()) project = id.trim();
        }
      }
      const body = JSON.stringify(project ? { project } : {});
      const summary = parseSummaryBuckets(await post("retrieveUserQuotaSummary", body));
      if (summary) return summary;
      return parseBuckets(await post("retrieveUserQuota", body));
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

function parseTsMs(v: unknown) {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v < 1e12 ? v * 1000 : v;
  const s = typeof v === "string" ? v.trim() : "";
  const ms = ISO_TS.test(s) ? Date.parse(s) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function parseDelayMs(v: unknown) {
  let ms: number | undefined;
  if (typeof v === "number") {
    ms = v * 1000;
  } else if (typeof v === "string") {
    const s = v.trim();
    const m = /^(\d+(?:\.\d+)?)ms$/i.exec(s);
    const d = !m && s ? /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(s) : null;
    if (m) ms = Number(m[1]);
    else if (d && (d[1] || d[2] || d[3]))
      ms = (Number(d[1] ?? 0) * 3600 + Number(d[2] ?? 0) * 60 + Number(d[3] ?? 0)) * 1000;
  } else if (isObj(v)) {
    const secOk = typeof v.seconds === "number" || (typeof v.seconds === "string" && v.seconds.trim().length > 0);
    const nsOk =
      v.nanos === undefined ||
      typeof v.nanos === "number" ||
      (typeof v.nanos === "string" && v.nanos.trim().length > 0);
    if (secOk && nsOk) {
      const [sec, ns] = [Number(v.seconds), v.nanos === undefined ? 0 : Number(v.nanos)];
      if (Number.isFinite(sec) && sec >= 0 && Number.isFinite(ns) && ns >= 0 && ns < 1e9) ms = sec * 1000 + ns / 1e6;
    }
  }
  return ms !== undefined && Number.isFinite(ms) && ms > 0 && ms <= 365 * 86_400_000 ? ms : undefined;
}

export function extractQuotaExhaustion(
  error: unknown,
  buckets?: readonly { modelId: string; remainingFraction: number; resetTime?: string }[],
  nowMs?: number,
) {
  let detected: PlanLimit["code"] | null = null;
  let explicitMs: number | undefined;
  let delayMs: number | undefined;
  const merge = (c: PlanLimit["code"] | null) => {
    if (c && (c === "usage_limit_exceeded" || !detected)) detected = c;
  };
  if (typeof error === "string") merge(classify(error));
  else if (error !== null && typeof error === "object") {
    const seen = new Set<object>();
    const queue = [{ value: error as object, depth: 0 }];
    while (queue.length && seen.size < 64) {
      const { value, depth } = queue.shift()!;
      if (seen.has(value)) continue;
      seen.add(value);
      const n = value as Record<string, unknown>;
      for (const k of ["code", "status", "type", "name", "reason", "errorCode", "message", "errorMessage"]) {
        const v = n[k];
        if (v === 429) merge("rate_limited");
        else if (typeof v === "string") merge(classify(v));
      }
      for (const k of ["resetsAt", "resetTime", "quotaResetTimeStamp"]) explicitMs ??= parseTsMs(n[k]);
      for (const k of ["retryDelay", "quotaResetDelay"]) delayMs ??= parseDelayMs(n[k]);
      if (depth >= 4) continue;
      for (const ch of [n.data, n.error, n.metadata, ...(Array.isArray(n.details) ? n.details : [n.details])])
        if (typeof ch === "string") merge(classify(ch));
        else if (isObj(ch)) queue.push({ value: ch, depth: depth + 1 });
    }
  }
  if (!detected) return null;
  const now = nowMs ?? Date.now();
  let resetMs = explicitMs ?? (delayMs !== undefined ? now + delayMs : undefined);
  if (resetMs === undefined && buckets)
    for (const b of buckets) {
      const ts = b.remainingFraction === 0 && b.resetTime ? parseTsMs(b.resetTime) : undefined;
      if (ts !== undefined && ts > now && (resetMs === undefined || ts < resetMs)) resetMs = ts;
    }
  const sec = resetMs !== undefined && Number.isFinite(resetMs) ? Math.ceil(resetMs / 1000) : undefined;
  const resetsAt =
    sec !== undefined && sec >= 0 && sec <= MAX_UNIX_SEC ? new Date(sec * 1000).toISOString() : undefined;
  return planLimitData({ code: detected, ...(resetsAt ? { resetsAt } : {}) }) ?? null;
}

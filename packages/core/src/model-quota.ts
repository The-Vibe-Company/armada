import { isRecord } from "./record.ts";

export interface QuotaWindow {
  id: string;
  label: string;
  kind: string;
  usedPercent: number | null;
  resetsAt: string | null;
  windowDurationMins?: number;
  observedAt?: string;
  sourceId?: string | null;
  group?: string;
  severity?: string;
  active?: boolean;
  model?: string;
  surface?: string;
}

export interface NativeCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface UsageBucket {
  sourceId: string | null;
  label: string;
  windows: QuotaWindow[];
  credits?: NativeCredits;
  creditsObservedAt?: string;
}

export interface ExtraUsage {
  enabled: boolean;
  currency: string | null;
  usedMinor: number | null;
  limitMinor: number | null;
  used: number | null;
  limit: number | null;
}

export type AccountQuotaSource =
  | "claude_rate_limit"
  | "claude_usage_report"
  | "codex_rate_limits"
  | "antigravity_quota"
  | "zai_quota";

export interface AccountQuotaPayload {
  windows: QuotaWindow[];
  buckets?: UsageBucket[];
  compatibility?: UsageBucket;
  credits?: NativeCredits;
  creditsObservedAt?: string;
  creditsSourceId?: string | null;
  compatibilitySourceId?: string | null;
  extraUsage?: ExtraUsage;
  unavailable?: boolean;
}

export type AccountQuotaSnapshot = AccountQuotaPayload & {
  source: AccountQuotaSource;
  observedAt: string;
};

const MAX_ANTIGRAVITY_BUCKETS = 64;
const MAX_DATE_MS = 8.64e15;
const EPOCH_MS_THRESHOLD = 1e12;

const CLAUDE_RATE_LIMIT_META = new Map<string, readonly [label: string, windowDurationMins?: number, model?: string]>([
  ["five_hour", ["5h limit", 300]],
  ["seven_day", ["7d limit", 10080]],
  ["seven_day_sonnet", ["7d · Sonnet", 10080, "Sonnet"]],
  ["seven_day_opus", ["7d · Opus", 10080, "Opus"]],
  ["seven_day_overage_included", ["7d · Extra", 10080]],
  ["overage", ["Extra usage"]],
]);

function parseTimestamp(value: unknown) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    const ms = value < EPOCH_MS_THRESHOLD ? value * 1000 : value;
    return Number.isFinite(ms) && ms <= MAX_DATE_MS ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const ms = trimmed ? Date.parse(trimmed) : Number.NaN;
    return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : null;
  }
  return null;
}

const CLAUDE_SEVERITY = new Map<unknown, "normal" | "warning" | "rejected">([
  ["allowed", "normal"],
  ["allowed_warning", "warning"],
  ["rejected", "rejected"],
]);

function parseClaudeUtilization(value: unknown, rejected: boolean) {
  if (value === undefined || value === null) return rejected ? 100 : null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value <= 1 ? Math.round(value * 1000) / 10 : Math.round(value * 10) / 10;
}

function claudeWindowMeta(rateLimitType: unknown, hasMetric: boolean) {
  const raw = typeof rateLimitType === "string" ? rateLimitType.trim() : "";
  if (raw) {
    const known = CLAUDE_RATE_LIMIT_META.get(raw);
    if (!known) return { id: raw.slice(0, 60), label: raw.slice(0, 60), kind: raw.slice(0, 80) };
    const [label, windowDurationMins, model] = known;
    return {
      id: raw,
      label,
      kind: raw,
      ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }
  return hasMetric ? { id: "plan", label: "Plan limit", kind: "plan" } : null;
}

function claudeWindowRank(id: string) {
  if (id === "five_hour") return 0;
  if (id === "seven_day") return 1;
  return id.startsWith("seven_day_") ? 2 : 3;
}

function compareClaudeWindows(left: QuotaWindow, right: QuotaWindow) {
  const diff = claudeWindowRank(left.id) - claudeWindowRank(right.id);
  if (diff !== 0) return diff;
  if (left.id < right.id) return -1;
  return left.id > right.id ? 1 : 0;
}

function mergeExtraUsage(previous: ExtraUsage | undefined, info: Record<string, unknown>) {
  if (
    previous &&
    [previous.currency, previous.usedMinor, previous.limitMinor, previous.used, previous.limit].some((v) => v !== null)
  ) {
    return previous;
  }
  let enabled: boolean | undefined;
  if (typeof info.overageEnabled === "boolean") enabled = info.overageEnabled;
  else if (typeof info.isUsingOverage === "boolean") enabled = info.isUsingOverage;
  if (enabled === undefined) return previous;
  return { enabled, currency: null, usedMinor: null, limitMinor: null, used: null, limit: null } satisfies ExtraUsage;
}

export function mergeClaudeRateLimitEvent(
  previous: AccountQuotaPayload | null | undefined,
  data: unknown,
  observedAt: string,
) {
  if (!isRecord(data)) return null;
  const info = isRecord(data.rate_limit_info) ? data.rate_limit_info : data;
  const severity = CLAUDE_SEVERITY.get(info.status);
  if (severity === undefined) return null;

  const usedPercent = parseClaudeUtilization(info.utilization, severity === "rejected");
  const resetsAt = parseTimestamp(info.resetsAt);
  const meta = claudeWindowMeta(info.rateLimitType, usedPercent !== null || resetsAt !== null);
  const hasOverageFlag = typeof info.overageEnabled === "boolean" || typeof info.isUsingOverage === "boolean";
  if (meta === null && !hasOverageFlag) return null;

  const merged = new Map<string, QuotaWindow>((previous?.windows ?? []).map((w) => [w.id, w]));
  if (meta !== null) {
    const prev = merged.get(meta.id);
    const observedMs = Date.parse(observedAt);
    const preservePreviousUsed =
      usedPercent === null &&
      prev !== undefined &&
      prev.usedPercent !== null &&
      Number.isFinite(prev.usedPercent) &&
      (resetsAt !== null
        ? prev.resetsAt === resetsAt
        : prev.resetsAt === null || !Number.isFinite(observedMs) || !isExpiredWindow(prev, observedMs));
    merged.set(meta.id, {
      ...meta,
      usedPercent: preservePreviousUsed ? prev.usedPercent : usedPercent,
      resetsAt: resetsAt ?? (preservePreviousUsed ? prev.resetsAt : null),
      observedAt,
      severity,
    });
  }
  const extraUsage = mergeExtraUsage(previous?.extraUsage, info);
  const payload: AccountQuotaPayload = {
    windows: [...merged.values()].sort(compareClaudeWindows),
    ...(extraUsage ? { extraUsage } : {}),
  };
  return payload;
}

type AntigravityBucket = {
  modelId: string;
  usedPercent: number | null;
  resetsAt: string | null;
  windowKind: "five_hour" | "seven_day" | null;
};

function antigravityWindowKind(modelId: string, tokenType: string) {
  const lowerType = tokenType.toLowerCase();
  if (lowerType === "5h" || /-5h$/i.test(modelId)) return "five_hour" as const;
  if (lowerType === "weekly" || /-weekly$/i.test(modelId)) return "seven_day" as const;
  return null;
}

function pickWorstBucket(pool: readonly AntigravityBucket[]) {
  const finitePool = pool.filter((bucket): bucket is AntigravityBucket & { usedPercent: number } =>
    isFinitePercent(bucket.usedPercent),
  );
  if (finitePool.length === 0) return pool[0]!;
  let chosen = finitePool[0]!;
  for (const candidate of finitePool.slice(1)) {
    if (candidate.usedPercent > chosen.usedPercent) {
      chosen = candidate;
    } else if (
      candidate.usedPercent === chosen.usedPercent &&
      candidate.resetsAt !== null &&
      (chosen.resetsAt === null || Date.parse(candidate.resetsAt) < Date.parse(chosen.resetsAt))
    ) {
      chosen = candidate;
    }
  }
  return chosen;
}

export function parseAntigravityQuotaEvent(data: unknown, observedAt: string, previous?: AccountQuotaPayload | null) {
  if (!isRecord(data) || !Array.isArray(data.buckets)) return null;
  const parsed: AntigravityBucket[] = [];
  for (const raw of data.buckets.slice(0, MAX_ANTIGRAVITY_BUCKETS)) {
    if (!isRecord(raw)) continue;
    const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
    if (!modelId) continue;
    const frac = raw.remainingFraction;
    const usedPercent =
      typeof frac === "number" && Number.isFinite(frac) && frac >= 0 && frac <= 1
        ? Math.round((1 - frac) * 1000) / 10
        : null;
    const tokenType = typeof raw.tokenType === "string" ? raw.tokenType.trim() : "";
    parsed.push({
      modelId,
      usedPercent,
      resetsAt: parseTimestamp(raw.resetTime),
      windowKind: antigravityWindowKind(modelId, tokenType),
    });
  }
  if (parsed.length === 0) return null;
  const gemini = parsed.filter((bucket) => /^gemini-/i.test(bucket.modelId));
  const nonAuxiliary = parsed.filter((bucket) => !/^(?:3p-|claude-|tab_)/i.test(bucket.modelId));
  let pool = parsed;
  if (gemini.length > 0) pool = gemini;
  else if (nonAuxiliary.length > 0) pool = nonAuxiliary;

  const prevFiveHour = previous?.windows.find((w) => w.id === "five_hour");
  const prevSevenDay = previous?.windows.find((w) => w.id === "seven_day");
  const fiveHour = pool.filter((bucket) => bucket.windowKind === "five_hour");
  const sevenDay = pool.filter((bucket) => bucket.windowKind === "seven_day");
  if (fiveHour.length > 0 || sevenDay.length > 0) {
    const windows: QuotaWindow[] = [];
    if (fiveHour.length > 0) {
      const chosen = pickWorstBucket(fiveHour);
      windows.push({
        id: "five_hour",
        label: "5h limit",
        kind: "five_hour",
        windowDurationMins: 300,
        usedPercent: chosen.usedPercent,
        resetsAt: chosen.resetsAt,
        observedAt,
      });
    } else if (prevFiveHour) {
      windows.push(prevFiveHour);
    }
    if (sevenDay.length > 0) {
      const chosen = pickWorstBucket(sevenDay);
      windows.push({
        id: "seven_day",
        label: "7d limit",
        kind: "seven_day",
        windowDurationMins: 10080,
        usedPercent: chosen.usedPercent,
        resetsAt: chosen.resetsAt,
        observedAt,
      });
    } else if (prevSevenDay) {
      windows.push(prevSevenDay);
    }
    return { windows } satisfies AccountQuotaPayload;
  }

  const chosen = pickWorstBucket(pool);
  if (prevSevenDay) {
    return {
      windows: [
        {
          id: "five_hour",
          label: "5h limit",
          kind: "five_hour",
          windowDurationMins: 300,
          usedPercent: chosen.usedPercent,
          resetsAt: chosen.resetsAt,
          observedAt,
        },
        prevSevenDay,
      ],
    } satisfies AccountQuotaPayload;
  }
  const payload: AccountQuotaPayload = {
    windows: [
      {
        id: "primary",
        label: "Plan limit",
        kind: "primary",
        usedPercent: chosen.usedPercent,
        resetsAt: chosen.resetsAt,
        observedAt,
      },
    ],
  };
  return payload;
}

function isFinitePercent(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isExpiredWindow(window: QuotaWindow, nowMs: number) {
  if (window.resetsAt === null) return false;
  const resetMs = Date.parse(window.resetsAt);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

function primaryWindowRank(window: QuotaWindow) {
  if (window.id === "five_hour" || window.id === "primary") return 0;
  if (window.id === "seven_day" || window.id === "secondary") return 1;
  if (window.kind === "five_hour" || window.kind === "primary") return 2;
  if (window.kind === "seven_day" || window.kind === "secondary") return 3;
  return 4;
}

function preferNonExpired(windows: QuotaWindow[], nowMs: number) {
  const fresh = windows.filter((window) => !isExpiredWindow(window, nowMs));
  return fresh.length > 0 ? fresh : windows;
}

function selectCandidatePool(windows: readonly QuotaWindow[], nowMs: number) {
  const activeFinite = windows.filter((window) => window.active !== false && isFinitePercent(window.usedPercent));
  if (activeFinite.length > 0) return preferNonExpired(activeFinite, nowMs);
  const active = windows.filter((window) => window.active !== false);
  if (active.length > 0) return preferNonExpired(active, nowMs);
  const finite = windows.filter((window) => isFinitePercent(window.usedPercent));
  return preferNonExpired(finite.length > 0 ? finite : [...windows], nowMs);
}

export const LOW_QUOTA_USED_PERCENT_THRESHOLD = 90;

function resetTimeMs(resetsAt: string | null | undefined) {
  if (typeof resetsAt !== "string") return Number.POSITIVE_INFINITY;
  const ms = Date.parse(resetsAt);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function formatPercent(value: number) {
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export function selectPrimaryQuotaWindows(windows: readonly QuotaWindow[], nowMs: number, limit = 2) {
  if (Number.isNaN(limit) || limit <= 0 || windows.length === 0) return [] as QuotaWindow[];
  return [...selectCandidatePool(windows, nowMs)]
    .sort((left, right) => {
      const rankDiff = primaryWindowRank(left) - primaryWindowRank(right);
      if (rankDiff !== 0) return rankDiff;
      const leftPercent = isFinitePercent(left.usedPercent) ? left.usedPercent : -1;
      const rightPercent = isFinitePercent(right.usedPercent) ? right.usedPercent : -1;
      return rightPercent - leftPercent;
    })
    .slice(0, limit);
}

export function findLowQuotaBlockingWindow(
  windows: readonly QuotaWindow[] | null | undefined,
  nowMs: number,
  thresholdPercent = LOW_QUOTA_USED_PERCENT_THRESHOLD,
) {
  if (!windows || windows.length === 0) return null;
  const fresh = windows.filter(
    (window) =>
      isRecord(window) &&
      window.active !== false &&
      isFinitePercent(window.usedPercent) &&
      !isExpiredWindow(window, nowMs),
  );
  if (fresh.length === 0) return null;
  let worst: QuotaWindow | null = null;
  let worstPercent = -1;
  for (const candidate of selectPrimaryQuotaWindows(fresh, nowMs, 2)) {
    if (!isFinitePercent(candidate.usedPercent) || candidate.usedPercent < thresholdPercent) continue;
    if (
      !worst ||
      candidate.usedPercent > worstPercent ||
      (candidate.usedPercent === worstPercent && resetTimeMs(candidate.resetsAt) < resetTimeMs(worst.resetsAt))
    ) {
      worst = candidate;
      worstPercent = candidate.usedPercent;
    }
  }
  return worst;
}

export function formatLowQuotaLaunchRefusal(
  accountName: string | null | undefined,
  window: Pick<QuotaWindow, "label" | "usedPercent" | "resetsAt">,
) {
  const name = (typeof accountName === "string" ? accountName.trim() : "") || "Selected account";
  const label = (typeof window.label === "string" ? window.label.trim() : "") || "quota";
  const resetNote = typeof window.resetsAt === "string" && window.resetsAt ? `, resets at ${window.resetsAt}` : "";
  const metric = isFinitePercent(window.usedPercent)
    ? `${formatPercent(Math.max(0, 100 - window.usedPercent))} quota remaining on ${label} (${formatPercent(window.usedPercent)} used${resetNote})`
    : `10% or less quota remaining on ${label}${resetNote}`;
  return `Account ${name} has ${metric}. New sandbox launches are blocked at or below 10% remaining so running sandboxes can finish cleanly; wait for the reset, choose another account, or pass --force (API: force: true) to launch anyway.`;
}

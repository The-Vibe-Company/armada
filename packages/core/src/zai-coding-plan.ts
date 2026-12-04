import type { AccountQuotaPayload, QuotaWindow } from "./model-quota.ts";
import { parseConnectionModels } from "./opencode-endpoint.ts";
import { isRecord } from "./record.ts";
import { VaultError } from "./vault-error.ts";

export const ZAI_MODEL_IDS = ["glm-5", "glm-4.7", "glm-4.6", "glm-4.5", "glm-4.5-air"] as const;
export type ZaiModelId = (typeof ZAI_MODEL_IDS)[number];

export const ZAI_ENDPOINTS = {
  claude: { version: 1, baseUrl: "https://api.z.ai/api/anthropic", auth: "bearer" as const },
  opencode: { version: 1, baseUrl: "https://api.z.ai/api/coding/paas/v4" },
  quotaUrl: "https://api.z.ai/api/monitor/usage/quota/limit",
} as const;

export interface ZaiAccount {
  apiKey: string;
  models: string[];
}

const MAX_ZAI_KEY_LENGTH = 8192;
const MAX_QUOTA_LIMITS = 64;
const MAX_DATE_MS = 8.64e15;
const EPOCH_MS_THRESHOLD = 1e12;
const ZAI_WINDOWS = {
  five_hour: { id: "five_hour", label: "5h limit", kind: "five_hour", windowDurationMins: 300 },
  seven_day: { id: "seven_day", label: "7d limit", kind: "seven_day", windowDurationMins: 10080 },
} as const;

function parseZaiApiKey(raw: string) {
  const key = raw.trim();
  if (!key) throw new VaultError("invalid", "The value is empty.");
  if (key.length > MAX_ZAI_KEY_LENGTH) throw new VaultError("invalid", "That value is too long to be a key.");
  if (/\s/.test(key)) throw new VaultError("invalid", "A key has no spaces or line breaks. Check what you pasted.");
  return key;
}

export function parseZaiAccount(value: string) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{"))
    return { apiKey: parseZaiApiKey(trimmed), models: [...ZAI_MODEL_IDS] } satisfies ZaiAccount;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) throw Error();
    const { apiKey, models, ...extra } = parsed;
    if (Object.keys(extra).length || typeof apiKey !== "string" || apiKey.trimStart().startsWith("{")) throw Error();
    return { apiKey: parseZaiApiKey(apiKey), models: parseConnectionModels(models) } satisfies ZaiAccount;
  } catch {
    throw new VaultError("invalid", "A Z.ai Coding Plan connection requires an API key and 1–32 exact model IDs.");
  }
}

function parseResetTime(value: unknown) {
  const ms =
    typeof value === "number"
      ? value > 0 && Number.isFinite(value)
        ? value < EPOCH_MS_THRESHOLD
          ? value * 1000
          : value
        : Number.NaN
      : typeof value === "string" && value.trim()
        ? Date.parse(value.trim())
        : Number.NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : null;
}

function shouldReplace(cur: QuotaWindow | undefined, next: QuotaWindow) {
  if (!cur) return true;
  if ((next.usedPercent ?? -1) !== (cur.usedPercent ?? -1)) return (next.usedPercent ?? -1) > (cur.usedPercent ?? -1);
  return next.resetsAt !== null && (cur.resetsAt === null || Date.parse(next.resetsAt) < Date.parse(cur.resetsAt));
}

export function parseZaiQuotaResponse(data: unknown, observedAt: string) {
  if (!isRecord(data) || (data.code !== undefined && data.code !== 200) || data.success === false) return null;
  const raw =
    isRecord(data.data) && Array.isArray(data.data.limits)
      ? data.data.limits
      : Array.isArray(data.limits)
        ? data.limits
        : null;
  if (!raw) return null;
  const picked: Partial<Record<keyof typeof ZAI_WINDOWS, QuotaWindow>> = {};
  for (const item of raw.slice(0, MAX_QUOTA_LIMITS)) {
    if (!isRecord(item) || item.type !== "TOKENS_LIMIT") continue;
    if (typeof item.percentage !== "number" || !Number.isFinite(item.percentage)) continue;
    const key =
      item.unit === 3 || (item.unit === undefined && item.number === 5)
        ? "five_hour"
        : item.unit === 6
          ? "seven_day"
          : null;
    if (!key) continue;
    const win: QuotaWindow = {
      ...ZAI_WINDOWS[key],
      usedPercent: Math.round(Math.min(100, Math.max(0, item.percentage)) * 10) / 10,
      resetsAt: parseResetTime(item.nextResetTime),
      observedAt,
    };
    if (shouldReplace(picked[key], win)) picked[key] = win;
  }
  const windows = (["five_hour", "seven_day"] as const).flatMap((k) => (picked[k] ? [picked[k]] : []));
  return windows.length > 0 ? ({ windows } satisfies AccountQuotaPayload) : null;
}

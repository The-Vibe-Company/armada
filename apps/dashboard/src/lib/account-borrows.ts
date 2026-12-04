import { isRecord } from "@armada/core";
import {
  borrowRemainingPercent,
  CREDIT_BORROW_WINDOWS,
  type CreditBorrowRecord,
  type CreditBorrowStatus,
  type CreditBorrowWindowId,
  type TeamSubscriptionSummary,
} from "@armada/core/account-borrows";
import { creditBorrowList, teamSubscriptionsList } from "@armada/core/contract";
import type { QuotaWindow } from "@armada/core/model-quota";
import type { ControlError } from "./control.ts";
import type { Tone } from "./status-tone.ts";

export const CREDIT_REQUEST_QUERY_PARAM = "creditRequest";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BorrowedAccountMeta = {
  grantId: string;
  lenderEmail: string | null;
  windowId: CreditBorrowWindowId;
  grantedPercent: number;
  usedPercent: number;
  expiresAt: string;
};
export type TeamSubscription = Omit<TeamSubscriptionSummary, "quota"> & {
  quota: { source: string; observedAt: string; windows: QuotaWindow[] } | null;
};
export type CreditBorrowsData = { incoming: CreditBorrowRecord[]; outgoing: CreditBorrowRecord[] };
export type BorrowLoadState<T> =
  | ({ state: "ready"; orgId: string } & T)
  | { state: "no-org" | "not-configured" | "unsupported" }
  | { state: "error"; message: string };
const WINDOW_LABELS: Record<CreditBorrowWindowId, string> = {
  five_hour: "5h window",
  seven_day: "7d window",
  primary: "Primary window",
  secondary: "Secondary window",
};
const STATUS_BADGES: Record<CreditBorrowStatus, { label: string; tone: Tone; active: boolean }> = {
  pending: { label: "Pending", tone: "warning", active: false },
  approved: { label: "Active", tone: "success", active: true },
  declined: { label: "Declined", tone: "neutral", active: false },
  exhausted: { label: "Exhausted", tone: "destructive", active: false },
  revoked: { label: "Revoked", tone: "destructive", active: false },
  expired: { label: "Expired", tone: "neutral", active: false },
};
const isIso = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function sanitizeQuota(
  quota: { source: string; observedAt: string; windows: readonly Record<string, unknown>[] } | null,
) {
  if (!quota || !isIso(quota.observedAt)) return null;
  const windows = quota.windows.map(
    (raw) =>
      ({
        id: String(raw.id),
        label: String(raw.label),
        kind: String(raw.kind),
        usedPercent: isNum(raw.usedPercent) ? Math.min(100, Math.max(0, raw.usedPercent)) : null,
        resetsAt: isIso(raw.resetsAt) ? raw.resetsAt : null,
        ...(typeof raw.active === "boolean" ? { active: raw.active } : {}),
      }) satisfies QuotaWindow,
  );
  return { source: quota.source, observedAt: quota.observedAt, windows };
}

export function parseBorrowedAccountMeta(value: unknown) {
  if (!isRecord(value)) return null;
  const { grantId, lenderEmail, windowId, grantedPercent, usedPercent, expiresAt } = value;
  const validWindow = typeof windowId === "string" && (CREDIT_BORROW_WINDOWS as readonly string[]).includes(windowId);
  if (typeof grantId !== "string" || !UUID_PATTERN.test(grantId) || !validWindow || !isIso(expiresAt)) return null;
  if (lenderEmail !== null && typeof lenderEmail !== "string") return null;
  if (!isNum(grantedPercent) || grantedPercent <= 0 || grantedPercent > 100 || !isNum(usedPercent) || usedPercent < 0)
    return null;
  return {
    grantId,
    lenderEmail: typeof lenderEmail === "string" ? lenderEmail.trim() || null : null,
    windowId: windowId as CreditBorrowWindowId,
    grantedPercent,
    usedPercent,
    expiresAt,
  } satisfies BorrowedAccountMeta;
}

export function parseTeamSubscriptions(payload: unknown, expectedOrgId?: string) {
  const parsed = teamSubscriptionsList.output.safeParse(payload);
  if (!parsed.success || (expectedOrgId !== undefined && parsed.data.orgId !== expectedOrgId)) return null;
  const subscriptions = parsed.data.subscriptions.map((sub) => ({ ...sub, quota: sanitizeQuota(sub.quota) }));
  return { orgId: parsed.data.orgId, subscriptions };
}

export function parseCreditBorrows(payload: unknown, expectedOrgId?: string) {
  const parsed = creditBorrowList.output.safeParse(payload);
  if (!parsed.success) return null;
  const inOrg = (record: { orgId: string }) => expectedOrgId === undefined || record.orgId === expectedOrgId;
  return { incoming: parsed.data.incoming.filter(inOrg), outgoing: parsed.data.outgoing.filter(inOrg) };
}

export const formatBorrowPercent = (value: number) =>
  !Number.isFinite(value) || value <= 0 ? "0%" : `${Math.round(Math.min(100, value) * 100) / 100}%`;
export const formatBorrowRemainingPercent = (
  grant: Pick<BorrowedAccountMeta, "grantedPercent" | "usedPercent"> & { status?: CreditBorrowStatus },
) => `${formatBorrowPercent(borrowRemainingPercent(grant))} left`;
export const formatBorrowedAccountBadge = (
  borrowed: Pick<BorrowedAccountMeta, "lenderEmail" | "grantedPercent" | "usedPercent">,
) => `Borrowed from ${borrowed.lenderEmail?.trim() || "teammate"} · ${formatBorrowRemainingPercent(borrowed)}`;
export const borrowWindowLabel = (windowId: CreditBorrowWindowId) => WINDOW_LABELS[windowId];

export function effectiveCreditBorrowStatus(
  record: Pick<CreditBorrowRecord, "status" | "grantedPercent" | "usedPercent" | "expiresAt" | "revokedAt">,
  nowMs?: number,
) {
  if (record.status !== "approved") return record.status;
  if (record.revokedAt !== null) return "revoked" as const;
  if (nowMs !== undefined && Number.isFinite(nowMs) && !(Date.parse(record.expiresAt) > nowMs))
    return "expired" as const;
  return borrowRemainingPercent(record) <= 0 ? ("exhausted" as const) : ("approved" as const);
}

export const creditBorrowBadge = (
  target: CreditBorrowStatus | Parameters<typeof effectiveCreditBorrowStatus>[0],
  nowMs?: number,
) => STATUS_BADGES[typeof target === "string" ? target : effectiveCreditBorrowStatus(target, nowMs)];

export function parseCreditRequestParam(value: string | string[] | null | undefined) {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return UUID_PATTERN.test(trimmed) ? trimmed : null;
}

export function findCreditRequestByDeepLink<T extends { id: string }>(
  borrows: { incoming: readonly T[]; outgoing: readonly T[] },
  param: string | string[] | null | undefined,
) {
  const requestId = parseCreditRequestParam(param);
  if (!requestId) return null;
  const incoming = borrows.incoming.find((record) => record.id === requestId);
  if (incoming) return { role: "incoming" as const, request: incoming };
  const outgoing = borrows.outgoing.find((record) => record.id === requestId);
  return outgoing ? { role: "outgoing" as const, request: outgoing } : null;
}

export const isUnsupportedBorrowRoute = (error: ControlError) =>
  error.status === 404 && (error.code === "unknown_route" || error.code === undefined);

export function creditBorrowFailure(error: ControlError) {
  if (error.status === 401) return "This session cannot manage credit requests. Sign in again, then reload Models.";
  if (isUnsupportedBorrowRoute(error)) return "This Armada server does not support credit borrowing yet.";
  const message = error.message.trim();
  return message && [400, 403, 404, 409].includes(error.status ?? 0)
    ? message
    : "The credit request could not be completed. Reload Models and try again.";
}

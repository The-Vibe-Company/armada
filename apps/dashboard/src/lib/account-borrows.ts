import { isRecord } from "@armada/core";
import {
  borrowRemainingPercent,
  CREDIT_BORROW_MAIL_DELIVERIES,
  CREDIT_BORROW_NOTE_MAX_LENGTH,
  CREDIT_BORROW_STATUSES,
  CREDIT_BORROW_WINDOWS,
  type CreditBorrowRecord,
  type CreditBorrowStatus,
  type CreditBorrowWindowId,
  type TeamSubscriptionSummary,
} from "@armada/core/account-borrows";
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

const CONTROL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown) =>
  typeof value === "string" &&
  (CONTROL_UUID.test(value) ||
    value === "00000000-0000-0000-0000-000000000000" ||
    value === "ffffffff-ffff-ffff-ffff-ffffffffffff");
const isString = (value: unknown) => typeof value === "string";
const isNullableString = (value: unknown) => value === null || isString(value);
const isNullableNum = (value: unknown) => value === null || isNum(value);
const isPercent = (value: unknown) => isNum(value) && value > 0 && value <= 100;
const isNonnegative = (value: unknown) => isNum(value) && value >= 0;

type Fields<T> = { [K in keyof T]-?: (value: unknown) => boolean };

function matchesFields<T>(value: unknown, fields: Fields<T>): value is T {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries<(value: unknown) => boolean>(fields).every(([key, check]) => check(value[key]))
  );
}

function isListOf<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && Array.from(value).every(check);
}

const creditBorrowFields = {
  id: isUuid,
  orgId: isUuid,
  accountId: isUuid,
  accountVersion: (value) => isNum(value) && Number.isSafeInteger(value) && value > 0,
  accountName: (value) => value === undefined || isString(value),
  accountKind: (value) => value === undefined || isString(value),
  lenderId: isUuid,
  lenderEmail: (value) => value === undefined || isNullableString(value),
  borrowerId: isUuid,
  borrowerEmail: (value) => value === undefined || isNullableString(value),
  windowId: (value) => CREDIT_BORROW_WINDOWS.some((window) => window === value),
  requestedPercent: isPercent,
  grantedPercent: (value) => value === null || isPercent(value),
  baselineUsedPercent: isNullableNum,
  usedPercent: isNonnegative,
  remainingPercent: isNonnegative,
  lastObservedUsedPercent: isNullableNum,
  lastAttributedAt: isNullableString,
  note: (value) => value === null || (typeof value === "string" && value.length <= CREDIT_BORROW_NOTE_MAX_LENGTH),
  status: (value) => CREDIT_BORROW_STATUSES.some((status) => status === value),
  mailDelivery: (value) => CREDIT_BORROW_MAIL_DELIVERIES.some((delivery) => delivery === value),
  expiresAt: isString,
  createdAt: isString,
  decidedAt: isNullableString,
  revokedAt: isNullableString,
  updatedAt: isString,
} satisfies Fields<CreditBorrowRecord>;

const isCreditBorrow = (value: unknown): value is CreditBorrowRecord =>
  matchesFields<CreditBorrowRecord>(value, creditBorrowFields);

function isQuotaWindow(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    [value.id, value.label, value.kind].every(isString) &&
    isNullableNum(value.usedPercent) &&
    isNullableString(value.resetsAt)
  );
}

type TeamSubscriptionPayload = Omit<TeamSubscriptionSummary, "quota"> & {
  quota: Parameters<typeof sanitizeQuota>[0];
};

const subscriptionFields = {
  accountId: isUuid,
  accountName: isString,
  kind: isString,
  ownerId: isUuid,
  ownerEmail: isNullableString,
  ownerName: isNullableString,
  quota: (value) =>
    value === null ||
    (isRecord(value) && isString(value.source) && isString(value.observedAt) && isListOf(value.windows, isQuotaWindow)),
  activeGrant: (value) => value === null || isCreditBorrow(value),
  pendingRequest: (value) => value === null || isCreditBorrow(value),
} satisfies Fields<TeamSubscriptionPayload>;

const isTeamSubscription = (value: unknown): value is TeamSubscriptionPayload =>
  matchesFields<TeamSubscriptionPayload>(value, subscriptionFields);

export function parseTeamSubscriptions(payload: unknown, expectedOrgId?: string) {
  if (
    !matchesFields<{ orgId: string; subscriptions: TeamSubscriptionPayload[] }>(payload, {
      orgId: isUuid,
      subscriptions: (value) => isListOf(value, isTeamSubscription),
    }) ||
    (expectedOrgId !== undefined && payload.orgId !== expectedOrgId)
  ) {
    return null;
  }
  const subscriptions = payload.subscriptions.map((sub) => ({ ...sub, quota: sanitizeQuota(sub.quota) }));
  return { orgId: payload.orgId, subscriptions };
}

export function parseCreditBorrows(payload: unknown, expectedOrgId?: string) {
  const borrowList = (value: unknown) => isListOf(value, isCreditBorrow);
  if (!matchesFields<CreditBorrowsData>(payload, { incoming: borrowList, outgoing: borrowList })) return null;
  const inOrg = (record: { orgId: string }) => expectedOrgId === undefined || record.orgId === expectedOrgId;
  return { incoming: payload.incoming.filter(inOrg), outgoing: payload.outgoing.filter(inOrg) };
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
  if (record.status === "pending") {
    if (nowMs !== undefined && Number.isFinite(nowMs) && !(Date.parse(record.expiresAt) > nowMs))
      return "expired" as const;
    return "pending" as const;
  }
  if (record.status !== "approved") return record.status;
  if (record.revokedAt !== null) return "revoked" as const;
  if (nowMs !== undefined && Number.isFinite(nowMs) && !(Date.parse(record.expiresAt) > nowMs))
    return "expired" as const;
  return borrowRemainingPercent(record) <= 0 ? ("exhausted" as const) : ("approved" as const);
}

export const creditBorrowBadge = (
  target: CreditBorrowStatus | Parameters<typeof effectiveCreditBorrowStatus>[0],
  nowMs?: number,
) => {
  if (typeof target === "string") return STATUS_BADGES[target];
  const effective = effectiveCreditBorrowStatus(target, nowMs);
  if (effective === "revoked" && target.grantedPercent === null) {
    return { label: "Withdrawn", tone: "neutral" as const, active: false };
  }
  return STATUS_BADGES[effective];
};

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

import type { AccountQuotaSnapshot } from "./model-quota.ts";

export const CREDIT_BORROW_WINDOWS = ["five_hour", "seven_day", "primary", "secondary"] as const;
export type CreditBorrowWindowId = (typeof CREDIT_BORROW_WINDOWS)[number];
export const CREDIT_BORROW_STATUSES = ["pending", "approved", "declined", "exhausted", "revoked", "expired"] as const;
export type CreditBorrowStatus = (typeof CREDIT_BORROW_STATUSES)[number];
export const CREDIT_BORROW_MAIL_DELIVERIES = ["not_configured", "pending", "sent", "failed"] as const;
export type CreditBorrowMailDelivery = (typeof CREDIT_BORROW_MAIL_DELIVERIES)[number];
export const CREDIT_BORROW_NOTE_MAX_LENGTH = 300;

export interface CreditBorrowRecord {
  id: string;
  orgId: string;
  accountId: string;
  accountVersion: number;
  accountName?: string;
  accountKind?: string;
  lenderId: string;
  lenderEmail?: string | null;
  borrowerId: string;
  borrowerEmail?: string | null;
  windowId: CreditBorrowWindowId;
  requestedPercent: number;
  grantedPercent: number | null;
  baselineUsedPercent: number | null;
  usedPercent: number;
  remainingPercent: number;
  lastObservedUsedPercent: number | null;
  lastAttributedAt: string | null;
  note: string | null;
  status: CreditBorrowStatus;
  mailDelivery: CreditBorrowMailDelivery;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  revokedAt: string | null;
  updatedAt: string;
}

export interface TeamSubscriptionSummary {
  accountId: string;
  accountName: string;
  kind: string;
  ownerId: string;
  ownerEmail: string | null;
  ownerName: string | null;
  quota: AccountQuotaSnapshot | null;
  activeGrant: CreditBorrowRecord | null;
  pendingRequest: CreditBorrowRecord | null;
}

export interface AttributableBorrowGrant {
  id: string;
  borrowerId: string;
  grantedPercent: number;
  baselineUsedPercent: number | null;
  usedPercent: number;
}

export interface BorrowGrantAttribution {
  id: string;
  borrowerId: string;
  deltaPercent: number;
  nextUsedPercent: number;
  exhausted: boolean;
}

const roundPct = (v: number) => Math.round(v * 100) / 100;
const posWeight = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const nonNeg = (v: number) => (Number.isFinite(v) ? Math.max(0, v) : 0);

export function isBorrowGrantActive(
  grant: Pick<CreditBorrowRecord, "status" | "grantedPercent" | "usedPercent" | "expiresAt"> & {
    revokedAt?: string | null;
  },
  nowMs: number,
) {
  if (!Number.isFinite(nowMs) || grant.status !== "approved" || grant.revokedAt != null) return false;
  if (grant.grantedPercent === null || !Number.isFinite(grant.grantedPercent) || grant.grantedPercent <= 0) {
    return false;
  }
  if (!Number.isFinite(grant.usedPercent) || grant.usedPercent >= grant.grantedPercent) return false;
  const expiresAtMs = Date.parse(grant.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function borrowRemainingPercent(
  grant: Pick<CreditBorrowRecord, "grantedPercent" | "usedPercent"> & { status?: CreditBorrowStatus },
) {
  if (grant.status !== undefined && grant.status !== "approved") return 0;
  if (grant.grantedPercent === null || !Number.isFinite(grant.grantedPercent) || grant.grantedPercent <= 0) return 0;
  return roundPct(Math.max(0, grant.grantedPercent - nonNeg(grant.usedPercent)));
}

export function attributeQuotaDelta(input: {
  previousUsedPercent: number | null;
  currentUsedPercent: number;
  grants: readonly AttributableBorrowGrant[];
  activeWeightsByOwner: ReadonlyMap<string, number>;
}) {
  const { previousUsedPercent, currentUsedPercent, grants, activeWeightsByOwner } = input;
  const hasCurrent = Number.isFinite(currentUsedPercent);
  const current = hasCurrent ? Math.max(0, currentUsedPercent) : 0;
  const prev =
    previousUsedPercent !== null && Number.isFinite(previousUsedPercent) ? Math.max(0, previousUsedPercent) : null;
  const windowReset = hasCurrent && prev !== null && current < prev;
  const deltaPercent = roundPct(Math.max(0, !hasCurrent || prev === null ? 0 : windowReset ? current : current - prev));

  let totalWeight = 0;
  for (const w of activeWeightsByOwner.values()) totalWeight += posWeight(w);

  const counts = new Map<string, number>();
  const activeZero = new Set<string>();
  for (const g of grants) {
    counts.set(g.borrowerId, (counts.get(g.borrowerId) ?? 0) + 1);
    if (activeWeightsByOwner.has(g.borrowerId)) activeZero.add(g.id);
  }

  const updates = grants.map((g) => {
    let raw = 0;
    if (deltaPercent > 0) {
      if (totalWeight > 0) {
        raw =
          (deltaPercent * (posWeight(activeWeightsByOwner.get(g.borrowerId)) / (counts.get(g.borrowerId) ?? 1))) /
          totalWeight;
      } else if (activeZero.has(g.id)) {
        raw = deltaPercent / activeZero.size;
      }
    }
    const grantDelta = roundPct(raw);
    const nextUsedPercent = roundPct(nonNeg(g.usedPercent) + grantDelta);
    const hitCeiling =
      hasCurrent &&
      g.baselineUsedPercent !== null &&
      Number.isFinite(g.baselineUsedPercent) &&
      roundPct(current) >= roundPct(g.baselineUsedPercent + g.grantedPercent);
    return {
      id: g.id,
      borrowerId: g.borrowerId,
      deltaPercent: grantDelta,
      nextUsedPercent,
      exhausted: nextUsedPercent >= g.grantedPercent || hitCeiling,
    } satisfies BorrowGrantAttribution;
  });

  return { deltaPercent, windowReset, updates };
}

import { z } from "zod";
import {
  CREDIT_BORROW_MAIL_DELIVERIES,
  CREDIT_BORROW_NOTE_MAX_LENGTH,
  CREDIT_BORROW_STATUSES,
  CREDIT_BORROW_WINDOWS,
} from "../account-borrows.ts";

export const creditBorrowWindowId = z.enum(CREDIT_BORROW_WINDOWS);
export const creditBorrowStatus = z.enum(CREDIT_BORROW_STATUSES);
export const creditBorrowMailDelivery = z.enum(CREDIT_BORROW_MAIL_DELIVERIES);

const id = z.uuid();
const org = z.string().trim().min(1).max(256).optional();
const pct = z.number().finite().gt(0).lte(100);
const nonNeg = z.number().finite().min(0);
const numNull = z.number().finite().nullable();
const str = z.string();
const strNull = str.nullable();

export const creditBorrowRecordSchema = z.strictObject({
  id,
  orgId: id,
  accountId: id,
  accountVersion: z.int().positive(),
  accountName: str.optional(),
  accountKind: str.optional(),
  lenderId: id,
  lenderEmail: strNull.optional(),
  borrowerId: id,
  borrowerEmail: strNull.optional(),
  windowId: creditBorrowWindowId,
  requestedPercent: pct,
  grantedPercent: pct.nullable(),
  baselineUsedPercent: numNull,
  usedPercent: nonNeg,
  remainingPercent: nonNeg,
  lastObservedUsedPercent: numNull,
  lastAttributedAt: strNull,
  note: str.max(CREDIT_BORROW_NOTE_MAX_LENGTH).nullable(),
  status: creditBorrowStatus,
  mailDelivery: creditBorrowMailDelivery,
  expiresAt: str,
  createdAt: str,
  decidedAt: strNull,
  revokedAt: strNull,
  updatedAt: str,
});

const quotaWindow = z.looseObject({ id: str, label: str, kind: str, usedPercent: numNull, resetsAt: strNull });
export const teamSubscriptionSummarySchema = z.strictObject({
  accountId: id,
  accountName: str,
  kind: str,
  ownerId: id,
  ownerEmail: strNull,
  ownerName: strNull,
  quota: z.looseObject({ source: str, observedAt: str, windows: z.array(quotaWindow) }).nullable(),
  activeGrant: creditBorrowRecordSchema.nullable(),
  pendingRequest: creditBorrowRecordSchema.nullable(),
});

const reqOut = z.strictObject({ request: creditBorrowRecordSchema });

export const teamSubscriptionsList = {
  input: z.strictObject({ org }),
  output: z.strictObject({ orgId: id, subscriptions: z.array(teamSubscriptionSummarySchema) }),
} as const;

export const teamVisibilitySet = {
  input: z.strictObject({ accountId: id, shareQuotaWithOrg: z.boolean() }),
  output: z.strictObject({ accountId: id, shareQuotaWithOrg: z.boolean() }),
} as const;

export const creditBorrowRequest = {
  input: z.strictObject({
    org,
    accountId: id,
    requestedPercent: pct,
    windowId: creditBorrowWindowId.default("seven_day"),
    note: str.trim().max(CREDIT_BORROW_NOTE_MAX_LENGTH).nullish(),
  }),
  output: reqOut,
} as const;

export const creditBorrowList = {
  input: z.strictObject({
    org,
    role: z.enum(["incoming", "outgoing", "all"]).default("all"),
    status: creditBorrowStatus.optional(),
  }),
  output: z.strictObject({ incoming: z.array(creditBorrowRecordSchema), outgoing: z.array(creditBorrowRecordSchema) }),
} as const;

export const creditBorrowDecide = {
  input: z.discriminatedUnion("decision", [
    z.strictObject({
      requestId: id,
      decision: z.literal("approve"),
      grantedPercent: pct.optional(),
      expiresInHours: z.int().min(1).max(168).optional(),
    }),
    z.strictObject({ requestId: id, decision: z.literal("decline") }),
  ]),
  output: reqOut,
} as const;

export const creditBorrowRevoke = {
  input: z.strictObject({ requestId: id }),
  output: reqOut,
} as const;

import { z } from "zod";
import {
  CREDIT_BORROW_MAIL_DELIVERIES,
  CREDIT_BORROW_NOTE_MAX_LENGTH,
  CREDIT_BORROW_STATUSES,
  CREDIT_BORROW_WINDOWS,
} from "../account-borrows.ts";
import type { Operation } from "./index.ts";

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
  output: z.strictObject({ request: creditBorrowRecordSchema, reviewPath: str }),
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

const rErr = ["invalid", "unauthorized", "forbidden", "not_found", "dependency_unavailable", "internal"] as const;
const wErr = [...rErr, "conflict", "unavailable"] as const;
const op = <I extends z.ZodType, O extends z.ZodType>(
  name: string,
  r: string,
  s: { readonly input: I; readonly output: O },
  description: string,
  f?: "ro" | "del",
) =>
  ({
    audience: "admin",
    scopedAuth: ["serviceToken", "personalSession"],
    successHeaders: { "Cache-Control": z.literal("no-store") },
    name,
    route: { method: "POST", path: `/api/v1/${r}` as `/api/v1/${string}` },
    description,
    input: { body: s.input, ...(f === "ro" ? { bodyRequired: false as const } : {}) },
    output: s.output,
    readOnly: f === "ro",
    destructive: f === "del",
    errors: f === "ro" ? rErr : wErr,
  }) as const satisfies Operation<I, O>;
const [sList, sVis, sReq, sBList, sDec, sRev] = [
  teamSubscriptionsList,
  teamVisibilitySet,
  creditBorrowRequest,
  creditBorrowList,
  creditBorrowDecide,
  creditBorrowRevoke,
];

export const accountBorrowOperations = {
  listTeamSubscriptions: op("listTeamSubscriptions", "creds/accounts/team-list", sList, "List team subs.", "ro"),
  setTeamVisibility: op("setTeamVisibility", "creds/accounts/team-visibility", sVis, "Set team visibility."),
  requestCreditBorrow: op("requestCreditBorrow", "creds/borrows/request", sReq, "Request credits."),
  listCreditBorrows: op("listCreditBorrows", "creds/borrows/list", sBList, "List borrow requests.", "ro"),
  decideCreditBorrow: op("decideCreditBorrow", "creds/borrows/decide", sDec, "Decide a request."),
  revokeCreditBorrow: op(
    "revokeCreditBorrow",
    "creds/borrows/revoke",
    sRev,
    "Revoke a grant or withdraw a pending request.",
    "del",
  ),
} as const satisfies Record<string, Operation<z.ZodType, z.ZodType>>;

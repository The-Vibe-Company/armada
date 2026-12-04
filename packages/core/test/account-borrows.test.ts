import { describe, expect, test } from "bun:test";
import {
  type AttributableBorrowGrant,
  attributeQuotaDelta,
  borrowRemainingPercent,
  isBorrowGrantActive,
} from "@armada/core/account-borrows";
import {
  creditBorrowDecide,
  creditBorrowList,
  creditBorrowRequest,
  creditBorrowRevoke,
  teamSubscriptionsList,
  teamVisibilitySet,
} from "@armada/core/contract";
import { migratedDatabase } from "./support/database.ts";

const db = migratedDatabase();
const mk = (over: Partial<AttributableBorrowGrant> = {}) =>
  ({
    id: "g1",
    borrowerId: "b1",
    grantedPercent: 20,
    baselineUsedPercent: 30,
    usedPercent: 0,
    ...over,
  }) satisfies AttributableBorrowGrant;
const run = (prev: number | null, curr: number, weights: Record<string, number>, grants = [mk()]) =>
  attributeQuotaDelta({
    previousUsedPercent: prev,
    currentUsedPercent: curr,
    grants,
    activeWeightsByOwner: new Map(Object.entries(weights)),
  });

describe("attributeQuotaDelta", () => {
  test("solo borrower consumes 100% of delta (weighted and zero-weight)", () => {
    expect(run(30, 38.5, { b1: 12.5 })).toEqual({
      deltaPercent: 8.5,
      windowReset: false,
      updates: [{ id: "g1", borrowerId: "b1", deltaPercent: 8.5, nextUsedPercent: 8.5, exhausted: false }],
    });
    expect(run(30, 35, { b1: 0 }).updates[0]).toEqual({
      id: "g1",
      borrowerId: "b1",
      deltaPercent: 5,
      nextUsedPercent: 5,
      exhausted: false,
    });
  });

  test("splits proportionally across lender+borrower and evenly across zero-weight active grants", () => {
    expect(run(30, 40, { lender: 3, b1: 1 }).updates[0]?.deltaPercent).toBe(2.5);
    const grants = ["b1", "b2", "b3"].map((b, i) => mk({ id: `g${i + 1}`, borrowerId: b, baselineUsedPercent: 10 }));
    expect(run(10, 20, { b1: 0, b2: 0 }, grants).updates.map((u) => u.deltaPercent)).toEqual([5, 5, 0]);
  });

  test("window reset avoids negative delta and null previous yields zero", () => {
    expect(run(80, 6, { b1: 1 }, [mk({ usedPercent: 4 })])).toEqual({
      deltaPercent: 6,
      windowReset: true,
      updates: [{ id: "g1", borrowerId: "b1", deltaPercent: 6, nextUsedPercent: 10, exhausted: false }],
    });
    expect(run(null, 40, { b1: 1 })).toEqual({
      deltaPercent: 0,
      windowReset: false,
      updates: [{ id: "g1", borrowerId: "b1", deltaPercent: 0, nextUsedPercent: 0, exhausted: false }],
    });
  });

  test("marks exhausted on grantedPercent cap or baseline + grantedPercent safety ceiling", () => {
    const byCap = run(30, 36, { b1: 1 }, [mk({ grantedPercent: 10, usedPercent: 4 })]).updates[0];
    expect([byCap?.nextUsedPercent, byCap?.exhausted]).toEqual([10, true]);
    const byCeil = run(45, 50, { lender: 10 }, [mk({ usedPercent: 2 })]).updates[0];
    expect([byCeil?.deltaPercent, byCeil?.nextUsedPercent, byCeil?.exhausted]).toEqual([0, 2, true]);
    const flt = run(0.2, 0.3, { lender: 1 }, [mk({ grantedPercent: 0.2, baselineUsedPercent: 0.1 })]).updates[0];
    expect(flt?.exhausted).toBe(true);
  });
});

describe("isBorrowGrantActive & borrowRemainingPercent", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  const g = {
    status: "approved" as const,
    grantedPercent: 25,
    usedPercent: 10.25,
    expiresAt: "2026-12-05T12:00:00Z",
    revokedAt: null,
  };

  test("accepts active approved grant and rejects expired, revoked, or exhausted grants", () => {
    expect(isBorrowGrantActive(g, now)).toBe(true);
    expect(borrowRemainingPercent(g)).toBe(14.75);
    expect(isBorrowGrantActive({ ...g, expiresAt: "2026-12-04T12:00:00Z" }, now)).toBe(false);
    expect(isBorrowGrantActive({ ...g, status: "revoked" }, now)).toBe(false);
    expect(isBorrowGrantActive({ ...g, revokedAt: "2026-12-04T11:00:00Z" }, now)).toBe(false);
    expect(isBorrowGrantActive({ ...g, usedPercent: 25 }, now)).toBe(false);
    expect(borrowRemainingPercent({ ...g, status: "revoked" })).toBe(0);
    expect(borrowRemainingPercent({ grantedPercent: null, usedPercent: 0 })).toBe(0);
  });
});

describe("contract schemas & SQL constraints", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  test("validates all six account-borrow contract inputs", () => {
    expect(teamSubscriptionsList.input.parse({ org: "acme" })).toEqual({ org: "acme" });
    expect(teamVisibilitySet.input.parse({ accountId: id, shareQuotaWithOrg: false }).shareQuotaWithOrg).toBe(false);
    expect(creditBorrowRequest.input.parse({ accountId: id, requestedPercent: 15 }).windowId).toBe("seven_day");
    expect(creditBorrowRequest.input.safeParse({ accountId: id, requestedPercent: 0 }).success).toBe(false);
    expect(
      creditBorrowRequest.input.safeParse({ accountId: id, requestedPercent: 10, note: "x".repeat(301) }).success,
    ).toBe(false);
    expect(creditBorrowList.input.parse({})).toEqual({ role: "all" });
    expect(creditBorrowDecide.input.parse({ requestId: id, decision: "approve", grantedPercent: 20 }).decision).toBe(
      "approve",
    );
    expect(creditBorrowDecide.input.safeParse({ requestId: id, decision: "decline", grantedPercent: 20 }).success).toBe(
      false,
    );
    expect(creditBorrowRevoke.input.parse({ requestId: id })).toEqual({ requestId: id });
  });

  test("enforces share_quota_with_org default, checks, and partial unique indexes", async () => {
    const client = db();
    const [orgId, lender, borrower] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await client.query("insert into auth.users(id) values ($1), ($2)", [lender, borrower]);
    await client.query("insert into public.orgs(id, name) values ($1, 'Acme')", [orgId]);
    const cred = (
      await client.query<{ id: string; share_quota_with_org: boolean }>(
        "insert into public.credentials(scope, owner_id, kind, value_enc) values ('user', $1, 'claude_oauth', $2) returning id, share_quota_with_org",
        [lender, new Uint8Array([1])],
      )
    ).rows[0]!;
    expect(cred.share_quota_with_org).toBe(true);
    const ins = (l: string, b: string, status = "pending", pct = 20) =>
      client.query(
        "insert into public.account_credit_requests(org_id, account_id, account_version, lender_id, borrower_id, requested_percent, status, expires_at) values ($1, $2, 1, $3, $4, $5, $6, now() + interval '1 day')",
        [orgId, cred.id, l, b, pct, status],
      );
    await expect(ins(lender, lender)).rejects.toThrow(/check constraint/);
    await expect(ins(lender, borrower, "pending", 0)).rejects.toThrow(/check constraint/);
    await ins(lender, borrower, "pending");
    await expect(ins(lender, borrower, "pending")).rejects.toThrow(/account_credit_requests_one_pending_idx/);
    await ins(lender, borrower, "approved");
    await expect(ins(lender, borrower, "approved")).rejects.toThrow(/account_credit_requests_one_approved_idx/);
  });
});

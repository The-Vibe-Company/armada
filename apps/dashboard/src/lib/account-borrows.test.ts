import { describe, expect, test } from "bun:test";
import type { CreditBorrowRecord } from "@armada/core/account-borrows";
import {
  borrowWindowLabel,
  creditBorrowBadge,
  effectiveCreditBorrowStatus,
  findCreditRequestByDeepLink,
  formatBorrowedAccountBadge,
  formatBorrowPercent,
  formatBorrowRemainingPercent,
  parseBorrowedAccountMeta,
  parseCreditBorrows,
  parseCreditRequestParam,
  parseTeamSubscriptions,
} from "./account-borrows.ts";
import { accountsFromList, checkAccountChoice, checkDefaultChoice, launchDefault } from "./model-accounts.ts";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const ISO = "2026-12-04T10:00:00.000Z";
const EXPIRES = "2026-12-05T12:00:00.000Z";
const makeUuid = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const borrowedMeta = {
  grantId: makeUuid(300),
  lenderEmail: "alice@example.com",
  windowId: "seven_day" as const,
  grantedPercent: 30,
  usedPercent: 10,
  expiresAt: EXPIRES,
};
const makeBorrow = (overrides: Partial<CreditBorrowRecord> = {}) =>
  ({
    id: makeUuid(101),
    orgId: makeUuid(10),
    accountId: makeUuid(20),
    accountVersion: 1,
    lenderId: makeUuid(1),
    borrowerId: makeUuid(2),
    windowId: "seven_day",
    requestedPercent: 25,
    grantedPercent: 25,
    baselineUsedPercent: 30,
    usedPercent: 10,
    remainingPercent: 15,
    lastObservedUsedPercent: 40,
    lastAttributedAt: ISO,
    note: "Need extra quota",
    status: "approved",
    mailDelivery: "sent",
    expiresAt: EXPIRES,
    createdAt: ISO,
    decidedAt: ISO,
    revokedAt: null,
    updatedAt: ISO,
    ...overrides,
  }) satisfies CreditBorrowRecord;

describe("account-borrows", () => {
  test("strictly parses team subscriptions, credit borrows, and borrowed metadata", () => {
    const win = { id: "seven_day", label: "7d limit", kind: "seven_day", usedPercent: 42, resetsAt: EXPIRES };
    const sub = {
      accountId: makeUuid(20),
      accountName: "Alice Claude",
      kind: "claude_oauth",
      ownerId: makeUuid(1),
      ownerEmail: "alice@example.com",
      ownerName: null,
      quota: { source: "claude_rate_limit", observedAt: ISO, secret: "drop", windows: [{ ...win, extra: 1 }] },
      activeGrant: makeBorrow(),
      pendingRequest: null,
    };
    const teamPayload = { orgId: makeUuid(10), subscriptions: [sub] };
    expect(parseTeamSubscriptions(teamPayload, makeUuid(10))?.subscriptions[0]?.quota).toEqual({
      source: "claude_rate_limit",
      observedAt: ISO,
      windows: [win],
    });
    expect(parseTeamSubscriptions(teamPayload, makeUuid(99))).toBeNull();
    expect(parseTeamSubscriptions({ ...teamPayload, extra: true }, makeUuid(10))).toBeNull();

    const incoming = makeBorrow({ id: makeUuid(201), orgId: makeUuid(10) });
    const outgoing = makeBorrow({ id: makeUuid(203), status: "pending", grantedPercent: null });
    const foreign = makeBorrow({ id: makeUuid(202), orgId: makeUuid(11) });
    const borrows = parseCreditBorrows({ incoming: [incoming, foreign], outgoing: [outgoing] }, makeUuid(10));
    expect([borrows?.incoming.map((row) => row.id), borrows?.outgoing.map((row) => row.id)]).toEqual([
      [makeUuid(201)],
      [makeUuid(203)],
    ]);
    expect(parseCreditBorrows({ incoming: [{ ...incoming, status: "bogus" }], outgoing: [] })).toBeNull();
    expect(parseBorrowedAccountMeta(borrowedMeta)).toEqual(borrowedMeta);
    expect(parseBorrowedAccountMeta({ ...borrowedMeta, lenderEmail: null })?.lenderEmail).toBeNull();
    for (const bad of [{ grantId: "bad" }, { windowId: "monthly" }, { grantedPercent: 0 }, { usedPercent: -1 }]) {
      expect(parseBorrowedAccountMeta({ ...borrowedMeta, ...bad })).toBeNull();
    }
  });

  test("formats remaining %, badges, window labels, and ?creditRequest deep links", () => {
    expect([formatBorrowPercent(25), formatBorrowPercent(12.5), formatBorrowPercent(-5)]).toEqual([
      "25%",
      "12.5%",
      "0%",
    ]);
    expect(formatBorrowRemainingPercent({ grantedPercent: 30, usedPercent: 12.5 })).toBe("17.5% left");
    expect(formatBorrowRemainingPercent({ grantedPercent: 20, usedPercent: 5, status: "revoked" })).toBe("0% left");
    expect(formatBorrowedAccountBadge(borrowedMeta)).toBe("Borrowed from alice@example.com · 20% left");
    expect(formatBorrowedAccountBadge({ ...borrowedMeta, lenderEmail: null, usedPercent: 15 })).toBe(
      "Borrowed from teammate · 15% left",
    );
    expect([borrowWindowLabel("five_hour"), borrowWindowLabel("seven_day")]).toEqual(["5h window", "7d window"]);
    expect(creditBorrowBadge("pending")).toEqual({ label: "Pending", tone: "warning", active: false });
    expect(creditBorrowBadge("approved")).toEqual({ label: "Active", tone: "success", active: true });
    expect([creditBorrowBadge("revoked").tone, creditBorrowBadge("expired").tone]).toEqual(["destructive", "neutral"]);
    const active = makeBorrow({ id: makeUuid(401) });
    const pending = makeBorrow({ id: makeUuid(402), status: "pending", grantedPercent: null });
    const afterExpiry = Date.parse("2026-12-06T00:00:00.000Z");
    expect(effectiveCreditBorrowStatus(active, NOW)).toBe("approved");
    expect(effectiveCreditBorrowStatus(pending, afterExpiry)).toBe("expired");
    expect(creditBorrowBadge(active, afterExpiry).label).toBe("Expired");
    expect(creditBorrowBadge(pending, afterExpiry).label).toBe("Expired");
    expect(creditBorrowBadge({ ...active, usedPercent: 25 }, NOW).label).toBe("Exhausted");
    expect(creditBorrowBadge({ ...pending, status: "revoked", revokedAt: ISO }, NOW)).toEqual({
      label: "Withdrawn",
      tone: "neutral",
      active: false,
    });
    expect(creditBorrowBadge({ ...active, status: "revoked", revokedAt: ISO }, NOW)).toEqual({
      label: "Revoked",
      tone: "destructive",
      active: false,
    });
    expect(parseCreditRequestParam([` ${makeUuid(401)} `, makeUuid(402)])).toBe(makeUuid(401));
    expect(parseCreditRequestParam("bad")).toBeNull();
    const list = { incoming: [active], outgoing: [pending] };
    expect(findCreditRequestByDeepLink(list, makeUuid(401))).toEqual({ role: "incoming", request: active });
    expect(findCreditRequestByDeepLink(list, [makeUuid(402)])).toEqual({ role: "outgoing", request: pending });
    expect(findCreditRequestByDeepLink(list, makeUuid(999))).toBeNull();
  });

  test("creds/list parses shareQuotaWithOrg and borrowed accounts without auto-selecting borrowed defaults", () => {
    const row = (suffix: number, extra: Record<string, unknown> = {}) => ({
      id: makeUuid(suffix),
      kind: "claude_oauth",
      name: `Account ${suffix}`,
      isDefault: false,
      status: "active",
      expiresAt: null,
      updatedAt: ISO,
      version: 1,
      ...extra,
    });
    const { accounts } = accountsFromList(
      {
        user: [row(1, { shareQuotaWithOrg: true, borrowed: borrowedMeta })],
        orgs: [{ id: makeUuid(10), credentials: [row(2, { shareQuotaWithOrg: true })] }],
        borrowed: [row(3, { isDefault: true, borrowed: borrowedMeta }), row(4, { borrowed: { grantId: "bad" } })],
      },
      makeUuid(10),
    );
    expect(accounts.map((item) => item.id)).toEqual([makeUuid(1), makeUuid(2), makeUuid(3)]);
    expect(accounts[0]?.shareQuotaWithOrg).toBe(true);
    expect(accounts[0]?.borrowed).toBeUndefined();
    expect(accounts[1]?.shareQuotaWithOrg).toBeUndefined();
    expect([accounts[2]?.isDefault, accounts[2]?.borrowed]).toEqual([false, borrowedMeta]);
    expect(launchDefault(accounts, "claude", NOW)).toMatchObject({ state: "resolved", account: { id: makeUuid(1) } });
    expect(launchDefault([accounts[2]!], "claude", NOW).state).toBe("none");
    expect(checkDefaultChoice(accounts, makeUuid(3), NOW).ok).toBe(false);
    const ready = { state: "ready" as const, orgId: makeUuid(10), orgName: "Acme", accounts };
    expect(checkAccountChoice(ready, "claude", makeUuid(3), NOW)).toEqual({ ok: true, id: makeUuid(3) });
    expect(checkAccountChoice(ready, "claude", makeUuid(3), Date.parse("2026-12-06T00:00:00.000Z")).ok).toBe(false);
  });
});

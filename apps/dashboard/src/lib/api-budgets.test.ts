import { describe, expect, test } from "bun:test";
import { budgetChange, createAccountControl } from "./account-control.ts";
import { budgetStatus, nextReset } from "./api-budgets.ts";

const org = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const target = { org, id, scope: "template" as const };
const now = Date.parse("2028-02-01T04:00:00Z");
const budget = {
  capUsd: "1000.000000000000000001",
  reset: { frequency: "monthly" as const, anchor: "2028-01-31T02:30:00.000Z" },
};
const summary = {
  ...budget,
  id,
  startsAt: budget.reset.anchor,
  resetsAt: "2028-02-29T02:30:00.000Z",
  spentUsd: "1000",
  unpricedTurns: 0,
  approximateTurns: 0,
};
function parse(patch: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    ...target,
    cap: budget.capUsd,
    intent: "save",
    frequency: "monthly",
    anchor: "2028-01-31T02:30",
    ...patch,
  }))
    data.set(key, value);
  return budgetChange(data);
}

describe("API spending controls", () => {
  test("the account and template forms send precise USD amounts and UTC reset anchors", () => {
    expect(parse().data).toEqual({ ...target, budget });
    for (const frequency of ["once", "daily", "weekly", "monthly"] as const) {
      expect(parse({ scope: "account", frequency, anchor: "2028-02-01T04:00:05.6" }).data).toEqual({
        ...target,
        scope: "account",
        budget: { ...budget, reset: { frequency, anchor: "2028-02-01T04:00:05.600Z" } },
      });
    }
  });
  test("zero blocks spending, only an explicit removal clears a cap", () => {
    expect(parse({ cap: "0", frequency: "never", anchor: "" }).data?.budget).toEqual({
      capUsd: "0",
      reset: { frequency: "never" },
    });
    expect(parse({ intent: "remove", cap: "", anchor: "" }).data).toEqual({ ...target, budget: null });
    for (const patch of [
      { intent: "" },
      { cap: "" },
      { cap: "-1" },
      { cap: "1e2" },
      { frequency: "hourly" },
      { anchor: "2028-02-30T12:00" },
      { anchor: "2028-01-31T02:30+02:00" },
    ])
      expect(parse(patch).success).toBe(false);
  });
  test("previews follow the UTC reset boundary, including the last day of a short month", () => {
    const at = "2028-01-31T02:30";
    expect(nextReset("daily", at, now)).toBe("2028-02-02T02:30:00.000Z");
    expect(nextReset("weekly", at, now)).toBe("2028-02-07T02:30:00.000Z");
    expect(nextReset("monthly", at, now)).toBe(summary.resetsAt);
    expect(nextReset("monthly", at, Date.parse(summary.resetsAt))).toBe("2028-03-31T02:30:00.000Z");
    expect(nextReset("once", at, now)).toBeNull();
    expect(nextReset("never", "", now)).toBeNull();
    expect(nextReset("monthly", "2028-02-30T04:00", now)).toBeUndefined();
  });
  test("the display agrees with admission at sub-cent precision and on missing prices", () => {
    for (const scope of ["account", "template"] as const) {
      expect(budgetStatus(scope, summary, now)).toBeNull();
      expect(budgetStatus(scope, { ...summary, spentUsd: summary.capUsd }, now)).toContain("Limit reached");
      expect(budgetStatus(scope, { ...summary, unpricedTurns: 1 }, now)).toContain("no price");
      expect(budgetStatus(scope, summary, Date.parse(summary.resetsAt))).toContain("Refresh");
    }
  });
  test("list once per scope, validate writes and keep unreadable data distinct from no limit", async () => {
    const calls: unknown[] = [];
    const replies = [
      { budgets: [summary] },
      { budget: summary },
      { budget: null },
      { budgets: [] },
      { budgets: [{ id }] },
      { budget: null },
    ];
    const client = createAccountControl({
      serverUrl: "https://armada.test/mcp",
      token: "session",
      fetch: (async (url: URL, init?: RequestInit) => {
        calls.push([url.pathname, JSON.parse(String(init?.body))]);
        return Response.json(replies.shift());
      }) as typeof fetch,
    });
    expect(await client.listApiBudgets(org, "template")).toEqual({ [id]: summary });
    await client.setApiBudget({ ...target, budget });
    await client.setApiBudget({ ...target, budget: null });
    expect(calls).toEqual([
      ["/api/v1/budgets/list", { org, scope: "template" }],
      ["/api/v1/budgets/set", { ...target, budget }],
      ["/api/v1/budgets/set", { ...target, budget: null }],
    ]);
    expect(await client.listApiBudgets(org, "account")).toEqual({});
    await expect(client.listApiBudgets(org, "account")).rejects.toThrow("could not be read");
    await expect(client.setApiBudget({ ...target, budget })).rejects.toThrow("could not be confirmed");
  });
});

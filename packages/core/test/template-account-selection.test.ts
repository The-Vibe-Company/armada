import { expect, test } from "bun:test";
import { chooseTemplateAccount, type TemplateAccountCandidate, type TemplateAccountStep } from "../src/account-pool.ts";
import { type ApiBudget, apiBudgetRefusal, budgetPeriod } from "../src/api-budget.ts";
import { budgetResetSchema } from "../src/contract/accounts.ts";
import type { QuotaWindow } from "../src/model-quota.ts";

const anchor = "2028-01-31T14:00:00.000Z";
const reset = Date.parse(anchor);
const now = reset - 1;
const base = { scope: "user", version: 1, status: "active", harnesses: ["codex"] } as const;
const steps: TemplateAccountStep[] = [
  { credentialId: "a", credentialVersion: 1, thresholdPercent: 50 },
  { credentialId: "b", credentialVersion: 1, thresholdPercent: 90, model: "alternate" },
  { credentialId: "api", credentialVersion: 1, model: "metered" },
];
const budget: ApiBudget = {
  ...budgetPeriod({ frequency: "daily", anchor }, now),
  capUsd: "1000",
  spentUsd: "999.999999999999999999",
  hasUnpricedUsage: false,
};
const subscription: (usedPercent: number, extra?: QuotaWindow[]) => TemplateAccountCandidate = (
  usedPercent,
  extra = [],
) => {
  return {
    ...base,
    billing: "subscription",
    windows: [{ id: "primary", kind: "primary", label: "5h", usedPercent, resetsAt: anchor }, ...extra],
  };
};
const metered: (limit?: ApiBudget) => TemplateAccountCandidate = (limit) => {
  return {
    ...base,
    billing: "per_token",
    api: { pricedModels: new Set(["metered"]), ...(limit && { budget: limit }) },
  };
};

test("selection starts at the first step for every message and recovers at the exact reset", () => {
  const candidates = new Map([
    ["a", subscription(49.9)],
    ["b", subscription(89.9)],
    ["api", metered(budget)],
  ]);
  const pick = (time: number) => chooseTemplateAccount("codex", "standard", steps, { now: time, candidates });
  expect(pick(now)).toMatchObject({ kind: "account", credentialId: "a", model: "standard" });
  candidates.set("a", subscription(50));
  expect(pick(now)).toMatchObject({ kind: "account", credentialId: "b", model: "alternate" });
  candidates.set("b", subscription(90));
  expect(pick(now)).toMatchObject({ kind: "account", credentialId: "api", model: "metered" });
  candidates.set("api", metered({ ...budget, spentUsd: "1000" }));
  expect(pick(now).kind).toBe("refuse");
  expect(pick(reset)).toMatchObject({ kind: "account", credentialId: "a", model: "standard", skips: [] });
});

test("a weekly limit still applies after the shorter window resets", () => {
  const weekly = { id: "secondary", kind: "secondary", label: "7d", usedPercent: 52, resetsAt: "2028-02-02T00:00:00Z" };
  const candidates = new Map([
    ["a", subscription(99, [weekly])],
    ["b", subscription(0)],
  ]);
  expect(chooseTemplateAccount("codex", "standard", steps, { now: reset, candidates })).toMatchObject({
    credentialId: "b",
    skips: [
      {
        credentialId: "a",
        reason: { code: "account_low_quota", label: "7d", usedPercent: 52, resetsAt: weekly.resetsAt },
      },
    ],
  });
});

test("steps on the same account check model capacity and pricing independently", () => {
  const candidates = new Map([["api", { ...metered(budget), fullModels: new Set(["metered"]) }]]);
  const repeated = ["other", "metered"].map((model) => ({ credentialId: "api", credentialVersion: 1, model }));
  const result = chooseTemplateAccount("codex", "standard", repeated, { now, candidates, canWait: true });
  expect(result.kind).toBe("refuse");
  expect(result.skips.map((skip) => skip.reason.code)).toEqual(["pricing_unknown", "model_full"]);
});

test("changing models never grants a different agent, account version or organization scope", () => {
  const candidates = new Map<string, TemplateAccountCandidate>([
    ["a", { ...subscription(0), harnesses: ["claude"] }],
    ["b", { ...subscription(0), version: 2 }],
    ["api", { ...metered(), scope: "org" }],
  ]);
  const result = chooseTemplateAccount("codex", "standard", steps, { now, candidates });
  expect(result.kind).toBe("refuse");
  expect(result.skips.map((skip) => skip.reason.code)).toEqual([
    "incompatible_harness",
    "account_version_changed",
    "account_unavailable",
  ]);
});

test("a template cap blocks every API key but leaves subscriptions eligible", () => {
  const candidates = new Map([
    ["a", metered()],
    ["b", metered(budget)],
    ["api", subscription(0)],
  ]);
  const templateBudget = { ...budget, spentUsd: "1000.000000000000000001" };
  const result = chooseTemplateAccount("codex", "metered", steps, { now, candidates, templateBudget });
  expect(result).toMatchObject({ kind: "account", credentialId: "api" });
  expect(result.skips.map((skip) => skip.reason)).toEqual(
    Array(2).fill({ code: "budget_exhausted", scope: "template", resetsAt: anchor }),
  );
});

test("only the capped account is skipped while the shared template still has budget", () => {
  const candidates = new Map([
    ["a", metered({ ...budget, spentUsd: "1000" })],
    ["api", metered()],
  ]);
  const result = chooseTemplateAccount("codex", "metered", steps, { now, candidates, templateBudget: budget });
  expect(result).toMatchObject({ kind: "account", credentialId: "api" });
  expect(result.skips[0]?.reason).toEqual({ code: "budget_exhausted", scope: "account", resetsAt: anchor });
});

test("when both caps bind, eligibility cannot return before the later reset", () => {
  const capped = { ...budget, spentUsd: "1000" };
  const later = { ...capped, resetsAt: "2028-02-01T00:00:00.000Z" };
  expect(apiBudgetRefusal(now, true, capped, later)).toEqual({
    code: "budget_exhausted",
    scope: "template",
    resetsAt: later.resetsAt,
  });
  expect(apiBudgetRefusal(now, true, { ...capped, resetsAt: null }, later)).toEqual({
    code: "budget_exhausted",
    scope: "account",
    resetsAt: null,
  });
});

test("a reset requires the new period's spend and ignores unpriced usage from earlier periods", () => {
  const prior = { ...budget, hasUnpricedUsage: true };
  expect(apiBudgetRefusal(now, true, undefined, prior)).toEqual({ code: "pricing_unknown" });
  expect(apiBudgetRefusal(reset, true, undefined, prior)).toEqual({ code: "budget_unavailable", scope: "template" });
  const current = { ...budget, ...budgetPeriod({ frequency: "daily", anchor }, reset), spentUsd: "0" };
  expect(apiBudgetRefusal(reset, true, undefined, current)).toBeUndefined();
  expect(apiBudgetRefusal(reset, false, undefined, current)).toEqual({ code: "pricing_unknown" });
});

test.each([
  ["daily", now, "2028-01-30T14:00:00.000Z", anchor],
  ["daily", reset, anchor, "2028-02-01T14:00:00.000Z"],
  ["weekly", reset, anchor, "2028-02-07T14:00:00.000Z"],
  ["monthly", Date.parse("2028-02-29T14:00:00Z"), "2028-02-29T14:00:00.000Z", "2028-03-31T14:00:00.000Z"],
  ["monthly", Date.parse("2029-01-01T00:00:00Z"), "2028-12-31T14:00:00.000Z", "2029-01-31T14:00:00.000Z"],
  ["once", now, null, anchor],
  ["once", reset, anchor, null],
] as const)("%s period at %s", (frequency, time, startsAt, resetsAt) => {
  expect(budgetPeriod(budgetResetSchema.parse({ frequency, anchor }), time)).toEqual({ startsAt, resetsAt });
});

test("a permanent cap has no time boundary and malformed amounts never authorize spending", () => {
  const period = budgetPeriod({ frequency: "never" }, now);
  expect(period).toEqual({ startsAt: null, resetsAt: null });
  expect(apiBudgetRefusal(now, true, { ...budget, ...period, spentUsd: "NaN" })).toEqual({
    code: "budget_unavailable",
    scope: "account",
  });
});

test("the same subscription can be tried again under a different model and threshold", () => {
  const candidates = new Map([["a", subscription(95)]]);
  const repeated = [0, 90, 100].map((thresholdPercent) => ({
    credentialId: "a",
    credentialVersion: 1,
    thresholdPercent,
    model: "model-" + thresholdPercent,
  }));
  const result = chooseTemplateAccount("codex", "standard", repeated, { now, candidates });
  expect(result).toMatchObject({ kind: "account", credentialId: "a", model: "model-100" });
  expect(result.skips.map((skip) => skip.reason.code)).toEqual(["invalid_quota_threshold", "account_low_quota"]);
});

import { apiBudgetRefusal, type BudgetScope, budgetPeriod } from "@armada/core/accounts";
import type { ApiBudgetSummary } from "@armada/core/contract";

export type BudgetRead = Promise<Record<string, ApiBudgetSummary> | null>;

export function utcAnchor(value: string) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(value);
  return match && `${match[1]}:${match[2] ?? "00"}.${(match[3] ?? "").padEnd(3, "0")}Z`;
}

export function nextReset(frequency: ApiBudgetSummary["reset"]["frequency"], value: string, now: number) {
  if (frequency === "never") return null;
  const anchor = utcAnchor(value);
  if (!anchor || !Number.isFinite(Date.parse(anchor)) || new Date(anchor).toISOString() !== anchor) return undefined;
  return budgetPeriod({ frequency, anchor }, now).resetsAt;
}

export function budgetStatus(scope: BudgetScope, budget: ApiBudgetSummary, now: number) {
  const limit = { ...budget, hasUnpricedUsage: budget.unpricedTurns > 0 };
  const refusal =
    scope === "account" ? apiBudgetRefusal(now, true, limit) : apiBudgetRefusal(now, true, undefined, limit);
  switch (refusal?.code) {
    case "budget_exhausted":
      return "Limit reached. New API work is blocked.";
    case "pricing_unknown":
      return "Some usage has no price. New API work is blocked.";
    case "budget_unavailable":
      return "Refresh to see the current period.";
    default:
      return null;
  }
}

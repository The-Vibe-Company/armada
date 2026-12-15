import type { BudgetReset } from "./contract/accounts.ts";

export interface BudgetPeriod {
  startsAt: string | null;
  resetsAt: string | null;
}

export const budgetPeriod: (reset: BudgetReset, now: number) => BudgetPeriod = (reset, now) => {
  if (!Number.isFinite(new Date(now).getTime())) throw new RangeError("Invalid budget clock.");
  if (reset.frequency === "never") return { startsAt: null, resetsAt: null };
  const anchor = new Date(reset.anchor);
  const at = anchor.getTime();
  if (!Number.isFinite(at)) throw new RangeError("Invalid reset anchor.");
  if (reset.frequency === "once") {
    return now < at
      ? { startsAt: null, resetsAt: anchor.toISOString() }
      : { startsAt: anchor.toISOString(), resetsAt: null };
  }
  if (reset.frequency === "monthly") {
    const current = new Date(now);
    const boundary = (offset: number) => {
      const result = new Date(at);
      result.setUTCFullYear(current.getUTCFullYear(), current.getUTCMonth() + offset + 1, 0);
      result.setUTCDate(Math.min(anchor.getUTCDate(), result.getUTCDate()));
      return result;
    };
    const month = now < boundary(0).getTime() ? -1 : 0;
    return { startsAt: boundary(month).toISOString(), resetsAt: boundary(month + 1).toISOString() };
  }
  const interval = (reset.frequency === "weekly" ? 7 : 1) * 86_400_000;
  const start = at + Math.floor((now - at) / interval) * interval;
  return { startsAt: new Date(start).toISOString(), resetsAt: new Date(start + interval).toISOString() };
};

export interface ApiBudget extends BudgetPeriod {
  capUsd: string;
  spentUsd: string;
  hasUnpricedUsage: boolean;
}

export type BudgetScope = "account" | "template";
export type BudgetRefusal =
  | { code: "budget_exhausted"; scope: BudgetScope; resetsAt: string | null }
  | { code: "budget_unavailable"; scope: BudgetScope }
  | { code: "pricing_unknown" };

function usdUnits(value: string) {
  if (typeof value !== "string" || !/^\d+(?:\.\d{1,18})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(18, "0"));
}

export const apiBudgetRefusal: (
  now: number,
  priced: boolean,
  account?: ApiBudget,
  template?: ApiBudget,
) => BudgetRefusal | undefined = (now, priced, account, template) => {
  let exhausted: Extract<BudgetRefusal, { code: "budget_exhausted" }> | undefined;
  let unpriced = false;
  for (const [scope, budget] of [
    ["account", account],
    ["template", template],
  ] as const) {
    if (!budget) continue;
    const { startsAt, resetsAt } = budget;
    const spent = usdUnits(budget.spentUsd);
    const cap = usdUnits(budget.capUsd);
    if (
      cap === null ||
      spent === null ||
      (startsAt !== null && !(Date.parse(startsAt) <= now)) ||
      (resetsAt !== null && !(now < Date.parse(resetsAt)))
    )
      return { code: "budget_unavailable", scope };
    if (
      spent >= cap &&
      (!exhausted ||
        (exhausted.resetsAt !== null && (resetsAt === null || Date.parse(resetsAt) > Date.parse(exhausted.resetsAt))))
    ) {
      exhausted = { code: "budget_exhausted", scope, resetsAt };
    }
    unpriced ||= !priced || budget.hasUnpricedUsage;
  }
  return exhausted ?? (unpriced ? { code: "pricing_unknown" } : undefined);
};

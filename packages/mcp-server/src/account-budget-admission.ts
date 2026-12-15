import { type AccountRefusal, API_FAILURE_HELP, type CredentialKind, type Harness } from "@armada/core";
import { type ApiBudget, apiBudgetRefusal } from "@armada/core/accounts";
import { API_BUDGET_KINDS } from "@armada/core/harnesses";
import { type CredentialBinding, createSqlSandboxStore, type Sql, VaultError } from "@armada/core/server";
import { BUDGET_COLUMNS, type BudgetRow, measureBudgets } from "./account-budgets.ts";
import { unmeasuredUsage } from "./account-spend.ts";
import { admittedTurnContexts } from "./turn-pricing.ts";

export function supportsApiBudget(kind: CredentialKind) {
  return API_BUDGET_KINDS.some((candidate) => candidate === kind);
}

export async function lockApiBudgets(
  tx: Sql,
  ids: readonly string[],
  source: { sandboxId: string } | { templateId: string },
  clock: () => number = Date.now,
) {
  const accounts = new Map<string, ApiBudget>();
  let template: ApiBudget | undefined;
  if (!ids.length) return { accounts, template, now: clock() };
  // WARNING: Budget creation locks its parent. Callers hold the authorized account rows first.
  const {
    rows: [target],
  } = await tx.query<{ id: string }>(
    "templateId" in source
      ? "select id from public.launch_templates where id=$1 for share"
      : `select t.id from public.launch_templates t join public.template_launch_requests r on r.template_id=t.id
         where r.sandbox_id=$1 for share of t`,
    ["templateId" in source ? source.templateId : source.sandboxId],
  );
  const { rows } = await tx.query<BudgetRow>(
    `select ${BUDGET_COLUMNS} from public.account_api_budgets b
     where b.account_id=any($1::uuid[]) or b.template_id=$2 order by b.id for update`,
    [ids, target?.id ?? null],
  );
  // WARNING: Read the committed ledger in a fresh statement after the publisher's ordered locks.
  const now = clock();
  const usage = await measureBudgets(tx, rows, now);
  for (const [index, row] of rows.entries()) {
    const { startsAt, resetsAt, capUsd, spentUsd, unpricedTurns } = usage[index]!;
    const budget = { startsAt, resetsAt, capUsd, spentUsd, hasUnpricedUsage: unpricedTurns > 0 };
    if (row.account_id) accounts.set(row.account_id, budget);
    else template = budget;
  }
  return { accounts, template, now };
}

function budgetBilling(binding: CredentialBinding, harness: Harness, model: string | null, book: unknown) {
  const [quote] = admittedTurnContexts(book, [{ ...unmeasuredUsage("budget"), model }], harness);
  if (!quote || quote.credentialId !== binding.credentialId || quote.credentialVersion !== binding.credentialVersion)
    return;
  if (harness === "antigravity" && quote.billing === "subscription") return quote.billing;
  if (quote.billing === "per_token" && quote.snapshot?.rates.input != null && quote.snapshot.rates.output != null)
    return quote.billing;
}

export function pricedModel(binding: CredentialBinding, harness: Harness, model: string, book: unknown) {
  return budgetBilling(binding, harness, model, book) === "per_token";
}

type Refusal = NonNullable<ReturnType<typeof apiBudgetRefusal>>;
export function isBudgetRefusal(reason: AccountRefusal): reason is Refusal {
  return (
    reason.code === "budget_exhausted" || reason.code === "budget_unavailable" || reason.code === "pricing_unknown"
  );
}

export function budgetError(reason: Refusal) {
  const message =
    reason.code === "budget_exhausted"
      ? `The ${reason.scope} API budget has been reached.${reason.resetsAt ? ` It resets at ${reason.resetsAt}.` : " Choose a subscription or adjust the limit."}`
      : API_FAILURE_HELP[reason.code];
  return new VaultError(reason.code, message);
}

export function budgetRefusal(
  budgets: Awaited<ReturnType<typeof lockApiBudgets>>,
  binding: CredentialBinding,
  model: string | undefined,
  pricing: { harness: Harness; book: unknown } | undefined,
) {
  const account = budgets.accounts.get(binding.credentialId);
  if (!account && !budgets.template) return;
  const billing = pricing && budgetBilling(binding, pricing.harness, model ?? null, pricing.book);
  if (billing === "subscription") return;
  return apiBudgetRefusal(budgets.now, billing === "per_token", account, budgets.template);
}

export async function checkApiBudget(
  tx: Sql,
  binding: CredentialBinding,
  sandboxId: string,
  model: string | undefined,
  pricing: { harness: Harness; book: unknown } | undefined,
  clock: () => number = Date.now,
) {
  const budgets = await lockApiBudgets(tx, [binding.credentialId], { sandboxId }, clock);
  const refusal = budgetRefusal(budgets, binding, model, pricing);
  if (refusal) throw budgetError(refusal);
}

export async function sandboxBudgetRefusal(
  tx: Sql,
  sandboxId: string,
  binding: CredentialBinding,
  harness: Harness,
  model: string | null | undefined,
  clock: () => number = Date.now,
) {
  const budgets = await lockApiBudgets(tx, [binding.credentialId], { sandboxId }, clock);
  if (!budgets.template && !budgets.accounts.has(binding.credentialId)) return;
  const book = await createSqlSandboxStore(tx, { turnModels: true }).captureUsagePricingContext!(sandboxId);
  return budgetRefusal(budgets, binding, model ?? undefined, { harness, book });
}

import type { AccountRefusal, GoldenActor, LaunchTemplate, TemplateDefinition } from "@armada/core";
import { chooseTemplateAccount, type TemplateAccountCandidate } from "@armada/core/accounts";
import type { AccountQuotaPayload } from "@armada/core/model-quota";
import { createSqlVaultStore, isRecord, type Sql, VaultError } from "@armada/core/server";
import {
  budgetError,
  isBudgetRefusal,
  lockApiBudgets,
  pricedModel,
  supportsApiBudget,
} from "./account-budget-admission.ts";
import { AccountCapacityRefusal, checkAccountLimits } from "./account-capacity.ts";
import { dockerPoolOpenCodeModel } from "./docker-launch-account.ts";
import { readPoolAccounts } from "./launch-account-pool.ts";
import { launchCredentials } from "./launch-credentials.ts";

type ConfirmCapacity = () => Promise<{ pending: boolean } | undefined>;

export type RecoverTemplateCapacity = (
  accountId: string,
  model: string | undefined,
) => Promise<{ settled: boolean; pending: boolean; confirm?: ConfirmCapacity } | undefined>;

export async function selectTemplateAccount(
  tx: Sql,
  actor: GoldenActor,
  templateId: string,
  scope: LaunchTemplate["scope"],
  definition: TemplateDefinition,
  encryptionKey: string | undefined,
  sandboxId: string | null = null,
  clock: () => number = Date.now,
  recover?: RecoverTemplateCapacity,
) {
  const { harness, accountSteps: steps } = definition;
  if (!steps?.length) throw new VaultError("invalid", "This template has no account steps.");
  const ids = [...new Set(steps.map((step) => step.credentialId))];
  const visible = await readPoolAccounts(tx, actor.userId, ids, clock(), actor.orgId, true);
  const rows = [...visible.values()].filter((row) => scope === "personal" || row.scope === "org");
  const budgets = await lockApiBudgets(
    tx,
    rows.filter((row) => supportsApiBudget(row.kind)).map((row) => row.id),
    { templateId },
    clock,
  );
  const resolver = launchCredentials(createSqlVaultStore(tx), encryptionKey);
  const candidates = new Map<string, TemplateAccountCandidate>();
  for (const row of rows) {
    if (row.status !== "active" || !row.harnesses.includes(harness)) continue;
    const { quota_payload: quota, lowQuota: _lowQuota, api: _api, ...candidate } = row;
    const windows =
      isRecord(quota) && quota.unavailable !== true && Array.isArray(quota.windows)
        ? (quota as unknown as AccountQuotaPayload).windows
        : [];
    const budget = budgets.accounts.get(row.id);
    const pricedModels = new Set<string>();
    const models: string[] = [];
    let metered = supportsApiBudget(row.kind);
    const requested = steps.filter((step) => step.credentialId === row.id && step.credentialVersion === row.version);
    if (!requested.length) continue;
    if (
      (metered && (budget || budgets.template)) ||
      row.kind === "antigravity" ||
      row.kind === "morph" ||
      row.kind === "zai" ||
      harness === "opencode"
    ) {
      const pin = { credentialId: row.id, credentialVersion: row.version };
      try {
        const credentials = await resolver.resolve(actor, harness, row.id, row.version);
        if (row.kind === "antigravity") metered = credentials.usagePricing?.billing !== "subscription";
        for (const step of requested) {
          const model = step.model ?? definition.model;
          const allowed = credentials.morphModels ?? credentials.zaiModels;
          if (
            harness === "opencode"
              ? dockerPoolOpenCodeModel(credentials.env, model) !== model
              : allowed && !allowed.includes(model)
          )
            continue;
          models.push(model);
          if (pricedModel(pin, harness, model, credentials.usagePricing)) pricedModels.add(model);
        }
      } catch (error) {
        if (error instanceof VaultError && ["credential_refused", "invalid", "missing_credential"].includes(error.code))
          continue;
        throw error;
      }
    } else models.push(...requested.map((step) => step.model ?? definition.model));
    const base = { ...candidate, models };
    candidates.set(
      row.id,
      metered
        ? { ...base, billing: "per_token", api: { pricedModels, ...(budget ? { budget } : {}) } }
        : { ...base, billing: "subscription", windows },
    );
  }
  const facts = {
    now: budgets.now,
    allowOrgScope: true,
    canWait: sandboxId !== null,
    ...(budgets.template ? { templateBudget: budgets.template } : {}),
  };
  const confirmations: ConfirmCapacity[] = [];
  let pending = false;
  let needsRecount = false;
  const select = async (inspect?: RecoverTemplateCapacity) => {
    const available = new Map(candidates);
    const choose = () => chooseTemplateAccount(harness, definition.model, steps, { ...facts, candidates: available });
    let decision = choose();
    while (decision.kind === "account") {
      const { credentialId, model } = decision;
      const row = visible.get(credentialId)!;
      try {
        await checkAccountLimits(tx, row, credentialId, sandboxId, model, async (limit) => {
          const result = await inspect?.(credentialId, limit);
          if (result?.confirm) confirmations.push(result.confirm);
          pending ||= !!result?.pending;
          return !!result?.settled;
        });
        break;
      } catch (error) {
        if (!(error instanceof AccountCapacityRefusal)) throw error;
        if (inspect) needsRecount = true;
        const candidate = available.get(credentialId)!;
        available.set(credentialId, { ...candidate, fullModels: new Set([...(candidate.fullModels ?? []), model]) });
        decision = choose();
      }
    }
    return decision;
  };
  let decision = await select(recover);
  for (const confirm of confirmations) {
    if (decision.kind !== "refuse" || pending) break;
    const result = await confirm();
    needsRecount = !result;
    if (!result) continue;
    pending = result.pending;
    decision = await select();
  }
  // WARNING: A concurrent ACK can release capacity between the count and an empty hold lookup.
  if (decision.kind === "refuse" && !pending && needsRecount) decision = await select();
  if (decision.kind === "account") return { index: decision.skips.length, ...decision };
  if (pending || decision.kind === "wait")
    throw new AccountCapacityRefusal("account_full", "Waiting for a template account slot.");
  const reasons = decision.skips.map(({ reason }) => reason);
  const budget = reasons.find(isBudgetRefusal);
  if (budget) throw budgetError(budget);
  const quota = reasons.find(
    (reason): reason is Extract<AccountRefusal, { code: "account_low_quota" }> => reason.code === "account_low_quota",
  );
  if (quota)
    throw new VaultError(
      "account_low_quota",
      `No template account is eligible. A subscription has reached its threshold${quota.resetsAt ? ` until ${quota.resetsAt}` : ""}.`,
    );
  throw new VaultError(
    "credential_refused",
    "No template account is eligible. Check account versions, model compatibility, capacity and reset times.",
  );
}

import { type ApiBudget, apiBudgetRefusal, type BudgetRefusal } from "./api-budget.ts";
import type { Harness } from "./contract.ts";
import type { CredentialScope } from "./database.types.ts";
import { findLowQuotaBlockingWindow, type QuotaWindow } from "./model-quota.ts";
import { MODEL_CATALOG } from "./models.ts";

export interface AccountPool {
  harness: Harness;
  credentialIds: readonly string[];
  model?: string | null | undefined;
}

export interface AccountCandidate {
  scope: CredentialScope;
  version: number;
  status: string;
  expiresAt?: string | null | undefined;
  harnesses: readonly Harness[];
  models?: readonly string[];
  exhaustion?: { version: number; code: string; resetsAt: string | null };
  lowQuota?: { label: string; usedPercent: number | null; resetsAt: string | null };
  api?: { pricedModels: ReadonlySet<string>; budget?: ApiBudget };
  accountFull?: boolean;
  fullModels?: ReadonlySet<string>;
}

export type AccountRefusal =
  | {
      code:
        | "account_unavailable"
        | "account_inactive"
        | "account_expired"
        | "account_version_changed"
        | "incompatible_harness"
        | "incompatible_model"
        | "invalid_quota_threshold"
        | "account_full"
        | "model_full";
    }
  | { code: "account_exhausted"; exhaustionCode: string; resetsAt: string }
  | { code: "account_low_quota"; label: string; usedPercent: number | null; resetsAt: string | null }
  | BudgetRefusal;

export interface AccountSkip {
  credentialId: string;
  reason: AccountRefusal;
}

type AccountChoice = { model: string; skips: AccountSkip[] } & (
  | { kind: "account"; credentialId: string; credentialVersion: number }
  | { kind: "wait" | "refuse" }
);

interface SelectionFacts {
  now: number;
  candidates: ReadonlyMap<string, AccountCandidate | TemplateAccountCandidate>;
  allowOrgScope?: boolean;
  canWait?: boolean;
  templateBudget?: ApiBudget;
  force?: boolean;
}
interface AccountPoolFacts extends Omit<SelectionFacts, "templateBudget"> {
  candidates: ReadonlyMap<string, AccountCandidate>;
  explicit?: { credentialId: string; credentialVersion?: number };
}

export const choose: (pool: AccountPool, requestedModel: string | undefined, facts: AccountPoolFacts) => AccountChoice =
  (pool, requestedModel, facts) => {
    const model =
      requestedModel ?? (facts.explicit ? undefined : pool.model) ?? MODEL_CATALOG[pool.harness].defaultModel;
    const steps = facts.explicit ? [facts.explicit] : pool.credentialIds.map((credentialId) => ({ credentialId }));
    return selectAccount(pool.harness, model, steps, facts.explicit ? { ...facts, allowOrgScope: true } : facts);
  };

export interface TemplateAccountStep {
  credentialId: string;
  credentialVersion: number;
  model?: string;
  thresholdPercent?: number;
}

export type TemplateAccountCandidate = Omit<AccountCandidate, "lowQuota" | "api"> &
  (
    | { billing: "subscription"; windows: readonly QuotaWindow[] }
    | { billing: "per_token"; api: NonNullable<AccountCandidate["api"]> }
  );

interface TemplateAccountFacts extends Omit<SelectionFacts, "force"> {
  candidates: ReadonlyMap<string, TemplateAccountCandidate>;
}

export function chooseTemplateAccount(
  harness: Harness,
  model: string,
  steps: readonly TemplateAccountStep[],
  facts: TemplateAccountFacts,
) {
  return selectAccount(harness, model, steps, { ...facts, force: false });
}

type SelectionStep = Omit<TemplateAccountStep, "credentialVersion"> & { credentialVersion?: number };

const selectAccount: (
  harness: Harness,
  fallbackModel: string,
  steps: readonly SelectionStep[],
  facts: SelectionFacts,
) => AccountChoice = (harness, fallbackModel, steps, facts) => {
  const skips: AccountSkip[] = [];
  for (const step of steps) {
    const { credentialId, credentialVersion, thresholdPercent } = step;
    const candidate = facts.candidates.get(credentialId);
    if (!candidate || (!facts.allowOrgScope && candidate.scope !== "user")) {
      skips.push({ credentialId, reason: { code: "account_unavailable" } });
      continue;
    }
    const model = step.model ?? fallbackModel;
    const reason = accountIneligibility(candidate, harness, facts.now, credentialVersion, {
      model,
      force: facts.force,
      thresholdPercent,
      templateBudget: facts.templateBudget,
    });
    if (!reason) return { kind: "account", credentialId, credentialVersion: candidate.version, model, skips };
    skips.push({ credentialId, reason });
  }
  const capacityOnly =
    skips.length > 0 && skips.every(({ reason }) => reason.code === "account_full" || reason.code === "model_full");
  return { kind: facts.canWait && capacityOnly ? "wait" : "refuse", model: fallbackModel, skips };
};

export const accountIneligibility: (
  candidate: AccountCandidate | TemplateAccountCandidate,
  harness: Harness,
  now: number,
  version?: number,
  options?: {
    model?: string;
    force?: boolean | undefined;
    thresholdPercent?: number | undefined;
    templateBudget?: ApiBudget | undefined;
  },
) => AccountRefusal | undefined = (candidate, harness, now, version, options = {}) => {
  const { model, force, thresholdPercent, templateBudget } = options;
  if (!candidate.harnesses.includes(harness)) return { code: "incompatible_harness" };
  if (candidate.status !== "active") return { code: "account_inactive" };
  if (candidate.expiresAt && Date.parse(candidate.expiresAt) <= now) return { code: "account_expired" };
  if (version !== undefined && candidate.version !== version) return { code: "account_version_changed" };
  if (model !== undefined && candidate.models && !candidate.models.includes(model))
    return { code: "incompatible_model" };

  const exhaustion = candidate.exhaustion;
  if (exhaustion?.version === candidate.version && exhaustion.resetsAt && Date.parse(exhaustion.resetsAt) > now) {
    return { code: "account_exhausted", exhaustionCode: exhaustion.code, resetsAt: exhaustion.resetsAt };
  }

  if (
    thresholdPercent !== undefined &&
    !(Number.isFinite(thresholdPercent) && thresholdPercent > 0 && thresholdPercent <= 100)
  ) {
    return { code: "invalid_quota_threshold" };
  }
  const blocking =
    "billing" in candidate
      ? candidate.billing === "subscription" && findLowQuotaBlockingWindow(candidate.windows, now, thresholdPercent)
      : candidate.lowQuota;
  if (!force && blocking) {
    const { label, usedPercent, resetsAt } = blocking;
    return { code: "account_low_quota", label, usedPercent, resetsAt };
  }
  if ("api" in candidate && candidate.api) {
    const { pricedModels, budget } = candidate.api;
    const refusal = apiBudgetRefusal(now, model !== undefined && pricedModels.has(model), budget, templateBudget);
    if (refusal) return refusal;
  }
  if (candidate.accountFull) return { code: "account_full" };
  if (model !== undefined && candidate.fullModels?.has(model)) return { code: "model_full" };
};

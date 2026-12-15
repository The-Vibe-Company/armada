import {
  type AccountCandidate,
  type AccountPool,
  type AccountRefusal,
  type AccountSkip,
  type CredentialKind,
  type CredentialScope,
  choose,
  HARNESS_KINDS,
  type Harness,
  harnessesForCredential,
  LaunchError,
  MODEL_CATALOG,
  OPENCODE_CONNECTION_PROVIDER,
  type UsagePricingContext,
  VaultError,
} from "@armada/core";
import { formatLowQuotaLaunchRefusal } from "@armada/core/model-quota";
import type { Sql } from "@armada/core/server";
import {
  budgetError,
  budgetRefusal,
  isBudgetRefusal,
  lockApiBudgets,
  supportsApiBudget,
} from "./account-budget-admission.ts";
import {
  AccountCapacityRefusal,
  blockingLowQuotaWindow,
  type CapacityAccount,
  checkAccountLimits,
} from "./account-capacity.ts";

export interface LaunchAccountDefault {
  credentialId: string | null;
  credentialIds: string[];
  model: string | null;
}

export async function readLaunchAccountDefault(sql: Sql, userId: string, harness: Harness) {
  return (
    await sql.query<LaunchAccountDefault>(
      `select credential_id as "credentialId", credential_ids as "credentialIds", model
       from public.agent_defaults where user_id=$1 and harness=$2`,
      [userId, harness],
    )
  ).rows[0];
}

export async function readOrgFailoverPool(
  sql: Sql,
  userId: string,
  orgId: string,
  harness: Harness,
  preferredId?: string | null,
) {
  const kinds = HARNESS_KINDS[harness];
  const personal = await sql.query<{ id: string }>(
    `select id from public.credentials
     where scope='user' and owner_id=$1 and status='active'
       and (expires_at is null or expires_at>clock_timestamp())
       and kind::text=any($2::text[]) limit 1`,
    [userId, kinds],
  );
  if (personal.rows.length && (!preferredId || personal.rows.some((row) => row.id === preferredId))) return undefined;
  const { rows } = await sql.query<{ id: string; kind: CredentialKind; is_default: boolean }>(
    `select id, kind, is_default from public.credentials
     where scope='org' and owner_id=$1 and status='active'
       and (expires_at is null or expires_at>clock_timestamp())
       and kind::text=any($2::text[])
     order by is_default desc, id asc`,
    [orgId, kinds],
  );
  if (rows.length < 2) return undefined;
  const preferred = preferredId ? rows.find((row) => row.id === preferredId) : undefined;
  const defaults = rows.filter((row) => row.is_default);
  const distinctKinds = new Set(rows.map((row) => row.kind));
  const primary = preferred ?? (defaults.length === 1 ? defaults[0] : distinctKinds.size === 1 ? rows[0] : undefined);
  if (!primary) return undefined;
  const sameKind = rows.filter((row) => row.kind === primary.kind);
  if (sameKind.length < 2) return undefined;
  return [primary.id, ...sameKind.filter((row) => row.id !== primary.id).map((row) => row.id)];
}

export async function readPoolAccounts(
  sql: Sql,
  userId: string,
  ids: readonly string[],
  nowMs: number,
  orgId?: string,
  lock = false,
) {
  const { rows } = await sql.query<
    CapacityAccount & {
      id: string;
      scope: CredentialScope;
      kind: CredentialKind;
      version: number;
      status: string;
      expires_at: Date | string | null;
      code: string | null;
      resets_at: Date | string | null;
      quota_payload: unknown;
    }
  >(
    `select c.id,c.scope::text as scope,c.kind,c.name,c.version,c.status,c.expires_at,c.max_agents,c.model_limits,e.code,e.resets_at,
            q.payload as quota_payload
     from public.credentials c
     left join public.account_exhaustion e on e.account_id=c.id and e.account_version=c.version
     left join public.account_quota q on q.account_id=c.id and q.account_version=c.version
     where c.id=any($1::uuid[]) and ((c.scope='user' and c.owner_id=$2)${orgId ? " or (c.scope='org' and c.owner_id=$3)" : ""})
       ${lock ? "order by c.id for update of c" : ""}`,
    orgId ? [ids, userId, orgId] : [ids, userId],
  );
  return new Map(
    rows.map((row) => {
      const blocking = blockingLowQuotaWindow(row.quota_payload, nowMs);
      const candidate: AccountCandidate = {
        scope: row.scope,
        version: row.version,
        status: row.status,
        expiresAt: row.expires_at == null ? null : new Date(row.expires_at).toISOString(),
        harnesses: harnessesForCredential(row.kind),
        ...(row.code && row.resets_at != null
          ? { exhaustion: { version: row.version, code: row.code, resetsAt: new Date(row.resets_at).toISOString() } }
          : {}),
        ...(blocking
          ? { lowQuota: { label: blocking.label, usedPercent: blocking.usedPercent, resetsAt: blocking.resetsAt } }
          : {}),
      };
      return [row.id, { ...row, ...candidate }];
    }),
  );
}

export async function chooseLaunchPoolAccount(
  sql: Sql,
  userId: string,
  harness: Harness,
  preference: LaunchAccountDefault,
  now: () => number,
  force = false,
  orgId?: string,
) {
  const { credentialIds, model } = preference;
  const current = now();
  const candidates = await readPoolAccounts(sql, userId, credentialIds, current, orgId);
  const decision = choose({ harness, credentialIds, model }, undefined, {
    candidates,
    now: current,
    force,
    ...(orgId ? { allowOrgScope: true } : {}),
  });
  if (decision.kind === "account") return decision;
  throw poolRefusal(decision.skips, candidates);
}

function poolRefusal(skips: AccountSkip[], candidates?: ReadonlyMap<string, { name: string | null }>) {
  const budget = skips.map(({ reason }) => reason).find(isBudgetRefusal);
  if (budget) return budgetError(budget);
  const lowQuota = skips.filter(
    (skip): skip is AccountSkip & { reason: Extract<AccountRefusal, { code: "account_low_quota" }> } =>
      skip.reason.code === "account_low_quota",
  );
  if (lowQuota.length > 0 && lowQuota.length === skips.length) {
    if (lowQuota.length === 1) {
      const only = lowQuota[0]!;
      const name = candidates?.get(only.credentialId)?.name?.trim() || "Selected account";
      return new VaultError("account_low_quota", formatLowQuotaLaunchRefusal(name, only.reason));
    }
    const details = lowQuota.map(({ credentialId, reason }, i) => {
      const name = candidates?.get(credentialId)?.name?.trim() || `#${i + 1}`;
      const pct = reason.usedPercent;
      const rem =
        typeof pct === "number" && Number.isFinite(pct) ? `${Math.round(Math.max(0, 100 - pct) * 10) / 10}%` : "<= 10%";
      return `${name} (${rem} remaining on ${reason.label}${reason.resetsAt ? `, resets at ${reason.resetsAt}` : ""})`;
    });
    return new VaultError(
      "account_low_quota",
      `All accounts in the launch pool have 10% or less quota remaining: ${details.join("; ")}. Wait for a reset, choose another account, or pass --force (API: force: true) to launch anyway.`,
    );
  }
  const reasons = skips.map(({ reason }, i) => {
    if (reason.code === "account_exhausted") return `#${i + 1}: exhausted until ${reason.resetsAt}`;
    if (reason.code === "account_low_quota") {
      const reset = reason.resetsAt ? ` until ${reason.resetsAt}` : "";
      return `#${i + 1}: low quota on ${reason.label}${reset}`;
    }
    return `#${i + 1}: ${reason.code}`;
  });
  return new VaultError("credential_refused", `No eligible account in the launch pool (${reasons.join(", ")}).`);
}

export async function admitAccount<
  T extends { credentialVersion: number; model: string; usagePricing?: UsagePricingContext },
>(
  tx: Sql,
  userId: string,
  pool: AccountPool,
  sandboxId: string,
  prepared: ReadonlyMap<string, T>,
  force = false,
  clock: () => number = Date.now,
  orgId?: string,
) {
  // WARNING: Keep lock acquisition in ID order and read capacity after the lock statement.
  const locked = await tx.query<{ id: string }>(
    `select id from public.credentials
     where id=any($1::uuid[]) and ((scope='user' and owner_id=$2)${orgId ? " or (scope='org' and owner_id=$3)" : ""}) order by id for update`,
    orgId ? [pool.credentialIds, userId, orgId] : [pool.credentialIds, userId],
  );
  const ids = locked.rows.map(({ id }) => id);
  const candidates = await readPoolAccounts(tx, userId, ids, clock(), orgId);
  const apiIds = ids.filter((id) => {
    const account = candidates.get(id);
    return account && supportsApiBudget(account.kind);
  });
  const budgets = await lockApiBudgets(tx, apiIds, { sandboxId }, clock);
  const now = budgets.now;
  const skips: AccountSkip[] = [];
  for (const credentialId of pool.credentialIds) {
    const decision = choose({ ...pool, credentialIds: [credentialId] }, undefined, {
      candidates,
      now,
      force,
      ...(orgId ? { allowOrgScope: true } : {}),
    });
    if (decision.kind !== "account") {
      skips.push(...decision.skips);
      continue;
    }
    const candidate = prepared.get(credentialId);
    if (!candidate) {
      skips.push({ credentialId, reason: { code: "incompatible_model" } });
      continue;
    }
    if (candidate.credentialVersion !== decision.credentialVersion) {
      skips.push({ credentialId, reason: { code: "account_version_changed" } });
      continue;
    }
    if (supportsApiBudget(candidates.get(credentialId)!.kind)) {
      const reason = budgetRefusal(budgets, decision, candidate.model, {
        harness: pool.harness,
        book: candidate.usagePricing,
      });
      if (reason) {
        skips.push({ credentialId, reason });
        continue;
      }
    }
    try {
      await checkAccountLimits(tx, candidates.get(credentialId)!, credentialId, sandboxId, candidate.model);
      return { credentialId, candidate, skips };
    } catch (error) {
      if (!(error instanceof AccountCapacityRefusal)) throw error;
      skips.push({ credentialId, reason: { code: error.reason } });
    }
  }
  throw poolRefusal(skips, candidates);
}

function poolCandidateRefused(error: unknown) {
  if (error instanceof VaultError) return ["credential_refused", "missing_credential", "invalid"].includes(error.code);
  return (
    error instanceof LaunchError &&
    error.code === "invalid_request" &&
    (error.message.startsWith("Choose a Morph plan model") ||
      error.message.startsWith("An OpenCode key requires an explicit") ||
      error.message.startsWith(`Choose an ${OPENCODE_CONNECTION_PROVIDER}/<model>`))
  );
}

export async function preparePoolCandidates<T>(
  sql: Sql,
  userId: string,
  pool: AccountPool,
  prepare: (credentialId: string, model: string) => Promise<T | undefined>,
  force = false,
  clock: () => number = Date.now,
  orgId?: string,
) {
  const model = pool.model ?? MODEL_CATALOG[pool.harness].defaultModel;
  const prepared = new Map<string, T>();
  for (const credentialId of new Set(pool.credentialIds)) {
    try {
      const candidate = await prepare(credentialId, model);
      if (candidate) prepared.set(credentialId, candidate);
    } catch (error) {
      if (!poolCandidateRefused(error)) throw error;
    }
  }
  if (prepared.size) return prepared;

  const now = clock();
  const candidates = await readPoolAccounts(sql, userId, pool.credentialIds, now, orgId);
  throw poolRefusal(
    pool.credentialIds.flatMap((credentialId) => {
      const decision = choose({ ...pool, credentialIds: [credentialId] }, undefined, {
        candidates,
        now,
        force,
        ...(orgId ? { allowOrgScope: true } : {}),
      });
      const incompatible: AccountSkip = { credentialId, reason: { code: "incompatible_model" } };
      return decision.kind === "account" ? [incompatible] : decision.skips;
    }),
    candidates,
  );
}

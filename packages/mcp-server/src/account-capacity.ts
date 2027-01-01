import {
  type AccountRefusal,
  API_FAILURE_HELP,
  type CredentialKind,
  type Harness,
  harnessForCredential,
  LaunchError,
  type UsagePricingContext,
} from "@armada/core";
import {
  type AccountQuotaPayload,
  findLowQuotaBlockingWindow,
  formatLowQuotaLaunchRefusal,
} from "@armada/core/model-quota";
import {
  ACCOUNT_ACTIVE_WORK_PREDICATE,
  accountCapacityModelSql,
  accountWorkingCountSql,
  type CredentialBinding,
  isRecord,
  type Sql,
  VaultError,
} from "@armada/core/server";
import { activeBorrowGrantSql, assertActiveBorrowAllowance } from "./account-borrows.ts";
import { checkApiBudget, supportsApiBudget } from "./account-budget-admission.ts";

export interface CapacityAccount {
  name: string;
  max_agents: number | null;
  model_limits: Record<string, number>;
}

export function refuseBorrowedLaunch(): never {
  throw new LaunchError("borrowed_credit_unsupported", API_FAILURE_HELP.borrowed_credit_unsupported);
}

export interface LaunchAccountAuthorization {
  onBorrow?: (() => never) | undefined;
  thresholdPercent?: number | undefined;
  ownerId: string;
  orgId: string;
}

/** New allocations check quota health before reserving capacity for the resolved binding. */
export async function admitLaunchAccount(
  tx: Sql,
  binding: CredentialBinding,
  sandboxId: string,
  model?: string,
  now: () => number = Date.now,
  authorization?: LaunchAccountAuthorization,
  force = false,
  usagePricing?: UsagePricingContext,
  harness?: Harness,
) {
  const account = await lockLaunchAccount(tx, binding, now, authorization, force);
  if (supportsApiBudget(account.kind)) {
    const agent = harness ?? harnessForCredential(account.kind);
    await checkApiBudget(
      tx,
      binding,
      sandboxId,
      model,
      agent ? { harness: agent, book: usagePricing } : undefined,
      now,
    );
  }
  await reserveAccountCapacity(tx, account, binding.credentialId, sandboxId, model);
}

export async function lockAndCheckStartingLaunchAccount(
  tx: Sql,
  binding: CredentialBinding,
  sandboxId: string,
  model: string,
  authorization?: LaunchAccountAuthorization,
  now: () => number = Date.now,
  force = false,
) {
  const account = await lockLaunchAccount(tx, binding, now, authorization, force);
  await checkAccountLimits(tx, account, binding.credentialId, sandboxId, model);
  return account.kind;
}

export function blockingLowQuotaWindow(payload: unknown, nowMs: number, thresholdPercent?: number) {
  if (!isRecord(payload) || payload.unavailable === true || !Array.isArray(payload.windows)) return null;
  return findLowQuotaBlockingWindow((payload as unknown as AccountQuotaPayload).windows, nowMs, thresholdPercent);
}

async function lockLaunchAccount(
  tx: Sql,
  binding: CredentialBinding,
  now: () => number,
  authorization?: LaunchAccountAuthorization,
  force = false,
) {
  const currentNow = now();
  const authSql = authorization
    ? `and ((c.scope='user' and c.owner_id=$4::uuid) or (c.scope='org' and c.owner_id=$5::uuid) or ${activeBorrowGrantSql("c", "$4::uuid", "$5::uuid", "$3::timestamptz")})`
    : "";
  const params = [
    binding.credentialId,
    binding.credentialVersion,
    new Date(currentNow).toISOString(),
    ...(authorization ? [authorization.ownerId, authorization.orgId] : []),
  ];
  type Row = CapacityAccount & {
    kind: CredentialKind;
    scope: string;
    owner_id: string;
    resets_at: Date | string | null;
    quota_payload: unknown;
  };
  const account = (
    await tx.query<Row>(
      `select c.scope::text as scope,c.owner_id,c.name,c.max_agents,c.model_limits,c.kind,e.resets_at,q.payload as quota_payload from public.credentials c
       left join public.account_exhaustion e on e.account_id=c.id and e.account_version=c.version
       left join public.account_quota q on q.account_id=c.id and q.account_version=c.version
       where c.id=$1 and c.version=$2 and c.status='active'
         and (c.expires_at is null or c.expires_at > $3::timestamptz) ${authSql}
       for update of c`,
      params,
    )
  ).rows[0];
  if (!account) {
    throw new VaultError("credential_refused", "The selected credential is no longer available for this launch.");
  }
  const borrowed = authorization && account.scope === "user" && account.owner_id !== authorization.ownerId;
  if (borrowed) authorization.onBorrow?.();
  const reset = account.resets_at == null ? undefined : new Date(account.resets_at);
  if (reset && reset.getTime() > currentNow)
    throw new VaultError("conflict", `Account ${account.name} is exhausted until ${reset.toISOString()}.`);
  if (borrowed) {
    await assertActiveBorrowAllowance(
      tx,
      binding.credentialId,
      binding.credentialVersion,
      authorization.ownerId,
      authorization.orgId,
      account.name,
      account.quota_payload,
      currentNow,
    );
  } else if (!force || authorization?.thresholdPercent !== undefined) {
    const threshold = authorization?.thresholdPercent;
    const blocking = blockingLowQuotaWindow(account.quota_payload, currentNow, threshold);
    if (blocking && threshold !== undefined)
      throw new VaultError(
        "account_low_quota",
        `The selected template account reached its ${threshold}% usage threshold.`,
      );
    if (blocking) throw new VaultError("account_low_quota", formatLowQuotaLaunchRefusal(account.name, blocking));
  }
  return account;
}

export type RecoverCapacity = (accountId: string, model: string | undefined) => Promise<boolean | "pending">;

export async function admitAccountCapacity(
  tx: Sql,
  accountId: string,
  sandboxId: string,
  model?: string,
  recover?: RecoverCapacity,
) {
  const account = (
    await tx.query<CapacityAccount>(
      "select name,max_agents,model_limits from public.credentials where id=$1 for update",
      [accountId],
    )
  ).rows[0];
  if (account) await reserveAccountCapacity(tx, account, accountId, sandboxId, model, recover);
}

export async function releaseAccountCapacity(sql: Sql, sandboxId: string) {
  await sql.query("delete from public.account_agent_reservations where sandbox_id=$1", [sandboxId]);
}

async function reserveAccountCapacity(
  tx: Sql,
  account: CapacityAccount,
  accountId: string,
  sandboxId: string,
  model?: string,
  recover?: RecoverCapacity,
) {
  if (!Object.keys(account.model_limits ?? {}).length && account.max_agents == null) return;
  if (Object.keys(account.model_limits ?? {}).length)
    model ??= (await tx.query<{ model: string }>("select model from public.sandboxes where id=$1", [sandboxId])).rows[0]
      ?.model;
  const current = await tx.query(
    `select s.id from public.sandboxes s where s.id=$1 and s.credential_id=$2 and ${ACCOUNT_ACTIVE_WORK_PREDICATE}
     union select r.sandbox_id from public.account_agent_reservations r where r.sandbox_id=$1 and r.account_id=$2
       and not exists(select 1 from public.sandboxes ended where ended.id=r.sandbox_id
         and (ended.deleted_at is not null or ended.stopped_at is not null)
          and not exists(select 1 from public.account_turn_queue q where q.sandbox_id=ended.id
            and q.state='dispatching' and q.dispatch_generation=ended.lifecycle_generation))`,
    [sandboxId, accountId],
  );
  if (current.rows.length) return;
  await checkAccountLimits(tx, account, accountId, sandboxId, model, recover);
  await tx.query(
    "insert into public.account_agent_reservations(sandbox_id,account_id,model) values($1,$2,$3) on conflict(sandbox_id) do nothing",
    [sandboxId, accountId, model ?? null],
  );
}

export class AccountCapacityRefusal extends VaultError {
  constructor(
    readonly reason: Extract<AccountRefusal["code"], "account_full" | "model_full">,
    message: string,
  ) {
    super("conflict", message);
  }
}

export async function checkAccountLimits(
  tx: Sql,
  account: CapacityAccount,
  accountId: string,
  sandboxId: string | null,
  model?: string,
  recover?: RecoverCapacity,
) {
  try {
    await assertAccountLimits(tx, account, accountId, sandboxId, model);
  } catch (error) {
    if (
      !(error instanceof AccountCapacityRefusal) ||
      !recover ||
      !(await recover(accountId, error.reason === "model_full" ? model : undefined))
    )
      throw error;
    await assertAccountLimits(tx, account, accountId, sandboxId, model);
  }
}

async function assertAccountLimits(
  tx: Sql,
  account: CapacityAccount,
  accountId: string,
  sandboxId: string | null,
  model?: string,
) {
  if (account.max_agents != null) {
    const result = await tx.query<{ running: string | number }>(
      `select ${accountWorkingCountSql("$1", "$2")} as running`,
      [accountId, sandboxId],
    );
    const running = Number(result.rows[0]?.running ?? 0);
    if (running >= account.max_agents)
      throw new AccountCapacityRefusal(
        "account_full",
        `Account ${account.name} is at its limit: ${running}/${account.max_agents} agents working; wait for a turn to finish, raise the limit, or pick another account.`,
      );
  }
  if (!model || !Object.keys(account.model_limits ?? {}).length) return;
  const row = (
    await tx.query<{ model_limit: number | null; running: string }>(
      `select (c.model_limits->>${accountCapacityModelSql("c", "$3::text")})::integer as model_limit,
       ${accountWorkingCountSql("$1", "$2", "$3::text")} as running from public.credentials c where c.id=$1`,
      [accountId, sandboxId, model],
    )
  ).rows[0];
  if (!row) throw new VaultError("credential_refused", "The selected account is no longer available.");
  const used = Number(row.running);
  if (row.model_limit != null && used >= row.model_limit)
    throw new AccountCapacityRefusal(
      "model_full",
      `Model ${model} on account ${account.name} is at its limit: ${used}/${row.model_limit} agents working.`,
    );
}

export const RELEASE_UPDATED_SANDBOX_RESERVATIONS = `released as (delete from public.account_agent_reservations r using updated u where r.sandbox_id=u.id)`;

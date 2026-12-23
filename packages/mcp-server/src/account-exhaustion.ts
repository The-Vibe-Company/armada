import { type AgentEvent, type PlanLimit, planLimitData, type Sql } from "@armada/core";

const ACCOUNT_EXHAUSTION_UPSERT = `on conflict(account_id) do update set account_version=excluded.account_version,
  code=excluded.code,resets_at=excluded.resets_at,event_at=excluded.event_at
  where (account_exhaustion.account_version,account_exhaustion.event_at)
  <= (excluded.account_version,excluded.event_at)`;

/**
 * An API key at its spend limit gives no reset time. Refuse it for one hour, then let it try again. A subscription
 * account is not refused: Claude reports the same undated rejection for a passing 429, even when the turn then succeeds.
 */
export const UNKNOWN_RESET_RETRY_MS = 60 * 60 * 1000;

export async function recordAccountExhaustion(tx: Sql, sandboxId: string, events: readonly AgentEvent[]) {
  let latest: { at: number; limit: PlanLimit } | undefined;
  for (const event of events) {
    if (event.kind !== "other" || event.type !== "usage_limit" || !event.promptId) continue;
    const limit = planLimitData(event.data);
    if (!limit) continue;
    if (limit.code === "rate_limited" && (!limit.resetsAt || Date.parse(limit.resetsAt) <= event.at)) continue;
    if (!latest || event.at >= latest.at) latest = { at: event.at, limit };
  }
  if (!latest) return;
  const reset = latest.limit.resetsAt;
  const databaseReset = reset?.startsWith("0000-") ? null : (reset ?? null);
  const keyRetry =
    !reset && latest.limit.code === "usage_limit_exceeded"
      ? new Date(latest.at + UNKNOWN_RESET_RETRY_MS).toISOString()
      : null;
  await tx.query(
    `insert into public.account_exhaustion(account_id,account_version,code,resets_at,event_at)
     select c.id,c.version,$2,case when c.kind::text='openai' then coalesce($3::timestamptz,$5::timestamptz) else $3::timestamptz end,$4 from public.sandboxes s
     join public.credentials c on c.id=s.credential_id and c.version=s.credential_version
     where s.id=$1
     ${ACCOUNT_EXHAUSTION_UPSERT}`,
    [sandboxId, latest.limit.code, databaseReset, latest.at, keyRetry],
  );
}

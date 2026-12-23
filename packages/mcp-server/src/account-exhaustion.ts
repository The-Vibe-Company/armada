import { type AgentEvent, type PlanLimit, planLimitData, type Sql } from "@armada/core";

const ACCOUNT_EXHAUSTION_UPSERT = `on conflict(account_id) do update set account_version=excluded.account_version,
  code=excluded.code,resets_at=excluded.resets_at,event_at=excluded.event_at
  where (account_exhaustion.account_version,account_exhaustion.event_at)
  <= (excluded.account_version,excluded.event_at)`;

/**
 * A usage limit without a known reset (an API key, project or organization spend limit) still
 * stops the account. Refuse new launches for this long, then let the next launch try it again:
 * if the limit still holds, that turn records a fresh window.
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
  const databaseReset = reset
    ? reset.startsWith("0000-")
      ? null
      : reset
    : latest.limit.code === "usage_limit_exceeded"
      ? new Date(latest.at + UNKNOWN_RESET_RETRY_MS).toISOString()
      : null;
  await tx.query(
    `insert into public.account_exhaustion(account_id,account_version,code,resets_at,event_at)
     select c.id,c.version,$2,$3,$4 from public.sandboxes s
     join public.credentials c on c.id=s.credential_id and c.version=s.credential_version
     where s.id=$1
     ${ACCOUNT_EXHAUSTION_UPSERT}`,
    [sandboxId, latest.limit.code, databaseReset, latest.at],
  );
}

import type { AgentEvent, Sql } from "@armada/core";
import type { AccountQuotaPayload, AccountQuotaSource } from "@armada/core/model-quota";
import { attributeBorrowQuotaDelta } from "./account-borrows.ts";
import { decodeModelQuotaEvent } from "./account-quota-event.ts";

const MAX_EVENT_AT = 8.64e15;
const QUOTA_EVENT_TYPES = new Set([
  "usage_report",
  "rate_limit_event",
  "account/rateLimits/read",
  "account/rateLimits/updated",
  "antigravity/quota",
]);
const ACCOUNT_QUOTA_UPSERT = `on conflict(account_id) do update set account_version=excluded.account_version,
  source=excluded.source,observed_at=excluded.observed_at,event_at=excluded.event_at,
  payload=excluded.payload,updated_at=now()
  where (account_quota.account_version,account_quota.event_at) <= (excluded.account_version,excluded.event_at)`;

function isQuotaPayload(value: unknown): value is AccountQuotaPayload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function recordAccountQuotaSnapshot(
  sql: Sql,
  account: {
    id: string;
    version: number;
    source: AccountQuotaSource;
    observedAt: string;
    eventAt: number;
    payload: AccountQuotaPayload;
  },
) {
  const { id, version, source, observedAt, eventAt, payload } = account;
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Number.isSafeInteger(eventAt) ||
    eventAt < 0 ||
    eventAt > MAX_EVENT_AT
  )
    return;
  const updated = await sql.query<{ account_id: string }>(
    `insert into public.account_quota(account_id,account_version,source,observed_at,event_at,payload,updated_at)
     values($1,$2,$3,$4::timestamptz,$5,$6::jsonb,now())
     ${ACCOUNT_QUOTA_UPSERT}
     returning account_id`,
    [id, version, source, observedAt, eventAt, JSON.stringify(payload)],
  );
  if (updated.rows.length > 0) {
    await attributeBorrowQuotaDelta(sql, {
      accountId: id,
      accountVersion: version,
      payload,
      now: new Date(eventAt),
    });
  }
}

export async function recordAccountQuota(tx: Sql, sandboxId: string, events: readonly AgentEvent[]) {
  const candidates = events.filter(
    (e) =>
      e.kind === "other" &&
      QUOTA_EVENT_TYPES.has(e.type) &&
      Number.isSafeInteger(e.at) &&
      e.at >= 0 &&
      e.at <= MAX_EVENT_AT,
  );
  if (!candidates.length) return;
  const account = (
    await tx.query<{ id: string; version: number }>(
      `select c.id,c.version from public.sandboxes s
       join public.credentials c on c.id=s.credential_id and c.version=s.credential_version
       where s.id=$1 and c.status='active'`,
      [sandboxId],
    )
  ).rows[0];
  if (!account) return;
  const existing = (
    await tx.query<{ account_version: number; source: AccountQuotaSource; event_at: string; payload: unknown }>(
      "select account_version,source,event_at::text as event_at,payload from public.account_quota where account_id=$1 for update",
      [account.id],
    )
  ).rows[0];
  const existingVersion = existing ? Number(existing.account_version) : null;
  if (existingVersion !== null && existingVersion > account.version) return;
  const sameVersion = existing !== undefined && existingVersion === account.version;
  let currentPayload: AccountQuotaPayload | null =
    sameVersion && isQuotaPayload(existing.payload) ? existing.payload : null;
  let currentSource: AccountQuotaSource | null = sameVersion ? existing.source : null;
  let currentEventAt: number | null = sameVersion ? Number(existing.event_at) : null;
  let changed = false;
  for (const event of [...candidates].sort((a, b) => a.at - b.at)) {
    if (currentEventAt !== null && event.at < currentEventAt) continue;
    let decoded: ReturnType<typeof decodeModelQuotaEvent>;
    try {
      decoded = decodeModelQuotaEvent(event, currentPayload);
    } catch {
      continue;
    }
    if (!decoded) continue;
    currentPayload = decoded.payload;
    currentSource = decoded.source;
    currentEventAt = event.at;
    changed = true;
  }
  if (!changed || !currentPayload || !currentSource || currentEventAt === null) return;
  await recordAccountQuotaSnapshot(tx, {
    id: account.id,
    version: account.version,
    source: currentSource,
    observedAt: new Date(currentEventAt).toISOString(),
    eventAt: currentEventAt,
    payload: currentPayload,
  });
}

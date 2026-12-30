import { type AgentEvent, dedupeEvents, isRecord, type Provider, type Sql, VaultError } from "@armada/core";
import {
  type AccountQuotaPayload,
  type AccountQuotaSnapshot,
  type AccountQuotaSource,
  type ExtraUsage,
  type NativeCredits,
  type QuotaWindow,
  sanitizeAccountQuotaPayload,
  type UsageBucket,
} from "@armada/core/model-quota";
import { decodeModelQuotaEvent } from "./account-quota-event.ts";
import type { Caller } from "./caller.ts";
import { persistZaiQuotaSnapshot, pollZaiAccountQuota } from "./zai-quota.ts";

/** These native records belong to the credential owner, not the sandbox audience. */
export function isPrivateModelEvent(event: AgentEvent): boolean {
  if (
    event.kind === "other" &&
    event.type === "system" &&
    isRecord(event.data) &&
    event.data.subtype === "local_command_output"
  )
    return true;
  return (
    event.kind === "other" &&
    [
      "usage_report",
      "rate_limit_event",
      "account/rateLimits/updated",
      "account/rateLimits/read",
      "account/updated",
      "auth_status",
      "antigravity/quota",
    ].includes(event.type)
  );
}

export const publicLogEvents = (events: AgentEvent[]) => dedupeEvents(events).filter((e) => !isPrivateModelEvent(e));

export type Window = QuotaWindow;
export type {
  AccountQuotaPayload,
  AccountQuotaSnapshot,
  AccountQuotaSource,
  ExtraUsage,
  NativeCredits,
  QuotaWindow,
  UsageBucket,
};
export interface ModelUsage extends Omit<AccountQuotaPayload, "unavailable"> {
  accountId: string;
  version: number;
  status: "fresh" | "stale" | "unavailable" | "error";
  observedAt: string | null;
}

/** Allowlisted metadata only: never return the native envelope or auth state. */
function modelUsageFromPayload(
  accountId: string,
  version: number,
  observedAt: string,
  payload: AccountQuotaPayload,
  source?: AccountQuotaSource | null,
) {
  const sanitized = sanitizeAccountQuotaPayload(source, payload);
  return {
    accountId,
    version,
    status: sanitized.unavailable ? "unavailable" : "fresh",
    observedAt,
    windows: sanitized.windows,
    ...(sanitized.extraUsage ? { extraUsage: sanitized.extraUsage } : {}),
    ...(sanitized.credits ? { credits: sanitized.credits } : {}),
    ...(sanitized.creditsObservedAt !== undefined ? { creditsObservedAt: sanitized.creditsObservedAt } : {}),
    ...(sanitized.creditsSourceId !== undefined ? { creditsSourceId: sanitized.creditsSourceId } : {}),
    ...(sanitized.compatibilitySourceId !== undefined
      ? { compatibilitySourceId: sanitized.compatibilitySourceId }
      : {}),
    ...(sanitized.buckets ? { buckets: sanitized.buckets } : {}),
    ...(sanitized.compatibility ? { compatibility: sanitized.compatibility } : {}),
  } satisfies ModelUsage;
}

function withFreshness(result: ModelUsage, nowMs: number) {
  const stamps = [
    result.observedAt,
    result.creditsObservedAt,
    ...result.windows.map((window) => window.observedAt),
    ...(result.buckets ?? []).flatMap((bucket) => [
      bucket.creditsObservedAt,
      ...bucket.windows.map((window) => window.observedAt),
    ]),
  ].filter((stamp): stamp is string => typeof stamp === "string");
  const stale = stamps.some((stamp) => nowMs - Date.parse(stamp) > 60_000);
  let status = result.status;
  if (result.observedAt && (status === "fresh" || status === "stale")) status = stale ? "stale" : "fresh";
  return { ...result, status } satisfies ModelUsage;
}

export interface ModelUsageApi {
  read(
    caller: Caller,
    id: string,
    sandboxId: string | undefined,
    resolve: (sandboxId: string) => Promise<{ provider: Pick<Provider, "events">; providerSandboxId: string }>,
  ): Promise<ModelUsage>;
}

/** Race a read against a deadline and ignore late completion without publishing cache data. */
function withinBudget<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(Error("usage_read_deadline"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(Error("usage_read_deadline"));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw Error("usage_read_deadline");
        return work();
      })
      .then(
        (value) => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) abort();
          else resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
  });
}

/** Passive, bounded, incremental reads. Authorization is repeated even on cache hits. */
export function createModelUsageApi(
  sql: Sql,
  now: () => Date = () => new Date(),
  readSignal: () => AbortSignal = () => AbortSignal.timeout(5000),
  options?: { encryptionKey?: string; fetch?: typeof fetch },
): ModelUsageApi {
  const cache = new Map<string, { cursor?: string | undefined; checked: number; value: ModelUsage }>();
  const inFlight = new Map<string, Promise<ModelUsage>>();
  return {
    async read(caller, requestedId, sandboxId, resolve) {
      const id = requestedId.toLowerCase();
      const budget = readSignal();
      const queryAuthorization = () =>
        sql.query<{
          version: number;
          kind?: string;
          value_enc?: Uint8Array | null;
          sandbox_id: string | null;
          quota_source?: AccountQuotaSource | null;
          quota_observed_at?: string | Date | null;
          quota_payload?: AccountQuotaPayload | null;
        }>(
          `select c.version,c.kind::text as kind,case when c.kind='zai' then c.value_enc else null end as value_enc,
           visible.id as sandbox_id,q.source as quota_source,q.observed_at as quota_observed_at,q.payload as quota_payload
           from public.credentials c
           left join public.account_quota q on ($2::uuid is null or c.kind='zai') and q.account_id=c.id and q.account_version=c.version
           left join lateral (
             select s.id from public.sandboxes s join public.goldens g on g.id=s.golden_id
             where s.credential_id=c.id and s.credential_version=c.version and s.deleted_at is null
             and not exists(select 1 from public.orchestrators o where o.sandbox_id=s.id)
             and s.org_id=g.org_id
             and ($2::uuid is null or s.id=$2::uuid)
             and exists(select 1 from public.members m where m.org_id=s.org_id and m.user_id=$3::uuid)
             and s.org_id=any($4::uuid[])
             and (s.owner_id=$3::uuid or exists(select 1 from public.members m where m.org_id=s.org_id and m.user_id=$3::uuid and m.role='admin'))
             order by s.created_at desc,s.id limit 1
           ) visible on true
           where c.id=$1::uuid and c.status='active'
           and ((c.scope='user' and c.owner_id=$3::uuid) or
                (c.scope='org' and c.owner_id=any($4::uuid[]) and
                 exists(select 1 from public.members m where m.org_id=c.owner_id and m.user_id=$3::uuid)))`,
          [id, sandboxId ?? null, caller.userId, caller.orgs.map((org) => org.orgId)],
        );
      const authorize = () => withinBudget(budget, queryAuthorization);
      const permitted = await authorize();
      const row = permitted.rows[0];
      if (!row || row.version === undefined) throw new VaultError("not_found", "No authorized pinned account.");
      const version = row.version;
      const fresh = (result: ModelUsage): ModelUsage => withFreshness(result, now().getTime());
      const persisted =
        (!sandboxId || row.kind === "zai") &&
        row.quota_observed_at &&
        row.quota_payload &&
        typeof row.quota_payload === "object" &&
        !Array.isArray(row.quota_payload)
          ? fresh(
              modelUsageFromPayload(
                id,
                version,
                new Date(row.quota_observed_at).toISOString(),
                row.quota_payload,
                row.quota_source,
              ),
            )
          : null;
      if (row.kind === "zai") {
        if (sandboxId && !row.sandbox_id) throw new VaultError("not_found", "No authorized pinned sandbox.");
        if (persisted?.status === "fresh") return persisted;
        const fallback: ModelUsage = persisted ?? {
          accountId: id,
          version,
          status: "unavailable",
          observedAt: null,
          windows: [],
        };
        const assertZaiAuth = async (signal: AbortSignal) => {
          const cur = (await withinBudget(signal, queryAuthorization)).rows[0];
          if (cur?.version !== version || (sandboxId && cur.sandbox_id !== row.sandbox_id))
            throw new VaultError("not_found", "Pinned account authorization changed during usage read.");
        };
        const zaiKey = `zai:${id}:${version}`;
        const pendingZai = inFlight.get(zaiKey);
        if (pendingZai) {
          const shared = await withinBudget(budget, () => pendingZai).catch(() => undefined);
          await assertZaiAuth(AbortSignal.timeout(1000));
          return shared ? fresh(shared) : fallback;
        }
        if (inFlight.size >= 1000) return fallback;
        const flight = Promise.resolve()
          .then(async () => {
            try {
              const polled = row.value_enc
                ? await withinBudget(budget, () =>
                    pollZaiAccountQuota(row.value_enc!, { ...options, now: () => now().getTime(), signal: budget }),
                  )
                : null;
              await assertZaiAuth(budget);
              if (!polled) return fallback;
              await persistZaiQuotaSnapshot(sql, id, version, polled).catch(() => {});
              return fresh(modelUsageFromPayload(id, version, polled.observedAt, polled.payload));
            } catch (error) {
              if (error instanceof VaultError) throw error;
              await assertZaiAuth(AbortSignal.timeout(1000));
              return fallback;
            }
          })
          .finally(() => {
            if (inFlight.get(zaiKey) === flight) inFlight.delete(zaiKey);
          });
        inFlight.set(zaiKey, flight);
        return flight;
      }
      if (persisted) return persisted;
      const boundSandbox = row?.sandbox_id;
      if (!boundSandbox) {
        if (sandboxId) throw new VaultError("not_found", "No authorized pinned sandbox.");
        return { accountId: id, version, status: "unavailable", observedAt: null, windows: [] };
      }
      const key = `${id}:${version}:${boundSandbox}`;
      const time = now().getTime();
      const prior = cache.get(key);
      const value: ModelUsage = prior?.value ?? {
        accountId: id,
        version,
        status: "unavailable",
        observedAt: null,
        windows: [],
      };
      if (prior && time >= prior.checked && time - prior.checked < 15_000) return fresh(value);
      const pending = inFlight.get(key);
      if (pending) {
        let shared: ModelUsage | undefined;
        try {
          shared = await withinBudget(budget, () => pending);
        } catch {}
        const current = await withinBudget(AbortSignal.timeout(1000), queryAuthorization);
        if (current.rows[0]?.version !== version || current.rows[0]?.sandbox_id !== boundSandbox)
          throw new VaultError("not_found", "Pinned account authorization changed during shared usage read.");
        return shared ? fresh(shared) : { ...value, status: "error" };
      }
      if (inFlight.size >= 1000) return { ...value, status: "error" };
      const run = async (): Promise<ModelUsage> => {
        let cursor = prior?.cursor;
        let nextValue = value;
        try {
          const { provider, providerSandboxId } = await withinBudget(budget, () => resolve(boundSandbox));
          for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
            const page = await withinBudget(budget, () =>
              provider.events({
                sandboxId: providerSandboxId,
                limit: 100,
                signal: budget,
                ...(cursor ? { cursor } : {}),
              }),
            );
            if (page.events.length > 100) throw Error("usage_read_page_exceeded");
            for (const event of page.events) {
              if (!Number.isFinite(event.at) || event.at > now().getTime()) continue;
              if (nextValue.observedAt && event.at < Date.parse(nextValue.observedAt)) continue;
              const decoded = decodeModelQuotaEvent(event, nextValue);
              if (decoded)
                nextValue = modelUsageFromPayload(id, version, new Date(event.at).toISOString(), decoded.payload);
            }
            const next = page.cursor;
            if (!page.hasMore || !next || next === cursor) {
              cursor = next ?? cursor;
              break;
            }
            cursor = next;
          }
          const current = await authorize();
          if (current.rows[0]?.version !== version || current.rows[0]?.sandbox_id !== boundSandbox)
            throw new VaultError("not_found", "Pinned account authorization changed during usage read.");
          if (cache.size >= 1000 && !cache.has(key)) {
            const oldest = cache.keys().next().value;
            if (oldest) cache.delete(oldest);
          }
          cache.set(key, { cursor, checked: time, value: nextValue });
          return fresh(nextValue);
        } catch (error) {
          if (error instanceof VaultError) throw error;
          // Errors/timeouts do not bypass current ownership, even for last-known data.
          const current = await withinBudget(AbortSignal.timeout(1000), queryAuthorization);
          if (current.rows[0]?.version !== version || current.rows[0]?.sandbox_id !== boundSandbox)
            throw new VaultError("not_found", "Pinned account authorization changed during usage read.");
          return { ...nextValue, status: "error" };
        }
      };
      const flight = Promise.resolve()
        .then(run)
        .finally(() => {
          if (inFlight.get(key) === flight) inFlight.delete(key);
        });
      inFlight.set(key, flight);
      return flight;
    },
  };
}

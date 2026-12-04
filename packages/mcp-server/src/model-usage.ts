import { type AgentEvent, dedupeEvents, type Provider, type Sql, VaultError } from "@armada/core";
import {
  type AccountQuotaPayload,
  type AccountQuotaSnapshot,
  type AccountQuotaSource,
  type ExtraUsage,
  mergeClaudeRateLimitEvent,
  type NativeCredits,
  parseAntigravityQuotaEvent,
  type QuotaWindow,
  type UsageBucket,
} from "@armada/core/model-quota";
import type { Caller } from "./caller.ts";
import { codexReading } from "./model-usage-codex.ts";
import { persistZaiQuotaSnapshot, pollZaiAccountQuota } from "./zai-quota.ts";

/** These native records belong to the credential owner, not the sandbox audience. */
export function isPrivateModelEvent(event: AgentEvent): boolean {
  if (event.kind === "other" && event.type === "system" && object(event.data).subtype === "local_command_output")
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
const object = (x: unknown): Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
const finite = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
const percent = (x: unknown): number | null => {
  const n = finite(x);
  return n !== null && n <= 100 ? n : null;
};
const instant = (x: unknown): string | null => {
  const n = typeof x === "number" ? x * 1000 : typeof x === "string" ? Date.parse(x) : NaN;
  return Number.isFinite(n) && Math.abs(n) <= 8.64e15 ? new Date(n).toISOString() : null;
};

/** Allowlisted metadata only: never return the native envelope or auth state. */
function majorUnits(value: number | null, currency: unknown): number | null {
  if (value === null || typeof currency !== "string") return null;
  const code = currency.toUpperCase();
  try {
    if (!Intl.supportedValuesOf("currency").includes(code)) return null;
    const digits = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions()
      .maximumFractionDigits;
    return value / 10 ** (digits ?? 2);
  } catch {
    return null;
  }
}
function codexPrevious(previous: AccountQuotaPayload | null) {
  return {
    accountId: "",
    version: 0,
    status: "unavailable",
    observedAt: null,
    windows: previous?.windows ?? [],
    ...(previous?.extraUsage ? { extraUsage: previous.extraUsage } : {}),
    ...(previous?.credits ? { credits: previous.credits } : {}),
    ...(previous?.creditsObservedAt !== undefined ? { creditsObservedAt: previous.creditsObservedAt } : {}),
    ...(previous?.creditsSourceId !== undefined ? { creditsSourceId: previous.creditsSourceId } : {}),
    ...(previous?.compatibilitySourceId !== undefined ? { compatibilitySourceId: previous.compatibilitySourceId } : {}),
    ...(previous?.buckets ? { buckets: previous.buckets } : {}),
    ...(previous?.compatibility ? { compatibility: previous.compatibility } : {}),
  } satisfies ModelUsage;
}

export function decodeModelQuotaEvent(
  event: AgentEvent,
  previous: AccountQuotaPayload | null,
): { source: AccountQuotaSource; payload: AccountQuotaPayload } | null {
  if (event.kind !== "other" || !Number.isFinite(event.at) || event.at < 0 || event.at > 8.64e15) return null;
  const observedAt = new Date(event.at).toISOString();
  const data = object(event.data);
  if (event.type === "usage_report") {
    const limits = object(data.rate_limits);
    const extra = object(limits.extra_usage);
    const payload: AccountQuotaPayload = {
      ...(!Array.isArray(limits.limits) ? { unavailable: true } : {}),
      windows: (Array.isArray(limits.limits) ? limits.limits : []).slice(0, 64).map((raw, index) => {
        const row = object(raw);
        const scope = object(row.scope),
          model = object(scope.model),
          surface = object(scope.surface);
        const kind = typeof row.kind === "string" && row.kind ? row.kind.slice(0, 80) : "unknown";
        const scopedLabel =
          typeof model.display_name === "string"
            ? model.display_name
            : typeof surface.display_name === "string"
              ? surface.display_name
              : "";
        return {
          id: `${kind.slice(0, 40)}-${index}`,
          label:
            `${typeof row.group === "string" && row.group ? row.group : kind}${scopedLabel ? ` · ${scopedLabel}` : ""}`.slice(
              0,
              60,
            ),
          ...(typeof row.group === "string" ? { group: row.group.slice(0, 80) } : {}),
          ...(typeof row.severity === "string" ? { severity: row.severity.slice(0, 80) } : {}),
          ...(typeof row.is_active === "boolean" ? { active: row.is_active } : {}),
          ...(typeof model.display_name === "string" ? { model: model.display_name.slice(0, 120) } : {}),
          ...(typeof surface.display_name === "string" ? { surface: surface.display_name.slice(0, 120) } : {}),
          kind: typeof row.kind === "string" ? row.kind.slice(0, 80) : "unknown",
          usedPercent: percent(row.percent),
          resetsAt: instant(row.resets_at),
        };
      }),
      ...(typeof extra.is_enabled === "boolean"
        ? {
            extraUsage: {
              enabled: extra.is_enabled,
              currency:
                typeof extra.currency === "string" && /^[A-Za-z]{3}$/.test(extra.currency)
                  ? extra.currency.toUpperCase()
                  : null,
              usedMinor: finite(extra.used_credits),
              limitMinor: finite(extra.monthly_limit),
              used: majorUnits(finite(extra.used_credits), extra.currency),
              limit: majorUnits(finite(extra.monthly_limit), extra.currency),
            },
          }
        : {}),
    };
    return { source: "claude_usage_report", payload };
  }
  if (event.type === "rate_limit_event") {
    const payload = mergeClaudeRateLimitEvent(previous, event.data, observedAt);
    return payload ? { source: "claude_rate_limit", payload } : null;
  }
  if (event.type === "account/rateLimits/updated" || event.type === "account/rateLimits/read") {
    const payload = codexReading(
      data,
      observedAt,
      event.type === "account/rateLimits/updated",
      codexPrevious(previous),
    );
    return payload ? { source: "codex_rate_limits", payload } : null;
  }
  if (event.type === "antigravity/quota") {
    const payload = parseAntigravityQuotaEvent(event.data, observedAt, previous);
    return payload ? { source: "antigravity_quota", payload } : null;
  }
  return null;
}

function modelUsageFromPayload(accountId: string, version: number, observedAt: string, payload: AccountQuotaPayload) {
  return {
    accountId,
    version,
    status: payload.unavailable ? "unavailable" : "fresh",
    observedAt,
    windows: Array.isArray(payload.windows) ? payload.windows : [],
    ...(payload.extraUsage ? { extraUsage: payload.extraUsage } : {}),
    ...(payload.credits ? { credits: payload.credits } : {}),
    ...(payload.creditsObservedAt !== undefined ? { creditsObservedAt: payload.creditsObservedAt } : {}),
    ...(payload.creditsSourceId !== undefined ? { creditsSourceId: payload.creditsSourceId } : {}),
    ...(payload.compatibilitySourceId !== undefined ? { compatibilitySourceId: payload.compatibilitySourceId } : {}),
    ...(payload.buckets ? { buckets: payload.buckets } : {}),
    ...(payload.compatibility ? { compatibility: payload.compatibility } : {}),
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
          quota_observed_at?: string | Date | null;
          quota_payload?: AccountQuotaPayload | null;
        }>(
          `select c.version,c.kind::text as kind,case when c.kind='zai' then c.value_enc else null end as value_enc,
           visible.id as sandbox_id,q.observed_at as quota_observed_at,q.payload as quota_payload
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
          ? fresh(modelUsageFromPayload(id, version, new Date(row.quota_observed_at).toISOString(), row.quota_payload))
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

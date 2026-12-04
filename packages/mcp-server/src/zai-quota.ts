import type { Sql } from "@armada/core";
import { decryptSecret } from "@armada/core/server";
import { parseZaiAccount, parseZaiQuotaResponse, ZAI_ENDPOINTS } from "@armada/core/zai-coding-plan";
import { recordAccountQuotaSnapshot } from "./account-quota.ts";

type FetchOpts = {
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

export async function fetchZaiQuota(apiKey: string, options?: FetchOpts) {
  const key = apiKey.trim();
  if (!key || options?.signal?.aborted) return null;
  const ms =
    options?.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5_000;
  const timeout = AbortSignal.timeout(ms);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const res = await (options?.fetch ?? fetch)(ZAI_ENDPOINTS.quotaUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return parseZaiQuotaResponse(await res.json(), new Date((options?.now ?? Date.now)()).toISOString());
  } catch {
    return null;
  }
}

export async function pollZaiAccountQuota(
  valueEnc: Uint8Array,
  options?: FetchOpts & { encryptionKey?: string | undefined },
) {
  let apiKey: string;
  try {
    apiKey = parseZaiAccount(await decryptSecret(new Uint8Array(valueEnc), options?.encryptionKey)).apiKey;
  } catch {
    return null;
  }
  const clock = options?.now ?? Date.now;
  let eventAt = clock();
  const payload = await fetchZaiQuota(apiKey, { ...options, now: () => (eventAt = clock()) });
  return payload ? { payload, eventAt, observedAt: new Date(eventAt).toISOString() } : null;
}

export function persistZaiQuotaSnapshot(
  sql: Sql,
  id: string,
  version: number,
  polled: NonNullable<Awaited<ReturnType<typeof pollZaiAccountQuota>>>,
) {
  return recordAccountQuotaSnapshot(sql, { id, version, source: "zai_quota", ...polled });
}

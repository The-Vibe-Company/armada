import type { JWK } from "@supabase/supabase-js";

type Jwks = { keys: JWK[] };
type FetchKeys = (endpoint: string, init: RequestInit) => Promise<Response>;

const TTL_MS = 10 * 60 * 1000;
const cacheKey = Symbol.for("armada.dashboard.jwks");
type KeyCache = {
  cached: Map<string, { jwks: Jwks; expiresAt: number }>;
  pending: Map<string, Promise<Jwks | undefined>>;
};
const processScope = globalThis as typeof globalThis & { [cacheKey]?: KeyCache };
processScope[cacheKey] ??= { cached: new Map(), pending: new Map() };
const { cached, pending } = processScope[cacheKey];

function signingKeyId(token: string) {
  try {
    const { alg, kid } = JSON.parse(Buffer.from(token.split(".", 1)[0] ?? "", "base64url").toString()) as {
      alg?: unknown;
      kid?: unknown;
    };
    if ((alg === "RS256" || alg === "ES256") && typeof kid === "string" && kid) return kid;
  } catch {
    return undefined;
  }
}

async function fetchKeys(endpoint: string, anonKey: string, fetcher: FetchKeys, now: number) {
  try {
    const response = await fetcher(endpoint, {
      headers: { apikey: anonKey },
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Partial<Jwks> | null;
    if (!Array.isArray(body?.keys)) return undefined;
    const jwks = { keys: body.keys.filter((key) => key && (key.kty === "RSA" || key.kty === "EC")) };
    cached.set(endpoint, { jwks, expiresAt: now + TTL_MS });
    return jwks;
  } catch {
    return undefined;
  }
}

export async function claimsOptions(
  token: string,
  { url, anonKey }: { url: string; anonKey: string },
  { fetcher = fetch, now = Date.now() }: { fetcher?: FetchKeys; now?: number } = {},
) {
  const fallback: { jwks?: Jwks } = {};
  const kid = signingKeyId(token);
  if (!kid || !globalThis.crypto?.subtle) return fallback;
  const endpoint = `${url.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`;
  const entry = cached.get(endpoint);
  if (entry && entry.expiresAt > now && entry.jwks.keys.some((key) => key.kid === kid)) {
    return { jwks: entry.jwks };
  }
  let refill = pending.get(endpoint);
  if (!refill) {
    refill = fetchKeys(endpoint, anonKey, fetcher, now).finally(() => pending.delete(endpoint));
    pending.set(endpoint, refill);
  }
  const jwks = await refill;
  return jwks?.keys.some((key) => key.kid === kid) ? { jwks } : fallback;
}

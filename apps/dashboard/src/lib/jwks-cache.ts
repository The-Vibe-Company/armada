import type { JWK, SupabaseClient } from "@supabase/supabase-js";

type Jwks = { keys: JWK[] };
type FetchKeys = (endpoint: string, init: RequestInit) => Promise<Response>;
type Project = { url: string; anonKey: string };
type CacheOptions = { fetcher?: FetchKeys; now?: number };

const TTL_MS = 10 * 60 * 1000;
const REFILL_COOLDOWN_MS = 30_000;
const cacheKey = Symbol.for("armada.dashboard.jwks");
type KeyCache = {
  cached: Map<string, { jwks: Jwks; expiresAt: number }>;
  pending: Map<string, Promise<Jwks | undefined>>;
  nextRefill: Map<string, number>;
};
const processScope = globalThis as typeof globalThis & { [cacheKey]?: KeyCache };
processScope[cacheKey] ??= { cached: new Map(), pending: new Map(), nextRefill: new Map() };
const { cached, pending, nextRefill } = processScope[cacheKey];

function signingHeader(token: string) {
  try {
    const encoded = token.split(".", 1)[0] ?? "";
    const bytes = Buffer.from(encoded, "base64url");
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const { alg, kid } = decoded as { alg?: unknown; kid?: unknown };
    if (alg != null && typeof alg !== "string") return null;
    return { alg, kid };
  } catch {
    return null;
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
  { url, anonKey }: Project,
  { fetcher = fetch, now = Date.now() }: CacheOptions = {},
) {
  const fallback: { jwks?: Jwks } = {};
  const header = signingHeader(token);
  if (
    !header ||
    (header.alg !== "RS256" && header.alg !== "ES256") ||
    typeof header.kid !== "string" ||
    !header.kid ||
    !globalThis.crypto?.subtle
  )
    return fallback;
  const { kid } = header;
  const endpoint = `${url.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`;
  const entry = cached.get(endpoint);
  const fresh = entry && entry.expiresAt > now ? entry.jwks : undefined;
  if (fresh?.keys.some((key) => key.kid === kid)) return { jwks: fresh };
  let refill = pending.get(endpoint);
  if (!refill) {
    if (now < (nextRefill.get(endpoint) ?? 0)) return fallback;
    nextRefill.set(endpoint, now + REFILL_COOLDOWN_MS);
    refill = fetchKeys(endpoint, anonKey, fetcher, now)
      .then((jwks) => {
        if (!fresh && jwks?.keys.some((key) => key.kid === kid)) nextRefill.delete(endpoint);
        return jwks;
      })
      .finally(() => pending.delete(endpoint));
    pending.set(endpoint, refill);
  }
  const jwks = await refill;
  return jwks?.keys.some((key) => key.kid === kid) ? { jwks } : fallback;
}

export async function verifySessionClaims(
  auth: Pick<SupabaseClient["auth"], "getClaims">,
  token: string,
  project: Project,
  cacheOptions?: CacheOptions,
) {
  const options = await claimsOptions(token, project, cacheOptions);
  if (!options.jwks) {
    const header = signingHeader(token);
    if (!header || (globalThis.crypto?.subtle && header.alg && !header.alg.startsWith("HS") && header.kid)) {
      return null;
    }
  }
  const { data, error } = await auth.getClaims(token, options);
  return error ? null : (data?.claims ?? null);
}

import type { JWK } from "@supabase/supabase-js";

type Jwks = { keys: JWK[] };
type FetchKeys = (endpoint: string, init: RequestInit) => Promise<Response>;

const TTL_MS = 10 * 60 * 1000;
const cached = new Map<string, { jwks: Jwks; expiresAt: number }>();
const pending = new Map<string, Promise<Jwks | undefined>>();

function signingKeyId(token: string): string | undefined {
  try {
    // This unverified header only selects a public key. Supabase still verifies the token.
    const { alg, kid } = JSON.parse(Buffer.from(token.split(".", 1)[0] ?? "", "base64url").toString()) as {
      alg?: unknown;
      kid?: unknown;
    };
    if ((alg === "RS256" || alg === "ES256") && typeof kid === "string" && kid) return kid;
  } catch {
    // getClaims handles malformed tokens.
  }
}

async function fetchKeys(
  endpoint: string,
  anonKey: string,
  fetcher: FetchKeys,
  now: number,
): Promise<Jwks | undefined> {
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

/** Only cache project public keys. Session refresh and claims verification stay in Supabase Auth. */
export async function claimsOptions(
  token: string,
  { url, anonKey }: { url: string; anonKey: string },
  { fetcher = fetch, now = Date.now() }: { fetcher?: FetchKeys; now?: number } = {},
): Promise<{ jwks?: Jwks }> {
  const kid = signingKeyId(token);
  if (!kid || !globalThis.crypto?.subtle) return {};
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
  return jwks?.keys.some((key) => key.kid === kid) ? { jwks } : {};
}

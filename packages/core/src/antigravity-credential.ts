import { isRecord } from "./record.ts";
import { VaultError } from "./vault-error.ts";

type GoogleToken = {
  access_token: string;
  refresh_token: string;
  token_type?: string | undefined;
  expires_in?: number | undefined;
  expiry?: string | undefined;
};

export type AntigravityCredential =
  | { method: "google"; token: GoogleToken }
  | { method: "gemini-api-key"; apiKey: string };

const SECRET = /^[^\s\p{Cc}\p{Cs}]+$/u;
const EXPIRY = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const isSecret = (value: unknown, max = 8192): value is string =>
  typeof value === "string" && value.length <= max && SECRET.test(value);

function isExpiry(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !EXPIRY.test(value)) return false;
  const date = value.slice(0, 10);
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function hasOnlyFields(value: Record<string, unknown>, fields: readonly string[]) {
  for (const key in value) {
    if (!fields.includes(key)) return false;
  }
  return true;
}

function parseGoogleToken(value: unknown) {
  if (
    !isRecord(value) ||
    !hasOnlyFields(value, ["access_token", "refresh_token", "token_type", "expires_in", "expiry"])
  ) {
    return null;
  }
  const { access_token, refresh_token, token_type, expires_in, expiry } = value;
  if (!isSecret(access_token) || !isSecret(refresh_token)) return null;
  if (token_type !== undefined && !isSecret(token_type, 64)) return null;
  if (expires_in !== undefined && (typeof expires_in !== "number" || !Number.isInteger(expires_in) || expires_in < 0)) {
    return null;
  }
  if (expiry !== undefined && !isExpiry(expiry)) return null;
  return {
    access_token,
    refresh_token,
    ...("token_type" in value ? { token_type } : {}),
    ...("expires_in" in value ? { expires_in } : {}),
    ...("expiry" in value ? { expiry } : {}),
  } satisfies GoogleToken;
}

export function parseAntigravityCredential(value: unknown) {
  if (isRecord(value)) {
    if (value.method === "google" && hasOnlyFields(value, ["method", "token"])) {
      const token = parseGoogleToken(value.token);
      if (token) return { method: "google", token } satisfies AntigravityCredential;
    }
    if (value.method === "gemini-api-key" && hasOnlyFields(value, ["method", "apiKey"]) && isSecret(value.apiKey)) {
      return { method: "gemini-api-key", apiKey: value.apiKey } satisfies AntigravityCredential;
    }
  }
  throw new VaultError("invalid", "Invalid Antigravity credential. Supply a Google token pair or a Gemini API key.");
}

export function parseAntigravityValue(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  return parseAntigravityCredential(value);
}

export function antigravitySecrets(value: AntigravityCredential) {
  return value.method === "google" ? [value.token.access_token, value.token.refresh_token] : [value.apiKey];
}

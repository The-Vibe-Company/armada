import type { HarnessErrorCode } from "./errors.ts";

/**
 * Pinned Codex 0.167.0 reports a response cut by the model's output limit as a generic
 * `other` terminal error. Its Display text is the only discriminant, so match the exact
 * closed literal and never publish it. Any other `other` error stays a generic failure.
 */
const OUTPUT_LIMIT_MESSAGE = "Incomplete response returned, reason: max_output_tokens";

/**
 * Codex terminal codes that mean the account can no longer pay for turns: a plan window, or an
 * API key, project or organization spend limit. This is the only list; every consumer reads it.
 */
export const CODEX_USAGE_LIMIT_CODES: readonly string[] = [
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
];

export function codexUsageLimit(code: unknown): boolean {
  return typeof code === "string" && CODEX_USAGE_LIMIT_CODES.includes(code);
}

/** Map a Codex terminal error to the closed Armada reason without exposing native text. */
export function codexTurnFailureCode(code: string | undefined, message: string | undefined): HarnessErrorCode {
  if (code === "unauthorized") return "authentication_failed";
  if (codexUsageLimit(code) || code === "sessionBudgetExceeded") return "usage_limit_exceeded";
  if (code === "rateLimitExceeded") return "rate_limited";
  if (code === "contextWindowExceeded") return "context_window_exceeded";
  if (code === "other" && message === OUTPUT_LIMIT_MESSAGE) return "output_limit_exceeded";
  return "harness_failed";
}

export function codexEncryptedHistoryRejected(message: string | undefined) {
  return (
    /"code"\s*:\s*"invalid_encrypted_content"/.test(message ?? "") ||
    /^(?:stream disconnected before completion: )?The encrypted content for item [^\s]+ could not be verified\. Reason: reasoning hydration failed: Encrypted content could not be decrypted or parsed\.?$/.test(
      message ?? "",
    )
  );
}

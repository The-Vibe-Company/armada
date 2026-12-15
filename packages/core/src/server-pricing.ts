import type { AntigravityCredential } from "./antigravity-credential.ts";
import type { Harness } from "./contract.ts";
import type { CredentialKind } from "./database.types.ts";
import { METERED_CREDENTIAL_KINDS } from "./harnesses.ts";
import type { ModelPriceOverrides } from "./model-price-overrides.ts";
import catalog from "./pricing/model-catalog.json";
import { type TokenRates, validRates } from "./pricing/rates.ts";
import { costBasis } from "./sandbox-cost.ts";
import type { TurnTokenUsage } from "./sandbox-usage.ts";
import type { UsagePricingContext } from "./usage-pricing.ts";

export type { TokenRates } from "./pricing/rates.ts";
export type PriceProvider = "anthropic" | "openai" | "google" | "morph";
export function isPriceProviderForHarness(harness: Harness, provider: unknown): provider is PriceProvider {
  if (harness === "claude") return provider === "anthropic" || provider === "morph";
  if (harness === "codex" || harness === "opencode") return provider === "openai" || provider === "morph";
  if (harness === "antigravity") return provider === "google";
  return false;
}
export interface PriceSnapshot {
  schemaVersion: 1;
  provider: PriceProvider;
  model: string;
  source: "models.dev" | "connection";
  revision: string;
  connectionId: string | null;
  rates: TokenRates;
  /** Legacy catalogue complexity marker, not a veto on rate-backed default token classes. */
  unsupported: boolean;
}
export interface PriceContext {
  provider: PriceSnapshot["provider"];
  /** Reported model ID; Anthropic catalog lookups normalize `[1m]` and `-YYYYMMDD` suffixes. */
  model: string | null;
  customEndpoint: boolean;
  connection?: { id: string; revision: string; rates: TokenRates };
}

function anthropicCatalogCandidates(model: string) {
  const normalized = model.trim().toLowerCase();
  const withoutWindow = normalized.replace(/\[1m\]$/, "");
  const withoutDate = withoutWindow.replace(/-\d{8}$/, "");
  return [...new Set([model, normalized, withoutWindow, withoutDate])];
}

function morphCatalogCandidates(model: string) {
  const stripped = model.startsWith("armada/") ? model.slice("armada/".length) : model;
  return stripped === model ? [model] : [model, stripped];
}

/** Resolve once at admission and persist the returned value; no live network or viewer credentials. */
export function resolvePrice(context: PriceContext): PriceSnapshot | null {
  if (!context.model) return null;
  if (context.connection) {
    if (!validRates(context.connection.rates)) return null;
    return {
      schemaVersion: 1,
      provider: context.provider,
      model: context.model,
      source: "connection",
      revision: context.connection.revision,
      connectionId: context.connection.id,
      rates: { ...context.connection.rates },
      unsupported: false,
    };
  }
  if (context.customEndpoint) return null;
  const models = catalog.snapshot.models as Record<string, { rates: TokenRates; unsupported: boolean }>;
  const candidates =
    context.provider === "anthropic"
      ? anthropicCatalogCandidates(context.model)
      : context.provider === "morph"
        ? morphCatalogCandidates(context.model)
        : [context.model];
  let entry: { rates: TokenRates; unsupported: boolean } | undefined;
  for (const candidate of candidates) {
    const key = `${context.provider}/${candidate}`;
    if (Object.hasOwn(models, key)) {
      entry = models[key];
      break;
    }
  }
  if (!entry) return null;
  return {
    schemaVersion: 1,
    provider: context.provider,
    model: context.model,
    source: "models.dev",
    revision: catalog.snapshot.sha256,
    connectionId: null,
    rates: {
      ...entry.rates,
      // Anthropic pricing: 1h writes cost 2x base input (5m is the catalog cacheWrite rate).
      // https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-11-13).
      ...(context.provider === "anthropic" && entry.rates.input !== null
        ? { cacheWriteOneHour: dollars(units(entry.rates.input) * 2n * 1_000_000n) }
        : {}),
    },
    unsupported: entry.unsupported,
  };
}
export interface PricedTurn {
  /** Exact decimal dollars; round only in presentation code. */
  usd: string | null;
  unknown: "price" | "tokens" | "pricing_dimensions" | null;
  snapshot: PriceSnapshot | null;
}
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const SCALE = 1_000_000_000_000n;
function units(rate: string): bigint {
  const [whole = "0", fraction = ""] = rate.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(12, "0"));
}
function dollars(value: bigint): string {
  const scale = SCALE * 1_000_000n;
  const fraction = (value % scale).toString().padStart(18, "0").replace(/0+$/, "");
  return `${value / scale}${fraction ? `.${fraction}` : ""}`;
}

/** Native counters stay unchanged. Reasoning is part of output, never an additional output charge. */
export function priceTurn(
  turn: TurnTokenUsage,
  harness: Harness,
  snapshot: PriceSnapshot | null,
  /** Missing TTL uses the provider default rate; explicit non-default/conflicting TTL stays unknown. */
  cacheWriteTtl: "5m" | "30m" | "other" | null = null,
): PricedTurn {
  // Copy so neither a subsequent connection edit nor caller mutation changes this result's provenance.
  const frozen = snapshot ? { ...snapshot, rates: { ...snapshot.rates } } : null;
  const unknown = (reason: PricedTurn["unknown"]): PricedTurn => ({ usd: null, unknown: reason, snapshot: frozen });
  if (
    !frozen ||
    !validRates(frozen.rates) ||
    turn.model !== frozen.model ||
    !isPriceProviderForHarness(harness, frozen.provider)
  )
    return unknown("price");
  const { inputTokens: input, outputTokens: output, cachedTokens: cached } = turn;
  const rawWrite = turn.cacheWriteTokens;
  const write =
    rawWrite == null &&
    frozen.source === "models.dev" &&
    frozen.rates.cacheWrite === null &&
    (harness === "codex" || harness === "antigravity" || frozen.provider === "morph")
      ? 0
      : rawWrite;
  if (!count(input) || !count(output) || !count(cached) || !count(write)) return unknown("tokens");
  const reasoning = turn.reasoningTokens;
  if (reasoning != null && (!count(reasoning) || reasoning > output)) return unknown("tokens");
  const uncached = harness === "codex" ? input - cached - write : input;
  if (!Number.isSafeInteger(uncached) || uncached < 0) return unknown("tokens");
  const detail = turn.cacheWriteTokensByTtl;
  const split = write > 0 && harness === "claude" && detail !== undefined && frozen.source === "models.dev";
  if (
    split &&
    (detail.conflicted ||
      !count(detail.fiveMinute) ||
      !count(detail.oneHour) ||
      detail.fiveMinute + detail.oneHour !== write)
  )
    return unknown("pricing_dimensions");
  if (
    !split &&
    write > 0 &&
    frozen.source === "models.dev" &&
    cacheWriteTtl !== null &&
    cacheWriteTtl !== (harness === "claude" ? "5m" : "30m")
  )
    return unknown("pricing_dimensions");
  const rates = frozen.rates;
  if (output > 0 && rates.reasoning !== null && !count(reasoning)) return unknown("tokens");
  const buckets: [number, string | null][] = [
    [uncached, rates.input],
    [cached, rates.cacheRead],
    [split ? detail.fiveMinute! : write, rates.cacheWrite],
    [split ? detail.oneHour! : 0, rates.cacheWriteOneHour ?? null],
    [rates.reasoning === null ? output : output - (reasoning ?? 0), rates.output],
    [rates.reasoning === null ? 0 : (reasoning ?? 0), rates.reasoning],
  ];
  let total = 0n;
  for (const [tokens, rate] of buckets) {
    if (tokens === 0) continue;
    if (rate === null) return unknown("price");
    total += BigInt(tokens) * units(rate);
  }
  return { usd: dollars(total), unknown: null, snapshot: frozen };
}

/** Freeze the whole supported provider catalog before work, including models only reported at turn end. */
export function createUsagePricingContext(input: {
  harness: Harness;
  credentialKind: CredentialKind | null;
  antigravityMethod?: AntigravityCredential["method"];
  credentialId?: string;
  credentialVersion?: number;
  modelPrices?: ModelPriceOverrides;
  customEndpoint: boolean;
}): UsagePricingContext {
  const method = input.credentialKind === "antigravity" ? input.antigravityMethod : undefined;
  const isMorph = input.credentialKind === "morph";
  const customEndpoint = isMorph ? false : input.customEndpoint;
  const provider: PriceProvider = isMorph
    ? "morph"
    : input.harness === "antigravity"
      ? "google"
      : input.harness === "claude"
        ? "anthropic"
        : "openai";
  const prices: Record<string, PriceSnapshot> = {};
  if (
    !customEndpoint &&
    (isMorph || input.harness === "claude" || input.harness === "codex" || input.harness === "antigravity")
  ) {
    for (const key of Object.keys(catalog.snapshot.models)) {
      if (!key.startsWith(`${provider}/`)) continue;
      const model = key.slice(provider.length + 1);
      const snapshot = resolvePrice({ provider, model, customEndpoint: false });
      if (snapshot) {
        prices[model] = snapshot;
        if (isMorph && input.harness === "opencode") {
          const prefixed = `armada/${model}`;
          prices[prefixed] = { ...snapshot, model: prefixed };
        }
      }
    }
  }
  // Connection overrides are exact-model and tied to the admitted credential version.
  if (input.harness !== "antigravity" && input.credentialId && input.credentialVersion !== undefined) {
    for (const [model, rates] of Object.entries(input.modelPrices ?? {})) {
      const snapshot = resolvePrice({
        provider,
        model,
        customEndpoint,
        connection: { id: input.credentialId, revision: String(input.credentialVersion), rates },
      });
      if (snapshot) prices[model] = snapshot;
    }
  }
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    catalogRevision: catalog.snapshot.sha256,
    provider,
    basis:
      method === "gemini-api-key"
        ? "estimated"
        : input.harness === "opencode" && !customEndpoint && !isMorph
          ? "api_equivalent"
          : costBasis(input.credentialKind),
    ...(method === "google" ||
    input.credentialKind === "codex_auth" ||
    input.credentialKind === "claude_oauth" ||
    input.credentialKind === "zai"
      ? { billing: "subscription" as const }
      : method === "gemini-api-key" || METERED_CREDENTIAL_KINDS.some((kind) => kind === input.credentialKind)
        ? { billing: "per_token" as const }
        : {}),
    credentialId: input.credentialId ?? null,
    credentialVersion: input.credentialVersion ?? null,
    customEndpoint,
    prices,
  };
}

import type {
  CostBasis,
  Harness,
  PricingInputs,
  SandboxUsage,
  SessionCost,
  StoredTurnPricing,
  TurnPriceContext,
  TurnTokenUsage,
  UsagePricingContext,
} from "@armada/core";
import { type PriceSnapshot, priceTurn, type Sql, type TokenRates } from "@armada/core/server";
import { validRates } from "../../core/src/pricing/rates.ts";

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const fields = ["inputTokens", "outputTokens", "cachedTokens", "cacheWriteTokens", "reasoningTokens"] as const;
const key = (row: Pick<TurnTokenUsage, "promptId" | "model">) => JSON.stringify([row.promptId, row.model]);
type Context = Omit<TurnPriceContext, "promptId" | "model">;

function snapshot(
  value: unknown,
  model: string | null,
  harness: Harness,
  credentialId: string | null,
): PriceSnapshot | null | undefined {
  if (value === null) return null;
  const v = object(value),
    rates = object(v?.rates);
  if (
    harness === "antigravity" ||
    !v ||
    !rates ||
    ![5, 6].includes(Object.keys(rates).length) ||
    Object.keys(v).some(
      (k) =>
        !["schemaVersion", "provider", "model", "source", "revision", "connectionId", "rates", "unsupported"].includes(
          k,
        ),
    ) ||
    Object.keys(rates).some(
      (k) => !["input", "output", "cacheRead", "cacheWrite", "reasoning", "cacheWriteOneHour"].includes(k),
    ) ||
    v.schemaVersion !== 1 ||
    v.provider !== (harness === "claude" ? "anthropic" : "openai") ||
    v.model !== model ||
    !text(v.model) ||
    !text(v.revision) ||
    typeof v.unsupported !== "boolean" ||
    !(v.source === "connection" || v.source === "models.dev") ||
    !validRates(rates as unknown as TokenRates) ||
    (v.source === "connection" ? v.connectionId !== credentialId || credentialId === null : v.connectionId !== null)
  )
    return undefined;
  return {
    schemaVersion: 1,
    provider: harness === "claude" ? "anthropic" : "openai",
    model: v.model,
    source: v.source as PriceSnapshot["source"],
    revision: v.revision,
    connectionId: v.connectionId as string | null,
    rates: { ...rates } as unknown as TokenRates,
    unsupported: v.unsupported,
  };
}
function context(value: unknown, row: TurnTokenUsage, harness: Harness, stored: boolean): Context | null {
  const v = object(value);
  const allowed = [
    "schemaVersion",
    "basis",
    "billing",
    "credentialId",
    "credentialVersion",
    "capturedAt",
    "snapshot",
    ...(stored ? ["usd", "unknown", "inputs"] : ["promptId", "model"]),
  ];
  if (
    !v ||
    Object.keys(v).some((k) => !allowed.includes(k)) ||
    v.schemaVersion !== 1 ||
    (v.billing !== undefined && v.billing !== "subscription" && v.billing !== "per_token") ||
    !(v.basis === "estimated" || v.basis === "api_equivalent") ||
    (v.credentialId !== null && !text(v.credentialId)) ||
    (v.credentialVersion !== null && (!count(v.credentialVersion) || v.credentialVersion < 1)) ||
    (v.credentialId === null) !== (v.credentialVersion === null) ||
    !text(v.capturedAt) ||
    !Number.isFinite(Date.parse(v.capturedAt))
  )
    return null;
  if (!stored && (v.promptId !== row.promptId || v.model !== row.model)) return null;
  const price = snapshot(v.snapshot, row.model, harness, v.credentialId as string | null);
  if (price === undefined || (price !== null && v.credentialId === null)) return null;
  return {
    schemaVersion: 1,
    basis: v.basis as Context["basis"],
    ...(v.billing ? { billing: v.billing as "subscription" | "per_token" } : {}),
    credentialId: v.credentialId as string | null,
    credentialVersion: v.credentialVersion as number | null,
    capturedAt: v.capturedAt,
    snapshot: price,
  };
}
function inputs(row: TurnTokenUsage, harness: Harness): PricingInputs {
  const result = Object.fromEntries(fields.map((k) => [k, count(row[k]) ? row[k] : null])) as unknown as Omit<
    PricingInputs,
    "cacheWriteTtl"
  >;
  let ttl: PricingInputs["cacheWriteTtl"] = null;
  const detail = object("cacheWriteTokensByTtl" in row ? row.cacheWriteTokensByTtl : null);
  if (harness === "claude" && detail) {
    ttl =
      detail.conflicted !== true &&
      result.cacheWriteTokens !== null &&
      detail.fiveMinute === result.cacheWriteTokens &&
      detail.oneHour === 0
        ? "5m"
        : "other";
  }
  return {
    ...result,
    ...(row.cacheWriteTokensByTtl ? { cacheWriteTokensByTtl: { ...row.cacheWriteTokensByTtl } } : {}),
    cacheWriteTtl: ttl,
  };
}
function storedInputs(value: unknown): PricingInputs | null {
  const v = object(value);
  if (
    !v ||
    Object.keys(v).some(
      (k) => ![...fields, "cacheWriteTtl", "cacheWriteTokensByTtl"].includes(k as (typeof fields)[number]),
    ) ||
    fields.some((k) => v[k] !== null && !count(v[k])) ||
    ![null, "5m", "30m", "other"].includes(v.cacheWriteTtl as PricingInputs["cacheWriteTtl"])
  )
    return null;
  return {
    ...Object.fromEntries(fields.map((k) => [k, v[k]])),
    ...(v.cacheWriteTokensByTtl ? { cacheWriteTokensByTtl: v.cacheWriteTokensByTtl } : {}),
    cacheWriteTtl: v.cacheWriteTtl,
  } as unknown as PricingInputs;
}
const effectiveTtl = (input: PricingInputs, harness: Harness, price: PriceSnapshot | null) =>
  input.cacheWriteTokens === 0 || price?.source === "connection"
    ? null
    : (input.cacheWriteTtl ?? (harness === "claude" ? "5m" : "30m"));
const equal = (a: PricingInputs, b: PricingInputs, harness: Harness, price: PriceSnapshot | null) =>
  fields.every((k) => a[k] === b[k]) &&
  (a.cacheWriteTokens === 0 ||
    price?.source === "connection" ||
    (effectiveTtl(a, harness, price) !== "other" && effectiveTtl(b, harness, price) !== "other") ||
    (a.cacheWriteTokensByTtl?.fiveMinute === b.cacheWriteTokensByTtl?.fiveMinute &&
      a.cacheWriteTokensByTtl?.oneHour === b.cacheWriteTokensByTtl?.oneHour &&
      a.cacheWriteTokensByTtl?.conflicted === b.cacheWriteTokensByTtl?.conflicted)) &&
  effectiveTtl(a, harness, price) === effectiveTtl(b, harness, price);
function complete(input: PricingInputs, price: PriceSnapshot, harness: Harness): boolean {
  // One eligibility policy for publication and projection; do not maintain stricter shadow TTL/rate guards.
  return (
    priceTurn({ ...input, promptId: "stored", model: price.model }, harness, price, input.cacheWriteTtl).usd !== null
  );
}

/** No current catalog/credential lookup. Only the first admitted context for a share is used. */
export function stampTurnPricing(
  merged: readonly TurnTokenUsage[],
  prior: readonly TurnTokenUsage[],
  observations: readonly TurnTokenUsage[],
  admitted: readonly TurnPriceContext[],
  harness: Harness,
): TurnTokenUsage[] {
  const old = new Map(prior.map((row) => [key(row), row]));
  const observedInputs = new Map<string, PricingInputs[]>();
  for (const row of observations) {
    const identity = key(row);
    let tuples = observedInputs.get(identity);
    if (!tuples) {
      tuples = [];
      observedInputs.set(identity, tuples);
    }
    tuples.push(inputs(row, harness));
  }
  const contexts = new Map<string, TurnPriceContext>();
  for (const candidate of admitted) {
    const identity = key(candidate);
    if (contexts.has(identity)) throw new Error("Duplicate turn pricing admission.");
    contexts.set(identity, candidate);
  }
  return merged.map((row) => {
    const before = old.get(key(row));
    const previous = context(before?.pricing, row, harness, true);
    const frozen = previous ?? context(contexts.get(key(row)), row, harness, false);
    if (!frozen) return { ...row, pricing: null };
    const current = inputs(row, harness),
      saved = previous ? object(before?.pricing) : null,
      witness = storedInputs(saved?.inputs);
    // A max-per-field native merge is not necessarily a tuple any harness actually reported.
    const observed =
      (witness && equal(witness, current, harness, frozen.snapshot)) ||
      observedInputs.get(key(row))?.some((input) => equal(input, current, harness, frozen.snapshot)) === true;
    const oldUsd = saved?.usd;
    if (
      witness &&
      equal(witness, current, harness, frozen.snapshot) &&
      frozen.snapshot &&
      complete(witness, frozen.snapshot, harness) &&
      typeof oldUsd === "string" &&
      /^(0|[1-9]\d{0,31})(\.\d{1,18})?$/.test(oldUsd) &&
      saved?.unknown === null
    )
      return { ...row, pricing: { ...frozen, usd: oldUsd, unknown: null, inputs: witness } };
    const priced = observed
      ? priceTurn(row, harness, frozen.snapshot, current.cacheWriteTtl)
      : { usd: null, unknown: "tokens" as const, snapshot: frozen.snapshot };
    const pricing: StoredTurnPricing = { ...frozen, ...priced, inputs: observed ? current : null };
    return { ...row, pricing };
  });
}

function anthropicCatalogCandidates(model: string) {
  const normalized = model.trim().toLowerCase();
  const withoutWindow = normalized.replace(/\[1m\]$/, "");
  const withoutDate = withoutWindow.replace(/-\d{8}$/, "");
  return [...new Set([model, normalized, withoutWindow, withoutDate])];
}

/** Select actual-model snapshots from the session's pre-work, immutable admission book. */
export function admittedTurnContexts(
  book: unknown,
  rows: readonly TurnTokenUsage[],
  harness: Harness,
): TurnPriceContext[] {
  const v = object(book),
    prices = object(v?.prices);
  if (
    !v ||
    !prices ||
    v.schemaVersion !== 1 ||
    typeof v.customEndpoint !== "boolean" ||
    v.provider !== (harness === "claude" ? "anthropic" : "openai") ||
    !text(v.catalogRevision)
  )
    return [];
  const selected = new Map<string, TurnPriceContext>();
  for (const row of rows) {
    let price: unknown = row.model !== null && Object.hasOwn(prices, row.model) ? prices[row.model] : null;
    if (price === null && row.model !== null && harness === "claude" && !v.customEndpoint) {
      for (const alias of anthropicCatalogCandidates(row.model)) {
        if (!Object.hasOwn(prices, alias)) continue;
        const fallback = object(prices[alias]);
        if (fallback?.source === "models.dev") {
          price = { ...fallback, model: row.model };
          break;
        }
      }
    }
    const candidate = object(price);
    // Custom endpoints never inherit public rates. A catalog quote must match the admitted revision.
    if (
      candidate &&
      ((v.customEndpoint && candidate.source !== "connection") ||
        (candidate.source === "models.dev" && candidate.revision !== v.catalogRevision))
    )
      continue;
    const input = {
      schemaVersion: 1 as const,
      promptId: row.promptId,
      model: row.model,
      basis: v.basis,
      ...(v.billing !== undefined ? { billing: v.billing } : {}),
      credentialId: v.credentialId,
      credentialVersion: v.credentialVersion,
      capturedAt: v.capturedAt,
      snapshot: price,
    };
    const valid = context(input, row, harness, false);
    if (valid) selected.set(key(row), { ...valid, promptId: row.promptId, model: row.model });
  }
  return [...selected.values()];
}

/** Server projection of stored quotes only: no catalog, credential lookup or floating-point arithmetic. */
export function withServerCost(usage: SandboxUsage | null, harness: Harness): SandboxUsage | null {
  if (!usage) return null;
  const prompts = new Set(usage.turns.map((row) => row.promptId));
  const coverage =
    count(usage.turnCount) &&
    usage.turnCount === prompts.size &&
    new Set(usage.turns.map(key)).size === usage.turns.length;
  const missing = count(usage.turnCount) && usage.turnCount >= prompts.size ? usage.turnCount - prompts.size : null;
  const unpriced = new Set<string>();
  const bases = new Set<CostBasis>();
  let total = 0n,
    unknown: SessionCost["unknown"] = null;
  for (const row of usage.turns) {
    const valid = context(row.pricing, row, harness, true);
    if (valid) bases.add(valid.basis);
    const saved = object(row.pricing),
      witness = storedInputs(saved?.inputs);
    const usd = saved?.usd;
    if (
      !valid ||
      !witness ||
      !equal(witness, inputs(row, harness), harness, valid.snapshot) ||
      !valid.snapshot ||
      !complete(witness, valid.snapshot, harness) ||
      saved?.unknown !== null ||
      typeof usd !== "string" ||
      !/^(0|[1-9]\d{0,31})(\.\d{1,18})?$/.test(usd)
    ) {
      unpriced.add(row.promptId);
      unknown ??= !valid
        ? "admission"
        : saved?.unknown === "price" || saved?.unknown === "pricing_dimensions"
          ? saved.unknown
          : "tokens";
      continue;
    }
    const [whole, fraction = ""] = usd.split(".");
    total += BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
  }
  const fraction = (total % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  const usd = `${total / 10n ** 18n}${fraction ? `.${fraction}` : ""}`;
  return {
    ...usage,
    cost: {
      classification:
        coverage &&
        usage.turns.length > 0 &&
        usage.turns.every((row) => {
          const admitted = context(row.pricing, row, harness, true);
          return admitted?.billing === "subscription" && admitted.credentialId !== null;
        })
          ? "included_in_subscription"
          : coverage && unknown === null
            ? "priced"
            : "unknown",
      currency: "USD",
      usd: coverage && unknown === null ? usd : null,
      basis:
        usage.turns.every((row) => context(row.pricing, row, harness, true)) && bases.size === 1
          ? [...bases][0]!
          : null,
      unknown: coverage ? unknown : "coverage",
      unpricedTurns: missing === null ? null : unpriced.size + missing,
    },
  };
}

export async function recordTurnRateLimit(sql: Sql, id: string, promptId: string, retryAt: number | null) {
  await sql.query(
    `update public.sandbox_turn_models set rate_limit_retry_at=$3::timestamptz where sandbox_id=$1::uuid and prompt_id=$2`,
    [id, promptId, retryAt === null ? null : new Date(retryAt).toISOString()],
  );
}

export function recordSandboxAccountUsagePricing(
  sql: Sql,
  id: string,
  credentialId: string,
  credentialVersion: number,
  context: UsagePricingContext | null,
) {
  return sql.query(
    `insert into public.sandbox_account_usage_pricing(sandbox_id,credential_id,credential_version,context)
         values($1,$2,$3,$4::jsonb) on conflict do nothing`,
    [id, credentialId, credentialVersion, JSON.stringify(context)],
  );
}

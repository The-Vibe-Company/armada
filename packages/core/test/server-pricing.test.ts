import { expect, test } from "bun:test";
import type { TurnTokenUsage } from "../src/sandbox-usage.ts";
import { createUsagePricingContext, priceTurn, resolvePrice, type TokenRates } from "../src/server-pricing.ts";

const rates: TokenRates = { input: "2", output: "10", cacheRead: "0.1", cacheWrite: "2.5", reasoning: null };
const turn: TurnTokenUsage = {
  promptId: "p",
  model: "custom",
  inputTokens: 1000,
  cachedTokens: 200,
  cacheWriteTokens: 100,
  outputTokens: 300,
  reasoningTokens: 100,
};
const override = (prices = rates) =>
  resolvePrice({
    provider: "openai",
    model: "custom",
    customEndpoint: true,
    connection: { id: "c", revision: "v1", rates: prices },
  });

test("native buckets are disjoint for Codex; reasoning is not charged twice; decimal amount is exact", () => {
  // 700*2 + 200*.1 + 100*2.5 + 300*10 = 4670 microdollars.
  expect(priceTurn(turn, "codex", override(), "30m").usd).toBe("0.00467");
  // Explicit connection rates are flat across cache lifetimes; no vendor TTL is guessed.
  expect(priceTurn(turn, "codex", override()).usd).toBe("0.00467");
  // OpenCode exports uncached input, unlike Codex's inclusive native input count.
  expect(priceTurn(turn, "opencode", override()).usd).toBe("0.00527");
  const claude = { ...turn, model: "claude-sonnet-5-5" };
  const snapshot = resolvePrice({ provider: "anthropic", model: claude.model, customEndpoint: false });
  // Claude input excludes reads/writes: 1000*2 + 200*.1 + 100*2.5 + 300*10.
  expect(priceTurn(claude, "claude", snapshot, "5m").usd).toBe("0.00527");
  expect(priceTurn(turn, "codex", override({ ...rates, reasoning: "20" }), "30m").usd).toBe("0.00567");
});

test("Claude 5.6 admission captures both models including the two cache write lifetimes", () => {
  const { prices } = createUsagePricingContext({
    harness: "claude",
    credentialKind: "anthropic",
    customEndpoint: false,
  });
  expect(prices["claude-opus-5-6"]?.rates).toEqual({
    input: "4",
    output: "20",
    cacheRead: "0.2",
    cacheWrite: "5",
    cacheWriteOneHour: "8",
    reasoning: null,
  });
  expect(prices["claude-sonnet-5-6"]?.rates).toEqual({ ...rates, cacheWriteOneHour: "4" });
});

test("custom endpoint never falls back to public rates; explicit zero override wins and snapshots are detached", () => {
  expect(resolvePrice({ provider: "openai", model: "gpt-6.1-sol", customEndpoint: true })).toBeNull();
  expect(resolvePrice({ provider: "openai", model: "gpt-6.1-sol-made-up", customEndpoint: false })).toBeNull();
  const free = { input: "0", output: "0", cacheRead: "0", cacheWrite: "0", reasoning: null };
  const snapshot = override(free)!;
  free.input = "9";
  const result = priceTurn(turn, "codex", snapshot, "30m");
  snapshot.rates.input = "8";
  expect(result.usd).toBe("0");
  expect(result.snapshot?.rates.input).toBe("0");
});

test("missing or invalid observations and positive unrated classes never become zero", () => {
  for (const patch of [
    { inputTokens: null },
    { cachedTokens: 2000 },
    { outputTokens: -1 },
    { reasoningTokens: 301 },
    { cacheWriteTokens: undefined },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    expect(priceTurn({ ...turn, ...patch } as TurnTokenUsage, "codex", override(), "30m").unknown).toBe("tokens");
  }
  const publicClaude = resolvePrice({ provider: "anthropic", model: "claude-sonnet-5-5", customEndpoint: false });
  expect(priceTurn({ ...turn, model: "claude-sonnet-5-5" }, "claude", publicClaude).usd).toBe("0.00527");
  expect(priceTurn({ ...turn, model: "claude-sonnet-5-5" }, "claude", publicClaude, "other").unknown).toBe(
    "pricing_dimensions",
  );
  expect(priceTurn(turn, "codex", override({ ...rates, cacheRead: null }), "30m").unknown).toBe("price");
  expect(override({ ...rates, input: "NaN" })).toBeNull();
  const tiered = resolvePrice({ provider: "openai", model: "gpt-5.5", customEndpoint: false });
  expect(priceTurn({ ...turn, model: "gpt-5.5" }, "codex", tiered, "other").unknown).toBe("pricing_dimensions");
});

test("rated token classes do not claim unreported non-token image charges", () => {
  const snapshot = resolvePrice({ provider: "openai", model: "gpt-4o", customEndpoint: false });
  // This is the default token estimate only, not an image-service invoice.
  expect(priceTurn({ ...turn, model: "gpt-4o", cacheWriteTokens: 0 }, "codex", snapshot, "other").usd).toBe("0.00525");
});

test.each([
  { provider: "anthropic" as const, model: "claude-opus-5-5", harness: "claude" as const, usd: "4" },
  { provider: "openai" as const, model: "gpt-5.4-nano", harness: "codex" as const, usd: "0.2" },
  { provider: "openai" as const, model: "gpt-6.3-astra", harness: "codex" as const, usd: "8" },
  { provider: "google" as const, model: "gemini-4-neon", harness: "antigravity" as const, usd: "3" },
  { provider: "morph" as const, model: "morph-dsv41flash", harness: "opencode" as const, usd: "0.12" },
])("catalogue alternate modes do not veto the default token rates: $model", ({ provider, model, harness, usd }) => {
  const snapshot = resolvePrice({ provider, model, customEndpoint: false });
  const result = priceTurn(
    {
      ...turn,
      model,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    harness,
    snapshot,
  );
  expect(result.usd).toBe(usd);
  expect(result.unknown).toBeNull();
});

test("admission books freeze exact provider rates and basis without guessing custom endpoint prices", () => {
  const input = {
    harness: "claude" as const,
    credentialKind: "claude_oauth" as const,
    customEndpoint: false,
    credentialId: "account",
    credentialVersion: 3,
  };
  const context = createUsagePricingContext(input);
  expect(context).toMatchObject({
    schemaVersion: 1,
    provider: "anthropic",
    basis: "api_equivalent",
    credentialId: "account",
    credentialVersion: 3,
    prices: { "claude-sonnet-5-5": { rates: { input: "2", output: "10" } } },
  });
  const rate = context.prices["claude-sonnet-5-5"];
  if (!rate) throw Error("Missing public price fixture");
  rate.rates.input = "999";
  expect(createUsagePricingContext(input).prices["claude-sonnet-5-5"]?.rates.input).toBe("2");
  const opencode = createUsagePricingContext({
    harness: "opencode",
    credentialKind: "opencode",
    customEndpoint: false,
  });
  expect(opencode.prices).toEqual({});
  expect(opencode.basis).toBe("api_equivalent");
  const antigravity = createUsagePricingContext({
    harness: "antigravity",
    credentialKind: "antigravity",
    customEndpoint: false,
  });
  expect(antigravity).toMatchObject({
    provider: "google",
    basis: "api_equivalent",
    prices: { "gemini-4-neon": { provider: "google", rates: { input: "3", output: "15", cacheRead: "0.15" } } },
  });
  expect(priceTurn(turn, "antigravity", override())).toMatchObject({ usd: null, unknown: "price" });
  const custom = createUsagePricingContext({
    harness: "codex",
    credentialKind: "openai",
    customEndpoint: true,
    credentialId: "endpoint",
    credentialVersion: 2,
  });
  expect(custom).toMatchObject({ provider: "openai", basis: "estimated", customEndpoint: true, prices: {} });
});

// A rate is needed only for a positive disjoint pricing bucket, not its native aggregate.
test.each([
  {
    patch: { inputTokens: 0, outputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    prices: { input: null, output: "2", cacheRead: null, cacheWrite: null, reasoning: null },
    usd: "0.00002",
  },
  {
    patch: { inputTokens: 20, outputTokens: 0, cachedTokens: 20, cacheWriteTokens: 0, reasoningTokens: null },
    prices: { input: null, output: null, cacheRead: "0.1", cacheWrite: null, reasoning: "20" },
    usd: "0.000002",
  },
  {
    patch: { inputTokens: 0, outputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 10 },
    prices: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: "20" },
    usd: "0.0002",
  },
  {
    patch: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: null },
    prices: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
    usd: "0",
  },
])("zero-token classes do not require a rate (%j)", ({ patch, prices, usd }) => {
  expect(priceTurn({ ...turn, ...patch }, "codex", override(prices)).usd).toBe(usd);
});

test("Claude coordinator turn prices 1h and mixed cache writes without double charging", () => {
  const snapshot = resolvePrice({ provider: "anthropic", model: "claude-opus-5-5", customEndpoint: false });
  const native = {
    ...turn,
    model: "claude-opus-5-5",
    inputTokens: 2,
    outputTokens: 4,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 19058,
    cacheWriteTokensByTtl: { fiveMinute: 0, oneHour: 19058 },
  };
  expect(priceTurn(native, "claude", snapshot, "other").usd).toBe("0.152552");
  expect(
    priceTurn({ ...native, cacheWriteTokensByTtl: { fiveMinute: 19028, oneHour: 30 } }, "claude", snapshot, "other")
      .usd,
  ).toBe("0.095468");
  expect(
    priceTurn({ ...native, cacheWriteTokensByTtl: { fiveMinute: 0, oneHour: 30 } }, "claude", snapshot, "other")
      .unknown,
  ).toBe("pricing_dimensions");
});

test("GPT-6 token usage resolves public prices including cache reads and writes", () => {
  for (const [model, usd] of [
    ["gpt-6.2-sol", "0.00467"],
    ["gpt-6.2-astra", "0.01868"],
    ["gpt-6.3-astra", "0.01868"],
  ]) {
    const snapshot = resolvePrice({ provider: "openai", model: model!, customEndpoint: false });
    expect(priceTurn({ ...turn, model: model! }, "codex", snapshot, "30m").usd).toBe(usd!);
  }
});

test("morph credentials use per_token billing in usage pricing context", () => {
  const morph = createUsagePricingContext({
    harness: "opencode",
    credentialKind: "morph",
    customEndpoint: true,
    credentialId: "morph-cred",
    credentialVersion: 1,
  });
  expect(morph).toMatchObject({
    provider: "morph",
    basis: "estimated",
    billing: "per_token",
    customEndpoint: false,
    prices: {
      "morph-dsv41flash": {
        provider: "morph",
        model: "morph-dsv41flash",
        rates: { input: "0.12", output: "0.8", cacheRead: "0.008" },
      },
      "armada/morph-dsv41flash": {
        provider: "morph",
        model: "armada/morph-dsv41flash",
        rates: { input: "0.12", output: "0.8", cacheRead: "0.008" },
      },
    },
  });
  const morphPriced = priceTurn(
    {
      promptId: "p-morph",
      model: "armada/morph-dsv41flash",
      inputTokens: 106463,
      cachedTokens: 2895872,
      outputTokens: 24452,
      reasoningTokens: 18365,
      cacheWriteTokens: 0,
    },
    "opencode",
    morph.prices["armada/morph-dsv41flash"] ?? null,
  );
  expect(morphPriced).toMatchObject({ usd: "0.055504136", unknown: null });
  const neon = createUsagePricingContext({
    harness: "antigravity",
    credentialKind: "antigravity",
    customEndpoint: false,
    credentialId: "ag-cred",
    credentialVersion: 1,
  });
  const neonPriced = priceTurn(
    {
      promptId: "p-neon",
      model: "gemini-4-neon",
      inputTokens: 450390,
      cachedTokens: 14362566,
      outputTokens: 95340,
      reasoningTokens: 27095,
      cacheWriteTokens: 0,
    },
    "antigravity",
    neon.prices["gemini-4-neon"] ?? null,
  );
  expect(neonPriced).toMatchObject({ usd: "4.9356549", unknown: null });
  expect(
    priceTurn(
      {
        promptId: "p-neon-null-write",
        model: "gemini-4-neon",
        inputTokens: 1000,
        cachedTokens: 2000,
        outputTokens: 100,
        reasoningTokens: 50,
        cacheWriteTokens: null,
      },
      "antigravity",
      neon.prices["gemini-4-neon"] ?? null,
    ),
  ).toMatchObject({ usd: "0.0048", unknown: null });
});

test("Anthropic catalog lookup resolves Claude [1m] and -YYYYMMDD suffixes cleanly without loosening custom endpoints or OpenAI", () => {
  for (const model of ["claude-opus-5-5[1m]", "claude-sonnet-5-5-20261001", "claude-sonnet-5-5-20261001[1m]"]) {
    const snapshot = resolvePrice({ provider: "anthropic", model, customEndpoint: false });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.model).toBe(model);
    const priced = priceTurn({ ...turn, model }, "claude", snapshot, "5m");
    expect(priced.unknown).toBeNull();
    expect(priced.usd).not.toBeNull();
  }
  expect(
    resolvePrice({ provider: "anthropic", model: "claude-opus-4-5-20251101[1m]", customEndpoint: false }),
  ).not.toBeNull();
  expect(resolvePrice({ provider: "anthropic", model: "claude-opus-5-5[1m]", customEndpoint: true })).toBeNull();
  expect(resolvePrice({ provider: "anthropic", model: "claude-opus-5-5[2m]", customEndpoint: false })).toBeNull();
  expect(resolvePrice({ provider: "openai", model: "gpt-6.2-sol[1m]", customEndpoint: false })).toBeNull();
});

test("Codex omitted cacheWriteTokens prices as 0 only when OpenAI rates.cacheWrite is null", () => {
  const noCacheWriteModel = "gpt-5.3-codex";
  const snapshot = resolvePrice({ provider: "openai", model: noCacheWriteModel, customEndpoint: false });
  expect(snapshot?.rates.cacheWrite).toBeNull();
  const baseNoWrite = {
    promptId: "p-codex",
    model: noCacheWriteModel,
    inputTokens: 1000,
    cachedTokens: 200,
    outputTokens: 300,
    reasoningTokens: 0,
  };
  for (const sample of [baseNoWrite, { ...baseNoWrite, cacheWriteTokens: null }] satisfies TurnTokenUsage[]) {
    const priced = priceTurn(sample, "codex", snapshot);
    expect(priced.unknown).toBeNull();
    expect(priced.usd).not.toBeNull();
  }
  expect(priceTurn({ ...turn, model: noCacheWriteModel, cacheWriteTokens: -1 }, "codex", snapshot).unknown).toBe(
    "tokens",
  );
  expect(priceTurn({ ...turn, model: noCacheWriteModel, cacheWriteTokens: 1.5 }, "codex", snapshot).unknown).toBe(
    "tokens",
  );
  expect(priceTurn({ ...turn, model: noCacheWriteModel, cacheWriteTokens: 10 }, "codex", snapshot).unknown).toBe(
    "price",
  );
  const withCacheWrite = resolvePrice({ provider: "openai", model: "gpt-6.2-sol", customEndpoint: false });
  expect(withCacheWrite?.rates.cacheWrite).not.toBeNull();
  expect(priceTurn({ ...baseNoWrite, model: "gpt-6.2-sol" }, "codex", withCacheWrite).unknown).toBe("tokens");
  expect(
    priceTurn({ ...baseNoWrite, model: "gpt-6.2-sol", cacheWriteTokens: null }, "codex", withCacheWrite).unknown,
  ).toBe("tokens");
  expect(
    priceTurn(
      { ...baseNoWrite, model: "custom", cacheWriteTokens: null },
      "codex",
      override({ ...rates, cacheWrite: null }),
    ).unknown,
  ).toBe("tokens");
  const claudeNullWrite = resolvePrice({
    provider: "anthropic",
    model: "claude-opus-5-5",
    customEndpoint: false,
    connection: { id: "c", revision: "1", rates: { ...rates, cacheWrite: null } },
  });
  expect(
    priceTurn({ ...turn, model: "claude-opus-5-5", cacheWriteTokens: null }, "claude", claudeNullWrite).unknown,
  ).toBe("tokens");
});

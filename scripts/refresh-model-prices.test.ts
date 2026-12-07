import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MODEL_CATALOG } from "../packages/core/src/models.ts";
import catalog from "../packages/core/src/pricing/model-catalog.json";
import {
  CONNECTION_MODELS,
  MORPH_ENDPOINTS,
  MORPH_MODEL_IDS,
} from "../packages/core/src/pricing/model-options.generated.ts";
import overlay from "../packages/core/src/pricing/model-overlay.json";
import { buildModelCatalog, snapshotModels } from "./refresh-model-prices.ts";

test("one upstream snapshot and the reviewed overlay supply the model catalog", () => {
  const text = { tool_call: true, modalities: { output: ["text"] } };
  const raw = JSON.stringify({
    anthropic: {
      id: "anthropic",
      models: { demo: { id: "demo", ...text, cost: { input: 0, output: 2.5, cache_write: 1 } } },
    },
    openai: { id: "openai", models: {} },
    google: {
      id: "google",
      models: {
        "gemini-4-neon": { id: "gemini-4-neon", ...text, cost: { input: 3, output: 15, cache_read: 0.15 } },
      },
    },
    morph: {
      id: "morph",
      models: {
        "morph-dsv41flash": { id: "morph-dsv41flash", ...text, cost: { input: 0.12, output: 0.8, cache_read: 0.008 } },
      },
    },
    deepseek: { id: "deepseek", models: {} },
    openrouter: {
      id: "openrouter",
      models: {
        old: { id: "old", ...text, release_date: "2025-01-01", cost: { input: 0 } },
        new: { id: "new", ...text, release_date: "2025-02-01", name: " New model " },
        retired: { id: "retired", ...text, status: "deprecated" },
      },
    },
    azure: { id: "azure", models: { other: { id: "other", ...text } } },
  });
  const review = {
    harnesses: {
      demo: {
        defaultModel: "demo",
        defaultReasoningEffort: "medium",
        reasoningEfforts: ["medium"],
        models: [{ id: "demo", label: "Demo", reasoningEfforts: ["medium"] }],
      },
    },
    compatibleProviders: {},
    vendorLimitHints: { "anthropic/demo": { context: 128_000 } },
  };
  const snapshot = snapshotModels(raw, "2025-02-02T00:00:00Z");
  const result = buildModelCatalog(snapshot, review);

  expect(result.snapshot).toMatchObject({
    fetchedAt: "2025-02-02T00:00:00Z",
    sha256: createHash("sha256").update(raw).digest("hex"),
    models: {
      "anthropic/demo": {
        rates: { input: "0", output: "2.5", cacheRead: null, cacheWrite: "1", reasoning: null },
        unsupported: false,
      },
      "google/gemini-4-neon": {
        rates: { input: "3", output: "15", cacheRead: "0.15", cacheWrite: null, reasoning: null },
        unsupported: false,
      },
      "morph/morph-dsv41flash": {
        rates: { input: "0.12", output: "0.8", cacheRead: "0.008", cacheWrite: null, reasoning: null },
        unsupported: false,
      },
    },
  });
  expect(result.snapshot.providers.openrouter).toEqual([
    { id: "new", name: "New model", input: null, output: null, cacheRead: null },
    { id: "old", name: "old", input: "0", output: null, cacheRead: null },
  ]);
  expect(result.snapshot.providers.azure).toEqual([]);
  expect(result.harnesses.demo?.defaultModel).toBe("demo");
  expect(result.vendorLimitHints["anthropic/demo"]).toEqual({ context: 128_000 });
});

test("the vendored model catalog preserves the pre-consolidation values", () => {
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  expect(buildModelCatalog(catalog.snapshot, overlay)).toEqual(catalog);
  expect(MODEL_CATALOG).toEqual(catalog.harnesses);
  const { antigravity, ...preConsolidationHarnesses } = MODEL_CATALOG;
  expect(antigravity.defaultModel).toBe("default");
  expect(antigravity.defaultReasoningEffort).toBe("default");
  expect(antigravity.reasoningEfforts).toEqual(["default", "low", "medium", "high", "xhigh"]);
  expect(antigravity.models).toEqual([
    { id: "default", label: "Account default", reasoningEfforts: ["default", "low", "medium", "high", "xhigh"] },
    { id: "gemini-4-neon", label: "Gemini 4 Neon", reasoningEfforts: ["default", "low", "medium", "high", "xhigh"] },
    {
      id: "gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      reasoningEfforts: ["default", "low", "medium", "high", "xhigh"],
    },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", reasoningEfforts: ["default", "low", "medium", "high"] },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", reasoningEfforts: ["default", "low", "medium", "high"] },
  ]);
  expect(antigravity.models.every(({ label }) => !label.includes("confirm on staging"))).toBe(true);
  const generatedMorph = { models: MORPH_MODEL_IDS, ...MORPH_ENDPOINTS };
  expect<unknown>(generatedMorph).toEqual(catalog.compatibleProviders.morph);
  expect<unknown>(CONNECTION_MODELS).toEqual(catalog.snapshot.providers);
  // Captured from the original catalogs at 22f9482b, before switching them to generated data.
  expect({
    harnesses: digest(preConsolidationHarnesses),
    compatibleProviders: digest({ morph: generatedMorph }),
    models: digest(catalog.snapshot.models),
    providers: digest(CONNECTION_MODELS),
  }).toEqual({
    harnesses: "eaa18ffb23a7bd6ef560724f16c20afa4b177a9de43ad945d1723bbbc9046b5c",
    compatibleProviders: "8d65b0d96776542cad4e82aa89b5d80fa99c974e0fcfa985fdde7b081e717f7f",
    models: "1af5ed948b629427bce3901b1b49e38bf52736520ebd2dfe3fdeee352edec3b8",
    providers: "b984237a591f34027dab98818eea97633744f7330c83e8f66cd0b61c7d5ea3b1",
  });
});

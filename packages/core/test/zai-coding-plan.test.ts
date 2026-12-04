import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { openMigratedDatabase } from "../../../scripts/test-support/migrated-database.ts";
import * as core from "../src/index.ts";
import { createSqlVaultStore, createUsagePricingContext, type Sql } from "../src/server.ts";
import { parseZaiAccount, parseZaiQuotaResponse, ZAI_ENDPOINTS, ZAI_MODEL_IDS } from "../src/zai-coding-plan.ts";

const KEY = randomBytes(32).toString("base64");
const OBS = "2026-12-04T12:00:00.000Z";
const tok = (unit: number | undefined, percentage: unknown, extra: Record<string, unknown> = {}) => ({
  type: "TOKENS_LIMIT",
  ...(unit === undefined ? {} : { unit }),
  percentage,
  ...extra,
});

describe("Z.ai Coding Plan", () => {
  test("parses plain/JSON accounts and rejects invalid inputs without echoing secrets", () => {
    expect(core.parseCredentialKind("zai")).toBe("zai");
    expect(core.connectionPreset("zai")).toMatchObject({ id: "zai", kind: "zai", models: "harness", baseUrl: null });
    expect(core.HARNESS_CATALOG.claude.credentialKinds.includes("zai")).toBe(true);
    expect(core.HARNESS_CATALOG.opencode.credentialKinds.includes("zai")).toBe(true);
    expect(parseZaiAccount(" zai-key ")).toEqual({ apiKey: "zai-key", models: [...ZAI_MODEL_IDS] });
    expect(core.parseCredentialValue("zai", " zai-key ")).toBe("zai-key");
    const custom = JSON.stringify({ apiKey: "zai-key", models: ["glm-5", "glm-4.7", "glm-5"] });
    const expected = { apiKey: "zai-key", models: ["glm-5", "glm-4.7"] };
    expect(parseZaiAccount(custom)).toEqual(expected);
    expect(JSON.parse(core.parseCredentialValue("zai", custom))).toEqual(expected);
    expect(core.connectionModels("zai", "zai-key").map((m) => m.model)).toEqual([...ZAI_MODEL_IDS]);
    expect(core.connectionModels("zai", "{bad")).toEqual([]);
    const secret = "zai-never-echo";
    const badJson = [
      { apiKey: secret, models: [] },
      { apiKey: secret, models: ["glm-5"], extra: 1 },
      { apiKey: "{x", models: ["glm-5"] },
      { apiKey: secret, models: ["bad model!"] },
    ].map((v) => JSON.stringify(v));
    for (const input of ["", `${secret} x`, "{bad", ...badJson]) {
      expect(() => parseZaiAccount(input)).toThrow(core.VaultError);
      try {
        parseZaiAccount(input);
      } catch (err) {
        expect((err as Error).message).not.toContain(secret);
      }
    }
  });

  test("delivers endpoints for claude/opencode, refuses codex, lists models, and bills as subscription", async () => {
    const raw = JSON.stringify({ apiKey: "zai-key", models: ["glm-5", "glm-4.6"] });
    const valueEnc = await core.encryptSecret(core.parseCredentialValue("zai", raw), KEY);
    const reader = {
      credentials: async (s: "user" | "org") =>
        s === "user" ? [{ id: "zai-acc", kind: "zai" as const, valueEnc, version: 2 }] : [],
      orgBoatKey: async () => null,
    };
    const base = { userId: "u1", orgId: "o1" };
    const claude = core.toHarnessCredentials(
      await core.resolveCredentials(reader, KEY, { ...base, harness: "claude" }),
    );
    expect(claude.env.ANTHROPIC_API_KEY).toBe("zai-key");
    expect(JSON.parse(claude.env[core.CLAUDE_ENDPOINT_ENV] ?? "")).toEqual(ZAI_ENDPOINTS.claude);
    expect(claude.zaiModels).toEqual(["glm-5", "glm-4.6"]);

    const oc = core.toHarnessCredentials(await core.resolveCredentials(reader, KEY, { ...base, harness: "opencode" }));
    expect(oc.env.OPENCODE_API_KEY).toBe("zai-key");
    expect(JSON.parse(oc.env[core.OPENCODE_ENDPOINT_ENV] ?? "")).toEqual({
      version: 1,
      baseUrl: ZAI_ENDPOINTS.opencode.baseUrl,
      models: ["glm-5", "glm-4.6"],
    });
    expect(oc.zaiModels).toEqual(["glm-5", "glm-4.6"]);

    await expect(
      core.resolveCredentials(reader, KEY, { ...base, harness: "codex", credentialId: "zai-acc" }),
    ).rejects.toThrow(/Claude Code and OpenCode/);
    const listed = await core.listConnectionModels(reader, KEY, base);
    expect(listed[0]?.models.map((m) => m.model)).toEqual(["glm-5", "glm-4.6"]);
    expect(core.costBasis("zai")).toBe("api_equivalent");
    for (const harness of ["claude", "opencode"] as const) {
      const ctx = createUsagePricingContext({ harness, credentialKind: "zai", customEndpoint: true });
      expect(ctx).toMatchObject({ basis: "api_equivalent", billing: "subscription" });
    }
  });

  test("parseZaiQuotaResponse maps 5h/7d limits, clamps, ignores TIME_LIMIT, and rejects invalid data", () => {
    const t5h = Date.parse("2026-12-04T17:00:00.000Z");
    const t7d = Date.parse("2026-12-11T00:00:00.000Z");
    const limits = [
      { type: "TIME_LIMIT", unit: 5, percentage: 99, nextResetTime: t7d },
      tok(6, 64.26, { nextResetTime: t7d }),
      tok(3, 18, { number: 5, nextResetTime: t5h }),
    ];
    const parsed = parseZaiQuotaResponse({ code: 200, data: { level: "pro", limits } }, OBS);
    expect(parsed?.windows.map((w) => [w.id, w.label, w.windowDurationMins, w.usedPercent, w.resetsAt])).toEqual([
      ["five_hour", "5h limit", 300, 18, "2026-12-04T17:00:00.000Z"],
      ["seven_day", "7d limit", 10080, 64.3, "2026-12-11T00:00:00.000Z"],
    ]);
    const clamped = parseZaiQuotaResponse(
      { limits: [tok(undefined, -4, { number: 5, nextResetTime: 0 }), tok(6, 140, { nextResetTime: null })] },
      OBS,
    );
    expect(clamped?.windows.map((w) => [w.id, w.usedPercent, w.resetsAt])).toEqual([
      ["five_hour", 0, null],
      ["seven_day", 100, null],
    ]);
    const badPayloads = [
      null,
      {},
      { code: 401, data: { limits: [tok(3, 10)] } },
      { code: 200, success: false, data: { limits: [tok(3, 10)] } },
      { code: 200, data: { limits: [] } },
      { code: 200, data: { limits: [{ type: "TIME_LIMIT", unit: 5, percentage: 50 }] } },
      { code: 200, data: { limits: [tok(3, "50")] } },
    ];
    for (const bad of badPayloads) expect(parseZaiQuotaResponse(bad, OBS)).toBeNull();
  });
});

describe("Z.ai SQL schema & vault-store", () => {
  let db: Awaited<ReturnType<typeof openMigratedDatabase>>;
  let sql: Sql;
  beforeAll(async () => {
    db = await openMigratedDatabase();
    sql = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) => db.transaction((tx) => fn({ query: (t, p) => tx.query(t, p) })),
    };
  });
  afterAll(() => db.close());

  test("supports zai_quota, defaults, visibility RPCs, model preservation, and model limits", async () => {
    const [userId, orgId] = [randomUUID(), randomUUID()];
    await db.query("insert into auth.users(id) values($1)", [userId]);
    await db.query("insert into public.orgs(id,name) values($1,'ZaiOrg')", [orgId]);
    await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin')", [orgId, userId]);
    const store = createSqlVaultStore(sql);
    const { mutateAccount: mutate, setAccountVisibility: setVis } = store;
    if (!mutate || !setVis) throw new Error("missing vault methods");

    const init = core.parseCredentialValue("zai", JSON.stringify({ apiKey: "zai-k1", models: ["glm-5", "glm-4.7"] }));
    const created = await mutate(
      userId,
      { action: "set", scope: "user", kind: "zai", name: "Z.ai Pro" },
      await core.encryptSecret(init, KEY),
      KEY,
    );
    const { id, version } = created;
    if (!id || version === undefined) throw new Error("missing account id/version");

    const rot = await core.encryptSecret(core.parseCredentialValue("zai", "zai-k2"), KEY);
    await mutate(userId, { action: "set", scope: "user", id, expectedVersion: version }, rot, KEY);
    const resolved = await core.resolveCredentials(store, KEY, { userId, orgId, harness: "claude" });
    expect([resolved.env.ANTHROPIC_API_KEY, resolved.zaiModels]).toEqual(["zai-k2", ["glm-5", "glm-4.7"]]);

    for (const model of ["glm-5", "armada/glm-4.7"]) {
      await mutate(userId, { action: "limits", scope: "user", id, model, maxAgents: 2 }, undefined, KEY);
    }
    await expect(
      mutate(userId, { action: "limits", scope: "user", id, model: "unknown", maxAgents: 1 }, undefined, KEY),
    ).rejects.toThrow(/cannot serve model/);

    await mutate(userId, { action: "default", scope: "user", id }, undefined, KEY);
    const qSql =
      "insert into public.account_quota(account_id,account_version,source,observed_at,event_at,payload) values($1,1,'zai_quota',$2,1000,'{\"windows\":[]}'::jsonb)";
    await db.query(qSql, [id, OBS]);
    await expect(
      db.query("update public.credentials set scope='org', owner_id=$1 where id=$2", [orgId, id]),
    ).rejects.toThrow(/protected transaction/);
    expect((await setVis(userId, { id, org: orgId, visibility: "org" })).scope).toBe("org");
    expect((await setVis(userId, { id, org: orgId, visibility: "personal" })).scope).toBe("user");
  });
});

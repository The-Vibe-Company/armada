import { expect, test } from "bun:test";
import {
  createSqlVaultStore,
  createUsagePricingContext,
  encryptSecret,
  type UsagePricingContext,
} from "@armada/core/server";
import { createAccountBudgets } from "../src/account-budgets.ts";
import { admitLaunchAccount } from "../src/account-capacity.ts";
import { publishAccountSpend } from "../src/account-spend.ts";
import { controlFailureResponse } from "../src/control-errors.ts";
import { admitAccount } from "../src/launch-account-pool.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { selectTemplateAccount } from "../src/template-account-selection.ts";
import { admittedTurnContexts, stampTurnPricing } from "../src/turn-pricing.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { bunLikeSql, ENCRYPTION_KEY } from "./support.ts";

const getDb = useMigratedDatabase();
const uid = () => crypto.randomUUID();
const model = "gpt-5.4";
const anchor = "2026-12-15T10:00:00.000Z";
const boundary = Date.parse(anchor);
const book = (credentialId: string) =>
  createUsagePricingContext({
    harness: "codex",
    credentialId,
    credentialVersion: 1,
    credentialKind: "openai",
    customEndpoint: false,
  });

async function fixture() {
  const db = getDb();
  const statements: string[] = [];
  const sql = bunLikeSql(db, (text) => statements.push(text));
  const [user, org, api, other, plan, template, sandbox, prior] = [
    uid(),
    uid(),
    uid(),
    uid(),
    uid(),
    uid(),
    uid(),
    uid(),
  ];
  await db.query("insert into auth.users(id) values($1)", [user]);
  await db.query("insert into orgs(id,name) values($1,$2)", [org, org]);
  await db.query("insert into members(org_id,user_id,role) values($1,$2,'admin')", [org, user]);
  await db.query(
    `insert into credentials(id,scope,owner_id,kind,name,value_enc) values
    ($1,'user',$4,'openai','First',$5),($2,'user',$4,'openai','Second',$5),($3,'user',$4,'codex_auth','Plan',$5)`,
    [api, other, plan, user, new Uint8Array([1])],
  );
  await db.query("insert into launch_templates(id,org_id,owner_id,scope,name) values($1,$2,$3,'personal','API')", [
    template,
    org,
    user,
  ]);
  await db.query(
    `with revision as (
    insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
    values ($1,1,'{}',repeat('a',64),$2) returning id
  ) insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id)
    select $3,$2,ref.id::text,repeat('b',64),$1,r.id,'{}',ref.id from revision r,unnest($4::uuid[]) ref(id)`,
    [template, user, org, [sandbox, prior]],
  );
  const golden = uid();
  await db.query(
    "insert into goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id) values($1,$2,'Budget',$1::uuid::text,'org',$3)",
    [golden, org, user],
  );
  await db.query(
    `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status)
    values($1,'boat',$2,$3,$4,$5,'codex','ready')`,
    [prior, uid(), golden, org, user],
  );
  const publish = (usd: string, unpriced = false) =>
    db.query("select public.publish_account_spend($1,$2::jsonb)", [
      prior,
      JSON.stringify([
        { prompt_id: "first", account_id: api, completed_at: new Date(boundary - 1).toISOString(), usd, unpriced },
      ]),
    ]);
  const setCaps = (account: string, shared: string) =>
    db.query(
      `insert into account_api_budgets(account_id,template_id,cap_usd,frequency,reset_anchor)
    values($1,null,$3,'monthly',$5),(null,$2,$4,'daily',$5)`,
      [api, template, account, shared, anchor],
    );
  const pinned = (
    credentialId: string,
    now = boundary - 1,
    prices: UsagePricingContext | undefined = book(credentialId),
    id: string = sandbox,
  ) =>
    sql.transaction!((tx) =>
      admitLaunchAccount(
        tx,
        { credentialId, credentialVersion: 1 },
        id,
        model,
        () => now,
        { ownerId: user, orgId: org },
        true,
        prices,
        "codex",
      ),
    );
  const pool = (ids: string[], now = boundary - 1) =>
    sql.transaction!((tx) =>
      admitAccount(
        tx,
        user,
        { credentialIds: ids, harness: "codex", model },
        sandbox,
        new Map(ids.map((id) => [id, { credentialVersion: 1, model, usagePricing: book(id) }])),
        true,
        () => now,
      ),
    );
  return { db, sql, user, org, template, sandbox, prior, api, other, plan, statements, publish, setCaps, pinned, pool };
}

test("a forced launch cannot bypass the per-key cap but another key on the same template is eligible", async () => {
  const f = await fixture();
  await f.setCaps("1.000000000000000001", "2");
  await f.publish("1.000000000000000001");
  await expect(f.pinned(f.api)).rejects.toMatchObject({
    code: "budget_exhausted",
    message: expect.stringContaining(anchor),
  });
  expect(await f.pool([f.api, f.other])).toMatchObject({
    credentialId: f.other,
    skips: [{ credentialId: f.api, reason: { code: "budget_exhausted", scope: "account", resetsAt: anchor } }],
  });
  expect(await f.pool([f.api, f.other], boundary)).toMatchObject({ credentialId: f.api, skips: [] });
  const lock = f.statements.findIndex((text) => text.includes("order by b.id for update"));
  expect(lock).toBeGreaterThan(-1);
  expect(f.statements[lock + 1]).toContain("api_budget_usage");
});

test("a shared template cap excludes all API accounts, preserves subscriptions and leaves direct launches eligible", async () => {
  const f = await fixture();
  await f.setCaps("1000", "10");
  await f.publish("10");
  const response = await f.pinned(f.other).then(() => {
    throw new Error("Expected an API budget refusal");
  }, controlFailureResponse);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: { code: "budget_exhausted", message: expect.stringContaining("template") },
  });
  await expect(f.pool([f.api, f.other])).rejects.toMatchObject({ code: "budget_exhausted" });
  expect(await f.pool([f.api, f.other, f.plan])).toMatchObject({ credentialId: f.plan });
  await f.pinned(f.plan);
  await f.pinned(f.other, boundary - 1, book(f.other), uid());
  await f.pinned(f.other, boundary);
});

test("budgeted admission requires applicable prices for the selected account version and model", async () => {
  const f = await fixture();
  const unknown = { ...book(f.api), prices: {} };
  await f.pinned(f.api, boundary, unknown);
  await f.setCaps("1", "2");
  for (const pricing of [unknown, book(f.other), { ...book(f.api), credentialVersion: 2 }])
    await expect(f.pinned(f.api, boundary, pricing)).rejects.toMatchObject({ code: "pricing_unknown" });
  await f.pinned(f.api, boundary);
});

test("unpriced API usage blocks either scope until the quote is corrected or its period ends", async () => {
  const f = await fixture();
  await f.setCaps("1", "2");
  await f.publish("0", true);
  await expect(f.pinned(f.other)).rejects.toMatchObject({ code: "pricing_unknown" });
  await f.pinned(f.api, boundary);
  await f.publish("0.5");
  await f.pinned(f.api);
});

test("Antigravity counts Gemini keys and keeps Google subscriptions eligible under the same template limit", async () => {
  const { db, sql, user, org, template, sandbox, prior } = await fixture();
  const api = uid(),
    plan = uid();
  const harness = "antigravity",
    model = "gemini-4-neon";
  const actor = { userId: user, orgId: org, role: "admin" as const };
  const key = ENCRYPTION_KEY;
  await db.query(
    `insert into credentials(id,scope,owner_id,kind,name,value_enc) values
    ($1,'user',$3,'antigravity','Key',$4),($2,'user',$3,'antigravity','Google',$5)`,
    [
      api,
      plan,
      user,
      await encryptSecret(JSON.stringify({ method: "gemini-api-key", apiKey: "example" }), key),
      await encryptSecret(
        JSON.stringify({ method: "google", token: { access_token: "placeholder", refresh_token: "example" } }),
        key,
      ),
    ],
  );
  const resolver = launchCredentials(createSqlVaultStore(sql), key);
  const apiBook = (await resolver.resolve(actor, harness, api, 1)).usagePricing;
  const subBook = (await resolver.resolve(actor, harness, plan, 1)).usagePricing;
  expect(apiBook).toMatchObject({ billing: "per_token", basis: "estimated", credentialId: api });
  expect(subBook).toMatchObject({ billing: "subscription", basis: "api_equivalent", credentialId: plan });
  const manager = createAccountBudgets(sql, () => boundary);
  const limit = { capUsd: "1", reset: { frequency: "daily" as const, anchor } };
  await manager.set(user, { org, scope: "template", id: template, budget: limit });
  await manager.set(user, { org, scope: "account", id: api, budget: limit });
  const select = () =>
    sql.transaction!((tx) =>
      selectTemplateAccount(
        tx,
        actor,
        template,
        "personal",
        {
          harness,
          model,
          reasoningEffort: "high",
          provider: "modal",
          goldenId: uid(),
          goldenBinding: null,
          connections: [],
          variables: [],
          skills: [],
          accountSteps: [api, plan].map((credentialId) => ({ credentialId, credentialVersion: 1 })),
        },
        key,
        null,
        () => boundary,
      ),
    );
  expect(await select()).toMatchObject({ credentialId: api });
  const publish = async (book: UsagePricingContext | undefined, promptId: string) => {
    const rows = [
      {
        promptId,
        model,
        inputTokens: 1000000,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
      },
    ];
    const priced = stampTurnPricing(rows, [], rows, admittedTurnContexts(book, rows, harness), harness);
    await publishAccountSpend(sql, prior, new Map([[promptId, anchor]]), rows, priced, []);
  };
  await publish(subBook, "sub");
  await publish(apiBook, "paid");
  for (const scope of ["account", "template"] as const) {
    expect((await manager.list(user, { scope, org })).budgets).toMatchObject([{ spentUsd: "3", unpricedTurns: 0 }]);
  }
  expect(await select()).toMatchObject({ credentialId: plan });
  const admit = (credentialId: string, book: UsagePricingContext | undefined) =>
    sql.transaction!((tx) =>
      admitLaunchAccount(
        tx,
        { credentialId, credentialVersion: 1 },
        sandbox,
        model,
        () => boundary,
        { ownerId: user, orgId: org },
        false,
        book,
        harness,
      ),
    );
  await expect(admit(api, apiBook)).rejects.toMatchObject({ code: "budget_exhausted" });
  await expect(admit(api, subBook)).rejects.toMatchObject({ code: "budget_exhausted" });
  await admit(plan, subBook);
});

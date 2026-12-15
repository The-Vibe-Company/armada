import { expect, test } from "bun:test";
import { createUsagePricingContext, type UsagePricingContext } from "@armada/core/server";
import { admitLaunchAccount } from "../src/account-capacity.ts";
import { controlFailureResponse } from "../src/control-errors.ts";
import { admitAccount } from "../src/launch-account-pool.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { bunLikeSql } from "./support.ts";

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
  return { api, other, plan, statements, publish, setCaps, pinned, pool };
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

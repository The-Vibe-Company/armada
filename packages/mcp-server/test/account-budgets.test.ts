import { beforeAll, expect, test } from "bun:test";
import { createMemoryAuthStore } from "@armada/auth";
import { accountOperations } from "@armada/core/contract";
import { createSqlVaultStore } from "@armada/core/server";
import { createAccountBudgets } from "../src/account-budgets.ts";
import { handleControlRequest } from "../src/control.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { bunLikeSql } from "./support.ts";

const db = useMigratedDatabase();
const uid = () => crypto.randomUUID();
const [admin, member, outsider, org] = [uid(), uid(), uid(), uid()];
const [personal, shared, subscription, api, template, team] = [uid(), uid(), uid(), uid(), uid(), uid()];
const anchor = "2026-12-15T10:00:00.000Z";
const limit = { capUsd: "1000.01", reset: { frequency: "daily", anchor } } as const;
const account = { org, scope: "account" };
const templates = { org, scope: "template" };

beforeAll(async () => {
  const sql = db();
  await sql.query("insert into auth.users(id) values($1),($2),($3)", [admin, member, outsider]);
  await sql.query("insert into orgs(id,name) values($1,'Budgets')", [org]);
  await sql.query("insert into members(org_id,user_id,role) values($1,$2,'admin'),($1,$3,'member')", [
    org,
    admin,
    member,
  ]);
  await sql.query(
    `insert into credentials(id,scope,owner_id,kind,name,value_enc) values
     ($1,'user',$5,'openai','Private',$7),($2,'org',$6,'anthropic','Shared',$7),
     ($3,'user',$5,'codex_auth','Plan',$7),($4,'user',$5,'morph','Usage',$7)`,
    [personal, shared, subscription, api, member, org, new Uint8Array([1])],
  );
  await sql.query(
    "insert into launch_templates(id,org_id,owner_id,scope,name) values($1,$3,$4,'personal','Private'),($2,$3,$4,'org','Shared')",
    [template, team, org, member],
  );
});

async function post(
  operation: "listApiBudgets" | "setApiBudget",
  user: string,
  input: object,
  now = Date.parse(anchor),
) {
  const sql = bunLikeSql(db());
  const { route } = accountOperations[operation];
  const response = await handleControlRequest(
    new Request(`https://armada.test${route.path}`, {
      method: route.method,
      headers: { authorization: "Bearer a.b.c", "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
    {
      authStore: createMemoryAuthStore(),
      store: createSqlVaultStore(sql),
      encryptionKey: undefined,
      accountBudgets: createAccountBudgets(sql, () => now),
      supabase: { supabaseUrl: "https://supabase.test", anonKey: "a", fetch: async () => Response.json({ id: user }) },
    },
  );
  return response!;
}

async function set(user: string, target: object, id: string, budget: object | null = limit) {
  const response = await post("setApiBudget", user, { ...target, id, budget });
  expect(response.status).toBe(200);
  return accountOperations.setApiBudget.output.parse(await response.json()).budget;
}

async function list(user: string, target: object, now?: number) {
  const response = await post("listApiBudgets", user, target, now);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return accountOperations.listApiBudgets.output.parse(await response.json()).budgets;
}

for (const [scope, target, privateId, sharedId] of [
  ["account", account, personal, shared],
  ["template", templates, template, team],
] as const) {
  test(`${scope} budget changes require ownership or org admin rights and lists respect visibility`, async () => {
    expect(await set(member, target, privateId)).toEqual({
      id: privateId,
      ...limit,
      startsAt: anchor,
      resetsAt: "2026-12-16T10:00:00.000Z",
      spentUsd: "0",
      unpricedTurns: 0,
      approximateTurns: 0,
    });
    expect(await set(admin, target, sharedId)).toMatchObject({ id: sharedId });
    expect(await list(admin, target)).toEqual([expect.objectContaining({ id: sharedId })]);
    expect((await list(member, target)).map((row) => row.id)).toEqual(expect.arrayContaining([privateId, sharedId]));
    expect(await list(outsider, target)).toEqual([]);
    for (const [user, id, status] of [
      [admin, privateId, 404],
      [member, sharedId, 403],
      [outsider, sharedId, 404],
    ] as const) {
      expect((await post("setApiBudget", user, { ...target, id, budget: null })).status).toBe(status);
    }
    expect(await set(member, target, privateId, { capUsd: "0", reset: { frequency: "never" } })).toMatchObject({
      capUsd: "0",
      startsAt: null,
      resetsAt: null,
    });
    expect(await set(member, target, privateId, null)).toBeNull();
    expect((await list(member, target)).some((row) => row.id === privateId)).toBe(false);
  });
}

test("a budget cannot target a plan, invalid decimal or ambiguous reset timestamp", async () => {
  for (const [id, budget, status] of [
    [subscription, limit, 404],
    [api, { ...limit, capUsd: "-1" }, 400],
    [api, { ...limit, capUsd: "1.0000000000000000001" }, 400],
    [api, { ...limit, reset: { frequency: "daily", anchor: "2026-12-15" } }, 400],
  ] as const)
    expect((await post("setApiBudget", member, { ...account, id, budget })).status).toBe(status);
});

test("current-period summaries preserve exact USD and clear both estimated and unknown usage at the reset", async () => {
  const golden = uid();
  const sandbox = uid();
  await db().query(
    "insert into goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id) values($1,$2,'Budget','budget-image','org',$3)",
    [golden, org, member],
  );
  await db().query(
    `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status)
    values ($1,'boat','budget-usage',$2,$3,$4,'codex','ready')`,
    [sandbox, golden, org, member],
  );
  await db().query(
    `insert into account_spend_turns(sandbox_id,prompt_id,period_start,account_id,usd,unpriced,completed_at) values
    ($1,'known','2026-12-01',$2,0.000000000000000001,false,$3),($1,'unknown','2026-12-01',$2,0,true,$3)`,
    [sandbox, api, anchor],
  );
  expect(await set(member, account, api)).toMatchObject({ spentUsd: "0.000000000000000001", unpricedTurns: 1 });
  const after = await list(member, account, Date.parse("2026-12-16T10:00:00.000Z"));
  expect(after.find((row) => row.id === api)).toMatchObject({ spentUsd: "0", unpricedTurns: 0 });
});

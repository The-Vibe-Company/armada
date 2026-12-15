import { expect, test } from "bun:test";
import type { GoldenActor, GoldenRecord, Provider, TurnTokenUsage } from "@armada/core";
import { createSqlVaultStore, encryptSecret, type Sql } from "@armada/core/server";
import { scopeKey } from "@armada/provider-modal";
import type { PGlite } from "@electric-sql/pglite";
import { createSqlData } from "../src/data.ts";
import { admitModalLaunch } from "../src/jobs/modal-launch.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createModalLaunchAdmission } from "../src/modal-launch-admission.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { ENCRYPTION_KEY, fakeBoat } from "./support.ts";

const getDb = useMigratedDatabase();
const HARNESSES = ["claude", "codex", "opencode", "antigravity"] as const;
const txSql = (db: PGlite) =>
  ({
    query: <T>(text: string, params?: unknown[]) => db.query<T>(text, params),
    transaction: (fn) =>
      db.transaction((tx) => fn({ query: <R>(text: string, params?: unknown[]) => tx.query<R>(text, params) })),
  }) satisfies Sql;

test("Modal and Boat launch admission persist sandbox_usage_pricing for single credential and accountPool", async () => {
  const db = getDb();
  const sql = txSql(db);
  const [orgId, userId] = [crypto.randomUUID(), crypto.randomUUID()];
  await db.query("insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())", [
    userId,
  ]);
  await db.query("insert into public.orgs(id,name) values($1,'Acme')", [orgId]);
  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin')", [orgId, userId]);
  const enc = await encryptSecret("fixture-placeholder-secret", ENCRYPTION_KEY);
  const insertCred = async (kind: "claude_oauth" | "anthropic", name: string, maxAgents?: number) =>
    (
      await db.query<{ id: string; version: number }>(
        `insert into public.credentials(scope,owner_id,kind,name,value_enc,max_agents)
         values('user',$1,$2,$3,$4,$5) returning id,version`,
        [userId, kind, name, enc, maxAgents ?? null],
      )
    ).rows[0]!;
  const goldenConfig = JSON.stringify({
    repos: [{ url: "https://github.com/example/app.git", branch: "main", dir: "app" }],
    init: [],
  });
  await db.query(
    `insert into public.goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id,config)
     values($1,$2,'modal-pricing','org','modal','sb-modal','snap-modal','workspace','main','ap-test',$3::jsonb)`,
    [orgId, userId, goldenConfig],
  );
  const scope = scopeKey({
    orgId,
    userId,
    visibility: "org",
    binding: { workspace: "workspace", environment: "main", appId: "ap-test" },
  });
  await db.query(
    `insert into public.modal_machines(scope,org_id,owner_id,visibility,id,request_key,record)
     values($1,$2,$3,'org','builder','builder','{}')`,
    [scope, orgId, userId],
  );
  await db.query(
    `insert into public.modal_images(scope,name,source_id,record)
     values($1,'snap-modal','builder','{"info":{"status":"ready"},"imageId":"im-snap-modal"}')`,
    [scope],
  );
  await db.query(
    `insert into public.goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,config)
     values($1,$2,'boat-pricing','org','boat','sb-boat','snap-boat',$3::jsonb)`,
    [orgId, userId, goldenConfig],
  );

  const actor: GoldenActor = { userId, orgId, role: "admin" };
  const caller = { userId, via: "service" as const, orgs: [{ orgId, role: "admin" as const }] };
  const data = createSqlData(sql)(caller);
  const credentials = launchCredentials(createSqlVaultStore(sql), ENCRYPTION_KEY);
  const modalProvider: Provider = { ...fakeBoat().provider, id: "modal", harnesses: [...HARNESSES] };
  const boatProvider: Provider = {
    ...fakeBoat().provider,
    id: "boat",
    harnesses: [...HARNESSES],
    managementIdentity: async () => ({ scope: "org", ownerId: orgId }),
    backendIdentity: async () => ({ id: "boat-backend-1" }),
  };
  const admitModal = createModalLaunchAdmission(
    sql,
    {
      policy: {
        start: async () => {
          throw new Error("Unexpected policy start");
        },
      },
      provider: async (_actor, golden) => (golden.provider === "boat" ? boatProvider : modalProvider),
      credentials,
      connections: { async validate() {}, async bind() {} },
    },
    {},
    (input) => admitModalLaunch(sql, ENCRYPTION_KEY, input, { bindLaunch: async () => {} }),
  );
  const loadGolden = async (name: string) => {
    const [record] = await data.goldens.findByName(orgId, name);
    if (!record) throw new Error(`Missing golden ${name}`);
    return record satisfies GoldenRecord;
  };
  const [modalGolden, boatGolden] = [await loadGolden("modal-pricing"), await loadGolden("boat-pricing")];
  const subCred = await insertCred("claude_oauth", "Claude Sub", 1);
  const apiCred = await insertCred("anthropic", "Anthropic API");
  const claudeTurn: TurnTokenUsage = {
    promptId: "p1",
    model: "claude-opus-5-5",
    inputTokens: 1000,
    outputTokens: 300,
    cachedTokens: 200,
    cacheWriteTokens: 100,
    reasoningTokens: 0,
  };
  const verifyPriced = async (
    sandboxId: string,
    expected: {
      credentialId: string;
      credentialVersion: number;
      basis: "api_equivalent" | "estimated";
      billing: "subscription" | "per_token";
      classification: "included_in_subscription" | "priced";
    },
  ) => {
    const { rows } = await db.query<{ context: Record<string, unknown> }>(
      "select context from public.sandbox_usage_pricing where sandbox_id=$1",
      [sandboxId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.context).toMatchObject({
      schemaVersion: 1,
      provider: "anthropic",
      basis: expected.basis,
      billing: expected.billing,
      credentialId: expected.credentialId,
      credentialVersion: expected.credentialVersion,
    });
    await data.sandboxes.recordUsage!(sandboxId, { turnCount: 1, turns: [claudeTurn] }, { observations: [claudeTurn] });
    const sandbox = await data.sandboxes.get(sandboxId);
    expect(sandbox?.usage?.cost).toMatchObject({
      classification: expected.classification,
      basis: expected.basis,
      unknown: null,
      unpricedTurns: 0,
    });
    expect(sandbox?.usage?.cost?.usd).not.toBeNull();
  };

  const modalReceipt = await admitModal(actor, modalGolden, data, {
    golden: modalGolden.name,
    provider: "modal",
    harness: "claude",
    credentialId: subCred.id,
    model: "claude-opus-5-5",
  });
  await verifyPriced(modalReceipt.sandbox.id, {
    credentialId: subCred.id,
    credentialVersion: subCred.version,
    basis: "api_equivalent",
    billing: "subscription",
    classification: "included_in_subscription",
  });

  const boatReceipt = await admitModal(actor, boatGolden, data, {
    golden: boatGolden.name,
    provider: "boat",
    harness: "claude",
    credentialId: apiCred.id,
    model: "claude-opus-5-5",
  });
  await verifyPriced(boatReceipt.sandbox.id, {
    credentialId: apiCred.id,
    credentialVersion: apiCred.version,
    basis: "estimated",
    billing: "per_token",
    classification: "priced",
  });

  await db.query(
    `insert into public.agent_defaults(user_id,harness,credential_ids,model)
     values($1,'claude',$2::uuid[],'claude-opus-5-5')`,
    [userId, [subCred.id, apiCred.id]],
  );
  const poolReceipt = await admitModal(actor, modalGolden, data, {
    golden: modalGolden.name,
    provider: "modal",
    harness: "claude",
    model: "claude-opus-5-5",
  });
  await verifyPriced(poolReceipt.sandbox.id, {
    credentialId: apiCred.id,
    credentialVersion: apiCred.version,
    basis: "estimated",
    billing: "per_token",
    classification: "priced",
  });

  await db.query("insert into account_api_budgets(account_id,cap_usd,frequency) values($1,0,'never')", [apiCred.id]);
  const count = async () => (await db.query("select id from sandboxes where org_id=$1", [orgId])).rows.length;
  const before = await count();
  await expect(
    admitModal(actor, modalGolden, data, {
      golden: modalGolden.name,
      provider: "modal",
      harness: "claude",
      credentialId: apiCred.id,
      model: "claude-opus-5-5",
      force: true,
    }),
  ).rejects.toMatchObject({ code: "budget_exhausted" });
  expect(await count()).toBe(before);
});

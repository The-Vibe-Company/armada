import { expect, test } from "bun:test";
import { createMemoryAuthStore, generateToken, sha256Hex } from "@armada/auth";
import { createSqlVaultStore, encryptSecret, listCredentials, type Sql } from "@armada/core/server";
import type { PGlite } from "@electric-sql/pglite";
import { admitLaunchAccount, lockAndCheckStartingLaunchAccount } from "../src/account-capacity.ts";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { createSqlCredentialList } from "../src/credential-list-sql.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const database = rowOnlyDatabase();

function transactionalSql(db: PGlite) {
  const sql: Sql = {
    query: <T>(text: string, params?: unknown[]) => db.query<T>(text, params),
    transaction: async <T>(fn: (tx: Sql) => Promise<T>) =>
      db.transaction((tx) => fn({ query: <R>(text: string, params?: unknown[]) => tx.query<R>(text, params) })),
  };
  return sql;
}

function controlClient(db: PGlite, authStore = createMemoryAuthStore()) {
  const sql = transactionalSql(db);
  const store = createSqlVaultStore(sql);
  const listCredentialMetadata = createSqlCredentialList(sql, store);
  const call = async (path: string, userId: string, body: Record<string, unknown>, bearer = "header.payload.sig") => {
    const options = {
      store,
      authStore,
      listCredentialMetadata,
      supabase: {
        supabaseUrl: "https://project.supabase.co",
        anonKey: "public_placeholder",
        fetch: async () => Response.json({ id: userId }),
      },
    } as unknown as ControlOptions;
    const response = await handleControlRequest(
      new Request(`https://armada.test/api/v1/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      options,
    );
    if (!response) throw new Error(`Expected control response for ${path}`);
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown> };
  };
  return { sql, store, call };
}

test("creds/accounts/visibility validates inputs, enforces admin role, and respects service-token org binding", async () => {
  const { db, people, openaiCredentialId } = await database();
  const authStore = createMemoryAuthStore();
  authStore.addMembership(people.admin, { orgId: people.org, name: "Example", role: "admin" });
  const serviceToken = generateToken("service");
  await authStore.insertToken("service", {
    userId: people.admin,
    orgId: people.org,
    label: "visibility-service",
    hash: await sha256Hex(serviceToken),
    createdAt: new Date().toISOString(),
  });
  const { call } = controlClient(db, authStore);

  const personalId = (
    await db.query<{ id: string }>(
      "select id from public.credentials where scope='user' and owner_id=$1 and kind='claude_oauth'",
      [people.owner],
    )
  ).rows[0]!.id;

  expect(
    (await call("creds/accounts/visibility", people.admin, { id: "not-a-uuid", visibility: "org", org: people.org }))
      .status,
  ).toBe(400);
  expect(
    (await call("creds/accounts/visibility", people.admin, { id: personalId, visibility: "team", org: people.org }))
      .status,
  ).toBe(400);
  expect((await call("creds/accounts/visibility", people.admin, { id: personalId, visibility: "org" })).status).toBe(
    400,
  );
  expect(
    (await call("creds/accounts/visibility", people.admin, { id: personalId, visibility: "org", org: "   " })).status,
  ).toBe(400);

  expect(
    (await call("creds/accounts/visibility", people.owner, { id: personalId, visibility: "org", org: people.org }))
      .status,
  ).toBe(403);
  expect(
    (
      await call("creds/accounts/visibility", people.member, {
        id: openaiCredentialId,
        visibility: "personal",
        org: people.org,
      })
    ).status,
  ).toBe(403);

  expect(
    (
      await call(
        "creds/accounts/visibility",
        people.admin,
        { id: openaiCredentialId, visibility: "personal", org: people.otherOrg },
        serviceToken,
      )
    ).status,
  ).toBe(403);
  const serviceMove = await call(
    "creds/accounts/visibility",
    people.admin,
    { id: openaiCredentialId, visibility: "personal" },
    serviceToken,
  );
  expect(serviceMove.status).toBe(200);
  expect(serviceMove.json).toMatchObject({ scope: "user", account: { id: openaiCredentialId, canMakePrivate: false } });
});

test("visibility round-trip supports same-kind coexistence, legacy privatization, and blocks non-creator theft", async () => {
  const { db, people, openaiCredentialId } = await database();
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [people.org, people.owner]);
  const personalClaude = (
    await db.query<{ id: string }>(
      "select id from public.credentials where scope='user' and owner_id=$1 and kind='claude_oauth'",
      [people.owner],
    )
  ).rows[0]!.id;
  await db.query("update public.credentials set created_by=$2 where id=$1", [personalClaude, people.owner]);
  const { call } = controlClient(db);

  const shared = await call("creds/accounts/visibility", people.owner, {
    id: personalClaude,
    visibility: "org",
    org: "Example",
  });
  expect(shared.status).toBe(200);
  expect(shared.json).toMatchObject({
    scope: "org",
    orgId: people.org,
    account: { id: personalClaude, isDefault: false, canMakePrivate: true },
  });
  expect(shared.text).not.toContain("created_by");

  const orgClaudeCount = Number(
    (
      await db.query<{ count: string }>(
        "select count(*) from public.credentials where scope='org' and owner_id=$1 and kind='claude_oauth'",
        [people.org],
      )
    ).rows[0]!.count,
  );
  expect(orgClaudeCount).toBe(2);

  const stolen = await call("creds/accounts/visibility", people.admin, {
    id: personalClaude,
    visibility: "personal",
    org: people.org,
  });
  expect(stolen.status).toBe(404);

  await db.query(
    "insert into public.credentials(scope,owner_id,kind,name,value_enc) values('user',$1,'claude_oauth','Second',$2)",
    [people.owner, await encryptSecret("claude_second", ENCRYPTION_KEY)],
  );
  const privatized = await call("creds/accounts/visibility", people.owner, {
    id: personalClaude,
    visibility: "personal",
    org: people.org,
  });
  expect(privatized.status).toBe(200);
  expect(privatized.json).toMatchObject({
    scope: "user",
    account: { id: personalClaude, isDefault: false, canMakePrivate: false },
  });
  expect(privatized.json.orgId).toBeUndefined();

  const legacyPrivate = await call("creds/accounts/visibility", people.admin, {
    id: openaiCredentialId,
    visibility: "personal",
    org: people.org,
  });
  expect(legacyPrivate.status).toBe(200);
  expect(
    (
      await db.query<{ created_by: string | null }>("select created_by from public.credentials where id=$1", [
        openaiCredentialId,
      ])
    ).rows[0]?.created_by,
  ).toBe(people.admin);
});

test("visibility rejects moves with running cross-org/other-member sandboxes or reservations (409), and allows idle/stopped ones", async () => {
  const { db, people, sharedGoldenId, openaiCredentialId } = await database();
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [people.org, people.owner]);
  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'member')", [
    people.otherOrg,
    people.owner,
  ]);
  const otherGolden = (
    await db.query<{ id: string }>("select id from public.goldens where org_id=$1 limit 1", [people.otherOrg])
  ).rows[0]!.id;
  const personalClaude = (
    await db.query<{ id: string }>(
      "select id from public.credentials where scope='user' and owner_id=$1 and kind='claude_oauth'",
      [people.owner],
    )
  ).rows[0]!.id;
  const { call } = controlClient(db);

  const crossOrgSandbox = (
    await db.query<{ id: string }>(
      `insert into public.sandboxes(boat_id,golden_id,org_id,owner_id,harness,status,credential_id)
       values('cross_org_running',$1,$2,$3,'claude','running',$4) returning id`,
      [otherGolden, people.otherOrg, people.owner, personalClaude],
    )
  ).rows[0]!.id;
  expect(
    (await call("creds/accounts/visibility", people.owner, { id: personalClaude, visibility: "org", org: people.org }))
      .status,
  ).toBe(409);
  await db.query("update public.sandboxes set status='stopped', stopped_at=now() where id=$1", [crossOrgSandbox]);
  expect(
    (await call("creds/accounts/visibility", people.owner, { id: personalClaude, visibility: "org", org: people.org }))
      .status,
  ).toBe(200);

  const otherMemberSandbox = (
    await db.query<{ id: string }>(
      `insert into public.sandboxes(boat_id,golden_id,org_id,owner_id,harness,status,credential_id)
       values('other_member_running',$1,$2,$3,'codex','running',$4) returning id`,
      [sharedGoldenId, people.org, people.member, openaiCredentialId],
    )
  ).rows[0]!.id;
  expect(
    (
      await call("creds/accounts/visibility", people.admin, {
        id: openaiCredentialId,
        visibility: "personal",
        org: people.org,
      })
    ).status,
  ).toBe(409);

  await db.query("update public.sandboxes set status='ready' where id=$1", [otherMemberSandbox]);
  await db.query("insert into public.account_agent_reservations(sandbox_id,account_id) values($1,$2)", [
    crypto.randomUUID(),
    openaiCredentialId,
  ]);
  expect(
    (
      await call("creds/accounts/visibility", people.admin, {
        id: openaiCredentialId,
        visibility: "personal",
        org: people.org,
      })
    ).status,
  ).toBe(409);

  await db.query("delete from public.account_agent_reservations where account_id=$1", [openaiCredentialId]);
  expect(
    (
      await call("creds/accounts/visibility", people.admin, {
        id: openaiCredentialId,
        visibility: "personal",
        org: people.org,
      })
    ).status,
  ).toBe(200);
});

test("creds/list projects canMakePrivate for creator, legacy, non-creator admin, and member without leaking created_by", async () => {
  const { db, people, openaiCredentialId } = await database();
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [people.org, people.owner]);
  const orgClaudeId = (
    await db.query<{ id: string }>(
      "select id from public.credentials where scope='org' and owner_id=$1 and kind='claude_oauth'",
      [people.org],
    )
  ).rows[0]!.id;
  await db.query("update public.credentials set created_by=$2 where id=$1", [orgClaudeId, people.owner]);
  const { store, call } = controlClient(db);

  type ListBody = {
    user: { id?: string; canMakePrivate?: boolean }[];
    orgs: { id: string; credentials: { id?: string; kind: string; canMakePrivate?: boolean }[] }[];
  };
  const listFor = async (userId: string) => {
    const res = await call("creds/list", userId, { org: people.org });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("created_by");
    return res.json as unknown as ListBody;
  };

  const ownerList = await listFor(people.owner);
  expect(ownerList).toEqual(await listCredentials(store, people.owner, people.org));
  expect(ownerList.orgs[0]?.credentials.find((c) => c.id === orgClaudeId)?.canMakePrivate).toBe(true);
  expect(ownerList.orgs[0]?.credentials.find((c) => c.id === openaiCredentialId)?.canMakePrivate).toBe(true);
  expect(ownerList.orgs[0]?.credentials.find((c) => c.kind === "boat")?.canMakePrivate).toBeUndefined();
  expect(ownerList.user.every((c) => c.canMakePrivate === undefined)).toBe(true);

  const adminList = await listFor(people.admin);
  expect(adminList).toEqual(await listCredentials(store, people.admin, people.org));
  expect(adminList.orgs[0]?.credentials.find((c) => c.id === orgClaudeId)?.canMakePrivate).toBe(false);
  expect(adminList.orgs[0]?.credentials.find((c) => c.id === openaiCredentialId)?.canMakePrivate).toBe(true);

  const memberList = await listFor(people.member);
  expect(memberList).toEqual(await listCredentials(store, people.member, people.org));
  expect(memberList.orgs[0]?.credentials.find((c) => c.id === orgClaudeId)?.canMakePrivate).toBeUndefined();
  expect(memberList.orgs[0]?.credentials.find((c) => c.id === openaiCredentialId)?.canMakePrivate).toBeUndefined();
});

test("launch admission locks reject moved, revoked, or expired accounts", async () => {
  const { db, people, openaiCredentialId } = await database();
  const sql = transactionalSql(db);
  const { version } = (
    await db.query<{ version: number }>("select version from public.credentials where id=$1", [openaiCredentialId])
  ).rows[0]!;
  const binding = { credentialId: openaiCredentialId, credentialVersion: version };
  const memberAuth = { ownerId: people.member, orgId: people.org };
  const sandboxId = crypto.randomUUID();
  const baseNow = Date.parse("2026-12-01T00:00:00.000Z");

  await sql.transaction!((tx) =>
    lockAndCheckStartingLaunchAccount(tx, binding, sandboxId, "gpt-5.4", memberAuth, () => baseNow),
  );
  await sql.transaction!((tx) => admitLaunchAccount(tx, binding, sandboxId, "gpt-5.4", () => baseNow, memberAuth));
  await db.query("delete from public.account_agent_reservations where sandbox_id=$1", [sandboxId]);

  await db.query("select public.make_model_account_private($1::uuid, $2::uuid, $3::uuid)", [
    people.admin,
    openaiCredentialId,
    people.org,
  ]);
  for (const run of [
    () =>
      sql.transaction!((tx) =>
        lockAndCheckStartingLaunchAccount(tx, binding, sandboxId, "gpt-5.4", memberAuth, () => baseNow),
      ),
    () => sql.transaction!((tx) => admitLaunchAccount(tx, binding, sandboxId, "gpt-5.4", () => baseNow, memberAuth)),
  ]) {
    await expect(run()).rejects.toMatchObject({
      code: "credential_refused",
      message: "The selected credential is no longer available for this launch.",
    });
  }

  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin')", [
    people.otherOrg,
    people.admin,
  ]);
  await db.query("select public.share_model_account($1::uuid, $2::uuid, $3::uuid)", [
    people.admin,
    openaiCredentialId,
    people.otherOrg,
  ]);
  await expect(
    sql.transaction!((tx) =>
      lockAndCheckStartingLaunchAccount(tx, binding, sandboxId, "gpt-5.4", memberAuth, () => baseNow),
    ),
  ).rejects.toMatchObject({ code: "credential_refused" });
  await expect(
    sql.transaction!((tx) => admitLaunchAccount(tx, binding, sandboxId, "gpt-5.4", () => baseNow, memberAuth)),
  ).rejects.toMatchObject({ code: "credential_refused" });

  const otherOrgAuth = { ownerId: people.admin, orgId: people.otherOrg };
  await db.query("update public.credentials set expires_at=$2 where id=$1", [
    openaiCredentialId,
    new Date(baseNow).toISOString(),
  ]);
  await expect(
    sql.transaction!((tx) =>
      lockAndCheckStartingLaunchAccount(tx, binding, sandboxId, "gpt-5.4", otherOrgAuth, () => baseNow),
    ),
  ).rejects.toMatchObject({ code: "credential_refused" });
  await db.query("update public.credentials set expires_at=null, status='revoked' where id=$1", [openaiCredentialId]);
  await expect(
    sql.transaction!((tx) => admitLaunchAccount(tx, binding, sandboxId, "gpt-5.4", () => baseNow, otherOrgAuth)),
  ).rejects.toMatchObject({ code: "credential_refused" });
});

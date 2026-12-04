import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { applyMigrations, openDatabase } from "../../../scripts/db/apply.ts";
import {
  createSqlVaultStore,
  listCredentials,
  type Sql,
  setCredentialAccountVisibility,
  VaultError,
} from "../src/server.ts";

const db = await openDatabase();
const owner = crypto.randomUUID();
const member = crypto.randomUUID();
const org = crypto.randomUUID();
const otherOrg = crypto.randomUUID();
const account = crypto.randomUUID();
const orgAccount = crypto.randomUUID();
const fallback = crypto.randomUUID();
const sandbox = crypto.randomUUID();

beforeAll(async () => {
  await applyMigrations(db);
  await db.query("insert into auth.users(id) values($1),($2)", [owner, member]);
  await db.query("insert into public.orgs(id,name) values($1,'Destination'),($2,'Other')", [org, otherOrg]);
  await db.query("insert into public.members(org_id,user_id,role) values($1,$2,'admin'),($1,$3,'member')", [
    org,
    owner,
    member,
  ]);
  await db.query(
    `insert into public.credentials(id,scope,owner_id,kind,value_enc,is_default,version,max_agents,model_limits,name)
     values($1,'user',$3,'openai',decode('1234','hex'),true,7,3,'{"model":2}','My Account'),
           ($2,'user',$3,'openai',decode('5678','hex'),false,1,null,'{}','Fallback')`,
    [account, fallback, owner],
  );
  await db.query(
    `insert into public.credentials(id,scope,owner_id,created_by,kind,value_enc,is_default,version,max_agents,model_limits,name)
     values($1,'org',$2,$3,'claude_oauth',decode('1234','hex'),true,7,3,'{"model":2}','Team Account')`,
    [orgAccount, org, owner],
  );
  await db.query(
    `insert into public.agent_defaults(user_id,harness,credential_id,credential_ids,model)
     values($1,'codex',$2,array[$2::uuid,$3::uuid],'model')`,
    [owner, account, fallback],
  );
});

beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));
afterAll(() => db.close());

function share(actor = owner) {
  return db.query("select public.share_model_account($1,$2,$3) as id", [actor, account, org]);
}

async function bindSandbox(
  orgId: string,
  {
    sandboxOwner = owner,
    credential = account,
    status = "ready",
  }: { sandboxOwner?: string; credential?: string; status?: "starting" | "ready" | "running" | "stopped" } = {},
) {
  const golden = crypto.randomUUID();
  await db.query(
    "insert into goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id) values($1,$2,'fixture','snapshot','org',$3)",
    [golden, orgId, owner],
  );
  await db.query(
    `insert into sandboxes(id,boat_id,golden_id,org_id,owner_id,harness,status,credential_id,credential_version,stopped_at)
     values($1,'fixture',$2,$3,$4,$5,$6,$7,7,case when $6::sandbox_status='stopped' then now() end)`,
    [sandbox, golden, orgId, sandboxOwner, credential === orgAccount ? "claude" : "codex", status, credential],
  );
}

test("sharing preserves account identity and removes defaults that no longer apply", async () => {
  await bindSandbox(org);

  expect((await share()).rows).toEqual([{ id: account }]);
  expect(
    (await db.query("select credential_id,credential_version from sandboxes where id=$1", [sandbox])).rows,
  ).toEqual([{ credential_id: account, credential_version: 7 }]);
  const { rows } = await db.query(
    `select id,scope,owner_id,encode(value_enc,'hex') as ciphertext,version,max_agents,model_limits,name,is_default
     from public.credentials where id=$1`,
    [account],
  );
  expect(rows).toEqual([
    {
      id: account,
      scope: "org",
      owner_id: org,
      ciphertext: "1234",
      version: 7,
      max_agents: 3,
      model_limits: { model: 2 },
      name: "My Account",
      is_default: false,
    },
  ]);
  expect((await db.query("select credential_id,credential_ids,model from public.agent_defaults")).rows).toEqual([
    { credential_id: null, credential_ids: [fallback], model: "model" },
  ]);
});

test("a named Antigravity account can be shared and returned to its creator", async () => {
  const id = crypto.randomUUID();
  const backup = crypto.randomUUID();
  await db.query(
    `insert into public.credentials(id,scope,owner_id,created_by,kind,value_enc,is_default,name)
     values($1,'user',$3,$3,'antigravity',decode('aa','hex'),true,'Primary'),
           ($2,'user',$3,$3,'antigravity',decode('bb','hex'),false,'Backup')`,
    [id, backup, owner],
  );

  expect((await db.query("select public.share_model_account($1,$2,$3) as id", [owner, id, org])).rows).toEqual([
    { id },
  ]);
  await db.query("delete from public.credentials where id=$1", [backup]);
  expect((await db.query("select public.make_model_account_private($1,$2,$3) as id", [owner, id, org])).rows).toEqual([
    { id },
  ]);
  expect((await db.query("select scope,owner_id,is_default from public.credentials where id=$1", [id])).rows).toEqual([
    { scope: "user", owner_id: owner, is_default: false },
  ]);
});

test("sharing requires destination admin membership", async () => {
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  await db.query("update public.members set role='member' where org_id=$1 and user_id=$2", [org, owner]);
  await expect(share()).rejects.toMatchObject({ code: "42501" });
});

test("a destination administrator cannot share another user's account", async () => {
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  await expect(share(member)).rejects.toMatchObject({ code: "P0002" });
});

test("sharing succeeds with is_default=false when destination already has a same-kind account", async () => {
  const existing = crypto.randomUUID();
  await db.query(
    "insert into public.credentials(id,scope,owner_id,kind,value_enc,is_default,name) values($1,'org',$2,'openai',decode('12','hex'),true,'Existing')",
    [existing, org],
  );
  expect((await share()).rows).toEqual([{ id: account }]);
  expect(
    (
      await db.query("select id,scope,owner_id,is_default from public.credentials where id in ($1,$2) order by name", [
        existing,
        account,
      ])
    ).rows,
  ).toEqual([
    { id: existing, scope: "org", owner_id: org, is_default: true },
    { id: account, scope: "org", owner_id: org, is_default: false },
  ]);
});

test("a running sandbox in another organization prevents sharing", async () => {
  await bindSandbox(otherOrg, { status: "running" });
  await expect(share()).rejects.toMatchObject({ code: "55000" });
});

test("an idle ready or stopped sandbox in another organization allows sharing", async () => {
  await bindSandbox(otherOrg, { status: "ready" });
  expect((await share()).rows).toEqual([{ id: account }]);
});

test("an unpublished capacity reservation prevents sharing", async () => {
  await db.query("insert into public.account_agent_reservations(account_id,sandbox_id) values($1,$2)", [
    account,
    sandbox,
  ]);
  await expect(share()).rejects.toMatchObject({ code: "55000" });
});

test.each(["anon", "authenticated", "service_role"])("the share function is ungranted for %s", async (role) => {
  const { rows } = await db.query(
    "select has_function_privilege($1, 'public.share_model_account(uuid,uuid,uuid)', 'execute') as granted",
    [role],
  );
  expect(rows).toEqual([{ granted: false }]);
});

test("the service role cannot bypass the share transaction by updating the table", async () => {
  await db.exec(`
    set local role service_role;
    set local armada.share_model_account = 'on';
    create temporary table pg_proc(oid oid, proowner oid);
    insert into pg_temp.pg_proc values (
      'public.share_model_account(uuid,uuid,uuid)'::pg_catalog.regprocedure,
      (select oid from pg_catalog.pg_roles where rolname=current_user)
    );
  `);
  await expect(
    db.query("update public.credentials set scope='org', owner_id=$2 where id=$1", [account, org]),
  ).rejects.toMatchObject({ code: "23514" });
});

function makePrivate(actor = owner) {
  return db.query("select public.make_model_account_private($1,$2,$3) as id", [actor, orgAccount, org]);
}

test("privatization preserves the creator's binding and clears organization account defaults", async () => {
  await bindSandbox(org, { credential: orgAccount });
  await db.query(
    `insert into public.agent_defaults(user_id,harness,credential_id,credential_ids,model)
     values($1,'claude',$3,array[$3::uuid],'model'),($2,'claude',null,array[$3::uuid],'model')`,
    [owner, member, orgAccount],
  );

  expect((await makePrivate()).rows).toEqual([{ id: orgAccount }]);
  expect(
    (await db.query("select credential_id,credential_version from sandboxes where id=$1", [sandbox])).rows,
  ).toEqual([{ credential_id: orgAccount, credential_version: 7 }]);
  expect(
    (
      await db.query(
        `select id,scope,owner_id,created_by,encode(value_enc,'hex') as ciphertext,version,max_agents,model_limits,name,is_default
         from public.credentials where id=$1`,
        [orgAccount],
      )
    ).rows,
  ).toEqual([
    {
      id: orgAccount,
      scope: "user",
      owner_id: owner,
      created_by: owner,
      ciphertext: "1234",
      version: 7,
      max_agents: 3,
      model_limits: { model: 2 },
      name: "Team Account",
      is_default: false,
    },
  ]);
  expect(
    (await db.query("select credential_id,credential_ids from public.agent_defaults where harness='claude'")).rows,
  ).toEqual([
    { credential_id: null, credential_ids: [] },
    { credential_id: null, credential_ids: [] },
  ]);
});

test("the verified creator needs current organization admin membership", async () => {
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  await db.query("update public.members set role='member' where org_id=$1 and user_id=$2", [org, owner]);
  await expect(makePrivate()).rejects.toMatchObject({ code: "42501" });
});

test("an organization admin cannot make another creator's account private", async () => {
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  await expect(makePrivate(member)).rejects.toMatchObject({ code: "P0002" });
});

test("a legacy org account with null created_by can be made private by an org admin and sets created_by", async () => {
  await db.query("update public.credentials set created_by=null where id=$1", [orgAccount]);
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  expect((await makePrivate(member)).rows).toEqual([{ id: orgAccount }]);
  expect(
    (await db.query("select scope,owner_id,created_by,is_default from public.credentials where id=$1", [orgAccount]))
      .rows,
  ).toEqual([{ scope: "user", owner_id: member, created_by: member, is_default: false }]);
});

test("privatization succeeds with is_default=false when the actor already has a same-kind personal account", async () => {
  const existing = crypto.randomUUID();
  await db.query(
    "insert into public.credentials(id,scope,owner_id,kind,value_enc,is_default,name) values($1,'user',$2,'claude_oauth',decode('12','hex'),true,'Existing')",
    [existing, owner],
  );
  expect((await makePrivate()).rows).toEqual([{ id: orgAccount }]);
  expect(
    (
      await db.query("select id,scope,owner_id,is_default from public.credentials where id in ($1,$2) order by name", [
        existing,
        orgAccount,
      ])
    ).rows,
  ).toEqual([
    { id: existing, scope: "user", owner_id: owner, is_default: true },
    { id: orgAccount, scope: "user", owner_id: owner, is_default: false },
  ]);
});

test("another member's running sandbox prevents privatization", async () => {
  await bindSandbox(org, { sandboxOwner: member, credential: orgAccount, status: "running" });
  await expect(makePrivate()).rejects.toMatchObject({ code: "55000" });
});

test("another member's idle ready or stopped sandbox does not block privatization", async () => {
  await bindSandbox(org, { sandboxOwner: member, credential: orgAccount, status: "ready" });
  expect((await makePrivate()).rows).toEqual([{ id: orgAccount }]);
});

test("another member's stopped sandbox does not block privatization", async () => {
  await bindSandbox(org, { sandboxOwner: member, credential: orgAccount, status: "stopped" });
  expect((await makePrivate()).rows).toEqual([{ id: orgAccount }]);
});

test("an unpublished reservation prevents privatization", async () => {
  await db.query("insert into public.account_agent_reservations(account_id,sandbox_id) values($1,$2)", [
    orgAccount,
    sandbox,
  ]);
  await expect(makePrivate()).rejects.toMatchObject({ code: "55000" });
});

test.each(["anon", "authenticated", "service_role"])("the private function is ungranted for %s", async (role) => {
  const { rows } = await db.query(
    "select has_function_privilege($1, 'public.make_model_account_private(uuid,uuid,uuid)', 'execute') as granted",
    [role],
  );
  expect(rows).toEqual([{ granted: false }]);
});

test("the service role cannot bypass privatization by updating the table", async () => {
  await db.exec(`
    set local role service_role;
    set local armada.make_model_account_private = 'on';
  `);
  await expect(
    db.query("update public.credentials set scope='user', owner_id=$2 where id=$1", [orgAccount, owner]),
  ).rejects.toMatchObject({ code: "23514" });
});

function transactionalStore() {
  let savepoint = 0;
  const sql: Sql = {
    query: (text, params) => db.query(text, params),
    async transaction(fn) {
      const name = `sp_${++savepoint}`;
      await db.exec(`savepoint ${name}`);
      try {
        const result = await fn({ query: (text, params) => db.query(text, params) });
        await db.exec(`release savepoint ${name}`);
        return result;
      } catch (error) {
        await db.exec(`rollback to savepoint ${name}`);
        throw error;
      }
    },
  };
  return createSqlVaultStore(sql);
}

test("setCredentialAccountVisibility round-trips personal -> org -> personal and computes canMakePrivate", async () => {
  const store = transactionalStore();
  await db.query("update public.credentials set created_by=$2 where id=$1", [account, owner]);
  const legacyId = crypto.randomUUID();
  await db.query(
    "insert into public.credentials(id,scope,owner_id,created_by,kind,value_enc,name) values($1,'org',$2,null,'openai',decode('99','hex'),'Legacy')",
    [legacyId, org],
  );
  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);

  const shared = await setCredentialAccountVisibility(store, owner, {
    id: account,
    visibility: "org",
    org: "Destination",
  });
  expect(shared.scope).toBe("org");
  expect(shared.orgId).toBe(org);
  expect(shared.account).toMatchObject({ id: account, isDefault: false, canMakePrivate: true });
  expect("created_by" in shared.account || "createdBy" in shared.account).toBe(false);

  const ownerList = await listCredentials(store, owner, org);
  const memberAdminList = await listCredentials(store, member, org);
  expect(ownerList.orgs[0]?.credentials.find((c) => c.id === account)?.canMakePrivate).toBe(true);
  expect(ownerList.orgs[0]?.credentials.find((c) => c.id === legacyId)?.canMakePrivate).toBe(true);
  expect(memberAdminList.orgs[0]?.credentials.find((c) => c.id === account)?.canMakePrivate).toBe(false);
  expect(memberAdminList.orgs[0]?.credentials.find((c) => c.id === legacyId)?.canMakePrivate).toBe(true);
  expect(JSON.stringify(ownerList)).not.toContain("created_by");

  await db.query("update public.members set role='member' where org_id=$1 and user_id=$2", [org, member]);
  const regularMemberList = await listCredentials(store, member, org);
  expect(regularMemberList.orgs[0]?.credentials.find((c) => c.id === legacyId)?.canMakePrivate).toBeUndefined();

  const privatized = await setCredentialAccountVisibility(store, owner, {
    id: account,
    visibility: "personal",
    org,
  });
  expect(privatized.scope).toBe("user");
  expect(privatized.orgId).toBeUndefined();
  expect(privatized.account).toMatchObject({ id: account, isDefault: false, canMakePrivate: false });
});

test("setCredentialAccountVisibility maps validation, forbidden, not_found, and conflict errors cleanly", async () => {
  const store = transactionalStore();

  await expect(
    setCredentialAccountVisibility(store, owner, { id: "not-a-uuid", visibility: "org", org }),
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    setCredentialAccountVisibility(store, owner, {
      id: account,
      visibility: "team" as "org",
      org,
    }),
  ).rejects.toMatchObject({ code: "invalid" });

  await expect(
    setCredentialAccountVisibility(store, member, { id: account, visibility: "org", org }),
  ).rejects.toMatchObject({
    code: "forbidden",
    message: "Organization admin role required to change account visibility.",
  });

  await expect(store.setAccountVisibility!(member, { id: account, visibility: "org", org })).rejects.toMatchObject({
    code: "forbidden",
    message: "Organization admin role required to change account visibility.",
  });

  await db.query("update public.members set role='admin' where org_id=$1 and user_id=$2", [org, member]);
  await expect(
    setCredentialAccountVisibility(store, member, { id: orgAccount, visibility: "personal", org }),
  ).rejects.toMatchObject({
    code: "not_found",
    message: "Organization account not found, or only its creator can make it personal.",
  });
  await expect(
    setCredentialAccountVisibility(store, owner, { id: crypto.randomUUID(), visibility: "org", org }),
  ).rejects.toMatchObject({ code: "not_found", message: "Personal model account not found." });

  await bindSandbox(otherOrg, { status: "running" });
  await expect(
    setCredentialAccountVisibility(store, owner, { id: account, visibility: "org", org }),
  ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("destination organization") });

  await db.query("delete from sandboxes where id=$1", [sandbox]);
  await db.query("delete from goldens where boat_snapshot_id='snapshot'");
  await bindSandbox(org, { sandboxOwner: member, credential: orgAccount, status: "running" });
  const conflict = await setCredentialAccountVisibility(store, owner, {
    id: orgAccount,
    visibility: "personal",
    org,
  }).catch((error: unknown) => error);
  expect(conflict).toBeInstanceOf(VaultError);
  expect(conflict).toMatchObject({ code: "conflict", message: expect.stringContaining("running agent") });

  const bunErrorStore = createSqlVaultStore({
    query: async () => ({ rows: [] }),
    transaction: async () => {
      throw Object.assign(new Error("raw internal sql text"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "55000" });
    },
  });
  const mapped = await bunErrorStore.setAccountVisibility!(owner, { id: account, visibility: "org", org }).catch(
    (error: unknown) => error,
  );
  expect(mapped).toBeInstanceOf(VaultError);
  expect(mapped).toMatchObject({ code: "conflict" });
  expect(String(mapped)).not.toContain("raw internal sql text");
});

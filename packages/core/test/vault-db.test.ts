import { describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { captureGitHubAuditLogs } from "../../../scripts/test-support/github-audit.ts";
import {
  ACCOUNT_ACTIVE_WORK_PREDICATE,
  ACCOUNT_WORKING_PREDICATE,
  accountWorkingCountSql,
} from "../src/account-work-sql.ts";
import { resolveSkillpackCredential } from "../src/credentials.ts";
import { decryptSecret, encryptSecret } from "../src/crypto.ts";
import { resolveGitHubAccess } from "../src/github.ts";
import {
  addMember,
  createOrg,
  listConnectionModels,
  listCredentials,
  listMembers,
  listOrgs,
  mutateCredentialAccount,
  parseCredentialKind,
  parseCredentialValue,
  removeCredential,
  removeMember,
  resolveBoatKey,
  resolveCredentials,
  resolveModalTokens,
  type Sql,
  setCredential,
  setMemberRole,
  VaultError,
  type VaultStore,
} from "../src/index.ts";
import { createSqlVaultStore } from "../src/server.ts";
import { migratedDatabase } from "./support/database.ts";

const database = migratedDatabase();

const KEY = Buffer.alloc(32, 9).toString("base64");
const CLAUDE = "claude_user_token";
const ORG_CLAUDE = "claude_org_token";
const AUTH_JSON = '{"OPENAI_API_KEY":null,"tokens":{"access_token":"at-secret"}}';

describe("orgs and members", () => {
  test("the creator is the first admin, and org names are unique ignoring case", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "  Vibe  ");
      expect(org).toMatchObject({ name: "Vibe", role: "admin" });
      expect(await listOrgs(store, people.stan)).toEqual([org]);
      expect(await listOrgs(store, people.ada)).toEqual([]);
      await expect(createOrg(store, people.ada, "vibe")).rejects.toThrow(/already exists/);
      await expect(createOrg(store, people.ada, "   ")).rejects.toThrow(/1 to 120/);
    });
  });

  test("an admin adds, promotes and removes members; a member can do none of it", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      const added = await addMember(store, people.stan, { org: "Vibe", email: "ADA@example.com", role: "member" });
      expect(added).toMatchObject({ userId: people.ada, email: "ada@example.com", role: "member" });
      await expect(
        addMember(store, people.stan, { org: org.id, email: "ada@example.com", role: "member" }),
      ).rejects.toThrow(/already a member/);
      await expect(
        addMember(store, people.stan, { org: org.id, email: "nobody@example.com", role: "member" }),
      ).rejects.toThrow(/armada login/);

      const asMember = { org: undefined, email: "bob@example.com" };
      await expect(addMember(store, people.ada, { ...asMember, role: "member" })).rejects.toThrow(/Only an org admin/);
      await expect(setMemberRole(store, people.ada, { ...asMember, role: "admin" })).rejects.toThrow(
        /Only an org admin/,
      );
      await expect(removeMember(store, people.ada, { org: undefined, email: "stan@example.com" })).rejects.toThrow(
        /Only an org admin/,
      );

      await setMemberRole(store, people.stan, { org: undefined, email: "ada@example.com", role: "admin" });
      const listed = await listMembers(store, people.ada, "vibe");
      expect(listed.members.map((member) => [member.email, member.role])).toEqual([
        ["stan@example.com", "admin"],
        ["ada@example.com", "admin"],
      ]);
      await removeMember(store, people.stan, { org: undefined, email: "ada@example.com" });
      expect((await listMembers(store, people.stan, undefined)).members).toHaveLength(1);
      await expect(removeMember(store, people.stan, { org: undefined, email: "ada@example.com" })).rejects.toThrow(
        /not a member/,
      );
    });
  });

  test("an org keeps its last admin, and an outsider learns nothing about it", async () => {
    await withVault(async ({ store, people }) => {
      await createOrg(store, people.stan, "Vibe");
      await expect(
        setMemberRole(store, people.stan, { org: undefined, email: "stan@example.com", role: "member" }),
      ).rejects.toThrow(/at least one admin/);
      await expect(removeMember(store, people.stan, { org: undefined, email: "stan@example.com" })).rejects.toThrow(
        /at least one admin/,
      );
      await expect(listMembers(store, people.ada, "Vibe")).rejects.toThrow("You are not a member of that org.");
      await expect(listMembers(store, people.ada, "Missing")).rejects.toThrow("You are not a member of that org.");
    });
  });
});

describe("credentials", () => {
  test.each(["named", "kind-based"] as const)(
    "%s org account creation records the creator across rotations by a different admin",
    async (path) => {
      await withVault(async ({ db, store, people }) => {
        const org = await createOrg(store, people.stan, "Shared");
        await addMember(store, people.stan, { org: org.id, email: "ada@example.com", role: "admin" });
        await db.exec("set role service_role");
        const input = { scope: "org", org: org.id, kind: "openai", value: "first-key" } as const;
        if (path === "named") {
          const account = await mutateCredentialAccount(store, KEY, people.stan, { ...input, action: "set" });
          await mutateCredentialAccount(store, KEY, people.ada, {
            ...input,
            action: "set",
            id: account.id!,
            expectedVersion: 1,
            value: "rotated-key",
          });
        } else {
          await setCredential(store, KEY, people.stan, input);
          await setCredential(store, KEY, people.ada, { ...input, value: "rotated-key" });
        }
        const result = await db.query("select created_by, version from public.credentials where owner_id=$1", [org.id]);
        expect(result.rows).toEqual([{ created_by: people.stan, version: 2 }]);
      });
    },
  );

  test("legacy org account writes recheck locked authorization at persistence after validation", async () => {
    await withVault(async ({ db, store, people }) => {
      const org = await createOrg(store, people.stan, "Azure admission");
      await db.query("insert into members(org_id,user_id,role) values($1,$2,'admin')", [org.id, people.ada]);
      await setCredential(store, KEY, people.stan, {
        scope: "org",
        org: org.id,
        kind: "openai",
        value: "previous-account-key",
      });
      const before = (
        await db.query("select id,value_enc,version from credentials where owner_id=$1 and kind='openai'", [org.id])
      ).rows;
      let checked = 0;
      const gated: VaultStore = {
        ...store,
        upsertCredential: async (scope, owner, kind, sealed, actor) => {
          // Deterministic interleaving after core's final read but before the real
          // persistence transaction. No waits or concurrent process is needed.
          await db.query("update members set role='member' where org_id=$1 and user_id=$2", [org.id, people.stan]);
          return store.upsertCredential(scope, owner, kind, sealed, actor);
        },
      };
      await expect(
        setCredential(
          gated,
          KEY,
          people.stan,
          {
            scope: "org",
            org: org.id,
            kind: "openai",
            value: JSON.stringify({
              endpoint: { version: 1, baseUrl: "https://resource.openai.azure.com/openai/v1" },
              models: ["deployment"],
              apiKey: "candidate-key",
            }),
          },
          async () => {
            checked++;
          },
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(checked).toBe(1);
      const after = (
        await db.query("select id,value_enc,version from credentials where owner_id=$1 and kind='openai'", [org.id])
      ).rows;
      expect(after).toEqual(before);
    });
  });

  test("a credential is ciphertext in the database and comes back through the resolver", async () => {
    await withVault(async ({ db, store, people }) => {
      await createOrg(store, people.stan, "Vibe");
      await setCredential(store, KEY, people.stan, {
        scope: "user",
        org: undefined,
        kind: "claude_oauth",
        value: `${CLAUDE}\n`,
      });
      const geminiKey = "fixture-gemini-key";
      await setCredential(store, KEY, people.stan, {
        scope: "user",
        org: undefined,
        kind: "antigravity",
        value: geminiKey,
      });
      const largeAuth = JSON.stringify({ ...JSON.parse(AUTH_JSON), padding: "x".repeat(65000) });
      await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        kind: "codex_auth",
        value: largeAuth,
      });
      await setCredential(store, KEY, people.stan, {
        scope: "user",
        org: undefined,
        kind: "boat",
        value: "boat-personal",
      });
      await setCredential(store, KEY, people.stan, { scope: "org", org: undefined, kind: "boat", value: "boat-org" });

      const dump = await db.query<{ blob: string }>(`
        select coalesce(string_agg(encode(value_enc, 'escape'), ' '), '') as blob from credentials
        union all select coalesce(string_agg(encode(boat_api_key_enc, 'escape'), ' '), '') from orgs
      `);
      const raw = dump.rows.map((row) => row.blob).join(" ");
      for (const secret of [CLAUDE, "at-secret", "boat-personal", "boat-org", geminiKey])
        expect(raw).not.toContain(secret);
      const sizes = await db.query<{ n: number }>(
        "select octet_length(value_enc)::int as n from credentials order by 1",
      );
      expect(sizes.rows.every((row) => row.n > 12 + 16)).toBe(true);

      const org = (await listOrgs(store, people.stan))[0];
      expect(
        await resolveCredentials(store, KEY, { userId: people.stan, orgId: org?.id ?? "", harness: "antigravity" }),
      ).toMatchObject({ antigravityCredential: { method: "gemini-api-key", apiKey: geminiKey }, env: {}, files: [] });
      const selected = (await store.credentials("user", people.stan)).find(({ kind }) => kind === "antigravity");
      if (!selected?.id) throw Error("Missing Antigravity account binding");
      await expect(
        resolveCredentials(store, KEY, {
          userId: people.stan,
          orgId: org?.id ?? "",
          harness: "codex",
          credentialId: selected.id,
        }),
      ).rejects.toThrow("This account cannot drive Codex. This account works with Antigravity");
      expect(
        (await resolveCredentials(store, KEY, { userId: people.stan, orgId: org?.id ?? "", harness: "codex" })).files[0]
          ?.content,
      ).toBe(largeAuth);
      expect(
        await resolveCredentials(store, KEY, { userId: people.stan, orgId: org?.id ?? "", harness: "claude" }),
      ).toMatchObject({
        env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE },
        files: [],
        sources: [{ kind: "claude_oauth", scope: "user" }],
      });
    });
  });

  test("the user's credential wins over the org's, per harness, and the org fills the gaps", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      await addMember(store, people.stan, { org: "Vibe", email: "ada@example.com", role: "member" });
      await setCredential(store, KEY, people.stan, {
        scope: "org",
        org: "Vibe",
        kind: "claude_oauth",
        value: ORG_CLAUDE,
      });
      await setCredential(store, KEY, people.stan, {
        scope: "org",
        org: "Vibe",
        kind: "openai",
        value: "sk-org-openai",
      });
      const ada = { userId: people.ada, orgId: org.id };

      expect((await resolveCredentials(store, KEY, { ...ada, harness: "claude" })).env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: ORG_CLAUDE,
      });
      await setCredential(store, KEY, people.ada, {
        scope: "user",
        org: undefined,
        kind: "anthropic",
        value: "sk-ant-api03-ada",
      });
      expect(await resolveCredentials(store, KEY, { ...ada, harness: "claude" })).toMatchObject({
        env: { ANTHROPIC_API_KEY: "sk-ant-api03-ada" },
        sources: [{ kind: "anthropic", scope: "user" }],
      });
      expect((await resolveCredentials(store, KEY, { ...ada, harness: "codex" })).env).toEqual({
        OPENAI_API_KEY: "sk-org-openai",
      });

      await setCredential(store, KEY, people.ada, {
        scope: "user",
        org: undefined,
        kind: "codex_auth",
        value: AUTH_JSON,
      });
      await setCredential(store, KEY, people.ada, {
        scope: "user",
        org: undefined,
        kind: "claude_oauth",
        value: CLAUDE,
      });
      const codex = await resolveCredentials(store, KEY, { ...ada, harness: "codex" });
      expect(codex.env).toEqual({});
      expect(codex.files).toEqual([{ path: "/home/user/.codex/auth.json", content: AUTH_JSON, mode: 0o600 }]);
      expect((await resolveCredentials(store, KEY, { ...ada, harness: "claude" })).env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: CLAUDE,
      });
    });
  });

  test("a launch with no credential for the harness says how to add one", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      const input = { userId: people.stan, orgId: org.id };
      await expect(resolveCredentials(store, KEY, { ...input, harness: "codex" })).rejects.toThrow(
        /armada account add openai/,
      );
      await setCredential(store, KEY, people.stan, {
        scope: "user",
        org: undefined,
        kind: "claude_oauth",
        value: CLAUDE,
      });
      await expect(resolveCredentials(store, KEY, { ...input, harness: "codex" })).rejects.toBeInstanceOf(VaultError);
      await expect(
        resolveCredentials(store, Buffer.alloc(32, 1).toString("base64"), { ...input, harness: "claude" }),
      ).rejects.toThrow("A stored credential could not be decrypted.");
    });
  });

  test("only an org admin changes org credentials, and a member lists kinds, never values", async () => {
    await withVault(async ({ store, people }) => {
      await createOrg(store, people.stan, "Vibe");
      await addMember(store, people.stan, { org: "Vibe", email: "ada@example.com", role: "member" });
      const org = { scope: "org", org: "Vibe" } as const;
      await expect(
        setCredential(store, KEY, people.ada, { ...org, kind: "claude_oauth", value: CLAUDE }),
      ).rejects.toThrow(/Only an org admin/);
      await expect(setCredential(store, KEY, people.ada, { ...org, kind: "boat", value: "boat-x" })).rejects.toThrow(
        /Only an org admin/,
      );
      await expect(removeCredential(store, people.ada, { ...org, kind: "boat" })).rejects.toThrow(/Only an org admin/);

      await setCredential(store, KEY, people.stan, { ...org, kind: "claude_oauth", value: CLAUDE });
      await setCredential(store, KEY, people.stan, { ...org, kind: "boat", value: "boat-org" });
      const seen = await listCredentials(store, people.ada, undefined);
      expect(seen.user).toEqual([]);
      expect(seen.orgs[0]?.credentials.map((item) => item.kind)).toEqual(["boat", "claude_oauth"]);
      expect(JSON.stringify(seen)).not.toContain(CLAUDE);
      expect(JSON.stringify(seen)).not.toContain("boat-org");

      await removeCredential(store, people.stan, { ...org, kind: "boat" });
      await removeCredential(store, people.stan, { ...org, kind: "claude_oauth" });
      await expect(removeCredential(store, people.stan, { ...org, kind: "boat" })).rejects.toThrow(
        /No such credential/,
      );
      expect((await listCredentials(store, people.stan, "Vibe")).orgs[0]?.credentials).toEqual([]);
    });
  });

  test("setting a credential again replaces it", async () => {
    await withVault(async ({ store, people }) => {
      await createOrg(store, people.stan, "Vibe");
      const own = { scope: "user", org: undefined, kind: "anthropic" } as const;
      await setCredential(store, KEY, people.stan, { ...own, value: "sk-ant-api03-one" });
      await setCredential(store, KEY, people.stan, { ...own, value: "sk-ant-api03-two" });
      expect((await listCredentials(store, people.stan, undefined)).user).toHaveLength(1);
      const org = (await listOrgs(store, people.stan))[0];
      const resolved = await resolveCredentials(store, KEY, {
        userId: people.stan,
        orgId: org?.id ?? "",
        harness: "claude",
      });
      expect(resolved.env).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-two" });
    });
  });
});

test("singleton credentials can be replaced with the provider-only index", async () => {
  const db = database();
  await db.exec("begin");
  try {
    await withVault(async ({ store, people }) => {
      const credential = { scope: "user", org: undefined, kind: "boat" } as const;
      await setCredential(store, KEY, people.stan, { ...credential, value: "first" });
      await setCredential(store, KEY, people.stan, { ...credential, value: "second" });
      const { rows } = await db.query<{ value_enc: Uint8Array }>(
        "select value_enc from public.credentials where owner_id = $1 and kind = 'boat'",
        [people.stan],
      );
      expect(rows).toHaveLength(1);
      expect(await decryptSecret(new Uint8Array(rows[0]!.value_enc), KEY)).toBe("second");
    }, db);
  } finally {
    await db.exec("rollback");
  }
});

describe("Skillpack registry credentials", () => {
  test("tokens stay encrypted and user-over-org, without entering or changing model defaults", async () => {
    await withVault(async ({ store, db, people }) => {
      const org = await createOrg(store, people.stan, "Registry");
      await addMember(store, people.stan, { org: org.id, email: "ada@example.com", role: "member" });
      const actor = { userId: people.ada, orgId: org.id };
      const token = (digit: string) => `cmp_pat_${digit.repeat(48)}`; // Synthetic format-only fixtures.
      const set = (userId: string, scope: "user" | "org", value: string) =>
        setCredential(store, KEY, userId, { scope, org: org.id, kind: parseCredentialKind("skillpack"), value });
      expect(await resolveSkillpackCredential(store, KEY, actor)).toBeNull();
      for (const value of ["not-a-token", token("A"), token("a").slice(0, -1)]) {
        const error = await set(people.ada, "user", value).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(VaultError);
        expect(String(error)).not.toContain(value);
      }
      await expect(set(people.ada, "org", token("a"))).rejects.toThrow(/Only an org admin/);
      await set(people.stan, "org", token("a"));
      expect(await resolveSkillpackCredential(store, KEY, actor)).toEqual({ key: token("a"), scope: "org" });
      await set(people.ada, "user", token("b"));
      await expect(resolveCredentials(store, KEY, { ...actor, harness: "codex" })).rejects.toMatchObject({
        code: "missing_credential",
      });
      await setCredential(store, KEY, people.ada, {
        scope: "user",
        org: undefined,
        kind: "openai",
        value: "synthetic-model-key",
      });
      const model = (await resolveCredentials(store, KEY, { ...actor, harness: "codex" })).binding;
      if (!model) throw new Error("Missing model binding");
      await set(people.ada, "user", token("c"));
      expect(await resolveSkillpackCredential(store, KEY, actor)).toEqual({ key: token("c"), scope: "user" });
      expect(await resolveCredentials(store, KEY, { ...actor, harness: "codex" })).toMatchObject({
        binding: model,
        env: { OPENAI_API_KEY: "synthetic-model-key" },
        files: [],
      });
      const rows = await db.query<{ id: string; is_default: boolean; value_enc: Uint8Array }>(
        "select id,is_default,value_enc from credentials where kind='skillpack' and owner_id=$1",
        [people.ada],
      );
      expect(rows.rows).toHaveLength(1);
      const stored = rows.rows[0];
      if (!stored) throw new Error("Missing Skillpack credential");
      expect(stored.is_default).toBe(false);
      expect(Buffer.from(stored.value_enc).toString()).not.toContain(token("c"));
      await expect(
        mutateCredentialAccount(store, KEY, people.ada, {
          action: "default",
          scope: "user",
          id: stored.id,
        }),
      ).rejects.toThrow(/No such account/);
      await expect(db.query("update credentials set is_default=true where id=$1", [stored.id])).rejects.toThrow(
        /credentials_nonmodel_default_chk/,
      );
      await removeCredential(store, people.ada, { scope: "user", org: undefined, kind: "skillpack" });
      expect(await resolveSkillpackCredential(store, KEY, actor)).toEqual({ key: token("a"), scope: "org" });
    });
  });
});

describe("named model accounts", () => {
  test("legacy account creation applies defaults and replacement preserves overrides", async () => {
    await withVault(async ({ db, store, people }) => {
      const org = await createOrg(store, people.stan, "Defaults");
      for (const { scope, kind, expected } of [
        { scope: "user", kind: "openai", expected: null },
        { scope: "org", kind: "morph", expected: 2 },
      ] as const) {
        const owner = scope === "user" ? people.stan : org.id;
        const write = () =>
          setCredential(store, KEY, people.stan, { scope, org: org.id, kind, value: "model_key_placeholder" });
        const current = async () => {
          const { rows: active } = await db.query<{ id: string; maxAgents: number | null }>(
            `select id, max_agents as "maxAgents" from credentials
             where scope=$1 and owner_id=$2 and kind=$3 and status <> 'deleted'`,
            [scope, owner, kind],
          );
          expect(active).toHaveLength(1);
          return active[0]!;
        };
        await write();
        const initial = await current();
        expect(initial.maxAgents).toBe(expected);
        for (const maxAgents of [5, null]) {
          await store.mutateAccount!(
            people.stan,
            {
              action: "limits",
              scope,
              org: org.id,
              id: initial.id,
              maxAgents,
            },
            undefined,
            KEY,
          );
          await write();
          expect(await current()).toMatchObject({ id: initial.id, maxAgents });
        }
        await store.mutateAccount!(
          people.stan,
          {
            action: "remove",
            scope,
            org: org.id,
            id: initial.id,
          },
          undefined,
          KEY,
        );
        await write();
        expect((await current()).maxAgents).toBe(expected);
      }
    });
  });

  test("named account creation applies kind defaults and accepts explicit unlimited", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Defaults");
      for (const scope of ["user", "org"] as const) {
        for (const kind of ["morph", "openai"] as const) {
          const named = await store.mutateAccount!(
            people.stan,
            {
              action: "set",
              scope,
              org: org.id,
              kind,
            },
            new Uint8Array([1]),
            KEY,
          );
          expect(named.maxAgents).toBe(kind === "morph" ? 2 : null);
          const unlimited = await store.mutateAccount!(
            people.stan,
            {
              action: "set",
              scope,
              org: org.id,
              kind,
              maxAgents: null,
            },
            new Uint8Array([1]),
            KEY,
          );
          expect(unlimited.maxAgents).toBeNull();
        }
      }
    });
  });

  test("sealed Morph model lists survive key rotation and govern model limits", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Morph account org");
      const account = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        kind: "morph",
        value: JSON.stringify({ apiKey: "morph_account_placeholder", models: ["morph-custom"] }),
        model: "morph-custom",
        maxAgents: 1,
      });
      const rotated = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        id: account.id!,
        kind: "morph",
        expectedVersion: account.version!,
        value: "morph_rotated_placeholder",
      });
      const named = await resolveCredentials(store, KEY, {
        userId: people.stan,
        orgId: org.id,
        harness: "codex",
        credentialId: rotated.id!,
      });
      expect(named.env.OPENAI_API_KEY).toBe("morph_rotated_placeholder");
      await setCredential(store, KEY, people.stan, {
        scope: "user",
        org: undefined,
        kind: "morph",
        value: "morph_updated_placeholder",
      });
      const models = await listConnectionModels(store, KEY, { userId: people.stan, orgId: org.id });
      expect(models).toEqual([
        { id: account.id!, scope: "user", models: [{ model: "morph-custom", input: null, output: null }] },
      ]);
      const resolved = await resolveCredentials(store, KEY, {
        userId: people.stan,
        orgId: org.id,
        harness: "opencode",
        credentialId: rotated.id!,
      });
      expect(resolved.env.OPENCODE_API_KEY).toBe("morph_updated_placeholder");
      expect(JSON.parse(resolved.env.ARMADA_OPENCODE_ENDPOINT!)).toMatchObject({ models: ["morph-custom"] });
      expect(account.maxAgents).toBe(2);
      expect(account.modelLimits).toEqual({ "morph-custom": 1 });
      for (const [model, maxAgents] of [
        ["morph-custom", 2],
        ["armada/morph-custom", 1],
      ] as const) {
        const saved = await mutateCredentialAccount(store, KEY, people.stan, {
          action: "limits",
          scope: "user",
          id: account.id!,
          model,
          maxAgents,
        });
        expect(saved.modelLimits?.[model]).toBe(maxAgents);
      }
      const saved = (await store.listCredentials("user", people.stan)).find((row) => row.id === account.id)!;
      expect(saved.modelLimits).toEqual({ "morph-custom": 2, "armada/morph-custom": 1 });
      await expect(
        mutateCredentialAccount(store, KEY, people.stan, {
          action: "limits",
          scope: "user",
          id: account.id!,
          model: "armada/opus",
          maxAgents: 1,
        }),
      ).rejects.toThrow("Account cannot serve model armada/opus");
      await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        kind: "morph",
        id: account.id!,
        expectedVersion: saved.version!,
        value: JSON.stringify({ apiKey: "morph_updated_placeholder", models: ["morph-new"] }),
      });
      const cleared = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "limits",
        scope: "user",
        id: account.id!,
        model: "armada/morph-custom",
        maxAgents: null,
      });
      expect(cleared.modelLimits).toEqual({ "morph-custom": 2 });
    });
  });

  test("plain OpenCode accounts limit native catalog identifiers rather than connection deployments", async () => {
    await withVault(async ({ store, people }) => {
      const first = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        kind: "opencode",
        value: "opencode_account_placeholder",
      });
      await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "user",
        kind: "opencode",
        value: "second_account_placeholder",
      });
      for (const model of ["opencode/model-a", "opencode-go/model-b"]) {
        const saved = await mutateCredentialAccount(store, KEY, people.stan, {
          action: "limits",
          scope: "user",
          id: first.id!,
          model,
          maxAgents: 1,
        });
        expect(saved.modelLimits?.[model]).toBe(1);
      }
      expect((await store.listCredentials("user", people.stan)).map((row) => row.modelCounts)).toEqual([
        {
          "opencode/model-a": { runningAgents: 0, waitingAgents: 0 },
          "opencode-go/model-b": { runningAgents: 0, waitingAgents: 0 },
        },
        {},
      ]);
      await expect(
        mutateCredentialAccount(store, KEY, people.stan, {
          action: "limits",
          scope: "user",
          id: first.id!,
          model: "armada/deepseek-flash",
          maxAgents: 1,
        }),
      ).rejects.toThrow("Account cannot serve model");
    });
  });

  test("legacy kind-set requires an ID when another compatible kind has duplicate accounts", async () => {
    await withVault(async ({ store, people }) => {
      for (const kind of ["openai", "anthropic"] as const) {
        for (let index = 0; index < 2; index++)
          await mutateCredentialAccount(store, KEY, people.stan, {
            action: "set",
            scope: "user",
            kind,
            value: `account-${kind}-${index}`,
          });
      }
      for (const [kind, value] of [
        ["codex_auth", AUTH_JSON],
        ["claude_oauth", CLAUDE],
      ] as const) {
        await expect(
          setCredential(store, KEY, people.stan, { scope: "user", org: undefined, kind, value }),
        ).rejects.toThrow(/Multiple accounts/);
      }
      expect((await listCredentials(store, people.stan, undefined)).user).toHaveLength(4);
    });
  });
  test("ID mutations authorize owners/admins, preserve secret revisions and pin selection across default changes", async () => {
    await withVault(async ({ store, people, db }) => {
      const org = await createOrg(store, people.stan, "Accounts");
      await addMember(store, people.stan, { org: org.id, email: "ada@example.com", role: "member" });
      // Canonical account operations, including explicit CAS, run as the real service role.
      await db.exec("set role service_role");
      expect((await db.query<{ role: string }>("select current_user as role")).rows[0]?.role).toBe("service_role");
      const create = (name: string, value: string) =>
        mutateCredentialAccount(store, KEY, people.stan, { action: "set", scope: "user", kind: "openai", name, value });
      const first = await create("Work", "work-key");
      const second = await create("Personal", "personal-key");
      expect(first.id).not.toBe(second.id);
      const actor = { userId: people.stan, orgId: org.id, harness: "codex" as const };
      await expect(resolveCredentials(store, KEY, actor)).rejects.toThrow(/Multiple compatible/);
      await mutateCredentialAccount(store, KEY, people.stan, { action: "default", scope: "user", id: first.id! });
      const pinned = (await resolveCredentials(store, KEY, actor)).binding!;
      expect(pinned).toEqual({ credentialId: first.id!, credentialVersion: 1 });
      await mutateCredentialAccount(store, KEY, people.stan, { action: "default", scope: "user", id: second.id! });
      expect((await resolveCredentials(store, KEY, { ...actor, ...pinned })).env).toEqual({
        OPENAI_API_KEY: "work-key",
      });
      const before = await db.query<{ value_enc: Uint8Array }>("select value_enc from credentials where id=$1", [
        first.id,
      ]);
      const renamed = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "rename",
        scope: "user",
        id: first.id!,
        name: "Renamed",
      });
      expect(renamed.version).toBe(1);
      expect((await db.query("select value_enc from credentials where id=$1", [first.id])).rows).toEqual(before.rows);
      await expect(
        mutateCredentialAccount(store, KEY, people.ada, {
          action: "rename",
          scope: "user",
          id: first.id!,
          name: "Stolen",
        }),
      ).rejects.toThrow(/No such account/);
      await expect(
        resolveCredentials(store, KEY, { ...actor, harness: "claude", credentialId: first.id! }),
      ).rejects.toThrow(/This account cannot drive/);
      await expect(
        setCredential(store, KEY, people.stan, { scope: "user", org: undefined, kind: "openai", value: "overwrite" }),
      ).rejects.toThrow(/Multiple accounts/);
      await expect(
        removeCredential(store, people.stan, { scope: "user", org: undefined, kind: "openai" }),
      ).rejects.toThrow(/Multiple accounts/);
      const shared = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "org",
        org: org.id,
        kind: "openai",
        name: "Shared",
        value: "org-key",
      });
      await expect(
        mutateCredentialAccount(store, KEY, people.ada, {
          action: "default",
          scope: "org",
          org: org.id,
          id: shared.id!,
        }),
      ).rejects.toThrow(/Only an org admin/);
      const rotated = await mutateCredentialAccount(store, KEY, people.stan, {
        action: "set",
        scope: "org",
        org: org.id,
        id: shared.id!,
        kind: "openai",
        value: "org-key-new",
        expectedVersion: 1,
      });
      expect(rotated.version).toBe(2);
      await expect(
        mutateCredentialAccount(store, KEY, people.stan, {
          action: "set",
          scope: "org",
          org: org.id,
          id: shared.id!,
          kind: "openai",
          value: "stale-key",
          expectedVersion: 1,
        }),
      ).rejects.toThrow(/revision changed/);
      const member = { ...actor, userId: people.ada, credentialId: shared.id! };
      expect((await resolveCredentials(store, KEY, member)).env).toEqual({ OPENAI_API_KEY: "org-key-new" });
      await mutateCredentialAccount(store, KEY, people.stan, { action: "remove", scope: "user", id: first.id! });
      await expect(resolveCredentials(store, KEY, { ...actor, ...pinned })).rejects.toThrow(/revoked or changed/);
      await db.query("update credentials set status='revoked' where id=$1", [second.id]);
      await expect(resolveCredentials(store, KEY, actor)).rejects.toThrow(/revoked or changed/);
    });
  });
});

describe("boat keys", () => {
  test("a private golden uses the owner's personal key, an org golden uses the org key", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      await addMember(store, people.stan, { org: "Vibe", email: "ada@example.com", role: "member" });
      await setCredential(store, KEY, people.stan, { scope: "org", org: "Vibe", kind: "boat", value: "boat-org" });
      const ada = { userId: people.ada, orgId: org.id };

      expect(await resolveBoatKey(store, KEY, { ...ada, visibility: "private" })).toEqual({
        key: "boat-org",
        scope: "org",
      });
      await setCredential(store, KEY, people.ada, { scope: "user", org: undefined, kind: "boat", value: "boat-ada" });
      expect(await resolveBoatKey(store, KEY, { ...ada, visibility: "private" })).toEqual({
        key: "boat-ada",
        scope: "user",
      });
      expect(await resolveBoatKey(store, KEY, { ...ada, visibility: "org" })).toEqual({
        key: "boat-org",
        scope: "org",
      });
    });
  });

  test("a Modal token pair is stored whole, resolved from one scope, and never reaches a model environment", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      await addMember(store, people.stan, { org: "Vibe", email: "ada@example.com", role: "member" });
      const ada = { userId: people.ada, orgId: org.id };
      const modal = (scope: "user" | "org", who: string, value: string) =>
        setCredential(store, KEY, who, { scope, org: scope === "org" ? "Vibe" : undefined, kind: "modal", value });

      // Half a pair, or halves that are not Modal's, are refused before anything is stored, without echoing them.
      for (const value of ["ak-onlytheid01", '{"token_id":"ak-onlytheid01"}', "as-secret0001 ak-reversed01"]) {
        const refused = await modal("user", people.ada, value).catch((error: Error) => error);
        expect(refused).toBeInstanceOf(VaultError);
        expect((refused as Error).message).not.toContain("onlytheid");
      }
      expect((await listCredentials(store, people.ada, undefined)).user).toEqual([]);

      await modal("org", people.stan, '{"token_id":"ak-orgtoken01","token_secret":"as-orgsecret01"}');
      await modal("user", people.ada, "ak-adatoken01 as-adasecret01");
      const pair = (tokens: { tokenId: string; tokenSecret: string; scope: string }) => [
        tokens.tokenId,
        tokens.tokenSecret,
        tokens.scope,
      ];
      expect(pair(await resolveModalTokens(store, KEY, { ...ada, visibility: "private" }))).toEqual([
        "ak-adatoken01",
        "as-adasecret01",
        "user",
      ]);
      expect(pair(await resolveModalTokens(store, KEY, { ...ada, visibility: "org" }))).toEqual([
        "ak-orgtoken01",
        "as-orgsecret01",
        "org",
      ]);
      // A management credential: no harness resolves it into the sandbox environment.
      await expect(resolveCredentials(store, KEY, { ...ada, harness: "claude" })).rejects.toMatchObject({
        code: "missing_credential",
      });
    });
  });

  test("without a key the error says who can set one", async () => {
    await withVault(async ({ store, people }) => {
      const org = await createOrg(store, people.stan, "Vibe");
      const input = { userId: people.stan, orgId: org.id };
      await expect(resolveBoatKey(store, KEY, { ...input, visibility: "org" })).rejects.toThrow(/org admin sets it/);
      await setCredential(store, KEY, people.stan, { scope: "user", org: undefined, kind: "boat", value: "boat-stan" });
      await expect(resolveBoatKey(store, KEY, { ...input, visibility: "org" })).rejects.toThrow(
        /org has no boat.dev key/,
      );
    });
  });
});

describe("credential values", () => {
  test("a token is trimmed and must be one word, an auth.json must be a JSON object", () => {
    expect(parseCredentialValue("claude_oauth", "  sk-ant-oat01-x\n")).toBe("sk-ant-oat01-x");
    expect(() => parseCredentialValue("openai", "")).toThrow(/empty/);
    expect(() => parseCredentialValue("openai", "sk a b")).toThrow(/no spaces/);
    expect(() => parseCredentialValue("openai", "x".repeat(9000))).toThrow(/too long/);
    expect(() => parseCredentialValue("codex_auth", "not json")).toThrow(/JSON file/);
    expect(() => parseCredentialValue("codex_auth", "[]")).toThrow(/JSON object/);
    expect(() => parseCredentialValue("codex_auth", "{}")).toThrow(/JSON object/);
    expect(parseCredentialValue("codex_auth", `\n${AUTH_JSON}\n`)).toBe(AUTH_JSON);
  });

  test("a rejected value is never echoed in the error", () => {
    try {
      parseCredentialValue("openai", "sk secret-part");
    } catch (error) {
      expect(String(error)).not.toContain("secret-part");
    }
  });

  test("kinds are named the way the CLI spells them", () => {
    expect(parseCredentialKind("claude-oauth")).toBe("claude_oauth");
    expect(parseCredentialKind("Codex-Auth")).toBe("codex_auth");
    expect(parseCredentialKind("opencode")).toBe("opencode");
    expect(() => parseCredentialKind("unknown")).toThrow(/Unknown credential 'unknown'/);
    expect(parseCredentialKind("antigravity")).toBe("antigravity");
  });
});

interface People {
  stan: string;
  ada: string;
  bob: string;
}

describe("GitHub connections", () => {
  test("reconnecting B discards cached A and the next launch resolves B", async () => {
    await withVault(async ({ store, db, people }) => {
      await db.query(
        `insert into github_connections (user_id, github_id, login, refresh_token_enc, access_token_enc, access_expires_at)
         values ($1, 1, 'account-a', $2, $3, '2099-01-01')`,
        [people.stan, await encryptSecret("refresh-a", KEY), await encryptSecret("access-a", KEY)],
      );
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [people.stan]);
      await db.query("select save_github_connection(2, 'account-b', null, $1::bytea, null)", [
        await encryptSecret("refresh-b", KEY),
      ]);
      const saved = await store.getGitHubConnection(people.stan);
      expect(saved?.accessTokenEnc).toBeNull();
      expect(saved?.accessExpiresAt).toBeNull();
      const result = await resolveGitHubAccess(
        {
          store,
          encryptionKey: KEY,
          app: { clientId: "app", clientSecret: "secret" },
          fetch: (async (url, init) => {
            if (String(url).includes("access_token")) {
              expect(JSON.parse(String(init?.body)).refresh_token).toBe("refresh-b");
              return Response.json({ access_token: "access-b", refresh_token: "rotated-b", expires_in: 28800 });
            }
            expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-b");
            return Response.json({ id: 2, login: "account-b", name: null });
          }) as typeof fetch,
        },
        people.stan,
      );
      expect(result).toMatchObject({ status: "connected", token: "access-b", identity: { id: 2 } });
      expect((await store.getGitHubConnection(people.stan))?.githubId).toBe(2);
    });
  });

  test("a failed best-effort profile write does not roll back consumed token rotation", async () => {
    await withVault(async ({ store, db, people }) => {
      await db.query(
        "insert into github_connections (user_id, github_id, login, refresh_token_enc) values ($1, 1, 'before', $2)",
        [people.stan, await encryptSecret("refresh-before", KEY)],
      );
      await db.exec(`
        create function refuse_profile() returns trigger language plpgsql as $$
        begin
          if new.login <> old.login then raise exception 'profile unavailable'; end if;
          return new;
        end; $$;
        create trigger refuse_profile before update on github_connections
          for each row execute function refuse_profile();
      `);
      try {
        const result = await resolveGitHubAccess(
          {
            store,
            encryptionKey: KEY,
            app: { clientId: "app", clientSecret: "secret" },
            fetch: (async (url) =>
              Response.json(
                String(url).includes("access_token")
                  ? { access_token: "access-after", refresh_token: "refresh-after", expires_in: 28800 }
                  : { id: 1, login: "renamed", name: null },
              )) as typeof fetch,
          },
          people.stan,
        );
        expect(result.status).toBe("connected");
        const saved = await store.getGitHubConnection(people.stan);
        expect(saved?.login).toBe("before");
        expect(saved?.accessTokenEnc).not.toBeNull();
        if (!saved) throw new Error("Connection disappeared");
        expect(await decryptSecret(new Uint8Array(saved.refreshTokenEnc), KEY)).toBe("refresh-after");
      } finally {
        await db.exec("drop trigger refuse_profile on github_connections; drop function refuse_profile()");
      }
    });
  });

  test("a rotated refresh token replaces the one it was read with, once", async () => {
    await withVault(async ({ store, db, people }) => {
      await db.query(
        `insert into github_connections (user_id, github_id, login, refresh_token_enc)
         values ($1, 583231, 'octocat', $2::bytea)`,
        [people.stan, new Uint8Array([1, 2, 3])],
      );
      const read = await store.getGitHubConnection(people.stan);
      expect(read).toMatchObject({
        userId: people.stan,
        githubId: 583231,
        login: "octocat",
        name: null,
        revokedAt: null,
      });
      expect([...(read?.refreshTokenEnc ?? [])]).toEqual([1, 2, 3]);
      expect(await store.getGitHubConnection(people.ada)).toBeNull();

      const expiry = new Date("2027-05-10T12:00:00.000Z");
      expect(
        await store.rotateGitHubToken(people.stan, new Uint8Array([1, 2, 3]), {
          refreshTokenEnc: new Uint8Array([4, 5]),
          refreshExpiresAt: expiry,
          accessTokenEnc: new Uint8Array([6]),
          accessExpiresAt: expiry,
        }),
      ).toBe(true);
      expect(
        await store.rotateGitHubToken(people.stan, new Uint8Array([1, 2, 3]), {
          refreshTokenEnc: new Uint8Array([9]),
          refreshExpiresAt: null,
          accessTokenEnc: new Uint8Array([6]),
          accessExpiresAt: expiry,
        }),
      ).toBe(false);
      const rotated = await store.getGitHubConnection(people.stan);
      expect([...(rotated?.refreshTokenEnc ?? [])]).toEqual([4, 5]);
      expect(rotated?.refreshExpiresAt?.toISOString()).toBe(expiry.toISOString());

      await store.updateGitHubProfile(people.stan, { id: 583231, login: "octo-renamed", name: "The Octocat" });
      expect(await store.getGitHubConnection(people.stan)).toMatchObject({
        login: "octo-renamed",
        name: "The Octocat",
      });
    });
  });

  test("a revoked connection is flagged only while its token is the one GitHub refused, and is not rotated", async () => {
    await withVault(async ({ store, db, people }) => {
      await db.query(
        `insert into github_connections (user_id, github_id, login, refresh_token_enc)
         values ($1, 1, 'octocat', $2::bytea)`,
        [people.stan, new Uint8Array([1])],
      );
      expect(await store.markGitHubRevoked(people.stan, new Uint8Array([7]))).toBe(false);
      expect((await store.getGitHubConnection(people.stan))?.revokedAt).toBeNull();
      expect(await store.markGitHubRevoked(people.stan, new Uint8Array([1]))).toBe(true);
      expect((await store.getGitHubConnection(people.stan))?.revokedAt).toBeInstanceOf(Date);
      expect(
        await store.rotateGitHubToken(people.stan, new Uint8Array([1]), {
          refreshTokenEnc: new Uint8Array([2]),
          refreshExpiresAt: null,
          accessTokenEnc: new Uint8Array([6]),
          accessExpiresAt: new Date("2027-05-10T12:00:00.000Z"),
        }),
      ).toBe(false);
    });
  });

  test("a local refresh queue serializes scoped callbacks without a database transaction", async () => {
    await withVault(async ({ db, people }) => {
      const serialSql: Sql = {
        query: db.query.bind(db),
        autonomousQuery: db.query.bind(db),
        transaction: async () => {
          throw new Error("HTTP refresh must not reserve a transaction");
        },
      };
      const first = createSqlVaultStore(serialSql);
      const second = createSqlVaultStore(serialSql);
      let releaseFirst!: () => void;
      const held = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        firstEntered = resolve;
      });
      const firstRun = first.withGitHubConnectionRefresh(people.stan, async () => {
        firstEntered();
        await held;
      });
      await entered;
      let secondEntered = false;
      const secondRun = second.withGitHubConnectionRefresh(people.stan, async () => {
        secondEntered = true;
      });
      await Promise.resolve();
      expect(secondEntered).toBe(false);
      releaseFirst();
      await Promise.all([firstRun, secondRun]);
      expect(secondEntered).toBe(true);
      await expect(
        first.withGitHubConnectionRefresh(people.stan, async () => {
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      await second.withGitHubConnectionRefresh(people.stan, async () => {
        secondEntered = true;
      });
    });
  });
});

type VaultRun = (ctx: { db: PGlite; store: VaultStore; people: People }) => Promise<void>;

async function withVault(run: VaultRun, db = database()): Promise<void> {
  const people = { stan: crypto.randomUUID(), ada: crypto.randomUUID(), bob: crypto.randomUUID() };
  await db.query(
    "insert into auth.users (id, email) values ($1, 'stan@example.com'), ($2, 'ada@example.com'), ($3, 'bob@example.com')",
    [people.stan, people.ada, people.bob],
  );
  await run({ db, store: createSqlVaultStore(db), people });
}

// Token resolution in these fixtures must not leak audit records to stdout.
captureGitHubAuditLogs();

// Real migrated vault is the owner of credential grouping, encrypted delivery and user-JWT fences.
test("OpenCode accounts keep independent defaults, sealed endpoints and the model-account RLS fence", async () => {
  await withVault(async ({ store, people, db }) => {
    const org = await createOrg(store, people.stan, "OpenCode accounts");
    const apiKey = crypto.randomUUID();
    const codex = await mutateCredentialAccount(store, KEY, people.stan, {
      action: "set",
      scope: "user",
      kind: "openai",
      value: "fake-codex-key",
      name: "Codex",
    });
    const account = await mutateCredentialAccount(store, KEY, people.stan, {
      action: "set",
      scope: "user",
      kind: "opencode",
      name: "DeepSeek",
      value: JSON.stringify({
        endpoint: { version: 1, baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-flash"] },
        apiKey,
      }),
    });
    for (const id of [codex.id!, account.id!])
      await mutateCredentialAccount(store, KEY, people.stan, { action: "default", scope: "user", id });
    expect(
      (await listCredentials(store, people.stan, undefined)).user
        .filter((c) => c.isDefault)
        .map((c) => c.id)
        .sort(),
    ).toEqual([codex.id!, account.id!].sort());
    const actor = { userId: people.stan, orgId: org.id, harness: "opencode" as const, credentialId: account.id! };
    const resolved = await resolveCredentials(store, KEY, actor);
    expect(resolved.env.OPENCODE_API_KEY).toBe(apiKey);
    expect(resolved.env.OPENAI_API_KEY).toBeUndefined();
    expect(JSON.parse(resolved.env.ARMADA_OPENCODE_ENDPOINT!)).toMatchObject({
      baseUrl: "https://api.deepseek.com/v1",
      models: ["deepseek-flash"],
    });
    await expect(resolveCredentials(store, KEY, { ...actor, harness: "codex" })).rejects.toThrow(
      /This account cannot drive/,
    );
    const encrypted = (
      await db.query<{ value_enc: Uint8Array }>("select value_enc from credentials where id=$1", [account.id])
    ).rows[0]!.value_enc;
    expect(Buffer.from(encrypted).toString()).not.toContain(apiKey);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [people.stan]);
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select value_enc from credentials where id=$1", [account.id])).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        db.query("insert into credentials(scope,owner_id,kind,value_enc) values('user',$1,'opencode',$2)", [
          people.stan,
          encrypted,
        ]),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await db.exec("reset role");
    }
  });
});

test("updateGitHubInstallations persists up to 64 KB without rotating connection_epoch", async () => {
  await withVault(async ({ db, people }) => {
    const store = createSqlVaultStore(db);
    const set = (u: string, v: Parameters<typeof store.updateGitHubInstallations>[1]) =>
      store.updateGitHubInstallations(u, v);
    const tok1 = new Uint8Array([1, 2, 3]);
    const tok2 = new Uint8Array([9, 9, 9]);
    const ins =
      "insert into github_connections (user_id, github_id, login, refresh_token_enc) values ($1, 583231, 'octocat', $2::bytea)";
    await db.query(ins, [people.stan, tok1]);
    const epoch = (await store.getGitHubConnection(people.stan))?.connectionEpoch;
    expect(epoch).toBeTruthy();
    const list = (n: number, p: string) =>
      Array.from({ length: n }, (_, i) => ({
        id: i + 1,
        appId: 4242,
        appSlug: "armada-tvc",
        accountLogin: `${p}_${i}`,
        accountType: "Organization" as const,
        repositorySelection: i % 2 === 0 ? ("all" as const) : ("selected" as const),
      }));
    expect(await set(people.stan, list(120, "emu_org"))).toBe(true);
    expect((await store.getGitHubConnection(people.stan))?.connectionEpoch).toBe(epoch);
    const q = "select installations from public.github_connections where user_id = $1";
    const { rows } = await db.query<{ installations: unknown[] }>(q, [people.stan]);
    expect(rows[0]?.installations).toHaveLength(120);
    expect(rows[0]?.installations[0]).toMatchObject({ id: 1, account: "emu_org_0", repository_selection: "all" });
    await store.withGitHubConnectionRefresh(people.stan, async (scoped) => {
      const rot = "update public.github_connections set refresh_token_enc = $2::bytea where user_id = $1";
      await db.query(rot, [people.stan, tok2]);
      expect(await scoped.updateGitHubInstallations?.(people.stan, [])).toBe(false);
    });
    await expect(set(people.stan, list(700, "very_long_org_name"))).rejects.toThrow(
      /github_connections_installations_chk/,
    );
    expect(await store.markGitHubRevoked(people.stan, tok2)).toBe(true);
    expect([await set(people.stan, []), await set(people.ada, [])]).toEqual([false, false]);
  });
});

describe("accepted runtime work without task publication", () => {
  async function setup({ db, store, people }: Parameters<VaultRun>[0]) {
    const org = await createOrg(store, people.stan, "Capacity");
    const account = await mutateCredentialAccount(store, KEY, people.stan, {
      action: "set",
      scope: "user",
      kind: "codex_auth",
      value: AUTH_JSON,
    });
    const sandbox = crypto.randomUUID();
    const request = crypto.randomUUID();
    const prompt = crypto.randomUUID();
    await db.query(
      `insert into goldens(org_id,owner_id,name,visibility,provider,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id)
       values($1,$2,'fixture','org','modal','image','workspace','main','app')`,
      [org.id, people.stan],
    );
    await db.query(
      `insert into sandboxes(id,org_id,owner_id,harness,status,provider,provider_sandbox_id,runtime_transport,golden_id,
        credential_id,credential_version,model,reasoning_effort,lifecycle_generation,activity_lease_id,activity_until)
       values($1,$2,$3,'codex','ready','modal','machine','dialout',(select id from goldens),$4,1,'default-model','medium',3,$5,now())`,
      [sandbox, org.id, people.stan, account.id, request],
    );
    await db.query(
      `insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash)
       values($1,3,2,repeat('a',64))`,
      [sandbox],
    );
    await db.query(
      `insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,
        input_hash,input_enc,conversation_id,state,dispatch_generation,model)
       select id,$1,credential_id,owner_id,org_id,1,credential_version,'hash','input','conversation',
         'dispatching',lifecycle_generation,'turn-model' from sandboxes`,
      [request],
    );
    await db.exec(`insert into account_agent_reservations(sandbox_id,account_id,model)
      select sandbox_id,account_id,model from account_turn_queue`);
    const accept = async (prefix: "follow_" | "docker_prompt_" = "follow_") => {
      await db.query(
        `with accepted as (
          insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
          values($1,$4::text||$2::uuid,2,'request','result',$3) returning sandbox_id,accepted_prompt_id
        ) update account_turn_queue q set native_prompt_id=a.accepted_prompt_id::text
          from accepted a where q.sandbox_id=a.sandbox_id and q.request_id=$2`,
        [sandbox, request, prompt, prefix],
      );
    };
    const check = async (count: number) => {
      const [credential] = await store.listCredentials("user", people.stan);
      expect(credential).toMatchObject({
        runningAgents: count,
        modelCounts: {
          "turn-model": { runningAgents: count },
          "default-model": { runningAgents: 0 },
        },
      });
      const { rows } = await db.query(
        `select ${accountWorkingCountSql("$1", "$2")}::int as agents,
          ${accountWorkingCountSql("$1", "$2", "'turn-model'")}::int as model`,
        [account.id, sandbox],
      );
      expect(rows).toEqual([{ agents: 0, model: 0 }]);
    };
    const cleanup = () =>
      db.exec(`update sandboxes set activity_lease_id=null,activity_until=null;
      delete from account_agent_reservations`);
    const publish = () =>
      db.exec(`update account_turn_queue set state='admitted',result_enc='receipt';
      delete from account_agent_reservations`);
    const settle = () =>
      db.query(
        `insert into runtime_idle_turns values($1,$2,true)
      on conflict(sandbox_id,prompt_id) do update set settled=true`,
        [sandbox, prompt],
      );
    return { accept, check, cleanup, publish, settle, sandbox, prompt };
  }

  for (const first of ["cleanup", "receipt"] as const) {
    test(`keeps a single slot with ${first} first until the matching terminal event`, async () => {
      await withVault(async (ctx) => {
        const { accept, check, cleanup, publish, settle, sandbox, prompt } = await setup(ctx);
        await check(1);
        await accept();
        await check(1);
        await (first === "cleanup" ? cleanup() : publish());
        await check(1);
        await (first === "cleanup" ? publish() : cleanup());
        await check(1);
        await ctx.db.query("insert into runtime_idle_turns values($1,'prior',true),($1,$2,false)", [sandbox, prompt]);
        await ctx.db.exec("update sandboxes set status='running',task_prompt_id='prior'");
        await check(1);
        expect((await ctx.db.query(`select id from sandboxes s where ${ACCOUNT_WORKING_PREDICATE}`)).rows).toEqual([
          { id: sandbox },
        ]);
        await settle();
        await check(0);
      });
    });
  }

  for (const limit of ["account", "model"] as const) {
    test(`an unpublished predecessor cannot supply the successor's ${limit} reservation`, async () => {
      await withVault(async (ctx) => {
        const { db } = ctx;
        const { accept, cleanup, publish, settle, check, sandbox } = await setup(ctx);
        await accept("docker_prompt_");
        await cleanup();
        await publish();
        await check(1);
        await db.exec(
          limit === "account"
            ? "update credentials set max_agents=1"
            : `update credentials set model_limits='{"turn-model":1}'`,
        );
        const model = limit === "model" ? "'turn-model'" : undefined;
        const cap = limit === "model" ? "(c.model_limits->>'turn-model')::int" : "c.max_agents";
        const available = async (exclude: string) =>
          (
            await db.query(
              `select ${accountWorkingCountSql("c.id", "$1", model)} < ${cap} as available from credentials c`,
              [exclude],
            )
          ).rows;
        const competitor = crypto.randomUUID();
        expect(await available(competitor)).toEqual([{ available: false }]);
        expect(await available(sandbox)).toEqual([{ available: true }]);
        const reserved = await db.query(
          `insert into account_agent_reservations(sandbox_id,account_id,model)
           select s.id,s.credential_id,'turn-model' from sandboxes s
           where s.id=$1 and not (${ACCOUNT_ACTIVE_WORK_PREDICATE}) returning sandbox_id`,
          [sandbox],
        );
        expect(reserved.rows).toEqual([{ sandbox_id: sandbox }]);
        await db.exec(`insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,
            credential_version,input_hash,input_enc,conversation_id,state,dispatch_generation,model)
          select sandbox_id,gen_random_uuid(),account_id,owner_id,org_id,actor_epoch,credential_version,
            input_hash,input_enc,conversation_id,'dispatching',dispatch_generation,model from account_turn_queue;
          insert into runtime_commands(sandbox_id,request_id,epoch,request_enc)
          select sandbox_id,'docker_prompt_'||request_id,2,'request' from account_turn_queue where state='dispatching'`);
        await check(1);
        await settle();
        await check(1);
        expect(await available(competitor)).toEqual([{ available: false }]);
        await db.exec(`with accepted as (
          update runtime_commands set result_enc='result',accepted_prompt_id=gen_random_uuid()
          where result_enc is null returning request_id,accepted_prompt_id
        ) update account_turn_queue q set native_prompt_id=a.accepted_prompt_id::text
          from accepted a where a.request_id='docker_prompt_'||q.request_id`);
        await publish();
        await check(1);
        await db.exec(`insert into runtime_idle_turns select sandbox_id,native_prompt_id,true
          from account_turn_queue on conflict do nothing`);
        await check(0);
        expect(await available(competitor)).toEqual([{ available: true }]);
      });
    });
  }

  test("unrelated ready and running sandboxes wait for the accepted slot without consuming it", async () => {
    await withVault(async (ctx) => {
      const { accept, check, cleanup, publish, settle } = await setup(ctx);
      await accept();
      await cleanup();
      await publish();
      await ctx.db.exec(`update credentials set max_agents=1;
        insert into sandboxes(org_id,owner_id,harness,status,provider,provider_sandbox_id,runtime_transport,golden_id,
          credential_id,credential_version,model,reasoning_effort,expires_at)
        select org_id,owner_id,harness,other::sandbox_status,provider,other,runtime_transport,golden_id,
          credential_id,credential_version,model,reasoning_effort,now()+interval '1 day'
          from sandboxes cross join unnest(array['ready','running']) other;
        insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,
          input_hash,input_enc,conversation_id,model)
        select id,gen_random_uuid(),credential_id,owner_id,org_id,1,credential_version,'hash','input','next','turn-model'
          from sandboxes where provider_sandbox_id in ('ready','running')`);
      await check(1);
      expect((await ctx.store.listCredentials("user", ctx.people.stan))[0]).toMatchObject({
        waitingAgents: 2,
        modelCounts: { "turn-model": { waitingAgents: 2 } },
      });
      await settle();
      await check(0);
      expect((await ctx.store.listCredentials("user", ctx.people.stan))[0]?.waitingAgents).toBe(0);
    });
  });

  test("a terminal event before the receipt prevents a later charge", async () => {
    await withVault(async (ctx) => {
      const { accept, check, cleanup, publish, settle } = await setup(ctx);
      await accept();
      await cleanup();
      await check(1);
      await settle();
      await check(0);
      await publish();
      await check(0);
    });
  });

  test("a published task and a reservation for the same prompt still use one slot", async () => {
    await withVault(async (ctx) => {
      const { accept, check, cleanup, publish, settle, prompt } = await setup(ctx);
      await accept();
      await ctx.db.query("update sandboxes set task_prompt_id=$1,status='running'", [prompt]);
      await ctx.db.exec(`insert into account_agent_reservations(sandbox_id,account_id,model)
        select sandbox_id,account_id,model from account_turn_queue on conflict do nothing`);
      await check(1);
      await cleanup();
      await publish();
      await ctx.db.exec("delete from runtime_commands");
      await check(1);
      await settle();
      await check(0);
    });
  });

  test("only matched current dispatch evidence can fill the gap", async () => {
    await withVault(async (ctx) => {
      const { db } = ctx;
      const { accept, check, cleanup, publish } = await setup(ctx);
      await cleanup();
      await check(0);
      await publish();
      await check(0);
      await accept();
      await check(1);
      for (const change of [
        "update runtime_commands set result_enc=null",
        "update runtime_commands set accepted_prompt_id=null",
        "update runtime_commands set accepted_prompt_id=gen_random_uuid()",
        "update runtime_commands set request_id='follow_'||gen_random_uuid()",
        "update runtime_commands set request_id='follow_bad_id'",
        "update runtime_commands set epoch=1",
        "update runtime_enrolments set lifecycle_generation=2",
        "update sandboxes set lifecycle_generation=4",
        "update sandboxes set status='stopping',stop_requested_at=now(),lifecycle_generation=5",
        "update account_turn_queue set dispatch_generation=2",
        "update account_turn_queue set credential_version=2",
        "update account_turn_queue set state='queued'",
        "update account_turn_queue set owner_id=gen_random_uuid()",
        "delete from account_turn_queue",
        "delete from runtime_enrolments",
      ]) {
        await db.exec("begin");
        try {
          await db.exec(change);
          const { rows } = await db.query(
            `select ${accountWorkingCountSql("credentials.id")}::int as agents,
              ${accountWorkingCountSql("credentials.id", "null::uuid", "'turn-model'")}::int as model from credentials`,
          );
          expect(rows, change).toEqual([{ agents: 0, model: 0 }]);
        } finally {
          await db.exec("rollback");
        }
      }
      await mutateCredentialAccount(ctx.store, KEY, ctx.people.ada, {
        action: "set",
        scope: "user",
        kind: "codex_auth",
        value: AUTH_JSON,
      });
      await db.query("update account_turn_queue set account_id=(select id from credentials where owner_id=$1)", [
        ctx.people.ada,
      ]);
      expect(
        (await db.query(`select id from credentials where ${accountWorkingCountSql("credentials.id")}>0`)).rows,
      ).toEqual([]);
    });
  });

  test("a settled successor supersedes missing idle evidence for a prior prompt", async () => {
    await withVault(async (ctx) => {
      const { accept, check, cleanup, publish } = await setup(ctx);
      await accept();
      await cleanup();
      await publish();
      await ctx.db.exec(`insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,
          credential_version,input_hash,input_enc,conversation_id,state,dispatch_generation,model,native_prompt_id,result_enc)
        select sandbox_id,gen_random_uuid(),account_id,owner_id,org_id,actor_epoch,credential_version,
          input_hash,input_enc,conversation_id,state,dispatch_generation,'successor',gen_random_uuid()::text,result_enc
        from account_turn_queue;
        insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
        select sandbox_id,'follow_'||request_id,2,'request','result',native_prompt_id::uuid
          from account_turn_queue where model='successor'`);
      expect((await ctx.store.listCredentials("user", ctx.people.stan))[0]).toMatchObject({
        runningAgents: 1,
        modelCounts: { "turn-model": { runningAgents: 0 }, successor: { runningAgents: 1 } },
      });
      await ctx.db.exec(`insert into runtime_idle_turns select sandbox_id,native_prompt_id,true
        from account_turn_queue where model='successor'`);
      await check(0);
    });
  });

  test("a stop request retains the charge until physical exit", async () => {
    await withVault(async (ctx) => {
      const { accept, check, cleanup, publish } = await setup(ctx);
      await accept();
      await cleanup();
      await publish();
      await ctx.db.exec("update sandboxes set status='stopping',stop_requested_at=now(),lifecycle_generation=4");
      await check(1);
      await ctx.db.exec("update sandboxes set status='stopped',stopped_at=now()");
      await check(0);
      await ctx.db.exec("update sandboxes set status='deleted',deleted_at=now(),stopped_at=null");
      await check(0);
    });
  });
});

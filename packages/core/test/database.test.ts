import { beforeAll, describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { encryptSecret, type Visibility } from "../src/index.ts";

import { migratedDatabase } from "./support/database.ts";

const database = migratedDatabase();

const HASH = "ab".repeat(32);
const PLAIN_CONFIG = {
  repos: [{ url: "https://example.com/app.git", branch: "main" }],
  init: ["pnpm i"],
};

type Fixture = {
  org: string;
  owner: string;
  member: string;
  admin: string;
  outsider: string;
};

describe("database", () => {
  test("legacy Boat writes keep provider identity in sync", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const golden = await insertGolden(db, people, { name: "legacy", visibility: "org", owner: people.admin });
      await db.query("update goldens set provider_snapshot_id = 'snap-1' where id = $1", [golden]);

      await asUser(db, people.admin, () =>
        db.query("update goldens set boat_snapshot_id = 'snap-2' where id = $1", [golden]),
      );
      expect(
        (await db.query("select provider_snapshot_id, boat_snapshot_id from goldens where id = $1", [golden])).rows,
      ).toEqual([{ provider_snapshot_id: "snap-2", boat_snapshot_id: "snap-2" }]);

      await db.query(
        `insert into sandboxes (boat_id, golden_id, org_id, owner_id, harness, status)
         values ('bx_legacy', $1, $2, $3, 'claude', 'starting')`,
        [golden, people.org, people.admin],
      );
      expect(
        (await db.query("select provider::text, provider_sandbox_id from sandboxes where boat_id = 'bx_legacy'")).rows,
      ).toEqual([{ provider: "boat", provider_sandbox_id: "bx_legacy" }]);
    });
  });

  test("sandbox repository context must name a configured repo and stays immutable", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const golden = await insertGolden(db, people, { name: "repositories", visibility: "org", owner: people.owner });
      await db.query("update goldens set config = $1::jsonb where id = $2", [
        JSON.stringify({
          repos: [
            { ...PLAIN_CONFIG.repos[0], dir: "web" },
            { url: "https://example.com/api.git", branch: "main", dir: "api" },
          ],
          init: [],
        }),
        golden,
      ]);
      const insert = (repositoryDir: string) =>
        db.query<{ id: string }>(
          `insert into sandboxes (boat_id, golden_id, org_id, owner_id, harness, status, repository_dir)
           values ($1, $2, $3, $4, 'claude', 'ready', $5) returning id`,
          [`bx_${crypto.randomUUID()}`, golden, people.org, people.owner, repositoryDir],
        );
      await expect(insert("../web")).rejects.toThrow("configured golden repository");
      const sandbox = (await insert("web")).rows[0]!;
      await expect(db.query("update sandboxes set repository_dir = 'api' where id = $1", [sandbox.id])).rejects.toThrow(
        "repository context is immutable",
      );
    });
  });

  test("anon holds nothing, and a user JWT has only the intended grants and never reads a secret", async () => {
    await withDb(async (db) => {
      const anon = await db.query<{ object: string }>(`
        select c.relname as object
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'v', 'S')
          and (has_table_privilege('anon', c.oid, 'select, insert, update, delete, truncate, references, trigger')
            or has_any_column_privilege('anon', c.oid, 'select, insert, update, references'))
        union all
        select p.oid::regprocedure::text
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')
      `);
      expect(anon.rows).toEqual([]);

      // Every privilege authenticated holds on a public table: what the migrations grant, and nothing
      // Supabase's default privileges add.
      const granted = await db.query<{ grant: string }>(`
        select format('%s %s%s', c.relname, p.privilege, coalesce('(' || p.columns || ')', '')) as grant
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        cross join lateral (
          select t.privilege, null::text as columns
          from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as t(privilege)
          where has_table_privilege('authenticated', c.oid, t.privilege)
          union all
          select t.privilege, string_agg(a.attname, ',' order by a.attname)
          from unnest(array['SELECT', 'INSERT', 'UPDATE']) as t(privilege)
          join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          where not has_table_privilege('authenticated', c.oid, t.privilege)
            and has_column_privilege('authenticated', c.oid, a.attnum, t.privilege)
          group by t.privilege
        ) p
        where n.nspname = 'public' and c.relkind = 'r'
        order by 1
      `);
      expect(granted.rows.map((row) => row.grant)).toEqual([
        "application_secrets SELECT(created_at,epoch,expires_at,id,name,org_id,owner_id,scope,status,updated_at,version)",
        "application_vault_audit SELECT",
        "credentials DELETE",
        "credentials INSERT(created_at,id,kind,owner_id,scope,value_enc)",
        "credentials SELECT(created_at,expires_at,id,is_default,kind,max_agents,model_limits,name,owner_id,scope,status,updated_at,version)",
        "credentials UPDATE(value_enc)",
        "docker_snapshots SELECT",
        "durable_agent_sandboxes SELECT(actor_id,created_at,generation,org_id,sandbox_id)",
        "durable_agents SELECT(active_sandbox_id,allowed_child_templates,created_at,entrypoint,external_ref,generation,golden_id,id,idle_timeout_seconds,last_error,last_event_at,org_id,owner_id,provider,state_dir,status,template_id,template_revision,updated_at,volume_name)",
        "durable_agents UPDATE(external_ref,idle_timeout_seconds)",
        "github_connections DELETE",
        "github_connections SELECT(created_at,github_id,installations,login,name,refresh_expires_at,revoked_at,updated_at,user_id)",
        "golden_skill_defaults SELECT",
        "goldens DELETE",
        "goldens INSERT(boat_sandbox_id,boat_snapshot_id,config,created_at,id,modal_app_id,modal_environment,modal_workspace,name,org_id,owner_id,provider,provider_sandbox_id,provider_snapshot_id,removed_at,size_policy,visibility)",
        "goldens SELECT",
        "goldens UPDATE(boat_sandbox_id,boat_snapshot_id,config,name,provider_sandbox_id,provider_snapshot_id)",
        "launch_template_revisions SELECT",
        "launch_templates SELECT",
        "mcp_connections SELECT",
        "mcp_tokens DELETE",
        "mcp_tokens SELECT(created_at,id,label,org_id,revoked_at,user_id)",
        "mcp_tokens UPDATE(revoked_at)",
        "members DELETE",
        "members INSERT(created_at,org_id,role,user_id)",
        "members SELECT",
        "members UPDATE(role)",
        "notify_subscriptions DELETE",
        "notify_subscriptions INSERT(created_at,last_cursor,last_status,sandbox_id,secret_enc,url)",
        "notify_subscriptions SELECT(created_at,last_cursor,last_status,sandbox_id,url)",
        "notify_subscriptions UPDATE(last_cursor,last_status,secret_enc,url)",
        "orchestrator_child_operations SELECT",
        "orchestrator_children SELECT",
        "orchestrator_lifecycle SELECT",
        "orchestrators SELECT",
        "org_skill_defaults SELECT",
        "orgs DELETE",
        "orgs SELECT(created_at,id,name)",
        "orgs UPDATE(boat_api_key_enc,name)",
        "personal_skill_defaults SELECT",
        "readable_variables SELECT",
        "routine_runs SELECT(configuration_version,created_at,id,launch_refusal,missed_count_capped,missed_intervals,org_id,owner_id,reason,request_key,routine_id,scheduled_due_at,state,task_checked_at,task_state,template_request_id,updated_at)",
        "routines SELECT",
        "sandbox_launch_stages SELECT(activation,at,sandbox_id,stage)",
        "sandbox_transitions SELECT",
        "sandboxes SELECT",
        "sandboxes UPDATE(conversation_ids,deleted_at,status,status_reason,stopped_at)",
        "service_tokens DELETE",
        "service_tokens INSERT(created_at,expires_at,hash,id,label,org_id,revoked_at,user_id)",
        "service_tokens SELECT(created_at,expires_at,id,label,last_used_at,org_id,revoked_at,user_id)",
        "service_tokens UPDATE(revoked_at)",
        "template_launch_requests SELECT",
      ]);

      // Whatever else is granted, no SELECT grant of a user JWT names a secret column.
      const secretSelects = granted.rows.filter((row) => /SELECT\(.*\b(hash|\w+_hash|\w+_enc)\b/.test(row.grant));
      expect(secretSelects).toEqual([]);

      // A table or function created by a later migration starts with nothing for anon or a user JWT.
      await db.transaction(async (tx) => {
        await tx.exec("create table public.later (id int primary key, value_enc bytea)");
        await tx.exec("create function public.later_fn() returns int language sql as 'select 1'");
        const later = await tx.query<{ any: boolean }>(
          `select has_table_privilege('authenticated', 'public.later', 'select, insert, update, delete, truncate')
              or has_table_privilege('anon', 'public.later', 'select, insert, update, delete, truncate')
              or has_function_privilege('anon', 'public.later_fn()', 'execute') as any`,
        );
        expect(later.rows[0]?.any).toBe(false);
        await tx.exec("drop table public.later; drop function public.later_fn()");
      });
    });
  });

  test("no column stores a secret in plaintext", async () => {
    await withDb(async (db) => {
      const columns = await db.query<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(`
        select table_name, column_name, data_type, udt_name
        from information_schema.columns
        where table_schema = 'public'
      `);
      const secretName = /secret|password|passwd|token|api_key|apikey|credential|private_key/i;
      const ciphertext: string[] = [];
      for (const column of columns.rows) {
        const id = `${column.table_name}.${column.column_name}`;
        if (column.column_name.endsWith("_enc")) {
          expect({ id, type: column.data_type }).toEqual({ id, type: "bytea" });
          ciphertext.push(id);
        }
        if (!secretName.test(column.column_name)) continue;
        if (
          id === "agent_defaults.credential_id" ||
          id === "account_turn_queue.credential_version" ||
          id === "sandboxes.credential_id" ||
          id === "sandboxes.credential_version" ||
          id === "sandbox_account_usage_pricing.credential_id" ||
          id === "sandbox_account_usage_pricing.credential_version"
        ) {
          expect(column.data_type).toBe(id.endsWith("_id") ? "uuid" : "integer");
          continue;
        }
        if (id === "armada_access_parents.credential_ids" || id === "agent_defaults.credential_ids") {
          // Allowlisted account references are UUIDs, never credential values.
          expect(column.data_type).toBe("ARRAY");
          expect(column.udt_name).toBe("_uuid");
          continue;
        }
        if (id === "sandboxes.application_secret_tainted") {
          // Exposure metadata is a boolean, never a plaintext secret payload.
          expect(column.data_type).toBe("boolean");
          continue;
        }
        if (id === "application_secret_uploads.secret_expires_at") {
          expect(column.data_type).toBe("timestamp with time zone");
          continue;
        }
        if (column.column_name === "hash" || id === "durable_agents.actor_token_hash") {
          expect(column.data_type).toBe("text");
          continue;
        }
        expect({ id, encrypted: column.column_name.endsWith("_enc"), type: column.data_type }).toEqual({
          id,
          encrypted: true,
          type: "bytea",
        });
      }
      expect(ciphertext.sort()).toEqual([
        "account_turn_queue.input_enc",
        "account_turn_queue.result_enc",
        "application_secret_uploads.value_enc",
        "application_secrets.value_enc",
        "credentials.value_enc",
        "docker_host_jobs.input_enc",
        "docker_launch_manifests.request_enc",
        "docker_launch_manifests.result_enc",
        "durable_agent_alarms.payload_enc",
        "durable_agent_events.payload_enc",
        "github_connections.access_token_enc",
        "github_connections.refresh_token_enc",
        "github_runtime_issued.token_enc",
        "golden_build_jobs.payload_enc",
        "jobs.payload_enc",
        "mcp_grants.value_enc",
        "mcp_pending_oauth.payload_enc",
        "model_auth_state.state_enc",
        "native_drain_recovery.archive_enc",
        "notify_subscriptions.secret_enc",
        "org_langfuse.config_enc",
        "organization_invitations.token_enc",
        "orgs.boat_api_key_enc",
        "outbound_webhook_endpoints.secret_enc",
        "runtime_commands.request_enc",
        "runtime_commands.result_enc",
        "runtime_enrolments.configuration_enc",
        "runtime_events.event_enc",
        "runtime_idle_evidence.latest_prompt_enc",
        "sandbox_output_chunks.content_enc",
        "sandbox_outputs.content_enc",
        "sandbox_work_recovery.archive_enc",
        "triggers.secret_enc",
      ]);

      const checks = await db.query<{ def: string }>(`
        select pg_get_constraintdef(oid) as def
        from pg_constraint
        where conname in (
          'service_tokens_hash_chk', 'mcp_tokens_hash_chk', 'oauth_codes_hash_chk', 'durable_agents_actor_token_hash_chk'
        )
      `);
      expect(checks.rows).toHaveLength(4);
      for (const row of checks.rows) expect(row.def).toContain("^[0-9a-f]{64}$");

      const people = await fixture(db);
      await db.query("insert into service_tokens (user_id, org_id, hash, label) values ($1, $2, $3, 'worker')", [
        people.owner,
        people.org,
        HASH,
      ]);
      await expect(
        db.query("insert into mcp_tokens (user_id, org_id, hash, label) values ($1, $2, 'plaintext-token', 'worker')", [
          people.owner,
          people.org,
        ]),
      ).rejects.toThrow(/mcp_tokens_hash_chk/);

      await db.query(
        `insert into goldens (org_id, name, visibility, owner_id, config)
         values ($1, 'plain', 'org', $2, $3::jsonb)`,
        [people.org, people.owner, JSON.stringify(PLAIN_CONFIG)],
      );
      await expect(
        db.query(
          `insert into goldens (org_id, name, visibility, owner_id, config)
           values ($1, 'leaky', 'org', $2, '{"api_key":"nope"}'::jsonb)`,
          [people.org, people.owner],
        ),
      ).rejects.toThrow(/must not contain secrets/);
      await expect(
        db.query(
          `insert into goldens (org_id, name, visibility, owner_id, config)
           values ($1, 'nested', 'org', $2, '{"env":{"token":"nope"}}'::jsonb)`,
          [people.org, people.owner],
        ),
      ).rejects.toThrow(/must not contain secrets/);

      await db.query("update orgs set boat_api_key_enc = decode('0102', 'hex') where id = $1", [people.org]);
      const visible = await asUser(db, people.member, () => ids(db, "select id from orgs where id = $1", [people.org]));
      expect(visible).toEqual([people.org]);
      // Column grants refuse the ciphertext. Postgres reports that as a table denial.
      await expect(
        asUser(db, people.member, () => db.query("select boat_api_key_enc from orgs where id = $1", [people.org])),
      ).rejects.toThrow(/permission denied for table orgs/);
      await expect(asUser(db, people.owner, () => db.query("select value_enc from credentials"))).rejects.toThrow(
        /permission denied for table credentials/,
      );
      await expect(
        asUser(db, people.owner, () => db.query("select secret_enc from notify_subscriptions")),
      ).rejects.toThrow(/permission denied for table notify_subscriptions/);

      const stored = await asRole(db, "service_role", async () => {
        const result = await db.query<{ hex: string | null }>(
          "select encode(boat_api_key_enc, 'hex') as hex from orgs where id = $1",
          [people.org],
        );
        return result.rows[0]?.hex ?? null;
      });
      expect(stored).toBe("0102");
    });
  });

  test("credential lists keep user ownership separate from current org membership", async () => {
    await withDb(async (db) => {
      const insert = async (scope: "user" | "org", owner: string) => {
        const result = await db.query<{ id: string }>(
          "insert into credentials(scope,owner_id,kind,value_enc) values($1,$2,'modal',decode('0f','hex')) returning id",
          [scope, owner],
        );
        return result.rows[0]!.id;
      };
      const people = await fixture(db);
      await db.query("update orgs set name='First org' where id=$1", [people.org]);
      const other = await fixture(db);
      const user = await insert("user", people.member);
      await insert("user", other.member);
      const shared = await insert("org", people.org);
      const hidden = await insert("org", other.org);
      const list = (actor: string) => asUser(db, actor, () => ids(db, "select id from credentials order by id"));
      expect(await list(people.member)).toEqual([user, shared].sort());
      expect(await list(people.outsider)).toEqual([]);
      await db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [other.org, people.member]);
      expect(await list(people.member)).toEqual([user, shared, hidden].sort());
      await db.query("delete from members where org_id=$1 and user_id=$2", [people.org, people.member]);
      expect(await list(people.member)).toEqual([user, hidden].sort());
    });
  });

  test("organization lists isolate callers and refresh membership between statements", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      await db.query("update orgs set name='First org' where id=$1", [people.org]);
      const other = await fixture(db);
      const list = (user: string) => asUser(db, user, () => ids(db, "select id from orgs order by id"));
      expect(await list(people.member)).toEqual([people.org]);
      expect(await list(other.member)).toEqual([other.org]);
      expect(await list(people.outsider)).toEqual([]);
      await db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [other.org, people.member]);
      expect(await list(people.member)).toEqual([people.org, other.org].sort());
      await db.query("delete from members where org_id=$1 and user_id=$2", [people.org, people.member]);
      expect(await list(people.member)).toEqual([other.org]);
    });
  });

  test("golden lists refresh the caller membership set without exposing private rows across orgs", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      await db.query("update orgs set name='First org' where id=$1", [people.org]);
      const other = await fixture(db);
      const own = await insertGolden(db, people, { name: "own", visibility: "private", owner: people.owner });
      const shared = await insertGolden(db, other, { name: "shared", visibility: "org", owner: other.owner });
      await insertGolden(db, other, { name: "hidden", visibility: "private", owner: other.owner });
      const list = (user: string) => asUser(db, user, () => ids(db, "select id from goldens order by id"));
      expect(await list(people.owner)).toEqual([own]);
      await db.query("insert into members(org_id,user_id,role) values($1,$2,'admin')", [other.org, people.owner]);
      expect(await list(people.owner)).toEqual([own, shared].sort());
      expect(await list(people.outsider)).toEqual([]);
      await db.query("delete from members where org_id=$1 and user_id=$2", [people.org, people.owner]);
      expect(await list(people.owner)).toEqual([shared]);
    });
  });

  test("a member does not see another member's private golden", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const shared = await insertGolden(db, people, { name: "shared", visibility: "org", owner: people.admin });
      expect(await asUser(db, people.member, () => ids(db, "select id from goldens where id = $1", [shared]))).toEqual([
        shared,
      ]);

      const hidden = await asUser(db, people.owner, () =>
        insertGolden(db, people, { name: "kept", visibility: "private", owner: people.owner }),
      );
      expect(await asUser(db, people.owner, () => ids(db, "select id from goldens where id = $1", [hidden]))).toEqual([
        hidden,
      ]);
      expect(await asUser(db, people.member, () => ids(db, "select id from goldens where id = $1", [hidden]))).toEqual(
        [],
      );

      // Registration is trusted; the assertions below still exercise user-role visibility.
      const sandbox = await insertSandbox(db, people, hidden, people.owner);
      expect(
        await asUser(db, people.owner, () => ids(db, "select id from sandboxes where id = $1", [sandbox])),
      ).toEqual([sandbox]);
      expect(
        await asUser(db, people.member, () => ids(db, "select id from sandboxes where id = $1", [sandbox])),
      ).toEqual([]);
    });
  });

  test("an admin does not see another member's private golden", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const shared = await insertGolden(db, people, { name: "shared", visibility: "org", owner: people.admin });
      expect(await asUser(db, people.admin, () => ids(db, "select id from goldens where id = $1", [shared]))).toEqual([
        shared,
      ]);

      const hidden = await insertGolden(db, people, { name: "kept", visibility: "private", owner: people.owner });
      expect(await asUser(db, people.owner, () => ids(db, "select id from goldens where id = $1", [hidden]))).toEqual([
        hidden,
      ]);
      expect(await asUser(db, people.admin, () => ids(db, "select id from goldens where id = $1", [hidden]))).toEqual(
        [],
      );

      await asUser(db, people.admin, () => db.query("update goldens set name = 'taken' where id = $1", [hidden]));
      expect(
        await asUser(db, people.owner, () => text(db, "select name as value from goldens where id = $1", [hidden])),
      ).toBe("kept");

      const sandbox = await insertSandbox(db, people, hidden, people.owner);
      expect(
        await asUser(db, people.owner, () => ids(db, "select id from sandboxes where id = $1", [sandbox])),
      ).toEqual([sandbox]);
      expect(
        await asUser(db, people.admin, () => ids(db, "select id from sandboxes where id = $1", [sandbox])),
      ).toEqual([sandbox]);
      await asUser(db, people.admin, () =>
        db.query("update sandboxes set status = 'stopped', stopped_at = now() where id = $1", [sandbox]),
      );
      expect(
        await asUser(db, people.owner, () =>
          text(db, "select status::text as value from sandboxes where id = $1", [sandbox]),
        ),
      ).toBe("stopped");
    });
  });

  test("launch percentiles cover all complete, visible activations accepted in the last 30 days", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const visible = await insertGolden(db, people, {
        name: "visible-timing",
        visibility: "org",
        owner: people.owner,
      });
      const hidden = await insertGolden(db, people, {
        name: "private-timing",
        visibility: "private",
        owner: people.owner,
      });
      const sandbox = await insertSandbox(db, people, visible, people.member);
      const privateSandbox = await insertSandbox(db, people, hidden, people.owner);
      await db.query(
        `insert into sandbox_launch_stages (sandbox_id, activation, stage, at)
         select $1::uuid, n, 'accepted', now() - interval '1 day' from generate_series(1, 1201) n
         union all
         select $1, n, 'harness_ready', now() - interval '1 day' + n * interval '1 millisecond'
           from generate_series(1, 1200) n
         union all
         select $1, 1202, 'accepted', now() - interval '31 days'
         union all
         select $1, 1202, 'harness_ready', now() - interval '29 days'
         union all
         select $2::uuid, 1, 'accepted', now() - interval '1 second'
         union all
         select $2, 1, 'harness_ready', now()`,
        [sandbox, privateSandbox],
      );
      const read = (userId: string) =>
        asUser(
          db,
          userId,
          async () => (await db.query("select * from public.sandbox_launch_percentiles($1)", [people.org])).rows,
        );
      expect(await read(people.member)).toEqual([
        { provider: "boat", kind: "launch", count: 1, p50Ms: 1, p90Ms: 1 },
        { provider: "boat", kind: "resume", count: 1199, p50Ms: 601, p90Ms: 1081 },
      ]);
      expect((await read(people.admin))[0]).toMatchObject({ kind: "launch", count: 2, p90Ms: 1000 });
      expect(await read(people.outsider)).toEqual([]);
    });
  });

  test("launch stages follow the sandbox interior: owner and admin read them, other members and a JWT write nothing", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const golden = await insertGolden(db, people, { name: "timed", visibility: "org", owner: people.admin });
      const sandbox = await insertSandbox(db, people, golden, people.owner);
      await db.query(
        "insert into sandbox_launch_stages (sandbox_id, activation, stage, at) values ($1, 9, 'accepted', now())",
        [sandbox],
      );
      const read = (user: string) =>
        asUser(db, user, () => ids(db, "select sandbox_id as id from sandbox_launch_stages"));
      expect(await read(people.owner)).toEqual([sandbox]);
      expect(await read(people.admin)).toEqual([sandbox]);
      expect(await read(people.member)).toEqual([]);
      expect(await read(people.outsider)).toEqual([]);
      await expect(
        asUser(db, people.owner, () =>
          db.query(
            "insert into sandbox_launch_stages (sandbox_id, activation, stage, at) values ($1, 10, 'accepted', now())",
            [sandbox],
          ),
        ),
      ).rejects.toThrow();
    });
  });

  test("a non-member sees nothing of an org", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const other = crypto.randomUUID();
      await db.query("insert into orgs (id, name) values ($1, 'Other Org')", [other]);
      await db.query("insert into members (org_id, user_id, role) values ($1, $2, 'admin')", [other, people.outsider]);

      const golden = await insertGolden(db, people, { name: "shared", visibility: "org", owner: people.admin });
      const sandbox = await insertSandbox(db, people, golden, people.member);
      await db.query(
        "insert into credentials (scope, owner_id, kind, value_enc) values ('org', $1, 'anthropic', decode('0b', 'hex'))",
        [people.org],
      );
      await db.query(
        "insert into notify_subscriptions (sandbox_id, url, secret_enc) values ($1, 'https://example.com/hooks/armada', decode('0c', 'hex'))",
        [sandbox],
      );
      await db.query("insert into service_tokens (user_id, org_id, hash, label) values ($1, $2, $3, 'worker')", [
        people.member,
        people.org,
        HASH,
      ]);

      expect(await asUser(db, people.member, () => ids(db, "select id from orgs where id = $1", [people.org]))).toEqual(
        [people.org],
      );
      expect(await asUser(db, people.member, () => ids(db, "select id from goldens where id = $1", [golden]))).toEqual([
        golden,
      ]);
      expect(
        await asUser(db, people.member, () => ids(db, "select id from sandboxes where id = $1", [sandbox])),
      ).toEqual([sandbox]);
      expect(
        await asUser(db, people.member, () =>
          ids(db, "select user_id as id from members where org_id = $1 and user_id = $2", [people.org, people.owner]),
        ),
      ).toEqual([people.owner]);
      const credential = await asUser(db, people.member, () =>
        ids(db, "select id from credentials where scope = 'org' and owner_id = $1", [people.org]),
      );
      expect(credential).toHaveLength(1);
      expect(
        await asUser(db, people.member, () =>
          ids(db, "select sandbox_id as id from notify_subscriptions where sandbox_id = $1", [sandbox]),
        ),
      ).toEqual([sandbox]);

      expect(await asUser(db, people.outsider, () => ids(db, "select id from orgs where id = $1", [other]))).toEqual([
        other,
      ]);
      expect(
        await asUser(db, people.outsider, () => ids(db, "select id from orgs where id = $1", [people.org])),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () => ids(db, "select id from goldens where org_id = $1", [people.org])),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () => ids(db, "select id from sandboxes where org_id = $1", [people.org])),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () =>
          ids(db, "select user_id as id from members where org_id = $1", [people.org]),
        ),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () =>
          ids(db, "select id from credentials where owner_id = $1", [people.org]),
        ),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () =>
          ids(db, "select sandbox_id as id from notify_subscriptions where sandbox_id = $1", [sandbox]),
        ),
      ).toEqual([]);
      expect(
        await asUser(db, people.outsider, () =>
          ids(db, "select id from service_tokens where org_id = $1", [people.org]),
        ),
      ).toEqual([]);
    });
  });

  test("only an admin changes an org golden, its members and its org key", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const golden = await insertGolden(db, people, { name: "shared", visibility: "org", owner: people.admin });
      expect(
        await asUser(db, people.member, () => text(db, "select name as value from goldens where id = $1", [golden])),
      ).toBe("shared");

      await asUser(db, people.member, () => db.query("update goldens set name = 'nope' where id = $1", [golden]));
      expect(
        await asUser(db, people.member, () => text(db, "select name as value from goldens where id = $1", [golden])),
      ).toBe("shared");
      await asUser(db, people.admin, () => db.query("update goldens set name = 'renamed' where id = $1", [golden]));
      expect(
        await asUser(db, people.member, () => text(db, "select name as value from goldens where id = $1", [golden])),
      ).toBe("renamed");

      await expect(
        asUser(db, people.member, () =>
          db.query("insert into members (org_id, user_id, role) values ($1, $2, 'member')", [
            people.org,
            people.outsider,
          ]),
        ),
      ).rejects.toThrow(/row-level security/);
      await asUser(db, people.admin, () =>
        db.query("insert into members (org_id, user_id, role) values ($1, $2, 'member')", [
          people.org,
          people.outsider,
        ]),
      );
      expect(
        await asUser(db, people.outsider, () => ids(db, "select id from orgs where id = $1", [people.org])),
      ).toEqual([people.org]);

      await expect(
        asUser(db, people.member, () =>
          db.query(
            "insert into credentials (scope, owner_id, kind, value_enc) values ('org', $1, 'modal', decode('0a', 'hex'))",
            [people.org],
          ),
        ),
      ).rejects.toThrow(/row-level security/);
      const credential = await asUser(db, people.admin, async () => {
        const result = await db.query<{ id: string }>(
          `insert into credentials (scope, owner_id, kind, value_enc)
           values ('org', $1, 'modal', decode('0a', 'hex'))
           returning id`,
          [people.org],
        );
        const id = result.rows[0]?.id;
        if (!id) throw new Error("org credential insert returned no id");
        return id;
      });
      expect(
        await asUser(db, people.member, () =>
          text(db, "select kind::text as value from credentials where id = $1", [credential]),
        ),
      ).toBe("modal");
      await asUser(db, people.member, () =>
        db.query("update credentials set value_enc = decode('ff', 'hex') where id = $1", [credential]),
      );
      expect(await ciphertext(db, credential)).toBe("0a");
      await asUser(db, people.admin, () =>
        db.query("update credentials set value_enc = decode('0b', 'hex') where id = $1", [credential]),
      );
      expect(await ciphertext(db, credential)).toBe("0b");

      await expect(
        asUser(db, people.admin, () => db.query("insert into orgs (name) values ('Second Org')")),
      ).rejects.toThrow(/permission denied/);

      const sandbox = await insertSandbox(db, people, golden, people.member);
      await asUser(db, people.member, () =>
        db.query("update sandboxes set status = 'stopped', stopped_at = now() where id = $1", [sandbox]),
      );
      expect(
        await asUser(db, people.member, () =>
          text(db, "select status::text as value from sandboxes where id = $1", [sandbox]),
        ),
      ).toBe("stopped");
    });
  });

  test("a GitHub connection is its owner's: nobody else sees it, and a user JWT never reads the ciphertext", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const save = "select public.save_github_connection($1, $2, null, decode($3, 'hex'), null)";
      await asUser(db, people.owner, () => db.query(save, [1, "first", "0c"]));
      await asUser(db, people.owner, () => db.query(save, [583231, "octocat", "0d"]));
      expect(
        await asRole(db, "service_role", () =>
          db.query("select github_id, encode(refresh_token_enc, 'hex') as enc from github_connections"),
        ),
      ).toMatchObject({ rows: [{ github_id: 583231, enc: "0d" }] });

      // A user JWT writes no column directly: connecting goes through save_github_connection.
      await expect(
        asUser(db, people.member, () =>
          db.query(
            `insert into github_connections (user_id, github_id, login, refresh_token_enc)
             values ($1, 1, 'impostor', decode('0d', 'hex'))`,
            [people.member],
          ),
        ),
      ).rejects.toThrow(/permission denied for table github_connections/);
      await expect(
        asUser(db, people.owner, () =>
          db.query("update github_connections set refresh_token_enc = decode('0e', 'hex')"),
        ),
      ).rejects.toThrow(/permission denied for table github_connections/);

      const login = "select login as value from github_connections where user_id = $1";
      expect(await asUser(db, people.owner, () => text(db, login, [people.owner]))).toBe("octocat");
      for (const other of [people.member, people.admin, people.outsider]) {
        expect(await asUser(db, other, () => db.query(login, [people.owner]))).toMatchObject({ rows: [] });
      }
      await expect(
        asUser(db, people.owner, () => db.query("select refresh_token_enc from github_connections")),
      ).rejects.toThrow(/permission denied for table github_connections/);
      await expect(
        asUser(db, people.owner, () => db.query("select access_token_enc from github_connections")),
      ).rejects.toThrow(/permission denied for table github_connections/);

      await asUser(db, people.member, () =>
        db.query("delete from github_connections where user_id = $1", [people.owner]),
      );
      expect(await asRole(db, "service_role", () => text(db, login, [people.owner]))).toBe("octocat");

      await asUser(db, people.owner, () =>
        db.query("delete from github_connections where user_id = $1", [people.owner]),
      );
      expect(await asRole(db, "service_role", () => db.query(login, [people.owner]))).toMatchObject({ rows: [] });
    });
  });

  test("a connection records which accounts have the GitHub App installed, and that list is not a secret", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const save = "select public.save_github_connection($1, $2, null, decode($3, 'hex'), null, $4::jsonb)";
      const list = JSON.stringify([
        { id: 7, account: "acme", account_type: "Organization", repository_selection: "selected" },
      ]);
      await asUser(db, people.owner, () => db.query(save, [583231, "octocat", "0d", list]));
      const stored = await asUser(db, people.owner, () =>
        text(db, "select installations::text as value from github_connections", []),
      );
      expect(JSON.parse(stored ?? "null")).toEqual(JSON.parse(list));
      expect(
        await asUser(db, people.member, () =>
          text(db, "select installations::text as value from github_connections", []),
        ),
      ).toBeNull();
      await expect(
        asUser(db, people.owner, () =>
          db.query("select public.save_github_connection($1, $2, null, decode($3, 'hex'), null, $4::jsonb)", [
            583231,
            "octocat",
            "0d",
            "{}",
          ]),
        ),
      ).rejects.toThrow(/github_connections_installations_chk/);
    });
  });

  test.each(["insert", "update"] as const)(
    "authenticated model %s is denied while provider writes remain allowed",
    async (operation) => {
      await withDb(async (db) => {
        const people = await fixture(db);
        const key = Buffer.alloc(32, 21).toString("base64");
        const original = await encryptSecret("synthetic-original", key);
        const replacement = await encryptSecret("synthetic-replacement", key);
        for (const { scope, owner, actor } of [
          { scope: "user", owner: people.owner, actor: people.owner },
          { scope: "org", owner: people.org, actor: people.admin },
        ]) {
          for (const kind of ["anthropic", "openai", "claude_oauth", "codex_auth"]) {
            const [id] = await asRole(db, "service_role", () =>
              ids(
                db,
                "insert into credentials(scope,owner_id,kind,value_enc) values($1::credential_scope,$2,$3::credential_kind,$4::bytea) returning id",
                [scope, owner, kind, original],
              ),
            );
            if (!id) throw Error("Service model insert failed.");
            if (operation === "insert") {
              await expect(
                asUser(db, actor, () =>
                  ids(
                    db,
                    "insert into credentials(scope,owner_id,kind,value_enc) values($1::credential_scope,$2,$3::credential_kind,$4::bytea) returning id",
                    [scope, owner, kind, replacement],
                  ),
                ),
              ).rejects.toThrow(/row-level security/);
            } else {
              expect(
                await asUser(db, actor, () =>
                  ids(db, "update credentials set value_enc=$2::bytea where id=$1 returning id", [id, replacement]),
                ),
              ).toEqual([]);
            }
            expect(await ciphertext(db, id)).toBe(Buffer.from(original).toString("hex"));
          }
          for (const kind of scope === "org" ? ["modal"] : ["boat", "modal"]) {
            const insert = () =>
              ids(
                db,
                "insert into credentials(scope,owner_id,kind,value_enc) values($1::credential_scope,$2,$3::credential_kind,$4::bytea) returning id",
                [scope, owner, kind, original],
              );
            const [id] =
              operation === "insert" ? await asUser(db, actor, insert) : await asRole(db, "service_role", insert);
            if (!id) throw Error("Provider insert failed.");
            if (operation === "update")
              expect(
                await asUser(db, actor, () =>
                  ids(db, "update credentials set value_enc=$2::bytea where id=$1 returning id", [id, replacement]),
                ),
              ).toEqual([id]);
            expect(await ciphertext(db, id)).toBe(
              Buffer.from(operation === "insert" ? original : replacement).toString("hex"),
            );
          }
        }
      });
    },
  );

  test("only the owner sees a user credential or a token", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const credential = await asRole(db, "service_role", async () => {
        const result = await db.query<{ id: string }>(
          `insert into credentials (scope, owner_id, kind, value_enc)
           values ('user', $1, 'anthropic', decode('0d', 'hex'))
           returning id`,
          [people.owner],
        );
        const id = result.rows[0]?.id;
        if (!id) throw new Error("user credential insert returned no id");
        return id;
      });
      expect(
        await asUser(db, people.owner, () =>
          text(db, "select kind::text as value from credentials where id = $1", [credential]),
        ),
      ).toBe("anthropic");
      expect(
        await asUser(db, people.admin, () => ids(db, "select id from credentials where id = $1", [credential])),
      ).toEqual([]);
      expect(
        await asUser(db, people.member, () => ids(db, "select id from credentials where id = $1", [credential])),
      ).toEqual([]);

      expect(
        await asUser(db, people.owner, () => ids(db, "delete from credentials where id=$1 returning id", [credential])),
      ).toEqual([]);
      expect(await text(db, "select kind::text as value from credentials where id=$1", [credential])).toBe("anthropic");
      const serviceToken = await asUser(db, people.owner, () =>
        insertToken(db, "service_tokens", people.owner, people.org, HASH),
      );
      await expect(
        asUser(db, people.owner, () => insertToken(db, "mcp_tokens", people.owner, people.org, "cd".repeat(32))),
      ).rejects.toThrow(/permission denied/);
      const mcpToken = await asRole(db, "service_role", () =>
        insertToken(db, "mcp_tokens", people.owner, people.org, "cd".repeat(32)),
      );
      expect(
        await asUser(db, people.owner, () => ids(db, "select id from service_tokens where id = $1", [serviceToken])),
      ).toEqual([serviceToken]);
      expect(
        await asUser(db, people.owner, () => ids(db, "select id from mcp_tokens where id = $1", [mcpToken])),
      ).toEqual([mcpToken]);
      expect(
        await asUser(db, people.admin, () => ids(db, "select id from service_tokens where id = $1", [serviceToken])),
      ).toEqual([]);
      expect(
        await asUser(db, people.member, () => ids(db, "select id from mcp_tokens where id = $1", [mcpToken])),
      ).toEqual([]);

      // The hash is a lookup key for the server: a user JWT mints and lists tokens, and cannot read,
      // filter or star its way to one.
      for (const table of ["service_tokens", "mcp_tokens"]) {
        for (const query of [
          `select hash from ${table}`,
          `select * from ${table}`,
          `select id from ${table} where hash = '${HASH}'`,
          `select id from ${table} order by hash`,
          `select t.hash from ${table} t`,
          `select to_jsonb(t) from ${table} t where t.hash is not null`,
        ]) {
          await expect(asUser(db, people.owner, () => db.query(query))).rejects.toThrow(
            new RegExp(`permission denied for table ${table}`),
          );
        }
      }
      expect(
        await asUser(db, people.owner, () =>
          db.query("select id, user_id, org_id, label, revoked_at, created_at from service_tokens"),
        ),
      ).toMatchObject({ rows: [{ id: serviceToken, label: "worker" }] });
      expect(
        await asRole(db, "service_role", () =>
          text(db, "select hash as value from mcp_tokens where id = $1", [mcpToken]),
        ),
      ).toBe("cd".repeat(32));

      await asUser(db, people.owner, () =>
        db.query("update service_tokens set revoked_at = now() where id = $1", [serviceToken]),
      );
      expect(
        await asUser(db, people.owner, () =>
          text(db, "select revoked_at::text as value from service_tokens where id = $1", [serviceToken]),
        ),
      ).not.toBeNull();
      await asUser(db, people.admin, () =>
        db.query("update service_tokens set revoked_at = null where id = $1", [serviceToken]),
      );
      expect(
        await asUser(db, people.owner, () =>
          text(db, "select revoked_at::text as value from service_tokens where id = $1", [serviceToken]),
        ),
      ).not.toBeNull();
    });
  });

  test("an org keeps at least one admin", async () => {
    await withDb(async (db) => {
      const people = await fixture(db);
      const second = crypto.randomUUID();
      await db.query("insert into auth.users (id) values ($1)", [second]);
      await db.query("insert into members (org_id, user_id, role) values ($1, $2, 'admin')", [people.org, second]);

      await db.query("update members set role = 'member' where org_id = $1 and user_id = $2", [people.org, second]);
      expect(await text(db, "select role::text as value from members where user_id = $1", [people.admin])).toBe(
        "admin",
      );
      expect(await text(db, "select role::text as value from members where user_id = $1", [second])).toBe("member");

      await expect(
        db.query("update members set role = 'member' where org_id = $1 and user_id = $2", [people.org, people.admin]),
      ).rejects.toThrow(/at least one admin/);
      await expect(
        db.query("delete from members where org_id = $1 and user_id = $2", [people.org, people.admin]),
      ).rejects.toThrow(/at least one admin/);
      expect(await text(db, "select role::text as value from members where user_id = $1", [people.admin])).toBe(
        "admin",
      );
    });
  });
});

async function withDb(run: (db: PGlite) => Promise<void>): Promise<void> {
  await run(database());
}

async function fixture(db: PGlite): Promise<Fixture> {
  const row: Fixture = {
    org: crypto.randomUUID(),
    owner: crypto.randomUUID(),
    member: crypto.randomUUID(),
    admin: crypto.randomUUID(),
    outsider: crypto.randomUUID(),
  };
  await db.query("insert into auth.users (id) values ($1), ($2), ($3), ($4)", [
    row.owner,
    row.member,
    row.admin,
    row.outsider,
  ]);
  await db.query("insert into orgs (id, name) values ($1, 'Example Org')", [row.org]);
  await db.query(
    `insert into members (org_id, user_id, role) values
      ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'admin')`,
    [row.org, row.owner, row.member, row.admin],
  );
  return row;
}

async function insertGolden(
  db: PGlite,
  people: Fixture,
  input: { name: string; visibility: Visibility; owner: string },
): Promise<string> {
  const result = await db.query<{ id: string }>(
    `insert into goldens (org_id, name, visibility, owner_id, config)
     values ($1, $2, $3::public.visibility, $4, $5::jsonb)
     returning id`,
    [people.org, input.name, input.visibility, input.owner, JSON.stringify(PLAIN_CONFIG)],
  );
  const golden = result.rows[0]?.id;
  if (!golden) throw new Error("golden insert returned no id");
  return golden;
}

async function insertSandbox(db: PGlite, people: Fixture, golden: string, owner: string): Promise<string> {
  const sandbox = crypto.randomUUID();
  await db.query(
    `insert into sandboxes (id, boat_id, golden_id, org_id, owner_id, harness, status)
     values ($1, $2, $3, $4, $5, 'claude', 'ready')`,
    [sandbox, `bx_${sandbox}`, golden, people.org, owner],
  );
  return sandbox;
}

async function insertToken(
  db: PGlite,
  table: "service_tokens" | "mcp_tokens",
  user: string,
  org: string,
  hash: string,
) {
  const result = await db.query<{ id: string }>(
    `insert into ${table} (user_id, org_id, hash, label) values ($1, $2, $3, 'worker') returning id`,
    [user, org, hash],
  );
  const token = result.rows[0]?.id;
  if (!token) throw new Error("token insert returned no id");
  return token;
}

async function asUser<T>(db: PGlite, userId: string, run: () => Promise<T>): Promise<T> {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await db.exec("set local role authenticated");
    const value = await run();
    await db.exec("commit");
    return value;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function asRole<T>(db: PGlite, role: "service_role", run: () => Promise<T>): Promise<T> {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    const value = await run();
    await db.exec("commit");
    return value;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function ids(db: PGlite, sql: string, params: unknown[] = []): Promise<string[]> {
  const result = await db.query<{ id: string }>(sql, params);
  return result.rows.map((row) => row.id);
}

async function text(db: PGlite, sql: string, params: unknown[]): Promise<string | null> {
  const result = await db.query<{ value: string | null }>(sql, params);
  return result.rows[0]?.value ?? null;
}

async function ciphertext(db: PGlite, credential: string): Promise<string | null> {
  const result = await db.query<{ hex: string | null }>(
    "select encode(value_enc, 'hex') as hex from credentials where id = $1",
    [credential],
  );
  return result.rows[0]?.hex ?? null;
}

// Exercise cleanup through the real hook lifecycle, sharing this file's one engine.
describe("row fixture isolation", () => {
  let standaloneNext: string;
  beforeAll(async () => {
    const db = database();
    await db.exec(`
    create function public.fixture_reject_org_delete() returns trigger language plpgsql as
      $$ begin raise exception 'fixture_delete_guard'; end $$;
    create trigger fixture_reject_org_delete before delete on public.orgs
      for each row execute function public.fixture_reject_org_delete();
    insert into public.orgs(name) values('previous fixture');
    select nextval(pg_get_serial_sequence('public.runtime_commands','sequence'));
    set search_path=pg_catalog;
  `);
    const row = (
      await db.query<{ next: string }>("select (nextval('public.runtime_github_revision_seq')+1)::text as next")
    ).rows[0]!;
    standaloneNext = row.next;
    await db.exec("set role authenticated");
  });

  test("fixture reset clears rows and owned counters without disabling action guards or rewinding standalone counters", async () => {
    const db = database();
    try {
      expect((await db.query("select name from orgs")).rows).toEqual([]);
      expect((await db.query("select current_user as role")).rows).toEqual([{ role: "postgres" }]);
      expect((await db.query("show session_replication_role")).rows).toEqual([{ session_replication_role: "origin" }]);
      expect(
        (await db.query("select nextval(pg_get_serial_sequence('public.runtime_commands','sequence'))::text as next"))
          .rows,
      ).toEqual([{ next: "1" }]);
      expect((await db.query("select nextval('public.runtime_github_revision_seq')::text as next")).rows).toEqual([
        { next: standaloneNext },
      ]);
      await db.exec("insert into orgs(name) values('current fixture')");
      await expect(db.exec("delete from orgs")).rejects.toThrow("fixture_delete_guard");
    } finally {
      await db.exec(
        "drop trigger fixture_reject_org_delete on public.orgs; drop function public.fixture_reject_org_delete()",
      );
    }
  });
});

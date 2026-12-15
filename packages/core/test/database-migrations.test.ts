import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { applyMigrations, migrationsDir, openDatabase } from "../../../scripts/db/apply.ts";
import { closeableFixture } from "../../mcp-server/test/closeable.fixture.ts";
import { HARNESSES, type SandboxState, type Visibility } from "../src/index.ts";

const PROVIDER_STATES = [
  "starting",
  "ready",
  "running",
  "stopping",
  "stopped",
  "failed",
] as const satisfies readonly SandboxState[];
const VISIBILITIES = ["org", "private"] as const satisfies readonly Visibility[];

/** Fails to compile when SandboxState gains a state the schema test does not know. */
function assertStatesCovered(_missing: Exclude<SandboxState, (typeof PROVIDER_STATES)[number]>): void {
  void _missing;
}

assertStatesCovered(undefined as never);

const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const migrationDatabase = closeableFixture(openDatabase);
const credentialDatabase = closeableFixture(() => migrationDatabase.get().clone());
beforeAll(async () => {
  await migrationDatabase.setup();
  expect(await applyMigrations(migrationDatabase.get())).toEqual(files);
  await credentialDatabase.setup();
});
afterAll(credentialDatabase.close);
afterAll(migrationDatabase.close);

test("migrations apply on a fresh database", async () => {
  const db = migrationDatabase.get();
  expect(files.every((name) => /^\d{14}_[a-z0-9_]+\.sql$/.test(name))).toBe(true);

  const unlocked = await db.query<{ name: string }>(`
        select c.relname as name
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
      `);
  expect(unlocked.rows).toEqual([]);

  expect(await labels(db, "harness")).toEqual([...HARNESSES]);
  expect(await labels(db, "visibility")).toEqual([...VISIBILITIES]);
  expect(await labels(db, "sandbox_status")).toEqual([...PROVIDER_STATES, "deleted"]);
  expect(await labels(db, "member_role")).toEqual(["admin", "member"]);
  expect(await labels(db, "credential_scope")).toEqual(["user", "org"]);
  expect(await labels(db, "credential_kind")).toEqual([
    "anthropic",
    "openai",
    "claude_oauth",
    "boat",
    "codex_auth",
    "modal",
    "skillpack",
    "opencode",
    "morph",
    "antigravity",
    "zai",
  ]);
  expect(await labels(db, "notify_status")).toEqual(["finished", "failed"]);
});

test.each(["fixture_model_account", "antigravity"])(
  "authenticated owners cannot directly write %s credentials",
  async (kind) => {
    const db = credentialDatabase.get();
    if (kind === "fixture_model_account") {
      await db.exec("alter type public.credential_kind add value 'fixture_model_account'");
    }
    const owner = crypto.randomUUID();
    await db.query("insert into auth.users(id) values ($1)", [owner]);
    const insert = "insert into public.credentials(scope, owner_id, kind, value_enc) values ('user', $1, $2, $3)";
    const stored = new Uint8Array([1]);
    const attempted = new Uint8Array([2]);
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [owner]);

    await db.exec("set role authenticated");
    try {
      await expect(db.query(insert, [owner, kind, attempted])).rejects.toThrow(/row-level security/);
    } finally {
      await db.exec("reset role");
    }

    await db.query(insert, [owner, kind, stored]);
    await db.exec("set role authenticated");
    try {
      const rotate = await db.query("update public.credentials set value_enc = $1 where owner_id = $2", [
        attempted,
        owner,
      ]);
      const remove = await db.query("delete from public.credentials where owner_id = $1", [owner]);
      expect([rotate.affectedRows, remove.affectedRows]).toEqual([0, 0]);
    } finally {
      await db.exec("reset role");
    }
  },
);

test("Antigravity can be stored as an agent default", async () => {
  const db = credentialDatabase.get();
  const owner = crypto.randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [owner]);
  const result = await db.query(
    "insert into public.agent_defaults(user_id,harness,model) values ($1,'antigravity','default') returning harness",
    [owner],
  );
  expect(result.rows).toEqual([{ harness: "antigravity" }]);
});

test("an inbound trigger can bind an Antigravity pool", async () => {
  const db = credentialDatabase.get();
  const owner = crypto.randomUUID();
  const org = crypto.randomUUID();
  const template = crypto.randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [owner]);
  await db.query("insert into public.orgs(id,name) values ($1,'Trigger fixture')", [org]);
  await db.query(
    "insert into public.launch_templates(id,org_id,owner_id,scope,name) values ($1,$2,$3,'org','Trigger template')",
    [template, org, owner],
  );
  const result = await db.query(
    `insert into public.triggers(org_id,template_id,launch_owner_id,pool_harness,secret_enc,rate_per_minute,concurrency)
     values ($1,$2,$3,'antigravity',$4,1,1) returning pool_harness`,
    [org, template, owner, new Uint8Array([1])],
  );
  expect(result.rows).toEqual([{ pool_harness: "antigravity" }]);
});

test("publishing a sandbox prompt records the queue receipt", async () => {
  const db = migrationDatabase.get();
  const owner = crypto.randomUUID();
  const org = crypto.randomUUID();
  const golden = crypto.randomUUID();
  const sandbox = crypto.randomUUID();
  const account = crypto.randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [owner]);
  await db.query("insert into public.orgs(id,name) values ($1,'Queue fixture')", [org]);
  await db.query(
    "insert into public.goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id) values ($1,$2,'Queue fixture','snapshot','org',$3)",
    [golden, org, owner],
  );
  await db.query("insert into public.credentials(id,scope,owner_id,kind,value_enc) values ($1,'user',$2,'openai',$3)", [
    account,
    owner,
    new Uint8Array([1]),
  ]);
  await db.query(
    `insert into public.sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status)
     values ($1,'boat','queue-fixture',$2,$3,$4,'codex','ready')`,
    [sandbox, golden, org, owner],
  );
  await db.query(
    `insert into public.account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,
       credential_version,input_hash,input_enc,conversation_id,state)
     values ($1,$2,$3,$4,$5,1,1,'fixture',$6,'conversation','dispatching')`,
    [sandbox, crypto.randomUUID(), account, owner, org, new Uint8Array([1])],
  );

  await db.query("update public.sandboxes set task_prompt_id='published-prompt' where id=$1", [sandbox]);

  const { rows } = await db.query("select native_prompt_id from public.account_turn_queue where sandbox_id=$1", [
    sandbox,
  ]);
  expect(rows).toEqual([{ native_prompt_id: "published-prompt" }]);
});

describe("durable agents", () => {
  const org = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const admin = crypto.randomUUID();
  const member = crypto.randomUUID();
  const outsider = crypto.randomUUID();

  const insertAgent = `insert into durable_agents
    (org_id, owner_id, external_ref, volume_name, provider, entrypoint, actor_token_hash)
    values ($1, $2, $3, $4, $5, $6::jsonb, repeat('a', 64)) returning id`;
  const insertEvent = `insert into durable_agent_events (actor_id, org_id, idempotency_key, event_type, payload_enc)
    values ($1, $2, $3, 'message', decode('aa', 'hex'))`;
  const insertAlarm = `insert into durable_agent_alarms (actor_id, org_id, alarm_key, wake_at, payload_enc)
    values ($1, $2, $3, '2027-01-01T00:00:00Z', decode('aa', 'hex'))`;

  let agent: string;
  let otherAgent: string;

  beforeAll(async () => {
    const db = migrationDatabase.get();
    await db.query("insert into auth.users (id) values ($1), ($2), ($3), ($4)", [owner, admin, member, outsider]);
    await db.query("insert into orgs (id, name) values ($1, 'First org'), ($2, 'Second org')", [org, otherOrg]);
    await db.query(
      `insert into members (org_id, user_id, role) values
        ($1, $2, 'member'), ($1, $3, 'admin'), ($1, $4, 'member'), ($5, $6, 'admin')`,
      [org, owner, admin, member, otherOrg, outsider],
    );
    await db.exec("set role service_role");
    try {
      agent = (await db.query<{ id: string }>(insertAgent, [org, owner, "worker", "volume-a", "modal", '["run"]']))
        .rows[0]!.id;
      otherAgent = (
        await db.query<{ id: string }>(insertAgent, [otherOrg, outsider, "worker", "volume-b", "modal", '["run"]'])
      ).rows[0]!.id;
    } finally {
      await db.exec("reset role");
    }
  });

  test("agent metadata is scoped to the signed-in member's organization", async () => {
    const list = () => migrationDatabase.get().query("select id, status, state_dir from durable_agents");
    const first = await asUser(member, list);
    expect(first.rows).toEqual([{ id: agent, status: "sleeping", state_dir: "/var/lib/armada-state" }]);
    const second = await asUser(outsider, list);
    expect(second.rows).toEqual([{ id: otherAgent, status: "sleeping", state_dir: "/var/lib/armada-state" }]);
  });

  test("only the owner or an admin in the agent's org can update editable metadata", async () => {
    const db = migrationDatabase.get();
    const update = () =>
      db.query("update durable_agents set idle_timeout_seconds = idle_timeout_seconds + 1 where id = $1", [agent]);

    expect((await asUser(member, update)).affectedRows).toBe(0);
    expect((await asUser(outsider, update)).affectedRows).toBe(0);
    expect((await asUser(owner, update)).affectedRows).toBe(1);
    expect((await asUser(admin, update)).affectedRows).toBe(1);

    await db.query("delete from members where org_id = $1 and user_id = $2", [org, owner]);
    try {
      expect((await asUser(owner, update)).affectedRows).toBe(0);
    } finally {
      await db.query("insert into members (org_id, user_id, role) values ($1, $2, 'member')", [org, owner]);
    }
  });

  test("the agent owner cannot read token hashes or encrypted payloads", async () => {
    const db = migrationDatabase.get();
    await db.query(insertEvent, [agent, org, "private-request"]);
    await db.query(insertAlarm, [agent, org, "tick"]);

    await asUser(owner, async () => {
      for (const query of [
        "select actor_token_hash from durable_agents",
        "select payload_enc from durable_agent_events",
        "select payload_enc from durable_agent_alarms",
      ]) {
        await expect(db.query(query)).rejects.toMatchObject({ code: "42501" });
      }
    });
  });

  test("anonymous requests cannot list agent metadata", async () => {
    const db = migrationDatabase.get();
    await db.exec("set role anon");
    try {
      await expect(db.query("select id from durable_agents")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.exec("reset role");
    }
  });

  test("an event idempotency key is unique per actor", async () => {
    const db = migrationDatabase.get();
    await db.query(insertEvent, [agent, org, "request-1"]);
    await expect(db.query(insertEvent, [agent, org, "request-1"])).rejects.toMatchObject({
      code: "23505",
      constraint: "durable_agent_events_actor_id_idempotency_key_key",
    });
    await db.query(insertEvent, [otherAgent, otherOrg, "request-1"]);
  });

  test("events and alarms must belong to the parent actor's org", async () => {
    const db = migrationDatabase.get();
    await expect(db.query(insertEvent, [agent, otherOrg, "wrong-org"])).rejects.toMatchObject({ code: "23503" });
    await expect(db.query(insertAlarm, [agent, otherOrg, "wrong-org"])).rejects.toMatchObject({ code: "23503" });
  });

  test("durable agents require Modal", async () => {
    await expect(
      migrationDatabase.get().query(insertAgent, [org, owner, "wrong-provider", "volume-c", "boat", '["run"]']),
    ).rejects.toMatchObject({ code: "23514", constraint: "durable_agents_provider_check" });
  });

  test("the entrypoint is a JSON array of strings", async () => {
    for (const entrypoint of ['"run"', '["run", ["nested"]]', '["run", 1]', '["run", null]']) {
      await expect(
        migrationDatabase.get().query(insertAgent, [org, owner, "wrong-entrypoint", "volume-c", "modal", entrypoint]),
      ).rejects.toMatchObject({ code: "23514", constraint: "durable_agents_entrypoint_check" });
    }
  });

  async function asUser<T>(userId: string, run: () => Promise<T>) {
    const db = migrationDatabase.get();
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
    await db.exec("set role authenticated");
    try {
      return await run();
    } finally {
      await db.exec("reset role; reset request.jwt.claim.sub");
    }
  }
});

async function labels(db: PGlite, name: string): Promise<string[]> {
  const result = await db.query<{ label: string }>(
    `select e.enumlabel as label
     from pg_type t
     join pg_enum e on e.enumtypid = t.oid
     join pg_namespace n on n.oid = t.typnamespace
     where n.nspname = 'public' and t.typname = $1
     order by e.enumsortorder`,
    [name],
  );
  return result.rows.map((row) => row.label);
}

describe("metered API budget periods", () => {
  const org = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const template = crypto.randomUUID();
  const account = crypto.randomUUID();
  const first = crypto.randomUUID();
  const next = crypto.randomUUID();
  const direct = crypto.randomUUID();
  const before = "2026-12-15T13:59:59.999Z";
  const boundary = "2026-12-15T14:00:00.000Z";
  const after = "2026-12-15T14:00:00.001Z";
  const save =
    "insert into account_api_budgets(account_id,template_id,cap_usd,frequency,reset_anchor) values ($1,$2,$3,$4,$5)";

  beforeAll(async () => {
    const db = migrationDatabase.get();
    const golden = crypto.randomUUID();
    await db.query("insert into auth.users(id) values ($1)", [owner]);
    await db.query("insert into orgs(id,name) values ($1,'API budget fixture')", [org]);
    await db.query("insert into credentials(id,scope,owner_id,kind,value_enc) values ($1,'user',$2,'openai',$3)", [
      account,
      owner,
      new Uint8Array([1]),
    ]);
    await db.query(
      "insert into goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id) values ($1,$2,'Budget','budget-snapshot','org',$3)",
      [golden, org, owner],
    );
    await db.query(
      "insert into launch_templates(id,org_id,owner_id,scope,name) values ($1,$2,$3,'personal','Budget')",
      [template, org, owner],
    );
    await db.query(save, [account, null, "1000", "daily", boundary]);
    await db.query(save, [null, template, "100", "never", null]);
    for (const [index, id] of [first, next, direct].entries()) {
      await db.query(
        `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status)
         values ($1,'boat',$2,$3,$4,$5,'codex','ready')`,
        [id, "budget-" + index, golden, org, owner],
      );
      if (id !== direct)
        await db.query(
          `with revision as (
           insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
           values ($1,$2,'{}',repeat('b',64),$3) returning id
         ) insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id)
         select $4,$3,$5,repeat('b',64),$1,id,'{}',$6 from revision`,
          [template, index + 1, owner, org, "request-" + index, id],
        );
    }
  });

  async function spend(accountId: string | null, templateId: string | null, start: string | null, end: string | null) {
    return (
      await migrationDatabase.get().query(
        `select trim_scale(spent_usd)::text as usd,unpriced_turns::int as unknown,approximate_turns::int as approximate
       from api_budget_usage($1,$2,$3,$4)`,
        [accountId, templateId, start, end],
      )
    ).rows[0];
  }

  test("one turn contributes to both scopes once, retaining its original time and account through corrections", async () => {
    const db = migrationDatabase.get();
    const publish = (sandbox: string, key: string, completed: string | null, usd: string, unpriced = false) =>
      db.query("select publish_account_spend($1,$2::jsonb)", [
        sandbox,
        JSON.stringify([
          {
            prompt_id: "same-prompt",
            account_id: key,
            completed_at: completed,
            usd,
            unpriced,
          },
        ]),
      ]);
    await publish(first, account, before, "1.1", true);
    expect(await spend(null, template, before, boundary)).toEqual({ usd: "1.1", unknown: 1, approximate: 0 });
    await publish(first, account, null, "0.999999999999999999");
    await publish(first, account, after, "0.999999999999999999");
    await publish(first, crypto.randomUUID(), after, "500");
    await publish(next, crypto.randomUUID(), boundary, "0.000000000000000001");
    await publish(direct, account, boundary, "2");
    expect(await spend(account, null, before, after)).toEqual({
      usd: "2.999999999999999999",
      unknown: 0,
      approximate: 0,
    });
    expect(await spend(null, template, before, after)).toEqual({ usd: "1", unknown: 0, approximate: 0 });
    expect(await spend(null, template, boundary, after)).toEqual({
      usd: "0.000000000000000001",
      unknown: 0,
      approximate: 0,
    });
    expect((await db.query("select usd::text as usd from account_spend where account_id=$1", [account])).rows).toEqual([
      { usd: "2.999999999999999999" },
    ]);
  });

  test("a historical month-only contribution is marked approximate until the next reset", async () => {
    const db = migrationDatabase.get();
    const historical = crypto.randomUUID();
    await db.query(
      `insert into account_spend_turns(sandbox_id,prompt_id,period_start,account_id,usd,unpriced,recorded_at)
       values ($1,'historical','2026-12-01',$2,6,false,$3)`,
      [direct, historical, before],
    );
    expect(await spend(historical, null, null, boundary)).toEqual({ usd: "6", unknown: 0, approximate: 1 });
    expect(await spend(historical, null, boundary, null)).toEqual({ usd: "0", unknown: 0, approximate: 0 });
  });

  test("the database enforces a single scope, a nonnegative amount and an anchor for every timed reset", async () => {
    for (const values of [
      [null, null, "10", "never", null],
      [account, template, "10", "never", null],
      [account, null, "-1", "never", null],
      [account, null, "10", "once", null],
      [null, template, "10", "never", boundary],
    ])
      await expect(migrationDatabase.get().query(save, values)).rejects.toMatchObject({ code: "23514" });
  });

  test("only the server can access budget settings and read scoped usage", async () => {
    const db = migrationDatabase.get();
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select cap_usd from account_api_budgets")).rejects.toMatchObject({ code: "42501" });
      await expect(spend(account, null, null, null)).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.exec("reset role");
    }
  });
});

import { expect, test } from "bun:test";
import { encryptSecret, type Sql } from "@armada/core/server";
import { PGlite } from "@electric-sql/pglite";
import { admitAccount } from "../src/launch-account-pool.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createModelAuthOwnership } from "../src/model-auth.ts";

test("new launch resolution skips a pooled account until its current revision resets", async () => {
  const db = new PGlite();
  try {
    const actor = { userId: "owner", orgId: "org", role: "member" as const };
    const first = "10000000-0000-4000-8000-000000000001";
    const second = "10000000-0000-4000-8000-000000000002";
    const reset = Date.parse("2026-11-19T14:00:00Z");
    let now = reset - 1;
    await db.exec(`
      create table public.agent_defaults(user_id text,harness text,credential_id uuid,credential_ids uuid[],model text);
      create table public.credentials(id uuid,owner_id text,scope text,kind text,version int,status text,expires_at timestamptz);
      alter table public.credentials add column name text, add column max_agents int, add column model_limits jsonb;
      create table public.account_exhaustion(account_id uuid,account_version int,code text,resets_at timestamptz);
      create table public.account_quota(account_id uuid primary key,account_version int not null,source text not null,observed_at timestamptz not null,event_at bigint not null,payload jsonb not null,updated_at timestamptz not null default now());
    `);
    await db.query("insert into public.agent_defaults values($1,'codex',$2,$3,null)", [
      actor.userId,
      first,
      [first, second],
    ]);
    await db.query(
      `insert into public.credentials(id,owner_id,scope,kind,version,status,expires_at) values
       ($1,$3,'user','openai',2,'active',null),($2,$3,'user','openai',1,'active',null)`,
      [first, second, actor.userId],
    );
    await db.query("insert into public.account_exhaustion values($1,2,'usage_limit_exceeded',$2)", [
      first,
      new Date(reset).toISOString(),
    ]);

    const key = Buffer.alloc(32, 23).toString("base64");
    const valueEnc = await encryptSecret("fixture_key", key);
    const reader = {
      agentDefaults: async () => [{ harness: "codex" as const, credentialId: first, model: null }],
      credentials: async () => [
        { id: first, kind: "openai" as const, version: 2, valueEnc },
        { id: second, kind: "openai" as const, version: 1, valueEnc },
      ],
      orgBoatKey: async () => null,
    };
    const sql = { query: (query: string, args?: unknown[]) => db.query(query, args) } as Sql;
    const ownership = createModelAuthOwnership(sql, key, () => now);
    const credentials = launchCredentials(reader, key, undefined, ownership);
    const selection = await credentials.defaults?.(actor, "codex");
    const launch = () => credentials.resolve(actor, "codex", selection?.credentialId ?? undefined);
    expect((await launch()).binding?.credentialId).toBe(second);
    expect((await credentials.resolve(actor, "codex", first, 2)).binding?.credentialId).toBe(first);

    await db.query("update public.credentials set status='revoked' where id=$1", [second]);
    await expect(launch()).rejects.toMatchObject({
      code: "credential_refused",
      message: expect.stringContaining("exhausted until 2026-11-19T14:00:00.000Z"),
    });

    now = reset;
    expect((await launch()).binding?.credentialId).toBe(first);

    now = reset - 1;
    await db.query("update public.account_exhaustion set account_version=1 where account_id=$1", [first]);
    expect((await launch()).binding?.credentialId).toBe(first);
  } finally {
    await db.close();
  }
});

test("launch pool skips low-quota accounts, refuses with account_low_quota when all are low, and admits when forced", async () => {
  const db = new PGlite();
  try {
    const [first, second, sandboxId] = [
      "10000000-0000-4000-8000-000000000011",
      "10000000-0000-4000-8000-000000000012",
      "20000000-0000-4000-8000-000000000011",
    ];
    const nowIso = "2026-11-19T12:00:00.000Z";
    const futureReset = "2026-11-19T14:00:00.000Z";
    const now = Date.parse(nowIso);
    await db.exec(`
      create table public.launch_templates(id uuid);
      create table public.template_launch_requests(template_id uuid,sandbox_id uuid);
      create table public.account_api_budgets(id uuid,account_id uuid,template_id uuid,cap_usd numeric,frequency text,reset_anchor timestamptz);
      create table public.agent_defaults(user_id text,harness text,credential_id uuid,credential_ids uuid[],model text);
      create table public.credentials(id uuid,owner_id text,scope text,kind text,name text,version int,status text,expires_at timestamptz,max_agents int,model_limits jsonb not null default '{}'::jsonb);
      create table public.account_exhaustion(account_id uuid,account_version int,code text,resets_at timestamptz);
      create table public.account_quota(account_id uuid primary key,account_version int not null,source text not null,observed_at timestamptz not null,event_at bigint not null,payload jsonb not null,updated_at timestamptz not null default now());
    `);
    await db.query(
      `insert into public.credentials(id,owner_id,scope,kind,name,version,status,expires_at) values
       ($1,'owner','user','openai','Primary',1,'active',null),($2,'owner','user','openai','Backup',1,'active',null)`,
      [first, second],
    );
    const setQuota = (id: string, usedPercent: number) =>
      db.query(
        `insert into public.account_quota(account_id,account_version,source,observed_at,event_at,payload)
         values($1,1,'codex_rate_limits',$2,$3,$4::jsonb) on conflict(account_id) do update set payload=$4::jsonb`,
        [
          id,
          nowIso,
          now,
          JSON.stringify({
            windows: [{ id: "primary", label: "5h limit", kind: "primary", usedPercent, resetsAt: futureReset }],
          }),
        ],
      );
    const sql = { query: (query: string, args?: unknown[]) => db.query(query, args) } as Sql;
    const pool = { harness: "codex" as const, credentialIds: [first, second], model: "gpt-5.4" };
    const prepared = new Map([
      [first, { credentialVersion: 1, model: "gpt-5.4" }],
      [second, { credentialVersion: 1, model: "gpt-5.4" }],
    ]);
    const ownership = createModelAuthOwnership(sql, undefined, () => now);
    const pref = { credentialId: first, credentialIds: [first, second], model: "gpt-5.4" };

    await setQuota(first, 95);
    await setQuota(second, 40);
    expect((await ownership.chooseLaunchPoolAccount("owner", "codex", pref)).credentialId).toBe(second);
    const fallback = await admitAccount(sql, "owner", pool, sandboxId, prepared, false, () => now);
    expect(fallback.credentialId).toBe(second);
    expect(fallback.skips).toEqual([
      {
        credentialId: first,
        reason: { code: "account_low_quota", label: "5h limit", usedPercent: 95, resetsAt: futureReset },
      },
    ]);

    await setQuota(second, 92);
    await expect(ownership.chooseLaunchPoolAccount("owner", "codex", pref)).rejects.toMatchObject({
      code: "account_low_quota",
      message: expect.stringContaining("--force"),
    });
    await expect(admitAccount(sql, "owner", pool, sandboxId, prepared, false, () => now)).rejects.toMatchObject({
      code: "account_low_quota",
      message: expect.stringContaining("Primary"),
    });

    expect((await ownership.chooseLaunchPoolAccount("owner", "codex", pref, true)).credentialId).toBe(first);
    expect((await admitAccount(sql, "owner", pool, sandboxId, prepared, true, () => now)).credentialId).toBe(first);
  } finally {
    await db.close();
  }
});

test("multi-account org claude_oauth fails over across same-kind org accounts without crossing to pay-per-token API keys", async () => {
  const db = new PGlite();
  try {
    const actor = { userId: "stan", orgId: "org-tvc", role: "admin" as const };
    const [stanAcct, vibingAcct, apiKeyAcct, sandboxId] = [
      "10000000-0000-4000-8000-000000000101",
      "10000000-0000-4000-8000-000000000102",
      "10000000-0000-4000-8000-000000000103",
      "20000000-0000-4000-8000-000000000101",
    ];
    const nowIso = "2026-12-08T12:00:00.000Z";
    const futureReset = "2026-12-08T17:00:00.000Z";
    const now = Date.parse(nowIso);
    await db.exec(`
      create table public.agent_defaults(user_id text,harness text,credential_id uuid,credential_ids uuid[],model text);
      create table public.credentials(id uuid,owner_id text,scope text,kind text,name text,version int,status text,is_default boolean not null default false,expires_at timestamptz,max_agents int,model_limits jsonb not null default '{}'::jsonb);
      create table public.account_exhaustion(account_id uuid,account_version int,code text,resets_at timestamptz);
      create table public.account_quota(account_id uuid primary key,account_version int not null,source text not null,observed_at timestamptz not null,event_at bigint not null,payload jsonb not null,updated_at timestamptz not null default now());
    `);
    await db.query(
      `insert into public.credentials(id,owner_id,scope,kind,name,version,status,is_default,expires_at) values
       ($1,$4,'org','claude_oauth','Compte de Stan',1,'active',true,null),
       ($2,$4,'org','claude_oauth','vibing@thevibecompany.co',1,'active',false,null),
       ($3,$4,'org','anthropic','Anthropic API',1,'active',false,null)`,
      [stanAcct, vibingAcct, apiKeyAcct, actor.orgId],
    );
    const setQuota = (id: string, usedPercent: number) =>
      db.query(
        `insert into public.account_quota(account_id,account_version,source,observed_at,event_at,payload)
         values($1,1,'claude_rate_limits',$2,$3,$4::jsonb) on conflict(account_id) do update set payload=$4::jsonb`,
        [
          id,
          nowIso,
          now,
          JSON.stringify({
            windows: [{ id: "5h", label: "5-hour window", kind: "five_hour", usedPercent, resetsAt: futureReset }],
          }),
        ],
      );
    const key = Buffer.alloc(32, 23).toString("base64");
    const valueEnc = await encryptSecret("fixture_token", key);
    const reader = {
      agentDefaults: async () => [],
      credentials: async (scope: string) =>
        scope === "org"
          ? [
              { id: stanAcct, kind: "claude_oauth" as const, version: 1, isDefault: true, valueEnc },
              { id: vibingAcct, kind: "claude_oauth" as const, version: 1, isDefault: false, valueEnc },
              { id: apiKeyAcct, kind: "anthropic" as const, version: 1, isDefault: false, valueEnc },
            ]
          : [],
      orgBoatKey: async () => null,
    };
    const sql = { query: (query: string, args?: unknown[]) => db.query(query, args) } as Sql;
    const ownership = createModelAuthOwnership(sql, key, () => now);
    const credentials = launchCredentials(reader, key, undefined, ownership);

    expect((await credentials.resolve(actor, "claude")).binding?.credentialId).toBe(stanAcct);

    await setQuota(stanAcct, 95);
    await setQuota(vibingAcct, 20);
    expect((await credentials.resolve(actor, "claude")).binding?.credentialId).toBe(vibingAcct);

    const orgPool = await ownership.orgFailoverPool(actor.userId, actor.orgId, "claude");
    expect(orgPool).toEqual([stanAcct, vibingAcct]);
    const admitted = await admitAccount(
      sql,
      actor.userId,
      { harness: "claude", credentialIds: orgPool!, model: "claude-opus-5-5" },
      sandboxId,
      new Map([
        [stanAcct, { credentialVersion: 1, model: "claude-opus-5-5" }],
        [vibingAcct, { credentialVersion: 1, model: "claude-opus-5-5" }],
      ]),
      false,
      () => now,
      actor.orgId,
    );
    expect(admitted.credentialId).toBe(vibingAcct);

    await setQuota(vibingAcct, 94);
    await expect(credentials.resolve(actor, "claude")).rejects.toMatchObject({
      code: "account_low_quota",
      message: expect.stringContaining("Compte de Stan"),
    });
    expect(
      (await credentials.resolve(actor, "claude", undefined, undefined, { force: true })).binding?.credentialId,
    ).toBe(stanAcct);
  } finally {
    await db.close();
  }
});

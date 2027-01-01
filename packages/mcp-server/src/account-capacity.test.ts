import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Sql } from "@armada/core/server";
import { PGlite } from "@electric-sql/pglite";
import { admitAccountCapacity, admitLaunchAccount, lockAndCheckStartingLaunchAccount } from "./account-capacity.ts";

test("account capacity refuses a full account and admits available or unlimited capacity", async () => {
  for (const [max, running, refused] of [
    [2, 2, true],
    [2, 1, false],
    [null, 20, false],
  ] as const) {
    let reserved = false;
    const tx = {
      query: async (query: string) => {
        if (query.startsWith("select name"))
          return { rows: [{ name: "Shared Morph", max_agents: max, model_limits: {} }] };
        if (query.endsWith(" as running")) return { rows: [{ running }] };
        if (query.startsWith("select s.id")) return { rows: [] };
        reserved = true;
        return { rows: [] };
      },
    } as unknown as Sql;
    const admission = admitAccountCapacity(tx, "account", "sandbox");
    if (refused) {
      await expect(admission).rejects.toThrow("Shared Morph is at its limit: 2/2 agents working");
      expect(reserved).toBe(false);
    } else {
      await admission;
      expect(reserved).toBe(max !== null);
    }
  }
});

// Real SQL at the admission boundary: row locking/count predicates are the
// behavior under test, not a mock implementation of those predicates.
let connection: PGlite | undefined;

function database() {
  if (!connection) throw new Error("Database fixture is not open");
  return connection;
}
const account = "10000000-0000-4000-8000-000000000001";
const ids = [1, 2, 3].map((id) => `20000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
const sql = { query: (q: string, values?: unknown[]) => database().query(q, values) } as Sql;
beforeAll(async () => {
  connection = new PGlite();
  await database().exec(`create role anon; create role authenticated; create role service_role;
    create table credentials(id uuid primary key,kind text default 'codex_auth',name text,max_agents integer,version integer not null default 2,status text not null default 'active',expires_at timestamptz,scope text not null default 'org',owner_id uuid);
    create table account_exhaustion(account_id uuid primary key,account_version integer,resets_at timestamptz);
    create table account_quota(account_id uuid primary key,account_version integer not null,source text not null,observed_at timestamptz not null,event_at bigint not null,payload jsonb not null,updated_at timestamptz not null default now());
    create table sandboxes(id uuid primary key,org_id uuid,credential_id uuid,deleted_at timestamptz,stopped_at timestamptz,
      status text,activity_lease_id uuid,task_prompt_id text,lifecycle_generation bigint default 1,owner_id uuid,credential_version integer);
    create table account_turn_queue(sandbox_id uuid,state text,dispatch_generation bigint,account_id uuid,dispatch_until timestamptz,
      request_id uuid,native_prompt_id text,owner_id uuid,org_id uuid,credential_version integer);
    create table runtime_enrolments(sandbox_id uuid primary key,lifecycle_generation bigint,epoch bigint);
    create table runtime_commands(sandbox_id uuid,request_id text,result_enc bytea,
      epoch bigint,sequence bigint generated always as identity,accepted_prompt_id uuid);
    create table runtime_idle_turns(sandbox_id uuid,prompt_id text,settled boolean,primary key(sandbox_id,prompt_id));
    create table account_agent_reservations(sandbox_id uuid primary key,account_id uuid);`);
  await database().query("insert into credentials(id,name,max_agents) values($1,'Shared account',2)", [account]);
  await database().exec(
    "alter table credentials add column model_limits jsonb not null default '{}'::jsonb; alter table sandboxes add column model text; alter table account_turn_queue add column model text; alter table account_turn_queue add column sequence bigint; alter table account_agent_reservations add column model text",
  );
  for (const id of ids)
    await database().query("insert into sandboxes(id,credential_id,status) values($1,$2,'ready')", [id, account]);
  await database().exec(readFileSync("supabase/migrations/20261119024017_jobs.sql", "utf8"));
});
afterAll(async () => {
  const db = connection;
  connection = undefined;
  await db?.close();
});
test("simultaneous admission serializes and terminal, failure, and stop evidence free only their work slot", async () => {
  const admit = (id: string) =>
    database().transaction((tx) => admitAccountCapacity({ query: (q, v) => tx.query(q, v) } as Sql, account, id));
  // Three live but idle machines do not occupy any account slots.
  const starts = await Promise.allSettled(ids.map(admit));
  expect(starts.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  for (const [i, id] of ids.slice(0, 2).entries()) {
    await database().query("update sandboxes set task_prompt_id=$2,status='running' where id=$1", [id, `turn_${i}`]);
    await database().query("delete from account_agent_reservations where sandbox_id=$1", [id]);
  }
  await expect(admit(ids[2]!)).rejects.toThrow("2/2 agents working");
  // Requesting stop is not evidence that the old turn stopped computing.
  await database().query("update sandboxes set status='stopping' where id=$1", [ids[0]]);
  await expect(admit(ids[2]!)).rejects.toThrow("2/2 agents working");
  // Every harness final status (including failure/interruption) projects settled.
  await database().query("insert into runtime_idle_turns values($1,'turn_0',true)", [ids[0]]);
  await admit(ids[2]!);
  await database().query("delete from account_agent_reservations where sandbox_id=$1", [ids[2]]);
  await database().query("update sandboxes set status='stopped',stopped_at=now() where id=$1", [ids[1]]);
  await admit(ids[0]!);
  await database().query("delete from account_agent_reservations");
  await database().query("update sandboxes set status='failed' where id=$1", [ids[2]]);
  await admitAccountCapacity(sql, account, ids[1]!);
});

test("pending Docker prompt retains capacity until its receipt transfers ownership to the turn", async () => {
  await database().exec(
    "truncate sandboxes,account_agent_reservations,runtime_idle_turns,account_turn_queue,runtime_commands",
  );
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261115123000_account_turn_queue.sql", import.meta.url),
    "utf8",
  );
  // Install the actual production trigger policy rather than recreating its logic.
  await database().exec(
    migration
      .slice(migration.indexOf("create or replace function public.release_account_agent_reservation"))
      .replace(
        "drop trigger release_account_agent_reservation",
        "drop trigger if exists release_account_agent_reservation",
      ),
  );
  await database().query("update credentials set max_agents=1 where id=$1", [account]);
  for (const id of ids)
    await database().query("insert into sandboxes(id,credential_id,status) values($1,$2,'ready')", [id, account]);
  await admitAccountCapacity(sql, account, ids[0]!);
  await database().query(
    "insert into account_turn_queue(sandbox_id,state,dispatch_generation) values($1,'dispatching',1)",
    [ids[0]],
  );
  await database().query("update sandboxes set status='ready' where id=$1", [ids[0]]);
  await expect(admitAccountCapacity(sql, account, ids[1]!)).rejects.toThrow("1/1 agents working");
  // A queued paused Docker wake advances its generation before ready/prompt.
  await database().query("update sandboxes set lifecycle_generation=2,status='ready' where id=$1", [ids[0]]);
  await expect(admitAccountCapacity(sql, account, ids[1]!)).rejects.toThrow("1/1 agents working");
  await database().query(
    "insert into runtime_commands(sandbox_id,request_id,result_enc) values($1,'docker_prompt_pending',null)",
    [ids[0]],
  );
  await database().query("update sandboxes set task_prompt_id=null,status='running' where id=$1", [ids[0]]);
  await expect(admitAccountCapacity(sql, account, ids[1]!)).rejects.toThrow("1/1 agents working");
  await database().query("update runtime_commands set result_enc='\\x01' where sandbox_id=$1", [ids[0]]);
  await database().query("update sandboxes set task_prompt_id='native_turn' where id=$1", [ids[0]]);
  expect((await database().query("select * from account_agent_reservations")).rows).toHaveLength(0);
  await expect(admitAccountCapacity(sql, account, ids[1]!)).rejects.toThrow("1/1 agents working");
  await database().query("insert into runtime_idle_turns values($1,'native_turn',true)", [ids[0]]);
  await admitAccountCapacity(sql, account, ids[1]!);
  await database().query("delete from account_agent_reservations where sandbox_id=$1", [ids[1]]);
  await admitAccountCapacity(sql, account, ids[0]!);
  await database().query("update sandboxes set status='running' where id=$1", [ids[0]]);
  await expect(admitAccountCapacity(sql, account, ids[1]!)).rejects.toThrow("1/1 agents working");
});

test("upstream admission counts existing OpenCode reservations only for managed accounts", async () => {
  await database().exec(`truncate sandboxes,account_agent_reservations,runtime_idle_turns,account_turn_queue;
    update credentials set kind='morph',max_agents=3,model_limits='{"morph-kimik31":1}'`);
  const admit = (id: string, model: string) =>
    database().transaction((tx) =>
      admitAccountCapacity({ query: (q, v) => tx.query(q, v) } as Sql, account, id, model),
    );
  try {
    await admit(ids[0]!, "armada/morph-kimik31");
    await expect(admit(ids[1]!, "morph-kimik31")).rejects.toThrow("1/1 agents working");
    await database().exec("update credentials set kind='opencode'");
    await admit(ids[1]!, "morph-kimik31");
  } finally {
    await database().exec("update credentials set kind='codex_auth'");
  }
});

test("model admission shares account locking but enforces each model independently", async () => {
  await database().exec(
    'truncate sandboxes,account_agent_reservations,runtime_idle_turns,account_turn_queue; update credentials set max_agents=3,model_limits=\'{"armada/morph-kimik31":1,"deepseek":2}\'',
  );
  const admit = (id: string, model: string) =>
    database().transaction((tx) =>
      admitAccountCapacity({ query: (q, v) => tx.query(q, v) } as Sql, account, id, model),
    );
  const outcomes = await Promise.allSettled([
    admit(ids[0]!, "armada/morph-kimik31"),
    admit(ids[1]!, "armada/morph-kimik31"),
  ]);
  expect(outcomes.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
  await admit(ids[1]!, "deepseek");
  await admit(ids[2]!, "deepseek");
  await expect(admit("20000000-0000-4000-8000-000000000004", "other")).rejects.toThrow("3/3 agents working");
  await database().query("delete from account_agent_reservations where sandbox_id=$1", [ids[0]]);
  await admit(ids[0]!, "armada/morph-kimik31");
  await database().exec("update credentials set max_agents=null");
  await expect(admit("20000000-0000-4000-8000-000000000004", "armada/morph-kimik31")).rejects.toThrow(
    "1/1 agents working",
  );
});

test("new launch admission refuses an exhausted revision until its reset", async () => {
  const resetsAt = "2027-01-01T14:00:00.000Z";
  const reset = Date.parse(resetsAt);
  const binding = { credentialId: account, credentialVersion: 2 };
  const admit = (now: number) =>
    database().transaction((tx) =>
      admitLaunchAccount({ query: (q, v) => tx.query(q, v) } as Sql, binding, ids[0]!, undefined, () => now),
    );

  await database().exec("truncate sandboxes,account_agent_reservations");
  await database().query("insert into account_exhaustion values($1,2,$2)", [account, resetsAt]);
  await expect(admit(reset - 1)).rejects.toThrow(`Account Shared account is exhausted until ${resetsAt}.`);
  expect((await database().query("select sandbox_id from account_agent_reservations")).rows).toEqual([]);
  await admit(reset);
  expect((await database().query("select sandbox_id from account_agent_reservations")).rows).toEqual([
    { sandbox_id: ids[0] },
  ]);
  await database().query("delete from account_agent_reservations where sandbox_id=$1", [ids[0]]);
  await database().query("update account_exhaustion set account_version=1 where account_id=$1", [account]);
  await expect(admit(reset - 1)).resolves.toBeUndefined();
});

test("new launch admission blocks at <= 10% quota unless forced, while existing sandbox capacity is never blocked", async () => {
  const nowIso = "2027-01-01T12:00:00.000Z";
  const now = Date.parse(nowIso);
  const futureReset = "2027-01-01T14:00:00.000Z";
  const pastReset = "2027-01-01T11:00:00.000Z";
  const binding = { credentialId: account, credentialVersion: 2 };
  const setQuota = (usedPercent: number, resetsAt = futureReset, extra: Record<string, unknown> = {}, version = 2) => {
    const payload = {
      ...extra,
      windows: [{ id: "five_hour", label: "5h limit", kind: "five_hour", usedPercent, resetsAt }],
    };
    return database().query(
      `insert into account_quota(account_id,account_version,source,observed_at,event_at,payload)
       values($1,$2,'claude_rate_limit',$3,$4,$5::jsonb) on conflict(account_id) do update set account_version=$2,payload=$5::jsonb`,
      [account, version, nowIso, now, JSON.stringify(payload)],
    );
  };
  const clear = () => database().query("delete from account_agent_reservations");
  const txSql = (tx: { query: Sql["query"] }) => ({ query: (q, v) => tx.query(q, v) }) as Sql;
  const admitNew = (force = false) =>
    database().transaction((tx) =>
      admitLaunchAccount(txSql(tx), binding, ids[0]!, undefined, () => now, undefined, force),
    );
  const checkStarting = (force = false) =>
    database().transaction((tx) =>
      lockAndCheckStartingLaunchAccount(txSql(tx), binding, ids[0]!, "gpt-5.4", undefined, () => now, force),
    );

  await database().exec("truncate sandboxes,account_agent_reservations,account_exhaustion,account_quota");
  await database().query("update credentials set max_agents=2,model_limits='{}'::jsonb where id=$1", [account]);

  await setQuota(89.9);
  await expect(admitNew()).resolves.toBeUndefined();
  await expect(checkStarting()).resolves.toBe("codex_auth");
  await clear();

  for (const usedPercent of [90, 97]) {
    await setQuota(usedPercent);
    await expect(admitNew()).rejects.toMatchObject({
      code: "account_low_quota",
      message: expect.stringContaining(`${usedPercent}% used`),
    });
    await expect(checkStarting()).rejects.toMatchObject({
      code: "account_low_quota",
      message: expect.stringContaining("--force"),
    });
    expect((await database().query("select sandbox_id from account_agent_reservations")).rows).toEqual([]);
  }

  await expect(admitAccountCapacity(sql, account, ids[1]!)).resolves.toBeUndefined();
  await clear();
  await expect(admitNew(true)).resolves.toBeUndefined();
  await expect(checkStarting(true)).resolves.toBe("codex_auth");
  await clear();

  for (const [used, reset, extra, version] of [
    [98, pastReset, {}, 2],
    [99, futureReset, { unavailable: true }, 2],
    [99, futureReset, {}, 1],
  ] as const) {
    await setQuota(used, reset, extra, version);
    await expect(admitNew()).resolves.toBeUndefined();
    await clear();
  }
});

import { expect, test } from "bun:test";
import type { AgentEvent, Sql } from "@armada/core";
import type { AccountQuotaPayload, AccountQuotaSnapshot, AccountQuotaSource } from "@armada/core/model-quota";
import { createSqlVaultStore, encryptSecret } from "@armada/core/server";
import { recordAccountQuota } from "../src/account-quota.ts";
import { createSqlCredentialList } from "../src/credential-list-sql.ts";
import { createModelUsageApi, isPrivateModelEvent, publicLogEvents } from "../src/model-usage.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { sqlOver } from "../src/sql.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY, fakeBoat } from "./support.ts";

const database = rowOnlyDatabase();
const T0 = Date.parse("2026-12-03T12:00:00.000Z");
type Db = Awaited<ReturnType<typeof database>>["db"];

const noScan = async () => {
  throw Error("unexpected_provider_scan");
};
const windowsOf = (windows: { id: string; usedPercent: number | null }[]) =>
  windows.map((w) => `${w.id}:${w.usedPercent}`);
const callerFor = (p: { owner: string; org: string }) => ({
  userId: p.owner,
  orgs: [{ orgId: p.org, role: "admin" as const }],
  via: "supabase" as const,
});
const otherEvent = (id: string, at: number, type: string, data: Record<string, unknown>) =>
  ({ id, at, kind: "other", type, data }) satisfies AgentEvent;
const rlEvent = (id: string, at: number, rate_limit_info: Record<string, unknown>) =>
  otherEvent(id, at, "rate_limit_event", { rate_limit_info });

const seedAccount = async (db: Db, owner: string, kind: "claude_oauth" | "codex_auth" | "antigravity", name: string) =>
  (
    await db.query<{ id: string; version: number }>(
      "insert into credentials(scope,owner_id,kind,name,value_enc) values('user',$1,$2,$3,$4) returning id,version",
      [owner, kind, name, await encryptSecret(`fixture-${name}`, ENCRYPTION_KEY)],
    )
  ).rows[0]!;

async function seedSandbox(
  db: Db,
  p: { org: string; owner: string },
  harness: "claude" | "codex" | "antigravity",
  account: { id: string; version: number },
  docker = false,
) {
  const id = crypto.randomUUID();
  if (docker) {
    const hostId = crypto.randomUUID();
    const installId = crypto.randomUUID();
    const zero = "0".repeat(64);
    await db.query(
      "insert into docker_hosts(id,org_id,owner_id,name,installation_id,hash,daemon_protocol,registration_expires_at) values($1,$2,$3,'q',$4,$5,1,now())",
      [hostId, p.org, p.owner, installId, zero],
    );
    await db.query(
      "insert into sandboxes(id,org_id,owner_id,provider_sandbox_id,provider,harness,status,boat_runtime,docker_host_id,docker_installation_id,docker_generation,docker_image,credential_id,credential_version) values($1,$2,$3,$4,'docker',$5,'ready',false,$6,$7,$7,$8,$9,$10)",
      [
        id,
        p.org,
        p.owner,
        `armada-${installId}-${hostId}-${id}-${installId}`,
        harness,
        hostId,
        installId,
        `sha256:${zero}`,
        account.id,
        account.version,
      ],
    );
    return id;
  }
  const goldenId = (await db.query<{ id: string }>("select id from goldens where org_id=$1 limit 1", [p.org])).rows[0]!
    .id;
  await db.query(
    "insert into sandboxes(id,org_id,owner_id,golden_id,provider,boat_id,harness,status,credential_id,credential_version,boat_runtime) values($1,$2,$3,$4,'boat',$5,$6,'ready',$7,$8,$9)",
    [
      id,
      p.org,
      p.owner,
      goldenId,
      `sb-${id.slice(0, 8)}`,
      harness,
      account.id,
      account.version,
      harness !== "antigravity",
    ],
  );
  return id;
}

const quotaRow = (db: Db, accountId: string) =>
  db
    .query<{ account_version: number; source: AccountQuotaSource; event_at: string; payload: AccountQuotaPayload }>(
      "select account_version,source,event_at::text as event_at,payload from public.account_quota where account_id=$1",
      [accountId],
    )
    .then((r) => r.rows[0]);

test("recordAccountQuota executes zero SQL when no quota events are present", async () => {
  let queries = 0;
  const sql = {
    query: async () => {
      queries++;
      return { rows: [] };
    },
  } as unknown as Sql;
  await recordAccountQuota(sql, crypto.randomUUID(), [
    { id: "m1", at: T0, kind: "message", text: "hello", partial: false, tools: [] },
    otherEvent("o1", T0 + 1, "system", { subtype: "init" }),
  ]);
  expect(queries).toBe(0);
});

test("runtime event ingestion merges Claude rate_limit_event windows and survives sandbox deletion", async () => {
  const { db, people } = await database();
  const account = await seedAccount(db, people.owner, "claude_oauth", "Claude Pro");
  const sandboxId = await seedSandbox(db, people, "claude", account);
  const sql = sqlOver({
    unsafe: async (q, v) => (await db.query(q, v)).rows,
    begin: (work) => db.transaction((tx) => work({ unsafe: async (q, v) => (await tx.query(q, v)).rows })),
  });
  const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
  const enrolled = await authority.enrol(
    (await authority.issue({ ownerId: people.owner, sandboxId, configuration: {} })).enrolmentToken,
  );
  const { route } = createRuntimeEvents(authority, ENCRYPTION_KEY);
  const post = (sequence: number, event: AgentEvent) =>
    route(
      new Request("https://armada.example/api/runtime/events", {
        method: "POST",
        headers: { authorization: `Bearer ${enrolled.runtimeToken}`, "x-armada-runtime-epoch": enrolled.epoch },
        body: JSON.stringify({ sandboxId, generation: enrolled.epoch, events: [{ sequence, event }] }),
      }),
    );

  const e1 = rlEvent("rl-5h", T0, {
    rateLimitType: "five_hour",
    status: "allowed",
    utilization: 0.42,
    resetsAt: Math.floor((T0 + 3_600_000) / 1000),
  });
  const e2 = rlEvent("rl-7d", T0 + 5_000, {
    rateLimitType: "seven_day",
    status: "allowed_warning",
    utilization: 0.78,
    overageEnabled: true,
  });
  expect([(await post(1, e1))?.status, (await post(2, e2))?.status]).toEqual([200, 200]);

  const persisted = await quotaRow(db, account.id);
  expect([
    persisted?.account_version,
    persisted?.source,
    Number(persisted?.event_at),
    persisted?.payload.extraUsage,
  ]).toEqual([account.version, "claude_rate_limit", T0 + 5_000, undefined]);
  expect(persisted?.payload.windows.map((w) => `${w.id}:${w.usedPercent}:${w.severity}`)).toEqual([
    "five_hour:42:normal",
    "seven_day:78:warning",
  ]);

  await db.query("update sandboxes set deleted_at=now(), status='deleted' where id=$1", [sandboxId]);
  let nowMs = T0 + 10_000;
  const api = createModelUsageApi(db, () => new Date(nowMs));
  const fresh = await api.read(callerFor(people), account.id, undefined, noScan);
  expect([fresh.status, fresh.observedAt, windowsOf(fresh.windows)]).toEqual([
    "fresh",
    new Date(T0 + 5_000).toISOString(),
    ["five_hour:42", "seven_day:78"],
  ]);
  nowMs = T0 + 70_000;
  expect((await api.read(callerFor(people), account.id, undefined, noScan)).status).toBe("stale");
});

test("Codex live and persisted snapshots agree across full reads and sparse updates", async () => {
  const { db, people } = await database();
  const account = await seedAccount(db, people.owner, "codex_auth", "Codex Plus");
  const sandboxId = await seedSandbox(db, people, "codex", account);
  const caller = callerFor(people);
  let now = T0;
  const api = createModelUsageApi(db, () => new Date(now));
  const live = (event: AgentEvent) => {
    now = event.at;
    return api.read(caller, account.id, sandboxId, async () => ({
      provider: { events: async () => ({ hasMore: false, events: [event] }) },
      providerSandboxId: "native",
    }));
  };
  const compareSnapshot = async (event: AgentEvent) => {
    const usage = await live(event);
    const row = await quotaRow(db, account.id);
    if (!row) throw Error("expected persisted Codex quota");
    expect(row).toMatchObject({
      account_version: account.version,
      source: "codex_rate_limits",
      event_at: String(event.at),
    });
    expect(usage).toEqual({
      ...row.payload,
      accountId: account.id,
      version: account.version,
      status: "fresh",
      observedAt: new Date(event.at).toISOString(),
    });
    expect(await api.read(caller, account.id, undefined, noScan)).toEqual(usage);
    return { row, usage };
  };

  const missing = otherEvent("missing", T0, "account/rateLimits/updated", {});
  await recordAccountQuota(db, sandboxId, [missing]);
  expect(await live(missing)).toMatchObject({ status: "unavailable", observedAt: null, windows: [] });
  expect(await quotaRow(db, account.id)).toBeUndefined();

  const full = otherEvent("codex-read", T0 + 16_000, "account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 20, resetsAt: Math.floor((T0 + 3_600_000) / 1000) },
      secondary: { usedPercent: 45, resetsAt: null },
      credits: { hasCredits: true, unlimited: false, balance: "12.50" },
    },
    rateLimitsByLimitId: { review: { primary: { usedPercent: 10, resetsAt: null } } },
  });
  await recordAccountQuota(db, sandboxId, [full]);
  const first = await compareSnapshot(full);
  expect(windowsOf(first.usage.windows)).toEqual(["primary:20", "secondary:45", "review:primary:10"]);

  const malformed = otherEvent("codex-bad", T0 + 32_000, "account/rateLimits/updated", {
    rateLimitsByLimitId: { "": { primary: { usedPercent: 99, resetsAt: null } } },
  });
  await recordAccountQuota(db, sandboxId, [malformed]);
  expect(await live(malformed)).toEqual({ ...first.usage, status: "error" });
  expect(await quotaRow(db, account.id)).toEqual(first.row);

  const sparse = otherEvent("codex-sparse", T0 + 48_000, "account/rateLimits/updated", {
    rateLimits: { limitId: "codex", primary: { usedPercent: 35, resetsAt: null }, credits: null },
  });
  await recordAccountQuota(db, sandboxId, [malformed, sparse]);
  const { row, usage } = await compareSnapshot(sparse);
  expect(row.payload.credits?.balance).toBe("12.50");
  expect(row.payload.creditsObservedAt).toBe(new Date(full.at).toISOString());
  expect(windowsOf(row.payload.windows)).toEqual(["primary:35", "secondary:45", "review:primary:10"]);

  const empty = otherEvent("empty", T0 + 64_000, "account/rateLimits/updated", { rateLimits: { limitId: "codex" } });
  await recordAccountQuota(db, sandboxId, [empty]);
  expect(await live(empty)).toEqual(usage);
  expect(await quotaRow(db, account.id)).toEqual(row);
});

test("Antigravity quota persists model buckets, stays private in logs, and serves Docker sandboxes without golden", async () => {
  const { db, people } = await database();
  const account = await seedAccount(db, people.owner, "antigravity", "Antigravity");
  const dockerSandboxId = await seedSandbox(db, people, "antigravity", account, true);
  const agEvent = otherEvent("ag-1", T0, "antigravity/quota", {
    buckets: [
      {
        modelId: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        remainingFraction: 0.72,
        resetTime: "2026-12-04T00:00:00.000Z",
      },
      { modelId: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", remainingFraction: 0.15 },
    ],
  });
  expect([isPrivateModelEvent(agEvent), publicLogEvents([agEvent])]).toEqual([true, []]);
  await recordAccountQuota(db, dockerSandboxId, [agEvent]);

  const row = await quotaRow(db, account.id);
  const expected = ["primary:28"];
  expect([row?.source, windowsOf(row?.payload.windows ?? [])]).toEqual(["antigravity_quota", expected]);
  const usage = await createModelUsageApi(db, () => new Date(T0 + 5_000)).read(
    callerFor(people),
    account.id,
    undefined,
    noScan,
  );
  expect([usage.status, windowsOf(usage.windows)]).toEqual(["fresh", expected]);
});

test("out-of-order older event_at cannot overwrite newer snapshot, version bump invalidates quota, and pinned sandboxId scans live", async () => {
  const { db, people } = await database();
  const account = await seedAccount(db, people.owner, "claude_oauth", "Claude Versioned");
  const sandboxId = await seedSandbox(db, people, "claude", account);
  await recordAccountQuota(db, sandboxId, [
    rlEvent("newer", T0 + 10_000, { rateLimitType: "five_hour", status: "allowed", utilization: 0.6 }),
  ]);
  await recordAccountQuota(db, sandboxId, [
    rlEvent("older", T0 + 5_000, { rateLimitType: "five_hour", status: "allowed", utilization: 0.1 }),
  ]);
  const kept = await quotaRow(db, account.id);
  expect([Number(kept?.event_at), kept?.payload.windows[0]?.usedPercent]).toEqual([T0 + 10_000, 60]);

  const api = createModelUsageApi(db, () => new Date(T0 + 15_000));
  const provider = fakeBoat().provider;
  provider.events = async () => ({
    hasMore: false,
    events: [rlEvent("rl-live", T0, { rateLimitType: "five_hour", status: "allowed", utilization: 0.33 })],
  });
  const live = await api.read(callerFor(people), account.id, sandboxId, async () => ({
    provider,
    providerSandboxId: "native",
  }));
  expect(windowsOf(live.windows)).toEqual(["five_hour:33"]);

  const list = createSqlCredentialList(db, createSqlVaultStore(db));
  const listedQuota = async () =>
    ((await list(people.owner, people.org)).user.find((r) => r.id === account.id) as { quota?: AccountQuotaSnapshot })
      ?.quota;
  expect(await listedQuota()).toMatchObject({
    source: "claude_rate_limit",
    observedAt: new Date(T0 + 10_000).toISOString(),
    windows: [{ id: "five_hour", usedPercent: 60 }],
  });

  await db.query("update credentials set value_enc=$2 where id=$1", [
    account.id,
    await encryptSecret("rotated-secret", ENCRYPTION_KEY),
  ]);
  expect(await listedQuota()).toBeUndefined();
  expect(await api.read(callerFor(people), account.id, undefined, noScan)).toMatchObject({
    accountId: account.id,
    version: 2,
    status: "unavailable",
    observedAt: null,
    windows: [],
  });
});

import { expect, test } from "bun:test";
import type { AgentEvent } from "@armada/core";
import type { AccountQuotaPayload, AccountQuotaSource } from "@armada/core/model-quota";
import { encryptSecret, prepareGoldenLaunch } from "@armada/core/server";
import { ZAI_ENDPOINTS } from "@armada/core/zai-coding-plan";
import { admitLaunchAccount } from "../src/account-capacity.ts";
import { recordAccountQuotaSnapshot } from "../src/account-quota.ts";
import { resolveDockerLaunchAccount } from "../src/docker-launch-account.ts";
import { exposedSecrets, launchCredentials } from "../src/launch-credentials.ts";
import { createModelUsageApi } from "../src/model-usage.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { createSandboxBillingAccount } from "../src/sandbox-billing-account.ts";
import { sqlOver } from "../src/sql.ts";
import { fetchZaiQuota } from "../src/zai-quota.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY, fakeBoat } from "./support.ts";

const database = rowOnlyDatabase();
const T0 = Date.parse("2026-12-04T12:00:00.000Z");
const R5 = T0 + 10_800_000;
const R7 = T0 + 432_000_000;
const noScan = async () => {
  throw Error("unexpected_provider_scan");
};
const zaiJson = (h5: number, d7: number) => ({
  code: 200,
  success: true,
  data: {
    limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: h5, nextResetTime: R5 },
      { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: d7, nextResetTime: R7 },
    ],
  },
});
const mkFetch = (fn: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  ((input: string | URL | Request, init?: RequestInit) => Promise.resolve(fn(String(input), init))) as typeof fetch;
const win = (w: { id: string; usedPercent: number | null }[]) => w.map((x) => `${x.id}:${x.usedPercent}`);

test("fetchZaiQuota sends bearer request with redirect error and fails open on 500 or timeout", async () => {
  let seen: unknown;
  const ok = mkFetch((url, init) => {
    const h = new Headers(init?.headers);
    seen = [url, h.get("authorization"), h.get("accept"), init?.redirect, init?.signal instanceof AbortSignal];
    return Response.json(zaiJson(28, 64));
  });
  const payload = await fetchZaiQuota("zai_fixture_key", { fetch: ok, now: () => T0 });
  expect(seen).toEqual([ZAI_ENDPOINTS.quotaUrl, "Bearer zai_fixture_key", "application/json", "error", true]);
  expect(payload?.windows.map((w) => `${w.id}:${w.usedPercent}:${w.resetsAt}`)).toEqual([
    `five_hour:28:${new Date(R5).toISOString()}`,
    `seven_day:64:${new Date(R7).toISOString()}`,
  ]);
  const fail500 = mkFetch(() => new Response("err", { status: 500 }));
  const failTimeout = mkFetch(() => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
  expect(await fetchZaiQuota("zai_fixture_key", { fetch: fail500 })).toBeNull();
  expect(await fetchZaiQuota("zai_fixture_key", { fetch: failTimeout })).toBeNull();
});

test("Z.ai quota polling, post-turn refresh, low-quota guard, redaction, billing, and model validation", async () => {
  const { db, people } = await database();
  const zaiVal = JSON.stringify({ apiKey: "zai_secret_98765", models: ["glm-5", "glm-4.5-air"] });
  const enc = await encryptSecret(zaiVal, ENCRYPTION_KEY);
  const qAcc =
    "insert into credentials(scope,owner_id,kind,name,value_enc) values('user',$1,'zai','Z.ai',$2) returning id,version";
  const acc = (await db.query<{ id: string; version: number }>(qAcc, [people.owner, enc])).rows[0]!;
  const qG = "select id,name from goldens where org_id=$1 limit 1";
  const golden = (await db.query<{ id: string; name: string }>(qG, [people.org])).rows[0]!;
  const sbId = crypto.randomUUID();
  const qSb =
    "insert into sandboxes(id,org_id,owner_id,golden_id,provider,boat_id,harness,status,credential_id,credential_version,boat_runtime) values($1,$2,$3,$4,'boat',$5,'claude','ready',$6,$7,true)";
  await db.query(qSb, [sbId, people.org, people.owner, golden.id, `sb-${sbId.slice(0, 8)}`, acc.id, acc.version]);
  const caller = {
    userId: people.owner,
    orgs: [{ orgId: people.org, role: "admin" as const }],
    via: "supabase" as const,
  };
  let nowMs = T0;
  let calls = 0;
  let mode: "ok" | "high" | "500" | "timeout" = "ok";
  const fetcher = mkFetch(() => {
    calls++;
    if (mode === "500") return new Response("boom", { status: 500 });
    if (mode === "timeout") return Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    return Response.json(mode === "high" ? zaiJson(92, 40) : zaiJson(35, 50));
  });
  const opts = { encryptionKey: ENCRYPTION_KEY, fetch: fetcher };
  const api = createModelUsageApi(
    db,
    () => new Date(nowMs),
    () => AbortSignal.timeout(5000),
    opts,
  );
  const readUsage = () => api.read(caller, acc.id, undefined, noScan);
  const first = await readUsage();
  expect([first.status, calls, win(first.windows)]).toEqual(["fresh", 1, ["five_hour:35", "seven_day:50"]]);
  const qQuota = "select source,payload from public.account_quota where account_id=$1";
  const readRow = () => db.query<{ source: AccountQuotaSource; payload: AccountQuotaPayload }>(qQuota, [acc.id]);
  const stored = (await readRow()).rows[0];
  expect([stored?.source, win(stored?.payload.windows ?? [])]).toEqual(["zai_quota", ["five_hour:35", "seven_day:50"]]);
  nowMs = T0 + 30_000;
  expect([(await readUsage()).status, calls]).toEqual(["fresh", 1]);
  nowMs = T0 + 61_000;
  mode = "500";
  const stale = await readUsage();
  expect([stale.status, calls, win(stale.windows)]).toEqual(["stale", 2, ["five_hour:35", "seven_day:50"]]);
  mode = "timeout";
  expect((await readUsage()).status).toBe("stale");
  mode = "high";
  const refreshed = await readUsage();
  expect([refreshed.status, calls, refreshed.windows[0]?.usedPercent]).toEqual(["fresh", 4, 92]);
  const old = { windows: [{ id: "five_hour", label: "5h limit", kind: "five_hour", usedPercent: 10, resetsAt: null }] };
  const snap = {
    ...acc,
    source: "zai_quota" as const,
    observedAt: new Date(T0).toISOString(),
    eventAt: T0,
    payload: old,
  };
  await recordAccountQuotaSnapshot(db, snap);
  const binding = { credentialId: acc.id, credentialVersion: acc.version };
  const admit = (f = false) => admitLaunchAccount(db, binding, crypto.randomUUID(), "glm-5", () => nowMs, undefined, f);
  await expect(admit()).rejects.toMatchObject({ code: "account_low_quota" });
  await expect(admit(true)).resolves.toBeUndefined();

  const sql = sqlOver({
    unsafe: async (q, v) => (await db.query(q, v)).rows,
    begin: (work) => db.transaction((tx) => work({ unsafe: async (q, v) => (await tx.query(q, v)).rows })),
  });
  const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
  const { enrolmentToken } = await authority.issue({ ownerId: people.owner, sandboxId: sbId, configuration: {} });
  const enrolled = await authority.enrol(enrolmentToken);
  const refreshes: Promise<void>[] = [];
  let rtCalls = 0;
  const rtFetch = mkFetch(() => {
    rtCalls++;
    return Response.json(zaiJson(15, 91));
  });
  const rtOpts = { now: () => nowMs, fetch: rtFetch, onQuotaRefresh: (w: Promise<void>) => refreshes.push(w) };
  const { append } = createRuntimeEvents(authority, ENCRYPTION_KEY, undefined, rtOpts);
  const settle = (sequence: number, id: string) => {
    const event = { id, at: nowMs, kind: "prompt", promptId: id, text: "hi", status: "finished" } satisfies AgentEvent;
    const body = { sandboxId: sbId, generation: enrolled.epoch, events: [{ sequence, event }] };
    return append(enrolled.runtimeToken, enrolled.epoch, body);
  };
  nowMs += 5_000;
  await settle(1, "p1");
  await Promise.all(refreshes.splice(0));
  nowMs += 10_000;
  await settle(2, "p2");
  expect([rtCalls, refreshes.length]).toEqual([1, 0]);
  nowMs += 25_000;
  await settle(3, "p3");
  await Promise.all(refreshes.splice(0));
  expect([rtCalls, win((await readRow()).rows[0]?.payload.windows ?? [])]).toEqual([
    2,
    ["five_hour:15", "seven_day:91"],
  ]);
  await expect(admit()).rejects.toMatchObject({ code: "account_low_quota" });
  expect((await createSandboxBillingAccount(db)(caller, sbId))?.billing).toBe("subscription");

  const row = [{ id: acc.id, kind: "zai" as const, version: 1, valueEnc: enc }];
  const reader = { credentials: async (s: "user" | "org") => (s === "user" ? row : []), orgBoatKey: async () => null };
  const actor = { userId: people.owner, orgId: people.org, role: "admin" as const };
  expect(await exposedSecrets(reader, ENCRYPTION_KEY, actor)).toEqual([zaiVal, "zai_secret_98765"]);
  const creds = launchCredentials(reader, ENCRYPTION_KEY);
  const err = { code: "invalid_request", message: "Choose a Z.ai Coding Plan model configured on this account." };
  const dReq = { harness: "opencode" as const, credentialId: acc.id, credentialVersion: 1 };
  const dBad = { ...dReq, harness: "claude" as const };
  expect((await resolveDockerLaunchAccount(creds, actor, dReq, { model: "glm-5" })).modelChoice?.model).toBe(
    "armada/glm-5",
  );
  await expect(resolveDockerLaunchAccount(creds, actor, dBad, { model: "bad" })).rejects.toMatchObject(err);
  const gRec = {
    ...golden,
    orgId: people.org,
    ownerId: people.owner,
    provider: "boat" as const,
    visibility: "org" as const,
    config: { repos: [], init: [] },
    providerSnapshotId: "snap-1",
    createdAt: new Date(T0),
  };
  const goldens = { findByName: async () => [gRec] } as never;
  const stores = { goldens, sandboxes: { recordSkills: async () => {} }, credentials: creds };
  const launch = (harness: "opencode" | "claude", model: string) => {
    const req = { golden: golden.name, harness, credentialId: acc.id, model };
    return prepareGoldenLaunch(fakeBoat().provider, stores, actor, req);
  };
  expect((await launch("opencode", "glm-4.5-air")).choice.model).toBe("armada/glm-4.5-air");
  await expect(launch("claude", "bad")).rejects.toMatchObject(err);
});

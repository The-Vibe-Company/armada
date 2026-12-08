import { expect, test } from "bun:test";
import { createMemoryAuthStore } from "@armada/auth";
import { createSqlVaultStore, encryptSecret, type Sql } from "@armada/core/server";
import type { PGlite } from "@electric-sql/pglite";
import { createAccountBorrows } from "../src/account-borrows.ts";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { DEFAULT_ARMADA_MAIL_FROM as FROM, type ResendMailConfig, resendMailFromEnv } from "../src/resend-mail.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const getDb = useMigratedDatabase();
const SECRET = "placeholder-secret-never-leak";
const uid = () => crypto.randomUUID();
const [TL, TV, BR, BL, BD, BV] =
  "accounts/team-list,accounts/team-visibility,borrows/request,borrows/list,borrows/decide,borrows/revoke"
    .split(",")
    .map((s) => `creds/${s}`) as [string, string, string, string, string, string];

function client(
  db: PGlite,
  opts: { mail?: ResendMailConfig; fetchImpl?: typeof fetch; now?: () => Date; onQuery?: (sql: string) => void } = {},
) {
  const sql: Sql = {
    query: <T>(t: string, p?: unknown[]) => {
      opts.onQuery?.(t);
      return db.query<T>(t, p);
    },
    transaction: (fn) => db.transaction((tx) => fn({ query: <R>(t: string, p?: unknown[]) => tx.query<R>(t, p) })),
  };
  const [store, authStore] = [createSqlVaultStore(sql), createMemoryAuthStore()];
  const accountBorrows = createAccountBorrows({ sql, store, ...opts });
  return async (path: string, userId: string, body: Record<string, unknown>) => {
    const headers = { authorization: "Bearer a.b.c", "content-type": "application/json" };
    const req = new Request(`https://armada.test/api/v1/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const fetchUser = async () => Response.json({ id: userId });
    const supabase = { supabaseUrl: "https://project.supabase.co", anonKey: "a", fetch: fetchUser };
    const ctx = { store, authStore, accountBorrows, supabase } as unknown as ControlOptions;
    const res = await handleControlRequest(req, ctx);
    const text = await res!.text();
    return { status: res!.status, text, json: JSON.parse(text) as Record<string, any> };
  };
}

test("resendMailFromEnv validates optional Resend settings and defaults ARMADA_MAIL_FROM", () => {
  expect(resendMailFromEnv({})).toBeUndefined();
  const cfg = resendMailFromEnv({ RESEND_API_KEY: "resend-placeholder" });
  expect(cfg).toEqual({ apiKey: "resend-placeholder", from: FROM, dashboardUrl: "https://armada.thevibecompany.co" });
  expect(() => resendMailFromEnv({ RESEND_API_KEY: "k", ARMADA_DASHBOARD_URL: "http://evil.invalid" })).toThrow();
  expect(() => resendMailFromEnv({ RESEND_API_KEY: "k", ARMADA_MAIL_FROM: "a@b.com\r\nBcc: x@y.com" })).toThrow();
});

test("team visibility and credit borrow API enforce scoping, Resend escaping, snapshots, authz, conflicts, and expiry", async () => {
  const db = getDb();
  const [orgA, orgB, alice, bob, carol] = [uid(), uid(), uid(), uid(), uid()];
  const uSql =
    "insert into auth.users(id,email,email_confirmed_at) values($1,'alice@example.invalid',now()),($2,'bob@example.invalid',now()),($3,'carol@example.invalid',now())";
  const mSql = "insert into public.members(org_id,user_id,role) values($1,$3,'admin'),($1,$4,'member'),($2,$5,'admin')";
  const cSql =
    "insert into public.credentials(scope,owner_id,kind,name,value_enc,share_quota_with_org) values('user',$1,'claude_oauth','Alice <Pro>',$4,true),('user',$1,'codex_auth','Hidden',$4,false),('user',$1,'anthropic','Key',$4,true),('user',$2,'zai','Bob Zai',$4,true),('user',$3,'claude_oauth','Carol',$4,true) returning id";
  const qSql = `insert into public.account_quota(account_id,account_version,source,observed_at,event_at,payload) values($1,1,'claude_rate_limit','2030-01-01T11:00:00.000Z',1893495600000,'{"windows":[{"id":"seven_day","label":"7d limit","kind":"seven_day","usedPercent":42.5,"resetsAt":"2030-01-05T00:00:00.000Z"}]}'::jsonb)`;
  await db.query(uSql, [alice, bob, carol]);
  await db.query("insert into public.orgs(id,name) values($1,'TeamA'),($2,'TeamB')", [orgA, orgB]);
  await db.query(mSql, [orgA, orgB, alice, bob, carol]);
  const enc = await encryptSecret(SECRET, ENCRYPTION_KEY);
  const rows = (await db.query<{ id: string }>(cSql, [alice, bob, carol, enc])).rows;
  const [c1, cHid, , bobZai, cOth] = rows.map((r) => r.id) as [string, string, string, string, string];
  await db.query(qSql, [c1]);

  let now = new Date("2030-01-01T12:00:00.000Z");
  const mail: ResendMailConfig = { apiKey: "resend-placeholder", from: FROM, dashboardUrl: "https://armada.example" };
  const sent: { url: string; init: RequestInit | undefined; body: Record<string, any> }[] = [];
  const okFetch = (async (u: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(u), init, body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ id: "email-1" });
  }) as unknown as typeof fetch;
  const call = client(db, { mail, fetchImpl: okFetch, now: () => now });

  const team = await call(TL, bob, { org: orgA });
  const sub = team.json.subscriptions[0];
  expect([team.status, team.json.subscriptions.length]).toEqual([200, 1]);
  expect(team.text.includes(SECRET) || team.text.includes("value_enc")).toBe(false);
  expect([sub.accountId, sub.ownerEmail, sub.quota.windows[0].usedPercent]).toEqual([
    c1,
    "alice@example.invalid",
    42.5,
  ]);

  for (const [p, u, b, s] of [
    [TV, bob, { accountId: c1, shareQuotaWithOrg: false }, 404],
    [TV, alice, { accountId: c1, shareQuotaWithOrg: false }, 200],
    [BR, alice, { org: orgA, accountId: c1, requestedPercent: 10 }, 400],
    [BR, bob, { org: orgA, accountId: cHid, requestedPercent: 10 }, 404],
    [BR, bob, { org: orgA, accountId: cOth, requestedPercent: 10 }, 404],
  ] as const)
    expect((await call(p, u, b)).status).toBe(s);
  expect((await call(TL, bob, { org: orgA })).json.subscriptions).toHaveLength(0);
  expect((await call(TV, alice, { accountId: c1, shareQuotaWithOrg: true })).status).toBe(200);

  const note = '<script>alert("xss")</script>';
  const req = await call(BR, bob, { org: orgA, accountId: c1, requestedPercent: 20, note });
  const id = req.json.request.id as string;
  const html = String(sent[0]?.body.html);
  const link = `https://armada.example/harness?creditRequest=${id}`;
  expect([req.status, req.json.reviewPath, req.json.request.mailDelivery]).toEqual([
    200,
    `/harness?creditRequest=${id}`,
    "sent",
  ]);
  expect([sent.length, sent[0]?.url, sent[0]?.init?.redirect]).toEqual([1, "https://api.resend.com/emails", "error"]);
  expect([html.includes("<script>"), html.includes("&lt;script&gt;")]).toEqual([false, true]);
  expect([html.includes("&lt;Pro&gt;"), html.includes(link)]).toEqual([true, true]);

  for (const [p, u, b, s] of [
    [BR, bob, { org: orgA, accountId: c1, requestedPercent: 15 }, 409],
    [BD, bob, { requestId: id, decision: "approve" }, 403],
    [BV, carol, { requestId: id }, 403],
  ] as const)
    expect((await call(p, u, b)).status).toBe(s);

  const app = (await call(BD, alice, { requestId: id, decision: "approve", grantedPercent: 15 })).json.request;
  expect([app.status, app.grantedPercent, app.remainingPercent]).toEqual(["approved", 15, 15]);
  expect([app.baselineUsedPercent, app.lastObservedUsedPercent, app.expiresAt]).toEqual([
    42.5,
    42.5,
    "2030-01-05T00:00:00.000Z",
  ]);
  expect((await call(TL, bob, { org: orgA })).json.subscriptions[0].activeGrant.id).toBe(id);
  expect((await call(BV, bob, { requestId: id })).status).toBe(403);
  const inc = (await call(BL, alice, { org: orgA })).json.incoming.length;
  const out = (await call(BL, bob, { org: orgA })).json.outgoing.length;
  const rev = (await call(BV, alice, { requestId: id })).json.request;
  expect([inc, out, rev.status, rev.remainingPercent, rev.revokedAt !== null]).toEqual([1, 1, "revoked", 0, true]);

  const toWithdraw = await call(BR, bob, { org: orgA, accountId: c1, requestedPercent: 10 });
  const wId = toWithdraw.json.request.id as string;
  expect((await call(TL, bob, { org: orgA })).json.subscriptions[0].pendingRequest.id).toBe(wId);
  const withdrawn = await call(BV, bob, { requestId: wId });
  expect([
    withdrawn.status,
    withdrawn.json.request.status,
    withdrawn.json.request.grantedPercent,
    withdrawn.json.request.revokedAt !== null,
  ]).toEqual([200, "revoked", null, true]);
  expect((await call(BV, bob, { requestId: wId })).status).toBe(409);
  expect((await call(BD, alice, { requestId: wId, decision: "approve" })).status).toBe(409);
  expect((await call(TL, bob, { org: orgA })).json.subscriptions[0].pendingRequest).toBeNull();
  const reRequested = await call(BR, bob, { org: orgA, accountId: c1, requestedPercent: 12 });
  expect(reRequested.status).toBe(200);
  expect((await call(BV, alice, { requestId: reRequested.json.request.id })).status).toBe(200);

  const noMail = client(db, { now: () => now });
  const unconf = await noMail(BR, alice, { org: orgA, accountId: bobZai, requestedPercent: 25 });
  const dec = await noMail(BD, bob, { requestId: unconf.json.request.id, decision: "decline" });
  expect([unconf.status, unconf.json.request.mailDelivery, dec.json.request.status]).toEqual([
    200,
    "not_configured",
    "declined",
  ]);

  const requestBorrow = () => noMail(BR, alice, { org: orgA, accountId: bobZai, requestedPercent: 10 });
  const previous = await requestBorrow();
  const approve = (requestId: string) => noMail(BD, bob, { requestId, decision: "approve", expiresInHours: 1 });
  expect((await approve(previous.json.request.id)).status).toBe(200);
  const replacement = await requestBorrow();
  expect(replacement.status).toBe(200);
  now = new Date("2030-01-01T14:00:00.000Z");
  const expiredGrant = await noMail(BL, alice, { org: orgA, status: "expired" });
  expect(expiredGrant.json.outgoing).toMatchObject([{ id: previous.json.request.id, status: "expired" }]);
  expect(
    (await db.query("select status from account_credit_requests where id=$1", [previous.json.request.id])).rows,
  ).toEqual([{ status: "approved" }]);
  expect((await approve(replacement.json.request.id)).status).toBe(200);

  const failFetch = (async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
  const queries: string[] = [];
  const fail = client(db, { mail, fetchImpl: failFetch, now: () => now, onQuery: (sql) => queries.push(sql) });
  const failed = await fail(BR, alice, { org: orgA, accountId: bobZai, requestedPercent: 10 });
  now = new Date("2030-01-10T00:00:00.000Z");
  queries.length = 0;
  const expiredTeam = await fail(TL, alice, { org: orgA });
  expect(expiredTeam.json.subscriptions[0].pendingRequest).toBeNull();
  expect(queries).toHaveLength(4);
  expect(queries.every((sql) => sql.startsWith("select"))).toBe(true);
  queries.length = 0;
  const exp = await fail(BL, bob, { org: orgA, role: "incoming", status: "expired" });
  expect(queries).toHaveLength(3);
  expect(queries.every((sql) => sql.startsWith("select"))).toBe(true);
  expect([failed.status, failed.json.request.mailDelivery]).toEqual([200, "failed"]);
  expect(exp.json.incoming.some((r: { id: string }) => r.id === failed.json.request.id)).toBe(true);
  const persisted = await db.query("select status from account_credit_requests where id=$1", [failed.json.request.id]);
  expect(persisted.rows).toEqual([{ status: "pending" }]);
  const pending = await fail(BL, bob, { org: orgA, role: "incoming", status: "pending" });
  expect(pending.json.incoming).toEqual([]);
});

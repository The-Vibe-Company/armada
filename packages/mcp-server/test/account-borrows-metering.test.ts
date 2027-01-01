import { expect, test } from "bun:test";
import type { AgentEvent } from "@armada/core";
import { createSqlVaultStore, encryptSecret, resolveCredentials, type Sql } from "@armada/core/server";
import type { PGlite } from "@electric-sql/pglite";
import { createAccountBorrows } from "../src/account-borrows.ts";
import { admitLaunchAccount } from "../src/account-capacity.ts";
import { recordAccountQuota, recordAccountQuotaSnapshot } from "../src/account-quota.ts";
import { createSqlCredentialList } from "../src/credential-list-sql.ts";
import { createDockerSandboxService } from "../src/docker-sandbox-service.ts";
import { resumeDispatchAuthority } from "../src/jobs/resume-authority.ts";
import { lockRuntimeAccount } from "../src/runtime-account-admission.ts";
import { transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const getDb = useMigratedDatabase();
const SECRET = "borrow-secret-placeholder-never-leak";
const IMG = `sha256:${"a".repeat(64)}`;
const uid = () => crypto.randomUUID();
const txSql = (db: PGlite) =>
  ({
    query: <T>(t: string, p?: unknown[]) => db.query<T>(t, p),
    transaction: (fn) => db.transaction((tx) => fn({ query: <R>(t: string, p?: unknown[]) => tx.query<R>(t, p) })),
  }) satisfies Sql;
const rlEv = (id: string, at: number, utilization: number) =>
  ({
    id,
    at,
    kind: "other",
    type: "rate_limit_event",
    data: { rate_limit_info: { rateLimitType: "seven_day", status: "allowed", utilization } },
  }) satisfies AgentEvent;
const turn = (promptId: string, inputTokens: number, usd: string) =>
  JSON.stringify({
    turnCount: 1,
    turns: [{ promptId, model: "claude", inputTokens, outputTokens: 0, cachedTokens: 0, pricing: { usd } }],
  });

test("borrowed credit admission, metering, exhaustion, proportional split, safety floor, expiry, and revoke", async () => {
  const db = getDb();
  const [orgId, alice, bob, goldenId, hostId, inst] = [uid(), uid(), uid(), uid(), uid(), uid()];
  const [aMail, bMail] = ["alice@example.invalid", "bob@example.invalid"];
  const enc = await encryptSecret(SECRET, ENCRYPTION_KEY);
  const q = <T>(s: string, p?: unknown[]) => db.query<T>(s, p).then((r) => r.rows);
  const [uSql, mSql, gSql, cSql, hSql, sSql, tqSql, jSql] = [
    "insert into auth.users(id,email,email_confirmed_at) values($1,$3,now()),($2,$4,now())",
    "insert into public.members(org_id,user_id,role) values($1,$2,'admin'),($1,$3,'member')",
    "insert into public.goldens(id,org_id,owner_id,name,visibility,config) values($1,$2,$3,'g','org','{}'::jsonb)",
    "insert into public.credentials(scope,owner_id,kind,name,value_enc,share_quota_with_org) values('user',$1,'claude_oauth','Alice Pro',$3,true),('user',$2,'openai','Bob Key',$3,false) returning id,version",
    "insert into public.docker_hosts(id,org_id,owner_id,name,installation_id,hash,daemon_protocol,registration_expires_at) values($1,$2,$3,'h',$4,$5,1,now())",
    "insert into public.sandboxes(id,org_id,owner_id,golden_id,provider,boat_id,harness,status,credential_id,credential_version,boat_runtime,usage_turns) values($1,$2,$3,$4,'boat',$5,'claude','ready',$6,$7,true,$8::jsonb) returning expires_at",
    "insert into public.account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,input_hash,input_enc,conversation_id,state,dispatch_generation,queued_generation) values($1,$2,$3,$4,$5,1,$6,'h',decode('00','hex'),'c','dispatching',1,1)",
    "insert into public.jobs(id,kind,sandbox_id,org_id,generation,idem_key,state,attempts,max_attempts,lease_owner,lease_epoch,lease_until,deadline_at,outcome) values($1,'resume',$2,$3,1,$4,'leased',1,3,$1,1,clock_timestamp()+interval '10 minutes',clock_timestamp()+interval '10 minutes',$5::jsonb)",
  ];
  await q(uSql, [alice, bob, aMail, bMail]);
  await q("insert into public.orgs(id,name) values($1,'Acme')", [orgId]);
  await q(mSql, [orgId, alice, bob]);
  const cred = (await q<{ id: string; version: number }>(cSql, [alice, bob, enc]))[0]!;
  await q(gSql, [goldenId, orgId, alice]);
  await q(hSql, [hostId, orgId, bob, inst, (hostId + inst).replaceAll("-", "")]);

  const [sql, binding] = [txSql(db), { credentialId: cred.id, credentialVersion: cred.version }];
  const store = createSqlVaultStore(sql);
  let nowMs = Date.now();
  const tick = () => {
    nowMs += 60_000;
    return nowMs;
  };
  const [borrows, list, docker] = [
    createAccountBorrows({ sql, store, now: () => new Date(nowMs) }),
    createSqlCredentialList(sql, store),
    createDockerSandboxService(sql),
  ];
  const addSb = async (ownerId: string, usage: string | null = null) => {
    const id = uid();
    const rows = await q<{ expires_at: Date }>(sSql, [
      id,
      orgId,
      ownerId,
      goldenId,
      `sb-${id.slice(0, 8)}`,
      cred.id,
      cred.version,
      usage,
    ]);
    return { id, expiresAt: rows[0]!.expires_at.toISOString() };
  };
  const { id: bobSb, expiresAt } = await addSb(bob);
  const [jobId, reqId] = [uid(), uid()];
  const epSql = "insert into public.mcp_actor_epochs(org_id,user_id,epoch) values($1,$2,1) on conflict do nothing";
  await q(epSql, [orgId, bob]);
  await q(tqSql, [bobSb, reqId, cred.id, bob, orgId, cred.version]);
  const o = { expiresAt, actorEpoch: "1", accountId: cred.id, accountVersion: `${cred.version}`, requestId: reqId };
  await q(jSql, [jobId, bobSb, orgId, jobId, JSON.stringify(o)]);
  const authQ = `select ${resumeDispatchAuthority("j", "s")} as ok from public.jobs j join public.sandboxes s on s.id=j.sandbox_id where j.id=$1`;
  const canResume = () => q<{ ok: boolean }>(authQ, [jobId]).then((r) => r[0]?.ok === true);
  const snap = (pct: number, at = nowMs) => {
    const resetsAt = new Date(at + 86_400_000).toISOString();
    const payload = { windows: [{ id: "seven_day", label: "7d", kind: "seven_day", usedPercent: pct, resetsAt }] };
    const snapIn = {
      ...cred,
      source: "claude_rate_limit" as const,
      observedAt: new Date(at).toISOString(),
      eventAt: at,
      payload,
    };
    return recordAccountQuotaSnapshot(sql, snapIn);
  };
  const bSql = "select status,used_percent::text from public.account_credit_requests where id=$1";
  const grant = (id: string) =>
    q<{ status: string; used_percent: string }>(bSql, [id]).then((r) => [r[0]!.status, Number(r[0]!.used_percent)]);
  const admit = (who: string, force = false, at = nowMs) =>
    sql.transaction!((tx) =>
      admitLaunchAccount(tx, binding, uid(), "claude-sonnet-4-5", () => at, { ownerId: who, orgId }, force),
    );
  const sbRef = { id: bobSb, orgId, ...binding, harness: "claude" as const };
  const rtLock = (at = nowMs) =>
    sql.transaction!((tx) => lockRuntimeAccount(tx, { userId: bob }, sbRef, "revoked", () => at));
  const resCred = (credentialId?: string) =>
    resolveCredentials(store, ENCRYPTION_KEY, {
      userId: bob,
      orgId,
      harness: "claude",
      ...(credentialId ? { credentialId } : {}),
    });
  const dockerRes = () =>
    docker.reserve({ userId: bob, orgId }, { requestId: uid(), hostId, image: IMG, harness: "claude", ...binding });
  const approve = async (pct: number) => {
    const req = { orgId, accountId: cred.id, requestedPercent: pct, windowId: "seven_day" as const };
    const { id } = (await borrows.createCreditRequest({ userId: bob }, req)).request;
    await borrows.decideCreditRequest({ userId: alice }, { requestId: id, decision: "approve", grantedPercent: pct });
    return id;
  };
  const fail = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

  await fail(resCred(cred.id), "missing_credential");
  await fail(admit(bob), "credential_refused");
  await fail(rtLock(), "not_found");
  await expect(dockerRes()).rejects.toThrow("Docker sandbox denied");
  const before = await list(bob, orgId);
  expect([await canResume(), before.user[0]?.shareQuotaWithOrg, "borrowed" in before]).toEqual([false, false, false]);
  expect((await list(alice, orgId)).user[0]?.shareQuotaWithOrg).toBe(true);

  await snap(20, nowMs - 60_000);
  const g1 = await approve(15);
  await fail(resCred(), "missing_credential");
  const resolved = await resCred(cred.id);
  expect([resolved.binding?.credentialId, resolved.env.CLAUDE_CODE_OAUTH_TOKEN]).toEqual([cred.id, SECRET]);
  await admit(bob);
  await rtLock();
  expect([await canResume(), (await dockerRes()).credentialId]).toEqual([true, cred.id]);
  const after = (await list(bob, orgId)) as { borrowed?: { id?: string; borrowed?: Record<string, unknown> }[] };
  expect(JSON.stringify(after)).not.toContain(SECRET);
  const meta = { grantId: g1, lenderEmail: aMail, windowId: "seven_day", grantedPercent: 15, usedPercent: 0 };
  expect(after.borrowed?.[0]).toMatchObject({ id: cred.id, borrowed: meta });

  await recordAccountQuota(sql, bobSb, [rlEv("q1", tick(), 0.3)]);
  expect(await grant(g1)).toEqual(["approved", 10]);
  await admit(bob);
  await rtLock();
  await recordAccountQuota(sql, bobSb, [rlEv("q2", tick(), 0.36)]);
  expect(await grant(g1)).toEqual(["exhausted", 16]);
  await fail(admit(bob, true), "credential_refused");
  await fail(rtLock(), "not_found");
  await fail(resCred(cred.id), "missing_credential");
  expect([await canResume(), "borrowed" in (await list(bob, orgId))]).toEqual([false, false]);

  await db.query("update public.sandboxes set usage_turns=$2::jsonb where id=$1", [bobSb, turn("b1", 1000, "1.00")]);
  await addSb(alice, turn("a1", 3000, "3.00"));
  await snap(60, tick());
  const g2 = await approve(35);
  await snap(80, tick());
  expect(await grant(g2)).toEqual(["approved", 5]);

  await snap(91, tick());
  await fail(admit(bob, true), "account_low_quota");
  await fail(rtLock(), "account_low_quota");
  await admit(alice, true);

  await snap(50, tick());
  await admit(bob);
  const expAt = nowMs + 2 * 86_400_000;
  await fail(admit(bob, true, expAt), "credential_refused");
  await fail(rtLock(expAt), "not_found");

  await borrows.revokeCreditGrant({ userId: alice }, g2);
  await fail(admit(bob, true), "credential_refused");
  await fail(rtLock(), "not_found");
  expect(await canResume()).toBe(false);
});

test("token-weight fallback normalizes Claude cached and cacheWrite tokens equally with Codex inclusive input", async () => {
  const db = getDb();
  const [orgId, alice, bob, goldenId] = [uid(), uid(), uid(), uid()];
  const enc = await encryptSecret(SECRET, ENCRYPTION_KEY);
  const q = <T>(s: string, p?: unknown[]) => db.query<T>(s, p).then((r) => r.rows);
  await q(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'a@example.invalid',now()),($2,'b@example.invalid',now())",
    [alice, bob],
  );
  await q("insert into public.orgs(id,name) values($1,'TokenWeightOrg')", [orgId]);
  await q("insert into public.members(org_id,user_id,role) values($1,$2,'admin'),($1,$3,'member')", [
    orgId,
    alice,
    bob,
  ]);
  const cred = (
    await q<{ id: string; version: number }>(
      "insert into public.credentials(scope,owner_id,kind,name,value_enc,share_quota_with_org) values('user',$1,'claude_oauth','Shared',$2,true) returning id,version",
      [alice, enc],
    )
  )[0]!;
  await q(
    "insert into public.goldens(id,org_id,owner_id,name,visibility,config) values($1,$2,$3,'g','org','{}'::jsonb)",
    [goldenId, orgId, alice],
  );
  const sql = txSql(db);
  let nowMs = Date.now();
  const tick = () => (nowMs += 60_000);
  const borrows = createAccountBorrows({ sql, store: createSqlVaultStore(sql), now: () => new Date(nowMs) });
  const snap = (pct: number, at = nowMs) =>
    recordAccountQuotaSnapshot(sql, {
      ...cred,
      source: "claude_rate_limit",
      observedAt: new Date(at).toISOString(),
      eventAt: at,
      payload: {
        windows: [
          {
            id: "seven_day",
            label: "7d",
            kind: "seven_day",
            usedPercent: pct,
            resetsAt: new Date(at + 86_400_000).toISOString(),
          },
        ],
      },
    });
  const addSb = (ownerId: string, harness: "claude" | "codex", turnRow: Record<string, unknown>) =>
    q(
      "insert into public.sandboxes(id,org_id,owner_id,golden_id,provider,boat_id,harness,status,credential_id,credential_version,boat_runtime,usage_turns) values($1,$2,$3,$4,'boat',$5,$6,'ready',$7,$8,true,$9::jsonb)",
      [
        uid(),
        orgId,
        ownerId,
        goldenId,
        `sb-${uid().slice(0, 8)}`,
        harness,
        cred.id,
        cred.version,
        JSON.stringify({ turnCount: 1, turns: [turnRow] }),
      ],
    );
  const usedPct = async (id: string) =>
    Number(
      (
        await q<{ used_percent: string }>("select used_percent::text from public.account_credit_requests where id=$1", [
          id,
        ])
      )[0]!.used_percent,
    );

  await addSb(bob, "claude", {
    promptId: "b1",
    model: "claude-opus-5-5",
    inputTokens: 14,
    cachedTokens: 500_000,
    outputTokens: 0,
  });
  await addSb(alice, "codex", {
    promptId: "a1",
    model: "gpt-6.2-sol",
    inputTokens: 500_014,
    cachedTokens: 500_000,
    outputTokens: 0,
  });
  await snap(10, tick());
  const { id: reqId } = (
    await borrows.createCreditRequest(
      { userId: bob },
      { orgId, accountId: cred.id, requestedPercent: 40, windowId: "seven_day" },
    )
  ).request;
  await borrows.decideCreditRequest({ userId: alice }, { requestId: reqId, decision: "approve", grantedPercent: 40 });
  await snap(30, tick());
  expect(await usedPct(reqId)).toBe(10);

  const setTurn = (ownerId: string, turnRow: Record<string, unknown>) =>
    q("update public.sandboxes set usage_turns=$2::jsonb where owner_id=$1", [
      ownerId,
      JSON.stringify({ turnCount: 1, turns: [turnRow] }),
    ]);
  await setTurn(bob, {
    promptId: "b2",
    model: "claude-opus-5-5",
    inputTokens: 14,
    cachedTokens: 400_000,
    cacheWriteTokens: 100_000,
    outputTokens: 0,
  });
  await setTurn(alice, {
    promptId: "a2",
    model: "gpt-6.2-sol",
    inputTokens: 500_014,
    cachedTokens: 400_000,
    cacheWriteTokens: 100_000,
    outputTokens: 0,
  });
  const [active] = await q<{ id: string }>("select id from sandboxes where owner_id=$1", [bob]);
  expect(
    await transitionSandbox(sql, {
      sandboxId: active!.id,
      expectedGeneration: 1,
      fromStates: ["ready"],
      toState: "failed",
      actor: "lifecycle_runner",
      code: "repository_access_refused",
      effects: [],
    }),
  ).toMatchObject({ kind: "applied" });
  await snap(50, tick());
  expect(await usedPct(reqId)).toBe(20);
});

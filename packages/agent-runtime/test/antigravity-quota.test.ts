import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planLimitData } from "@armada/core";
import { AcpDriver } from "../src/acp.ts";
import { AntigravityDriver } from "../src/antigravity.ts";
import {
  createAntigravityQuotaProbe,
  extractQuotaExhaustion,
  type QuotaFetch,
  readAntigravityAccessToken,
} from "../src/antigravity-quota.ts";
import type { DriverEvent } from "../src/protocol.ts";

const R = "2026-12-04T00:00:00Z";
const R_ISO = "2026-12-04T00:00:00.000Z";
const FAKE_ACP = `#!${process.execPath}
import { writeFileSync } from "node:fs"; import { join } from "node:path"; import { createInterface } from "node:readline";
const s = (v: object) => process.stdout.write(\`\${JSON.stringify({ jsonrpc: "2.0", ...v })}\\n\`);
const init: Record<string, object> = { initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } }, authenticate: {}, "session/new": { sessionId: "s1" } };
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (init[m.method]) { s({ id: m.id, result: init[m.method] }); continue; }
  if (m.method !== "session/prompt") continue;
  const t = m.params.prompt[0].text;
  if (t === "refresh" && process.env.GEMINI_HOME) writeFileSync(join(process.env.GEMINI_HOME, "antigravity-acp", "antigravity-oauth-token"), '{"token":{"access_token":"fixture-tok-new","refresh_token":"fixture-ref"}}', { mode: 0o600 });
  s(t === "quota-error" ? { id: m.id, error: { code: -32603, message: "RESOURCE_EXHAUSTED", data: { status: "RESOURCE_EXHAUSTED" } } } : { id: m.id, result: { stopReason: "end_turn" } });
}`;

let root = "";
let fakeAcp = "";
const tok = (d: string) => join(d, "antigravity-oauth-token");
const putTok = (d: string, v: string | object) =>
  writeFileSync(tok(d), typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 });
const mkCtx = (text: string, out: DriverEvent[] = []) => ({
  request: { sandboxId: "s", harness: "antigravity" as const, text },
  signal: new AbortController().signal,
  emit: (e: DriverEvent) => out.push(e),
  session: () => {},
});
const bkt = (modelId: string, remainingFraction: number, resetTime = R) => ({ modelId, remainingFraction, resetTime });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "antigravity-quota-"));
  fakeAcp = join(root, "fake-acp.ts");
  writeFileSync(fakeAcp, FAKE_ACP);
  chmodSync(fakeAcp, 0o700);
});
afterAll(() => root && rmSync(root, { recursive: true, force: true }));

test("readAntigravityAccessToken enforces regular file, O_NOFOLLOW, 32 KiB cap, and JSON schema", () => {
  const [d, sym, dir] = ["t-", "s-", "d-"].map((p) => mkdtempSync(join(root, p))) as [string, string, string];
  expect(readAntigravityAccessToken(d)).toBeNull();
  putTok(d, { token: { access_token: "fixture-tok-1" } });
  expect(readAntigravityAccessToken(d)).toBe("fixture-tok-1");
  const big = { token: { access_token: "t" }, pad: "x".repeat(33 * 1024) };
  for (const item of ["{bad", { token: { access_token: "a b" } }, big]) {
    putTok(d, item);
    expect(readAntigravityAccessToken(d)).toBeNull();
  }
  writeFileSync(join(root, "out"), '{"token":{"access_token":"fixture-out"}}');
  symlinkSync(join(root, "out"), tok(sym));
  mkdirSync(tok(dir));
  expect([readAntigravityAccessToken(sym), readAntigravityAccessToken(dir)]).toEqual([null, null]);
});

test("createAntigravityQuotaProbe caches project, sanitizes buckets, throttles, and fails open", async () => {
  const d = mkdtempSync(join(root, "p-"));
  putTok(d, { token: { access_token: "fixture-v1" } });
  let clock = 100_000;
  const calls: Array<{ auth: string | null; ua: string | null; body: unknown }> = [];
  const seen: string[] = [];
  const mkP = (fetch: QuotaFetch, extra = {}) => createAntigravityQuotaProbe({ tokenDir: d, fetch, ...extra });
  const happy: QuotaFetch = async (u, init) => {
    const hdrs = new Headers(init?.headers);
    calls.push({
      auth: hdrs.get("Authorization"),
      ua: hdrs.get("User-Agent"),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    if (String(u).endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "p1", email: "a@b" });
    const rows = Array.from({ length: 70 }, (_, i) => ({
      ...bkt(`m-${i}`, i ? 0.5 : 0.75),
      tokenType: "REQUESTS",
      email: "a@b",
    }));
    return Response.json({ email: "a@b", buckets: [bkt("", 0.5), bkt("x", -0.1), bkt("y", 1.5), ...rows] });
  };
  const probe = mkP(happy, { now: () => clock, minIntervalMs: 30_000, onAccessToken: (t: string) => seen.push(t) });
  const first = await probe();
  expect(first?.buckets).toHaveLength(64);
  expect(first?.buckets[0]).toEqual({ ...bkt("m-0", 0.75), tokenType: "REQUESTS" });
  expect(Object.keys(first!.buckets[0]!).sort()).toEqual(["modelId", "remainingFraction", "resetTime", "tokenType"]);
  expect(calls[0]?.ua).toMatch(/^antigravity\//);
  expect(calls[1]).toEqual({ auth: "Bearer fixture-v1", ua: calls[0]?.ua ?? null, body: { project: "p1" } });
  clock += 10_000;
  expect(await probe()).toBeNull();
  putTok(d, { token: { access_token: "fixture-v2" } });
  expect((await probe({ force: true }))?.buckets).toHaveLength(64);
  expect(calls[2]).toEqual({ auth: "Bearer fixture-v2", ua: calls[0]?.ua ?? null, body: { project: "p1" } });
  expect(seen).toEqual(["fixture-v1", "fixture-v2"]);
  clock += 30_000;
  expect([(await probe())?.buckets.length, calls.length]).toEqual([64, 4]);
  const bodies: unknown[] = [];
  const fb = mkP(async (u, init) => {
    if (String(u).endsWith(":loadCodeAssist")) return new Response("err", { status: 403 });
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({ buckets: [{ modelId: "gemini-4-neon", remainingFraction: 0.4 }] });
  });
  expect([await fb(), bodies]).toEqual([{ buckets: [{ modelId: "gemini-4-neon", remainingFraction: 0.4 }] }, [{}]]);
  expect(
    await createAntigravityQuotaProbe({
      tokenDir: mkdtempSync(join(root, "m-")),
      fetch: () => Promise.reject(new Error("no")),
    })(),
  ).toBeNull();
  for (const res of [new Response("e", { status: 403 }), new Response("e", { status: 500 }), new Response("{bad")])
    expect(await mkP(async () => res)()).toBeNull();
  let aborted = false;
  const hang: QuotaFetch = (_u, init) =>
    new Promise((_, rej) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        rej(new Error("abort"));
      });
    });
  expect([await mkP(hang, { timeoutMs: 5 })(), aborted]).toEqual([null, true]);
});

test("extractQuotaExhaustion parses ACP errors, resetTime, retryDelay, and exhausted buckets", () => {
  const now = Date.parse("2026-12-03T22:00:00.000Z");
  const buckets = [
    bkt("past", 0, "2026-12-03T21:00:00Z"),
    bkt("ok", 0.5, "2026-12-03T22:10:00Z"),
    bkt("later", 0, "2026-12-04T01:00:00Z"),
    bkt("soon", 0, "2026-12-03T23:15:00Z"),
  ];
  const got = [
    extractQuotaExhaustion(
      { code: -32603, message: "RESOURCE_EXHAUSTED", data: { resetTime: "2026-12-04T00:00:00.250Z" } },
      undefined,
      now,
    ),
    extractQuotaExhaustion(
      { code: 429, message: "Rate limit exceeded", data: { retryDelay: "3600s" } },
      undefined,
      now,
    ),
    extractQuotaExhaustion({ code: -32603, message: "Quota exhausted" }, buckets, now),
  ];
  expect(got).toEqual([
    { code: "usage_limit_exceeded", resetsAt: "2026-12-04T00:00:01.000Z" },
    { code: "rate_limited", resetsAt: "2026-12-03T23:00:00.000Z" },
    { code: "usage_limit_exceeded", resetsAt: "2026-12-03T23:15:00.000Z" },
  ]);
  for (const actual of got) expect(planLimitData(actual)).toEqual(actual ?? undefined);
  expect(extractQuotaExhaustion({ code: -429, message: "Internal failure -429" }, buckets, now)).toBeNull();
});

test("AcpDriver hook errors and AntigravityDriver google vs gemini-api-key wiring", async () => {
  const boom = () => Promise.reject(new Error("hook"));
  const acp = new AcpDriver({ executable: fakeAcp, cwd: root, env: {}, onTurnError: boom, onTurnSettled: boom });
  try {
    await expect(acp.start(mkCtx("quota-error")).done).rejects.toMatchObject({ code: "turn_start_failed" });
    await expect(acp.start(mkCtx("ok")).done).resolves.toBe("finished");
  } finally {
    await acp.close();
  }
  if (process.platform !== "linux") return;
  const reg: string[] = [];
  let [clock, gFetches, kFetches] = [Date.parse("2026-12-03T22:00:00.000Z"), 0, 0];
  type Opts = ConstructorParameters<typeof AntigravityDriver>[0];
  const mkD = (p: string, credential: Opts["credential"], quotaFetch: QuotaFetch) => {
    const d = mkdtempSync(join(root, p));
    const journal = { registerApplicationSecrets: (v: string[]) => reg.push(...v) };
    return new AntigravityDriver({
      executable: fakeAcp,
      root: d,
      cwd: d,
      journal,
      credential,
      quotaFetch,
      quotaNow: () => clock,
    });
  };
  const gFetch: QuotaFetch = async (u) => {
    gFetches++;
    if (String(u).endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "p1" });
    return Response.json({ buckets: [bkt("gemini-4-neon", gFetches > 2 ? 0 : 0.8)] });
  };
  const kFetch: QuotaFetch = async () => {
    kFetches++;
    return Response.json({ buckets: [] });
  };
  const gDrv = mkD(
    "g-",
    { method: "google", token: { access_token: "fixture-tok-0", refresh_token: "fixture-ref" } },
    gFetch,
  );
  const kDrv = mkD("k-", { method: "gemini-api-key", apiKey: "fixture-key" }, kFetch);
  const qEv = (f: number) => ({
    kind: "other",
    type: "antigravity/quota",
    data: { buckets: [bkt("gemini-4-neon", f)] },
  });
  const [okEv, errEv, kEv]: [DriverEvent[], DriverEvent[], DriverEvent[]] = [[], [], []];
  try {
    await expect(gDrv.start(mkCtx("refresh", okEv)).done).resolves.toBe("finished");
    expect([reg.includes("fixture-tok-new"), okEv]).toEqual([true, expect.arrayContaining([qEv(0.8)])]);
    clock += 5_000;
    await expect(gDrv.start(mkCtx("quota-error", errEv)).done).rejects.toMatchObject({ code: "turn_start_failed" });
    const lim = errEv.find((e) => e.kind === "other" && e.type === "usage_limit");
    const want = { code: "usage_limit_exceeded", resetsAt: R_ISO };
    expect([errEv, lim, planLimitData(lim?.kind === "other" ? lim.data : undefined)]).toEqual([
      expect.arrayContaining([qEv(0)]),
      { kind: "other", type: "usage_limit", data: want },
      want,
    ]);
    await expect(kDrv.start(mkCtx("ok", kEv)).done).resolves.toBe("finished");
    await expect(kDrv.start(mkCtx("quota-error", kEv)).done).rejects.toMatchObject({ code: "turn_start_failed" });
    expect([kFetches, kEv.some((e) => e.kind === "other" && e.type === "antigravity/quota")]).toEqual([0, false]);
    expect(kEv).toContainEqual({ kind: "other", type: "usage_limit", data: { code: "usage_limit_exceeded" } });
  } finally {
    await Promise.all([gDrv.close(), kDrv.close()]);
  }
});

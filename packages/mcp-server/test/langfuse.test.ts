import { expect, spyOn, test } from "bun:test";
import type { AgentEvent, Sql } from "@armada/core";
import { decryptSecret, encryptSecret, priceTurn, resolvePrice } from "@armada/core/server";
import { AuthUnavailable } from "../src/caller.ts";
import { createJobsRunner, type JobStore } from "../src/jobs/runner.ts";
import { createJobsStore, JOBS_WAKE } from "../src/jobs/store.ts";
import { createLangfuse, upsertLangfusePrLinkedScores } from "../src/langfuse.ts";
import {
  langfusePrLinkedScore,
  langfusePrMergedScore,
  langfuseSpans,
  langfuseTurnScores,
  normalizeUsageDetails,
  resolveLangfuseContext,
} from "../src/langfuse-spans.ts";
import { runtimeWakes } from "../src/wake-bus.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const database = rowOnlyDatabase();
async function runExport(
  db: Sql,
  exporter: ReturnType<typeof createLangfuse>,
  signal = new AbortController().signal,
  store: JobStore = createJobsStore(db),
) {
  const errors: string[] = [];
  const runner = createJobsRunner(store, { langfuse_export: exporter.exportJob }, (line) => errors.push(line));
  const claimed = await runner.reconcileOne(signal);
  await runner.drain();
  runner.stopAdmission();
  expect(errors).toEqual([]);
  return claimed;
}

const key = Buffer.alloc(32, 1).toString("base64");
const encryptConfig = (host = "https://langfuse.test") =>
  encryptSecret(JSON.stringify({ host, publicKey: "public_placeholder", secretKey: "secret_placeholder" }), key);

const events: AgentEvent[] = [
  { id: "start", at: 1000, promptId: "turn", kind: "prompt", status: "running", text: "customer_prompt" },
  {
    id: "message",
    at: 1100,
    promptId: "turn",
    kind: "message",
    partial: false,
    text: "customer_reply",
    tools: [
      { id: "tool", name: "exec", input: "customer_argument", result: { isError: true, output: "customer_result" } },
    ],
  },
  {
    id: "end",
    at: 1200,
    promptId: "turn",
    kind: "prompt",
    status: "failed",
    text: "customer_prompt",
    reason: "customer_failure",
  },
];
test("completed turns use stable OTLP identities, durations and opt-in content", () => {
  const queued: AgentEvent = {
    kind: "prompt",
    id: "queued",
    at: 900,
    promptId: "turn",
    status: "queued",
    text: "customer_prompt",
  };
  const metadata = langfuseSpans("sandbox", [queued, ...events], [], false);
  expect(metadata).toHaveLength(2);
  expect(metadata[0]).toMatchObject({
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: "1200000000",
    status: { code: 2 },
  });
  expect(metadata[1]?.parentSpanId).toBe(metadata[0]?.spanId);
  expect(JSON.stringify(metadata)).not.toContain("customer_");
  const full = langfuseSpans("sandbox", events, [], true);
  expect(full.map(({ traceId, spanId }) => ({ traceId, spanId }))).toEqual(
    metadata.map(({ traceId, spanId }) => ({ traceId, spanId })),
  );
  for (const text of ["customer_prompt", "customer_reply", "customer_argument", "customer_result", "customer_failure"])
    expect(JSON.stringify(full)).toContain(text);
});
test("each turn has its own trace and timing within the sandbox session", () => {
  const secondTurn = events.map((event) => ({ ...event, promptId: "second-turn", at: event.at + 10_000 }));
  const spans = langfuseSpans("sandbox", [...events, ...secondTurn], [], false);
  const roots = spans.filter((span) => !span.parentSpanId);
  expect(roots.map(({ startTimeUnixNano, endTimeUnixNano }) => [startTimeUnixNano, endTimeUnixNano])).toEqual([
    ["1000000000", "1200000000"],
    ["11000000000", "11200000000"],
  ]);
  expect(new Set(roots.map((root) => root.traceId)).size).toBe(2);
  for (const root of roots) {
    const trace = spans.filter((span) => span.traceId === root.traceId);
    expect(trace).toHaveLength(2);
    expect(trace[1]?.parentSpanId).toBe(root.spanId);
    expect(root.attributes).toContainEqual({ key: "langfuse.session.id", value: { stringValue: "sandbox" } });
    expect(
      trace[1]?.attributes.some((a) => a.key === "langfuse.session.id" || a.key.startsWith("langfuse.trace.")),
    ).toBe(false);
  }
});
test("a prompt event with an unknown status never becomes an exported span", () => {
  const forged = { ...events[0]!, id: "forged", status: "customer_status" } as unknown as AgentEvent;
  const spans = langfuseSpans("sandbox", [...events, forged], [], false, { contentWithheld: "secret" });
  expect(spans).toHaveLength(2);
  expect(JSON.stringify(spans)).not.toContain("customer_");
});
test("tool results retain the invoked tool identity and input", () => {
  const result: AgentEvent = {
    id: "result",
    at: 1150,
    promptId: "turn",
    kind: "message",
    responseKind: "tool_result",
    text: "",
    partial: false,
    tools: [{ id: "tool", name: "tool_result", result: { output: "customer_result", isError: true } }],
  };
  const spans = langfuseSpans("sandbox", [events[0]!, events[1]!, result, events[2]!], [], true);
  expect(spans[1]).toMatchObject({ name: "exec", status: { code: 2 }, endTimeUnixNano: "1150000000" });
  expect(JSON.stringify(spans[1])).toContain("customer_argument");
});
function settingsRequest(orgId: string, method: string, input?: object, suffix = "") {
  return new Request(`https://armada.test/api/v1/orgs/${orgId}/langfuse${suffix}`, {
    method,
    body: input === undefined ? undefined : JSON.stringify(input),
  });
}

const stubLangfuseFetch = Object.assign(
  async () => Response.json({ data: [], meta: { page: 1, limit: 100, totalPages: 1 } }),
  { preconnect: fetch.preconnect },
);

test("partial Langfuse settings updates preserve encrypted keys and disconnect clears the configuration", async () => {
  const { db, people } = await database();
  const route = createLangfuse(db, key, stubLangfuseFetch).route(async () => ({
    ok: true,
    caller: { userId: people.admin, via: "service", orgs: [{ orgId: people.org, role: "admin" }] },
  }));
  const put = (input: object) => route(settingsRequest(people.org, "PUT", input));
  const read = async () => (await route(settingsRequest(people.org, "GET")))!.json();
  expect((await put({ enabled: true }))?.status).toBe(400);
  const created = await put({ enabled: true, publicKey: "public_placeholder", secretKey: "secret_placeholder" });
  expect(await created?.json()).toEqual({ enabled: true, contentMode: "metadata" });

  expect((await put({ enabled: false }))?.status).toBe(200);
  expect((await put({ contentMode: "full", publicKey: "new_public" }))?.status).toBe(200);
  const config = (
    await db.query<{ config_enc: Uint8Array<ArrayBuffer> }>("select config_enc from org_langfuse where org_id=$1", [
      people.org,
    ])
  ).rows[0]!;
  expect(JSON.parse(await decryptSecret(config.config_enc, key))).toEqual({
    host: "https://cloud.langfuse.com",
    publicKey: "new_public",
    secretKey: "secret_placeholder",
  });
  expect(await read()).toEqual({
    enabled: false,
    contentMode: "full",
    host: "https://cloud.langfuse.com",
    publicKey: "new_public",
    configured: true,
    counters: { exported: 0, failed: 0, dropped: 0 },
    lastExportAt: null,
    queued: 0,
    lastError: null,
    dropReasons: {},
  });
  expect((await put({ host: "https://different.test" }))?.status).toBe(400);
  expect((await route(settingsRequest(people.org, "DELETE")))?.status).toBe(204);
  expect(await read()).toMatchObject({ enabled: false, contentMode: "metadata", configured: false, publicKey: null });
});

test("a complete Langfuse replacement can recover unreadable stored credentials", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'full',$2)", [
    people.org,
    new Uint8Array([1]),
  ]);
  const route = createLangfuse(db, key, stubLangfuseFetch).route(async () => ({
    ok: true,
    caller: { userId: people.admin, via: "service", orgs: [{ orgId: people.org, role: "admin" }] },
  }));
  const replaced = await route(
    settingsRequest(people.org, "PUT", {
      host: "https://replacement.test",
      publicKey: "replacement_public",
      secretKey: "replacement_secret",
    }),
  );
  expect(await replaced?.json()).toEqual({ enabled: true, contentMode: "full" });
  expect(await (await route(settingsRequest(people.org, "GET")))?.json()).toMatchObject({
    configured: true,
    host: "https://replacement.test",
    publicKey: "replacement_public",
  });
});

test("only the organization's admins can change or test settings and members can read status alone", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'full',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const route = createLangfuse(db, key).route(async () => ({
    ok: true,
    caller: {
      userId: people.member,
      via: "service",
      orgs: [
        { orgId: people.org, role: "member" },
        { orgId: people.otherOrg, role: "admin" },
      ],
    },
  }));
  expect(await (await route(settingsRequest(people.org, "GET")))?.json()).toEqual({
    enabled: true,
    contentMode: "full",
  });
  expect((await route(settingsRequest(people.org, "PUT", { enabled: false })))?.status).toBe(403);
  expect((await route(settingsRequest(people.org, "DELETE")))?.status).toBe(403);
  expect((await route(settingsRequest(people.org, "POST", {}, "/test")))?.status).toBe(403);
  expect((await route(settingsRequest(crypto.randomUUID(), "GET")))?.status).toBe(403);
});

test("the Langfuse connection test checks keys without exporting a trace or persisting candidates", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,false,'metadata',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const attempts: { url: string; init: RequestInit | undefined }[] = [];
  let upstream = 200;
  const route = createLangfuse(db, key, (async (url, init) => {
    attempts.push({ url: String(url), init });
    init?.signal?.throwIfAborted();
    return new Response("upstream_body", { status: upstream });
  }) as typeof fetch).route(async () => ({
    ok: true,
    caller: { userId: people.admin, via: "service", orgs: [{ orgId: people.org, role: "admin" }] },
  }));
  const probe = (input?: object) => route(settingsRequest(people.org, "POST", input, "/test"));
  expect(await (await probe())?.json()).toEqual({ status: "ok" });
  expect(attempts[0]?.url).toBe("https://langfuse.test/api/public/projects");
  expect(attempts[0]?.init).toMatchObject({
    method: "GET",
    redirect: "error",
    signal: expect.any(AbortSignal),
    headers: { authorization: `Basic ${Buffer.from("public_placeholder:secret_placeholder").toString("base64")}` },
  });
  expect(attempts[0]?.init?.body).toBeUndefined();

  expect(await (await probe({ secretKey: "candidate_secret" }))?.json()).toEqual({ status: "ok" });
  expect(new Headers(attempts[1]?.init?.headers).get("authorization")).toBe(
    `Basic ${Buffer.from("public_placeholder:candidate_secret").toString("base64")}`,
  );
  upstream = 401;
  expect(await (await probe({}))?.json()).toEqual({ status: "rejected" });
  expect(attempts[2]?.init?.headers).toEqual(attempts[0]?.init?.headers);

  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    AbortSignal.abort(new DOMException("timeout", "TimeoutError")),
  );
  try {
    expect(await (await probe())?.json()).toEqual({ status: "unreachable" });
    expect(timeout.mock.calls).toEqual([[5000]]);
  } finally {
    timeout.mockRestore();
  }

  expect((await probe({ host: "http://langfuse.test" }))?.status).toBe(400);
  expect((await probe({ host: "https://different.test" }))?.status).toBe(400);
  expect(attempts).toHaveLength(4);
});

async function settledBoatTurn(prompt: string, mode: "metadata" | "full" = "full") {
  const { db, people } = await database();
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,task_prompt_id)
     select $1,id,org_id,owner_id,'boat_export','codex','ready',$3
     from goldens where owner_id=$2 and visibility='private' limit 1`,
    [id, people.owner, prompt],
  );
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,$3,$2)", [
    people.org,
    await encryptConfig(),
    mode,
  ]);
  await db.query("select public.enqueue_webhook_turn($1,$2,'failed')", [id, prompt]);
  const counters = async () =>
    (
      await db.query<{ exported: string; failed: string }>(
        "select exported::text,failed::text from org_langfuse_export_stats where org_id=$1",
        [people.org],
      )
    ).rows;
  return { db, counters, org: people.org };
}

test("cutover transfers pending receipts and fences a legacy worker that already claimed one", async () => {
  const { db } = await settledBoatTurn("turn");
  const migration = await Bun.file(
    new URL("../../../supabase/migrations/20261119175832_langfuse_export_jobs.sql", import.meta.url),
  ).text();
  const lease = crypto.randomUUID();
  const leaseUntil = new Date("2050-01-01T00:00:00.000Z");
  await db.transaction(async (tx) => {
    await tx.exec("drop trigger queue_langfuse_export on langfuse_turn_exports; drop function queue_langfuse_export()");
    await tx.exec("delete from jobs");
    await tx.query(`update langfuse_turn_exports set attempts=5,lease_id=$1,lease_until=$2 where prompt_id='turn'`, [
      lease,
      leaseUntil,
    ]);
    await tx.exec(`
      select public.enqueue_webhook_turn(sandbox_id,'unclaimed','finished') from langfuse_turn_exports
      where prompt_id='turn';
      select public.enqueue_webhook_turn(sandbox_id,'already_sent','finished') from langfuse_turn_exports
      where prompt_id='turn';
      update langfuse_turn_exports set completed_at=now() where prompt_id='already_sent';
    `);
    await tx.exec(migration);
  });
  expect(
    (
      await db.query(
        "select outcome->>'promptId' as prompt,attempts,run_after=$1 as deferred from jobs order by prompt",
        [leaseUntil],
      )
    ).rows,
  ).toEqual([
    { prompt: "turn", attempts: 4, deferred: true },
    { prompt: "unclaimed", attempts: 0, deferred: false },
  ]);
  expect(
    (
      await db.query(
        "select prompt_id from langfuse_turn_exports where completed_at is null and (lease_until is null or lease_until<now())",
      )
    ).rows,
  ).toEqual([]);
  const legacyCompletion = await db.query(
    "update langfuse_turn_exports set completed_at=now() where prompt_id='turn' and lease_id=$1 returning org_id",
    [lease],
  );
  expect(legacyCompletion.rows).toEqual([]);
});

test("a settled receipt still exports metadata after historical history-only retries", async () => {
  const { db, counters } = await settledBoatTurn("turn");
  await db.query(
    `update jobs set attempts=5,outcome=outcome || '{"historyRetries":5}'::jsonb where kind='langfuse_export'`,
  );
  const exportReceipt = createLangfuse(
    db,
    key,
    (async (_url, _init) => new Response(null, { status: 200 })) as typeof fetch,
  );
  expect(await runExport(db, exportReceipt, new AbortController().signal)).toBe(true);
  expect(await counters()).toEqual([{ exported: "1", failed: "0" }]);
});

test.each(["full", "settled", "delivered", "tainted", "template"])("runtime OTLP export policy: %s", async (mode) => {
  const { db, people } = await database();
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime,usage_turns)
    select $1,id,org_id,owner_id,'export_fixture','codex','ready',true,$3::jsonb from goldens where owner_id=$2 and visibility='private' limit 1`,
    [
      id,
      people.owner,
      JSON.stringify({
        turnCount: 1,
        turns: [
          { promptId: "turn", model: "model_placeholder", inputTokens: null, outputTokens: 0, cachedTokens: null },
        ],
      }),
    ],
  );
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,$3,$2)", [
    people.org,
    await encryptConfig(),
    mode === "settled" ? "metadata" : "full",
  ]);
  const archive: AgentEvent[] = [
    events[0]!,
    {
      id: "delta",
      at: 1050,
      promptId: "turn",
      kind: "message",
      messageId: "reply",
      textMode: "delta",
      partial: true,
      text: "Hel",
      tools: [],
    },
    {
      id: "snapshot",
      at: 1100,
      promptId: "turn",
      kind: "message",
      messageId: "reply",
      textMode: "snapshot",
      partial: false,
      text: "Hello",
      tools: [],
    },
    events[2]!,
  ];
  // An earlier turn larger than the per-export record bound must not consume this
  // turn's window; its undecryptable placeholder rows prove they are never read.
  await db.query(
    `insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc)
     select $1,n,1,case when n=1 then 'earlier' end,'\\x00'::bytea from generate_series(1,2001) n`,
    [id],
  );
  for (const [index, event] of archive.entries())
    await db.query(
      "insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc) values($1,$2,'1',$3,$4)",
      [id, index + 2002, index === 0 ? "turn" : null, await encryptSecret(JSON.stringify(event), key)],
    );
  await db.query("select public.enqueue_webhook_turn($1,'turn','failed')", [id]);
  if (mode === "delivered")
    await db.query("update org_langfuse set content_mode='metadata' where org_id=$1", [people.org]);
  if (mode === "tainted") await db.query("update sandboxes set application_secret_tainted=true where id=$1", [id]);
  if (mode === "settled") await db.query("update org_langfuse set content_mode='full' where org_id=$1", [people.org]);
  if (mode === "template") {
    await db.exec("set session_replication_role=replica");
    try {
      await db.query(
        `insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,golden_operation_fence_id,sandbox_id,state)
         select org_id,owner_id,'fixture',repeat('a',64),gen_random_uuid(),gen_random_uuid(),
           '{"definition":{"secrets":[{"key":"APP"}]}}',gen_random_uuid(),id,'succeeded' from sandboxes where id=$1`,
        [id],
      );
    } finally {
      await db.exec("set session_replication_role=origin");
    }
  }
  const requests: Request[] = [];
  const exporter = createLangfuse(db, key, (async (url, init) => {
    requests.push(url instanceof Request ? new Request(url, init) : new Request(String(url), init));
    return new Response(null, { status: 200 });
  }) as typeof fetch);
  expect(await runExport(db, exporter, new AbortController().signal)).toBe(true);
  expect(requests[0]?.url).toBe("https://langfuse.test/api/public/otel/v1/traces");
  expect(requests[0]?.headers.get("x-langfuse-ingestion-version")).toBe("4");
  const body = (await requests[0]!.json()) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
  const exportedSpans = body.resourceSpans[0]!.scopeSpans[0]!.spans;
  const root = exportedSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const gen = exportedSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect([
    gen.parentSpanId,
    attr(root, "langfuse.observation.output"),
    attr(gen, "langfuse.observation.usage_details"),
  ]).toEqual([root.spanId, mode === "full" ? "Hello" : undefined, '{"output":0}']);
  expect(attr(gen, "langfuse.observation.model.name")).toBe(
    mode === "tainted" || mode === "template" ? undefined : "model_placeholder",
  );
  if (mode === "tainted" || mode === "template") expect(attr(root, "langfuse.trace.name")).toBe("Armada sandbox");
});

type OtlpSpan = {
  spanId: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  status?: { code: number; message?: string };
  attributes: { key: string; value: { stringValue?: string; arrayValue?: { values: { stringValue: string }[] } } }[];
};
const attrVal = (span: OtlpSpan, name: string) => span.attributes.find((a) => a.key === name)?.value;
const attr = (span: OtlpSpan, name: string) => attrVal(span, name)?.stringValue;
const prFix = (repository: string, number: number, state: "open" | "merged" | "closed", headBranch: string) => ({
  repository,
  number,
  url: `https://github.com/${repository}/pull/${number}?secret=nope`,
  headBranch,
  state,
  checkedAt: "2026-11-25T10:00:00.000Z",
});

test("multi-model generations emit separate spans, filter default, include 5D tokens and TTFT", () => {
  const turnEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p1", kind: "prompt", status: "running", text: "fix bug" },
    { id: "m1", at: 1250, promptId: "p1", kind: "message", partial: true, text: "work", model: "default", tools: [] },
    { id: "m2", at: 1400, promptId: "p1", kind: "message", partial: false, text: "done", tools: [] },
    { id: "e", at: 2000, promptId: "p1", kind: "prompt", status: "finished", text: "fix bug" },
  ];
  const pricing = {
    schemaVersion: 1 as const,
    basis: "estimated" as const,
    credentialId: null,
    credentialVersion: null,
    capturedAt: "2026-11-25T00:00:00.000Z",
    snapshot: null,
    inputs: null,
    usd: "0.0125",
    unknown: null,
  };
  const spans = langfuseSpans(
    "sb-1",
    turnEvents,
    [
      {
        promptId: "p1",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        outputTokens: 40,
        cachedTokens: 20,
        cacheWriteTokens: 15,
        reasoningTokens: 10,
        pricing,
      },
      { promptId: "p1", model: "claude-haiku-4-5", inputTokens: 50, outputTokens: 10, cachedTokens: null },
      { promptId: "p1", model: "default", inputTokens: 5, outputTokens: 2, cachedTokens: null },
    ],
    false,
    {},
    {
      orgId: "org-1",
      ownerId: "user-1",
      provider: "modal",
      harness: "antigravity",
      requestedModel: "default",
      goldenName: "web-golden",
      templateName: "pr-fixer",
      externalRef: "GH-4331",
      pullRequests: [prFix("The-Vibe-Company/armada", 123, "open", "feat/lf")],
    },
  );
  const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const gens = spans.filter((s) => attr(s, "langfuse.observation.type") === "generation");
  expect(gens).toHaveLength(3);
  for (const s of [root]) {
    expect([
      attr(s, "langfuse.trace.name"),
      attr(s, "langfuse.user.id"),
      attr(s, "langfuse.trace.metadata.pr_url"),
      attr(s, "langfuse.trace.metadata.ttft_ms"),
      attr(s, "langfuse.trace.metadata.requested_model"),
      attr(s, "langfuse.trace.metadata.executed_models"),
      attr(s, "langfuse.observation.metadata.duration_ms"),
    ]).toEqual([
      "antigravity · The-Vibe-Company/armada #123",
      "user-1",
      "https://github.com/The-Vibe-Company/armada/pull/123",
      "250",
      undefined,
      '["claude-sonnet-4-6","claude-haiku-4-5"]',
      "1000",
    ]);
    expect(attr(s, "langfuse.release")).toBeTruthy();
    const tags = attrVal(s, "langfuse.trace.tags")?.arrayValue?.values.map((v) => v.stringValue) ?? [];
    expect(tags).toEqual(expect.arrayContaining(["harness:antigravity", "pr_linked", "template:pr-fixer"]));
    expect(tags).not.toContain("model:default");
  }
  expect(
    gens.every(
      (g) => !g.attributes.some((a) => a.key.startsWith("langfuse.trace.") || a.key === "langfuse.session.id"),
    ),
  ).toBe(true);
  const sonnet = gens.find((g) => g.name === "claude-sonnet-4-6")!;
  expect([
    sonnet.parentSpanId,
    attr(sonnet, "langfuse.observation.usage_details"),
    attr(sonnet, "langfuse.observation.cost_details"),
    attr(sonnet, "langfuse.observation.completion_start_time"),
    attr(gens.find((g) => g.name === "generation")!, "langfuse.observation.model.name"),
  ]).toEqual([
    root.spanId,
    '{"input":100,"output":30,"cache_read_input_tokens":20,"cache_creation_input_tokens":15,"reasoning":10}',
    '{"total":0.0125}',
    "1970-01-01T00:00:01.250Z",
    undefined,
  ]);
});

test("resolveLangfuseContext enforces PR precedence and contentWithheld isolation", () => {
  const ev: AgentEvent[] = [
    {
      id: "m",
      at: 1100,
      promptId: "t1",
      kind: "message",
      partial: false,
      text: "Opened https://github.com/org/ev-repo/pull/99?token=raw_secret#top",
      tools: [],
    },
  ];
  expect(
    resolveLangfuseContext(
      {
        pullRequests: [prFix("org/confirmed", 11, "merged", "fix/a")],
        taskOutcome: { state: "ready", prUrl: "https://github.com/org/outcome/pull/22", headSha: "abcdef1" },
      },
      ev,
      { promptId: "t1" },
    ),
  ).toMatchObject({
    prRepo: "org/confirmed",
    prNumber: 11,
    prUrl: "https://github.com/org/confirmed/pull/11",
    prState: "merged",
    branch: "fix/a",
    headSha: "abcdef1",
  });
  expect(
    resolveLangfuseContext(
      {
        pullRequestSource: {
          repositories: [{ url: "https://github.com/org/src-repo.git", dir: "app", branch: "main" }],
        },
        pullRequestReports: { "1:t1": { state: "ready", prNumber: 42, headSha: "1234567" } },
      },
      ev,
      { promptId: "t1" },
    ),
  ).toMatchObject({
    prRepo: "org/src-repo",
    prNumber: 42,
    prUrl: "https://github.com/org/src-repo/pull/42",
    branch: "main",
    headSha: "1234567",
  });
  expect(
    resolveLangfuseContext(
      {
        pullRequestSource: { repositories: [{ url: "https://github.com/org/src-repo.git", dir: "app" }] },
        taskOutcome: { state: "ready", prUrl: "https://gitlab.example/org/repo/pull/7", prNumber: 7 },
      },
      [
        {
          id: "m",
          at: 1100,
          promptId: "t1",
          kind: "message",
          partial: false,
          text: "Opened https://github.com/org/ev-repo/pull/99.",
          tools: [],
        },
      ],
      { promptId: "t1" },
    ),
  ).toMatchObject({ prRepo: "org/ev-repo", prNumber: 99, prUrl: "https://github.com/org/ev-repo/pull/99" });
  expect(
    resolveLangfuseContext(
      {
        taskOutcome: { state: "ready", prUrl: "https://github.com/org/leak/pull/88?s=1", headSha: "deadbeef" },
        pullRequestScan: { pushes: { "org/leak": [["secret-branch", ["deadbeef"]]] } },
        requestedModel: "secret-model",
      },
      ev,
      { promptId: "t1", contentWithheld: true },
    ),
  ).toEqual({});
});

test("tool spans emit mcp_server, duration_ms, ERROR level, and 32 KiB scrubbed truncation", () => {
  const big = "x".repeat(40_000);
  const bearer = `Bearer ${"tok".repeat(6)}`;
  const toolEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "t", kind: "prompt", status: "running", text: "y".repeat(70_000) },
    {
      id: "c",
      at: 1100,
      promptId: "t",
      kind: "message",
      partial: false,
      text: "call",
      tools: [{ id: "tc1", name: "read_issue", server: "github", input: `${bearer} ${big}` }],
    },
    {
      id: "r",
      at: 1350,
      promptId: "t",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "tc1", name: "tool_result", result: { isError: true, output: `${big} ${bearer}` } }],
    },
    { id: "e", at: 1500, promptId: "t", kind: "prompt", status: "finished", text: "" },
  ];
  const spans = langfuseSpans("sb", toolEvents, [], true);
  const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const tool = spans.find((s) => attr(s, "langfuse.observation.type") === "tool")!;
  expect([
    attr(root, "langfuse.observation.level"),
    attr(root, "langfuse.observation.metadata.input_truncated"),
  ]).toEqual(["WARNING", "true"]);
  expect(Buffer.byteLength(attr(root, "langfuse.observation.input")!)).toBeLessThanOrEqual(64 * 1024);
  expect([
    attr(tool, "langfuse.observation.level"),
    attr(tool, "langfuse.observation.metadata.mcp_server"),
    attr(tool, "langfuse.observation.metadata.duration_ms"),
    attr(tool, "langfuse.observation.metadata.input_truncated"),
    attr(tool, "langfuse.observation.metadata.output_truncated"),
  ]).toEqual(["ERROR", "github", "250", "true", "true"]);
  expect(Buffer.byteLength(attr(tool, "langfuse.observation.input")!)).toBeLessThanOrEqual(32 * 1024);
  expect(Buffer.byteLength(attr(tool, "langfuse.observation.output")!)).toBeLessThanOrEqual(32 * 1024);
  expect(JSON.stringify(spans)).not.toContain("toktok");
  const withheldSpans = langfuseSpans("sb", toolEvents, [], true, {
    contentWithheld: "application_secret_bindings",
  });
  const withheldRoot = withheldSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const withheldTool = withheldSpans.find((s) => attr(s, "langfuse.observation.type") === "tool")!;
  expect([
    withheldTool.name,
    attr(withheldTool, "langfuse.observation.metadata.mcp_server"),
    attr(withheldTool, "langfuse.observation.input"),
    attr(withheldTool, "langfuse.observation.output"),
    attr(withheldRoot, "langfuse.observation.input"),
    attr(withheldRoot, "langfuse.observation.output"),
  ]).toEqual(["tool", undefined, undefined, undefined, undefined, undefined]);

  const noStartSpans = langfuseSpans(
    "sb",
    [toolEvents[1]!, toolEvents[3]!],
    [{ promptId: "t", model: "m", inputTokens: 1, outputTokens: 1, cachedTokens: null }],
    false,
  );
  const noStartGen = noStartSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect(attr(noStartGen, "langfuse.observation.completion_start_time")).toBeUndefined();
  expect(langfuseTurnScores("sb", [toolEvents[1]!, toolEvents[3]!]).find((s) => s.name === "ttft_ms")).toBeUndefined();
});

test("langfuseTurnScores are deterministic and score delivery failures never fail export", async () => {
  const turnEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "turn", kind: "prompt", status: "running", text: "go" },
    {
      id: "m",
      at: 1120,
      promptId: "turn",
      kind: "message",
      partial: false,
      text: "done https://github.com/org/repo/pull/5",
      tools: [
        { id: "t1", name: "a", result: { isError: false, output: "ok" } },
        { id: "t2", name: "b", result: { isError: true, output: "err" } },
      ],
    },
    { id: "e", at: 1500, promptId: "turn", kind: "prompt", status: "finished", text: "go" },
  ];
  const scores = langfuseTurnScores("sb-score", turnEvents);
  expect(scores).toEqual(langfuseTurnScores("sb-score", turnEvents));
  expect(scores.map(({ name, value, dataType }) => ({ name, value, dataType }))).toEqual([
    { name: "turn_success", value: 1, dataType: "BOOLEAN" },
    { name: "tool_error_rate", value: 0.5, dataType: "NUMERIC" },
    { name: "ttft_ms", value: 120, dataType: "NUMERIC" },
    { name: "pr_linked", value: 1, dataType: "BOOLEAN" },
  ]);
  expect(scores.every((s) => /^[0-9a-f]{32}$/.test(s.id)) && new Set(scores.map((s) => s.id)).size === 4).toBe(true);

  const { db, counters } = await settledBoatTurn("turn");
  await db.query(`update sandboxes set external_ref='GH-4331', pull_requests=$1::jsonb where task_prompt_id='turn'`, [
    JSON.stringify([prFix("org/app", 7, "open", "feat/x")]),
  ]);
  const sent: { url: string; body: string }[] = [];
  const exporter = createLangfuse(
    db,
    key,
    (async (url, init) => {
      const href = String(url);
      sent.push({ url: href, body: String(init?.body ?? "") });
      return new Response(null, { status: href.endsWith("/scores") ? 500 : 200 });
    }) as typeof fetch,
    { sleep: async () => {} },
  );
  expect(await runExport(db, exporter, new AbortController().signal)).toBe(true);
  expect(sent[0]?.url).toBe("https://langfuse.test/api/public/otel/v1/traces");
  expect(sent[0]?.body).toContain("codex · org/app #7");
  expect(sent[0]?.body).toContain("GH-4331");
  expect(sent.slice(1).map((r) => [r.url, JSON.parse(r.body)])).toMatchObject([
    ["https://langfuse.test/api/public/scores", { name: "turn_success", value: 0, dataType: "BOOLEAN" }],
    ["https://langfuse.test/api/public/scores", { name: "pr_linked", value: 1, dataType: "BOOLEAN" }],
    ["https://langfuse.test/api/public/scores", { name: "turn_success", value: 0, dataType: "BOOLEAN" }],
    ["https://langfuse.test/api/public/scores", { name: "pr_linked", value: 1, dataType: "BOOLEAN" }],
  ]);
  expect(await counters()).toEqual([{ exported: "1", failed: "0" }]);
  const outcome = (
    await db.query<{ outcome: Record<string, unknown> }>("select outcome from jobs where kind='langfuse_export'")
  ).rows[0]!.outcome;
  expect(outcome).toMatchObject({ result: "exported", scoresFailed: 2 });
});

test("usage_details exports disjoint buckets per harness without double counting", () => {
  const turnEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p1", kind: "prompt", status: "running", text: "hi" },
    { id: "e", at: 1200, promptId: "p1", kind: "prompt", status: "finished", text: "hi" },
  ];
  const usageFor = (harness: string, row: Parameters<typeof langfuseSpans>[2][number]) =>
    JSON.parse(
      attr(
        langfuseSpans("sb", turnEvents, [row], false, {}, { harness }).find(
          (s) => attr(s, "langfuse.observation.type") === "generation",
        )!,
        "langfuse.observation.usage_details",
      )!,
    );
  const full = {
    promptId: "p1",
    model: "m1",
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 600,
    cacheWriteTokens: 100,
    reasoningTokens: 80,
  };
  const shared = { cache_read_input_tokens: 600, cache_creation_input_tokens: 100, reasoning: 80 };
  expect(usageFor("codex", full)).toEqual({ input: 300, output: 120, ...shared });
  expect(usageFor("claude", full)).toEqual({ input: 1000, output: 120, ...shared });
  expect(usageFor("opencode", full)).toEqual({ input: 1000, output: 120, ...shared });
  expect(usageFor("antigravity", full)).toEqual({ input: 1000, output: 120, ...shared });
  const agRow = {
    promptId: "p1",
    model: "gemini-4-neon",
    inputTokens: null,
    outputTokens: 39,
    cachedTokens: null,
    reasoningTokens: 32,
  };
  expect(usageFor("antigravity", agRow)).toEqual({ output: 7, reasoning: 32 });
  expect(
    usageFor("codex", { promptId: "p1", model: "m1", inputTokens: 300, outputTokens: 60, cachedTokens: 90 }),
  ).toEqual({ input: 210, output: 60, cache_read_input_tokens: 90 });
  expect(
    usageFor("codex", {
      promptId: "p1",
      model: "m1",
      inputTokens: 50,
      outputTokens: 10,
      cachedTokens: 80,
      reasoningTokens: 20,
    }),
  ).toEqual({ input: 0, output: 0, cache_read_input_tokens: 80, reasoning: 20 });
});

test("ACP tool updates preserve invoked tool names, skip empty tool-only frames in rootOut, and compute tool-first TTFT", () => {
  const msg = (id: string, at: number, text: string, tools: Extract<AgentEvent, { kind: "message" }>["tools"]) =>
    ({
      id,
      at,
      promptId: "p1",
      kind: "message",
      partial: false,
      text,
      tools,
    }) satisfies AgentEvent;
  const acpEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p1", kind: "prompt", status: "running", text: "check" },
    msg("t1-call", 1100, "", [{ id: "tc1", name: "run_command", input: { cmd: "ls" } }]),
    msg("t1-res", 1200, "", [{ id: "tc1", name: "tool_result", result: { isError: false, output: "ok" } }]),
    msg("t2-call", 1250, "", [{ id: "tc2", name: "read_file", input: { path: "a.ts" } }]),
    msg("t2-res", 1300, "", [{ id: "tc2", name: "tool", result: { isError: false, output: "data" } }]),
    msg("reply", 1400, "All done.", []),
    { id: "e", at: 1500, promptId: "p1", kind: "prompt", status: "finished", text: "check" },
  ];
  const spans = langfuseSpans("sb", acpEvents, [], true, {}, { harness: "antigravity" });
  const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  expect(spans.filter((s) => attr(s, "langfuse.observation.type") === "tool").map((s) => s.name)).toEqual([
    "run_command",
    "read_file",
  ]);
  expect([attr(root, "langfuse.observation.output"), attr(root, "langfuse.trace.metadata.ttft_ms")]).toEqual([
    "All done.",
    "100",
  ]);
  expect(langfuseTurnScores("sb", acpEvents).find((s) => s.name === "ttft_ms")?.value).toBe(100);

  const toolOnlyRoot = langfuseSpans("sb", [...acpEvents.slice(0, 3), acpEvents.at(-1)!], [], true).find(
    (s) => attr(s, "langfuse.observation.type") === "agent",
  )!;
  expect([
    attr(toolOnlyRoot, "langfuse.observation.output"),
    attr(toolOnlyRoot, "langfuse.trace.metadata.ttft_ms"),
  ]).toEqual([undefined, "100"]);
});

test("Langfuse logs secret-free failures, retries 5xx/429/timeout with capped backoff, and fails fast on 400/401/403", async () => {
  const baseMs = 1_700_000_000_000;
  const { db, counters, org } = await settledBoatTurn("transient");
  const logs: string[] = [];
  const replies: (() => Response)[] = [
    () => new Response("err", { status: 503 }),
    () => new Response("slow", { status: 429 }),
    () => {
      throw new DOMException("secret_placeholder timed out", "TimeoutError");
    },
    () => new Response("gw", { status: 502 }),
    () => new Response("down", { status: 500 }),
    () => new Response("down", { status: 503 }),
    () => new Response("slow", { status: 429 }),
    () => new Response("down", { status: 500 }),
  ];
  let idx = 0;
  const exporter = createLangfuse(db, key, (async (_u, _i) => replies[idx++]!()) as typeof fetch, {
    logError: (line) => logs.push(line),
    now: () => baseMs,
  });
  const jobState = async () =>
    (
      await db.query<{ state: string; run_after: Date }>(
        "select state, run_after from jobs where kind='langfuse_export' and org_id=$1",
        [org],
      )
    ).rows[0]!;
  let totalDelayMs = 0;
  for (const baseDelay of [10_000, 20_000, 40_000, 80_000, 160_000, 240_000, 240_000]) {
    expect(await runExport(db, exporter)).toBe(true);
    const st = await jobState();
    const actualDelay = st.run_after.getTime() - baseMs;
    expect(st.state).toBe("queued");
    expect(actualDelay).toBeGreaterThanOrEqual(baseDelay);
    expect(actualDelay).toBeLessThan(baseDelay + Math.floor(baseDelay * 0.1));
    totalDelayMs += actualDelay;
    expect(await counters()).toEqual([]);
    await db.query("update jobs set run_after=now()-interval '1 second' where kind='langfuse_export'");
  }
  expect(totalDelayMs).toBeGreaterThanOrEqual(790_000);
  expect(totalDelayMs).toBeLessThanOrEqual(900_000);
  expect(await runExport(db, exporter)).toBe(true);
  expect((await jobState()).state).toBe("failed");
  expect(await counters()).toEqual([{ exported: "0", failed: "1" }]);
  expect(logs).toHaveLength(8);
  expect([logs[0], logs[1], logs[2]]).toEqual([
    expect.stringContaining(`status=503 orgId=${org} sandboxId=`),
    expect.stringContaining("status=429"),
    expect.stringContaining("reason=TimeoutError"),
  ]);
  expect(logs.join("\n")).not.toContain("secret_placeholder");
  expect(logs.join("\n")).not.toContain("public_placeholder");

  for (const status of [400, 401, 403]) {
    const ff = await settledBoatTurn(`ff-${status}`);
    const ffLogs: string[] = [];
    const ffExporter = createLangfuse(
      ff.db,
      key,
      (async (_u, _i) => new Response("nope", { status })) as typeof fetch,
      {
        logError: (line) => ffLogs.push(line),
        now: () => baseMs,
      },
    );
    expect(await runExport(ff.db, ffExporter)).toBe(true);
    const row = (
      await ff.db.query<{ state: string; attempts: number }>(
        "select state, attempts from jobs where kind='langfuse_export' and org_id=$1",
        [ff.org],
      )
    ).rows[0]!;
    expect(row).toEqual({ state: "failed", attempts: 1 });
    expect(await ff.counters()).toEqual([{ exported: "0", failed: "1" }]);
    expect(ffLogs[0]).toContain(`status=${status}`);
  }
});

test("Langfuse settings route maps AuthUnavailable and DB errors to 503 and oversized bodies to 413", async () => {
  const { db, people } = await database();
  const adminAuth = async () => ({
    ok: true as const,
    caller: { userId: people.admin, via: "service" as const, orgs: [{ orgId: people.org, role: "admin" as const }] },
  });
  const unavailRoute = createLangfuse(db, key).route(async () => {
    throw new AuthUnavailable("down");
  });
  expect((await unavailRoute(settingsRequest(people.org, "GET")))?.status).toBe(503);

  const dbLogs: string[] = [];
  const brokenSql: Sql = {
    query: async () => {
      throw new Error("db secret_placeholder boom");
    },
  };
  const brokenRoute = createLangfuse(brokenSql, key, fetch, { logError: (l) => dbLogs.push(l) }).route(adminAuth);
  expect((await brokenRoute(settingsRequest(people.org, "GET")))?.status).toBe(503);
  expect(dbLogs[0]).toContain(`orgId=${people.org}`);
  expect(dbLogs[0]).not.toContain("secret_placeholder");

  const route = createLangfuse(db, key).route(adminAuth);
  const big = JSON.stringify({ publicKey: "a".repeat(20_000), secretKey: "b" });
  const req = (method: string, body: string, suffix = "") =>
    route(new Request(`https://armada.test/api/v1/orgs/${people.org}/langfuse${suffix}`, { method, body }));
  expect([
    (await req("PUT", big))?.status,
    (await req("POST", big, "/test"))?.status,
    (await req("PUT", "bad"))?.status,
  ]).toEqual([413, 413, 400]);
});

test("repo-backed turn export expedites pr_scan and idempotent pr_linked score upsert reuses score identity", async () => {
  const { db, people } = await database();
  const id = crypto.randomUUID();
  const enc = await encryptSecret("fixture_tok", key);
  await db.query(
    `insert into github_connections(user_id,github_id,login,name,refresh_token_enc,access_token_enc,access_expires_at)
     values($1,123,'owner','Owner',$2,$2,now()+interval '1 hour')`,
    [people.owner, enc],
  );
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,task_prompt_id,pull_request_source)
     select $1,g.id,g.org_id,g.owner_id,'boat_pr_race','codex','ready','turn-1',
       jsonb_build_object('connectionEpoch',c.connection_epoch,'repositories',
         jsonb_build_array(jsonb_build_object('url','https://github.com/org/repo.git','dir','repo')))
     from goldens g join github_connections c on c.user_id=g.owner_id where g.owner_id=$2 and g.visibility='private' limit 1`,
    [id, people.owner],
  );
  await db.query("select public.enqueue_webhook_turn($1,'disabled-turn','finished')", [id]);
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'full',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const store = createJobsStore(db);
  const futureRunAfter = new Date(Date.now() + 15 * 60_000);
  await store.enqueue("pr_scan", id, 1, "periodic", null, {
    orgId: people.org,
    maxAttempts: 3,
    runAfter: futureRunAfter,
  });
  await db.query("select public.enqueue_webhook_turn($1,'turn-1','finished')", [id]);

  const sent: { url: string; body: string }[] = [];
  let wakes = 0;
  const unsub = runtimeWakes.subscribe(JOBS_WAKE, () => wakes++);
  const exporter = createLangfuse(db, key, (async (url, init) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(null, { status: 200 });
  }) as typeof fetch);
  try {
    expect(await runExport(db, exporter, new AbortController().signal, store)).toBe(true);
    const { run_after } = (
      await db.query<{ run_after: Date }>("select run_after from jobs where kind='pr_scan' and sandbox_id=$1", [id])
    ).rows[0]!;
    expect([wakes > 0, run_after.getTime() < futureRunAfter.getTime()]).toEqual([true, true]);
    const initial = sent
      .filter((r) => r.url.endsWith("/scores"))
      .map((r) => JSON.parse(r.body))
      .find((s) => s.name === "pr_linked");
    expect(initial).toEqual(langfusePrLinkedScore(id, "turn-1", false));

    const upserts: unknown[] = [];
    const send = (async (_u: Parameters<typeof fetch>[0], init?: RequestInit) => {
      upserts.push(JSON.parse(String(init?.body ?? "")));
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    await db.query("select public.enqueue_webhook_turn($1,'dropped-turn','finished')", [id]);
    await db.query("update org_langfuse set enabled=false where org_id=$1", [people.org]);
    expect(await runExport(db, exporter, new AbortController().signal, store)).toBe(true);
    await db.query("update org_langfuse set enabled=true where org_id=$1", [people.org]);
    expect([await upsertLangfusePrLinkedScores(db, key, id, { send }), upserts]).toEqual([
      1,
      [{ ...initial, value: 1 }],
    ]);
    const timeoutLogs: string[] = [];
    const callerSignal = new AbortController().signal;
    expect(
      await upsertLangfusePrLinkedScores(db, key, id, {
        signal: callerSignal,
        logError: (line) => timeoutLogs.push(line),
        send: Object.assign(async () => Promise.reject(new DOMException("hung", "TimeoutError")), {
          preconnect: fetch.preconnect,
        }),
      }),
    ).toBe(0);
    expect([callerSignal.aborted, timeoutLogs[0]?.includes("reason=TimeoutError")]).toEqual([false, true]);

    wakes = 0;
    await db.query("delete from jobs where kind='pr_scan' and sandbox_id=$1", [id]);
    await db.query("select public.enqueue_webhook_turn($1,'turn-2','finished')", [id]);
    sent.length = 0;
    const overlapExporter = createLangfuse(db, key, (async (url, init) => {
      const href = String(url);
      sent.push({ url: href, body: String(init?.body ?? "") });
      if (href.endsWith("/traces"))
        await db.query("update sandboxes set pull_requests=$2::jsonb where id=$1", [
          id,
          JSON.stringify([prFix("org/repo", 7, "open", "feat/x")]),
        ]);
      return new Response(null, { status: 200 });
    }) as typeof fetch);
    expect(await runExport(db, overlapExporter, new AbortController().signal, store)).toBe(true);
    const turn2PrScores = sent
      .filter((r) => r.url.endsWith("/scores"))
      .map((r) => JSON.parse(r.body) as ReturnType<typeof langfusePrLinkedScore>)
      .filter((s) => s.name === "pr_linked");
    expect(turn2PrScores).toEqual([
      langfusePrLinkedScore(id, "turn-2", false),
      langfusePrLinkedScore(id, "turn-2", true),
    ]);
    expect([
      wakes > 0,
      (await db.query("select state from jobs where kind='pr_scan' and sandbox_id=$1", [id])).rows,
    ]).toEqual([true, [{ state: "queued" }]]);
  } finally {
    unsub();
  }
});

function mockModelsApi() {
  const stored: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const state = { nextId: 1, modelsStatus: 200, failNetwork: false };
  const send = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${u.pathname}`);
      if (state.failNetwork) throw new Error("upstream_secret_network_failure");
      if (u.pathname.startsWith("/api/public/models")) {
        if (state.modelsStatus !== 200) return new Response("upstream_secret_body", { status: state.modelsStatus });
        if (method === "GET") return Response.json({ data: stored, meta: { page: 1, limit: 100, totalPages: 1 } });
        if (method === "POST") {
          const item = {
            id: `m-${state.nextId++}`,
            isLangfuseManaged: false,
            ...JSON.parse(String(init?.body ?? "{}")),
          };
          stored.push(item);
          return Response.json(item);
        }
        if (method === "DELETE") {
          const idx = stored.findIndex((m) => m.id === decodeURIComponent(u.pathname.split("/").pop() ?? ""));
          if (idx >= 0) stored.splice(idx, 1);
          return new Response(null, { status: 204 });
        }
      }
      return new Response(null, { status: 200 });
    },
    { preconnect: fetch.preconnect },
  );
  return { stored, calls, state, send };
}

async function enqueueUsageTurn(db: Sql, ownerId: string, promptId: string, model: string, priced = false) {
  const id = crypto.randomUUID();
  const pricing = priced
    ? {
        schemaVersion: 1,
        basis: "estimated",
        credentialId: null,
        credentialVersion: null,
        capturedAt: "2026-11-28T00:00:00.000Z",
        snapshot: null,
        inputs: null,
        usd: "0.01",
        unknown: null,
      }
    : null;
  const usage = {
    turnCount: 1,
    turns: [{ promptId, model, inputTokens: 10, outputTokens: 20, cachedTokens: null, pricing }],
  };
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime,usage_turns)
     select $1,id,org_id,owner_id,$3,'codex','ready',true,$4::jsonb
     from goldens where owner_id=$2 and visibility='private' limit 1`,
    [id, ownerId, `boat_${promptId}`, JSON.stringify(usage)],
  );
  await db.query("select public.enqueue_webhook_turn($1,$2,'finished')", [id, promptId]);
}

test("Langfuse models admin routes handle GET, sync, PUT create/replace/invalid, DELETE, auth, unconfigured and upstream errors", async () => {
  const { db, people } = await database();
  const mock = mockModelsApi();
  const lf = createLangfuse(db, key, mock.send);
  const roleRoute = (userId: string, role: "admin" | "member") =>
    lf.route(async () => ({ ok: true, caller: { userId, via: "service", orgs: [{ orgId: people.org, role }] } }));
  const adminRoute = roleRoute(people.admin, "admin");
  const memberRoute = roleRoute(people.member, "member");
  const unauthRoute = lf.route(async () => ({ ok: false }));

  expect((await unauthRoute(settingsRequest(people.org, "GET", undefined, "/models")))?.status).toBe(401);
  const checks = [
    ["GET", "/models", undefined],
    ["POST", "/models/sync", undefined],
    ["PUT", "/models", { modelName: "x", matchPattern: "^x$", pricesPerMillion: { input: 1, output: 2 } }],
    ["DELETE", "/models/m-1", undefined],
  ] as const;
  for (const [method, suffix, body] of checks) {
    const mRes = await memberRoute(settingsRequest(people.org, method, body, suffix));
    expect([mRes?.status, mRes?.headers.get("cache-control")]).toEqual([403, "no-store"]);
    const uRes = await adminRoute(settingsRequest(people.org, method, body, suffix));
    expect([uRes?.status, await uRes?.json()]).toEqual([400, { error: "langfuse_not_configured" }]);
  }
  expect([
    (await adminRoute(settingsRequest(people.org, "DELETE", undefined, "/models")))?.status,
    (await adminRoute(settingsRequest(people.org, "GET", undefined, "/models/sync")))?.status,
    (await adminRoute(settingsRequest(people.org, "GET", undefined, "/models/m-1")))?.status,
  ]).toEqual([405, 405, 405]);

  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata',$2)", [
    people.org,
    await encryptConfig(),
  ]);

  const getRes = await adminRoute(settingsRequest(people.org, "GET", undefined, "/models"));
  const getBody = (await getRes?.json()) as { armadaModels: { id: string; status: string }[]; customModels: unknown[] };
  expect([getRes?.status, getRes?.headers.get("cache-control"), getBody.customModels]).toEqual([200, "no-store", []]);
  expect(getBody.armadaModels.find((m) => m.id === "gemini-4-neon")?.status).toBe("unmatched");

  const syncRes = await adminRoute(settingsRequest(people.org, "POST", undefined, "/models/sync"));
  const syncBody = (await syncRes?.json()) as {
    created: string[];
    failed: string[];
    armadaModels: { id: string; status: string }[];
    customModels: { id: string }[];
  };
  expect([syncRes?.status, syncBody.failed, syncBody.customModels.length]).toEqual([200, [], syncBody.created.length]);
  expect(syncBody.created).toEqual(expect.arrayContaining(["gemini-4-neon", "morph-dsv41flash"]));
  expect(syncBody.armadaModels.find((m) => m.id === "gemini-4-neon")?.status).toBe("matched_custom");

  const p = { input: 1.5, output: 6, cacheRead: 0.2 };
  const putRes = await adminRoute(
    settingsRequest(
      people.org,
      "PUT",
      { modelName: "custom-m", matchPattern: "(?i)^custom-m$", pricesPerMillion: p },
      "/models",
    ),
  );
  const created = (await putRes?.json()) as {
    model: { id: string; modelName: string };
    customModels: { id: string }[];
  };
  expect([
    putRes?.status,
    created.model.modelName,
    created.customModels.some((m) => m.id === created.model.id),
  ]).toEqual([200, "custom-m", true]);

  mock.calls.length = 0;
  const repRes = await adminRoute(
    settingsRequest(
      people.org,
      "PUT",
      {
        modelName: "custom-m2",
        matchPattern: "(?i)^custom-m$",
        pricesPerMillion: { input: 2, output: 8 },
        replaceModelId: created.model.id,
      },
      "/models",
    ),
  );
  const replaced = (await repRes?.json()) as { model: { id: string }; customModels: { id: string }[] };
  expect([repRes?.status, mock.calls, replaced.customModels.some((m) => m.id === created.model.id)]).toEqual([
    200,
    ["POST /api/public/models", `DELETE /api/public/models/${created.model.id}`, "GET /api/public/models"],
    false,
  ]);

  const rawPut = (body: string) =>
    adminRoute(new Request(`https://armada.test/api/v1/orgs/${people.org}/langfuse/models`, { method: "PUT", body }));
  for (const bad of [
    "not-json",
    JSON.stringify({ modelName: "x", matchPattern: "(?i)[broken", pricesPerMillion: { input: 1, output: 2 } }),
    JSON.stringify({ modelName: "x", matchPattern: "^x$", pricesPerMillion: { input: -1, output: 2 } }),
    JSON.stringify({ modelName: "", matchPattern: "^x$", pricesPerMillion: { input: 1, output: 2 } }),
  ]) {
    const res = await rawPut(bad);
    expect([res?.status, await res?.json()]).toEqual([400, { error: "invalid_model_pricing" }]);
  }
  const big = await rawPut(JSON.stringify({ modelName: "a".repeat(20_000), matchPattern: "^a$", pricesPerMillion: p }));
  expect([big?.status, await big?.json()]).toEqual([413, { error: "request_too_large" }]);

  const delRes = await adminRoute(settingsRequest(people.org, "DELETE", undefined, `/models/${replaced.model.id}`));
  expect([delRes?.status, delRes?.headers.get("cache-control"), await delRes?.text()]).toEqual([204, "no-store", ""]);
  const badDel = await adminRoute(settingsRequest(people.org, "DELETE", undefined, "/models/%E0%A4%A"));
  expect([badDel?.status, await badDel?.json()]).toEqual([400, { error: "invalid_model_pricing" }]);

  for (const [status, err] of [
    [401, "langfuse_rejected"],
    [403, "langfuse_rejected"],
    [500, "langfuse_unreachable"],
  ] as const) {
    mock.state.modelsStatus = status;
    const res = await adminRoute(settingsRequest(people.org, "GET", undefined, "/models"));
    const text = await res?.text();
    expect([res?.status, JSON.parse(text ?? "{}"), text?.includes("upstream_secret")]).toEqual([
      502,
      { error: err },
      false,
    ]);
  }
  mock.state.modelsStatus = 200;
  mock.state.failNetwork = true;
  const netRes = await adminRoute(settingsRequest(people.org, "POST", undefined, "/models/sync"));
  const netText = await netRes?.text();
  expect([netRes?.status, JSON.parse(netText ?? "{}"), netText?.includes("upstream_secret")]).toEqual([
    502,
    { error: "langfuse_unreachable" },
    false,
  ]);
});

test("exportTurn auto-syncs unpriced Armada models before OTLP export, caches by TTL, and never fails traces", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const mock = mockModelsApi();
  const logs: string[] = [];
  let nowMs = 1_700_000_000_000;
  const exporter = createLangfuse(db, key, mock.send, { logError: (l) => logs.push(l), now: () => nowMs });
  const beforeTrace = () => mock.calls.slice(0, mock.calls.indexOf("POST /api/public/otel/v1/traces"));

  await enqueueUsageTurn(db, people.owner, "p-neon-1", "gemini-4-neon");
  expect(await runExport(db, exporter)).toBe(true);
  expect(beforeTrace()).toEqual(["GET /api/public/models", "POST /api/public/models"]);

  mock.calls.length = 0;
  nowMs += 5 * 60 * 1000;
  await enqueueUsageTurn(db, people.owner, "p-neon-2", "gemini-4-neon");
  expect(await runExport(db, exporter)).toBe(true);
  expect([mock.calls.some((c) => c.includes("/models")), mock.calls[0]]).toEqual([
    false,
    "POST /api/public/otel/v1/traces",
  ]);

  mock.calls.length = 0;
  await enqueueUsageTurn(db, people.owner, "p-morph-1", "armada/morph-dsv41flash");
  expect(await runExport(db, exporter)).toBe(true);
  expect(beforeTrace()).toEqual(["GET /api/public/models", "POST /api/public/models"]);

  mock.calls.length = 0;
  await enqueueUsageTurn(db, people.owner, "p-claude", "claude-sonnet-4-6", true);
  expect(await runExport(db, exporter)).toBe(true);
  expect(mock.calls.some((c) => c.includes("/models"))).toBe(false);

  mock.calls.length = 0;
  nowMs += 10 * 60 * 1000 + 1;
  mock.state.modelsStatus = 500;
  await enqueueUsageTurn(db, people.owner, "p-fail-sync", "gemini-4-neon");
  expect(await runExport(db, exporter)).toBe(true);
  expect(mock.calls.slice(0, 2)).toEqual(["GET /api/public/models", "POST /api/public/otel/v1/traces"]);
  expect([logs[0]?.includes("reason=LangfuseModelsError"), logs.join("\n").includes("secret")]).toEqual([true, false]);
});

test("PUT /langfuse with enabled=true runs bounded best-effort model sync and succeeds even when /models fails", async () => {
  const { db, people } = await database();
  const mock = mockModelsApi();
  const logs: string[] = [];
  const lf = createLangfuse(db, key, mock.send, { logError: (l) => logs.push(l) });
  const route = lf.route(async () => ({
    ok: true,
    caller: { userId: people.admin, via: "service", orgs: [{ orgId: people.org, role: "admin" }] },
  }));
  const timeoutSpy = spyOn(AbortSignal, "timeout");
  try {
    const okRes = await route(
      settingsRequest(people.org, "PUT", {
        enabled: true,
        host: "https://langfuse.test",
        publicKey: "public_placeholder",
        secretKey: "secret_placeholder",
      }),
    );
    expect([okRes?.status, await okRes?.json()]).toEqual([200, { enabled: true, contentMode: "metadata" }]);
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    expect([mock.calls[0], mock.calls.includes("POST /api/public/models")]).toEqual(["GET /api/public/models", true]);
  } finally {
    timeoutSpy.mockRestore();
  }

  mock.calls.length = 0;
  await enqueueUsageTurn(db, people.owner, "p-cached", "gemini-4-neon");
  expect(await runExport(db, lf)).toBe(true);
  expect(mock.calls.some((c) => c.includes("/models"))).toBe(false);

  const neonId = String(mock.stored.find((m) => m.modelName === "armada:gemini-4-neon")?.id ?? "m-1");
  expect((await route(settingsRequest(people.org, "DELETE", undefined, `/models/${neonId}`)))?.status).toBe(204);
  mock.calls.length = 0;
  await enqueueUsageTurn(db, people.owner, "p-after-del", "gemini-4-neon");
  expect(await runExport(db, lf)).toBe(true);
  expect(mock.calls.slice(0, 2)).toEqual(["GET /api/public/models", "POST /api/public/models"]);

  mock.state.modelsStatus = 500;
  mock.calls.length = 0;
  const failRes = await route(settingsRequest(people.org, "PUT", { enabled: true, contentMode: "full" }));
  expect([failRes?.status, await failRes?.json(), mock.calls]).toEqual([
    200,
    { enabled: true, contentMode: "full" },
    ["GET /api/public/models"],
  ]);
  expect([logs[0]?.includes("reason=LangfuseModelsError"), logs.join("\n").includes("secret")]).toEqual([true, false]);
});

test("generation spans propagate user email and breakdown metadata while preserving contentWithheld", () => {
  const turnEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p1", kind: "prompt", status: "running", text: "go" },
    { id: "e", at: 1200, promptId: "p1", kind: "prompt", status: "finished", text: "go" },
  ];
  const usage = [{ promptId: "p1", model: "claude-sonnet-4-6", inputTokens: 10, outputTokens: 20, cachedTokens: null }];
  const ctx = {
    orgId: "org-1",
    ownerId: "user-1",
    ownerEmail: " Stan@Example.COM ",
    provider: "modal",
    harness: "antigravity",
    templateName: "pr-fixer",
    pullRequests: [prFix("The-Vibe-Company/armada", 123, "open", "feat/lf")],
  };
  const genOf = (spans: OtlpSpan[]) => spans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;

  const trustedSpans = langfuseSpans("sb-1", turnEvents, usage, false, {}, ctx);
  const [trustedRoot, trustedGen] = [spanOf(trustedSpans, "agent"), genOf(trustedSpans)];
  expect([
    attr(trustedRoot, "langfuse.user.id"),
    attr(trustedRoot, "langfuse.trace.metadata.owner_id"),
    attr(trustedRoot, "langfuse.trace.metadata.user_email"),
    attr(trustedRoot, "langfuse.trace.metadata.owner_email"),
    attr(trustedGen, "langfuse.observation.metadata.harness"),
    attr(trustedGen, "langfuse.observation.metadata.provider"),
    attr(trustedGen, "langfuse.observation.metadata.org_id"),
    attr(trustedGen, "langfuse.observation.metadata.owner_id"),
    attr(trustedGen, "langfuse.observation.metadata.user_email"),
    attr(trustedGen, "langfuse.observation.metadata.repo"),
    attr(trustedGen, "langfuse.observation.metadata.repo_url"),
    attr(trustedRoot, "langfuse.trace.metadata.repo_url"),
    attr(trustedGen, "langfuse.observation.metadata.template_name"),
    attr(trustedGen, "langfuse.observation.model.name"),
    Boolean(attr(trustedGen, "langfuse.observation.metadata.usage")),
  ]).toEqual([
    "stan@example.com",
    "user-1",
    "stan@example.com",
    undefined,
    "antigravity",
    "modal",
    "org-1",
    "user-1",
    "stan@example.com",
    "The-Vibe-Company/armada",
    "https://github.com/The-Vibe-Company/armada",
    "https://github.com/The-Vibe-Company/armada",
    "pr-fixer",
    "claude-sonnet-4-6",
    true,
  ]);

  const withheldSpans = langfuseSpans(
    "sb-1",
    turnEvents,
    usage,
    false,
    { contentWithheld: "application_secret_bindings" },
    ctx,
  );
  const [withheldRoot, withheldGen] = [spanOf(withheldSpans, "agent"), genOf(withheldSpans)];
  expect([
    attr(withheldRoot, "langfuse.user.id"),
    attr(withheldRoot, "langfuse.trace.metadata.owner_id"),
    attr(withheldRoot, "langfuse.trace.metadata.user_email"),
    attr(withheldRoot, "langfuse.trace.metadata.repo_url"),
    attr(withheldGen, "langfuse.observation.metadata.harness"),
    attr(withheldGen, "langfuse.observation.metadata.provider"),
    attr(withheldGen, "langfuse.observation.metadata.org_id"),
    attr(withheldGen, "langfuse.observation.metadata.owner_id"),
    attr(withheldGen, "langfuse.observation.metadata.user_email"),
    attr(withheldGen, "langfuse.observation.metadata.repo"),
    attr(withheldGen, "langfuse.observation.metadata.repo_url"),
    attr(withheldGen, "langfuse.observation.metadata.template_name"),
    attr(withheldGen, "langfuse.observation.metadata.usage"),
    attr(withheldGen, "langfuse.observation.model.name"),
  ]).toEqual([
    "stan@example.com",
    "user-1",
    "stan@example.com",
    "https://github.com/The-Vibe-Company/armada",
    "antigravity",
    "modal",
    "org-1",
    "user-1",
    "stan@example.com",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);

  const fallbackSpans = langfuseSpans("sb-1", turnEvents, usage, false, {}, { ...ctx, ownerEmail: "   " });
  const [fallbackRoot, fallbackGen] = [spanOf(fallbackSpans, "agent"), genOf(fallbackSpans)];
  expect([
    attr(fallbackRoot, "langfuse.user.id"),
    attr(fallbackRoot, "langfuse.trace.metadata.owner_id"),
    attr(fallbackRoot, "langfuse.trace.metadata.user_email"),
    attr(fallbackGen, "langfuse.observation.metadata.owner_id"),
    attr(fallbackGen, "langfuse.observation.metadata.user_email"),
  ]).toEqual(["user-1", "user-1", undefined, "user-1", undefined]);
});

test("exportTurn resolves auth.users.email for langfuse.user.id and generation metadata with owner_id fallback", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const traceBodies: { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }[] = [];
  const exporter = createLangfuse(db, key, (async (url, init) => {
    if (String(url).endsWith("/traces")) traceBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(null, { status: 200 });
  }) as typeof fetch);

  await db.query("update auth.users set email=' Stan@Example.COM ' where id=$1", [people.owner]);
  await enqueueUsageTurn(db, people.owner, "p-email", "claude-sonnet-4-6", true);
  expect(await runExport(db, exporter)).toBe(true);
  const emailSpans = traceBodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
  const emailRoot = emailSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const emailGen = emailSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect([
    attr(emailRoot, "langfuse.user.id"),
    attr(emailRoot, "langfuse.trace.metadata.user_email"),
    attr(emailRoot, "langfuse.trace.metadata.owner_id"),
    attr(emailRoot, "langfuse.trace.metadata.owner_email"),
    attr(emailGen, "langfuse.observation.metadata.user_email"),
    attr(emailGen, "langfuse.observation.metadata.owner_id"),
    attr(emailGen, "langfuse.observation.metadata.org_id"),
    attr(emailGen, "langfuse.observation.metadata.harness"),
    attr(emailGen, "langfuse.observation.metadata.provider"),
  ]).toEqual([
    "stan@example.com",
    "stan@example.com",
    people.owner,
    undefined,
    "stan@example.com",
    people.owner,
    people.org,
    "codex",
    "boat",
  ]);

  for (const [promptId, email] of [
    ["p-null", null],
    ["p-blank", "   "],
  ] as const) {
    traceBodies.length = 0;
    await db.query("update auth.users set email=$2 where id=$1", [people.owner, email]);
    await enqueueUsageTurn(db, people.owner, promptId, "claude-sonnet-4-6", true);
    expect(await runExport(db, exporter)).toBe(true);
    const spans = traceBodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
    const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
    const gen = spans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
    expect([
      attr(root, "langfuse.user.id"),
      attr(root, "langfuse.trace.metadata.owner_id"),
      attr(root, "langfuse.trace.metadata.user_email"),
      attr(gen, "langfuse.observation.metadata.owner_id"),
      attr(gen, "langfuse.observation.metadata.user_email"),
    ]).toEqual([people.owner, people.owner, undefined, people.owner, undefined]);
  }
});

test("resolveLangfuseContext derives canonical GitHub repo_url across repository sources", () => {
  expect(
    resolveLangfuseContext({
      repositoryDir: "api",
      repositories: [
        { url: "https://gitlab.example/org/ignored.git", dir: "web" },
        { url: "git@github.com:The-Vibe-Company/armada.git", dir: "api", branch: "main" },
      ],
    }),
  ).toMatchObject({
    repo: "The-Vibe-Company/armada",
    repoUrl: "https://github.com/The-Vibe-Company/armada",
    branch: "main",
  });

  expect(
    resolveLangfuseContext({
      pullRequestSource: { repositories: [{ url: "ssh://git@github.com/org/primary.git" }] },
      repositories: [{ url: "https://github.com/org/fallback.git" }],
    }),
  ).toMatchObject({
    repo: "org/primary",
    repoUrl: "https://github.com/org/primary",
  });

  expect(
    resolveLangfuseContext({
      repositories: [{ url: "https://gitlab.example/org/not-github.git" }],
      resourceProject: {
        version: 1,
        url: "https://github.com/org/resource-repo.git",
        dir: "resource-repo",
        branch: "dev",
      },
    }),
  ).toMatchObject({
    repo: "org/resource-repo",
    repoUrl: "https://github.com/org/resource-repo",
    branch: "dev",
  });

  expect(
    resolveLangfuseContext({
      repositories: [{ url: "https://gitlab.example/org/not-github.git" }],
    }),
  ).toEqual({});

  expect(
    resolveLangfuseContext(
      {
        repositories: [{ url: "https://github.com/The-Vibe-Company/armada.git" }],
        taskOutcome: { state: "ready", prUrl: "https://github.com/org/untrusted/pull/7" },
      },
      [],
      { promptId: "t1", contentWithheld: true },
    ),
  ).toEqual({
    repo: "The-Vibe-Company/armada",
    repoUrl: "https://github.com/The-Vibe-Company/armada",
  });
});

test("exportTurn resolves repo_url from goldens.config->'repos' and runtime_github_capabilities", async () => {
  const { db, people } = await database();
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata',$2)", [
    people.org,
    await encryptConfig(),
  ]);
  const traceBodies: { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }[] = [];
  const exporter = createLangfuse(db, key, (async (url, init) => {
    if (String(url).endsWith("/traces")) traceBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(null, { status: 200 });
  }) as typeof fetch);

  await db.query(
    `update goldens set config=jsonb_build_object('repos',
       jsonb_build_array(jsonb_build_object('url','https://github.com/The-Vibe-Company/armada.git','dir','armada','branch','main')))
     where owner_id=$1 and visibility='private'`,
    [people.owner],
  );
  await enqueueUsageTurn(db, people.owner, "p-golden-repo", "claude-sonnet-4-6", true);
  expect(await runExport(db, exporter)).toBe(true);
  const goldenSpans = traceBodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
  const goldenRoot = goldenSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const goldenGen = goldenSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect([
    attr(goldenRoot, "langfuse.trace.metadata.repo"),
    attr(goldenRoot, "langfuse.trace.metadata.repo_url"),
    attr(goldenGen, "langfuse.observation.metadata.repo"),
    attr(goldenGen, "langfuse.observation.metadata.repo_url"),
  ]).toEqual([
    "The-Vibe-Company/armada",
    "https://github.com/The-Vibe-Company/armada",
    "The-Vibe-Company/armada",
    "https://github.com/The-Vibe-Company/armada",
  ]);

  traceBodies.length = 0;
  const capSandboxId = crypto.randomUUID();
  const usage = {
    turnCount: 1,
    turns: [
      { promptId: "p-cap-repo", model: "claude-sonnet-4-6", inputTokens: 10, outputTokens: 20, cachedTokens: null },
    ],
  };
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime,usage_turns)
     select $1,id,org_id,owner_id,'boat_cap_repo','codex','ready',true,$3::jsonb
     from goldens where owner_id=$2 and visibility='private' limit 1`,
    [capSandboxId, people.owner, JSON.stringify(usage)],
  );
  await db.query(
    `insert into runtime_github_capabilities(sandbox_id,epoch,revision,hash,binding,expires_at)
     values
       ($1,1,1,$2,jsonb_build_object('repositories',jsonb_build_array(jsonb_build_object('url','git@github.com:org/older.git'))),now()+interval '1 hour'),
       ($1,2,1,$3,jsonb_build_object('repositories',jsonb_build_array(jsonb_build_object('url','git@github.com:org/cap-repo.git'))),now()+interval '1 hour')`,
    [capSandboxId, "a".repeat(64), "b".repeat(64)],
  );
  await db.query("select public.enqueue_webhook_turn($1,'p-cap-repo','finished')", [capSandboxId]);
  expect(await runExport(db, exporter)).toBe(true);
  const capSpans = traceBodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
  const capRoot = capSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const capGen = capSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect([
    attr(capRoot, "langfuse.trace.metadata.repo"),
    attr(capRoot, "langfuse.trace.metadata.repo_url"),
    attr(capGen, "langfuse.observation.metadata.repo_url"),
  ]).toEqual(["org/cap-repo", "https://github.com/org/cap-repo", "https://github.com/org/cap-repo"]);

  traceBodies.length = 0;
  await db.query("update goldens set config='{}'::jsonb where owner_id=$1 and visibility='private'", [people.owner]);
  await enqueueUsageTurn(db, people.owner, "p-no-repo", "claude-sonnet-4-6", true);
  expect(await runExport(db, exporter)).toBe(true);
  const noRepoSpans = traceBodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
  const noRepoRoot = noRepoSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const noRepoGen = noRepoSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect([
    attr(noRepoRoot, "langfuse.trace.metadata.repo"),
    attr(noRepoRoot, "langfuse.trace.metadata.repo_url"),
    attr(noRepoGen, "langfuse.observation.metadata.repo_url"),
  ]).toEqual([undefined, undefined, undefined]);
});

test("TOOL spans preserve individual duration_ms without trace duration_ms collision across harnesses", () => {
  const turnEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p-dur", kind: "prompt", status: "running", text: "run tools" },
    {
      id: "t1-start",
      at: 1200,
      promptId: "p-dur",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "tc-1", name: "read_file", input: { path: "a.ts" } }],
    },
    {
      id: "t1-end",
      at: 1320,
      promptId: "p-dur",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "tc-1", name: "tool_result", result: { isError: false, output: "ok" } }],
    },
    {
      id: "t2-start",
      at: 2000,
      promptId: "p-dur",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "tc-2", name: "bash", input: { cmd: "ls" } }],
    },
    {
      id: "t2-end",
      at: 2450,
      promptId: "p-dur",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "tc-2", name: "tool_result", result: { isError: false, output: "done" } }],
    },
    { id: "e", at: 6000, promptId: "p-dur", kind: "prompt", status: "finished", text: "run tools" },
  ];
  const mergedMetadata = (span: OtlpSpan) => {
    const obs: Record<string, string | undefined> = {};
    const trace: Record<string, string | undefined> = {};
    for (const a of span.attributes) {
      if (a.key.startsWith("langfuse.observation.metadata."))
        obs[a.key.slice("langfuse.observation.metadata.".length)] = a.value.stringValue;
      else if (a.key.startsWith("langfuse.trace.metadata."))
        trace[a.key.slice("langfuse.trace.metadata.".length)] = a.value.stringValue;
    }
    return { ...obs, ...trace };
  };
  for (const harness of ["claude", "codex", "antigravity", "opencode"]) {
    const spans = langfuseSpans("sb-dur", turnEvents, [], false, {}, { harness });
    const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
    const toolSpans = spans.filter((s) => attr(s, "langfuse.observation.type") === "tool");
    expect(toolSpans).toHaveLength(2);
    expect([
      attr(root, "langfuse.trace.metadata.turn_duration_ms"),
      attr(root, "langfuse.trace.metadata.duration_ms"),
      attr(root, "langfuse.observation.metadata.duration_ms"),
    ]).toEqual(["5000", undefined, "5000"]);
    for (const [tool, expectedDuration] of [
      [toolSpans[0]!, "120"],
      [toolSpans[1]!, "450"],
    ] as const) {
      expect([
        attr(tool, "langfuse.trace.metadata.duration_ms"),
        attr(tool, "langfuse.trace.metadata.turn_duration_ms"),
        attr(tool, "langfuse.observation.metadata.duration_ms"),
        tool.attributes.some((a) => a.key.startsWith("langfuse.trace.") || a.key === "langfuse.session.id"),
      ]).toEqual([undefined, undefined, expectedDuration, false]);
      expect(mergedMetadata(tool)).toMatchObject({ duration_ms: expectedDuration });
    }
  }
});

test("error spans populate safe OTLP status.message while respecting metadata-only and contentWithheld modes", () => {
  const bearer = `Bearer ${"sec".repeat(6)}`;
  const failEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p-err", kind: "prompt", status: "running", text: "go" },
    {
      id: "m1",
      at: 1100,
      promptId: "p-err",
      kind: "message",
      partial: false,
      text: "",
      tools: [
        { id: "ok-tool", name: "read", result: { isError: false, output: "ok" } },
        { id: "str-err", name: "bash", result: { isError: true, output: `exit 1: ${bearer} private_detail` } },
        {
          id: "obj-err",
          name: "mcp_call",
          result: { isError: true, output: { error: { message: "permission denied" } } },
        },
        {
          id: "arr-err",
          name: "mcp_blocks",
          result: { isError: true, output: [{ type: "text", text: "file not found" }] },
        },
        {
          id: "acp-err",
          name: "acp_blocks",
          result: { isError: true, output: [{ type: "content", content: { type: "text", text: "acp stderr" } }] },
        },
        { id: "empty-err", name: "silent_fail", result: { isError: true, output: ["   "] } },
        {
          id: "long-err",
          name: "verbose_fail",
          result: { isError: true, output: `${"z".repeat(498)} ${bearer} ${"é".repeat(20)}` },
        },
      ],
    },
    {
      id: "e",
      at: 1500,
      promptId: "p-err",
      kind: "prompt",
      status: "failed",
      text: "go",
      reason: `upstream auth ${bearer} customer_secret_reason`,
    },
  ];
  const usage = [
    { promptId: "p-err", model: "claude-sonnet-4-6", inputTokens: 10, outputTokens: 5, cachedTokens: null },
  ];

  const fullSpans = langfuseSpans("sb-err", failEvents, usage, true);
  const byName = (spans: OtlpSpan[], name: string) => spans.find((s) => s.name === name)!;
  const rootFull = fullSpans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const genFull = fullSpans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
  expect(rootFull.status).toEqual({ code: 2, message: "upstream auth Bearer *** customer_secret_reason" });
  expect(genFull.status).toEqual({ code: 2, message: "upstream auth Bearer *** customer_secret_reason" });
  expect(byName(fullSpans, "read").status).toEqual({ code: 1 });
  expect(byName(fullSpans, "bash").status).toEqual({ code: 2, message: "exit 1: Bearer *** private_detail" });
  expect(byName(fullSpans, "mcp_call").status).toEqual({ code: 2, message: "permission denied" });
  expect(byName(fullSpans, "mcp_blocks").status).toEqual({ code: 2, message: "file not found" });
  expect(byName(fullSpans, "acp_blocks").status).toEqual({ code: 2, message: "acp stderr" });
  expect(byName(fullSpans, "silent_fail").status).toEqual({ code: 2, message: "tool_error" });
  const verboseStatus = byName(fullSpans, "verbose_fail").status;
  expect(verboseStatus?.code).toBe(2);
  expect(Buffer.byteLength(verboseStatus?.message ?? "")).toBeLessThanOrEqual(512);
  expect(verboseStatus?.message).toContain("Bearer ***");
  expect(verboseStatus?.message).not.toContain("\ufffd");
  expect(JSON.stringify(fullSpans)).not.toContain("secsec");

  for (const [full, marks] of [
    [false, {}],
    [true, { contentWithheld: "application_secret_bindings" }],
  ] as const) {
    const spans = langfuseSpans("sb-err", failEvents, usage, full, marks);
    const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
    const gen = spans.find((s) => attr(s, "langfuse.observation.type") === "generation")!;
    const tools = spans.filter((s) => attr(s, "langfuse.observation.type") === "tool");
    expect(root.status).toEqual({ code: 2, message: "turn_failed" });
    expect(gen.status).toEqual({ code: 2, message: "turn_failed" });
    expect(tools[0]!.status).toEqual({ code: 1 });
    for (const errTool of tools.slice(1)) expect(errTool.status).toEqual({ code: 2, message: "tool_error" });
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain("customer_secret_reason");
    expect(serialized).not.toContain("private_detail");
    expect(serialized).not.toContain("permission denied");
    expect(serialized).not.toContain("file not found");
  }

  const interruptedEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p-int", kind: "prompt", status: "running", text: "go" },
    {
      id: "e",
      at: 1200,
      promptId: "p-int",
      kind: "prompt",
      status: "interrupted",
      text: "go",
      reason: "secret_cancel",
    },
  ];
  expect(langfuseSpans("sb-err", interruptedEvents, [], true)[0]!.status).toEqual({
    code: 2,
    message: "secret_cancel",
  });
  expect(langfuseSpans("sb-err", interruptedEvents, [], false)[0]!.status).toEqual({
    code: 2,
    message: "turn_interrupted",
  });
  expect(
    langfuseSpans("sb-err", interruptedEvents, [], true, { contentWithheld: "application_secret_bindings" })[0]!.status,
  ).toEqual({ code: 2, message: "turn_interrupted" });
  const blankFail = langfuseSpans(
    "sb-err",
    [
      { id: "s", at: 1000, promptId: "p-blank", kind: "prompt", status: "running", text: "go" },
      { id: "e", at: 1200, promptId: "p-blank", kind: "prompt", status: "failed", text: "go", reason: "   " },
    ],
    [],
    true,
  );
  expect(blankFail[0]!.status).toEqual({ code: 2, message: "turn_failed" });
  const finished = langfuseSpans(
    "sb-err",
    [
      { id: "s", at: 1000, promptId: "p-ok", kind: "prompt", status: "running", text: "go" },
      { id: "e", at: 1200, promptId: "p-ok", kind: "prompt", status: "finished", text: "go" },
    ],
    [],
    true,
  );
  expect(finished[0]!.status).toEqual({ code: 1 });
});

test("reused toolCallId across steps creates distinct TOOL spans with accurate durations and counts", () => {
  const reusedEvents: AgentEvent[] = [
    { id: "s", at: 1000, promptId: "p-reuse", kind: "prompt", status: "running", text: "work" },
    {
      id: "m1-start",
      at: 1100,
      promptId: "p-reuse",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "read_file", server: "fs", input: { path: "a.ts" } }],
    },
    {
      id: "m1-prog",
      at: 1150,
      promptId: "p-reuse",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "read_file" }],
    },
    {
      id: "m1-done",
      at: 1250,
      promptId: "p-reuse",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "tool_result", result: { isError: false, output: "contents-a" } }],
    },
    {
      id: "m1-late-update",
      at: 1250,
      promptId: "p-reuse",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "tool_result" }],
    },
    {
      id: "m2-start",
      at: 5000,
      promptId: "p-reuse",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "bash", input: { cmd: "bun test" } }],
    },
    {
      id: "m2-fail",
      at: 5300,
      promptId: "p-reuse",
      kind: "message",
      responseKind: "tool_result",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "tool_result", result: { isError: true, output: "test failed" } }],
    },
    {
      id: "m3-shot",
      at: 8000,
      promptId: "p-reuse",
      kind: "message",
      partial: false,
      text: "",
      tools: [{ id: "call_0", name: "edit_file", input: { path: "b.ts" }, result: { isError: false, output: "ok" } }],
    },
    { id: "e", at: 9000, promptId: "p-reuse", kind: "prompt", status: "finished", text: "work" },
  ];

  const spans = langfuseSpans("sb-reuse", reusedEvents, [], true, {}, { harness: "opencode" });
  const root = spans.find((s) => attr(s, "langfuse.observation.type") === "agent")!;
  const toolSpans = spans.filter((s) => attr(s, "langfuse.observation.type") === "tool");
  expect(toolSpans).toHaveLength(3);
  expect(new Set(toolSpans.map((s) => s.spanId)).size).toBe(3);
  const metaSpans = langfuseSpans("sb-reuse", reusedEvents, [], false, {}, { harness: "opencode" });
  expect(metaSpans.map((s) => s.spanId)).toEqual(spans.map((s) => s.spanId));

  expect(
    toolSpans.map((t) => ({
      name: t.name,
      start: t.startTimeUnixNano,
      end: t.endTimeUnixNano,
      duration: attr(t, "langfuse.observation.metadata.duration_ms"),
      server: attr(t, "langfuse.observation.metadata.mcp_server"),
      input: attr(t, "langfuse.observation.input"),
      output: attr(t, "langfuse.observation.output"),
      status: t.status,
    })),
  ).toEqual([
    {
      name: "read_file",
      start: "1100000000",
      end: "1250000000",
      duration: "150",
      server: "fs",
      input: '{"path":"a.ts"}',
      output: "contents-a",
      status: { code: 1 },
    },
    {
      name: "bash",
      start: "5000000000",
      end: "5300000000",
      duration: "300",
      server: undefined,
      input: '{"cmd":"bun test"}',
      output: "test failed",
      status: { code: 2, message: "test failed" },
    },
    {
      name: "edit_file",
      start: "8000000000",
      end: "8000000000",
      duration: "0",
      server: undefined,
      input: '{"path":"b.ts"}',
      output: "ok",
      status: { code: 1 },
    },
  ]);

  expect([
    attr(root, "langfuse.trace.metadata.tool_count"),
    attr(root, "langfuse.trace.metadata.tool_error_count"),
    attr(root, "langfuse.trace.metadata.turn_duration_ms"),
  ]).toEqual(["3", "1", "8000"]);
  const scores = langfuseTurnScores("sb-reuse", reusedEvents);
  expect(scores.find((s) => s.name === "tool_error_rate")?.value).toBe(0.3333);

  const singleOnly = langfuseSpans(
    "sb-reuse",
    [reusedEvents[0]!, reusedEvents[1]!, reusedEvents[3]!, reusedEvents.at(-1)!],
    [],
    false,
  );
  expect(toolSpans[0]!.spanId).toBe(singleOnly.find((s) => attr(s, "langfuse.observation.type") === "tool")!.spanId);

  const statusTerminated = langfuseSpans(
    "sb-reuse",
    [
      { id: "s", at: 1000, promptId: "p-st", kind: "prompt", status: "running", text: "go" },
      {
        id: "st1",
        at: 1100,
        promptId: "p-st",
        kind: "message",
        partial: false,
        text: "",
        tools: [
          { id: "call_0", name: "first", status: "completed" } as unknown as Extract<
            AgentEvent,
            { kind: "message" }
          >["tools"][number],
        ],
      },
      {
        id: "st2",
        at: 2000,
        promptId: "p-st",
        kind: "message",
        partial: false,
        text: "",
        tools: [{ id: "call_0", name: "second" }],
      },
      { id: "e", at: 2100, promptId: "p-st", kind: "prompt", status: "finished", text: "go" },
    ],
    [],
    true,
  ).filter((s) => attr(s, "langfuse.observation.type") === "tool");
  expect(statusTerminated.map((s) => s.name)).toEqual(["first", "second"]);
});

const parseOtlp = (b: string) =>
  (JSON.parse(b) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!
    .spans;
const spanOf = (spans: OtlpSpan[], type: string) => spans.find((s) => attr(s, "langfuse.observation.type") === type)!;
const encEv = (event: AgentEvent) => encryptSecret(JSON.stringify(event), key);
const jobOf = async (db: Sql, sb: string) =>
  (await db.query("select state,attempts,outcome from jobs where kind='langfuse_export' and sandbox_id=$1", [sb]))
    .rows[0];
const enqTurn = (db: Sql, sb: string, promptId: string) =>
  db.query("select public.enqueue_webhook_turn($1,$2,'finished')", [sb, promptId]);

async function seedReliability(db: Sql, ownerId: string, promptId: string, mode?: "full" | "metadata", pad?: string) {
  const id = crypto.randomUUID();
  const pricing = { schemaVersion: 1, basis: "estimated", usd: "0.025", inputs: pad ? { pad } : null };
  const usage = {
    turnCount: 1,
    turns: [{ promptId, model: "claude-sonnet-4-6", inputTokens: 120, outputTokens: 45, cachedTokens: 10, pricing }],
  };
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime,usage_turns)
     select $1,id,org_id,owner_id,$3,'claude','ready',true,$4::jsonb from goldens where owner_id=$2 and visibility='private' limit 1`,
    [id, ownerId, `boat_${promptId}_${id.slice(0, 6)}`, JSON.stringify(usage)],
  );
  if (mode)
    await db.query(
      `insert into org_langfuse(org_id,enabled,content_mode,config_enc) select org_id,true,$2,$3 from sandboxes where id=$1
       on conflict(org_id) do update set enabled=true,content_mode=excluded.content_mode,config_enc=excluded.config_enc`,
      [id, mode, await encryptConfig()],
    );
  return id;
}

async function recorder() {
  const { db, people } = await database();
  const sent: { url: string; body: string }[] = [];
  const send = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  return { db, people, sent, lf: createLangfuse(db, key, send, { sleep: async () => {} }) };
}

test("turns exceeding 2,000 runtime_events rows export via truncated metadata fallback", async () => {
  const { db, people, sent, lf } = await recorder();
  const sb = await seedReliability(db, people.owner, "many-rows", "full");
  const delta = await encEv({
    id: "d",
    at: 1150,
    promptId: "many-rows",
    kind: "message",
    messageId: "m1",
    textMode: "delta",
    partial: true,
    text: "x",
    tools: [],
  });
  await db.query(
    "insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc) values($1,1,1,'many-rows',$2),($1,2102,1,null,$3)",
    [
      sb,
      await encEv({ id: "s", at: 1000, promptId: "many-rows", kind: "prompt", status: "running", text: "p" }),
      await encEv({ id: "e", at: 2000, promptId: "many-rows", kind: "prompt", status: "finished", text: "p" }),
    ],
  );
  await db.query(
    "insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc) select $1,n,1,null,$2 from generate_series(2,2101) n",
    [sb, delta],
  );
  await enqTurn(db, sb, "many-rows");
  expect(await runExport(db, lf)).toBe(true);
  const [root, gen] = [spanOf(parseOtlp(sent[0]!.body), "agent"), spanOf(parseOtlp(sent[0]!.body), "generation")];
  expect([
    root.startTimeUnixNano,
    root.endTimeUnixNano,
    attr(root, "langfuse.observation.metadata.history_truncated"),
    attr(root, "langfuse.observation.input"),
    attr(gen, "langfuse.observation.usage_details"),
    attr(gen, "langfuse.observation.cost_details"),
    sent.slice(1).map((r) => (JSON.parse(r.body) as { name: string }).name),
    await jobOf(db, sb),
  ]).toEqual([
    "1000000000",
    "2000000000",
    "true",
    undefined,
    '{"input":120,"output":45,"cache_read_input_tokens":10}',
    '{"total":0.025}',
    expect.arrayContaining(["turn_success", "ttft_ms", "pr_linked"]),
    expect.objectContaining({
      state: "done",
      outcome: { promptId: "many-rows", result: "exported", historyTruncated: true, scoresFailed: 0 },
    }),
  ]);
});

test("turns exceeding 4 MiB runtime_events ciphertext still export tokens, cost, and scores", async () => {
  const { db, people, sent, lf } = await recorder();
  const sb = await seedReliability(db, people.owner, "huge-bytes", "full");
  await db.query(
    "insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc) values($1,1,1,'huge-bytes',$2)",
    [sb, Buffer.alloc(4 * 1024 * 1024 + 1024, 0x61)],
  );
  await enqTurn(db, sb, "huge-bytes");
  expect(await runExport(db, lf)).toBe(true);
  const spans = parseOtlp(sent[0]!.body);
  expect([
    attr(spanOf(spans, "agent"), "langfuse.observation.metadata.history_truncated"),
    attr(spanOf(spans, "generation"), "langfuse.observation.cost_details"),
    (await db.query("select exported::text,dropped::text from org_langfuse_export_stats where org_id=$1", [people.org]))
      .rows[0],
  ]).toEqual(["true", '{"total":0.025}', { exported: "1", dropped: "0" }]);
});

test("OTLP body > 4 MiB degrades from full to metadata mode and drops only if metadata exceeds 4 MiB", async () => {
  const { db, people, sent, lf } = await recorder();
  const sb = await seedReliability(db, people.owner, "otlp-big", "full");
  const heavy = { payload: '"'.repeat(14_000) };
  const tools = Array.from({ length: 45 }, (_, i) => ({
    id: `tc-${i}`,
    name: "run",
    input: heavy,
    result: { isError: false, output: heavy },
  }));
  await db.query(
    "insert into runtime_events(sandbox_id,sequence,epoch,counted_prompt_id,event_enc) values($1,1,1,'otlp-big',$2),($1,2,1,null,$3),($1,3,1,null,$4)",
    [
      sb,
      await encEv({ id: "s", at: 1000, promptId: "otlp-big", kind: "prompt", status: "running", text: "go" }),
      await encEv({ id: "t", at: 1100, promptId: "otlp-big", kind: "message", partial: false, text: "", tools }),
      await encEv({ id: "e", at: 2000, promptId: "otlp-big", kind: "prompt", status: "finished", text: "go" }),
    ],
  );
  await enqTurn(db, sb, "otlp-big");
  expect(await runExport(db, lf)).toBe(true);
  const exportedTools = parseOtlp(sent[0]!.body).filter((s) => attr(s, "langfuse.observation.type") === "tool");
  expect([
    Buffer.byteLength(sent[0]!.body) <= 4 * 1024 * 1024,
    exportedTools.length,
    attr(exportedTools[0]!, "langfuse.observation.input"),
  ]).toEqual([true, 45, undefined]);
});

test("OTLP body > 4 MiB even in metadata mode drops with dropReason payload_too_large", async () => {
  const { db, people, sent, lf } = await recorder();
  const sb = await seedReliability(db, people.owner, "meta-big", "metadata", "a".repeat(4 * 1024 * 1024 + 1024));
  await enqTurn(db, sb, "meta-big");
  expect(await runExport(db, lf)).toBe(true);
  expect([sent.length, await jobOf(db, sb)]).toEqual([
    0,
    expect.objectContaining({
      state: "done",
      outcome: { promptId: "meta-big", result: "dropped", dropReason: "payload_too_large" },
    }),
  ]);
});

test("admin GET /langfuse exposes queued, lastError, and dropReasons while non-admin receives only enabled and contentMode", async () => {
  const { db, people } = await database();
  let [nowMs, status] = [1_750_000_000_000, 503];
  const lf = createLangfuse(db, key, (async (_u, _i) => new Response("err", { status })) as typeof fetch, {
    now: () => nowMs,
    sleep: async () => {},
  });
  for (const [promptId, st, disable] of [
    ["p-retry", 503, false],
    ["p-fail", 401, false],
    ["p-drop", 200, true],
  ] as const) {
    nowMs += 5_000;
    status = st;
    const sb = await seedReliability(db, people.owner, promptId, "metadata");
    await enqTurn(db, sb, promptId);
    if (disable) await db.query("update org_langfuse set enabled=false where org_id=$1", [people.org]);
    expect(await runExport(db, lf)).toBe(true);
  }
  await db.query(
    `insert into jobs(kind,org_id,idem_key,state,max_attempts,outcome)
     values('langfuse_export',$1,'other-q','queued',35,'{"promptId":"x"}'::jsonb),
           ('langfuse_export',$1,'other-d','done',35,'{"promptId":"y","result":"dropped","dropReason":"missing_sandbox"}'::jsonb)`,
    [people.otherOrg],
  );
  const readAs = async (userId: string, role: "admin" | "member") =>
    (await lf.route(async () => ({
      ok: true,
      caller: { userId, via: "service", orgs: [{ orgId: people.org, role }] },
    }))(settingsRequest(people.org, "GET")))!.json();
  expect([await readAs(people.admin, "admin"), await readAs(people.member, "member")]).toEqual([
    {
      enabled: false,
      contentMode: "metadata",
      host: "https://langfuse.test",
      publicKey: "public_placeholder",
      configured: true,
      counters: { exported: 0, failed: 1, dropped: 1 },
      lastExportAt: null,
      queued: 1,
      lastError: { reason: "http_401", status: 401, at: new Date(1_750_000_010_000).toISOString() },
      dropReasons: { disabled: 1 },
    },
    { enabled: false, contentMode: "metadata" },
  ]);
});

test("concurrency > 1 with per-org pacing prevents a slow org from starving another org and scores retry once on 429/5xx", async () => {
  const { db, people } = await database();
  await db.query(
    "insert into org_langfuse(org_id,enabled,content_mode,config_enc) values ($1,true,'metadata',$3),($2,true,'metadata',$4)",
    [people.org, people.otherOrg, await encryptConfig("https://slow.test"), await encryptConfig("https://fast.test")],
  );
  const otherGolden = crypto.randomUUID();
  await db.query(
    "insert into goldens(id,org_id,owner_id,name,visibility,config) values($1,$2,$3,'g','org','{}'::jsonb)",
    [otherGolden, people.otherOrg, people.admin],
  );
  const slowGates: (() => void)[] = [];
  const slowStarted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const fastDone = Promise.withResolvers<void>();
  let [slowInFlight, maxSlow, slowIdx, fastScores] = [0, 0, 0, 0];
  const send = (async (url: Parameters<typeof fetch>[0]) => {
    const href = String(url);
    if (href.startsWith("https://slow.test/api/public/otel/v1/traces")) {
      maxSlow = Math.max(maxSlow, ++slowInFlight);
      slowStarted[slowIdx++]?.resolve();
      await new Promise<void>((r) => slowGates.push(r));
      slowInFlight--;
    } else if (href.startsWith("https://fast.test/api/public/otel/v1/traces")) fastDone.resolve();
    else if (href.startsWith("https://fast.test/api/public/scores"))
      return new Response(null, { status: ++fastScores <= 2 ? 429 : 200 });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const lf = createLangfuse(db, key, send, { sleep: async () => {} });
  const slowIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await seedReliability(db, people.owner, `slow-${i}`);
    slowIds.push(id);
    await enqTurn(db, id, `slow-${i}`);
  }
  const fastId = crypto.randomUUID();
  await db.query(
    "insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime) values($1,$2,$3,$4,'boat_fast','codex','ready',true)",
    [fastId, otherGolden, people.otherOrg, people.admin],
  );
  await enqTurn(db, fastId, "fast-0");
  const baseStore = createJobsStore(db);
  const thirdYielded = Promise.withResolvers<void>();
  const store: JobStore = {
    ...baseStore,
    async complete(job, owner, result) {
      const ok = await baseStore.complete(job, owner, result);
      if (job.sandbox_id === slowIds[2] && result.status === "retry" && result.unattempted) thirdYielded.resolve();
      return ok;
    },
  };
  const errors: string[] = [];
  const runner = createJobsRunner(store, { langfuse_export: lf.exportJob }, (l) => errors.push(l));
  const sig = new AbortController().signal;
  for (const gate of [slowStarted[0]!.promise, slowStarted[1]!.promise, thirdYielded.promise, fastDone.promise]) {
    expect(await runner.reconcileOne(sig)).toBe(true);
    await gate;
  }
  expect([lf.exportJob.concurrency, maxSlow, await jobOf(db, slowIds[2]!)]).toEqual([
    4,
    2,
    expect.objectContaining({ state: "queued", attempts: 0 }),
  ]);
  while (slowGates.length) slowGates.shift()!();
  await runner.drain();
  runner.stopAdmission();
  expect([errors, fastScores, await jobOf(db, fastId)]).toEqual([
    [],
    4,
    expect.objectContaining({
      state: "done",
      outcome: expect.objectContaining({ result: "exported", scoresFailed: 0 }),
    }),
  ]);
});

test("row-wise usage, per-bucket cost_details, known model under withheld, nesting, error codes, and scores", () => {
  expect(
    normalizeUsageDetails(
      [
        { promptId: "p", model: "gpt-6.2-sol", inputTokens: 1000, outputTokens: 100, cachedTokens: 600 },
        { promptId: "p", model: "gpt-6.2-sol", inputTokens: 200, outputTokens: 50, cachedTokens: null },
      ],
      "codex",
    ),
  ).toEqual({ input: 600, output: 150, cache_read_input_tokens: 600 });

  const snap = resolvePrice({ provider: "anthropic", model: "claude-sonnet-5-5", customEndpoint: false })!;
  snap.rates = {
    input: "3",
    output: "15",
    cacheRead: "0.3",
    cacheWrite: "3.75",
    cacheWriteOneHour: "6",
    reasoning: null,
  };
  const base = {
    promptId: "p",
    model: "claude-sonnet-5-5",
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 500,
    cacheWriteTokens: 300,
    cacheWriteTokensByTtl: { fiveMinute: 200, oneHour: 100 },
  };
  const pricing = {
    ...priceTurn(base, "claude", snap),
    schemaVersion: 1 as const,
    basis: "api_equivalent" as const,
    credentialId: null,
    credentialVersion: null,
    capturedAt: "2026-12-01T00:00:00Z",
    inputs: null,
  };
  const p = (id: string, at: number, promptId: string, status: "running" | "finished" | "failed", reason?: string) =>
    ({
      id,
      at,
      promptId,
      kind: "prompt" as const,
      status,
      text: "go",
      ...(reason ? { reason } : {}),
    }) satisfies AgentEvent;
  const m = (id: string, at: number, text: string, x?: Partial<Extract<AgentEvent, { kind: "message" }>>) =>
    ({ id, at, promptId: "p", kind: "message" as const, partial: false, text, tools: [], ...x }) satisfies AgentEvent;
  const o = (id: string, at: number, promptId: string, type: string, data: unknown) =>
    ({ id, at, promptId, kind: "other" as const, type, data }) satisfies AgentEvent;

  const withheldGens = langfuseSpans(
    "sb",
    [p("s", 1000, "p", "running"), p("e", 1500, "p", "finished")],
    [
      { ...base, pricing },
      { promptId: "p", model: "secret-custom-model", inputTokens: 10, outputTokens: 5, cachedTokens: null },
    ],
    false,
    { contentWithheld: "secret" },
    { harness: "claude" },
  ).filter((s) => attr(s, "langfuse.observation.type") === "generation");
  expect(JSON.parse(attr(withheldGens[0]!, "langfuse.observation.cost_details")!)).toEqual({
    input: 0.003,
    output: 0.003,
    cache_read_input_tokens: 0.00015,
    cache_creation_input_tokens: 0.00135,
    total: 0.0075,
  });
  expect(withheldGens.map((g) => attr(g, "langfuse.observation.model.name"))).toEqual(["claude-sonnet-5-5", undefined]);

  const subEv: AgentEvent[] = [
    p("s", 1000, "p", "running"),
    m("sub", 1050, "sub prose", {
      model: "claude-haiku-5-5",
      parentToolUseId: "tp",
      tools: [{ id: "tc", name: "Read" }],
    }),
    m("main", 1200, "", { model: "claude-opus-5-5", tools: [{ id: "tp", name: "Agent" }] }),
    m("orph", 1250, "", { parentToolUseId: "missing", tools: [{ id: "to", name: "Grep" }] }),
    o("t1", 1260, "p", "event_truncated", {}),
    o("t2", 1270, "p", "event_truncated", {}),
    m("out", 1400, "main answer"),
    p("e", 1500, "p", "finished"),
  ];
  const subSpans = langfuseSpans(
    "sb",
    subEv,
    [{ promptId: "p", model: null, inputTokens: 10, outputTokens: 5, cachedTokens: null }],
    true,
    {},
    { harness: "claude" },
  );
  const [root, gen, parentOf] = [
    spanOf(subSpans, "agent"),
    spanOf(subSpans, "generation"),
    (n: string) => subSpans.find((s) => s.name === n)!.parentSpanId,
  ];
  expect([
    attr(root, "langfuse.observation.output"),
    attr(root, "langfuse.trace.metadata.ttft_ms"),
    attr(root, "langfuse.observation.metadata.events_truncated_count"),
    attr(gen, "langfuse.observation.model.name"),
    parentOf("Agent"),
    parentOf("Read"),
    parentOf("Grep"),
  ]).toEqual([
    "main answer",
    "200",
    "2",
    "claude-opus-5-5",
    root.spanId,
    subSpans.find((s) => s.name === "Agent")!.spanId,
    root.spanId,
  ]);

  for (const code of "rate_limited usage_limit_exceeded context_length_exceeded authentication_failed:authentication invalid_harness_protocol harness_failed".split(
    " ",
  )) {
    for (const marks of [{}, { contentWithheld: "secret" }]) {
      const r = spanOf(
        langfuseSpans("sb", [p("s", 1000, "pc", "running"), p("e", 1200, "pc", "failed", code)], [], false, marks),
        "agent",
      );
      expect([r.status?.message, attr(r, "langfuse.observation.metadata.failure_reason")]).toEqual([code, code]);
    }
  }
  const scored: AgentEvent[] = [
    p("s1", 1000, "t1", "running"),
    o("rl", 1050, "t1", "armada/modelRateLimit", { delayMs: 500 }),
    { id: "st", at: 1080, promptId: "t1", kind: "steer", text: "pivot" },
    p("e1", 1200, "t1", "finished"),
    p("s2", 2000, "t2", "running"),
    o("ok", 2050, "t2", "rate_limit_event", { rate_limit_info: { status: "allowed" } }),
    o("rt", 2060, "t2", "armada/modelRateLimit", { reason: "model_provider_retry" }),
    p("e2", 2200, "t2", "finished"),
  ];
  expect(
    langfuseTurnScores("sb", scored, { startupMs: 4321.4 }).map((s) => `${s.name}:${s.value}:${s.dataType}`),
  ).toEqual(
    "turn_success:1:BOOLEAN pr_linked:0:BOOLEAN startup_ms:4321:NUMERIC rate_limited:1:BOOLEAN steered:1:BOOLEAN turn_success:1:BOOLEAN pr_linked:0:BOOLEAN".split(
      " ",
    ),
  );
  expect(langfusePrMergedScore("sb", "t1", true)).toMatchObject({ name: "pr_merged", value: 1, dataType: "BOOLEAN" });
});

test("exportTurn joins orchestrator, baseline, docker host, machine_size and emits first-turn-only startup_ms", async () => {
  const { db, people, sent, lf } = await recorder();
  const [pId, cId, oId, hId, iId, gId] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  const { org, owner } = people;
  await db.exec(`
    update goldens set baseline_version=2 where owner_id='${owner}' and visibility='private';
    insert into docker_hosts(id,org_id,owner_id,registration_expires_at,installation_id,hash,name) values('${hId}','${org}','${owner}',now(),'${iId}','${"0".repeat(64)}','mac-mini-01');
    insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,visibility,access_owner_id,machine_size)
      select '${pId}',id,org_id,owner_id,'boat_parent','claude','ready','private','${owner}','{"version":1,"effective":"large"}'::jsonb from goldens where owner_id='${owner}' and visibility='private' limit 1;
    insert into orchestrators(id,org_id,owner_id,sandbox_id,state) values('${oId}','${org}','${owner}','${pId}','ready');
    insert into sandboxes(id,org_id,owner_id,provider,provider_sandbox_id,harness,status,visibility,access_owner_id,boat_runtime,docker_host_id,docker_installation_id,docker_generation,docker_image,machine_size)
      values('${cId}','${org}','${owner}','docker','armada-${iId}-${hId}-${cId}-${gId}','claude','ready','private','${owner}',false,'${hId}','${iId}','${gId}','sha256:${"a".repeat(64)}','{"version":1,"effective":"medium"}'::jsonb);
    insert into orchestrator_children(sandbox_id,orchestrator_id,org_id,owner_id) values('${cId}','${oId}','${org}','${owner}');
    insert into sandbox_launch_stages(sandbox_id,activation,stage,at) values('${cId}',1,'accepted','2026-12-01T00:00:00Z'),('${cId}',1,'harness_ready','2026-12-01T00:00:03.25Z');
  `);
  await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata',$2)", [
    org,
    await encryptConfig(),
  ]);
  const run = async (sb: string, p: string) => {
    sent.length = 0;
    await enqTurn(db, sb, p);
    expect(await runExport(db, lf)).toBe(true);
    return {
      root: spanOf(parseOtlp(sent[0]!.body), "agent"),
      scores: sent.slice(1).map((r) => JSON.parse(r.body) as { name: string; value: number }),
    };
  };
  const m = (r: OtlpSpan, ...ks: string[]) => ks.map((k) => attr(r, `langfuse.trace.metadata.${k}`));
  const [p0, c1, c2] = [await run(pId, "p-turn"), await run(cId, "turn-1"), await run(cId, "turn-2")];
  expect(m(p0.root, "orchestrator_id", "baseline_version", "machine_size")).toEqual([oId, "2", "large"]);
  expect([
    ...m(c1.root, "orchestrator_id", "parent_sandbox_id", "docker_host_name", "machine_size"),
    c1.scores.find((s) => s.name === "startup_ms")?.value,
  ]).toEqual([oId, pId, "mac-mini-01", "medium", 3250]);
  expect(c2.scores.some((s) => s.name === "startup_ms")).toBe(false);
});

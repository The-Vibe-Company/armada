import { expect, mock, spyOn, test } from "bun:test";
import { createMemoryAuthStore, generateToken, sha256Hex } from "@armada/auth";
import { GitHubHydrationError, LaunchError, ProviderError, VaultError } from "@armada/core";
import { sandboxOperations } from "@armada/core/contract";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { callRestSend } from "../src/control-tool-routes.ts";
import { createSqlData } from "../src/data.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { createHandler, type HandlerOptions } from "../src/http.ts";
import { publishedFailure } from "./published-response.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { runtimeFixture } from "./runtime.fixture.ts";
import { bunLikeSql, ENCRYPTION_KEY, PUBLIC_URL } from "./support.ts";

const id = "aaaa1111-1111-4111-8111-111111111111";
const requestId = "bbbb2222-2222-4222-8222-222222222222";
const input = { id, request_id: requestId, prompt: "Continue" };
const receipt = { id, requestId, promptId: "native", conversationId: "thread", status: "queued" } as const;
const steer = { id, promptId: "active", conversationId: "thread", delivery: "restart", mode: null } as const;

async function fixture(
  admit: () => Promise<unknown> = async () => receipt,
  controlResult: unknown = steer,
  sandbox?: {
    people: { owner: string; org: string };
    services: Pick<ControlOptions, "accountTurns" | "dockerControls" | "data" | "runtimeSend">;
  },
) {
  const authStore = createMemoryAuthStore();
  const userId = sandbox?.people.owner ?? crypto.randomUUID();
  const orgId = sandbox?.people.org ?? crypto.randomUUID();
  const other = crypto.randomUUID();
  const now = () => new Date("2026-11-08T12:00:00Z");
  const token = generateToken("service");
  const memberships = [
    { id: orgId, name: "First" },
    { id: other, name: "Second" },
  ];
  for (const org of memberships) authStore.addMembership(userId, { orgId: org.id, name: org.name, role: "member" });
  await authStore.insertToken("service", {
    hash: await sha256Hex(token),
    userId,
    orgId,
    label: "send",
    createdAt: now().toISOString(),
  });
  const accept = mock(admit);
  const get = mock(async () => ({ id, provider: "boat", status: "running" }));
  const data = mock(() => ({ sandboxes: { get } }));
  const invoke = mock(async () => ({ handled: true, result: controlResult }));
  const options = {
    authStore,
    now,
    supabase: {
      supabaseUrl: "https://project.supabase.co",
      anonKey: "anon",
      fetch: async () => Response.json({ id: userId }),
    },
    store: { memberships: async () => memberships },
    providers: {},
    data,
    dockerControls: { invoke },
    accountTurns: { accept },
    ...sandbox?.services,
  } as unknown as ControlOptions;
  const handler = createHandler({
    ...options,
    publicUrl: PUBLIC_URL,
    oauth: { publicUrl: PUBLIC_URL },
    log: () => {},
    routes: [(req: Request) => handleControlRequest(req, options)],
  } as unknown as HandlerOptions);
  function request(path: string, body: object, bearer = token, method = "POST") {
    return handler(
      new Request(PUBLIC_URL + path, {
        method,
        headers: {
          authorization: bearer ? `Bearer ${bearer}` : "",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }
  const rest = (args: object, bearer = token, method = "POST") => request("/api/v1/sandbox/send", args, bearer, method);
  async function mcp(args: object) {
    const response = await request("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send", arguments: args },
    });
    const rpc = (await response.json()) as { result: CallToolResult };
    return rpc.result;
  }
  return { rest, mcp, accept, data, get, invoke, orgId, other, request };
}

test.each([
  ["missing status", { ...receipt, status: undefined }],
  ["wrong sandbox", { ...receipt, id: requestId }],
  ["wrong request", { ...receipt, requestId: id }],
] as const)("send refuses a receipt with %s at both boundaries", async (_, result) => {
  const f = await fixture(async () => result);
  const response = await f.rest(input);
  const mcp = await f.mcp(input);
  expect([response.status, mcp.isError]).toEqual([503, true]);
  expect(publishedFailure().parse(await response.json())).toMatchObject({ error: { code: "internal" } });
  expect(mcp.content).toContainEqual({ type: "text", text: "error code: internal" });
  expect(f.accept).toHaveBeenCalledTimes(2);
  expect(f.invoke).not.toHaveBeenCalled();
});

test.each([
  ["normalized UUIDs", { ...input, id: id.toUpperCase(), request_id: requestId.toUpperCase() }, receipt],
  ["generated request ID", { id, prompt: input.prompt }, receipt],
  ["optional receipt ID", input, { ...receipt, requestId: undefined, status: "running" }],
] as const)("send preserves %s and keeps HTTP correlation separate", async (_, args, expected) => {
  const f = await fixture(async () => expected);
  const response = await f.rest(args);
  expect(response.status).toBe(200);
  const actual = sandboxOperations.sendPrompt.output.parse(await response.json());
  expect(actual).toEqual(expected);
  expect(response.headers.get("server-timing")).toContain("tool_call;dur=");
  expect(response.headers.get("x-request-id")).toBeTruthy();
  expect(response.headers.get("x-request-id")).not.toBe(actual.requestId);
  const mcp = await f.mcp(args);
  expect(mcp.isError).not.toBe(true);
  expect(sandboxOperations.sendPrompt.output.parse(mcp.structuredContent)).toEqual(actual);
  expect(f.accept).toHaveBeenCalledTimes(2);
  expect(f.invoke).not.toHaveBeenCalled();
});

test("only an authenticated POST with an allowed organization reaches REST admission", async () => {
  const f = await fixture();
  expect((await f.rest(input, "", "GET")).status).toBe(405);
  expect((await f.rest(input, "")).status).toBe(401);
  expect((await f.request("/mcp", {}, "")).status).toBe(401);
  expect((await f.rest({ ...input, org: f.other })).status).toBe(403);
  expect(f.data).not.toHaveBeenCalled();
  const args = { ...input, model: "model", reasoning_effort: "high" };
  const session = "fixture.session.signature";
  const response = await f.rest({ ...args, org: "Second", steer: true, extra: true }, session);
  expect(sandboxOperations.sendPrompt.output.parse(await response.json())).toEqual(receipt);
  const actor = expect.objectContaining({ via: "supabase", orgs: [{ orgId: f.other, role: "member" }] });
  expect(f.data).toHaveBeenCalledWith(actor);
  expect(f.accept).toHaveBeenCalledWith(actor, args);
  expect(f.invoke).not.toHaveBeenCalled();
  const sent = await f.mcp({ ...args, org: f.other, steer: false, extra: true });
  expect(sandboxOperations.sendPrompt.output.parse(sent.structuredContent)).toEqual(receipt);
  expect(f.accept).toHaveBeenLastCalledWith(
    expect.objectContaining({ via: "service", orgs: [{ orgId: f.orgId, role: "member" }] }),
    args,
  );
});

test.each(["conversationId", "conversation_id"])("%s cannot select a send or steer conversation", async (selector) => {
  const f = await fixture();
  const args = { ...input, [selector]: null };
  const response = await f.rest(args);
  expect(response.status).toBe(409);
  expect(publishedFailure().parse(await response.json())).toMatchObject({ error: { code: "conflict" } });
  for (const steer of [false, true]) {
    const reply = await f.mcp({ ...args, steer });
    expect(reply.isError).toBe(true);
    expect(reply.content).toContainEqual({ type: "text", text: "error code: conflict" });
  }
  expect(f.get).not.toHaveBeenCalled();
  expect(f.accept).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

test("invalid send input and steer overrides fail before sandbox access", async () => {
  const f = await fixture();
  for (const invalid of [{ prompt: "" }, { request_id: "invalid" }, { id: 42 }]) {
    const response = await f.rest({ ...input, ...invalid });
    expect(response.status).toBe(503);
    expect(publishedFailure().parse(await response.json())).toMatchObject({ error: { code: "internal" } });
    expect((await f.mcp({ ...input, ...invalid })).isError).toBe(true);
  }
  for (const override of [{ model: "model" }, { reasoning_effort: "high" }]) {
    const reply = await f.mcp({ ...input, steer: true, ...override });
    expect(reply.isError).toBe(true);
    expect(reply.content).toContainEqual({ type: "text", text: "error code: invalid_request" });
  }
  expect(f.get).not.toHaveBeenCalled();
  expect(f.accept).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

test("MCP steer targets the running turn with the original request ID and bypasses admission", async () => {
  const f = await fixture();
  const reply = await f.mcp({ ...input, steer: true });
  expect(sandboxOperations.steerSandbox.output.parse(reply.structuredContent)).toEqual(steer);
  expect(f.invoke).toHaveBeenCalledWith(expect.anything(), "steer", { id, text: input.prompt, request_id: requestId });
  expect(f.accept).not.toHaveBeenCalled();
});

test("MCP steer refuses a send receipt without delivery information", async () => {
  const f = await fixture(undefined, receipt);
  const reply = await f.mcp({ ...input, steer: true });
  expect(reply.isError).toBe(true);
  expect(reply.content).toContainEqual({ type: "text", text: "error code: internal" });
  expect(f.accept).not.toHaveBeenCalled();
});

test.each([
  ["forbidden", new VaultError("forbidden", "Access revoked."), 403, undefined],
  ["dependency_unavailable", new VaultError("unavailable", "Admission unavailable."), 503, undefined],
  ["outcome_unknown", new LaunchError("outcome_unknown", "Check status."), 503, undefined],
  ["github_hydration_failed", new GitHubHydrationError("install"), 503, { phase: "install" }],
  [
    "start_failed",
    new LaunchError("start_failed", "Private skill installation failed.", {
      skillFailure: { reason: "skillpack_install_nonzero", stage: "install" },
    }),
    502,
    { reason: "skillpack_install_nonzero", stage: "install" },
  ],
  [
    "rate_limited",
    new ProviderError({
      code: "rate_limited",
      provider: "boat",
      message: "private diagnostic",
      retryable: true,
      retryAfterSeconds: 30,
      details: { window: "minute", extra: "private diagnostic" },
    }),
    429,
    { window: "minute", retryAfterSeconds: 30 },
  ],
] as const)("send preserves %s classification and safe diagnostics", async (code, error, status, details) => {
  const f = await fixture(async () => {
    throw error;
  });
  const response = await f.rest(input);
  expect(response.status).toBe(status);
  expect(response.headers.get("server-timing")).toContain("tool_call;dur=");
  const body = await response.json();
  expect(publishedFailure().parse(body)).toMatchObject({ error: { code } });
  const reply = await f.mcp(input);
  expect(reply.isError).toBe(true);
  expect(reply.content).toContainEqual({ type: "text", text: `error code: ${code}` });
  if (details) {
    expect(body).toMatchObject({ error: { details } });
    const source = error instanceof GitHubHydrationError ? reply._meta : reply.structuredContent;
    expect(source).toMatchObject({ error: { code, details } });
  }
  expect(JSON.stringify([body, reply])).not.toContain("private diagnostic");
  expect(f.invoke).not.toHaveBeenCalled();
});

test("REST send bounds admission with the existing sandbox deadline and keeps failure timing", async () => {
  const timer = spyOn(globalThis, "setTimeout");
  try {
    const f = await fixture(async () => {
      const expire = timer.mock.calls.find(([, ms]) => ms === 660_000)?.[0];
      if (typeof expire === "function") expire();
      return receipt;
    });
    const response = await f.rest(input);
    expect(response.status).toBe(500);
    expect(response.headers.get("server-timing")).toContain("tool_call;dur=");
    expect(publishedFailure().parse(await response.json())).toMatchObject({ error: { code: "internal" } });
    expect(f.accept).toHaveBeenCalledTimes(1);
    expect(f.invoke).not.toHaveBeenCalled();
  } finally {
    timer.mockRestore();
  }
});

const migrated = rowOnlyDatabase();

test("unqueued Docker send refuses REST and MCP before any prompt or launch", async () => {
  const { db, people } = await migrated();
  const sql = bunLikeSql(db);
  const host = crypto.randomUUID();
  const installation = crypto.randomUUID();
  const digest = "0".repeat(64);
  await db.query(
    "insert into docker_hosts(id,org_id,owner_id,name,installation_id,hash,daemon_protocol,registration_expires_at) values($1,$2,$3,'host',$4,$5,1,now())",
    [host, people.org, people.owner, installation, digest],
  );
  await db.query(
    `insert into sandboxes(id,org_id,owner_id,provider_sandbox_id,provider,harness,status,boat_runtime,
      docker_host_id,docker_installation_id,docker_generation,docker_image)
     values($1,$2,$3,$4,'docker','codex','ready',false,$5,$6,$6,$7)`,
    [
      id,
      people.org,
      people.owner,
      `armada-${installation}-${host}-${id}-${installation}`,
      host,
      installation,
      `sha256:${digest}`,
    ],
  );
  const accountTurns = createAccountTurnQueue(sql, ENCRYPTION_KEY);
  const accept = spyOn(accountTurns, "accept");
  const prepareMcp = mock(async () => {
    throw Error("Unexpected Docker prompt preparation");
  });
  const runtimeSend = mock(async () => {
    throw Error("Unexpected runtime fallback");
  });
  const dockerControls = createDockerSandboxControls(sql, ENCRYPTION_KEY, { sendEnabled: true, prepareMcp });
  const invoke = spyOn(dockerControls, "invoke");
  const f = await fixture(undefined, undefined, {
    people,
    services: { data: createSqlData(sql), accountTurns, dockerControls, runtimeSend },
  });
  const response = await f.rest(input);
  expect(prepareMcp).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(502);
  expect(publishedFailure().parse(await response.json())).toMatchObject({
    error: { code: "provider_unavailable", message: "Docker send requires the account turn queue." },
  });
  expect(accept).toHaveBeenCalledTimes(1);
  const reply = await f.mcp(input);
  expect(reply.isError).toBe(true);
  expect(reply.content).toEqual([
    { type: "text", text: "Docker send requires the account turn queue." },
    { type: "text", text: "error code: provider_unavailable" },
  ]);
  expect(accept).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const [, name, args, queued] of invoke.mock.calls) {
    expect(name).toBe("send");
    expect(args).toMatchObject(input);
    expect(queued).toBeUndefined();
  }
  expect(prepareMcp).not.toHaveBeenCalled();
  expect(runtimeSend).not.toHaveBeenCalled();
  const effects = await db.query(`select
    (select count(*)::int from runtime_commands) as commands,
    (select count(*)::int from docker_host_jobs) as mailbox,
    (select count(*)::int from docker_launch_manifests) as launches,
    (select count(*)::int from account_turn_queue) as turns,
    (select count(*)::int from jobs) as jobs`);
  expect(effects.rows).toEqual([{ commands: 0, mailbox: 0, launches: 0, turns: 0, jobs: 0 }]);
});

test("direct runtime send requires a complete receipt for the requested turn", async () => {
  const f = await runtimeFixture(await migrated(), "boat", "codex");
  try {
    const turn = f.input();
    const context = { ...f.context, runtimeSend: f.send, logError() {} };
    const runtimeSend = spyOn(context, "runtimeSend");
    const direct = sandboxOperations.sendPrompt.output.parse(await callRestSend(context, turn));
    expect(runtimeSend).toHaveBeenCalledWith(f.caller, turn);
    expect(direct).toEqual({
      id: turn.id,
      requestId: turn.request_id,
      promptId: f.journal.prompts().find((entry) => entry.request.text === turn.prompt)!.promptId,
      conversationId: f.first.conversationId,
      status: "running",
      runtime: { kind: "armada", epoch: f.active.epoch },
    });
    for (const [result, message] of [
      [{ promptId: "incomplete" }, "Output validation error for tool send."],
      [{ ...direct, id }, "Send receipt does not match the requested turn."],
      [{ ...direct, requestId }, "Send receipt does not match the requested turn."],
    ] as const) {
      const invalidSend = mock(async () => result as Awaited<ReturnType<typeof f.send>>);
      const damaged = { ...context, runtimeSend: invalidSend };
      await expect(callRestSend(damaged, turn)).rejects.toMatchObject({ code: "internal", status: 503, message });
      expect(invalidSend).toHaveBeenCalledTimes(1);
      expect(invalidSend).toHaveBeenCalledWith(f.caller, turn);
    }
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    expect((await f.sql.query("select request_id from account_turn_queue")).rows).toEqual([]);
    expect((await f.sql.query("select id from jobs")).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

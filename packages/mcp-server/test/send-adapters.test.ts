import { expect, mock, test } from "bun:test";
import { createMemoryAuthStore, generateToken, sha256Hex } from "@armada/auth";
import { sandboxOperations } from "@armada/core/contract";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { createHandler, type HandlerOptions } from "../src/http.ts";
import { publishedFailure } from "./published-response.ts";
import { PUBLIC_URL } from "./support.ts";

const id = "aaaa1111-1111-4111-8111-111111111111";
const requestId = "bbbb2222-2222-4222-8222-222222222222";
const input = { id, request_id: requestId, prompt: "Continue" };
const receipt = { id, requestId, promptId: "native", conversationId: "thread", status: "queued" } as const;
const steer = { id, promptId: "active", conversationId: "thread", delivery: "restart", mode: null };

async function fixture(result: unknown = receipt) {
  const authStore = createMemoryAuthStore();
  const userId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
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
  const accept = mock(async () => result);
  const get = mock(async () => ({ id, provider: "boat", status: "running" }));
  const invoke = mock(async () => ({ handled: true, result: steer }));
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
    data: () => ({ sandboxes: { get } }),
    dockerControls: { invoke },
    accountTurns: { accept },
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
    const rpc = (await response.json()) as { result: import("@modelcontextprotocol/sdk/types.js").CallToolResult };
    return rpc.result;
  }
  return { rest, mcp, accept, get, invoke, orgId, other, token };
}

test.each([
  ["missing status", { ...receipt, status: undefined }],
  ["wrong sandbox", { ...receipt, id: requestId }],
  ["wrong request", { ...receipt, requestId: id }],
] as const)("send refuses a receipt with %s at both boundaries", async (_, result) => {
  const f = await fixture(result);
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
  const f = await fixture(expected);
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

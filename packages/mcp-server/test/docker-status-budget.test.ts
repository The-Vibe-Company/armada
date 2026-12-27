import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { operations } from "@armada/core/contract";
import { encryptSecret, type Sql } from "@armada/core/server";
import type { Caller } from "../src/caller.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { configureTools } from "../src/sandbox-tool-handlers.ts";
import { callSharedTool } from "../src/tool-api.ts";
import type { ToolContext } from "../src/tools.ts";

function stalledDockerRead(status: string, stall = "journal") {
  const controller = new AbortController();
  const budgets: number[] = [];
  const id = randomUUID();
  const userId = randomUUID();
  const orgId = randomUUID();
  const hostId = randomUUID();
  const row = {
    id,
    org_id: orgId,
    owner_id: stall === "denied" ? randomUUID() : userId,
    role: "member",
    provider: "docker",
    docker_host_id: hostId,
    docker_image: "fixture",
    harness: "codex",
    status,
    status_reason: null,
    stopped_at: status === "stopped" ? new Date(0) : null,
    model: null,
    reasoning_effort: null,
    conversation_ids: [],
    expires_at: null,
    task_outcome: { state: "ready" },
    usage: null,
    prompt_sequence: "0",
    journal_sequence: "0",
  };
  const sql: Sql = {
    async query<T>(statement: string) {
      const membership = statement.includes("from public.sandboxes s join public.members");
      if (membership && stall !== "visibility") return { rows: [row] as T[] };
      if (membership || statement.includes("select sequence::text,request_id,epoch::text,result_enc")) {
        controller.abort();
        return Promise.withResolvers<never>().promise;
      }
      throw Error("Unexpected read");
    },
  };
  const context = {
    caller: { userId, orgs: [{ orgId, role: "member" }], via: "service" },
    data: { sandboxes: { get: async () => null } },
    dockerControls: createDockerSandboxControls(sql, Buffer.alloc(32, 13).toString("base64")),
    liveStatusBudget: (ms: number) => {
      budgets.push(ms);
      return controller.signal;
    },
    logError: () => {},
    now: () => new Date(0),
    sleep: async () => {
      throw Error("No second observation");
    },
  } as unknown as ToolContext;
  return { context, id, hostId, budgets };
}

test.each([
  { seconds: 1, status: "running" },
  { seconds: 0, status: "running" },
  { seconds: undefined, status: "running" },
  { seconds: undefined, status: "stopped" },
  { seconds: 0, status: "failed" },
  { seconds: 0, status: "deleted" },
])("the first Docker journal read expires on $status with wait $seconds", async ({ seconds, status }) => {
  const { context, id, hostId, budgets } = stalledDockerRead(status);
  const result =
    seconds === undefined
      ? operations.sandboxStatus.output.parse(await callSharedTool(context, "status", { id }))
      : operations.waitSandbox.output.parse(
          await callSharedTool(context, "wait", {
            id,
            timeout_seconds: seconds,
            prompt_id: randomUUID(),
          }),
        );
  const settled = status === "stopped" || status === "deleted";
  expect(result).toMatchObject({
    id,
    hostId,
    status,
    settled,
    prompt: null,
    taskOutcome: { state: "ready" },
    statusMessage: expect.stringContaining("recorded state"),
    ...(seconds !== undefined && { timedOut: !settled }),
  });
  expect(budgets).toEqual([seconds === 1 ? 1000 : 2000]);
});

test.each(["visibility", "denied"])("Docker %s cannot disclose a recorded fallback", async (stall) => {
  const { context, id } = stalledDockerRead("running", stall);
  await expect(callSharedTool(context, "wait", { id, timeout_seconds: 1 })).rejects.toMatchObject({
    code: stall === "denied" ? "not_found" : "dependency_unavailable",
  });
});

test("MCP status with wait uses the same scoped Docker fallback", async () => {
  const { context, id } = stalledDockerRead("running");
  let result: Promise<unknown> | undefined;
  configureTools(context, "mcp", undefined, (name, _config, invoke) => {
    if (name === "status") result = invoke({ id, wait: true, timeout_seconds: 1 } as Parameters<typeof invoke>[0]);
  });
  expect(await result).toMatchObject({ structuredContent: { id, status: "running", prompt: null, timedOut: true } });
});

for (const selection of ["implicit", "native", "historical"] as const) {
  test(`Docker status bounds latest reads and retains archive lookup: ${selection}`, async () => {
    const id = randomUUID();
    const historicalId = randomUUID();
    const nativeId = randomUUID();
    const conversationId = randomUUID();
    const requestId = "docker_prompt_fixture";
    const result_enc = await encryptSecret(
      JSON.stringify({
        epoch: "1",
        requestId,
        status: 200,
        body: { version: 1, requestId, result: { promptId: nativeId, conversationId, status: "running" } },
      }),
      Buffer.alloc(32, 13).toString("base64"),
    );
    const userId = randomUUID();
    const orgId = randomUUID();
    const key = Buffer.alloc(32, 13).toString("base64");
    const event_enc = await encryptSecret(JSON.stringify({ id: "output", kind: "output", at: 1, text: "busy" }), key);
    const historicalEvent = await encryptSecret(
      JSON.stringify({
        id: "old_prompt",
        kind: "prompt",
        at: 1,
        promptId: historicalId,
        conversationId,
        status: "completed",
      }),
      key,
    );
    let pages = 0;
    let status = "running";
    const sql: Sql = {
      async query<T>(query: string) {
        let rows: unknown[] = [];
        if (query.includes("from public.sandboxes s join"))
          rows = [
            {
              id,
              org_id: orgId,
              owner_id: userId,
              role: "member",
              provider: "docker",
              docker_host_id: randomUUID(),
              docker_image: "fixture",
              harness: "codex",
              status,
              status_reason: null,
              stopped_at: null,
              model: null,
              reasoning_effort: null,
              conversation_ids: [],
              expires_at: null,
              usage: null,
              prompt_sequence: "0",
              journal_sequence: "50000",
            },
          ];
        if (query.includes("select sequence::text,request_id,epoch::text,result_enc"))
          rows = [{ sequence: "1", epoch: "1", request_id: requestId, result_enc }];
        if (query.includes("select sequence::text,event_enc")) {
          pages++;
          rows = Array.from({ length: 501 }, (_, i) => ({
            sequence: String(50000 - (pages - 1) * 500 - i),
            event_enc: selection === "historical" && pages === 2 ? historicalEvent : event_enc,
          }));
        }
        return { rows: rows as T[] };
      },
    };
    const caller: Caller = { userId, orgs: [{ orgId, role: "member" }], via: "service" };
    const controls = createDockerSandboxControls(sql, key);
    const args = {
      id,
      ...(selection === "native"
        ? { prompt_id: nativeId }
        : selection === "historical"
          ? { prompt_id: historicalId }
          : {}),
    };
    const result = await controls.invoke(caller, "status", args);
    expect(result).toMatchObject({ handled: true, result: { status: "running", settled: false } });
    if (selection !== "historical")
      expect(result).toMatchObject({
        result: { statusMessage: "Stored prompt state is incomplete; live data may be stale." },
      });
    expect(pages).toBe(selection === "historical" ? 2 : 0);
    if (selection === "native")
      expect(result).toMatchObject({ result: { prompt: { promptId: nativeId, state: "running" } } });
    if (selection !== "implicit") return;
    status = "stopped";
    pages = 0;
    expect(await controls.invoke(caller, "status", { id })).toMatchObject({
      handled: true,
      result: { status: "stopped", settled: true },
    });
    expect(pages).toBe(0);
  });
}

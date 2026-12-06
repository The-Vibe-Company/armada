import { expect, test } from "bun:test";
import { launch } from "@armada/core/contract";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createArmadaServer, type ToolContext } from "../src/tools.ts";

const host = "22222222-2222-4222-8222-222222222222";
const snapshot = "33333333-3333-4333-8333-333333333333";
const sandbox = "44444444-4444-4444-8444-444444444444";
const idempotencyKey = "mcp-docker-launch-key";

async function callLaunch(args: Record<string, unknown>, launchDocker?: ToolContext["launchDocker"]) {
  const context = {
    caller: { userId: "owner", orgs: [] },
    data: {},
    logError: () => {},
    ...(launchDocker ? { launchDocker } : {}),
  } as unknown as ToolContext;
  const server = createArmadaServer(context, "test");
  const client = new Client({ name: "test", version: "test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    return await client.callTool({ name: "launch", arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

test.each([
  { hostId: host, repos: [{ url: "https://github.com/acme/web" }] },
  { snapshotId: snapshot, externalRef: "ticket/42" },
])("MCP launch admits a Docker %o variant through the shared admission and receipt schema", async (source) => {
  const admitted: unknown[] = [];
  const request = { provider: "docker", harness: "codex", idempotencyKey, prompt: "fix it", ...source };
  const result = await callLaunch(request, async (input) => {
    admitted.push(input);
    return { sandbox: { id: sandbox, status: "starting" } };
  });
  expect(result.isError).not.toBe(true);
  expect(admitted).toEqual([launch.input.body.parse(request)]);
  expect(result.structuredContent).toEqual({ sandbox: { id: sandbox, status: "starting" } });
});

test("MCP Docker launch rejects mixed or keyless variants and reports missing admission", async () => {
  const admitted: unknown[] = [];
  const admit: ToolContext["launchDocker"] = async (input) => {
    admitted.push(input);
    return { sandbox: { id: sandbox, status: "starting" } };
  };
  for (const args of [
    { provider: "docker", harness: "codex", hostId: host },
    { provider: "docker", harness: "codex", idempotencyKey, hostId: host, golden: "starter" },
    { provider: "docker", harness: "codex", idempotencyKey, snapshotId: snapshot, repos: [] },
  ]) {
    const result = await callLaunch(args, admit);
    expect(result.isError).toBe(true);
  }
  expect(admitted).toEqual([]);
  const unconfigured = await callLaunch({ provider: "docker", harness: "codex", idempotencyKey, hostId: host });
  expect(unconfigured.isError).toBe(true);
  expect(JSON.stringify(unconfigured.content)).toContain("Normal Docker launch is not configured.");
});

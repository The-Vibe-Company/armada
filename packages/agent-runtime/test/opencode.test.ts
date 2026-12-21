import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_ENDPOINT_ENV, parseOpenCodeEndpoint } from "@armada/core";
import { createRedactor, Journal, OpenCodeDriver } from "../src/index.ts";
import { configureOpenCodeEndpoint } from "../src/opencode-endpoint.ts";
import { exportedReasoningOnly, exportedToolProofs, exportedTurnUsage } from "../src/opencode-export-observations.ts";

// The local stdio/export fixture does not implement OpenCode's separate HTTP event server.
// Observer wire/auth/filter behavior has its own fake-stream boundary test (no network).
const createRetryObserver = async () => ({
  args: ["acp"],
  env: {},
  observation: { ready: async () => {}, failed: new Promise<never>(() => {}), close: async () => {} },
});

// Protect the private native provider configuration, not a second credential catalog.
test("OpenCode translates a sealed-compatible endpoint into memory-only native configuration", () => {
  const env: Record<string, string> = {
    OPENCODE_API_KEY: "fake-key",
    [OPENCODE_ENDPOINT_ENV]: JSON.stringify({
      version: 1,
      baseUrl: "https://api.deepseek.com/v1/",
      models: ["deepseek-flash"],
    }),
  };
  configureOpenCodeEndpoint(env);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  expect(config.enabled_providers).toEqual(["armada"]);
  expect(config.agent.title.disable).toBe(true);
  expect(config.default_agent).toBe("build");
  expect(config.agent.build.permission.task).toBe("deny");
  expect(config.provider.armada).toMatchObject({
    npm: "@ai-sdk/openai-compatible",
    options: { baseURL: "https://api.deepseek.com/v1", apiKey: "fake-key" },
    models: { "deepseek-flash": { name: "deepseek-flash" } },
  });
  expect(env.OPENCODE_API_KEY).toBeUndefined();
  expect(env[OPENCODE_ENDPOINT_ENV]).toBeUndefined();
  for (const baseUrl of [
    "http://endpoint.invalid",
    "https://user:key@endpoint.invalid",
    "https://endpoint.invalid?key=x",
  ])
    expect(() => parseOpenCodeEndpoint({ version: 1, baseUrl, models: ["model"] })).toThrow(
      "Invalid OpenCode endpoint",
    );
});

test("OpenCode uses the native Anthropic SDK for Messages connections and removes source secrets", () => {
  const env: Record<string, string> = {
    OPENCODE_API_KEY: "fake-key",
    [OPENCODE_ENDPOINT_ENV]: JSON.stringify({
      version: 1,
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com/v1/",
      models: ["claude-test"],
    }),
  };
  configureOpenCodeEndpoint(env);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
  expect(config.provider.armada).toMatchObject({
    npm: "@ai-sdk/anthropic",
    options: { baseURL: "https://api.anthropic.com/v1", apiKey: "fake-key" },
    models: { "claude-test": { name: "claude-test" } },
  });
  expect(env.OPENCODE_API_KEY).toBeUndefined();
  expect(env[OPENCODE_ENDPOINT_ENV]).toBeUndefined();
});

test("OpenCode uses Azure Responses without duplicating v1 on Azure OpenAI or losing Foundry paths", () => {
  for (const [baseUrl, sdkUrl] of [
    ["https://resource.openai.azure.com/openai/v1", "https://resource.openai.azure.com/openai"],
    ["https://resource.services.ai.azure.com/openai/v1", "https://resource.services.ai.azure.com/openai/v1"],
  ]) {
    const env: Record<string, string> = {
      OPENCODE_API_KEY: "fake-azure-key",
      [OPENCODE_ENDPOINT_ENV]: JSON.stringify({ version: 1, protocol: "azure", baseUrl, models: ["my-deployment"] }),
    };
    configureOpenCodeEndpoint(env);
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.provider.armada).toMatchObject({
      npm: "@ai-sdk/azure",
      options: { baseURL: sdkUrl, apiKey: "fake-azure-key" },
      models: { "my-deployment": { name: "my-deployment" } },
    });
    expect(env.OPENCODE_API_KEY).toBeUndefined();
    expect(env[OPENCODE_ENDPOINT_ENV]).toBeUndefined();
  }
});

test("OpenCode uses native OpenAI Responses for a sealed OpenAI connection", () => {
  const env: Record<string, string> = {
    OPENCODE_API_KEY: "fake-openai-key",
    [OPENCODE_ENDPOINT_ENV]: JSON.stringify({
      version: 1,
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      models: ["gpt-test"],
    }),
  };
  configureOpenCodeEndpoint(env);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
  expect(config.provider.armada).toMatchObject({
    npm: "@ai-sdk/openai",
    options: { baseURL: "https://api.openai.com/v1", apiKey: "fake-openai-key" },
    models: { "gpt-test": { name: "gpt-test" } },
  });
  expect(env.OPENCODE_API_KEY).toBeUndefined();
  expect(env[OPENCODE_ENDPOINT_ENV]).toBeUndefined();
});

// A failed native export must not turn an older JSON export into a false continuity proof.
test("OpenCode refuses stale history and checkpoint after an unacknowledged export", async () => {
  const { HarnessState } = await import("../src/state.ts");
  const root = await mkdtemp(join(tmpdir(), "opencode-export-failure-"));
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const driver = new OpenCodeDriver({
    createRetryObserver,
    executable: `${import.meta.dir}/fixtures/opencode.ts`,
    root: join(root, "opencode"),
    cwd: root,
    env,
    redact: createRedactor(["private-key-for-test"]),
  });
  const context = {
    request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
    signal: new AbortController().signal,
    emit: () => {},
    session: () => {},
  };
  try {
    expect(await driver.start(context).done).toBe("finished");
    env.FAIL_EXPORT = "1";
    await expect(driver.start({ ...context, sessionId: "session-1" }).done).rejects.toThrow("harness_failed");
    await expect(driver.resumeSession({ ...context, sessionId: "session-1" })).rejects.toThrow(
      "invalid_harness_protocol",
    );
    await expect(new HarnessState(root, createRedactor([])).checkpoint()).rejects.toThrow(
      "checkpoint_opencode_session_unverified",
    );
  } finally {
    await driver.close();
    await rm(root, { recursive: true, force: true });
  }
});

// The pin's ACP usage is only the last model step. Native export counters cover all new tool/model steps.
test("OpenCode meters every new native assistant step once, excludes loaded history and normalizes reasoning output", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-turn-tokens-"));
  const env = { EXPORT_STAGE: "1", PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const driver = new OpenCodeDriver({
    createRetryObserver,
    executable: `${import.meta.dir}/fixtures/opencode.ts`,
    root,
    cwd: root,
    env,
    redact: createRedactor([]),
  });
  const usage: unknown[] = [];
  const context = {
    request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
    signal: new AbortController().signal,
    emit: (event: import("../src/protocol.ts").DriverEvent) => {
      if (event.kind === "other" && event.type === "armada/turnUsage") usage.push(event.data);
    },
    session: () => {},
  };
  try {
    expect(await driver.start(context).done).toBe("finished");
    env.EXPORT_STAGE = "2";
    expect(await driver.start({ ...context, sessionId: "session-1" }).done).toBe("finished");
    expect(usage).toEqual([
      {
        model: "armada/model",
        inputTokens: 2,
        outputTokens: 4,
        cachedTokens: 1,
        cacheWriteTokens: 0,
        reasoningTokens: 1,
      },
      {
        model: "armada/model",
        inputTokens: 6,
        outputTokens: 8,
        cachedTokens: 2,
        cacheWriteTokens: 2,
        reasoningTokens: 2,
      },
    ]);
  } finally {
    await driver.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Completed native exports own tool receipts; ACP display titles are not evidence.
function nativeToolMessage(id: string, kind: "shell" | "mcp") {
  const metadata: { exit?: number; truncated: boolean; timeout?: boolean } =
    kind === "shell" ? { exit: 0, truncated: false, timeout: false } : { truncated: false };
  return {
    info: { id, sessionID: "session-1", role: "assistant", time: { completed: 1 } },
    parts: [
      {
        type: "tool",
        id: `part-${id}`,
        callID: `call-${id}`,
        messageID: id,
        sessionID: "session-1",
        tool: kind === "shell" ? "bash" : "armada_fixture_read_counter",
        state: {
          status: "completed",
          input:
            kind === "shell"
              ? { command: id === "old" ? "printf OLD" : "printf EXPECTED" }
              : { label: "fixture", nested: { a: 1, b: 2 } },
          output: kind === "shell" ? (id === "old" ? "OLD" : "EXPECTED") : "native MCP result",
          metadata,
        },
      },
    ],
  };
}

const shellReceipt = (id: string, command: string, output: string) => ({
  type: "armada/opencodeShell" as const,
  data: {
    version: 1,
    nativeMessageId: id,
    callId: `call-${id}`,
    tool: "bash",
    command,
    output,
    exitCode: 0,
    truncated: false,
  },
});
const mcpServer = { type: "http" as const, url: "https://gateway.example/mcp" };
const mcpConfiguration = { revision: "r1", servers: { armada_fixture: mcpServer } };
const mcpReceipt = (id: string) => ({
  type: "armada/opencodeMcp" as const,
  data: {
    version: 1,
    nativeMessageId: id,
    callId: `call-${id}`,
    server: "armada_fixture",
    configurationRevision: "r1",
    nativeToolName: "armada_fixture_read_counter",
    input: { label: "fixture", nested: { a: 1, b: 2 } },
    result: { output: "native MCP result", isError: false },
  },
});

test.each([
  "success",
  "exit",
  "missing-exit",
  "truncated",
  "timeout",
  "duplicate",
  "foreign-session",
  "oversized",
] as const)("OpenCode shell proof excludes restored history and refuses unsafe native results (%s)", (mode) => {
  const old = nativeToolMessage("old", "shell"),
    next = nativeToolMessage("new-tool", "shell");
  const part = next.parts[0]!;
  if (mode === "exit") part.state.metadata.exit = 1;
  if (mode === "missing-exit") delete part.state.metadata.exit;
  if (mode === "truncated") part.state.metadata.truncated = true;
  if (mode === "timeout") part.state.metadata.timeout = true;
  if (mode === "duplicate") next.parts.push(part);
  if (mode === "foreign-session") part.sessionID = "foreign";
  if (mode === "oversized") part.state.output = "x".repeat(65537);
  if (mode === "success")
    expect(exportedToolProofs({ info: { id: "session-1" }, messages: [old] }, new Set())).toEqual([
      shellReceipt("old", "printf OLD", "OLD"),
    ]);
  expect(exportedToolProofs({ info: { id: "session-1" }, messages: [old, next] }, new Set(["old"]))).toEqual(
    mode === "success" ? [shellReceipt("new-tool", "printf EXPECTED", "EXPECTED")] : [],
  );
});

test.each([
  "success",
  "failed",
  "truncated",
  "duplicate",
  "foreign-session",
  "unknown-server",
  "ambiguous-server",
  "oversized",
] as const)("OpenCode MCP proof binds new native results to the selected configuration (%s)", (mode) => {
  const old = nativeToolMessage("old", "mcp"),
    next = nativeToolMessage("new-tool", "mcp");
  const part = next.parts[0]!;
  if (mode === "failed") part.state.status = "error";
  if (mode === "truncated") part.state.metadata.truncated = true;
  if (mode === "duplicate") next.parts.push(part);
  if (mode === "foreign-session") part.sessionID = "foreign";
  if (mode === "unknown-server") part.tool = "foreign_read_counter";
  if (mode === "oversized") part.state.output = "x".repeat(65537);
  const mcp =
    mode === "ambiguous-server"
      ? { revision: "r2", servers: { ...mcpConfiguration.servers, armada_fixture_read: mcpServer } }
      : mcpConfiguration;
  if (mode === "success")
    expect(exportedToolProofs({ info: { id: "session-1" }, messages: [old] }, new Set(), mcp)).toEqual([
      mcpReceipt("old"),
    ]);
  expect(exportedToolProofs({ info: { id: "session-1" }, messages: [old, next] }, new Set(["old"]), mcp)).toEqual(
    mode === "success" ? [mcpReceipt("new-tool")] : [],
  );
});

// One real driver receipt owns save/restore baseline delivery and native event publication.
test("OpenCode driver publishes only the new MCP receipt from a follow-up native export", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-mcp-proof-"));
  const journal = new Journal(":memory:", (text) => text);
  const env = { EXPORT_STAGE: "1", EXPORT_MCP: "success", PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const driver = new OpenCodeDriver({
    createRetryObserver,
    executable: `${import.meta.dir}/fixtures/opencode.ts`,
    root,
    cwd: root,
    env,
    redact: journal.redact,
  });
  const proofs: unknown[] = [];
  const context = {
    request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
    signal: new AbortController().signal,
    mcp: mcpConfiguration,
    emit: (event: import("../src/protocol.ts").DriverEvent) => {
      if (event.kind === "other" && event.type === "armada/opencodeMcp") proofs.push(event.data);
    },
    session: () => {},
  };
  try {
    journal.registerSecrets(["native MCP result"]);
    expect(await driver.start(context).done).toBe("finished");
    expect(proofs).toEqual([mcpReceipt("old").data]);
    const history = await readFile(join(root, "sessions/session-1.json"), "utf8");
    expect(history).not.toContain("native MCP result");
    expect(history).toContain("[REDACTED]");
    await expect(driver.resumeSession({ ...context, sessionId: "../other" })).rejects.toThrow(
      "invalid_harness_protocol",
    );
    proofs.length = 0;
    env.EXPORT_STAGE = "2";
    expect(await driver.start({ ...context, sessionId: "session-1" }).done).toBe("finished");
    expect(proofs).toEqual([mcpReceipt("new-tool").data]);
  } finally {
    await driver.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Morph account reaches OpenCode through the generic compatible provider", async () => {
  const { resolveCredentials } = await import("../../core/src/credentials.ts");
  const { encryptSecret } = await import("../../core/src/crypto.ts");
  const key = Buffer.alloc(32, 7).toString("base64");
  const valueEnc = await encryptSecret("morph_test_key", key);
  const resolved = await resolveCredentials(
    {
      credentials: async () => [{ id: "account", kind: "morph", valueEnc }],
      orgBoatKey: async () => null,
    },
    key,
    { userId: "u", orgId: "o", harness: "opencode", credentialId: "account" },
  );
  configureOpenCodeEndpoint(resolved.env);
  expect(JSON.parse(resolved.env.OPENCODE_CONFIG_CONTENT!).provider.armada).toEqual({
    npm: "@ai-sdk/openai-compatible",
    name: "Armada model connection",
    options: { baseURL: "https://api.morphllm.com/v1", apiKey: "morph_test_key" },
    models: {
      "morph-kimik31": { name: "morph-kimik31" },
      "morph-dsv41flash": { name: "morph-dsv41flash" },
      "morph-dsv41flash-1017": { name: "morph-dsv41flash-1017" },
    },
  });
  expect(resolved.env.OPENCODE_API_KEY).toBeUndefined();
  expect(resolved.env[OPENCODE_ENDPOINT_ENV]).toBeUndefined();
});

const missingUsage = {
  model: null,
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
};

const morphAssistant = (id: string, tokens: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  info: {
    id,
    sessionID: "session-1",
    role: "assistant",
    providerID: "armada",
    modelID: "morph-dsv41flash",
    time: { created: 1, completed: 2 },
    finish: "stop",
    tokens,
    ...overrides,
  },
  parts: [],
});

test("OpenCode detects reasoning-only output from this turn without assuming a model limit", () => {
  const tokens = { input: 42, output: 0, reasoning: 32_000, cache: { read: 0, write: 0 } };
  const old = { ...morphAssistant("old", { ...tokens, output: 1 }), parts: [{ type: "tool" }] };
  const baseline = new Set(["old"]);
  const assistant = morphAssistant("new", tokens);
  const check = (...messages: unknown[]) => {
    const saved = { info: { id: "session-1" }, messages: [old, ...messages] };
    return exportedReasoningOnly(saved, baseline, exportedTurnUsage(saved, baseline));
  };
  expect(check({ ...assistant, parts: [{ type: "reasoning" }, { type: "text", text: " " }] })).toBe(true);
  expect(check(morphAssistant("short", { ...tokens, reasoning: 1 }))).toBe(true);
  expect(check()).toBe(false);
  expect(check(morphAssistant("zero", { ...tokens, reasoning: 0 }))).toBe(false);
  expect(check(morphAssistant("answer", { ...tokens, output: 1 }))).toBe(false);
  expect(check(morphAssistant("partial", { ...tokens, output: null }))).toBe(false);
  expect(check(morphAssistant("other", tokens, { sessionID: "different" }))).toBe(false);
  expect(check(morphAssistant("action", tokens, { finish: "tool-calls" }))).toBe(false);
  for (const finish of ["error", "", "content-filter", "unknown"]) {
    expect(check(assistant, morphAssistant("bad", tokens, { finish }))).toBe(false);
  }
  expect(check(assistant, morphAssistant("incomplete", { ...tokens, input: 0, reasoning: 0 }, { finish: null }))).toBe(
    false,
  );
  expect(check(morphAssistant("implicit", tokens, { finish: null }))).toBe(true);
  for (const part of [{ type: "tool" }, { type: "text", text: "answer" }, { type: "file" }]) {
    expect(check({ ...morphAssistant("first", tokens), parts: [part] }, assistant)).toBe(false);
  }
});

test.each([
  { name: "omitted tokens.total", total: undefined },
  { name: "null tokens.total", total: null },
  { name: "clamped sum mismatch", total: 9999 },
])("exportedTurnUsage sums Morph component tokens with $name and skips retried incomplete steps", ({ total }) => {
  const tokenField = (input: number, output: number, reasoning: number, read: number, write: number) => ({
    ...(total === undefined ? {} : { total }),
    input,
    output,
    reasoning,
    cache: { read, write },
  });
  const saved = {
    info: { id: "session-1" },
    messages: [
      morphAssistant("baseline-msg", tokenField(999, 999, 0, 0, 0)),
      {
        info: {
          id: "retry-no-tokens",
          sessionID: "session-1",
          role: "assistant",
          time: { created: 1 },
          error: { name: "APIError", data: { statusCode: 429 } },
        },
        parts: [],
      },
      {
        info: {
          id: "retry-zero-tokens",
          sessionID: "session-1",
          role: "assistant",
          time: { created: 2 },
          tokens: { total: null, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      },
      morphAssistant("step-1", tokenField(240, 50, 15, 6272, 10), { finish: "tool-calls" }),
      morphAssistant("step-2", tokenField(100, 30, 5, 1000, 0)),
    ],
  };
  expect(exportedTurnUsage(saved, new Set(["baseline-msg"]))).toEqual({
    model: "armada/morph-dsv41flash",
    inputTokens: 340,
    outputTokens: 100,
    cachedTokens: 7272,
    cacheWriteTokens: 10,
    reasoningTokens: 20,
  });
});

test.each([
  {
    name: "negative input",
    messages: [morphAssistant("s1", { input: -1, output: 5, reasoning: 0, cache: { read: 0, write: 0 } })],
  },
  {
    name: "non-integer output",
    messages: [morphAssistant("s1", { input: 10, output: 2.5, reasoning: 0, cache: { read: 0, write: 0 } })],
  },
  {
    name: "string cache read",
    messages: [morphAssistant("s1", { input: 10, output: 5, reasoning: 0, cache: { read: "10", write: 0 } })],
  },
  {
    name: "incomplete message with negative tokens",
    messages: [
      {
        info: {
          id: "bad-retry",
          sessionID: "session-1",
          role: "assistant",
          time: { created: 1 },
          tokens: { input: -5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      },
      morphAssistant("s1", { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }),
    ],
  },
  {
    name: "only incomplete retried messages without finalized usage",
    messages: [
      {
        info: {
          id: "only-retry",
          sessionID: "session-1",
          role: "assistant",
          time: { created: 1 },
          error: { name: "APIError" },
        },
        parts: [],
      },
    ],
  },
  {
    name: "only unfinalized or errored messages with partial non-zero tokens",
    messages: [
      {
        info: {
          id: "partial-unfinalized",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 1 },
          tokens: { input: 50, output: 10, reasoning: 2, cache: { read: 100, write: 0 } },
        },
        parts: [],
      },
      {
        info: {
          id: "partial-errored",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 2, completed: 3 },
          error: { name: "APIError", data: { statusCode: 500 } },
          tokens: { input: 40, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      },
    ],
  },
  {
    name: "completed message without finish and zero tokens only",
    messages: [
      {
        info: {
          id: "empty-no-finish",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 1, completed: 2 },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      },
    ],
  },
  {
    name: "duplicate assistant message id",
    messages: [
      morphAssistant("dup", { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }),
      morphAssistant("dup", { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }),
    ],
  },
])("exportedTurnUsage rejects malformed or unfinalized-only token payloads ($name)", ({ messages }) => {
  expect(exportedTurnUsage({ info: { id: "session-1" }, messages }, new Set())).toEqual(missingUsage);
});

test("exportedTurnUsage retains finalized assistant totals when later unfinalized or errored messages carry partial tokens", () => {
  const saved = {
    info: { id: "session-1" },
    messages: [
      morphAssistant("baseline-msg", { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } }),
      morphAssistant(
        "step-1",
        { input: 240, output: 50, reasoning: 15, cache: { read: 6272, write: 10 } },
        { finish: "tool-calls" },
      ),
      morphAssistant("step-2", { input: 100, output: 30, reasoning: 5, cache: { read: 1000, write: 0 } }),
      {
        info: {
          id: "step-3-unfinalized",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 3 },
          tokens: { input: 88, output: 11, reasoning: 4, cache: { read: 300, write: 2 } },
        },
        parts: [],
      },
      {
        info: {
          id: "step-4-errored",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 4, completed: 5 },
          error: { name: "APIError", data: { statusCode: 502 } },
          tokens: { input: 77, output: 9, reasoning: 1, cache: { read: 200, write: 0 } },
        },
        parts: [],
      },
      {
        info: {
          id: "step-5-finish-error",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 6, completed: 7 },
          finish: "error",
          tokens: { input: 66, output: 8, reasoning: 0, cache: { read: 100, write: 0 } },
        },
        parts: [],
      },
    ],
  };
  expect(exportedTurnUsage(saved, new Set(["baseline-msg"]))).toEqual({
    model: "armada/morph-dsv41flash",
    inputTokens: 340,
    outputTokens: 100,
    cachedTokens: 7272,
    cacheWriteTokens: 10,
    reasoningTokens: 20,
  });
});

test("exportedTurnUsage counts completed assistant messages when finish is omitted and tokens are non-zero", () => {
  const saved = {
    info: { id: "session-1" },
    messages: [
      {
        info: {
          id: "step-no-finish",
          sessionID: "session-1",
          role: "assistant",
          providerID: "armada",
          modelID: "morph-dsv41flash",
          time: { created: 1, completed: 2 },
          tokens: { input: 120, output: 40, reasoning: 10, cache: { read: 500, write: 5 } },
        },
        parts: [],
      },
    ],
  };
  expect(exportedTurnUsage(saved, new Set())).toEqual({
    model: "armada/morph-dsv41flash",
    inputTokens: 120,
    outputTokens: 50,
    cachedTokens: 500,
    cacheWriteTokens: 5,
    reasoningTokens: 10,
  });
});

test("exportedToolProofs skips an earlier retried assistant message without tool parts", () => {
  const retried = {
    info: {
      id: "retry-1",
      sessionID: "session-1",
      role: "assistant",
      time: { created: 1 },
      error: { name: "APIError" },
    },
    parts: [],
  };
  const completed = nativeToolMessage("new-tool", "shell");
  expect(exportedToolProofs({ info: { id: "session-1" }, messages: [retried, completed] }, new Set())).toEqual([
    shellReceipt("new-tool", "printf EXPECTED", "EXPECTED"),
  ]);
  expect(
    exportedToolProofs(
      {
        info: { id: "session-1" },
        messages: [{ info: { ...retried.info, error: undefined }, parts: completed.parts }],
      },
      new Set(),
    ),
  ).toEqual([]);
});

async function writeStrictOpenCodeExecutable(root: string) {
  const acpFixture = JSON.stringify(`${import.meta.dir}/fixtures/acp.ts`);
  const script = join(root, "strict-opencode.ts");
  await writeFile(
    script,
    `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const command = process.argv[2];
if (command === "acp") await import(${acpFixture});
else if (command === "export") {
  if (process.env.EXPORT_MODE === "oversized") {
    process.stdout.write("secret-export-value " + "a".repeat(2048));
    process.exit(0);
  }
  if (process.env.EXPORT_MODE === "bad_json") {
    const token = process.env.DIAG_RUNTIME_TOKEN ?? "";
    const boundary = process.env.DIAG_BOUNDARY_SECRET ?? "";
    process.stdout.write("banner " + "secret-export-value " + token + " " + "x".repeat(210) + boundary + " tail-dump");
    process.exit(0);
  }
  if (process.env.EXPORT_MODE === "bad_shape") {
    process.stdout.write(JSON.stringify({ info: { id: "wrong-secret-export-value" }, messages: "not-an-array" }));
    process.exit(0);
  }
  if (process.env.EXPORT_MODE === "large_json") {
    const tokens = { total: null, input: 240, output: 50, reasoning: 15, cache: { read: 6272, write: 0 } };
    process.stdout.write(JSON.stringify({
      info: { id: "session-1" },
      messages: [
        {
          info: { id: "step-1", sessionID: "session-1", role: "assistant", providerID: "armada", modelID: "morph-dsv41flash", time: { created: 2, completed: 3 }, finish: "stop", tokens },
          parts: [
            { id: "prt-large", sessionID: "session-1", messageID: "step-1", type: "text", text: "secret-export-value " + "z".repeat(1_500_000) },
          ],
        },
      ],
    }));
    process.exit(0);
  }
  const tokens = { total: null, input: 240, output: 50, reasoning: 15, cache: { read: 6272, write: 0 } };
  const parts: unknown[] = [
    { id: "prt-text", sessionID: "session-1", messageID: "step-1", type: "text", text: "secret-export-value" },
    { id: "prt-finish", sessionID: "session-1", messageID: "step-1", type: "step-finish", reason: "stop", cost: 0, tokens },
    ...(process.env.INCLUDE_TASK_TOOL === "1"
      ? [{ id: "prt-task", sessionID: "session-1", messageID: "step-1", type: "tool", tool: "task", callID: "c1", state: { status: "completed", metadata: { sessionId: "child-1" } } }]
      : []),
  ];
  process.stdout.write(JSON.stringify({
    info: { id: "session-1" },
    messages: [
      { info: { id: "retry-1", sessionID: "session-1", role: "assistant", providerID: "armada", modelID: "morph-dsv41flash", time: { created: 1 }, error: { name: "APIError", data: { statusCode: 429 } }, tokens: { total: null, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [] },
      { info: { id: "step-1", sessionID: "session-1", role: "assistant", providerID: "armada", modelID: "morph-dsv41flash", time: { created: 2, completed: 3 }, finish: "stop", tokens }, parts },
      ...(process.env.INCLUDE_PARTIAL_TAIL === "1"
        ? [{ info: { id: "partial-tail", sessionID: "session-1", role: "assistant", providerID: "armada", modelID: "morph-dsv41flash", time: { created: 4 }, tokens: { total: null, input: 33, output: 7, reasoning: 0, cache: { read: 10, write: 0 } } }, parts: [] }]
        : []),
    ],
  }));
} else if (command === "import") {
  if (process.env.FAIL_IMPORT === "1") {
    process.stderr.write("import schema failed: private-stderr-secret\\n");
    process.exit(1);
  }
  if (process.env.FAIL_IMPORT === "oversized") {
    process.stderr.write("x".repeat(5000) + "private-stderr-secret\\n");
    process.exit(1);
  }
  const raw = readFileSync(process.argv[3]!, "utf8");
  if (raw.includes("secret-export-value")) process.exit(2);
  const saved = JSON.parse(raw);
  const check = (t: unknown) => {
    if (!t || typeof t !== "object" || Array.isArray(t)) return;
    if ("total" in t && (typeof (t as { total?: unknown }).total !== "number" || !Number.isFinite((t as { total?: unknown }).total))) {
      process.stderr.write('Expected number | undefined, got null\\n  at ["tokens"]["total"]\\n');
      process.exit(1);
    }
  };
  for (const m of saved.messages) {
    check(m?.info?.tokens);
    for (const p of Array.isArray(m?.parts) ? m.parts : []) check(p?.tokens);
  }
} else process.exit(3);
`,
  );
  await chmod(script, 0o700);
  return script;
}

const expectedMorphUsage = {
  model: "armada/morph-dsv41flash",
  inputTokens: 240,
  outputTokens: 65,
  cachedTokens: 6272,
  cacheWriteTokens: 0,
  reasoningTokens: 15,
};

test("OpenCode sanitizes null tokens.total before strict import, preserves redaction, and finishes with Morph usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-strict-import-"));
  const executable = await writeStrictOpenCodeExecutable(root);
  const driver = new OpenCodeDriver({
    createRetryObserver,
    executable,
    root: join(root, "opencode"),
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    redact: createRedactor(["secret-export-value"]),
  });
  const events: import("../src/protocol.ts").DriverEvent[] = [];
  const sessions: string[] = [];
  const context = {
    request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
    signal: new AbortController().signal,
    emit: (event: import("../src/protocol.ts").DriverEvent) => events.push(event),
    session: (id: string) => sessions.push(id),
  };
  try {
    expect(await driver.start(context).done).toBe("finished");
    expect(sessions).toEqual(["session-1"]);
    const saved = await readFile(join(root, "opencode/sessions/session-1.json"), "utf8");
    expect(saved).not.toContain("secret-export-value");
    expect(saved).toContain("[REDACTED]");
    expect(saved).not.toContain('"total":null');
    expect(events.filter((e) => e.kind === "other" && e.type === "harness_stderr")).toEqual([]);
    expect(events.filter((e) => e.kind === "other" && e.type === "armada/turnUsage")).toEqual([
      { kind: "other", type: "armada/turnUsage", data: expectedMorphUsage },
    ]);
    expect(await driver.resumeSession({ ...context, sessionId: "session-1" })).toEqual({ sessionId: "session-1" });
  } finally {
    await driver.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode preserves exported usage, emits bounded redacted stderr on import failure, and enforces task guard", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-import-failure-"));
  const executable = await writeStrictOpenCodeExecutable(root);
  const runCase = async (name: string, extraEnv: Record<string, string>) => {
    const driverRoot = join(root, name);
    const events: import("../src/protocol.ts").DriverEvent[] = [];
    const driver = new OpenCodeDriver({
      createRetryObserver,
      executable,
      root: driverRoot,
      cwd: root,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...extraEnv },
      redact: createRedactor(["secret-export-value", "private-stderr-secret"]),
    });
    const context = {
      request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
      signal: new AbortController().signal,
      emit: (event: import("../src/protocol.ts").DriverEvent) => events.push(event),
      session: () => {},
    };
    return { driver, driverRoot, events, context };
  };
  try {
    const failed = await runCase("fail", { FAIL_IMPORT: "1" });
    try {
      await expect(failed.driver.start(failed.context).done).rejects.toThrow("harness_failed");
      expect(failed.events.filter((e) => e.kind === "other" && e.type === "armada/turnUsage")).toEqual([
        { kind: "other", type: "armada/turnUsage", data: expectedMorphUsage },
      ]);
      const stderr = failed.events.filter((e) => e.kind === "other" && e.type === "harness_stderr");
      expect(stderr).toEqual([
        {
          kind: "other",
          type: "harness_stderr",
          data: { command: "import", exitCode: 1, text: "import schema failed: [REDACTED]\n", truncated: false },
        },
      ]);
      await expect(failed.driver.resumeSession({ ...failed.context, sessionId: "session-1" })).rejects.toThrow(
        "invalid_harness_protocol",
      );
    } finally {
      await failed.driver.close();
    }

    const oversized = await runCase("oversized", { FAIL_IMPORT: "oversized" });
    try {
      await expect(oversized.driver.start(oversized.context).done).rejects.toThrow("harness_failed");
      expect(oversized.events.filter((e) => e.kind === "other" && e.type === "harness_stderr")).toEqual([
        { kind: "other", type: "harness_stderr", data: { command: "import", exitCode: 1, truncated: true } },
      ]);
    } finally {
      await oversized.driver.close();
    }

    const task = await runCase("task", { INCLUDE_TASK_TOOL: "1" });
    try {
      await expect(task.driver.start(task.context).done).rejects.toThrow("invalid_harness_protocol");
      await expect(readFile(join(task.driverRoot, "sessions/session-1.json"), "utf8")).rejects.toThrow();
    } finally {
      await task.driver.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode emits bounded redacted harness_diagnostic on every invalid_harness_protocol branch without leaking secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-protocol-diag-"));
  const executable = await writeStrictOpenCodeExecutable(root);
  const runtimeToken = ["sk", "diag", "1234567890abcdef"].join("-");
  const boundarySecret = "boundary-secret-value-9876543210";
  const secrets = ["secret-export-value", boundarySecret];
  const createCase = (name: string, extraEnv: Record<string, string>, maxStdoutBytes?: number) => {
    const driverRoot = join(root, name);
    const events: import("../src/protocol.ts").DriverEvent[] = [];
    const driver = new OpenCodeDriver({
      createRetryObserver,
      executable,
      root: driverRoot,
      cwd: root,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...extraEnv },
      redact: createRedactor(secrets),
      ...(maxStdoutBytes === undefined ? {} : { maxStdoutBytes }),
    });
    const context = {
      request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
      signal: new AbortController().signal,
      emit: (event: import("../src/protocol.ts").DriverEvent) => events.push(event),
      session: () => {},
    };
    const diagnostics = () =>
      events.filter(
        (e): e is { kind: "other"; type: string; data: Record<string, unknown> } =>
          e.kind === "other" && e.type === "harness_diagnostic" && !!e.data && typeof e.data === "object",
      );
    return { driver, driverRoot, events, context, diagnostics };
  };
  try {
    const stdoutLimit = createCase("stdout-limit", { EXPORT_MODE: "oversized" }, 1024);
    try {
      await expect(stdoutLimit.driver.start(stdoutLimit.context).done).rejects.toThrow("invalid_harness_protocol");
      const [diag] = stdoutLimit.diagnostics();
      expect(diag?.data).toMatchObject({
        harness: "opencode",
        command: "export",
        stage: "stdout_limit",
        limitBytes: 1024,
      });
      expect(Number(diag?.data.stdoutBytes)).toBeGreaterThan(1024);
      expect(JSON.stringify(diag)).not.toContain("secret-export-value");
    } finally {
      await stdoutLimit.driver.close();
    }

    const jsonParse = createCase("json-parse", {
      EXPORT_MODE: "bad_json",
      DIAG_RUNTIME_TOKEN: runtimeToken,
      DIAG_BOUNDARY_SECRET: boundarySecret,
    });
    try {
      await expect(jsonParse.driver.start(jsonParse.context).done).rejects.toThrow("invalid_harness_protocol");
      const [diag] = jsonParse.diagnostics();
      expect(diag?.data).toMatchObject({
        harness: "opencode",
        command: "export",
        stage: "json_parse",
      });
      expect(Number(diag?.data.stdoutBytes)).toBeGreaterThan(256);
      const preview = String(diag?.data.preview ?? "");
      expect(Buffer.byteLength(preview, "utf8")).toBeLessThanOrEqual(256);
      expect(preview).toContain("[REDACTED]");
      const serialized = JSON.stringify(diag);
      expect(serialized).not.toContain("secret-export-value");
      expect(serialized).not.toContain(runtimeToken);
      expect(serialized).not.toContain("boundary-secret");
      expect(serialized).not.toContain("tail-dump");
    } finally {
      await jsonParse.driver.close();
    }

    const badShape = createCase("bad-shape", { EXPORT_MODE: "bad_shape" });
    try {
      await expect(badShape.driver.start(badShape.context).done).rejects.toThrow("invalid_harness_protocol");
      const [diag] = badShape.diagnostics();
      expect(diag?.data).toEqual({
        harness: "opencode",
        command: "export",
        stage: "export_shape",
        stdoutBytes: expect.any(Number),
        savedType: "object",
        hasInfo: true,
        infoIdMatches: false,
        infoIdType: "string",
        hasMessages: false,
        messageCount: null,
      });
      expect(JSON.stringify(diag)).not.toContain("secret-export-value");
    } finally {
      await badShape.driver.close();
    }

    const taskGuard = createCase("task-guard", { INCLUDE_TASK_TOOL: "1", INCLUDE_PARTIAL_TAIL: "1" });
    try {
      await expect(taskGuard.driver.start(taskGuard.context).done).rejects.toThrow("invalid_harness_protocol");
      const [diag] = taskGuard.diagnostics();
      expect(diag?.data).toEqual({
        harness: "opencode",
        command: "export",
        stage: "task_tool_guard",
        stdoutBytes: expect.any(Number),
        messageCount: 3,
        taskPartCount: 1,
      });
      expect(JSON.stringify(diag)).not.toContain("secret-export-value");
      expect(JSON.stringify(diag)).not.toContain("child-1");
      expect(taskGuard.events.filter((e) => e.kind === "other" && e.type === "armada/turnUsage")).toEqual([
        { kind: "other", type: "armada/turnUsage", data: expectedMorphUsage },
      ]);
      await expect(readFile(join(taskGuard.driverRoot, "sessions/session-1.json"), "utf8")).rejects.toThrow();
      await expect(readFile(join(taskGuard.driverRoot, "sessions/session-1.json.pending"), "utf8")).resolves.toBe("");
      await expect(taskGuard.driver.resumeSession({ ...taskGuard.context, sessionId: "session-1" })).rejects.toThrow(
        "invalid_harness_protocol",
      );
      await expect(taskGuard.driver.start({ ...taskGuard.context, sessionId: "session-1" }).done).rejects.toThrow(
        "invalid_harness_protocol",
      );
      expect(taskGuard.diagnostics().at(-1)?.data).toEqual({
        harness: "opencode",
        command: "import",
        stage: "restore_pending",
        stdoutBytes: 0,
      });
    } finally {
      await taskGuard.driver.close();
    }

    const badSession = createCase("bad-session", {});
    try {
      await expect(
        badSession.driver.start({ ...badSession.context, sessionId: "../secret-export-value" }).done,
      ).rejects.toThrow("invalid_harness_protocol");
      const [diag] = badSession.diagnostics();
      expect(diag?.data).toEqual({
        harness: "opencode",
        command: "import",
        stage: "session_id",
        stdoutBytes: 0,
        reason: "invalid_format",
        sessionIdLength: "../secret-export-value".length,
        preview: "../[REDACTED]",
      });
      expect(JSON.stringify(diag)).not.toContain("secret-export-value");
    } finally {
      await badSession.driver.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode captures multi-megabyte exports without pipe truncation and removes temporary export files", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-large-export-"));
  const executable = await writeStrictOpenCodeExecutable(root);
  const driverRoot = join(root, "opencode");
  const events: import("../src/protocol.ts").DriverEvent[] = [];
  const driver = new OpenCodeDriver({
    createRetryObserver,
    executable,
    root: driverRoot,
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", EXPORT_MODE: "large_json" },
    redact: createRedactor(["secret-export-value"]),
  });
  const context = {
    request: { sandboxId: "s", harness: "opencode" as const, text: "hello" },
    signal: new AbortController().signal,
    emit: (event: import("../src/protocol.ts").DriverEvent) => events.push(event),
    session: () => {},
  };
  try {
    expect(await driver.start(context).done).toBe("finished");
    const saved = await readFile(join(driverRoot, "sessions/session-1.json"), "utf8");
    expect(Buffer.byteLength(saved, "utf8")).toBeGreaterThan(1_500_000);
    expect(saved).not.toContain("secret-export-value");
    expect(saved).toContain("[REDACTED]");
    expect(await readdir(join(driverRoot, "sessions"))).toEqual(["session-1.json"]);
    expect(events.filter((e) => e.kind === "other" && e.type === "harness_diagnostic")).toEqual([]);
    expect(events.filter((e) => e.kind === "other" && e.type === "armada/turnUsage")).toEqual([
      { kind: "other", type: "armada/turnUsage", data: expectedMorphUsage },
    ]);
  } finally {
    await driver.close();
    await rm(root, { recursive: true, force: true });
  }
});

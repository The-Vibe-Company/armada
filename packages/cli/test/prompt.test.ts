import { expect, test } from "bun:test";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const id = "ab111111-1111-4111-8111-111111111111";
const listedId = "cd333333-3333-4333-8333-333333333333";
const key = "a2222222-b222-4222-8222-222222222222";
const send = { id, promptId: "prompt", conversationId: "conversation", status: "queued" };
const steer = { id, promptId: "prompt", conversationId: "conversation", delivery: "restart", mode: null };

async function prompt(args: string[], reply?: number | Record<string, unknown> | "drop") {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let error = "";
  let output = "";
  const auth = {
    env: { ARMADA_URL: "https://armada.test", ARMADA_TOKEN: "fixture-session", ARMADA_SANDBOX: id },
    session: memorySessionStore(),
    now: () => new Date(),
    open: () => {},
    out: (text: string) => {
      output += text;
    },
    err: (text: string) => {
      error += text;
    },
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const path = new URL(request.url).pathname;
      calls.push({ path, body: (await request.json()) as Record<string, unknown> });
      if (path.endsWith("/list"))
        return Response.json({ sandboxes: [{ id: listedId }], total: 1, nextPage: null, hasMore: false });
      if (reply === "drop") throw new Error("private diagnostics");
      if (typeof reply === "number")
        return Response.json(
          { error: { code: reply === 409 ? "conflict" : "unavailable", message: "temporary" } },
          { status: reply },
        );
      return Response.json(reply ?? (path.endsWith("/steer") ? steer : send), {
        headers: { "x-request-id": id },
      });
    },
  };
  const exit = await run(["prompt", ...args], auth, { auth });
  return { exit, calls, error, output };
}

test("prompt uses one wake-capable SDK request with generated or explicit UUID", async () => {
  const generated = await prompt([id, "continue the same conversation"]);
  expect(generated.exit).toBe(0);
  expect(generated.error).toContain("Waking the sandbox if paused");
  expect(generated.error).not.toContain("uncertain delivery");
  expect(generated.calls).toHaveLength(1);
  expect(generated.calls[0]?.path).toBe("/api/v1/sandbox/send");
  expect(generated.calls[0]?.body).toEqual({
    id,
    prompt: "continue the same conversation",
    request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  const explicit = await prompt([id, "continue the same conversation", "--request-id", key.toUpperCase()]);
  expect(explicit.exit).toBe(0);
  expect(explicit.calls[0]?.body.request_id).toBe(key);
  const invalid = await prompt([id, "continue the same conversation", "--request-id", "invalid"]);
  expect(invalid.exit).not.toBe(0);
  expect(invalid.calls).toHaveLength(0);
});

test("unknown send delivery reports its stable UUID without retrying the instruction", async () => {
  for (const status of [409, 503]) {
    const failed = await prompt([id, "continue the same conversation", "--request-id", key], status);
    expect(failed.exit).not.toBe(0);
    expect(failed.calls).toHaveLength(1);
    expect(failed.error).toContain(`Send request ID: ${key}`);
    expect(failed.error).not.toContain("fixture-session");
  }
});

test("prompt --steer redirects the current sandbox and preserves option-like text", async () => {
  const result = await prompt(["--steer", "--", "--model", "is literal"]);
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.output)).toEqual(steer);
  expect(result.calls).toEqual([{ path: "/api/v1/sandbox/steer", body: { id, text: "--model is literal" } }]);
});

test("prompt --steer rejects request IDs before dispatch", async () => {
  const result = await prompt(["--steer", "--request-id", key, id, "redirect"]);
  expect(result.exit).toBe(2);
  expect(result.calls).toHaveLength(0);
  expect(result.error).toContain("Unsupported prompt option '--request-id'");
});

test("prompt accepts text directly without -- when a current sandbox exists", async () => {
  const singleArg = await prompt(["Fix the test"]);
  expect(singleArg.exit).toBe(0);
  expect(singleArg.calls[0]?.body).toMatchObject({ id, prompt: "Fix the test" });

  const multiWord = await prompt(["Fix", "the", "test"]);
  expect(multiWord.exit).toBe(0);
  expect(multiWord.calls[0]?.body).toMatchObject({ id, prompt: "Fix the test" });

  const bareUuid = await prompt([id]);
  expect(bareUuid.exit).toBe(2);
  expect(bareUuid.calls).toHaveLength(0);
});

test.each([
  ["send", "foreign sandbox", { ...send, id: key }],
  ["send", "wrong request matching HTTP correlation", { ...send, requestId: id }],
  ["send", "invalid request type", { ...send, requestId: 1 }],
  ["send", "invalid runtime", { ...send, runtime: { kind: "armada", epoch: 1 } }],
  ["send", "unknown status", { ...send, status: "accepted" }],
  ["send", "empty conversation", { ...send, conversationId: "" }],
  ["steer", "foreign sandbox", { ...steer, id: key }],
  ["steer", "missing mode", { ...steer, mode: undefined }],
  ["steer", "invalid mode", { ...steer, mode: false }],
  ["steer", "invalid delivery", { ...steer, delivery: "queued" }],
  ["steer", "empty prompt", { ...steer, promptId: "" }],
] as const)("%s leaves delivery uncertain for %s", async (operation, _, receipt) => {
  const flags = operation === "send" ? ["--request-id", key] : ["--steer"];
  const result = await prompt([...flags, "--json", "private input"], { ...receipt, debug: "private diagnostics" });
  expect(result.calls.map(({ path }) => path)).toEqual([`/api/v1/sandbox/${operation}`]);
  expect(result.exit).toBe(1);
  expect(result.output).toBe("");
  expect(result.error).not.toContain("private");
  const failure = JSON.parse(result.error).error;
  expect(failure.code).toBe("unavailable");
  expect(failure.message).toContain("may have been accepted");
  if (operation === "send") expect(failure.message).toContain(`Send request ID: ${key}`);
});

test.each([key, key.toUpperCase()])("send confirms the resolved prefix and request UUID %s", async (requestId) => {
  const receipt = {
    ...send,
    id: listedId.toUpperCase(),
    status: "running",
    requestId,
    runtime: { kind: "armada", epoch: "1" },
  };
  const result = await prompt(["--request-id", key.toUpperCase(), "CD33", "continue", "--json"], {
    ...receipt,
    debug: "private diagnostics",
  });
  expect(result.calls).toEqual([
    { path: "/api/v1/sandbox/list", body: { idPrefix: "cd33", limit: 2 } },
    { path: "/api/v1/sandbox/send", body: { id: listedId, request_id: key, prompt: "continue" } },
  ]);
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.output)).toEqual(receipt);
});

test("steer confirms in-place delivery with a mode and prints only published fields", async () => {
  const receipt = { ...steer, delivery: "in-place", mode: "native" };
  const result = await prompt(["--steer", id, "redirect", "--json"], { ...receipt, debug: "private diagnostics" });
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.output)).toEqual(receipt);
});

test.each([
  ["a dropped response", "drop"],
  ["a mismatched key", { ...send, requestId: key }],
] as const)("send preserves its generated key after %s without replay", async (_, reply) => {
  const result = await prompt(["--json", "continue"], reply);
  expect(result.calls).toHaveLength(1);
  expect(result.exit).toBe(1);
  expect(result.output).toBe("");
  expect(result.error).not.toContain("private");
  expect(JSON.parse(result.error).error.message).toContain(`Send request ID: ${result.calls[0]?.body.request_id}`);
});

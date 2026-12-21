import { expect, jest, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { productionAuthIo } from "../src/auth-commands.ts";
import { control } from "../src/control.ts";
import { run } from "../src/run.ts";

test("exec allows the runtime result window and transport time after a command timeout", async () => {
  const id = randomUUID();
  const auth = productionAuthIo(
    { out: () => {}, err: () => {} },
    { ARMADA_URL: "https://armada.example", ARMADA_TOKEN: randomUUID() },
  );
  let signal: AbortSignal | undefined;
  auth.fetch = (async (_input, init) => {
    signal = init?.signal ?? undefined;
    return Response.json({ id, exitCode: null, timedOut: true, truncated: false, stdout: "", stderr: "" });
  }) as typeof fetch;
  jest.useFakeTimers();
  try {
    expect(await run(["exec", id, "--timeout", "12", "--", "pwd"], auth, { auth })).toBe(0);
    jest.advanceTimersByTime(56_999);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal?.aborted).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

test("CLI receives the runtime's 15-second outcome rather than timing out at the generic 10-second budget", async () => {
  const out: string[] = [],
    err: string[] = [];
  const auth = productionAuthIo(
    { out: (text) => out.push(text), err: (text) => err.push(text) },
    { ARMADA_URL: "https://armada.example", ARMADA_TOKEN: randomUUID() },
  );
  auth.fetch = (async (_input, init) => {
    jest.advanceTimersByTime(15_000);
    init?.signal?.throwIfAborted();
    return Response.json({ id: "sandbox", test: { ok: false, status: null, error: "connection_failed", code: null } });
  }) as typeof fetch;
  jest.useFakeTimers();
  try {
    await expect(
      control(auth, "sandbox/test-model-connection", { id: "sandbox", model: "deployment" }),
    ).rejects.toThrow();
    expect(
      await run(
        ["account", "test", "sandbox", "--model", "deployment", "--json"],
        { out: auth.out, err: auth.err },
        { auth },
      ),
    ).toBe(1);
    expect(out.join("")).toBe(
      JSON.stringify({ id: "sandbox", ok: false, status: null, error: "connection_failed", code: null }) + "\n",
    );
    expect(err.join("")).toBe("");
  } finally {
    jest.useRealTimers();
  }
});

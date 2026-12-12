import { expect, test } from "bun:test";
import { gitWorkInterpreter } from "../src/git-work.ts";
import { AUTH_HEADER, type Driver, Journal, Runner } from "../src/index.ts";

test("the compiled runtime selects the isolated stdin interpreter for private Git reads", () => {
  const signal = new AbortController().signal;
  expect(gitWorkInterpreter(signal)).toEqual([
    process.execPath,
    ["--no-install", "--no-env-file", "--config=/dev/null", "-"],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", HOME: "/home/user", BUN_BE_BUN: "1" },
      signal,
    },
  ]);
});

test("private Git reads reject invalid scope, busy runtimes and checkpoints without replaying or recording results", async () => {
  const grant = {
    token: "fixture-recovery-grant",
    sandboxId: "logical",
    generation: "g1",
    expiresAt: Date.now() + 60_000,
  };
  const journal = new Journal(":memory:", (text) => text);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runner = new Runner(journal, grant, {}, undefined, undefined, undefined, {
    enrolled: true,
    testModelConnection: async () => {
      entered.resolve();
      await release.promise;
      return { ok: true, status: 200, error: null, code: null };
    },
  });
  const request = (extra: object) =>
    runner.handle(
      new Request("https://runner/v1", {
        method: "POST",
        headers: { [AUTH_HEADER]: grant.token },
        body: JSON.stringify({
          version: 1,
          sandboxId: "logical",
          requestId: "reading",
          op: "readGitWork",
          directories: ["selected"],
          ...extra,
        }),
      }),
    );
  try {
    const cached = JSON.stringify({ version: 1, requestId: "reading", result: { status: "clean" } });
    journal.db.query("INSERT INTO requests VALUES(?,?)").run("reading", cached);
    for (const extra of [{ directories: ["../other"] }, { command: "invalid" }]) {
      const response = await request(extra);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "invalid_request" });
    }
    const active = runner.handleDialout({
      version: 1,
      sandboxId: "logical",
      op: "testModelConnection",
      requestId: "active",
      harness: "codex",
      model: "fixture",
    });
    expect(await Promise.race([entered.promise, active])).toBeUndefined();
    expect(await (await request({})).json()).toEqual({ error: "sandbox_not_ready" });
    release.resolve();
    expect((await active).status).toBe(200);
    journal.checkpointFence(grant, "preparing");
    const response = await request({});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "sandbox_not_ready" });
    expect(journal.db.query("SELECT body FROM requests WHERE id='reading'").get()).toEqual({ body: cached });
    expect(journal.events(0, 100)).toHaveLength(0);
  } finally {
    release.resolve();
    await runner.close();
    journal.close();
  }
});

// Exercises read-only transport against the test machine's /proc. This is NOT provider isolation evidence.
test("resource observation requires auth, rejects extra inputs and bypasses replay/event/process persistence", async () => {
  const grant = {
    token: "fixture-private-resource-grant",
    sandboxId: "logical",
    generation: "g1",
    expiresAt: Date.now() + 60000,
  };
  const unused: Driver = {
    start() {
      throw Error("model must not start");
    },
    async close() {},
  };
  const journal = new Journal(":memory:", (text) => text);
  const runner = new Runner(journal, grant, { claude: unused, codex: unused });
  const request = (token: string, extra: object = {}) =>
    runner.handle(
      new Request("https://runner/v1", {
        method: "POST",
        headers: { [AUTH_HEADER]: token },
        body: JSON.stringify({
          version: 1,
          sandboxId: grant.sandboxId,
          requestId: "reading",
          op: "resourceObservation",
          ...extra,
        }),
      }),
    );
  try {
    expect((await request("wrong")).status).toBe(401);
    expect((await request(grant.token, { path: "/etc/passwd" })).status).toBe(409);
    const cached = JSON.stringify({ version: 1, requestId: "reading", result: { cached: "not-observation" } });
    journal.db.query("INSERT INTO requests VALUES(?,?)").run("reading", cached);
    for (let i = 0; i < 2; i++) {
      const response = await request(grant.token);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { version: number; requestId: string; result: unknown };
      expect(body).toMatchObject({ version: 1, requestId: "reading" });
      expect(body.result).not.toEqual({ cached: "not-observation" });
      if (body.result !== null) expect(body.result).toMatchObject({ version: 1 });
    }
    expect(journal.db.query("SELECT body FROM requests WHERE id='reading'").get()).toEqual({ body: cached });
    expect(journal.db.query("SELECT count(*) as count FROM requests").get()).toEqual({ count: 1 });
    expect(journal.events(0, 100)).toHaveLength(0);
    expect(journal.db.query("SELECT count(*) as count FROM processes").get()).toEqual({ count: 0 });
  } finally {
    await runner.close();
    journal.close();
  }
});

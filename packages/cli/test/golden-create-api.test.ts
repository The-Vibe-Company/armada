import { expect, test } from "bun:test";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const token = "armada_sk_fixture_token";
test("golden create maps positional config to API with token-only auth", async () => {
  const calls: Request[] = [];
  let out = "";
  let warnings = "";
  const code = await run(
    [
      "snapshot",
      "new",
      "web",
      "--repo",
      "https://github.com/acme/web.git@feature/login",
      "--repo",
      "git@github.com:acme/api.git@release/x",
      "--init",
      "pnpm install",
      "--private",
      "--wait",
      "--org",
      "team",
    ],
    { out: (t) => (out += t), err: (t) => (warnings += t) },
    {
      auth: {
        out: () => undefined,
        err: () => undefined,
        env: { ARMADA_TOKEN: token },
        fetch: async (input, init) => {
          const r = input instanceof Request ? input : new Request(String(input), init);
          calls.push(r);
          return Response.json({
            jobId: crypto.randomUUID(),
            state: "succeeded",
            phase: "complete",
            errorCode: null,
            result: {
              name: "web",
              visibility: "private",
              snapshot: "golden-bx",
              warnings: ["skillpack_download_unavailable"],
            },
          });
        },
        now: () => new Date(),
        open: () => undefined,
        session: memorySessionStore(),
      },
    },
  );
  expect(code).toBe(0);
  expect(out).toContain("Saved snapshot: golden-bx");
  expect(warnings).toContain("Warning: skillpack_download_unavailable");
  expect(warnings).toContain("allow GitHub release egress");
  expect(calls[0]?.url).toBe("https://armada.thevibecompany.co/api/v1/golden/create");
  expect(await calls[0]?.json()).toMatchObject({
    name: "web",
    private: true,
    org: "team",
    config: {
      init: ["pnpm install"],
      repos: [
        { branch: "feature/login", dir: "web" },
        { branch: "release/x", dir: "api" },
      ],
    },
  });
});

test("token-only golden create prints an actionable API conflict and exits nonzero", async () => {
  const message =
    "Golden capacity or binding is unavailable or busy. Use an existing golden you can access, retry after any active build finishes, or ask an administrator to check the binding.";
  let errorOutput = "";
  let output = "";
  let requests = 0;
  const code = await run(
    ["snapshot", "new", "quota-probe", "--repo", "https://github.com/acme/web", "--json"],
    {
      out: (text) => {
        output += text;
      },
      err: (text) => {
        errorOutput += text;
      },
    },
    {
      auth: {
        out: () => {},
        err: () => {},
        env: { ARMADA_TOKEN: token },
        fetch: async () => {
          requests++;
          return Response.json({ error: { code: "conflict", message } }, { status: 409 });
        },
        now: () => new Date(),
        open: () => {},
        session: memorySessionStore(),
      },
    },
  );
  expect(code).toBe(1);
  expect(errorOutput).toContain("Snapshot capacity or binding is unavailable or busy. Use an existing snapshot");
  expect(JSON.parse(errorOutput.trim().split("\n").at(-1)!)).toEqual({
    error: {
      code: "conflict",
      message:
        "Snapshot capacity or binding is unavailable or busy. Use an existing snapshot you can access, retry after any active build finishes, or ask an administrator to check the binding.",
      hint: null,
    },
  });
  expect(errorOutput).not.toContain(token);
  expect(output).toBe("");
  expect(requests).toBe(1);
});

for (const outcome of ["succeeded", "failed", "billing", "recovery", "disconnected"] as const) {
  test("golden polls its admitted job without replaying admission: " + outcome, async () => {
    const requests: { path: string; body: Record<string, unknown>; init: RequestInit | undefined }[] = [];
    const jobId = crypto.randomUUID();
    let error = "";
    let output = "";
    let sleeps = 0;
    const code = await run(
      [
        "snapshot",
        "new",
        "web",
        "--repo",
        "https://github.com/acme/web.git",
        "--idempotency-key",
        "stable-admission-key",
        "--wait",
        "--timeout",
        "1",
      ],
      {
        out: (text) => {
          output += text;
        },
        err: (text) => {
          error += text;
        },
      },
      {
        sleep: async (ms) => {
          expect(ms).toBeLessThan(1000);
          sleeps++;
        },
        auth: {
          out: () => {},
          err: () => {},
          env: { ARMADA_TOKEN: token },
          session: memorySessionStore(),
          now: () => new Date(),
          open: () => {},
          fetch: async (input, init) => {
            const path = new URL(String(input)).pathname;
            requests.push({ path, body: JSON.parse(String(init?.body)), init });
            if (path.endsWith("/create"))
              return Response.json(
                { jobId, state: "queued", phase: "queued", errorCode: null, result: null },
                { status: 202 },
              );
            if (outcome === "disconnected") throw new Error("transport failed");
            return Response.json({
              jobId,
              provider: "boat",
              failureReason: outcome === "billing" || outcome === "recovery" ? "provider_payment_required" : null,
              state: outcome === "billing" ? "failed" : outcome === "recovery" ? "recovery_required" : outcome,
              phase: outcome === "failed" ? "secret_scan" : "complete",
              errorCode: outcome === "succeeded" ? null : "build_failed",
              result: outcome === "succeeded" ? { name: "web", visibility: "org", snapshot: "new-snapshot" } : null,
            });
          },
        },
      },
    );
    expect(requests.map((r) => r.path)).toEqual(["/api/v1/golden/create", "/api/v1/golden/build/status"]);
    expect(requests[0]?.body.idempotencyKey).toBe("stable-admission-key");
    expect(requests[1]?.body).toEqual({ jobId });
    expect(sleeps).toBe(1);
    for (const r of requests) expect(r.init).toMatchObject({ timeout: false, signal: expect.any(AbortSignal) });
    expect(output).toContain(jobId);
    expect(code).toBe(outcome === "succeeded" ? 0 : 1);
    if (outcome === "failed") expect(error).toContain("Build failed at secret_scan");
    if (outcome === "disconnected") expect(error).toContain("do not resubmit");
    if (outcome === "billing")
      expect(error.split("\n").find((line) => line.startsWith("armada: Build"))).toBe(
        `armada: Build ${jobId}: failed (Build failed at complete: The Boat account cannot create machines: add billing or credits on Boat, then retry.).`,
      );
    if (outcome === "recovery") {
      expect(error.split("\n").find((line) => line.startsWith("armada: Build"))).toBe(
        `armada: Build ${jobId}: recovery_required (Build failed at complete: The Boat account cannot create machines: add billing or credits on Boat. Recovery required; capacity is still held. Contact an operator or administrator to reconcile the original build before retrying.).`,
      );
      expect(error).not.toContain("then retry.");
    }
  });
}

test.each([
  "disconnected",
  "wrong_job",
  "malformed",
  "missing_result",
  "invalid_result",
  "bad_reason",
  "no_error_code",
  "failed",
])("snapshot JSON wait classifies the original build receipt on %s", async (outcome) => {
  const jobId = crypto.randomUUID();
  const paths: string[] = [];
  let out = "",
    err = "";
  const code = await run(
    ["snapshot", "new", "web", "--repo", "https://github.com/acme/web.git", "--wait", "--json"],
    { out: (s) => (out += s), err: (s) => (err += s) },
    {
      sleep: async () => {},
      auth: {
        out: () => {},
        err: () => {},
        env: { ARMADA_TOKEN: token },
        session: memorySessionStore(),
        now: () => new Date(),
        open: () => {},
        fetch: async (input) => {
          const path = new URL(String(input)).pathname;
          paths.push(path);
          if (path.endsWith("/create"))
            return Response.json(
              { jobId, state: "running", phase: "checkout_baseline", errorCode: null, result: null },
              { status: 202 },
            );
          if (outcome === "disconnected") throw new Error("transport details");
          if (outcome === "malformed") return Response.json({ jobId, state: "unknown" });
          if (outcome === "missing_result" || outcome === "invalid_result")
            return Response.json({
              jobId,
              state: "succeeded",
              phase: "complete",
              errorCode: null,
              result: outcome === "missing_result" ? null : { snapshot: 42 },
            });
          return Response.json({
            jobId: outcome === "wrong_job" ? crypto.randomUUID() : jobId,
            state: "failed",
            phase: "secret_scan",
            errorCode: outcome === "no_error_code" ? null : "build_failed",
            failureReason: outcome === "bad_reason" ? {} : null,
            result: null,
          });
        },
      },
    },
  );
  expect(paths).toEqual(["/api/v1/golden/create", "/api/v1/golden/build/status"]);
  expect(code).toBe(1);
  expect(out).toBe("");
  const failure = JSON.parse(err.trim().split("\n").at(-1)!).error;
  expect(failure.code).toBe(outcome === "failed" ? "build_failed" : "unavailable");
  expect(failure.message).toContain(jobId);
  if (outcome !== "failed") expect(failure.message).toContain(`snapshot show --build ${jobId}`);
  expect(err).not.toContain("transport details");
});

for (const state of ["succeeded", "queued"] as const) {
  test(`golden JSON output is one complete document after durable admission: ${state}`, async () => {
    const result = { name: "web", visibility: "private", snapshot: "golden-bx" };
    const job = {
      jobId: "11111111-1111-4111-8111-111111111111",
      state,
      phase: state === "succeeded" ? "complete" : "queued",
      errorCode: null,
      result: state === "succeeded" ? result : null,
    };
    const paths: string[] = [];
    let output = "";
    const code = await run(
      ["snapshot", "new", "web", "--repo", "https://github.com/acme/web.git", "--json"],
      {
        out: (text) => {
          output += text;
        },
        err: () => {},
      },
      {
        sleep: async () => {
          throw new Error("Admission-only mode must not poll.");
        },
        auth: {
          out: () => {},
          err: () => {},
          env: { ARMADA_TOKEN: token },
          session: memorySessionStore(),
          now: () => new Date(),
          open: () => {},
          fetch: async (input) => {
            paths.push(new URL(String(input)).pathname);
            return Response.json(job, { status: 202 });
          },
        },
      },
    );
    expect(code).toBe(0);
    expect(paths).toEqual(["/api/v1/golden/create"]);
    expect(JSON.parse(output)).toEqual(job);
    expect(output).not.toContain(token);
  });
}

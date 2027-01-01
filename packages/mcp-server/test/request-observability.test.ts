import { expect, jest, spyOn, test } from "bun:test";

import { registeredControlRoutes } from "../src/control-routes.ts";
import { createHandler } from "../src/http.ts";
import { continueRequest, observeProvider, observeProviderCall, observeRequest } from "../src/request-observability.ts";
import { type ControlRoutes, defineRoutes, registerRoutes } from "../src/routes.ts";
import { controlMountModule } from "../src/server-mounts.ts";
import { registerServer } from "../src/server-registration.ts";
import type { ServerServices } from "../src/server-services.ts";

test.each([
  ["HTTP request", (work: () => Promise<Response>) => observeRequest(work)],
  ["resumed request", (work: () => Promise<Response>) => continueRequest(crypto.randomUUID(), work)],
] as const)("%s logs provider success at info and refusal at warn", async (_context, run) => {
  const sinks = {
    info: spyOn(console, "info"),
    warn: spyOn(console, "warn"),
    error: spyOn(console, "error"),
  };
  try {
    await run(async () => {
      await observeProviderCall("modal", "get", async () => true);
      await observeProviderCall(
        "docker",
        "stop",
        async () => false,
        (accepted) => accepted,
      );
      return new Response();
    });
    const expected = { info: ["ok"], warn: ["error"], error: [] };
    for (const level of ["info", "warn", "error"] as const) {
      const outcomes = sinks[level].mock.calls
        .map(([line]) => JSON.parse(line))
        .filter((record) => record.event === "provider_call")
        .map((record) => record.outcome);
      expect(outcomes).toEqual(expected[level]);
    }
  } finally {
    for (const sink of Object.values(sinks)) sink.mockRestore();
  }
});

const localRoutes = registerRoutes([
  defineRoutes("local", {
    "probe/{id}": {
      pattern: /^probe\/[^/]+$/,
      methods: ["DELETE"],
      respond: () => new Response("removed", { status: 202 }),
    },
    "probe/exact": {
      methods: ["POST"],
      respond: () => new Response("created", { status: 201, headers: { location: "/result" } }),
    },
    nested: {
      methods: ["GET"],
      earlyRespond: async (_, __, dispatch) =>
        (await dispatch(new Request("https://example.test/api/v1/probe/exact", { method: "POST" })))!,
    },
    failure: {
      methods: ["GET"],
      respond: () => {
        throw new TypeError("private-failure");
      },
    },
  }),
]);

function mountedHandler(log: (line: string) => void, table: ControlRoutes = localRoutes) {
  const server = registerServer(table, [controlMountModule]);
  const now = () => new Date("2026-11-17T12:00:00Z");
  const services = { control: { now }, options: {}, handlerOptions: { log, now } } as unknown as ServerServices;
  const routes = server.assembleServer(services).mounts(() => {});
  return createHandler({ ...services.handlerOptions, routes });
}

function throwingSink(lines: string[]) {
  return (line: string) => {
    lines.push(line);
    throw new Error("sink unavailable");
  };
}

test("a throwing HTTP sink preserves the public response, headers and timing", async () => {
  const lines: string[] = [];
  const handle = mountedHandler(throwingSink(lines));
  jest.useFakeTimers();
  try {
    const response = await handle(new Request("https://example.test/api/v1/probe/exact", { method: "POST" }));
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("created");
    expect(response.headers.get("location")).toBe("/result");
    expect(response.headers.get("server-timing")).toContain("total;dur=0.00");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { event: "http_request", requestId: response.headers.get("x-request-id"), status: 201, durationMs: 0 },
    ]);
  } finally {
    jest.useRealTimers();
  }
});

test("throwing diagnostic and HTTP sinks preserve the public handler error", async () => {
  const lines: string[] = [];
  const response = await mountedHandler(throwingSink(lines))(new Request("https://example.test/api/v1/failure"));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "internal" });
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "operator_failure", requestId, phase: "http.handler", errorClass: "TypeError" },
    { event: "http_request", requestId, operation: "failure", method: "GET", status: 500, errorClass: "TypeError" },
  ]);
  expect(lines.join("")).not.toContain("private-failure");
});

test.each([true, false])("a throwing provider sink preserves a returned verdict of %s", async (accepted) => {
  const lines: string[] = [];
  const result = { accepted };
  const requestId = crypto.randomUUID();
  const reply = await continueRequest(
    requestId,
    () =>
      observeProviderCall(
        "docker",
        "stop",
        async () => result,
        (value) => value.accepted,
      ),
    throwingSink(lines),
  );
  expect(reply).toBe(result);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "provider_call", requestId, outcome: accepted ? "ok" : "error" },
  ]);
});

test("a throwing provider sink preserves the original adapter exception", async () => {
  const lines: string[] = [];
  const failure = new RangeError("private-detail");
  const adapter = observeProvider("modal", {
    async get() {
      throw failure;
    },
  });
  const requestId = crypto.randomUUID();
  await expect(continueRequest(requestId, () => adapter.get(), throwingSink(lines))).rejects.toBe(failure);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "operator_failure", requestId, phase: "get", errorClass: "RangeError" },
    { event: "provider_call", requestId, operation: "get", outcome: "error" },
  ]);
  expect(lines.join("")).not.toContain("private-detail");
});

test.each([
  ["probe/exact", "POST", "probe/exact", 201, localRoutes],
  ["probe/private-id", "DELETE", "probe/{id}", 202, localRoutes],
  ["nested", "GET", "nested", 201, localRoutes],
  ["token/whoami", "GET", "unknown", 405, localRoutes],
  ["private-route", "PROPFIND", "unknown", 405, localRoutes],
  ["token/whoami", "POST", "token/whoami", 401, registeredControlRoutes],
  ["sandboxes/deadbeef", "DELETE", "sandboxes/{id}", 401, registeredControlRoutes],
] as const)(
  "logs the outer mounted operation for %s (%s) without request data",
  async (route, method, operation, status, table) => {
    const lines: string[] = [];
    const handle = mountedHandler((line) => lines.push(line), table);
    const response = await handle(
      new Request(`https://example.test/api/v1/${route}?key=private-query`, {
        method,
        ...(method === "POST" ? { body: JSON.stringify({ id: "private-body" }) } : {}),
      }),
    );
    expect(response.status).toBe(status);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "http_request",
        method: method === "PROPFIND" ? "unknown" : method,
        operation,
        status,
        requestId: response.headers.get("x-request-id"),
        durationMs: expect.any(Number),
      },
    ]);
    expect(lines.join("")).not.toContain("private-");
  },
);

test.each([
  ["HEAD", "a".repeat(64)],
  ["GET", "a".repeat(63)],
  ["GET", `${"a".repeat(64)}/extra`],
  ["GET", "g".repeat(64)],
] as const)("does not log a digest for %s of %s", async (method, value) => {
  const lines: string[] = [];
  const request = new Request(`https://example.test/api/runtime/artifacts/${value}`, { method });
  await observeRequest(
    () => new Response(),
    (line) => lines.push(line),
    request,
  );
  expect(JSON.parse(lines[0]!)).not.toHaveProperty("artifactDigest");
  expect(lines[0]).not.toContain(value);
});

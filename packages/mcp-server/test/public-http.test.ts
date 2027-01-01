import { afterEach, expect, spyOn, test } from "bun:test";
import { VERSION } from "@armada/core";
import { createHandler, type HandlerOptions } from "../src/http.ts";

import { BUN_REQUEST_BODY_BACKSTOP } from "../src/request-body-ceiling.ts";
import { observeProvider } from "../src/request-observability.ts";

const PUBLIC_URL = "https://armada.example.test";
const forbiddenCalls: string[] = [];

function forbidden(name: string): never {
  forbiddenCalls.push(name);
  throw new Error(`Public routing must not call ${name}`);
}

function inert<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get: (_target, property) => forbidden(`${name}.${String(property)}`),
  });
}

afterEach(() => {
  const calls = forbiddenCalls.splice(0);
  expect(calls).toEqual([]);
});

/** No SQL harness, provider state, network or MCP client is needed for public routes. */
function handler(overrides: Partial<HandlerOptions> = {}) {
  const store = inert<HandlerOptions["authStore"]>("authStore");
  return createHandler({
    publicUrl: PUBLIC_URL,
    authStore: store,
    data: () => forbidden("data"),
    vault: inert<HandlerOptions["vault"]>("vault"),
    encryptionKey: undefined,
    providerFor: () => forbidden("providerFor"),
    supabase: {
      supabaseUrl: "https://project.supabase.co",
      anonKey: "anon",
      fetch: () => forbidden("supabase.fetch"),
    },
    oauth: {
      store,
      fetch: () => forbidden("oauth.fetch"),
      supabaseUrl: "https://project.supabase.co",
      anonKey: "anon",
      authSecret: "unused_auth_secret",
      publicUrl: PUBLIC_URL,
      now: () => forbidden("oauth.now"),
    },
    ...overrides,
  });
}

test("health answers without authentication and disables caching", async () => {
  const response = await handler()(new Request(`${PUBLIC_URL}/healthz`));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ ok: true, version: VERSION });
});

test.each(["false", "rejection"] as const)(
  "health exposes readiness %s as unavailable without leaking causes",
  async (mode) => {
    const response = await handler({
      ready: async () => {
        if (mode === "rejection") throw new Error("private_database_diagnostic");
        return false;
      },
    })(new Request(`${PUBLIC_URL}/healthz`));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toEqual({ ok: false, version: VERSION, reason: "database_unavailable" });
  },
);

test("CLI discovery exposes only public configuration without authentication", async () => {
  const response = await handler()(new Request(`${PUBLIC_URL}/.well-known/armada.json`));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    version: 1,
    supabaseUrl: "https://project.supabase.co",
    anonKey: "anon",
    controlUrl: PUBLIC_URL,
    providers: [],
  });
});

test("OAuth discovery takes precedence over mounted routes", async () => {
  const response = await handler({ routes: [async () => forbidden("mounted route")] })(
    new Request(`${PUBLIC_URL}/.well-known/oauth-protected-resource`),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp` });
});

test("mounted routes precede MCP and null falls through to its OAuth challenge", async () => {
  const handle = handler({
    routes: [
      async (request) => (new URL(request.url).pathname === "/api/v1/org/list" ? Response.json({ orgs: [] }) : null),
    ],
  });
  const response = await handle(new Request(`${PUBLIC_URL}/api/v1/org/list`, { method: "POST" }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ orgs: [] });
  const mcp = await handle(new Request(`${PUBLIC_URL}/mcp`, { method: "POST" }));
  expect(mcp.status).toBe(401);
  expect(mcp.headers.get("www-authenticate")).toContain(
    `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`,
  );
  expect(mcp.headers.get("access-control-allow-origin")).toBe("*");
  expect(mcp.headers.get("access-control-expose-headers")).toContain("www-authenticate");
});

test("OPTIONS /mcp answers CORS preflight without authentication", async () => {
  const response = await handler()(
    new Request(`${PUBLIC_URL}/mcp`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:6274",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
      },
    }),
  );
  expect(response.status).toBe(204);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, DELETE, OPTIONS");
  expect(response.headers.get("access-control-allow-headers")).toContain("authorization");
  expect(response.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
  expect(response.headers.get("access-control-max-age")).toBe("600");
});

test.each([
  [200, "info"],
  [404, "warn"],
  [503, "error"],
] as const)("logs HTTP %i at %s", async (status, level) => {
  const sinks = {
    info: spyOn(console, "info"),
    warn: spyOn(console, "warn"),
    error: spyOn(console, "error"),
  };
  try {
    const handle = handler({ routes: [async () => new Response(null, { status })] });
    const response = await handle(new Request(`${PUBLIC_URL}/test`));
    expect(sinks[level]).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sinks[level].mock.calls[0]![0])).toMatchObject({
      event: "http_request",
      requestId: response.headers.get("x-request-id"),
      status,
    });
    for (const [name, sink] of Object.entries(sinks)) {
      if (name !== level) expect(sink).not.toHaveBeenCalled();
    }
  } finally {
    for (const sink of Object.values(sinks)) sink.mockRestore();
  }
});

test("overlapping requests correlate provider outcomes, response headers and safe request logs", async () => {
  const lines: string[] = [];
  const blocked = Promise.withResolvers<void>();
  const privateValue = "private_request_data";
  const sandboxId = crypto.randomUUID();
  const provider = observeProvider(
    "boat",
    {
      async get(fail: boolean) {
        if (fail) {
          await blocked.promise;
          const error = Object.assign(new TypeError(privateValue), { code: "ECONNRESET" });
          error.stack += `\n    at transport (/srv/${privateValue}/packages/provider-boat/src/provider.ts:12:3)`;
          throw error;
        }
      },
    },
    { sandboxId: () => sandboxId },
  );
  const handle = handler({
    log: (line) => lines.push(line),
    routes: [
      async (request) => {
        await provider.get(request.method === "POST");
        return Response.json({ ok: true });
      },
    ],
  });
  const url = `${PUBLIC_URL}/${privateValue}?${privateValue}`;
  const failure = handle(new Request(url, { method: "POST", headers: { "x-request-id": privateValue } }));
  const ok = await handle(new Request(url));
  blocked.resolve();
  const failed = await failure;
  expect(ok.status).toBe(200);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: "internal" });
  const okId = ok.headers.get("x-request-id");
  const failedId = failed.headers.get("x-request-id");
  expect(okId).toBeTruthy();
  expect(failedId).toBeTruthy();
  expect(okId).not.toBe(failedId);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "provider_call", provider: "boat", operation: "get", requestId: okId, outcome: "ok" },
    { event: "http_request", requestId: okId, status: 200 },
    {
      event: "operator_failure",
      phase: "get",
      requestId: failedId,
      sandboxId,
      errorClass: "TypeError",
      message: "ECONNRESET",
      stack: expect.arrayContaining(["provider.ts:12:3"]),
    },
    { event: "provider_call", provider: "boat", operation: "get", requestId: failedId, outcome: "error" },
    { event: "operator_failure", phase: "http.handler", requestId: failedId },
    { event: "http_request", requestId: failedId, status: 500, errorClass: "TypeError" },
  ]);
  expect(lines.join("\n")).not.toContain(privateValue);
});

test.each([
  ["declared", "reads"],
  ["chunked", "reads"],
  ["declared", "ignores"],
  ["chunked", "ignores"],
] as const)(
  "a %s body above the ingress ceiling answers 413 with the request ID and one record when the route %s it",
  async (framing, route) => {
    const lines: string[] = [];
    const reads: number[] = [];
    const server = Bun.serve({
      port: 0,
      // The same configuration as production, at a reduced ceiling.
      maxRequestBodySize: BUN_REQUEST_BODY_BACKSTOP,
      fetch: handler({
        log: (line) => lines.push(line),
        maxRequestBodyBytes: 1024,
        routes: [
          async (request) => {
            // A route like a health check never reads its body; the ceiling must hold anyway.
            if (route === "reads") reads.push((await request.text()).length);
            return Response.json({ ok: true });
          },
        ],
      }),
    });
    try {
      const chunks = (count: number) =>
        framing === "declared"
          ? "x".repeat(count * 600)
          : new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < count; i++) controller.enqueue(new TextEncoder().encode("x".repeat(600)));
                controller.close();
              },
            });
      const post = (count: number) =>
        fetch(`http://127.0.0.1:${server.port}/bounded`, {
          method: "POST",
          body: chunks(count),
          duplex: "half",
        } as RequestInit);
      const refused = await post(4);
      expect(refused.status).toBe(413);
      expect(await refused.json()).toEqual({ error: { code: "invalid", message: "The request is too large." } });
      const requestId = refused.headers.get("x-request-id");
      expect(requestId).toBeTruthy();
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        {
          event: "http_request",
          method: "POST",
          operation: "unknown",
          requestId,
          status: 413,
          durationMs: expect.any(Number),
        },
      ]);
      const accepted = await post(1);
      expect(accepted.status).toBe(200);
      expect(reads).toEqual(route === "reads" ? [600] : []);
    } finally {
      server.stop(true);
    }
  },
);

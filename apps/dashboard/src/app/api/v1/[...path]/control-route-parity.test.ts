import { expect, test } from "bun:test";
import { controlRouteKey, operations, VIEWER_ACCESS_DENIED } from "@armada/core/contract";
import { operation } from "../../../../../../../packages/cli/src/operations.ts";
import { memorySessionStore } from "../../../../../../../packages/cli/src/session.ts";
import { Armada } from "../../../../../../../packages/sdk/src/index.ts";
import { forwardControl } from "./control-proxy.ts";

const id = "11111111-1111-4111-8111-111111111111";

for (const operation of ["send", "steer"] as const) {
  test.each([
    [403, VIEWER_ACCESS_DENIED, VIEWER_ACCESS_DENIED, false],
    [403, "private diagnostics", "unknown_response", false],
    [503, VIEWER_ACCESS_DENIED, "unknown_response", true],
    [503, "temporarily_unavailable", "unavailable", false],
    [500, "internal", "internal", true],
    [503, "internal", "unknown_response", true],
    [500, "temporarily_unavailable", "unknown_response", true],
    [503, "private diagnostics", "unknown_response", true],
    [503, null, "unknown_response", true],
  ] as const)(`SDK ${operation} through the proxy handles %i %s once`, async (status, error, code, outcomeUnknown) => {
    const previous = process.env.ARMADA_MCP_URL;
    process.env.ARMADA_MCP_URL = "https://control.test/mcp";
    const trace = "cccc3333-3333-4333-8333-333333333333";
    const replies: string[] = [];
    try {
      const client = new Armada({
        token: "fixture",
        url: "https://dashboard.test",
        readRetries: 3,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname.slice("/api/v1/".length).split("/");
          const response = await forwardControl(
            request,
            path,
            async () =>
              new Response(error ? JSON.stringify({ error, diagnostic: "private" }) : "{", {
                status,
                headers: { "content-type": "application/json", "retry-after": "5", "x-request-id": trace },
              }),
          );
          replies.push(await response.clone().text());
          return response;
        },
      });
      const result =
        operation === "send" ? client.send({ id, prompt: "continue" }) : client.steer({ id, text: "turn" });
      await expect(result).rejects.toMatchObject({
        status,
        code,
        outcomeUnknown,
        retryAfterSeconds: 5,
        requestId: trace,
      });
      expect(replies).toEqual([code === "unknown_response" ? "" : JSON.stringify({ error })]);
    } finally {
      if (previous === undefined) delete process.env.ARMADA_MCP_URL;
      else process.env.ARMADA_MCP_URL = previous;
    }
  });
}

test("Durable Agent and actor self routes preserve authenticated requests through the proxy", async () => {
  const org = "22222222-2222-4222-8222-222222222222";
  const query = `?org=${org}`;
  const bearer = "Bearer durable-agent-fixture";
  const previous = process.env.ARMADA_MCP_URL;
  process.env.ARMADA_MCP_URL = "https://control.test/mcp";
  const forwarded: Request[] = [];
  const send = (method: string, route: string, search = "") =>
    forwardControl(
      new Request(`https://dashboard.test/api/v1/${route}${search}`, {
        method,
        headers: { authorization: bearer },
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
      route.split("/"),
      async (target, options) => {
        forwarded.push(new Request(target, options));
        return new Response(null, { status: 204 });
      },
    );

  try {
    for (const [method, route, search] of [
      ["GET", "durable-agents", query],
      ["POST", "durable-agents", query],
      ["GET", `durable-agents/${id}`, query],
      ["POST", `durable-agents/${id}/events`, query],
      ["POST", `durable-agents/${id}/accounts`, query],
      ["POST", `durable-agents/${id}/archive`, query],
      ["POST", "actors/self/alarms", ""],
      ["POST", "actors/self/emit", ""],
      ["POST", "actors/self/children", ""],
      ["POST", "actors/self/idle", ""],
      ["GET", `actors/self/children/${id}`, ""],
      ["POST", `actors/self/children/${id}/stop`, ""],
    ] as const) {
      const request = `${method} ${route}`;
      expect((await send(method, route, search)).status, request).toBe(204);
      expect(forwarded).toHaveLength(1);
      const upstream = forwarded.pop();
      expect(upstream?.url).toBe(`https://control.test/api/v1/${route}${search}`);
      expect(upstream?.method).toBe(method);
      expect(upstream?.headers.get("authorization")).toBe(bearer);
      expect(await upstream?.text()).toBe(method === "POST" ? "{}" : "");
    }

    for (const [method, route] of [
      ["GET", "durable-agents/not-a-uuid"],
      ["POST", "durable-agents/not-a-uuid/events"],
      ["POST", "durable-agents/not-a-uuid/accounts"],
      ["POST", "durable-agents/not-a-uuid/archive"],
      ["POST", `durable-agents/${id}`],
      ["GET", `durable-agents/${id}/events`],
      ["POST", `durable-agents/${id}/archive/extra`],
      ["DELETE", "durable-agents"],
      ["PATCH", `durable-agents/${id}`],
      ["GET", "actors/self/idle"],
      ["POST", "actors/other/emit"],
      ["POST", "actors/self/unknown"],
      ["GET", "actors/self/children/not-a-uuid"],
      ["POST", `actors/self/children/${id}`],
      ["GET", `actors/self/children/${id}/stop`],
      ["POST", `actors/self/children/${id}/stop/extra`],
    ] as const) {
      expect((await send(method, route)).status, `${method} ${route}`).toBe(404);
    }
    expect(forwarded).toHaveLength(0);
  } finally {
    if (previous === undefined) delete process.env.ARMADA_MCP_URL;
    else process.env.ARMADA_MCP_URL = previous;
  }
});

test("user POST operations reach the dashboard proxy and direct-server POSTs stay outside it", async () => {
  const previous = process.env.ARMADA_MCP_URL;
  process.env.ARMADA_MCP_URL = "https://control.test/mcp";
  try {
    for (const operation of Object.values(operations)) {
      if (operation.route.method !== "POST" || "anonymous" in operation) continue;
      const { route } = operation;
      const direct = "directServer" in operation;
      const segments = controlRouteKey(route)
        .split("/")
        .map((segment) => segment.replace(/^\{[^}]+\}$/, id));
      const path = `/api/v1/${segments.join("/")}`;
      const forwarded: string[] = [];
      const response = await forwardControl(
        new Request(`https://dashboard.test${path}`, {
          method: "POST",
          headers: { authorization: "Bearer fixture" },
        }),
        segments,
        async (input) => {
          forwarded.push(input.href);
          return new Response(null, { status: 204 });
        },
      );
      expect(response.status, route.path).toBe(direct ? 404 : 204);
      expect(forwarded, route.path).toEqual(direct ? [] : [`https://control.test${path}`]);
    }

    const response = await forwardControl(
      new Request("https://dashboard.test/api/v1/docker-host/poll", {
        method: "POST",
        headers: { authorization: "Bearer fixture" },
      }),
      ["docker-host", "poll"],
      async () => {
        throw new Error("Host daemon polls must stay outside the user proxy");
      },
    );
    expect(response.status).toBe(404);
  } finally {
    if (previous === undefined) delete process.env.ARMADA_MCP_URL;
    else process.env.ARMADA_MCP_URL = previous;
  }
});

test("CLI info and stop forward authenticated scope through the public proxy", async () => {
  const org = "22222222-2222-4222-8222-222222222222";
  const token = "fixture-owner";
  const previous = process.env.ARMADA_MCP_URL;
  process.env.ARMADA_MCP_URL = "https://control.test/mcp";
  try {
    const cases = [
      { command: "info", route: "status", expectedBody: { id, org, recorded: true } },
      { command: "stop", route: "stop", expectedBody: { id, org } },
    ] as const;
    for (const { command, route, expectedBody } of cases) {
      const path = `/api/v1/sandbox/${route}`;
      const forwarded: Request[] = [];
      await operation(command, [id, "--org", org, "--json"], {
        env: { ARMADA_TOKEN: token, ARMADA_URL: "https://dashboard.test" },
        fetch: async (input, init) => {
          const incoming = new Request(input, init);
          expect(incoming.url).toBe(`https://dashboard.test${path}`);
          expect(incoming.headers.get("accept")).toBe("application/json");
          expect(incoming.headers.get("content-type")).toBe("application/json");
          return forwardControl(
            incoming,
            new URL(incoming.url).pathname.slice("/api/v1/".length).split("/"),
            async (target, options) => {
              forwarded.push(new Request(target, options));
              return Response.json({ id, status: "stopped", settled: true, prompt: null });
            },
          );
        },
        session: memorySessionStore(),
        now: () => new Date(0),
        open: () => {},
        out: () => {},
        err: () => {},
      });
      expect(forwarded).toHaveLength(1);
      const upstream = forwarded[0];
      expect(upstream?.url).toBe(`https://control.test${path}`);
      expect(upstream?.method).toBe("POST");
      expect(upstream?.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(upstream?.headers.get("accept")).toBe("application/json");
      expect(upstream?.headers.get("content-type")).toBe("application/json");
      expect(await upstream?.json()).toEqual(expectedBody);
    }
  } finally {
    if (previous === undefined) delete process.env.ARMADA_MCP_URL;
    else process.env.ARMADA_MCP_URL = previous;
  }
});

test("POST /api/v1/sandboxes/{uuid}/relay-ticket forwards authenticated requests and rejects unauthenticated or malformed paths", async () => {
  const previous = process.env.ARMADA_MCP_URL;
  process.env.ARMADA_MCP_URL = "https://control.test/mcp";
  try {
    const body = JSON.stringify({ mode: "pty", cwd: "/workspace" });
    const forwarded: Request[] = [];
    const send = (method: string, segments: string[], bearer: string | null = "Bearer session-fixture") =>
      forwardControl(
        new Request(`https://dashboard.test/api/v1/${segments.join("/")}`, {
          method,
          headers: {
            ...(bearer ? { authorization: bearer } : {}),
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body } : {}),
        }),
        segments,
        async (target, options) => {
          forwarded.push(new Request(target, options));
          return Response.json(
            {
              ticket: "rly_fixture",
              wsUrl: "wss://relay.test/api/v1/relay/ws",
              expiresAt: "2026-11-26T07:00:00.000Z",
            },
            { headers: { "cache-control": "no-store" } },
          );
        },
      );

    expect((await send("POST", ["sandboxes", id, "relay-ticket"], null)).status).toBe(401);
    const ok = await send("POST", ["sandboxes", id, "relay-ticket"]);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toEqual({
      ticket: "rly_fixture",
      wsUrl: "wss://relay.test/api/v1/relay/ws",
      expiresAt: "2026-11-26T07:00:00.000Z",
    });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.url).toBe(`https://control.test/api/v1/sandboxes/${id}/relay-ticket`);
    expect(forwarded[0]?.method).toBe("POST");
    expect(forwarded[0]?.headers.get("authorization")).toBe("Bearer session-fixture");
    expect(forwarded[0]?.headers.get("content-type")).toBe("application/json");
    expect(forwarded[0]?.headers.get("accept")).toBe("application/json");
    expect(await forwarded[0]?.text()).toBe(body);

    for (const [method, segments] of [
      ["POST", ["sandboxes", "not-a-uuid", "relay-ticket"]],
      ["POST", ["sandboxes", id, "relay-ticket", "extra"]],
      ["GET", ["sandboxes", id, "relay-ticket"]],
      ["DELETE", ["sandboxes", id, "relay-ticket"]],
    ] as const) {
      expect((await send(method, [...segments])).status).toBe(404);
    }
    expect(forwarded).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.ARMADA_MCP_URL;
    else process.env.ARMADA_MCP_URL = previous;
  }
});

test("outbound webhook routes forward authenticated requests with query params and reject unauthenticated or invalid paths", async () => {
  const org = "22222222-2222-4222-8222-222222222222";
  const previous = process.env.ARMADA_MCP_URL;
  process.env.ARMADA_MCP_URL = "https://control.test/mcp";
  try {
    const forwarded: { method: string; url: string; auth: string | null; body: string }[] = [];
    const send = (
      method: string,
      segments: string[],
      query: string,
      opts: { bearer?: string | null; body?: string; status?: number } = {},
    ) => {
      const bearer = opts.bearer === undefined ? "Bearer webhook-fixture" : opts.bearer;
      return forwardControl(
        new Request(`https://dashboard.test/api/v1/${segments.join("/")}${query}`, {
          method,
          headers: {
            ...(bearer ? { authorization: bearer } : {}),
            ...(opts.body ? { "content-type": "application/json" } : {}),
          },
          ...(opts.body ? { body: opts.body } : {}),
        }),
        segments,
        async (target, init) => {
          const req = new Request(target, init);
          forwarded.push({
            method: req.method,
            url: req.url,
            auth: req.headers.get("authorization"),
            body: await req.text(),
          });
          return opts.status === 204
            ? new Response(null, { status: 204 })
            : Response.json({ ok: true }, { status: opts.status ?? 200 });
        },
      );
    };

    expect((await send("GET", ["webhooks"], `?org=${org}`, { bearer: null })).status).toBe(401);
    expect((await send("POST", ["webhooks"], `?org=${org}`, { bearer: null, body: "{}" })).status).toBe(401);
    expect((await send("DELETE", ["webhooks", id], `?org=${org}`, { bearer: null })).status).toBe(401);

    const list = await send("GET", ["webhooks"], `?org=${org}`);
    expect(list.status).toBe(200);
    const deliveries = await send("GET", ["webhooks", "deliveries"], `?org=${org}&endpointId=${id}`);
    expect(deliveries.status).toBe(200);
    const createBody = JSON.stringify({ url: "https://crispy.example/api/webhooks/armada" });
    const created = await send("POST", ["webhooks"], `?org=${org}`, { body: createBody, status: 201 });
    expect(created.status).toBe(201);
    const removed = await send("DELETE", ["webhooks", id], `?org=${org}`, { status: 204 });
    expect(removed.status).toBe(204);

    expect(forwarded).toEqual([
      {
        method: "GET",
        url: `https://control.test/api/v1/webhooks?org=${org}`,
        auth: "Bearer webhook-fixture",
        body: "",
      },
      {
        method: "GET",
        url: `https://control.test/api/v1/webhooks/deliveries?org=${org}&endpointId=${id}`,
        auth: "Bearer webhook-fixture",
        body: "",
      },
      {
        method: "POST",
        url: `https://control.test/api/v1/webhooks?org=${org}`,
        auth: "Bearer webhook-fixture",
        body: createBody,
      },
      {
        method: "DELETE",
        url: `https://control.test/api/v1/webhooks/${id}?org=${org}`,
        auth: "Bearer webhook-fixture",
        body: "",
      },
    ]);

    for (const [method, segments] of [
      ["POST", ["webhooks", "deliveries"]],
      ["POST", ["webhooks", id]],
      ["GET", ["webhooks", id]],
      ["DELETE", ["webhooks"]],
      ["DELETE", ["webhooks", "not-a-uuid"]],
      ["DELETE", ["webhooks", id, "extra"]],
    ] as const) {
      expect((await send(method, [...segments], `?org=${org}`)).status).toBe(404);
    }
    expect(forwarded).toHaveLength(4);
  } finally {
    if (previous === undefined) delete process.env.ARMADA_MCP_URL;
    else process.env.ARMADA_MCP_URL = previous;
  }
});

import { expect, test } from "bun:test";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const org = "11111111-1111-4111-8111-111111111111";
const host = "22222222-2222-4222-8222-222222222222";
const credential = "33333333-3333-4333-8333-333333333333";
const requestId = "44444444-4444-4444-8444-444444444444";
const idempotencyKey = "Launch_Key_With_Case";
const image = `worker@sha256:${"a".repeat(64)}`;
const args = [
  "new",
  "--provider",
  "docker",
  "--agent",
  "codex",
  "--org",
  org,
  "--host",
  host,
  "--credential-id",
  credential,
  "--idempotency-key",
  idempotencyKey,
];
async function capture(argv: string[], fetcher: (request: Request) => Promise<Response>, config?: unknown) {
  let out = "",
    err = "";
  const code = await run(
    argv,
    {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
    {
      sleep: async () => {},
      ...(config === undefined ? {} : { readFile: async () => JSON.stringify(config) }),
      auth: {
        out: () => {},
        err: () => {},
        env: { ARMADA_TOKEN: "armada_sk_fixture_token" },
        session: memorySessionStore(),
        now: () => new Date(),
        open: () => {},
        fetch: async (input, init) => fetcher(input instanceof Request ? input : new Request(String(input), init)),
      },
    },
  );
  return { code, out, err };
}

test.each(["codex", "claude", "opencode"] as const)(
  "Docker %s CLI uses normal authenticated launch without golden or provider secrets",
  async (harness) => {
    const calls: Request[] = [];
    const receipt = { sandbox: { id: requestId, status: "starting" } };
    const result = await capture(
      [...args.map((arg) => (arg === "codex" ? harness : arg)), "--ttl", "30m", "answer once", "--json"],
      async (request) => {
        calls.push(request);
        return Response.json(receipt);
      },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(receipt);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://armada.thevibecompany.co/api/v1/sandbox/launch");
    expect(calls[0]?.headers.get("authorization")).toStartWith("Bearer armada_sk_");
    expect(await calls[0]?.json()).toEqual({
      org,
      provider: "docker",
      hostId: host,
      harness,
      credentialId: credential,
      idempotencyKey,
      ttlSeconds: 1800,
      prompt: "answer once",
    });
  },
);

test("Docker repository launch accepts a starting receipt without inventing a runtime epoch", async () => {
  const calls: Request[] = [];
  const withoutImage = args.filter((arg, index) => arg !== "--image" && args[index - 1] !== "--image");
  const result = await capture([...withoutImage, "--repo", "acme/web@feature/work"], async (request) => {
    calls.push(request);
    return Response.json({ sandbox: { id: requestId, status: "starting" } });
  });
  expect(result.code).toBe(0);
  expect(result.out).toContain(`Sandbox: ${requestId}`);
  expect(await calls[0]?.json()).toMatchObject({
    repos: [{ url: "https://github.com/acme/web", branch: "feature/work", dir: "web" }],
  });
});

test("Docker --external-ref tags the launch and --wait reports the settled status after admission", async () => {
  const calls: Request[] = [];
  const result = await capture(
    [...args, "--external-ref", "ticket/42", "--wait", "--timeout", "120", "fix it", "--json"],
    async (request) => {
      calls.push(request);
      if (new URL(request.url).pathname.endsWith("/sandbox/wait"))
        return Response.json({ id: requestId, status: "ready", settled: true, prompt: null, timedOut: false });
      return Response.json({ sandbox: { id: requestId, status: "starting" } });
    },
  );
  expect(result.code).toBe(0);
  expect(await calls[0]?.json()).toMatchObject({ externalRef: "ticket/42", prompt: "fix it" });
  expect(new URL(calls[1]!.url).pathname).toBe("/api/v1/sandbox/wait");
  expect(await calls[1]?.json()).toMatchObject({ id: requestId, org, timeout_seconds: 120 });
  expect(JSON.parse(result.out)).toEqual({
    sandbox: { id: requestId, status: "starting" },
    wait: { id: requestId, status: "ready", settled: true, prompt: null, timedOut: false },
  });
  const timedOut = await capture([...args, "--wait"], async (request) =>
    new URL(request.url).pathname.endsWith("/sandbox/wait")
      ? Response.json({ id: requestId, status: "running", settled: false, prompt: null, timedOut: true })
      : Response.json({ sandbox: { id: requestId, status: "starting" } }),
  );
  expect(timedOut.code).toBe(0);
  expect(timedOut.out).toContain("Status: running\nStill working after 60s");
  const waitFailure = await capture([...args, "--wait"], async (request) =>
    new URL(request.url).pathname.endsWith("/sandbox/wait")
      ? Response.json({ error: { code: "unavailable", message: "busy" } }, { status: 503 })
      : Response.json({ sandbox: { id: requestId, status: "starting" } }),
  );
  expect(waitFailure.code).not.toBe(0);
  expect(waitFailure.err).not.toContain("Docker launch key ");
  expect(waitFailure.err).toContain(`Launched sandbox ${requestId} (starting), but waiting failed.`);
});

test("Docker incompatible or malformed options fail before HTTP", async () => {
  const calls: Request[] = [];
  for (const flags of [
    ["--agent", "unknown"],
    ["--request-id", requestId],
    ["--variable", "PATH:33333333-3333-4333-8333-333333333333:1"],
    ["--variable", "APP_REGION:not-a-uuid:1"],
    ["--image", image],
    ["--image", `sha256:${"A".repeat(64)}`],
    ["--skill", "foo@1"],
    ["--secret", `OPENAI_API_KEY:${credential}:1`],
    ["--secret", `APP_TOKEN:${credential}:0`],
    ["--repo", "https://user:secret@example.test/web"],
    ["--connections", "a"],
    ["--credential-version", "0"],
    ["--host", "x".repeat(65)],
    ["--timeout", "30"],
    ["--wait", "--timeout", "601"],
    ["--wait", "--timeout", "1.5"],
    ["--external-ref", "x".repeat(201)],
    ["--external-ref", "line\nbreak"],
    ["one", "two"],
  ]) {
    const result = await capture([...args, ...flags], async (request) => {
      calls.push(request);
      throw Error("offline");
    });
    expect(result.code).not.toBe(0);
  }
  expect(calls).toEqual([]);
});

test.each([
  { status: 409, code: "conflict", message: "Account morph is at its limit: 2/2 agents running." },
  { status: 409, code: "host_full", message: "The selected Docker host is full." },
  { status: 400, code: "invalid_request", message: "Invalid Docker launch request." },
  { status: 401, code: "unauthorized", message: "Run armada login or update ARMADA_TOKEN." },
])("Docker pre-allocation refusal $code does not claim an unknown outcome", async ({ status, code, message }) => {
  const result = await capture(args, async () => Response.json({ error: { code, message } }, { status }));
  expect(result.code).not.toBe(0);
  expect(result.out).toBe("");
  expect(result.err).toContain(message);
  expect(result.err).not.toContain("Docker launch key ");
  expect(result.err).not.toContain("outcome is unknown");
});

test("Docker routing refusals retain the server diagnosis in JSON", async () => {
  const result = await capture([...args, "--json"], async () =>
    Response.json(
      { error: { code: "provider_routing_unavailable", message: "Private image diagnostics" } },
      { status: 503 },
    ),
  );
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(JSON.parse(result.err)).toMatchObject({
    error: { code: "provider_routing_unavailable", message: expect.stringContaining("Ask the Armada administrator") },
  });
  expect(result.err).not.toContain("Private image diagnostics");
});

test("unknown Docker launch outcome retains a stable replay key for exact retry", async () => {
  for (const mode of ["lost", "missing-sandbox-id", "server-failure", "explicit-unknown"]) {
    const result = await capture(args, async () => {
      if (mode === "lost") throw Error("offline");
      if (mode === "server-failure") return new Response("Gateway unavailable", { status: 503 });
      if (mode === "explicit-unknown") return Response.json({ error: { code: "outcome_unknown" } }, { status: 409 });
      return Response.json({ sandbox: { status: "starting" } });
    });
    expect(result.code).not.toBe(0);
    expect(result.out).toBe("");
    expect(result.err).toContain(JSON.stringify(idempotencyKey));
    expect(result.err).toContain("--idempotency-key");
    expect(result.err).toContain("do not create a replacement");
  }
});

test.each([{ flags: ["--skill", "team/notes@1.2.3", "--connections", host] }, { flags: ["--no-connections"] }])(
  "Docker forwards existing skill/MCP flags %j",
  async ({ flags }: { flags: readonly string[] }) => {
    let body: Record<string, unknown> = {};
    const result = await capture([...args, ...flags], async (request) => {
      body = (await request.json()) as Record<string, unknown>;
      return Response.json({ sandbox: { id: requestId, status: "starting" } });
    });
    expect(result.code).toBe(0);
    expect(body.connections).toEqual(flags.includes("--no-connections") ? [] : [host]);
    if (flags.includes("--skill")) expect(body.skills).toEqual(["team/notes@1.2.3"]);
  },
);
test("Docker launch resolves an exact unique non-revoked host name and refuses missing/ambiguous names", async () => {
  const receipt = { sandbox: { id: requestId, status: "starting" } };
  const namedArgs = [
    ...args.map((arg) => (arg === host ? "office" : arg === org ? "engineering" : arg)),
    "--repo",
    "acme/web@feature/work",
  ];
  const summary = {
    id: host,
    name: "office",
    state: "online",
    createdAt: "2026-11-13T00:00:00Z",
    lastSeenAt: null,
    revokedAt: null,
    version: "2.27.0",
    protocol: 1,
    upgradeRequired: false,
    sandboxes: 0,
  };
  for (const mode of ["unique", "missing", "ambiguous"]) {
    let launched = 0;
    const result = await capture(namedArgs, async (request) => {
      if (new URL(request.url).pathname.endsWith("/org/list"))
        return Response.json({ orgs: [{ id: org, name: "engineering", role: "member" }] });
      if (new URL(request.url).pathname.endsWith("/hosts/list")) {
        expect(await request.json()).toEqual({ org });
        return Response.json({
          placement: true,
          hosts:
            mode === "missing"
              ? []
              : mode === "ambiguous"
                ? [summary, { ...summary, id: credential }]
                : [summary, { ...summary, id: credential, state: "revoked" }],
        });
      }
      launched++;
      expect(await request.json()).toMatchObject({
        hostId: host,
        org: "engineering",
        repos: [{ url: "https://github.com/acme/web", branch: "feature/work", dir: "web" }],
      });
      return Response.json(receipt);
    });
    expect(result.code === 0).toBe(mode === "unique");
    expect(launched).toBe(mode === "unique" ? 1 : 0);
    if (mode !== "unique") expect(result.err).toContain(mode === "missing" ? "No non-revoked" : "ambiguous");
  }
});

test("Docker CLI translates repeated repository flags with golden branch and directory rules", async () => {
  let body: unknown;
  const result = await capture(
    [
      ...args,
      "--repo",
      "acme/web@feature/work",
      "--repo",
      "acme/api@main",
      "--variable",
      `APP_REGION:${credential}:2`,
      "--secret",
      `APP_TOKEN:${requestId}:1`,
      "--skill",
      "catalog/notes@1.0.0",
      "--connections",
      credential,
    ],
    async (request) => {
      body = await request.json();
      return Response.json({ sandbox: { id: requestId, status: "starting" } });
    },
  );
  expect(result.code).toBe(0);
  expect(body).toMatchObject({
    variables: [{ key: "APP_REGION", variableId: credential, version: 2 }],
    secrets: [{ key: "APP_TOKEN", secretId: requestId, version: 1 }],
    skills: ["catalog/notes@1.0.0"],
    connections: [credential],
    repos: [
      { url: "https://github.com/acme/web", branch: "feature/work", dir: "web" },
      { url: "https://github.com/acme/api", branch: "main", dir: "api" },
    ],
  });
});

test("Docker snapshots build through the normal golden command and launch through a scoped snapshot selector", async () => {
  const id = "55555555-5555-4555-8555-555555555555",
    config = {
      repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }],
      init: ["printf built > /home/user/proof"],
    };
  const snapshot = {
    id,
    orgId: org,
    ownerId: credential,
    name: "owned",
    provider: "docker",
    visibility: "private",
    hostId: host,
    installationId: requestId,
    hostName: "office",
    hostAvailable: true,
    status: "building",
    definitionHash: "a".repeat(64),
    builtOnVersion: "2.28.0",
    image: null,
    config,
    createdAt: "2026-11-13T00:00:00.000Z",
  };
  const build = await capture(
    [
      "snapshot",
      "new",
      "owned",
      "--provider",
      "docker",
      "--host",
      host,
      "--org",
      org,
      "--config",
      "env.json",
      "--private",
      "--request-id",
      id,
    ],
    async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/v1/docker/snapshots/create");
      expect(await request.json()).toEqual({
        org,
        hostId: host,
        requestId: id,
        name: "owned",
        visibility: "private",
        config,
      });
      return Response.json({ snapshot });
    },
    config,
  );
  expect(build.code).toBe(0);
  expect(build.out).toContain(id);
  expect(build.out).toContain("building");
  expect(build.out).toContain("Built on Armada: 2.28.0");
  for (const builtOnVersion of ["2.28.0", null]) {
    const listed = await capture(["snapshot", "ls", "--provider", "docker", "--org", org], async () =>
      Response.json({ snapshots: [{ ...snapshot, builtOnVersion }] }),
    );
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`Built on Armada ${builtOnVersion ?? "unknown version"}`);
  }
  const offered = await capture(["snapshot", "ls", "--provider", "docker", "--org", org], async () =>
    Response.json({
      currentVersion: "2.29.0",
      snapshots: [{ ...snapshot, status: "ready", image: `sha256:${"a".repeat(64)}` }],
    }),
  );
  expect(offered.out).toContain(`armada snapshot rebuild ${id} --provider docker --org ${org}`);
  const byName = await capture(["snapshot", "ls", "--provider", "docker", "--org", "engineering"], async (request) => {
    if (new URL(request.url).pathname.endsWith("/org/list"))
      return Response.json({ orgs: [{ id: org, name: "engineering", role: "member" }] });
    expect(await request.json()).toEqual({ org });
    return Response.json({ snapshots: [snapshot] });
  });
  expect(byName.code).toBe(0);
  expect(byName.out).toMatch(/ID\s+NAME\s+STATUS\s+VISIBILITY\s+HOST\s+NOTES/);
  const rebuilt = await capture(
    ["snapshot", "rebuild", id, "--provider", "docker", "--org", org, "--request-id", requestId],
    async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/v1/docker/snapshots/rebuild");
      expect(await request.json()).toEqual({ org, id, requestId });
      return Response.json({ snapshot: { ...snapshot, id: requestId, builtOnVersion: "2.29.0" } });
    },
  );
  expect(rebuilt.code).toBe(0);
  expect(rebuilt.out).toContain(`Original snapshot unchanged: ${id}`);
  expect(rebuilt.err).toContain(requestId);
  const ready = { ...snapshot, id: requestId, status: "ready", image: `sha256:${"b".repeat(64)}` };
  const observed: string[] = [];
  const waited = await capture(
    [
      "snapshot",
      "rebuild",
      id,
      "--provider",
      "docker",
      "--org",
      org,
      "--request-id",
      requestId,
      "--wait",
      "--timeout",
      "1",
      "--json",
    ],
    async (request) => {
      const operation = new URL(request.url).pathname.split("/").at(-1)!;
      observed.push(operation);
      if (operation === "get") expect(await request.json()).toEqual({ org, id: requestId });
      return Response.json({ snapshot: operation === "rebuild" ? { ...snapshot, id: requestId } : ready });
    },
  );
  expect(observed).toEqual(["rebuild", "get"]);
  expect(waited.code).toBe(0);
  expect(JSON.parse(waited.out)).toMatchObject({ id: requestId, status: "ready" });
  const show = ["snapshot", "show", requestId, "--provider", "docker", "--org", org];
  const inspect = async () => Response.json({ snapshot: ready });
  expect((await capture(show, inspect)).out).toContain("Docker snapshot owned");
  expect(JSON.parse((await capture([...show, "--json"], inspect)).out)).toMatchObject({ status: "ready" });
  expect(
    await capture(["snapshot", "rm", id, "--provider", "docker", "--org", org, "--json"], async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/v1/docker/snapshots/delete");
      expect(await request.json()).toEqual({ org, id });
      return Response.json({ deleted: true });
    }),
  ).toMatchObject({ code: 0, out: '{"deleted":true}\n' });
  const sourceArgs = args.filter(
    (arg, index) => !["--image", "--host"].includes(arg) && !["--image", "--host"].includes(args[index - 1] ?? ""),
  );
  const launched = await capture([...sourceArgs, "--golden", id, "Work"], async (request) => {
    const body = (await request.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ snapshotId: id, provider: "docker", prompt: "Work" });
    expect(body.hostId).toBeUndefined();
    expect(body.image).toBeUndefined();
    return Response.json({ sandbox: { id: requestId, status: "starting" } });
  });
  expect(launched.code).toBe(0);
  let calls = 0;
  expect(
    (
      await capture([...args, "--golden", id, "--image", image], async () => {
        calls++;
        throw Error("unexpected HTTP");
      })
    ).code,
  ).not.toBe(0);
  expect(calls).toBe(0);
});

test("Docker launch omits an unspecified account for server default resolution without choosing a local fallback", async () => {
  const withoutAccount = args.filter(
    (arg, index) => arg !== "--credential-id" && args[index - 1] !== "--credential-id",
  );
  const requests: Request[] = [];
  const result = await capture([...withoutAccount, "--json"], async (request) => {
    requests.push(request);
    return Response.json({ sandbox: { id: requestId, status: "starting" } });
  });
  expect(result.code).toBe(0);
  expect(requests).toHaveLength(1);
  expect(await requests[0]?.json()).not.toHaveProperty("credentialId");
  expect(
    await capture([...withoutAccount, "--credential-version", "1"], async () => {
      throw Error("must not contact server");
    }),
  ).toMatchObject({ code: 2 });
});

test("Docker launch and snapshot protocol mismatches exit 1 as typed operational errors", async () => {
  const badLaunch = await capture(args, async () => Response.json({ sandbox: { id: requestId } }));
  expect(badLaunch.code).toBe(1);
  expect(badLaunch.err).toContain(idempotencyKey);

  const badList = await capture(["snapshot", "ls", "--provider", "docker", "--org", org], async () =>
    Response.json({ snapshots: "not-an-array" }),
  );
  expect(badList.code).toBe(1);
  expect(badList.err).toContain("invalid snapshot response");

  const snap = {
    id: credential,
    orgId: org,
    ownerId: org,
    hostId: host,
    installationId: host,
    hostName: "office",
    hostAvailable: true,
    provider: "docker",
    name: "snap",
    visibility: "org",
    status: "building",
    definitionHash: "a".repeat(64),
    builtOnVersion: null,
    image: null,
    config: { repos: [{ url: "https://github.com/acme/web.git", dir: "web" }], init: [] },
    createdAt: "2026-11-20T00:00:00Z",
  };
  const rebuilt = await capture(
    ["snapshot", "rebuild", host, "--provider", "docker", "--org", org, "--request-id", requestId],
    async () => Response.json({ snapshot: snap }),
  );
  expect(rebuilt.code).toBe(1);
  expect(rebuilt.err).toContain("Rebuild outcome unknown");
  const interrupted = await capture(
    ["snapshot", "rebuild", host, "--provider", "docker", "--org", org, "--request-id", requestId, "--wait", "--json"],
    async (request) => {
      if (request.url.endsWith("/get")) throw new Error("transport details");
      return Response.json({ snapshot: { ...snap, id: requestId } });
    },
  );
  expect(interrupted.code).toBe(1);
  expect(JSON.parse(interrupted.err.trim().split("\n").at(-1)!).error).toMatchObject({
    code: "unavailable",
    message: expect.stringContaining(`snapshot show ${requestId} --provider docker`),
  });
});

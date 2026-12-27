import { expect, test } from "bun:test";
import type { DurableAgent } from "@armada/core/contract/durable-agents";
import type { AuthIo } from "../src/auth-commands.ts";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const id = "11111111-1111-4111-8111-111111111111";
const source = "22222222-2222-4222-8222-222222222222";
const nextSource = "33333333-3333-4333-8333-333333333333";
const timestamp = "2026-12-07T00:00:00Z";
const agent: DurableAgent = {
  id,
  orgId: id,
  ownerId: id,
  externalRef: "triage",
  provider: "modal",
  goldenId: source,
  templateId: null,
  templateRevision: null,
  entrypoint: ["/usr/bin/node"],
  stateDir: "/var/lib/armada-state",
  allowedChildTemplates: [],
  idleTimeoutSeconds: 45,
  orgSubscriptionAccess: false,
  modelAccountIds: [],
  status: "sleeping",
  generation: 0,
  activeSandboxId: null,
  lastEventAt: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};

const templateAgent = {
  ...agent,
  goldenId: null,
  templateId: source,
  templateRevision: 2,
  generation: 4,
} satisfies DurableAgent;

type RequestRecord = {
  url: string;
  method: string | undefined;
  token: string | null;
  body: unknown;
};

async function runDurable(
  args: string[],
  response: Response | object | ((request: RequestRecord, index: number) => unknown) | null = null,
  readStdin?: () => Promise<string>,
) {
  const requests: RequestRecord[] = [];
  let out = "";
  let err = "";
  const auth: AuthIo = {
    env: { ARMADA_URL: "https://armada.test", ARMADA_TOKEN: "fixture-token" },
    session: memorySessionStore(),
    preferences: { read: async () => "selected-team", write: async () => {} },
    now: () => new Date(timestamp),
    open: () => {},
    out: (value) => {
      out += value;
    },
    err: (value) => {
      err += value;
    },
    fetch: async (url, init) => {
      const request: RequestRecord = {
        url: String(url),
        method: init?.method,
        token: new Headers(init?.headers).get("authorization"),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      const index = requests.length;
      requests.push(request);
      const reply = typeof response === "function" ? response(request, index) : response;
      return reply instanceof Response ? reply : Response.json(reply);
    },
  };
  const code = await run(["durable", ...args], auth, { auth, ...(readStdin ? { readStdin } : {}) });
  return { code, out, err, requests };
}

const create = ["create", "--external-ref", "triage", "--provider", "modal", "--entrypoint", "/usr/bin/node"];
const dockerCreate = ["create", "--external-ref", "counter", "--provider", "docker", "--entrypoint", "node"];
const dockerAgent = {
  ...templateAgent,
  provider: "docker",
  externalRef: "counter",
  entrypoint: ["node", "/home/user/counter/actor.mjs"],
  generation: 0,
} satisfies DurableAgent;
const key = "saved-event-key-0001";
const send = ["send", id, "--type", "task", "--idempotency-key", key];

test.each([
  [
    [...create, "--golden-id", source],
    "POST",
    "",
    {
      externalRef: "triage",
      provider: "modal",
      goldenId: source,
      entrypoint: agent.entrypoint,
      stateDir: agent.stateDir,
      idleTimeoutSeconds: 45,
      allowedChildTemplates: [],
      orgSubscriptionAccess: false,
      modelAccountIds: [],
    },
    agent,
  ],
  [
    [
      ...create,
      "--entrypoint-arg=--worker",
      "--entrypoint-arg=",
      "--template-id",
      source,
      "--template-revision",
      "2",
      "--state-dir",
      "/data",
      "--idle-timeout-seconds",
      "90",
      "--allow-child-template",
      source,
      "--allow-child-template",
      id,
    ],
    "POST",
    "",
    {
      externalRef: "triage",
      provider: "modal",
      templateId: source,
      templateRevision: 2,
      entrypoint: ["/usr/bin/node", "--worker", ""],
      stateDir: "/data",
      idleTimeoutSeconds: 90,
      allowedChildTemplates: [source, id],
      orgSubscriptionAccess: false,
      modelAccountIds: [],
    },
    {
      ...agent,
      goldenId: null,
      templateId: source,
      templateRevision: 2,
      entrypoint: ["/usr/bin/node", "--worker", ""],
    },
  ],
  [
    [
      ...dockerCreate,
      "--template-id",
      source,
      "--template-revision",
      "2",
      "--entrypoint-arg",
      dockerAgent.entrypoint[1],
    ],
    "POST",
    "",
    {
      externalRef: "counter",
      provider: "docker",
      templateId: source,
      templateRevision: 2,
      entrypoint: dockerAgent.entrypoint,
      stateDir: agent.stateDir,
      idleTimeoutSeconds: 45,
      allowedChildTemplates: [],
      orgSubscriptionAccess: false,
      modelAccountIds: [],
    },
    dockerAgent,
  ],
  [["ls"], "GET", "", undefined, { agents: [agent, dockerAgent] }],
  [["get", id], "GET", `/${id}`, undefined, agent],
  [
    [...send, "--payload", "-"],
    "POST",
    `/${id}/events`,
    { type: "task", idempotencyKey: key, payload: { work: [1, null] } },
    { id, status: "queued" },
  ],
  [["archive", id, "--yes"], "POST", `/${id}/archive`, undefined, { id, status: "archived" }],
] as const)(
  "routes %j through the authenticated API and emits its JSON receipt",
  async (args, method, path, body, response) => {
    const result = await runDurable(
      [...args, "--org", "test org", "--json"],
      response,
      async () => '{"work":[1,null]}',
    );
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(JSON.parse(result.out)).toEqual(response);
    expect(result.requests).toEqual([
      {
        url: `https://armada.test/api/v1/durable-agents${path}?org=test+org`,
        method,
        token: "Bearer fixture-token",
        body,
      },
    ]);
  },
);

test("lists durable agents as a table in the selected organization", async () => {
  const result = await runDurable(["ls"], { agents: [agent] });
  expect(result.code).toBe(0);
  expect(result.out).toContain("sleeping");
  expect(result.out).toContain("triage");
  expect(result.requests).toMatchObject([{ url: "https://armada.test/api/v1/durable-agents?org=selected-team" }]);
});

test("updates a template durable agent's revision after reading its current source", async () => {
  const updated = { ...templateAgent, templateRevision: 3 };
  const result = await runDurable(
    ["image", id, "--template-revision", "3", "--expected-generation", "4", "--org", "test org", "--json"],
    (_req, index) => (index === 0 ? templateAgent : updated),
  );
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(JSON.parse(result.out)).toEqual(updated);
  expect(result.requests).toEqual([
    {
      url: `https://armada.test/api/v1/durable-agents/${id}?org=test+org`,
      method: "GET",
      token: "Bearer fixture-token",
      body: undefined,
    },
    {
      url: `https://armada.test/api/v1/durable-agents/${id}/image?org=test+org`,
      method: "POST",
      token: "Bearer fixture-token",
      body: {
        expectedGeneration: 4,
        expected: { templateId: source, templateRevision: 2 },
        target: { templateId: source, templateRevision: 3 },
      },
    },
  ]);
});

test("sends allowDefinitionChange for a template revision only when the flag is given", async () => {
  const updated = { ...templateAgent, templateRevision: 3 };
  const result = await runDurable(
    ["image", id, "--template-revision", "3", "--allow-definition-change", "--expected-generation", "4", "--json"],
    (_req, index) => (index === 0 ? templateAgent : updated),
  );
  expect(result.code).toBe(0);
  expect(result.requests[1]?.body).toEqual({
    expectedGeneration: 4,
    expected: { templateId: source, templateRevision: 2 },
    target: { templateId: source, templateRevision: 3 },
    allowDefinitionChange: true,
  });

  const golden = await runDurable(
    ["image", id, "--golden", nextSource, "--allow-definition-change", "--expected-generation", "0", "--json"],
    agent,
  );
  expect(golden.code).toBe(2);
  expect(golden.requests).toEqual([]);
  expect(JSON.parse(golden.err).error.message).toContain("--allow-definition-change requires --template-revision.");
});

test("updates a golden durable agent's snapshot with generation 0 and prints table output", async () => {
  const updated = { ...agent, goldenId: nextSource };
  const result = await runDurable(["image", id, "--golden", nextSource, "--expected-generation", "0"], (_req, index) =>
    index === 0 ? agent : updated,
  );
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.out).toContain("triage");
  expect(result.out).toContain("sleeping");
  expect(result.requests).toEqual([
    {
      url: `https://armada.test/api/v1/durable-agents/${id}?org=selected-team`,
      method: "GET",
      token: "Bearer fixture-token",
      body: undefined,
    },
    {
      url: `https://armada.test/api/v1/durable-agents/${id}/image?org=selected-team`,
      method: "POST",
      token: "Bearer fixture-token",
      body: {
        expectedGeneration: 0,
        expected: { goldenId: source },
        target: { goldenId: nextSource },
      },
    },
  ]);
});

test.each([
  [templateAgent, ["--golden", nextSource], "--template-revision"],
  [agent, ["--template-revision", "2"], "--golden"],
] as const)(
  "refuses mismatched image flag for actor kind locally without posting",
  async (current, targetFlag, expectedHint) => {
    const result = await runDurable(
      ["image", id, ...targetFlag, "--expected-generation", String(current.generation), "--json"],
      current,
    );
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]?.method).toBe("GET");
    expect(JSON.parse(result.err).error.message).toContain(expectedHint);
  },
);

test("rejects stale expected-generation locally after reading the agent without posting", async () => {
  const result = await runDurable(
    ["image", id, "--template-revision", "3", "--expected-generation", "3", "--json"],
    templateAgent,
  );
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.requests).toHaveLength(1);
  expect(result.requests[0]?.method).toBe("GET");
  const error = JSON.parse(result.err).error;
  expect(error.code).toBe("conflict");
  expect(error.message).toContain("4");
  expect(error.message).toContain("3");
});

test("surfaces server conflict from durable image update on stderr", async () => {
  const conflict = Response.json({ error: { code: "conflict", message: "Durable agent changed." } }, { status: 409 });
  const result = await runDurable(
    ["image", id, "--golden", nextSource, "--expected-generation", "0", "--json"],
    (_req, index) => (index === 0 ? agent : conflict),
  );
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.requests).toHaveLength(2);
  expect(JSON.parse(result.err).error.code).toBe("conflict");
});

test.each([
  ["archive", id],
  ["get", "../other"],
  ["get", id, "--expected-generation", "0"],
  ["ls", "--type", "task"],
  ["image", id, "--template-revision", "2"],
  ["image", id, "--expected-generation", "0"],
  ["image", id, "--template-revision", "2", "--golden", nextSource, "--expected-generation", "0"],
  ["image", id, "--template-revision", "0", "--expected-generation", "0"],
  ["image", id, "--golden", "not-a-uuid", "--expected-generation", "0"],
  ["image", id, "--golden", nextSource, "--expected-generation", "-1"],
  ["image", id, "--golden", nextSource, "--expected-generation", "0", "--yes"],
  [...send, "--payload", "not-json"],
  [...create, "--golden-id", source, "--template-id", source],
  [...dockerCreate, "--golden-id", source],
  [...dockerCreate, "--template-id", source, "--state-dir", "/root/data"],
  [...dockerCreate, "--template-id", source, "--state-dir", "/tmp/state"],
])("rejects invalid arguments %j without making a request", async (...args) => {
  const result = await runDurable([...args, "--json"]);
  expect(result.code).toBe(2);
  expect(result.requests).toEqual([]);
  expect(result.out).toBe("");
  expect(JSON.parse(result.err).error.message.length).toBeGreaterThan(0);
});

test("reports a durable agent API error on stderr", async () => {
  const denied = Response.json({ error: { code: "forbidden", message: "Access denied." } }, { status: 403 });
  const result = await runDurable(["get", id, "--json"], denied);
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(JSON.parse(result.err).error.code).toBe("forbidden");
});

test.each([[], ["create"], ["ls"], ["get"], ["image"], ["send"], ["archive"]])(
  "prints focused durable help for %j without an API call",
  async (...path) => {
    const result = await runDurable([...path, "--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toStartWith(`Usage: armada durable ${path.length ? path.join(" ") : "<command>"} `);
    expect(result.requests).toEqual([]);
  },
);

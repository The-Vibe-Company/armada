import { expect, test } from "bun:test";
import type { DurableAgent } from "@armada/core/contract/durable-agents";
import type { AuthIo } from "../src/auth-commands.ts";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const id = "11111111-1111-4111-8111-111111111111";
const source = "22222222-2222-4222-8222-222222222222";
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

async function runDurable(args: string[], response: unknown = null, readStdin?: () => Promise<string>) {
  const requests: unknown[] = [];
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
      requests.push({
        url: String(url),
        method: init?.method,
        token: new Headers(init?.headers).get("authorization"),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      return response instanceof Response ? response : Response.json(response);
    },
  };
  const code = await run(["durable", ...args], auth, { auth, ...(readStdin ? { readStdin } : {}) });
  return { code, out, err, requests };
}

const create = ["create", "--external-ref", "triage", "--provider", "modal", "--entrypoint", "/usr/bin/node"];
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
  [["ls"], "GET", "", undefined, { agents: [agent] }],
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

test.each([
  ["archive", id],
  ["get", "../other"],
  ["ls", "--type", "task"],
  [...send, "--payload", "not-json"],
  [...create, "--golden-id", source, "--template-id", source],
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

test.each([[], ["create"], ["ls"], ["get"], ["send"], ["archive"]])(
  "prints focused durable help for %j without an API call",
  async (...path) => {
    const result = await runDurable([...path, "--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toStartWith(`Usage: armada durable ${path.length ? path.join(" ") : "<command>"} `);
    expect(result.requests).toEqual([]);
  },
);

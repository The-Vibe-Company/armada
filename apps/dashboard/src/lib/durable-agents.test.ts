import { expect, test } from "bun:test";
import { createDurableAgentControl } from "./control.ts";
import { agent, ID, ORG, OWNER } from "./durable-agents.fixture.ts";
import {
  canArchiveDurableAgent,
  countDurableAgents,
  durableAgentFailure,
  durableAgentLook,
  parseDurableAgents,
} from "./durable-agents.ts";

test("awake agents pulse in their tone and every status counts under one tab", () => {
  expect(durableAgentLook("running")).toMatchObject({ tone: "success", pulse: true, bucket: "active" });
  expect(durableAgentLook("sleeping")).toMatchObject({ tone: "neutral", pulse: false, bucket: "sleeping" });
  expect(durableAgentLook("error")).toMatchObject({ tone: "destructive", bucket: "error" });
  const statuses = ["waking", "running", "draining", "sleeping", "error", "archived"] as const;
  expect(countDurableAgents(statuses.map((status) => agent(status)))).toEqual({
    all: 6,
    active: 3,
    sleeping: 1,
    archived: 1,
    error: 1,
  });
});

test("only the owner or an admin may archive, and never twice", () => {
  expect(canArchiveDurableAgent(agent("sleeping"), { userId: OWNER, admin: false })).toBe(true);
  expect(canArchiveDurableAgent(agent("sleeping"), { userId: ID, admin: false })).toBe(false);
  expect(canArchiveDurableAgent(agent("running"), { userId: ID, admin: true })).toBe(true);
  expect(canArchiveDurableAgent(agent("archived"), { userId: OWNER, admin: true })).toBe(false);
});

test("a list keeps agents on the contract and of the organization, and refuses a missing list", () => {
  const other = { ...agent("running", "40000000-0000-4000-8000-000000000002"), orgId: OWNER };
  expect(parseDurableAgents({ agents: [agent("sleeping"), other, { id: "off-contract" }] }, ORG)).toEqual([
    agent("sleeping"),
  ]);
  expect(parseDurableAgents({ items: [] }, ORG)).toBeNull();
});

test("durable agent control reads with GET under the selected org and confirms an archive", async () => {
  const docker = { ...agent("sleeping", "40000000-0000-4000-8000-000000000003"), provider: "docker" as const };
  const mixed = [agent("running"), docker];
  const calls: { url: string; method: string | undefined; body: unknown }[] = [];
  let reply: (url: string) => Response = (url) =>
    Response.json(
      url.includes("/archive")
        ? { id: ID, status: "archived" }
        : url.includes(ID)
          ? agent("running")
          : { agents: mixed },
    );
  const control = createDurableAgentControl({
    serverUrl: "https://armada.test/mcp",
    token: "synthetic-viewer-token",
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, body: init?.body });
        return reply(String(input));
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect(await control.list(ORG)).toEqual(mixed);
  expect((await control.get(ORG, ID)).status).toBe("running");
  await control.archive(ORG, ID);
  expect(calls).toEqual([
    { url: `https://armada.test/api/v1/durable-agents?org=${ORG}`, method: "GET", body: undefined },
    { url: `https://armada.test/api/v1/durable-agents/${ID}?org=${ORG}`, method: "GET", body: undefined },
    { url: `https://armada.test/api/v1/durable-agents/${ID}/archive?org=${ORG}`, method: "POST", body: undefined },
  ]);
  reply = () => Response.json({ error: { code: "forbidden", message: "raw server text" } }, { status: 403 });
  const refused = await control.archive(ORG, ID).catch((error: unknown) => error);
  expect(refused).toMatchObject({ status: 403 });
  expect(durableAgentFailure(refused as { status: number; message: string })).toBe(
    "Only the agent's owner or an organization admin can archive it.",
  );
});

import { expect, test } from "bun:test";
import { ArmadaClient, type UpdateDurableAgentImageResponse } from "../src/index.ts";

const id = "11111111-1111-4111-8111-111111111111";
const templateId = "22222222-2222-4222-8222-222222222222";
const goldenId = "33333333-3333-4333-8333-333333333333";
const nextGoldenId = "44444444-4444-4444-8444-444444444444";
const timestamp = "2026-12-07T00:00:00Z";
const body = { type: "work", payload: { steps: [1, null] }, idempotencyKey: "saved-event-key-0001" };
const updatedAgent: UpdateDurableAgentImageResponse = {
  id,
  orgId: id,
  ownerId: id,
  externalRef: "triage",
  provider: "modal",
  goldenId: null,
  templateId,
  templateRevision: 2,
  entrypoint: ["/usr/bin/node"],
  stateDir: "/var/lib/armada-state",
  allowedChildTemplates: [],
  idleTimeoutSeconds: 45,
  orgSubscriptionAccess: false,
  modelAccountIds: [],
  status: "sleeping",
  generation: 3,
  activeSandboxId: null,
  lastEventAt: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};

test("durable event sends use the given key, request options and API route", async () => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  const client = new ArmadaClient({
    url: "https://armada.test",
    token: "fixture-token",
    fetch: async (url, init) => {
      calls.push([url, init?.method, init?.body, new Headers(init?.headers).get("authorization")]);
      controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      return Response.json({ id, status: "queued" });
    },
  });
  expect(await client.durableAgents.send({ ...body, id, org: "one&two" }, { signal: controller.signal })).toEqual({
    id,
    status: "queued",
  });
  expect(calls).toEqual([
    [
      `https://armada.test/api/v1/durable-agents/${id}/events?org=one%26two`,
      "POST",
      JSON.stringify(body),
      "Bearer fixture-token",
    ],
  ]);
});

test("durable reads can retry HTTP failures while archive is submitted once", async () => {
  const calls: string[] = [];
  const client = new ArmadaClient({
    token: "fixture-token",
    readRetries: 1,
    fetch: async (url, init) => {
      calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
      if (calls.length === 2) return Response.json({ agents: [] });
      return Response.json({ error: { code: "unavailable" } }, { status: 502 });
    },
  });
  expect(await client.durableAgents.list()).toEqual({ agents: [] });
  await expect(client.durableAgents.archive({ id })).rejects.toMatchObject({ status: 502, outcomeUnknown: true });
  expect(calls).toEqual([
    "GET /api/v1/durable-agents",
    "GET /api/v1/durable-agents",
    `POST /api/v1/durable-agents/${id}/archive`,
  ]);
});

test("durable updateImage posts CAS source change with org query and request options without retrying", async () => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  const imageBody = {
    expectedGeneration: 3,
    expected: { templateId, templateRevision: 1 },
    target: { templateId, templateRevision: 2 },
  };
  const client = new ArmadaClient({
    url: "https://armada.test",
    token: "fixture-token",
    readRetries: 2,
    fetch: async (url, init) => {
      calls.push([url, init?.method, init?.body, new Headers(init?.headers).get("authorization")]);
      if (calls.length === 1) {
        controller.abort();
        expect(init?.signal?.aborted).toBe(true);
        return Response.json(updatedAgent);
      }
      return Response.json({ error: { code: "unavailable" } }, { status: 502 });
    },
  });

  expect(
    await client.durableAgents.updateImage({ ...imageBody, id, org: "one&two" }, { signal: controller.signal }),
  ).toEqual(updatedAgent);

  const goldenBody = {
    expectedGeneration: 0,
    expected: { goldenId },
    target: { goldenId: nextGoldenId },
  };
  await expect(client.durableAgents.updateImage({ ...goldenBody, id })).rejects.toMatchObject({
    status: 502,
    outcomeUnknown: true,
  });

  expect(calls).toEqual([
    [
      `https://armada.test/api/v1/durable-agents/${id}/image?org=one%26two`,
      "POST",
      JSON.stringify(imageBody),
      "Bearer fixture-token",
    ],
    [
      `https://armada.test/api/v1/durable-agents/${id}/image`,
      "POST",
      JSON.stringify(goldenBody),
      "Bearer fixture-token",
    ],
  ]);

  await expect(client.durableAgents.updateImage({ ...goldenBody, id: "../bad" })).rejects.toThrow(
    "Invalid durable agent ID.",
  );
});

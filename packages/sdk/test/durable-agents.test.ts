import { expect, test } from "bun:test";
import { ArmadaClient } from "../src/index.ts";

const id = "11111111-1111-4111-8111-111111111111";
const body = { type: "work", payload: { steps: [1, null] }, idempotencyKey: "saved-event-key-0001" };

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

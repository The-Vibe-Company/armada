import { expect, mock, test } from "bun:test";
import { operations } from "@armada/core/contract";
import { callSharedTool } from "../src/tool-api.ts";
import type { ToolContext } from "../src/tools.ts";
import { fakeBoat } from "./support.ts";

const recordedRow = {
  id: "sandbox",
  provider: "boat",
  providerSandboxId: "machine",
  harness: "codex",
  golden: "golden",
  visibility: "private",
  model: null,
  reasoningEffort: null,
  status: "ready",
  statusReason: null,
  stoppedAt: null,
  taskPromptId: null,
  conversationIds: [],
  expiresAt: null,
};

test.each([
  { seconds: 1, duration: 5000, expectedReads: 1, timedOut: true },
  { seconds: 2, duration: 5000, expectedReads: 2, timedOut: true },
  { seconds: 2, duration: 10, expectedReads: 2, timedOut: false },
])("wait observes its deadline with a $seconds s budget and a $duration ms poll", async (example) => {
  let time = 0;
  let reads = 0;
  const get = async () => {
    time += ++reads === 1 ? 10 : example.duration;
    return { ...recordedRow, status: reads === 1 ? "starting" : "deleted" };
  };
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: { sandboxes: { get } },
    now: () => new Date(time),
    sleep: async (ms: number) => {
      time += ms;
    },
  } as unknown as ToolContext;
  const result = await callSharedTool(context, "wait", { id: recordedRow.id, timeout_seconds: example.seconds });
  expect(operations.waitSandbox.output.parse(result)).toMatchObject({
    timedOut: example.timedOut,
    settled: !example.timedOut,
    status: example.timedOut ? "starting" : "deleted",
  });
  expect(reads).toBe(example.expectedReads);
  if (example.seconds === 1) expect(time).toBe(1000);
});

test("wait cancels a late observation and returns the authorized recorded state without publishing it", async () => {
  const budget = new AbortController();
  const update = mock(async () => {});
  const events = mock(async () => ({ events: [], hasMore: false }));
  const get = mock(async (_id: string, _options?: { signal: AbortSignal }) => {
    budget.abort();
    return { state: "stopped" };
  });
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: { sandboxes: { get: async () => recordedRow, update } },
    now: () => new Date(0),
    liveStatusBudget: () => budget.signal,
    provider: async () => ({ id: "boat", get, events }),
  } as unknown as ToolContext;
  const result = await callSharedTool(context, "wait", { id: recordedRow.id, timeout_seconds: 1 });
  expect(operations.waitSandbox.output.parse(result)).toMatchObject({
    timedOut: true,
    settled: false,
    status: "ready",
  });
  expect(get.mock.calls[0]?.[1]?.signal).toBe(budget.signal);
  expect(events).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test.each([
  { expires: "state", prompt: null, settled: false, late: true },
  { expires: "history", prompt: { state: "finished" }, settled: true, late: false },
] as const)("a budget spent while the provider reads its $expires", async ({ expires, prompt, settled, late }) => {
  const boat = fakeBoat();
  const native = boat.providerFor("placeholder");
  const machine = await native.fork({ from: "snapshot" });
  const turn = await native.prompt({ sandboxId: machine.id, harness: "codex", text: "work" });
  boat.finish(machine.id, turn.promptId, "finished");
  const budget = new AbortController();
  const provider = {
    ...native,
    getPrompt: async (request: Parameters<typeof native.getPrompt>[0]) => {
      if (expires === "state") budget.abort();
      return native.getPrompt(request);
    },
    events: async (request: Parameters<typeof native.events>[0]) => {
      budget.abort();
      return native.events(request);
    },
  };
  const row = { ...recordedRow, providerSandboxId: machine.id, taskPromptId: turn.promptId };
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: { sandboxes: { get: async () => row, update: async () => {} } },
    now: () => new Date(2000),
    provider: async () => provider,
    liveStatusBudget: () => budget.signal,
  } as unknown as ToolContext;

  expect(await callSharedTool(context, "status", { id: row.id })).toMatchObject({
    status: "ready",
    prompt,
    settled,
    statusMessage: late ? "Live details did not answer within 2 seconds; showing recorded state." : null,
  });
});

test("a deleted sandbox is settled even when the budget is already spent", async () => {
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: { sandboxes: { get: async () => ({ ...recordedRow, status: "deleted" }) } },
    now: () => new Date(2000),
    liveStatusBudget: () => AbortSignal.abort(),
  } as unknown as ToolContext;

  expect(await callSharedTool(context, "status", { id: recordedRow.id })).toMatchObject({
    status: "deleted",
    settled: true,
  });
});

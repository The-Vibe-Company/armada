import { expect, mock, test } from "bun:test";
import { operations } from "@armada/core/contract";
import { DataError } from "../src/data-error.ts";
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

async function observe(method: "status" | "zero wait" | "positive wait", context: ToolContext) {
  const id = recordedRow.id;
  if (method === "status")
    return operations.sandboxStatus.output.parse(await callSharedTool(context, "status", { id }));
  return operations.waitSandbox.output.parse(
    await callSharedTool(context, "wait", { id, timeout_seconds: method === "zero wait" ? 0 : 1 }),
  );
}

function rejectedObservation(
  status: "running" | "ready",
  state: "stopped" | "failed",
  reload: "stalled" | "hidden" | "running" | "stopped" | "failed",
) {
  const budget = new AbortController();
  const stall = async () => {
    budget.abort();
    return Promise.withResolvers<never>().promise;
  };
  const row = { ...recordedRow, status, boatRuntime: true, lifecycleGeneration: 3 };
  const usage = {
    computeSeconds: 30,
    turnCount: 1,
    turns: [{ promptId: "native-usage", model: null, inputTokens: 1, outputTokens: 2, cachedTokens: 0 }],
  };
  let rejected = false;
  let collected = false;
  const update = mock(async () => {
    rejected = true;
    throw new DataError("stale", "sandbox_not_ready");
  });
  const recover = mock(async () => {
    if (reload === "stalled") return stall();
    if (reload === "hidden") return null;
    return {
      ...row,
      lifecycleGeneration: 4,
      status: reload,
      statusReason: reload === "failed" ? "Confirmed failure" : null,
      stoppedAt: reload === "running" ? null : new Date(0).toISOString(),
      usage,
    };
  });
  const aliases = mock(stall);
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: {
      sandboxes: {
        get: async () => (rejected ? recover() : collected ? { ...row, usage } : row),
        update,
        recordUsage: async () => {
          collected = true;
        },
      },
    },
    accountTurns: {
      status: async () => (state === "failed" ? { nativePromptId: "native", publicPromptId: "public" } : null),
      publicPromptIds: aliases,
    },
    now: () => new Date(0),
    liveStatusBudget: () => budget.signal,
    provider: async () => ({
      id: "boat",
      get: async () => ({ state, providerState: "rejected", retainedSnapshot: "usable", error: "Rejected failure" }),
      getPrompt: async () => ({ status: "finished" }),
      events: async () => ({ events: [], hasMore: false }),
    }),
  } as unknown as ToolContext;
  return { context, update, recover, aliases, budget };
}

test.each([
  ["status", "running", "stopped"],
  ["zero wait", "ready", "stopped"],
  ["positive wait", "running", "stopped"],
  ["status", "ready", "failed"],
  ["zero wait", "running", "failed"],
  ["positive wait", "ready", "failed"],
] as const)("%s discards a rejected %s to %s projection before the scoped reload", async (method, status, state) => {
  const { context, update, recover, aliases } = rejectedObservation(status, state, "stalled");
  const result = await observe(method, context);
  expect(update).toHaveBeenCalledWith(
    recordedRow.id,
    expect.objectContaining({ expectedGeneration: 3, providerObservation: { fromState: status }, status: state }),
  );
  expect(recover).toHaveBeenCalledTimes(1);
  expect(aliases).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    status,
    statusReason: null,
    providerState: null,
    prompt: null,
    usage: null,
    settled: false,
    ...(method !== "status" && { timedOut: true }),
  });
});

test("a completed scoped reload wins if the deadline expires as the observation returns", async () => {
  const { context, budget } = rejectedObservation("ready", "failed", "stopped");
  context.measure = async (phase, work) => {
    const result = await work();
    if (phase === "state") budget.abort();
    return result;
  };
  expect(await observe("zero wait", context)).toMatchObject({
    status: "stopped",
    statusReason: null,
    providerState: null,
    prompt: null,
    settled: true,
    timedOut: false,
    usage: { computeSeconds: 30, turns: [] },
  });
});

test.each([
  ["zero wait", "running"],
  ["positive wait", "stopped"],
  ["status", "failed"],
] as const)("%s keeps the scoped %s reload when alias lookup stalls", async (method, reload) => {
  const { context, recover, aliases } = rejectedObservation("ready", "failed", reload);
  const result = await observe(method, context);
  expect(recover).toHaveBeenCalledTimes(1);
  expect(aliases).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toContain("native");
  expect(result).toMatchObject({
    status: reload,
    statusReason: reload === "failed" ? "Confirmed failure" : null,
    providerState: null,
    prompt: null,
    settled: reload !== "running",
    usage: { computeSeconds: 30, turns: [] },
    ...(method !== "status" && { timedOut: reload === "running" }),
  });
});

test("a missing scoped reload keeps the lifecycle refusal", async () => {
  const { context, aliases } = rejectedObservation("running", "failed", "hidden");
  await expect(observe("status", context)).rejects.toMatchObject({ code: "sandbox_not_ready" });
  expect(aliases).not.toHaveBeenCalled();
});

test.each([
  ["status", "stopping", "archiving"],
  ["zero wait", "stopping", "archiving"],
  ["positive wait", "stopping", "archiving"],
  ["zero wait", "stopped", "archived"],
  ["status", "failed", "error"],
] as const)("%s preserves runtime %s evidence while usage is stalled", async (method, state, providerState) => {
  const budget = new AbortController();
  const row = { ...recordedRow, boatRuntime: true, lifecycleGeneration: 3 };
  const update = mock(async () => {});
  const recordUsage = mock(async () => {});
  let pages = 0;
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: { sandboxes: { get: async () => row, update, recordUsage } },
    now: () => new Date(0),
    liveStatusBudget: () => budget.signal,
    provider: async () => ({
      id: "boat",
      get: async () => ({ state, providerState, retainedSnapshot: "usable", error: "Machine failed" }),
      events: async () => {
        if (++pages === 1) return { events: [], hasMore: false };
        budget.abort();
        return Promise.withResolvers<never>().promise;
      },
    }),
  } as unknown as ToolContext;
  const result = await observe(method, context);
  expect(pages).toBe(2);
  expect(result).toMatchObject({
    status: state,
    providerState,
    statusReason: state === "failed" ? "Machine failed" : null,
    prompt: null,
    settled: state !== "stopping",
    ...(method !== "status" && { timedOut: method === "positive wait" || state === "stopping" }),
  });
  expect(recordUsage).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test.each([
  ["status", "usage limit", "usage"],
  ["zero wait", "usage limit", "rate limit"],
  ["positive wait", "usage limit", "usage"],
  ["status", "model mismatch", "model evidence"],
  ["positive wait", "cached mismatch", "rate limit"],
] as const)("%s retains a known %s when %s stalls", async (method, failure, phase) => {
  const budget = new AbortController();
  const stall = async () => {
    budget.abort();
    return Promise.withResolvers<never>().promise;
  };
  const limited = failure === "usage limit";
  const cached = failure === "cached mismatch";
  const row = { ...recordedRow, boatRuntime: true, taskPromptId: "native" };
  const mismatch = {
    requestedModel: "requested",
    observedModel: "observed",
    modelSelectionReason: "model_selection_mismatch",
  };
  const events = limited
    ? [{ id: "limit", kind: "other", type: "usage_limit", data: { code: "usage_limit_exceeded" } }]
    : [
        { id: "start", kind: "prompt", status: "running" },
        { id: "response", kind: "message", model: mismatch.observedModel },
      ];
  const getPrompt = mock(async () => ({ status: "finished" }));
  const recordUsage = mock(async () => {});
  const update = mock(async () => {});
  let pages = 0;
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: {
      sandboxes: {
        get: async () => row,
        update,
        recordUsage,
        readTurnModel: async () =>
          limited
            ? null
            : {
                requestedModel: mismatch.requestedModel,
                evidence: cached
                  ? { ...mismatch, modelSelectionMessage: "Different model", terminalOutcome: { state: "finished" } }
                  : null,
              },
        ...(phase === "rate limit" && { recordAccountRateLimit: stall }),
        ...(phase === "model evidence" && { recordTurnModelEvidence: stall }),
      },
    },
    accountTurns: {
      status: async () => ({ nativePromptId: "native", publicPromptId: "public" }),
    },
    now: () => new Date(0),
    liveStatusBudget: () => budget.signal,
    provider: async () => ({
      id: "boat",
      get: async () => ({ state: "ready", providerState: "active" }),
      getPrompt,
      events: async () => {
        if (++pages === 2 && phase === "usage") return stall();
        return { events: events.map((event) => ({ ...event, at: 1, promptId: "native" })), hasMore: false };
      },
    }),
  } as unknown as ToolContext;
  const result = await observe(method, context);
  expect(budget.signal.aborted).toBe(true);
  expect(pages).toBe(phase === "usage" ? 2 : cached ? 0 : 1);
  expect(getPrompt).toHaveBeenCalledTimes(cached ? 0 : 1);
  expect(update).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain("native");
  expect(result).toMatchObject({
    status: "ready",
    providerState: "active",
    settled: true,
    ...(method !== "status" && { timedOut: method === "positive wait" }),
    prompt: {
      promptId: "public",
      state: "failed",
      reason: limited ? "Plan limit reached. Try again after the limit resets." : "model_selection_mismatch",
      ...(!limited && mismatch),
    },
  });
});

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
  let reads = 0;
  const context = {
    caller: { userId: "owner", orgs: [], via: "service" },
    data: {
      sandboxes: {
        get: async () => {
          reads++;
          return Promise.resolve({ ...recordedRow, status: "deleted" });
        },
      },
    },
    now: () => new Date(2000),
    liveStatusBudget: () => AbortSignal.abort(),
  } as unknown as ToolContext;

  expect(await callSharedTool(context, "status", { id: recordedRow.id })).toMatchObject({
    status: "deleted",
    settled: true,
  });
  expect(reads).toBe(1);
});

test.each(["setup", "open", "different", "stopped"])(
  "Modal journal expiry respects scoped %s evidence",
  async (phase) => {
    const budget = new AbortController();
    const stalled = () => {
      budget.abort();
      return Promise.withResolvers<never>().promise;
    };
    const row = {
      ...recordedRow,
      provider: "modal",
      ...(phase === "stopped" && { status: "stopped", stoppedAt: new Date(0).toISOString() }),
    };
    const context = {
      caller: { userId: "owner", orgs: [], via: "service" },
      data: { sandboxes: { get: async () => row } },
      now: () => new Date(0),
      liveStatusBudget: () => budget.signal,
      modalJobReader: async () =>
        phase === "setup" || phase === "stopped"
          ? stalled()
          : {
              journal: { promptId: "current", unfinished: true },
              getPrompt: stalled,
              stopConfirmed: () => false,
            },
    } as unknown as ToolContext;
    const result = await callSharedTool(context, "status", {
      id: row.id,
      prompt_id: phase === "different" ? "past" : "current",
    });
    expect(operations.sandboxStatus.output.parse(result)).toMatchObject({
      status: row.status,
      prompt: phase === "open" ? { promptId: "current", state: "running" } : null,
      settled: phase === "stopped",
      statusMessage: expect.stringContaining("showing recorded state"),
    });
  },
);

test.each(["timing", "billing", "aliases", "known alias"])(
  "a stalled %s read cannot extend a completed observation",
  async (phase) => {
    const budget = new AbortController();
    const durations: number[] = [];
    const stalled = () => {
      budget.abort();
      return Promise.withResolvers<never>().promise;
    };
    const usage = {
      computeSeconds: 30,
      turnCount: 2,
      turns: ["native", "other"].map((promptId) => ({
        promptId,
        model: null,
        inputTokens: 1,
        outputTokens: 2,
        cachedTokens: 0,
      })),
    };
    const known = phase === "known alias";
    const context = {
      caller: { userId: "owner", orgs: [], via: "service" },
      data: {
        sandboxes: {
          get: async () => ({ ...recordedRow, taskPromptId: "native", usage }),
          ...(phase === "timing" && { launchTiming: stalled }),
        },
      },
      now: () => new Date(0),
      liveStatusBudget: (ms: number) => {
        durations.push(ms);
        return budget.signal;
      },
      provider: async () => ({
        id: "boat",
        getPrompt: async () => ({ status: "finished" }),
        events: async () => ({ events: [], hasMore: false }),
      }),
      ...(phase === "billing" && { sandboxBillingAccount: stalled }),
      ...(phase !== "timing" &&
        phase !== "billing" && {
          accountTurns: {
            status: async () => (known ? { nativePromptId: "native", publicPromptId: "public" } : null),
            publicPromptIds: stalled,
          },
        }),
    } as unknown as ToolContext;
    const wait = phase === "billing" || known;
    const result = wait
      ? operations.waitSandbox.output.parse(
          await callSharedTool(context, "wait", { id: recordedRow.id, timeout_seconds: 1 }),
        )
      : operations.sandboxStatus.output.parse(await callSharedTool(context, "status", { id: recordedRow.id }));
    expect(durations).toEqual([wait ? 1000 : 2000]);
    expect(budget.signal.aborted).toBe(true);
    expect(result).toMatchObject({ status: "ready", settled: true, usage: { computeSeconds: 30 } });
    expect(result.billingAccount).toBeUndefined();
    expect(result.launch).toBeUndefined();
    if (known || phase === "aliases") {
      expect(result.prompt?.promptId).toBe(known ? "public" : undefined);
      expect(result.usage?.turns.map((turn) => turn.promptId)).toEqual(known ? ["public"] : []);
      expect(JSON.stringify(result)).not.toContain("native");
    }
  },
);

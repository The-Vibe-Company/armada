import { expect, test } from "bun:test";
import { callSharedTool } from "../src/tool-api.ts";
import type { ToolContext } from "../src/tools.ts";
import { fakeBoat } from "./support.ts";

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
  const row = {
    id: "sandbox",
    provider: "boat",
    providerSandboxId: machine.id,
    harness: "codex",
    golden: "golden",
    visibility: "private",
    model: null,
    reasoningEffort: null,
    status: "ready",
    statusReason: null,
    stoppedAt: null,
    taskPromptId: turn.promptId,
    conversationIds: [],
    expiresAt: null,
  };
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

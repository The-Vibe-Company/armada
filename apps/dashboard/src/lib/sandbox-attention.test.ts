import { describe, expect, test } from "bun:test";
import { buildEventPage, dedupeEvents } from "@armada/core";
import { MAX_LOG_PAGES, readLogsOperation } from "@armada/core/contract";
import { createControlClient } from "./control.ts";
import { type ChatEvent, parseEventPage } from "./events.ts";
import { sandboxGateway } from "./gateway.ts";
import { outcomeView } from "./outcome.ts";
import {
  attentionOf,
  attentionState,
  createAttentionReader,
  expiryView,
  isRecoverableReason,
  sandboxAttention,
  summarizeEvents,
  type TurnSummary,
} from "./sandbox-attention.ts";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const BOX_MOVED = "The box moved to a new machine while this prompt was running. Send it again.";
const turn = (status: TurnSummary["status"], reason: string | null = null) =>
  ({
    status,
    reason,
  }) satisfies TurnSummary;

describe("summarizeEvents", () => {
  test("keeps the latest turn's prompt, status and reason", () => {
    const events: ChatEvent[] = [
      { id: "1", at: 1, kind: "prompt", text: "First", status: "finished", promptId: "p1" },
      { id: "2", at: 2, kind: "message", text: "Done with the first.", partial: false, tools: [], promptId: "p1" },
      { id: "3", at: 3, kind: "prompt", text: "Second", status: "running", promptId: "p2" },
      { id: "4", at: 4, kind: "message", text: "", partial: false, tools: [{ id: "t", name: "Bash" }], promptId: "p2" },
      { id: "5", at: 5, kind: "prompt", text: "", status: "failed", reason: "usage_limit", promptId: "p2" },
    ];
    expect(summarizeEvents(events)).toEqual({
      status: "failed",
      reason: "usage_limit",
      promptId: "p2",
      prompt: "Second",
      hasFinalReply: false,
    });
  });

  test("recovery summarizes the current conversation even when an older one interrupted later", () => {
    const events: ChatEvent[] = [
      {
        id: "1",
        at: 1,
        kind: "prompt",
        text: "Current instruction",
        status: "finished",
        promptId: "b",
        conversationId: "c2",
      },
      {
        id: "2",
        at: 2,
        kind: "prompt",
        text: "Historical instruction",
        status: "interrupted",
        promptId: "a",
        conversationId: "c1",
      },
    ];
    expect(summarizeEvents(events, "c2")).toMatchObject({
      status: "finished",
      prompt: "Current instruction",
      promptId: "b",
    });
  });

  test("is running while any turn is in flight, and empty before the first", () => {
    expect(summarizeEvents([]).status).toBeNull();
    const events: ChatEvent[] = [
      { id: "1", at: 1, kind: "prompt", text: "A", status: "queued", promptId: "a", conversationId: "c1" },
      { id: "2", at: 2, kind: "prompt", text: "B", status: "finished", promptId: "b", conversationId: "c2" },
    ];
    expect(summarizeEvents(events).status).toBe("running");
  });
});

describe("attentionState", () => {
  test("a failed sandbox or turn is failed, with the known explanation", () => {
    expect(attentionState("failed", turn("failed", "usage_limit"))).toMatchObject({
      kind: "failed",
      failure: { title: "Usage limit reached" },
    });
    expect(attentionState("running", turn("failed", "something odd"))).toMatchObject({
      kind: "failed",
      failure: { title: "something odd", hint: null },
    });
    expect(
      attentionState("failed", null, { statusReason: null, lifecycleError: "The provider lost the machine." }).failure
        ?.title,
    ).toBe("Sandbox failed");
    expect(attentionState("failed", null, { statusReason: "auth_expiry", lifecycleError: "later" }).failure).toEqual({
      title: "Account expired",
      hint: expect.any(String),
      fix: { href: "/harness", label: "Reconnect the account" },
    });
    for (const statusReason of [
      "internal_debug_secret",
      "Docker sandbox failed.",
      "Armada runtime bootstrap failed.",
      "expired",
    ]) {
      const failure = attentionState("failed", null, { statusReason, lifecycleError: null }).failure;
      expect(failure?.hint).toContain("sandbox");
      expect(failure?.title).not.toBe(statusReason);
    }
    expect(attentionState("failed", null).failure?.title).toBe("Sandbox failed");
  });

  test("a live machine reads its latest turn", () => {
    expect(attentionState("running", turn("running")).kind).toBe("working");
    expect(attentionState("ready", turn("finished")).kind).toBe("finished");
    expect(attentionState("ready", turn("interrupted")).kind).toBe("interrupted");
    expect(attentionState("ready", turn(null))).toMatchObject({ kind: "idle", label: "Waiting for a prompt" });
    expect(attentionState("starting", turn("finished"))).toMatchObject({ kind: "working", label: "Starting" });
  });

  test("a reported outcome refines a settled turn, live or stopped, but never a turn in flight or a failure", () => {
    const ready = outcomeView({ state: "ready", prNumber: 7 });
    const blocked = outcomeView({ state: "blocked", reason: "Needs a staging key" });
    expect(attentionState("ready", turn("finished"), undefined, ready)).toMatchObject({
      kind: "ready",
      label: "Ready to merge",
      outcome: { pr: { label: "PR #7" } },
    });
    expect(attentionState("running", null, undefined, blocked)).toMatchObject({ kind: "blocked", label: "Blocked" });
    expect(attentionState("stopped", null, undefined, ready).kind).toBe("ready");
    expect(attentionState("running", turn("running"), undefined, ready).kind).toBe("working");
    expect(attentionState("ready", turn("failed", "usage_limit"), undefined, ready).kind).toBe("failed");
    expect(attentionState("failed", null, undefined, ready).kind).toBe("failed");
    expect(attentionState("stopping", null, undefined, ready).kind).toBe("stopped");
  });

  test("without events a live machine is shown from its status, and a stopped one is stopped", () => {
    expect(attentionState("running", null).kind).toBe("working");
    expect(attentionState("ready", null)).toMatchObject({ kind: "idle", label: "Ready" });
    expect(attentionState("stopped", turn("finished")).kind).toBe("stopped");
    expect(attentionState("stopping", null)).toMatchObject({ kind: "stopped", label: "Stopping" });
  });
});

describe("expiryView", () => {
  test("formats the time left and highlights the last half hour", () => {
    expect(expiryView("running", "2026-11-10T14:05:00.000Z", NOW)).toEqual({
      text: "2 h 5 min left",
      urgent: false,
      seconds: 7500,
    });
    expect(expiryView("ready", "2026-11-10T12:29:59.000Z", NOW)).toMatchObject({ text: "29 min left", urgent: true });
    expect(expiryView("ready", "2026-11-10T12:30:00.000Z", NOW)?.urgent).toBe(false);
    expect(expiryView("running", "2026-11-10T11:00:00.000Z", NOW)).toMatchObject({
      text: "Past deadline",
      urgent: true,
    });
  });

  test("says nothing for a stopped machine or a missing deadline", () => {
    expect(expiryView("stopped", "2026-11-10T12:10:00.000Z", NOW)).toBeNull();
    expect(expiryView("running", null, NOW)).toBeNull();
    expect(expiryView("running", "not a date", NOW)).toBeNull();
  });
});

describe("honest failures", () => {
  test("a recoverable interruption is an interruption to resend, never a failure", () => {
    expect(isRecoverableReason(BOX_MOVED)).toBe(true);
    expect(isRecoverableReason("The turn was interrupted.")).toBe(true);
    expect(isRecoverableReason("The provider restarted.")).toBe(true);
    expect(isRecoverableReason("usage_limit")).toBe(false);
    expect(isRecoverableReason("The harness exited unexpectedly (code 137).")).toBe(false);
    expect(attentionState("ready", turn("failed", BOX_MOVED))).toMatchObject({
      kind: "interrupted",
      failure: null,
      interruption: BOX_MOVED,
    });
    expect(attentionState("failed", null, { statusReason: BOX_MOVED, lifecycleError: null }).kind).toBe("interrupted");
  });

  test("a failed sandbox stays a failure, whatever stop the server recorded, unless only interrupted", () => {
    const crash = { statusReason: "The harness exited unexpectedly.", lifecycleError: null };
    expect(attentionState("failed", turn("failed", "crash"), crash).kind).toBe("failed");
    expect(attentionState("failed", turn("finished"), crash).kind).toBe("failed");
    const ready = outcomeView({ state: "ready", prNumber: 7 });
    for (const latest of [turn("finished"), null])
      expect(attentionState("failed", latest, crash, ready)).toMatchObject({ kind: "failed", outcome: ready });
    expect(attentionState("failed", turn("failed", "crash"), crash, ready).outcome).toBeUndefined();
    expect(attentionState("ready", turn("finished")).kind).toBe("finished");
    const launch = {
      statusReason: "Launch interrupted before completion; provider cleanup is retried until confirmed.",
      lifecycleError: null,
    };
    const state = attentionState("failed", null, launch);
    expect(state.kind).toBe("interrupted");
    expect(attentionOf(state, "failed", null, null, null)).toBeNull();
  });
});

describe("attentionOf", () => {
  const preserved = { kind: "preserved" as const, text: "Unpushed work preserved", command: null };
  test("names what each state needs, and nothing for work in progress or a concluded stop", () => {
    const of = (
      state: ReturnType<typeof attentionState>,
      status: Parameters<typeof attentionState>[0],
      t: TurnSummary | null,
    ) => attentionOf(state, status, t, null, null);
    expect(of(attentionState("ready", turn("finished")), "ready", turn("finished"))).toBe("unconcluded");
    expect(of(attentionState("ready", turn("failed", BOX_MOVED)), "ready", turn("failed", BOX_MOVED))).toBe(
      "interrupted",
    );
    expect(of(attentionState("running", turn("running")), "running", turn("running"))).toBeNull();
    expect(of(attentionState("ready", turn(null)), "ready", turn(null))).toBeNull();
    expect(of(attentionState("stopped", turn("finished")), "stopped", turn("finished"))).toBeNull();
    const working = attentionState("running", turn("running"));
    expect(
      attentionOf(working, "running", turn("running"), expiryView("running", "2026-11-10T12:10:00.000Z", NOW), null),
    ).toBe("expiring");
    const stopped = attentionState("stopped", turn("interrupted"));
    expect(attentionOf(stopped, "stopped", turn("interrupted"), null, preserved)).toBe("unconcluded");
    expect(attentionOf(stopped, "stopped", turn("interrupted"), null, null)).toBeNull();
    expect(attentionOf(attentionState("stopped", null), "stopped", null, null, preserved)).toBe("unconcluded");
    expect(
      attentionOf(attentionState("stopped", turn("finished")), "stopped", turn("finished"), null, preserved),
    ).toBeNull();
  });
});

describe("sandbox attention projection", () => {
  const sandbox = { id: "00000000-0000-4000-8000-000000000030", status: "ready" as const };
  test("a finished turn with a final assistant report does not ask the agent to continue", () => {
    const events: ChatEvent[] = [
      { id: "1", at: 1, kind: "prompt", text: "Ship the fix", status: "running", promptId: "p1" },
      {
        id: "2",
        at: 2,
        kind: "message",
        text: "The fix is committed and checks passed. I need GitHub credentials to push.",
        partial: false,
        tools: [],
        promptId: "p1",
      },
      { id: "3", at: 3, kind: "prompt", text: "", status: "finished", promptId: "p1" },
    ];
    expect(sandboxAttention(sandbox, summarizeEvents(events), NOW).attention).toBeNull();
  });
  test.each<ChatEvent>([
    { id: "3", at: 3, kind: "message", text: "", partial: false, tools: [{ id: "t", name: "Bash" }], promptId: "p1" },
    { id: "3", at: 3, kind: "steer", text: "Check the tests too.", promptId: "p1" },
  ])("a finished turn still asks the agent to continue after unanswered $kind activity", (laterActivity) => {
    const events: ChatEvent[] = [
      { id: "1", at: 1, kind: "prompt", text: "Ship the fix", status: "running", promptId: "p1" },
      {
        id: "2",
        at: 2,
        kind: "message",
        text: "I will check the branch.",
        partial: false,
        tools: [],
        promptId: "p1",
      },
      laterActivity,
      { id: "4", at: 4, kind: "prompt", text: "", status: "finished", promptId: "p1" },
    ];
    expect(sandboxAttention(sandbox, summarizeEvents(events), NOW).attention).toBe("unconcluded");
  });
  test("keeps legacy acknowledgement keys but a new turn needs acknowledgement again", () => {
    const first = sandboxAttention(sandbox, { ...turn("finished"), promptId: "p1" }, NOW);
    expect(first.ackKey).toBe(`${sandbox.id}.382207ad`);
    expect(first.attention).toBe("unconcluded");
    expect(sandboxAttention(sandbox, { ...turn("finished"), promptId: "p2" }, NOW).ackKey).not.toBe(first.ackKey);
  });
  test("a reported ready pull request stops asking to merge once GitHub confirms it merged", () => {
    const reported = {
      ...sandbox,
      status: "stopped" as const,
      task_outcome: { state: "ready", prNumber: 42, prUrl: "https://github.com/acme/web/pull/42" },
    };
    const pr = (state: "open" | "merged") => ({
      repository: "acme/web",
      number: 42,
      url: "https://github.com/acme/web/pull/42",
      headBranch: "topic",
      state,
      checkedAt: "2026-11-18T08:00:00.000Z",
    });
    const before = sandboxAttention({ ...reported, pull_requests: [pr("open")] }, turn("finished"), NOW);
    expect(before.attention).toBe("ready");
    expect(before.state).toMatchObject({ kind: "ready", label: "Ready to merge", outcome: { merged: false } });
    const after = sandboxAttention({ ...reported, pull_requests: [pr("merged")] }, turn("finished"), NOW);
    expect(after.attention).toBeNull();
    expect(after.state).toMatchObject({ kind: "ready", label: "Merged", outcome: { merged: true } });
  });
  test("interruption recovery keeps the prompt to resend to the sandbox", () => {
    const result = sandboxAttention(sandbox, { ...turn("failed", BOX_MOVED), prompt: "Resume the work" }, NOW);
    expect(result.resend).toBe("Resume the work");
  });
});

const readAttentionTurn = createAttentionReader({ MAX_LOG_PAGES, readLogsOperation });
describe("authorized attention history", () => {
  const runtime = { provider: "modal", runtime_transport: "dialout", boat_runtime: false } as const;
  const box = { ...runtime, id: "box", status: "ready" as const, conversation_ids: ["old", "current"] };
  const scope = { at: 1, promptId: "a", conversationId: "current" };
  const interrupted = { ...scope, id: "i", kind: "prompt", text: "Resume", status: "interrupted" } satisfies ChatEvent;
  const archive = { source: "armada-runtime", cursor: "ar1_box_2", olderCursor: "ar1_box_1" };
  const thread = { status: "ready", statusMessage: null, prompt: null, usage: null };
  const valid = { ...archive, hasMore: false, events: [interrupted] };
  test("an empty archive is conclusive without a cursor", async () => {
    const turn = await readAttentionTurn(reader([]).logs, box);
    expect(turn).toEqual(summarizeEvents([]));
  });
  test("a damaged page cannot justify resend", async () => {
    for (const damage of [
      { hasMore: undefined },
      { hasMore: "false" },
      { source: undefined },
      ...[null, " ", 42, undefined].map((cursor) => ({ cursor })),
      ...[undefined, "", " ", 42].map((olderCursor) => ({ olderCursor })),
      { events: [interrupted, ...notes(500)] },
      { events: [interrupted, interrupted] },
      { events: [interrupted, { id: "m", at: 2, kind: "message", text: "text", tools: [] }] },
      { events: [interrupted, { id: "m", at: 2, kind: "message", text: "text", partial: true, tools: [null] }] },
      { events: [interrupted, { id: "m", at: 2, kind: "other", type: "context_truncated" }] },
      { threadStatus: { ...thread, status: "stopped" } },
      { threadStatus: { ...thread, prompt: { state: "queued", conversationId: "current" } } },
      { error: "refused" },
      { events: [interrupted, { ...interrupted, id: "other", status: "unknown" }] },
      { events: [interrupted, { ...interrupted, id: "other", conversationId: 1 }] },
      { events: [interrupted, { kind: "other", id: "other", at: 2, type: "event_truncated" }] },
    ]) {
      const turn = await readAttentionTurn(async () => ({ ...valid, ...damage }), box);
      expect(sandboxAttention(box, turn, NOW).resend).toBeNull();
    }
  });
  const queued = { ...interrupted, id: "q", promptId: "b", text: "Next", status: "queued" } satisfies ChatEvent;
  const note = { kind: "other", at: 2, type: "note", data: "" } as const;
  function notes(count: number, size = 0) {
    const data = "x".repeat(size);
    return Array.from({ length: count }, (_, i) => ({ ...note, id: String(i), data }));
  }

  function reader(events: ChatEvent[], append: ChatEvent[] = [], metadata = {}) {
    const rows = events.map((event, i) => ({ cursor: `ar1_box_${i + 1}`, event }));
    const cost = { requests: 0, pages: 0, inspected: 0, bytes: 0 };
    const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      expect(new URL(request.url).pathname).toBe("/api/v1/logs/read");
      expect(request.headers.has("authorization")).toBe(true);
      const read = readLogsOperation.input.body.parse(await request.json());
      const backward = read.direction === "backward";
      expect(read).toEqual(
        backward
          ? { id: box.id, direction: "backward", limit: 500, maxBytes: 1048576 }
          : { id: box.id, all: true, limit: 500, ...(cost.requests ? { maxBytes: 262144 } : {}) },
      );
      const collected: ChatEvent[] = [];
      let position = 0;
      const cap = cost.pages + MAX_LOG_PAGES;
      let page: ReturnType<typeof buildEventPage>;
      do {
        const batch = backward ? rows.slice(-500).reverse() : rows.slice(position, position + 500);
        cost.pages++;
        cost.inspected += batch.length;
        const { limit = 500, maxBytes = 262144, direction = "forward" } = read;
        const options = { limit, maxBytes, direction };
        page = buildEventPage(batch, options, rows.length > position + 500, "fixture");
        collected.push(...page.events);
        position += page.events.length;
      } while (read.all && page.hasMore && cost.pages < cap);
      const visible = dedupeEvents(collected).filter((e) => e.kind !== "other" || e.type !== "usage_report");
      const response = { ...page, cursor: page.cursor ?? null, source: "armada-runtime", events: visible };
      const json = JSON.stringify({ ...response, ...metadata });
      cost.requests++;
      cost.bytes += Buffer.byteLength(json);
      if (backward) for (const event of append) rows.push({ cursor: `ar1_box_${rows.length + 1}`, event });
      return new Response(json);
    };
    const gateway = sandboxGateway(
      createControlClient({ serverUrl: "https://example.invalid", token: "viewer", fetch: fetcher as typeof fetch }),
    );
    return { logs: gateway.logs, cost };
  }

  async function compare(events: ChatEvent[]) {
    const prior = reader(events);
    const page = parseEventPage(await prior.logs(box.id, null, { all: true, limit: 500 }));
    const expected = page.hasMore ? null : summarizeEvents(page.events, "current");
    const current = reader(events);
    const turn = await readAttentionTurn(current.logs, box);
    expect(turn).toEqual(expected);
    const view = sandboxAttention(box, turn, NOW);
    expect(view).toEqual(sandboxAttention(box, expected, NOW));
    return { view, prior: prior.cost, current: current.cost };
  }

  const receipt = { originalKind: "message", bytes: 270147 };
  const marker = { ...note, ...scope, id: "m", promptId: "b", type: "event_truncated", data: receipt };
  test("scoped journal loss on an independent turn preserves all later banner decisions", async () => {
    const previous = { ...queued, status: "finished" } as const;
    for (const status of ["interrupted", "finished", "failed", "running"] as const) {
      const prompt = { ...interrupted, status, ...(status === "failed" ? { reason: "usage_limit" } : {}) };
      const events = [previous, marker, prompt];
      const { view } = await compare(events);
      if (status === "interrupted") expect(view.resend).toBe("Resume");
      if (status === "finished") expect(view.attention).toBe("unconcluded");
      if (status === "failed") expect(view.state.failure?.title).toBe("Usage limit reached");
      if (status === "running") {
        const turn = await readAttentionTurn(reader(events).logs, box);
        expect(sandboxAttention({ ...box, expires_at: "2026-11-10T12:05:00Z" }, turn, NOW).attention).toBe("expiring");
      }
    }
    const old = { ...marker, conversationId: "old", promptId: "a" };
    const diagnostic = { ...marker, data: { ...marker.data, originalKind: "other" } };
    expect((await compare([previous, diagnostic, interrupted])).view.resend).toBe("Resume");
    expect((await compare([old, ...notes(500), interrupted])).view.resend).toBe("Resume");
    expect((await compare([previous, interrupted, marker])).view.resend).toBe("Resume");
  });

  test("a scoped nonterminal message cannot replace a prompt, but ambiguous markers block recovery", async () => {
    const scoped = { ...marker, promptId: "a" };
    expect((await compare([interrupted, scoped])).view.resend).toBe("Resume");
    for (const damage of [
      { conversationId: undefined },
      { promptId: undefined },
      { promptId: "unknown" },
      { data: { ...marker.data, originalKind: "prompt" } },
      { data: { ...marker.data, bytes: 100 } },
      { data: { ...marker.data, terminal: true } },
      { data: { ...marker.data, contextTruncated: true } },
    ]) {
      const page = { ...valid, events: [interrupted, { ...scoped, ...damage }] };
      expect(await readAttentionTurn(async () => page, box)).toBeNull();
    }
  });

  test("Journal receipts for a 90k CJK snapshot and 270k file change preserve explicit transitions", async () => {
    const terminal = { originalKind: "message", bytes: 90139, terminal: true };
    const diagnostic = { originalKind: "other", bytes: 270155 };
    for (const [data, reason] of [
      [terminal, "invalid_harness_protocol"],
      [diagnostic, "authentication_failed"],
      [diagnostic, null],
    ] as const) {
      const loss = { ...marker, ...scope, id: "large", at: 2, data };
      const end = reason ? ({ ...interrupted, status: "failed", reason } as const) : interrupted;
      const start = { ...interrupted, id: "start", status: "running" } as const;
      const { view } = await compare([start, loss, end]);
      if (reason) expect(view.state.failure).not.toBeNull();
      else expect(view.resend).toBe("Resume");
    }
  });
  test("a missing final snapshot cannot prove Continue or erase an explicit failure hint", async () => {
    const loss = { ...marker, promptId: "a", data: { ...receipt, terminal: true } };
    const failed = { ...interrupted, status: "failed", reason: "authentication_failed" } as const;
    expect((await compare([failed, loss])).view.state.failure).not.toBeNull();
    const finished = { ...interrupted, status: "finished" } as const;
    const turn = await readAttentionTurn(reader([loss, finished]).logs, box);
    expect(sandboxAttention(box, turn, NOW).attention).toBeNull();
  });
  test("historical prompt IDs cannot overwrite the current marker owner", async () => {
    const current = { ...queued, status: "finished" } as const;
    const old = { ...current, id: "old", conversationId: "old" };
    const events = [current, marker, interrupted];
    expect((await compare([...events, old])).view.resend).toBe("Resume");
    expect((await compare([old, ...events])).view.resend).toBe("Resume");
  });
  test("raw 15999/16000 previews, redacted markers and compacted 132k tab JSON are ambiguous", async () => {
    for (const [text, expected] of [
      ['{"task":"resume"}… [truncated]', null],
      ["Resume… [truncated]", "Resume… [truncated]"],
      [" ".repeat(15994) + "Resume… [[REDACTED]]", null],
      [" ".repeat(15999) + "… [truncated]", null],
      [" ".repeat(15998) + "x… [truncated]", null],
      [" ".repeat(15999) + "x… [truncated]", null],
      [" ".repeat(16000) + "x… [truncated]", "x… [truncated]"],
    ] as const) {
      const turn = await readAttentionTurn(reader([{ ...interrupted, text }]).logs, box);
      expect(turn?.prompt).toBe(expected);
      expect(sandboxAttention(box, turn, NOW).resend).toBe(expected);
    }
  });

  test("a pending Docker receipt leaves the old interruption stale after an archive append", async () => {
    const statusMessage = "Stored prompt state is incomplete; live data may be stale.";
    const prompt = { ...scope, state: "interrupted", reason: null };
    const pending = { settled: false, threadStatus: { ...thread, prompt, statusMessage } };
    const events = [...notes(3, 132000).map((e) => ({ ...e, type: "item/completed" })), interrupted];
    const host = { ...box, provider: "docker" as const, runtime_transport: null };
    const { logs } = reader(events, [queued], pending);
    expect((await readAttentionTurn(logs, host))?.status).toBe("running");
    const stale = reader(events, [], pending);
    expect(await readAttentionTurn(stale.logs, host)).toBeNull();
    const current = reader(events, [], { settled: false, threadStatus: { ...thread, prompt } });
    expect((await readAttentionTurn(current.logs, box))?.prompt).toBe("Resume");
  });
  test.each([4, 504])("finished after a scoped 90k CJK file change at %i rows supports Continue", async (n) => {
    const loss = { ...marker, ...scope, data: { originalKind: "other", bytes: 90225 } };
    const end = { ...interrupted, status: "finished" } as const;
    const events = [{ ...end, id: "start", status: "running" } as const, loss, ...notes(n - 3), end];
    const prompt = { ...scope, state: "finished", reason: null };
    const { logs } = reader(events, [], { settled: true, threadStatus: { ...thread, prompt } });
    expect(sandboxAttention(box, await readAttentionTurn(logs, box), NOW).attention).toBe("unconcluded");
  });

  test("one dense page avoids re-inspecting large records at the old soft byte limit", async () => {
    const { view, prior, current } = await compare([interrupted, ...notes(3, 132000)]);
    expect(view.resend).toBe("Resume");
    expect(prior).toMatchObject({ requests: 1, pages: 3, inspected: 7 });
    expect(current).toMatchObject({ requests: 1, pages: 1, inspected: 4 });
    expect(current.bytes - prior.bytes).toBe(Buffer.byteLength(',"olderCursor":"ar1_box_1"'));
  });

  test("a suffix can both lose and invent a resend", async () => {
    const hidden = [interrupted, ...notes(600)];
    const unsafe = [queued, ...notes(600), interrupted];
    const suffix = (events: ChatEvent[]) =>
      sandboxAttention(box, summarizeEvents(events.slice(-50), "current"), NOW).resend;
    expect(suffix(hidden)).toBeNull();
    expect(suffix(unsafe)).toBe("Resume");
    const { view, prior, current } = await compare(hidden);
    expect(view.resend).toBe("Resume");
    expect(prior).toMatchObject({ requests: 1, pages: 2, inspected: 601 });
    expect(current).toMatchObject({ requests: 2, pages: 3, inspected: 1101 });
    expect(current.bytes).toBeGreaterThan(prior.bytes);
    expect((await compare(unsafe)).view.state.kind).toBe("working");
  });

  test("the first prompt position survives later failure, replay, unscoped events and another conversation", async () => {
    const earlier = { ...queued, status: "finished" } satisfies ChatEvent;
    const late = { ...earlier, id: "late", status: "failed", reason: "usage_limit" } satisfies ChatEvent;
    const old = { ...queued, id: "old", conversationId: "old", promptId: "z" } satisfies ChatEvent;
    const events = [earlier, interrupted, ...notes(500), late, old];
    expect((await compare(events)).view.resend).toBe("Resume");
    expect((await compare([...events, { ...earlier, status: "running" }])).view.resend).toBe("Resume");
    const { conversationId: _, ...unscoped } = { ...queued, id: "u", promptId: "unscoped" };
    expect((await compare([...events, unscoped])).view.state.kind).toBe("working");
    const other = await readAttentionTurn(reader(events).logs, { ...box, conversation_ids: ["old"] });
    expect(other?.status).toBe("running");
  });

  test("long streamed turns still distinguish a partial answer from a late final reply", async () => {
    const message = { ...scope, kind: "message", messageId: "m" } as const;
    const final = { ...message, id: "end", text: "done", partial: false, tools: [] };
    const delta = { ...final, partial: true, textMode: "delta", text: "x" } as const;
    const chunks = notes(600).map(({ id, at }) => ({ ...delta, id, at }));
    const events = [{ ...interrupted, status: "finished" } as const, ...chunks];
    expect((await compare(events)).view.attention).toBe("unconcluded");
    expect((await compare([...events, final])).view.attention).toBeNull();
  });

  test("a later private body for the interruption ID cannot resurrect a resend across pages", async () => {
    const invisible = { kind: "other", id: "i", type: "usage_report", at: 4, data: null } satisfies ChatEvent;
    const start = { ...interrupted, id: "start", status: "running" } as const;
    const { view } = await compare([start, interrupted, ...notes(500), invisible]);
    expect(view.state.kind).toBe("working");
    expect(view.resend).toBeNull();
  });

  test("confirmation sees acceptance after a completely filtered tail", async () => {
    const filtered = notes(500).map((e) => ({ ...e, type: "usage_report" }));
    const { logs, cost } = reader([interrupted, ...filtered], [queued]);
    const turn = await readAttentionTurn(logs, box);
    expect(turn?.status).toBe("running");
    expect(cost.requests).toBe(2);
    expect(sandboxAttention(box, turn, NOW).resend).toBeNull();
  });

  test("confirmation requires explicit completion within the aggregate count limit", async () => {
    for (const damage of [
      { hasMore: true },
      { cursor: null },
      { hasMore: undefined },
      { events: [interrupted, ...notes(50000)] },
      { events: [interrupted, null] },
      { source: undefined },
      { truncated: true },
    ]) {
      const tail = { ...valid, olderCursor: "ar1_box_2", hasMore: true };
      const replies = [tail, { ...valid, olderCursor: undefined, ...damage }];
      expect(await readAttentionTurn(async () => replies.shift(), box)).toBeNull();
      expect(replies).toHaveLength(0);
    }
    const changed = { ...box, conversation_ids: ["current"] };
    expect(
      await readAttentionTurn(async () => {
        changed.conversation_ids.push("new");
        return valid;
      }, changed),
    ).toBeNull();
  });

  test("complete history owns newly published prompt IDs at an unchanged opaque cursor", async () => {
    const failed = { ...interrupted, status: "failed", reason: "authentication_failed" } as const;
    const history = notes(500);
    for (const event of [interrupted, failed]) {
      const published = { ...event, promptId: "public" };
      const tail = { ...valid, cursor: "ar1_box_50001", events: [...history.slice(1), event], hasMore: true };
      const full = { ...tail, hasMore: false, olderCursor: undefined, events: [...history, published] };
      const turn = await readAttentionTurn(async (_, __, options) => (options?.all ? full : tail), box);
      expect(turn).toMatchObject({ promptId: "public", status: event.status, prompt: "Resume" });
      const view = sandboxAttention(box, turn, NOW);
      if (event.status === "failed") expect(view.state.failure?.title).toBe("Authentication failed");
      else expect(view.resend).toBe("Resume");
    }
  });
  test("only a newer unknown prompt invalidates the selected conversation", async () => {
    const other = { ...queued, conversationId: "new" };
    const late = { ...other, id: "late", status: "finished" } as const;
    expect(await readAttentionTurn(reader([interrupted, other]).logs, box)).toBeNull();
    expect((await compare([other, interrupted, late])).view.resend).toBe("Resume");
  });
  test("a newly observed conversation during confirmation cannot revive the previous resend", async () => {
    const { logs } = reader([interrupted, ...notes(600)], [{ ...queued, conversationId: "new" }]);
    expect(await readAttentionTurn(logs, box)).toBeNull();
  });

  test("a late unrelated append retains an otherwise proven action", async () => {
    const { logs } = reader([interrupted, ...notes(600)], [{ ...note, id: "extra" }]);
    expect(sandboxAttention(box, await readAttentionTurn(logs, box), NOW).resend).toBe("Resume");
  });

  test("a non-runtime reader retains its single authorized forward projection", async () => {
    const { logs, cost } = reader([interrupted]);
    const turn = await readAttentionTurn(logs, { ...box, runtime_transport: null });
    expect(turn?.status).toBe("interrupted");
    expect(cost.requests).toBe(1);
  });

  test.each([
    [101, 132000, null],
    [49999, 0, "Resume"],
    [50000, 0, null],
  ] as const)("server cap with %i records of %i bytes", async (count, size, resend) => {
    const { view, prior, current } = await compare([interrupted, ...notes(count, size)]);
    expect(view.resend).toBe(resend);
    expect(prior.pages).toBe(100);
    expect(current.pages).toBe(101);
    expect(current.bytes - prior.bytes).toBeLessThan(1048576);
  });
  test("stopped banners only consult history for renderable outcomes", async () => {
    const stopped = { ...box, status: "stopped" } as const;
    const prUrl = "https://github.com/acme/web/pull/42";
    const linked = { ...stopped, task_outcome: { state: "ready", prUrl } };
    const pr = { repository: "acme/web", number: 42, url: prUrl, headBranch: "feature" };
    const merged = { ...pr, state: "merged", checkedAt: NOW.toISOString() };
    const { logs, cost } = reader([interrupted]);
    for (const row of [
      stopped,
      { ...stopped, task_outcome: { state: "ready", prNumber: 42 } },
      { ...linked, pull_requests: [merged] },
      { ...linked, preservation_note: "Unpushed work preserved at work_recovery:ab/cd" },
    ]) {
      expect(await readAttentionTurn(logs, row)).toBeNull();
    }
    expect(cost.requests).toBe(0);
    for (const row of [linked, { ...stopped, task_outcome: { state: "blocked", reason: "Needs input" } }]) {
      const turn = await readAttentionTurn(logs, row);
      expect(sandboxAttention(row, turn, NOW).state.outcome).toBeDefined();
    }
    expect(cost.requests).toBe(2);
  });
});

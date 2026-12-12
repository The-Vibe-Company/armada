import { describe, expect, test } from "bun:test";
import { createScopedProbe, type ScopedProbeIo } from "./scoped-access-smoke.ts";

// This boundary owns the deployed smoke oracle, not gateway behavior: recorded
// native wire events must prove effects, and owner cleanup must distrust model IDs.
const parent = "10000000-0000-4000-8000-000000000001";
const child = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000003";
const operation = "20000000-0000-4000-8000-000000000001";
const item = {
  org: "test-org",
  provider: "boat" as const,
  harness: "codex" as const,
  goldenId: "30000000-0000-4000-8000-000000000001",
  modelAccountId: "40000000-0000-4000-8000-000000000001",
  model: "test-model",
  reasoningEffort: "low",
};
type Obj = Record<string, unknown>;
function at<T>(values: T[], index = 0): T {
  const value = values[index];
  if (value === undefined) throw new Error("Missing wire fixture entry");
  return value;
}
type WireTool = { id: string; name: string; input: Obj; result: { output: unknown; isError: boolean } };
function fixture(enabled = true, stepTimeouts: ScopedProbeIo["stepTimeouts"] = {}) {
  const output: Obj[] = [];
  const stopped: string[] = [];
  const journaled: string[] = [];
  const requests: { path: string; body: Obj; timeoutMs: number | undefined }[] = [];
  const state = {
    before: [] as string[],
    after: [parent, child],
    tools: [] as WireTool[],
    events: [] as Obj[],
    parentEvents: (event: Obj) => [event],
    sends: 0,
    lists: 0,
    logReads: 0,
    lateLogs: false,
    lateStop: false,
    noTools: false,
    denied: false,
    content: false,
    genericFailure: false,
    eventTurn: "turn",
    retracted: false,
    sendUnknown: false,
    notReady: false,
    logsFail: false,
    firstLogReadMs: 0,
    listReadMs: 0,
    sendMs: 0,
    waitReadMs: 0,
    logsTimeout: false,
    logsExhaustBudget: false,
    waitRunning: false,
    waitReplies: [] as Obj[],
    logsIncomplete: false,
    listPages: 1,
    incomplete: false,
    stopFail: new Set<string>(),
    mutate: (_tools: WireTool[]) => {},
    siblings: [] as string[],
    siblingLaunchLost: false,
    siblingCalls: [] as { candidates: string[]; stoppedBefore: string[] }[],
  };
  const receipt = (sandboxId = child) => ({ id: operation, sandboxId, state: "succeeded" });
  const wire = (name: string, input: Obj, result: Obj, suffix = name): WireTool => ({
    id: suffix,
    name,
    input,
    result: {
      isError: false,
      output: state.content
        ? { content: [{ type: "text", text: JSON.stringify({ result }) }], structuredContent: null, _meta: null }
        : { structuredContent: { result } },
    },
  });
  let clock = 0;
  const io: ScopedProbeIo = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    deadline: Number.POSITIVE_INFINITY,
    stepTimeouts,
    async request<T>(path: string, input: object, timeoutMs?: number): Promise<T> {
      const body = input as Obj;
      requests.push({ path, body, timeoutMs });
      expect(body.org).toBe(item.org);
      if (path === "sandbox/list") {
        clock += state.listReadMs;
        expect(body.owner).toBe("me");
        expect(body.golden).toBe(item.goldenId);
        expect(body.limit).toBe(200);
        const first = state.lists === 0;
        const page = body.page as number;
        const hasMore = state.incomplete || page < state.listPages;
        if (!hasMore) state.lists++;
        return {
          sandboxes: (first ? state.before : state.after).map((id) => ({ id })),
          hasMore,
          nextPage: hasMore ? page + 1 : null,
        } as T;
      }
      if (path === "sandbox/send") {
        clock += state.sendMs;
        state.sends++;
        if (state.notReady && state.sends === 1) throw new Error("not_ready");
        expect(body.id).toBe(parent);
        const prefix = "ARMADA_SCOPED_SMOKE_V1 ";
        const goal = String(body.prompt);
        expect(goal.startsWith(prefix)).toBe(true);
        const { lane, launch, messageKey, stopKey, answer, noAccess: marker } = JSON.parse(goal.slice(prefix.length));
        expect(lane).toBe("parent");
        const message = {
          idempotencyKey: messageKey,
          text: prefix + JSON.stringify({ lane: "child", answer }),
        };
        // Independent schema assertions: no owner token/REST shortcut, no launch prompt/TTL.
        expect(Object.keys(launch).sort()).toEqual(["idempotencyKey", "selection"]);
        expect(launch.selection).toEqual({
          goldenId: item.goldenId,
          harness: "codex",
          credentialId: item.modelAccountId,
          credentialVersion: 7,
          model: item.model,
          reasoningEffort: "low",
          skills: [],
        });
        const tools = state.noTools
          ? []
          : [
              wire("launch", launch, receipt()),
              wire("message", { ...message, sandboxId: child }, receipt()),
              wire(
                "read",
                { sandboxId: child },
                {
                  id: child,
                  orgId: item.org,
                  provider: item.provider,
                  harness: "codex",
                  goldenId: item.goldenId,
                  credentialId: item.modelAccountId,
                  credentialVersion: 7,
                  model: item.model,
                  reasoningEffort: item.reasoningEffort,
                  events: [
                    {
                      id: "child-answer",
                      kind: "message",
                      responseKind: "assistant",
                      text: answer,
                      partial: false,
                      tools: [],
                    },
                  ],
                },
              ),
              wire("stop", { idempotencyKey: stopKey, sandboxId: child }, receipt()),
            ];
        if (state.denied || state.genericFailure) {
          tools.splice(1);
          at(tools, 0).result = {
            isError: false,
            output: {
              isError: true,
              content: [
                { type: "text", text: state.denied ? "scoped_authority_denied" : "scoped_operation_unavailable" },
              ],
            },
          };
        }
        state.mutate(tools);
        state.tools = tools;
        state.events = state.parentEvents({
          id: "native",
          promptId: state.eventTurn,
          retracted: state.retracted,
          kind: "message",
          text: marker,
          partial: false,
          tools,
        });
        if (state.sendUnknown) throw new Error("sensitive-network-error-do-not-print");
        return { promptId: "turn" } as T;
      }
      if (path === "sandbox/wait") {
        clock += state.waitReadMs;
        expect(body).toEqual({ org: item.org, id: parent, prompt_id: "turn", timeout_seconds: 0 });
        if (state.waitReplies.length) return state.waitReplies.shift() as T;
        return { prompt: { promptId: "turn", state: state.waitRunning ? "running" : "finished" } } as T;
      }
      if (path === "logs/read") {
        state.logReads++;
        if (state.logReads === 1) clock += state.firstLogReadMs;
        expect(body.id).toBe(parent);
        expect(body.coalesce).toBe(true);
        expect(body.maxBytes).toBe(1_048_576);
        expect(body.limit).toBe(500);
        if (state.logsFail) throw Object.assign(new Error("secret-error-do-not-print"), { status: 400 });
        if (timeoutMs !== undefined) {
          if (state.logsExhaustBudget && state.logReads === 2) clock += 8_925;
          if (state.logsTimeout || (state.logsExhaustBudget && state.logReads === 3)) {
            if (state.logsExhaustBudget) clock += timeoutMs;
            throw Object.assign(new Error("request_failed"), { transportTimeoutMs: timeoutMs });
          }
        }
        const events =
          state.lateStop && state.logReads === 1
            ? state.events.map((event) => ({
                ...event,
                tools: state.tools.map((tool) => (tool.name === "stop" ? { ...tool, result: undefined } : tool)),
              }))
            : state.events;
        return {
          events:
            state.lateLogs && (state.logReads === 1 || (state.logsExhaustBudget && state.logReads === 2)) ? [] : events,
          hasMore: state.logsIncomplete,
          cursor: state.logsIncomplete ? `cursor-${state.logReads}` : null,
        } as T;
      }
      throw new Error(`Unexpected route ${path}`);
    },
    async poll<T>(read: (remainingMs?: number) => Promise<T>, done: (result: T) => boolean, until?: number) {
      for (let n = 0; n < 3; n++) {
        if (until !== undefined && clock >= until) break;
        const result = await read(until === undefined ? undefined : until - clock);
        if ((until === undefined || clock <= until) && done(result)) return result;
      }
      throw new Error("poll exhausted");
    },
    step: async (_name, action) => action(),
    withCleanup: async (action) => action(),
    recordSandbox: async (id) => {
      journaled.push(id);
    },
    async stopSandbox(id) {
      stopped.push(id);
      if (state.stopFail.has(id)) throw new Error("safe stop failed");
    },
    isNotReady: (error) => error instanceof Error && error.message === "not_ready",
    out: (line) => output.push(JSON.parse(line)),
    siblingSandboxes: async (candidates) => {
      state.siblingCalls.push({ candidates: [...candidates], stoppedBefore: [...stopped] });
      return new Set(state.siblings);
    },
    siblingLaunchLost: () => state.siblingLaunchLost,
  };
  const probe = createScopedProbe(item, enabled, io);
  return { probe, state, output, stopped, journaled, requests, wire, receipt };
}
async function run(f: ReturnType<typeof fixture>) {
  await f.probe.prepare();
  return f.probe.run(parent, 7);
}

describe("ordinary scoped Armada smoke", () => {
  test.each([false, true])(
    "proves launch, one child turn, actual answer, stop and physical cleanup (content=%s)",
    async (content) => {
      const f = fixture();
      f.state.content = content;
      f.state.notReady = true;
      f.state.listPages = 2;
      await run(f);
      expect(await f.probe.cleanup(parent, true)).toBe(true);
      expect(f.stopped).toEqual([child]);
      expect(f.state.sends).toBe(2); // Only the closed pre-admission not-ready rejection is retried.
      expect(f.output[0]).toMatchObject({
        pass: true,
        parentId: parent,
        operationIds: [operation],
        claimedSandboxIds: [child],
      });
    },
  );

  test("recovers a late scoped launch result by rereading logs without sending another turn", async () => {
    const f = fixture();
    f.state.lateLogs = true;
    await run(f);
    expect(f.state.sends).toBe(1);
    expect(f.state.logReads).toBe(2);
    expect(await f.probe.cleanup(parent, true)).toBe(true);
    expect(f.stopped).toEqual([child]);
  });

  test.each([
    ["no_access", undefined],
    ["missing_marker", "No scripted smoke marker."],
    ["stopped", "Scripted smoke stopped before completing."],
    ["completed", "Scripted smoke completed."],
    ["other", "private-reply"],
  ] as const)(
    "classifies a finished parent without a launch as %s without printing its answer",
    async (parentReply, reply) => {
      const f = fixture();
      f.state.noTools = true;
      f.state.after = [parent];
      f.state.parentEvents = (event) => {
        const text = reply ?? String(event.text);
        return [
          { ...event, messageId: "reply", text: text.slice(0, 3), partial: true },
          { ...event, id: "tail", messageId: "reply", textMode: "delta", text: text.slice(3) },
        ];
      };
      await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
      expect(f.output[0]).toMatchObject({
        step: "scoped_launch_diagnostic",
        launchCount: 0,
        parentReply,
        keyedLaunchOutsideTurn: false,
      });
      expect(JSON.stringify(f.output)).not.toMatch(/NO_ACCESS_|private-reply|Scripted smoke|scripted smoke marker/);
      expect(f.state.sends).toBe(1);
      expect(f.state.logReads).toBeGreaterThan(1);
      expect(await f.probe.cleanup(parent, true)).toBe(true);
      expect(f.stopped).toEqual([]);
    },
  );

  test("incomplete, nested, retracted and unbound messages give no terminal parent evidence", async () => {
    const f = fixture();
    f.state.noTools = true;
    f.state.parentEvents = (event) => [
      { ...event, partial: true },
      { ...event, id: "other", promptId: "elsewhere" },
      { ...event, id: "nested", parentToolUseId: "nested" },
      { ...event, id: "retracted", retracted: true },
      { ...event, id: "tool", responseKind: "tool_result" },
    ];
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(f.output[0]).toMatchObject({ parentReply: "none", keyedLaunchOutsideTurn: false });
  });

  test("conflicting parent replies and an unrelated launch key do not identify the missing call", async () => {
    const f = fixture();
    f.state.noTools = true;
    f.state.parentEvents = (event) => [
      event,
      { ...event, id: "second", text: "private-reply" },
      { ...event, id: "old", promptId: "old", tools: [f.wire("launch", { idempotencyKey: "unrelated" }, {})] },
    ];
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(f.output[0]).toMatchObject({ parentReply: "ambiguous", keyedLaunchOutsideTurn: false });
    expect(JSON.stringify(f.output)).not.toMatch(/private-reply|NO_ACCESS_|unrelated/);
  });

  test("a keyed native launch without a turn is diagnostic evidence only", async () => {
    const f = fixture();
    f.state.parentEvents = (event) => {
      const launch = at(f.state.tools);
      return [
        {
          ...event,
          promptId: undefined,
          tools: [{ ...launch, name: "mcp__armada_orchestrator__launch", input: JSON.stringify(launch.input) }],
        },
      ];
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(f.output[0]).toMatchObject({ launchCount: 0, parentReply: "none", keyedLaunchOutsideTurn: true });
    expect(JSON.stringify(f.output)).not.toMatch(/NO_ACCESS_|smoke-scoped-/);
  });

  test("reports a scoped launch MCP failure when Codex omits the MCP error flag", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      tools.splice(1);
      at(tools).result.output = {
        content: [{ type: "text", text: "scoped_operation_unavailable" }],
        structuredContent: null,
        _meta: { requestId: other, privateField: "private-metadata" },
      };
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(f.state.logReads).toBe(1);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        step: "scoped_launch_diagnostic",
        toolError: true,
        toolFailureCode: "scoped_operation_unavailable",
        toolRequestId: other,
        authorityDenied: false,
      }),
    );
    expect(JSON.stringify(f.output)).not.toContain("private-metadata");
  });

  test("correlates a failed launch with operator logs without printing receipt text", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      tools.splice(
        0,
        tools.length,
        f.wire("launch", at(tools).input, {
          id: operation,
          sandboxId: child,
          state: "failed",
          error: { code: "unexpected-code", message: "private-provider-detail" },
        }),
      );
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(f.output).toContainEqual(
      expect.objectContaining({
        step: "scoped_launch_diagnostic",
        operationId: operation,
        sandboxId: child,
        receiptState: "failed",
      }),
    );
    expect(JSON.stringify(f.output)).not.toMatch(/unexpected-code|private-provider-detail/);
  });

  test("waits for a late stop result in the finished parent turn without replaying it", async () => {
    const f = fixture();
    f.state.lateStop = true;
    f.state.mutate = (tools) => {
      const read = f.wire("read", { sandboxId: child }, {}, "earlier-read");
      read.result.isError = true;
      tools.splice(2, 0, read);
    };
    await run(f);
    expect(f.state.sends).toBe(1);
    expect(f.state.logReads).toBe(2);
  });

  test("rejects complete initial tool evidence that arrives after the measured budget", async () => {
    const f = fixture(true, { scoped_tool_evidence: 1_500 });
    f.state.firstLogReadMs = 1_501;
    await expect(run(f)).rejects.toThrow("scoped_incomplete_logs");
    expect(await f.probe.cleanup(parent, true)).toBe(true);
    expect(f.stopped).toEqual([child]);
  });

  test.each([
    { mode: "fallback", budget: undefined, firstReadMs: 0, lastReadBudget: 75 },
    { mode: "measured", budget: 10_500, firstReadMs: 200, lastReadBudget: 375 },
  ])(
    "reports the missing receipt when a log read exhausts the $mode window",
    async ({ budget, firstReadMs, lastReadBudget }) => {
      const f = fixture(true, budget === undefined ? {} : { scoped_tool_evidence: budget });
      f.state.firstLogReadMs = firstReadMs;
      f.state.lateLogs = true;
      f.state.logsExhaustBudget = true;
      await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
      expect(f.state.sends).toBe(1);
      expect(f.requests.find((request) => request.path === "logs/read")?.timeoutMs).toBe(budget);
      expect(f.output).toContainEqual(
        expect.objectContaining({ step: "scoped_logs_diagnostic", transportTimeoutMs: lastReadBudget }),
      );
    },
  );

  test("identifies a transport timeout while waiting for scoped launch evidence", async () => {
    const f = fixture();
    f.state.lateLogs = true;
    f.state.logsTimeout = true;
    await expect(run(f)).rejects.toThrow("request_failed");
    expect(f.output).toContainEqual(
      expect.objectContaining({
        step: "scoped_logs_diagnostic",
        phase: "tool_evidence",
        status: null,
        transportTimeoutMs: 10_000,
      }),
    );
  });

  test.each(["noTools", "denied"] as const)(
    "negative control accepts only genuine lack of authority: %s",
    async (mode) => {
      const f = fixture(false);
      f.state[mode] = true;
      f.state.after = [parent];
      await run(f);
      expect(await f.probe.cleanup(parent, true)).toBe(true);
      expect(f.stopped).toEqual([]);
    },
  );

  test("negative control recognizes the native Codex error message envelope", async () => {
    const f = fixture(false);
    f.state.denied = true;
    f.state.after = [parent];
    f.state.mutate = (tools) => {
      at(tools, 0).result = { isError: true, output: { message: "scoped_authority_denied" } };
    };
    await run(f);
    expect(await f.probe.cleanup(parent, true)).toBe(true);
  });

  test.each(["success", "generic", "wrong-selection", "wrong-args", "wrong-marker"])(
    "negative control rejects %s",
    async (mode) => {
      const f = fixture(false);
      if (mode !== "success") f.state.denied = true;
      if (mode === "generic") {
        f.state.denied = false;
        f.state.genericFailure = true;
      }
      if (mode === "wrong-selection")
        f.state.mutate = (tools) => {
          (at(tools, 0).input.selection as Obj).credentialId = other;
        };
      if (mode === "wrong-args")
        f.state.mutate = (tools) => {
          at(tools, 0).input.prompt = "extra";
        };
      if (mode === "wrong-marker") f.state.retracted = true;
      await expect(run(f)).rejects.toThrow(mode === "success" ? "scoped_negative_effect" : "scoped_negative_unproven");
    },
  );

  test.each([
    "missing-message",
    "missing-read",
    "missing-stop",
    "wrong-id",
    "echo",
    "partial",
    "tool-result",
    "nested-error",
    "wrong-turn",
    "reordered",
    "exec-fallback",
    "wrong-binding",
    "wrong-model",
    "wrong-effort",
    "rebound-call",
    "orphan-result",
    "retracted-tools",
  ])("positive requires correlated native evidence: %s", async (mode) => {
    const f = fixture();
    f.state.mutate = (tools) => {
      if (mode.startsWith("missing-"))
        tools.splice(
          tools.findIndex((tool) => tool.name === mode.slice(8)),
          1,
        );
      if (mode === "wrong-id") at(tools, 1).input.sandboxId = other;
      if (["echo", "partial", "tool-result"].includes(mode)) {
        const result = (at(tools, 2).result.output as { structuredContent: { result: { events: Obj[] } } })
          .structuredContent.result;
        const event = at(result.events);
        if (mode === "echo") event.kind = "prompt";
        if (mode === "partial") event.partial = true;
        if (mode === "tool-result") event.responseKind = "tool_result";
      }
      if (mode === "nested-error") (at(tools, 2).result.output as Obj).isError = true;
      if (mode === "wrong-turn") f.state.eventTurn = "another-turn";
      if (mode === "reordered") tools.reverse();
      if (mode === "exec-fallback") tools.push(f.wire("exec_command", {}, {}));
      if (mode === "wrong-binding")
        (at(tools, 2).result.output as { structuredContent: { result: Obj } }).structuredContent.result.credentialId =
          other;
      if (mode === "wrong-model" || mode === "wrong-effort")
        (at(tools, 2).result.output as { structuredContent: { result: Obj } }).structuredContent.result[
          mode === "wrong-model" ? "model" : "reasoningEffort"
        ] = "wrong";
      if (mode === "rebound-call")
        tools.unshift({ ...at(tools), name: "commandExecution", input: { command: "unsafe" } });
      if (mode === "orphan-result") tools.push(f.wire("tool_result", {}, {}));
      if (mode === "retracted-tools") f.state.retracted = true;
    };
    await expect(run(f)).rejects.toThrow("scoped_");
    if (mode === "wrong-turn") expect(f.output[0]).toMatchObject({ parentReply: "none", keyedLaunchOutsideTurn: true });
  });

  test.each(["missing", "uncertain", "wrong-target", "malformed", "array-state"])(
    "failed message proof reports closed non-secret diagnostics: %s",
    async (mode) => {
      const f = fixture();
      f.state.mutate = (tools) => {
        const message = at(tools, 1);
        message.input.extra = "secret-native-input";
        if (mode === "missing") tools.splice(1, 1);
        if (mode === "wrong-target") message.input.sandboxId = "secret-native-target";
        if (mode === "uncertain" || mode === "malformed" || mode === "array-state") {
          message.result.output = {
            structuredContent: {
              result: {
                ...f.receipt(),
                state:
                  mode === "uncertain" ? "uncertain" : mode === "array-state" ? ["succeeded"] : "secret-native-state",
                detail: "secret-native-output",
              },
            },
          };
        }
      };
      await expect(run(f)).rejects.toThrow("scoped_message_unproven");
      expect(f.output).toEqual([
        {
          step: "scoped_message_diagnostic",
          provider: "boat",
          messageCount: mode === "missing" ? 0 : 1,
          readCount: 1,
          stopCount: 1,
          keyMatches: mode !== "missing",
          textMatches: mode !== "missing",
          targetMatches: mode !== "missing" && mode !== "wrong-target",
          receiptTargetMatches: mode !== "missing",
          receiptIdValid: mode !== "missing",
          receiptSandboxIdValid: mode !== "missing",
          ...(mode === "uncertain" && { operationId: operation, sandboxId: child }),
          receiptState: mode === "uncertain" ? "uncertain" : mode === "wrong-target" ? "succeeded" : "unrecognized",
          toolError: mode === "missing" ? null : false,
          authorityDenied: mode === "missing" ? null : false,
        },
      ]);
      expect(JSON.stringify(f.output)).not.toContain("secret-native");
      expect(f.state.sends).toBe(1);
    },
  );

  test("failed stop proof reports receipt mismatches and only recognized extra tool names", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      const stop = at(tools, 3);
      stop.input.idempotencyKey = "private-key";
      stop.result.output = { structuredContent: { result: { state: "uncertain", sandboxId: other } } };
      tools.push(f.wire("exec_command", {}, {}), f.wire("private-tool-name", {}, {}));
    };
    await expect(run(f)).rejects.toThrow("scoped_stop_unproven");
    expect(f.output).toEqual([
      {
        step: "scoped_stop_diagnostic",
        provider: "boat",
        stopCount: 1,
        readCount: 1,
        keyMatches: false,
        receiptIdValid: false,
        receiptSandboxIdValid: true,
        receiptState: "uncertain",
        toolError: false,
        authorityDenied: false,
        targetMatches: true,
        receiptTargetMatches: false,
        extraToolNames: ["exec_command"],
        unknownExtraToolCount: 1,
      },
    ]);
  });

  test.each([true, false])("rejects non-MCP native actions in either control (enabled=%s)", async (enabled) => {
    const f = fixture(enabled);
    if (!enabled) f.state.noTools = true;
    const request = f.probe.run.bind(f.probe);
    await f.probe.prepare();
    const running = request(parent, 7);
    // Events are returned by reference in this wire fixture; inject the normalized
    // provider action before the awaited send receipt continues.
    f.state.events.push({
      id: "side-effect",
      promptId: "turn",
      kind: "other",
      type: "item/completed",
      data: { item: { type: "fileChange" } },
    });
    await expect(running).rejects.toThrow("scoped_unapproved_native_action");
  });

  test("unknown parent allocation cannot report a clean scoped inventory", async () => {
    const f = fixture();
    f.state.after = [];
    await f.probe.prepare();
    expect(await f.probe.cleanup(undefined, false, true)).toBe(false);
    expect(f.output.at(-1)).toMatchObject({
      step: "scoped_cleanup_summary",
      pass: false,
      unknownParent: true,
      unknownFutureChildren: true,
    });
  });

  test.each([true, false])(
    "nonsecret reference reading is permitted without substituting for scoped proof: %s",
    async (enabled) => {
      const f = fixture(enabled);
      if (!enabled) {
        f.state.noTools = true;
        f.state.after = [parent];
      }
      f.state.mutate = (tools) =>
        tools.unshift(
          f.wire(
            "commandExecution",
            { command: "/bin/bash -lc 'cat /home/user/.agents/skills/armada-tools/SKILL.md'" },
            {},
            "reference",
          ),
        );
      await run(f);
      expect(await f.probe.cleanup(parent, true)).toBe(true);
    },
  );

  test("deduplicates native tool updates rather than treating them as two launches", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      tools.unshift({ ...at(tools, 0), result: undefined } as unknown as WireTool);
    };
    await run(f);
    expect(await f.probe.cleanup(parent, true)).toBe(true);
  });

  test("unknown parent send is never replayed and late receipts are safely adopted after quiescence", async () => {
    const f = fixture();
    f.state.sendUnknown = true;
    await expect(run(f)).rejects.toThrow("sensitive-network-error");
    expect(f.state.sends).toBe(1);
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([child]);
    expect(f.output[0]).toMatchObject({
      parentId: parent,
      unknownSend: true,
      operationIds: [operation],
      claimedSandboxIds: [child],
    });
    expect(JSON.stringify(f.output)).not.toContain("sensitive-network-error");
  });

  test("uncertain launch retains the local key, operation and safe cleanup identity without replay", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      const result = (at(tools, 0).result.output as { structuredContent: { result: Obj } }).structuredContent.result;
      result.state = "uncertain";
      tools.splice(1);
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([child]);
    expect(f.state.sends).toBe(1);
    expect(f.output[0]).toMatchObject({
      step: "scoped_launch_diagnostic",
      launchCount: 1,
      keyMatches: true,
      receiptState: "uncertain",
    });
    expect(f.output.at(-1)).toMatchObject({
      unknownLaunch: true,
      operationIds: [operation],
      claimedSandboxIds: [child],
    });
    expect(f.output.at(-1)?.launchRequestKey).toMatch(/^smoke-scoped-/);
  });

  test.each(["preexisting", "unmatched", "unclaimed", "parent"])("cleanup never stops unsafe IDs: %s", async (mode) => {
    const f = fixture();
    if (mode === "preexisting") f.state.before = [child];
    if (mode === "unmatched") f.state.after = [parent, other];
    if (mode === "unclaimed") {
      f.state.noTools = true;
    }
    if (mode === "parent")
      f.state.mutate = (tools) => {
        (at(tools, 0).result.output as { structuredContent: { result: Obj } }).structuredContent.result.sandboxId =
          parent;
      };
    await run(f).catch(() => {});
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([]);
    if (mode === "preexisting" || mode === "parent" || mode === "unclaimed") expect(f.journaled).toEqual([]);
    expect(f.output.at(-1)?.pass).toBe(false);
  });

  test("known launch claims are journaled even when final fleet snapshot is unreadable", async () => {
    const f = fixture();
    await run(f);
    f.state.incomplete = true;
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([]);
    expect(f.journaled).toEqual([child]);
  });

  test.each([
    ["sibling", [other], false, true, [], false],
    ["unknown", [], false, false, [other], false],
    ["unknown after a lost sibling launch", [], true, false, [other], true],
    ["lost sibling launch, nothing unattributed", [other], true, true, [], false],
  ])(
    "a sandbox launched by a concurrent smoke lane is not an unattributed child: %s",
    async (_mode, siblings, lost, pass, unattributed, unknownSiblingLaunch) => {
      const f = fixture();
      f.state.after = [parent, child, other];
      f.state.siblings = siblings;
      f.state.siblingLaunchLost = lost;
      await run(f);
      expect(await f.probe.cleanup(parent, true)).toBe(pass);
      expect(f.stopped).toEqual([child]);
      expect(f.output.at(-1)).toMatchObject({
        pass,
        unattributedSandboxIds: unattributed,
        unknownSiblingLaunch,
        claimedSandboxIds: [child],
      });
    },
  );

  test("verified children stop before sibling attribution, which only ever sees unexplained rows", async () => {
    // Nothing unexplained: attribution never runs, so no launch in flight can hold cleanup.
    const clean = fixture();
    await run(clean);
    expect(await clean.probe.cleanup(parent, true)).toBe(true);
    expect(clean.stopped).toEqual([child]);
    expect(clean.state.siblingCalls).toEqual([]);
    // One unexplained row: attribution is asked about that row only, after the claimed child stopped.
    const mixed = fixture();
    mixed.state.after = [parent, child, other];
    mixed.state.siblings = [other];
    await run(mixed);
    expect(await mixed.probe.cleanup(parent, true)).toBe(true);
    expect(mixed.state.siblingCalls).toEqual([{ candidates: [other], stoppedBefore: [child] }]);
  });

  test("cleanup attempts every corroborated claim despite a stop failure", async () => {
    const f = fixture();
    f.state.after.push(other);
    f.state.stopFail.add(child);
    await run(f);
    // Parent was quiesced; a late update of its local launch receipt is retained too.
    const launch = at(f.state.tools);
    const late = structuredClone(launch);
    late.id = "late";
    (late.result.output as { structuredContent: { result: Obj } }).structuredContent.result.sandboxId = other;
    f.state.tools.push(late);
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([child, other]);
    expect(f.output.at(-1)).toMatchObject({ leftoverSandboxIds: [child], claimedSandboxIds: [child, other] });
  });

  test("malformed local-key selection still preserves known cleanup receipts, without accepting it as proof", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      (at(tools).input.selection as Obj).credentialId = other;
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(await f.probe.cleanup(parent, true)).toBe(true);
    expect(f.stopped).toEqual([child]);
    expect(f.output.at(-1)).toMatchObject({ operationIds: [operation], claimedSandboxIds: [child] });
  });

  test("excessively nested MCP output cannot bypass the bounded evidence parser", async () => {
    const f = fixture();
    f.state.mutate = (tools) => {
      let output = at(tools).result.output;
      for (let n = 0; n < 8; n++) output = { structuredContent: output };
      at(tools).result.output = output;
    };
    await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.stopped).toEqual([]);
  });

  test.each(["missing-receipt", "missing-operation"])(
    "unknown launch does not authorize stopping unclaimed allocations: %s",
    async (mode) => {
      const f = fixture();
      f.state.mutate = (tools) => {
        if (mode === "missing-receipt") at(tools).result.output = null;
        else
          (at(tools).result.output as { structuredContent: { result: Obj } }).structuredContent.result.id =
            "not-an-operation";
        tools.splice(1);
      };
      await expect(run(f)).rejects.toThrow("scoped_launch_unproven");
      expect(await f.probe.cleanup(parent, true)).toBe(false);
      expect(f.stopped).toEqual([]);
      expect(f.output.at(-1)).toMatchObject({ unattributedSandboxIds: [child], claimedSandboxIds: [] });
      if (mode === "missing-receipt") expect(f.output.at(-1)?.unknownLaunch).toBe(true);
    },
  );

  test("bounded log pagination cannot turn incomplete evidence into a passing probe", async () => {
    const f = fixture();
    f.state.logsIncomplete = true;
    await expect(run(f)).rejects.toThrow("scoped_incomplete_logs");
    expect(f.state.logReads).toBe(20);
    expect(await f.probe.cleanup(parent, true)).toBe(false);
    expect(f.state.logReads).toBe(40);
    expect(f.stopped).toEqual([child]); // Complete individual receipt remains safe despite incomplete overall evidence.
    expect(f.output[0]).toMatchObject({ unknownEvidence: true });
  });

  test("rejects a complete inventory received after the shared snapshot deadline", async () => {
    const f = fixture(true, { scoped_snapshot: 100 });
    f.state.listPages = 2;
    f.state.listReadMs = 60;
    await expect(f.probe.prepare()).rejects.toThrow("scoped_incomplete_snapshot");
    expect(f.requests.map(({ timeoutMs }) => timeoutMs)).toEqual([100, 40]);
    expect(f.state.sends).toBe(0);
  });

  test("charges prompt admission against the native turn deadline and rejects late completion", async () => {
    const f = fixture(true, { scoped_native_turn: 100 });
    f.state.sendMs = 60;
    f.state.waitReadMs = 41;
    await expect(run(f)).rejects.toThrow("poll exhausted");
    expect(
      f.requests
        .filter(({ path }) => path === "sandbox/send" || path === "sandbox/wait")
        .map(({ timeoutMs }) => timeoutMs),
    ).toEqual([100, 40]);
    expect(f.state.sends).toBe(1);
    expect(await f.probe.cleanup(parent, true)).toBe(true);
    expect(f.stopped).toEqual([child]);
  });

  test("a fenced parent wait is polled until the accepted turn finishes", async () => {
    const f = fixture();
    f.state.waitReplies = [{ prompt: null }, { prompt: { promptId: "turn", state: "running" } }];
    await run(f);
    expect(f.state.sends).toBe(1);
    expect(f.requests.filter((request) => request.path === "sandbox/wait")).toHaveLength(3);
  });

  test.each(["null", "wrong-id", "failed", "invalid"])(
    "wait failure retains safe observation fields: %s",
    async (mode) => {
      const f = fixture();
      const reply = {
        status: "stopping",
        statusReason: "stop_requested",
        settled: false,
        timedOut: true,
        prompt:
          mode === "null"
            ? null
            : { promptId: mode === "wrong-id" ? "other" : "turn", state: mode === "failed" ? "failed" : "unexpected" },
      };
      f.state.waitReplies = [reply, reply, reply];
      await expect(run(f)).rejects.toThrow(
        mode === "null" ? "poll exhausted" : mode === "failed" ? "scoped_turn_failed" : "scoped_invalid_wait",
      );
      expect(f.output[0]).toMatchObject({ step: "scoped_wait_diagnostic", parentId: parent, ...reply });
    },
  );

  test("wait diagnostics redact provider text and discard non-scalar fields", async () => {
    const f = fixture();
    const reply = {
      prompt: null,
      status: { secret: "private" },
      statusReason: "Bearer private-token",
      settled: { secret: "private" },
      timedOut: [],
    };
    f.state.waitReplies = [reply, reply, reply];
    await expect(run(f)).rejects.toThrow("poll exhausted");
    expect(f.output[0]).toMatchObject({
      status: null,
      statusReason: "Bearer ***",
      settled: null,
      timedOut: null,
      prompt: null,
    });
  });

  test("an unquiesced parent cannot produce a falsely final clean child inventory", async () => {
    const f = fixture();
    f.state.noTools = true;
    f.state.after = [parent];
    f.state.waitRunning = true;
    await expect(run(f)).rejects.toThrow("poll exhausted");
    expect(await f.probe.cleanup(parent, false)).toBe(false);
    expect(f.stopped).toEqual([]);
    expect(f.output.at(-1)).toMatchObject({
      pass: false,
      parentId: parent,
      unknownParent: true,
      unknownFutureChildren: true,
    });
    expect(f.output.at(-1)?.launchRequestKey).toMatch(/^smoke-scoped-/);
  });

  test("snapshot must complete before any native compute; unreadable evidence never becomes cleanup authority", async () => {
    const f = fixture();
    f.state.incomplete = true;
    await expect(f.probe.prepare()).rejects.toThrow("scoped_incomplete_snapshot");
    await expect(f.probe.run(parent, 7)).rejects.toThrow("scoped_not_prepared");
    expect(f.state.sends).toBe(0);
    const g = fixture();
    g.state.logsFail = true;
    await expect(run(g)).rejects.toThrow("secret-error");
    expect(await g.probe.cleanup(parent, true)).toBe(false);
    expect(g.stopped).toEqual([]);
    expect(g.output[0]).toEqual({
      step: "scoped_logs_diagnostic",
      provider: "boat",
      route: "logs/read",
      phase: "initial_evidence",
      page: 0,
      cursorPresent: false,
      coalesce: true,
      limit: 500,
      maxBytes: 1_048_576,
      status: 400,
      transportTimeoutMs: null,
    });
    expect(g.output.at(-1)).toMatchObject({ unknownEvidence: true, unattributedSandboxIds: [child] });
    expect(JSON.stringify(g.output)).not.toContain("secret-error");
  });
});

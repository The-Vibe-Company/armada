import { afterAll, beforeAll, expect, jest, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, planLimitData } from "@armada/core";
import { ClaudeDriver } from "../src/claude.ts";
import { Journal } from "../src/journal.ts";
import type { DriverEvent } from "../src/protocol.ts";
import { Runner } from "../src/runtime.ts";

const FAKE_CLAUDE_SCRIPT = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const send = (d: unknown) => process.stdout.write(\`\${JSON.stringify(d)}\\n\`);
let n = 0;
const mode = process.env.ARMADA_QUOTA_CASE ?? "";
const resetsAt = process.env.ARMADA_QUOTA_RESETS_AT ? Number(process.env.ARMADA_QUOTA_RESETS_AT) : undefined;
const result = (uuid: string, err: boolean) =>
  send({
    type: "result", subtype: err ? "error_during_execution" : "success", is_error: err, session_id: "q-s",
    uuid: crypto.randomUUID(), duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
    user_message_uuid: uuid, user_message_uuids: [uuid], result: err ? undefined : "ok", errors: err ? ["rate_limit"] : undefined,
  });
const assistant = (text: string, error?: string) =>
  send({
    type: "assistant", session_id: "q-s", uuid: crypto.randomUUID(), parent_tool_use_id: null, ...(error ? { error } : {}),
    message: {
      id: \`m-\${n}\`, type: "message", role: "assistant", model: "claude-opus-5-5",
      content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
const rl = (rate_limit_info: Record<string, unknown>) =>
  send({ type: "rate_limit_event", session_id: "q-s", uuid: crypto.randomUUID(), rate_limit_info });

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [], models: [], account: {} } } });
    return;
  }
  if (m.type !== "user") return;
  n++;
  if (mode === "passive") {
    rl({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt });
    rl({ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.85, resetsAt });
    assistant("done");
    result(m.uuid, false);
  } else if (mode === "rejected") {
    rl({ status: "rejected", rateLimitType: "five_hour", utilization: 1, resetsAt, isUsingOverage: false });
    assistant("limit", "rate_limit");
    result(m.uuid, true);
  } else if (mode === "rejected-overage" || mode === "rejected-then-progress" || mode === "transient-429") {
    if (n === 1) {
      if (mode === "rejected-overage") rl({ status: "rejected", rateLimitType: "five_hour", utilization: 1, resetsAt, isUsingOverage: true });
      else if (mode === "rejected-then-progress") { rl({ status: "rejected", rateLimitType: "five_hour", utilization: 1, resetsAt }); assistant("ok"); }
      else send({ type: "system", subtype: "api_retry", error_status: 429, error: "rate_limit", attempt: 1, max_retries: 3, retry_delay_ms: 1000, session_id: "q-s", uuid: crypto.randomUUID() });
      assistant("throttled", "rate_limit");
      result(m.uuid, true);
    } else {
      assistant("continued");
      result(m.uuid, false);
    }
  }
});
`;

let root = "";
let executable = "";
const byType = (events: readonly DriverEvent[], type: string) =>
  events.filter((e): e is Extract<DriverEvent, { kind: "other" }> => e.kind === "other" && e.type === type);

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-quota-"));
  executable = join(root, "fake-claude.ts");
  await writeFile(executable, FAKE_CLAUDE_SCRIPT, "utf8");
  await chmod(executable, 0o700);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function makeDriver(quotaCase: string, resetsAt?: number) {
  return new ClaudeDriver({
    executable,
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ARMADA_QUOTA_CASE: quotaCase,
      ...(resetsAt !== undefined ? { ARMADA_QUOTA_RESETS_AT: String(resetsAt) } : {}),
    },
  });
}

test("passive rate_limit_event emits without rawDiagnostic and survives short secrets without usage_limit", async () => {
  const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
  const driver = makeDriver("passive", resetsAtSec);
  const events: DriverEvent[] = [];
  const journal = new Journal(":memory:", (text) => text);
  journal.registerApplicationSecrets(["abc"]);
  const grant = { token: "runtime_fixture_grant", sandboxId: "s", generation: "1", expiresAt: Date.now() + 60_000 };
  const settled = Promise.withResolvers<string>();
  const runner = new Runner(journal, grant, {
    claude: {
      start: (ctx) => {
        const turn = driver.start({
          ...ctx,
          emit: (e) => {
            events.push(e);
            ctx.emit(e);
          },
        });
        void turn.done.then(settled.resolve, settled.reject);
        return turn;
      },
      close: () => driver.close(),
    },
  });
  try {
    const res = await runner.handleDialout({
      version: 1,
      requestId: "req-passive",
      sandboxId: "s",
      op: "prompt",
      input: { sandboxId: "s", harness: "claude", text: "check quota" },
    });
    expect(res.status).toBe(200);
    expect(await settled.promise).toBe("finished");
    const rateLimits = byType(events, "rate_limit_event");
    expect(rateLimits).toHaveLength(2);
    expect(rateLimits.every((e) => e.rawDiagnostic === undefined)).toBe(true);
    expect(rateLimits).toMatchObject([
      {
        data: {
          rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: resetsAtSec },
        },
      },
      {
        data: {
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "five_hour",
            utilization: 0.85,
            resetsAt: resetsAtSec,
          },
        },
      },
    ]);
    expect(byType(events, "usage_limit")).toEqual([]);
    const stored = journal.events().map(({ event }) => event);
    expect(stored.filter((e) => e.kind === "other" && e.type === "rate_limit_event")).toHaveLength(2);
    expect(stored.filter((e) => e.kind === "other" && e.type === "usage_limit")).toEqual([]);
  } finally {
    await runner.close();
    journal.close();
  }
});

test.each([
  { label: "unix seconds", raw: () => Math.floor(Date.now() / 1000) + 7200, ms: (v: number) => v * 1000 },
  {
    label: "unix ms with sub-second",
    raw: () => Math.floor(Date.now() / 1000) * 1000 + 7_200_450,
    ms: (v: number) => Math.ceil(v / 1000) * 1000,
  },
])(
  "rejected rate_limit_event ($label) emits planLimitData-valid usage_limit and stops retrying",
  async ({ raw, ms }) => {
    const resetsAtRaw = raw();
    const expectedIso = new Date(ms(resetsAtRaw)).toISOString();
    const driver = makeDriver("rejected", resetsAtRaw);
    const events: DriverEvent[] = [];
    try {
      const turn = driver.start({
        request: { sandboxId: "s", harness: "claude", text: "exhausted" },
        signal: new AbortController().signal,
        session: () => {},
        emit: (e) => events.push(e),
      });
      await expect(turn.done).rejects.toMatchObject({ code: "usage_limit_exceeded" });
      const rateLimits = byType(events, "rate_limit_event");
      expect(rateLimits).toHaveLength(1);
      expect(rateLimits[0]?.rawDiagnostic).toBeUndefined();
      const usageLimits = byType(events, "usage_limit");
      expect(usageLimits).toHaveLength(1);
      expect(usageLimits[0]?.data).toEqual({ code: "usage_limit_exceeded", resetsAt: expectedIso });
      expect(planLimitData(usageLimits[0]?.data)).toEqual({ code: "usage_limit_exceeded", resetsAt: expectedIso });
      expect(byType(events, "armada/modelRateLimit")).toEqual([]);
    } finally {
      await driver.close();
    }
  },
);

test.each([
  {
    name: "transient 429 api_retry without rejected rate_limit_event",
    quotaCase: "transient-429",
    usageLimits: 0,
    retries: 2,
  },
  { name: "rejected rate_limit_event while using overage", quotaCase: "rejected-overage", usageLimits: 0, retries: 1 },
  {
    name: "rejected rate_limit_event cleared after assistant progress",
    quotaCase: "rejected-then-progress",
    usageLimits: 1,
    retries: 1,
  },
])("$name still retries cleanly", async ({ quotaCase, usageLimits, retries }) => {
  const driver = makeDriver(quotaCase, Math.floor(Date.now() / 1000) + 7200);
  const events: DriverEvent[] = [];
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "retry me" },
      signal: new AbortController().signal,
      session: () => {},
      emit: (event) => {
        events.push(event);
        if (event.kind === "other" && event.type === "armada/modelRateLimit") {
          jest.useFakeTimers();
          queueMicrotask(() => jest.advanceTimersByTime(300_000));
        }
      },
    });
    expect(await turn.done).toBe("finished");
    expect(byType(events, "armada/modelRateLimit")).toHaveLength(retries);
    expect(byType(events, "usage_limit")).toHaveLength(usageLimits);
  } finally {
    jest.useRealTimers();
    await driver.close();
  }
});

test("Journal preserves rate_limit_event and antigravity/quota under short secrets while stripping unknown fields", () => {
  const journal = new Journal(":memory:", (text) => text);
  try {
    journal.registerApplicationSecrets(["rate", "quota", "status", "buckets", "modelId", "tok"]);
    const baseInfo = {
      status: "allowed_warning",
      resetsAt: 1796340000,
      rateLimitType: "five_hour",
      utilization: 0.82,
      overageStatus: "allowed",
      overageResetsAt: 1796350000,
      isUsingOverage: false,
      overageInUse: false,
      overageEnabled: true,
      surpassedThreshold: 0.75,
      limitScope: "group_pool",
      errorCode: "credits_required",
    };
    const baseBucket = {
      modelId: "gemini-3-pro",
      remainingFraction: 0.65,
      resetTime: "2026-12-04T00:00:00.000Z",
      tokenType: "REQUESTS",
    };
    const events: AgentEvent[] = [
      {
        id: "ev-claude",
        at: 1,
        kind: "other",
        type: "rate_limit_event",
        data: {
          extraTop: "drop-me",
          rate_limit_info: {
            ...baseInfo,
            overageDisabledReason: "prefix-tok-suffix",
            canUserPurchaseCredits: true,
            unknownNested: "drop",
          },
        },
      },
      {
        id: "ev-agy",
        at: 2,
        kind: "other",
        type: "antigravity/quota",
        data: {
          extraTop: "drop-me",
          buckets: [{ ...baseBucket, label: "Pro tok bucket", unknownBucketField: "strip" }],
        },
      },
    ];
    for (const event of events) journal.append(event);
    const expected: AgentEvent[] = [
      {
        id: "ev-claude",
        at: 1,
        kind: "other",
        type: "rate_limit_event",
        data: { rate_limit_info: { ...baseInfo, overageDisabledReason: "prefix-[REDACTED]-suffix" } },
      },
      {
        id: "ev-agy",
        at: 2,
        kind: "other",
        type: "antigravity/quota",
        data: { buckets: [{ ...baseBucket, label: "Pro [REDACTED] bucket" }] },
      },
    ];
    expect(journal.events().map(({ event }) => event)).toEqual(expected);
    expect(events.map((event) => journal.redactEvent(event))).toEqual(expected);
    journal.sanitize();
    expect(journal.events().map(({ event }) => event)).toEqual(expected);
  } finally {
    journal.close();
  }
});

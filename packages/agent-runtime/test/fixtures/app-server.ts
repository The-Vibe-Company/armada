#!/usr/bin/env bun
// Synthetic wire peer using the pinned generated schema. Not an authenticated model recording.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { TurnStartParams } from "../../src/codex-schema/v2/TurnStartParams.ts";
import recordedTerminal from "./codex-terminal-recorded.json";

let buffered: string[] | null = null;
const send = (message: unknown) => {
  const line = `${JSON.stringify(message)}\n`;
  if (buffered) buffered.push(line);
  else process.stdout.write(line);
};
let loggedIn = false;
let turn = 0;
let thread = "fixture-thread";
let usageOffset = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (process.env.ARMADA_CWD_PROOF) {
    const path = "native-cwd-proof.json";
    let records: unknown[];
    try {
      records = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      records = [];
    }
    records.push({
      method: m.method,
      processCwd: process.cwd(),
      cwd: m.params?.cwd ?? null,
      text: m.params?.input?.[0]?.text ?? null,
      model: m.params?.model ?? null,
    });
    writeFileSync(path, JSON.stringify(records));
  }

  const reply = (result: unknown) => send({ id: m.id, result });
  const notify = (method: string, params: unknown) => send({ method, params });
  if (m.id === "fixture-auth-refresh" && process.env.ARMADA_EXTERNAL_AUTH) {
    if (
      m.result?.accessToken !== "synthetic-refreshed-access" ||
      m.result?.chatgptAccountId !== "synthetic-account" ||
      "refreshToken" in m.result
    )
      throw Error("invalid external renewal");
    notify("item/completed", {
      threadId: thread,
      item: { type: "agentMessage", id: "renewed", text: "renewed turn completed" },
    });
    notify("turn/completed", {
      threadId: thread,
      turn: { id: `turn-${turn}`, status: "completed", items: [], error: null },
    });
    return;
  }
  if (m.method === "initialize") reply({ userAgent: "fixture" });
  else if (m.method === "account/login/start") {
    if (process.env.ARMADA_EXTERNAL_AUTH) {
      if (
        m.params.type !== "chatgptAuthTokens" ||
        m.params.accessToken !== "synthetic-initial-access" ||
        m.params.chatgptAccountId !== "synthetic-account" ||
        "refreshToken" in m.params
      )
        throw Error("invalid external login");
      loggedIn = true;
      reply({ type: "chatgptAuthTokens" });
      return;
    }
    if (m.params.type !== "apiKey" || m.params.apiKey !== process.env.OPENAI_API_KEY)
      throw Error("invalid API-key login");
    loggedIn = true;
    reply({ type: "apiKey" });
  } else if (m.method === "account/rateLimits/read") {
    if (process.env.ARMADA_HANG_RATE_LIMITS === "1") return;
    if (process.env.ARMADA_QUOTA_UNAVAILABLE === "1") {
      send({ id: m.id, error: { code: -32000, message: "Synthetic quota unavailable" } });
      return;
    }
    if (process.env.ARMADA_LIMIT_SOURCE === "raced")
      notify("account/rateLimits/updated", {
        rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 1794270000 }, secondary: null },
      });
    reply({
      ordinaryUsageAllowed: true,
      rateLimits: process.env.ARMADA_LIMITS
        ? JSON.parse(process.env.ARMADA_LIMITS)
        : {
            limitId: "codex",
            primary: { usedPercent: 25, resetsAt: 1794268800 },
            secondary: null,
            credits: { hasCredits: false, unlimited: false, balance: "0" },
          },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 25, resetsAt: 1794268800 },
          credits: { hasCredits: false, unlimited: false, balance: "0" },
        },
        review: {
          limitId: "review",
          primary: { usedPercent: 42, resetsAt: null },
          credits: { hasCredits: true, unlimited: false, balance: "12.3400" },
        },
      },
      accountId: "synthetic-upstream-account",
    });
  } else if (m.method === "thread/start" || m.method === "thread/resume") {
    if (process.env.OPENAI_API_KEY && !loggedIn) throw Error("API-key login must precede thread operations");
    if (m.method === "thread/resume") thread = m.params.threadId;
    if (process.env.ARMADA_HYDRATION_FAILURE && m.method === "thread/start") thread = "recovered-thread";
    if (process.env.ARMADA_READABLE_INSPECTION)
      writeFileSync(
        process.env.ARMADA_READABLE_INSPECTION,
        JSON.stringify({ region: process.env.APP_REGION, empty: process.env.APP_EMPTY }),
      );
    if (process.env.ARMADA_MCP_INSPECTION) {
      const header = "mcp-header-fixture-sensitive",
        stdio = "mcp-env-fixture-sensitive";
      const argv = readFileSync("/proc/self/cmdline", "utf8");
      const servers = m.params.config?.mcp_servers;
      writeFileSync(
        process.env.ARMADA_MCP_INSPECTION,
        JSON.stringify({
          argvLeak: argv.includes(header) || argv.includes(stdio),
          serverNames: Object.keys(servers ?? {}),
          headerFingerprint: servers?.remote?.http_headers?.Authorization
            ? createHash("sha256").update(servers.remote.http_headers.Authorization).digest("hex")
            : null,
          environmentLeak: Object.values(process.env).some((v) => v?.includes(header) || v?.includes(stdio)),
          configured:
            servers?.remote?.http_headers?.Authorization === header && servers?.local?.env?.PRIVATE_MCP_VALUE === stdio,
        }),
      );
    }

    if (process.env.ARMADA_LIMIT_SOURCE !== "read" && process.env.ARMADA_LIMIT_SOURCE !== "raced")
      notify("account/rateLimits/updated", {
        rateLimits: process.env.ARMADA_LIMITS
          ? JSON.parse(process.env.ARMADA_LIMITS)
          : {
              limitId: "codex",
              primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1794268800 },
              secondary: null,
            },
      });
    const baselineMode = m.method === "thread/resume" ? process.env.ARMADA_RESUME_USAGE_BASELINE : undefined;
    if (baselineMode) usageOffset = 10;
    const baseline = (scale = 1, omitOptional = baselineMode === "partial") =>
      notify("thread/tokenUsage/updated", {
        threadId: baselineMode === "foreign" ? "foreign-thread" : thread,
        turnId: "old-turn",
        tokenUsage: {
          total: {
            inputTokens: 1000 * scale,
            outputTokens: 200 * scale,
            cachedInputTokens: baselineMode === "invalid" ? 1001 : 300 * scale,
            ...(omitOptional ? {} : { cacheWriteInputTokens: 100 * scale, reasoningOutputTokens: 40 * scale }),
          },
        },
      });
    if (baselineMode && baselineMode !== "after" && baselineMode !== "late") baseline();
    if (process.env.ARMADA_HYDRATION_FAILURE && thread === "poisoned-thread")
      notify("thread/tokenUsage/updated", {
        threadId: thread,
        turnId: "prior-turn",
        tokenUsage: { total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30 } },
      });
    if (baselineMode === "regressed") {
      baseline(0.5);
      baseline();
    }
    if (baselineMode === "lost-optional") {
      baseline(1, true);
      baseline();
    }
    if (baselineMode === "after") buffered = [];
    reply({
      thread: {
        id: process.env.ARMADA_NATIVE_RESUME_MISMATCH === "thread" ? "replacement-native" : thread,
        turns:
          process.env.ARMADA_HYDRATION_FAILURE && thread === "poisoned-thread"
            ? [
                {
                  status: "completed",
                  items: [
                    { type: "agentMessage", text: "The migration is already committed." },
                    { type: "reasoning", content: ["opaque-history-must-stay-behind"] },
                  ],
                },
              ]
            : [],
      },
      model:
        process.env.ARMADA_NATIVE_RESUME_MISMATCH === "model"
          ? "replacement-model"
          : process.env.ARMADA_USAGE_MODEL === "missing"
            ? undefined
            : (process.env.ARMADA_USAGE_MODEL ?? m.params.model ?? "gpt-6.2-sol"),
    });
    if (buffered) {
      baseline();
      const lines = buffered.join("");
      buffered = null;
      process.stdout.write(lines);
    }
  } else if (m.method === "thread/read" && process.env.ARMADA_HYDRATION_FAILURE) {
    if (thread !== "recovered-thread" || !turn || m.params.threadId !== thread)
      throw Error("replacement verification must follow a native turn");
    reply({ thread: { id: thread, path: `${process.cwd()}/recovered-rollout.jsonl` } });
  } else if (m.method === "turn/start") {
    const params = m.params as TurnStartParams;
    turn++;
    if (params.threadId !== thread || params.approvalPolicy !== "never") throw Error("incorrect turn parameters");
    if (process.env.ARMADA_EXPECT_EFFORT && params.effort !== process.env.ARMADA_EXPECT_EFFORT)
      throw Error("incorrect turn effort");
    reply({ turn: { id: `turn-${turn}`, status: "inProgress" } });
    if (process.env.ARMADA_HYDRATION_FAILURE && thread === "recovered-thread") {
      writeFileSync("recovered-rollout.jsonl", JSON.stringify({ type: "session_meta", payload: { id: thread } }));
      notify("turn/completed", {
        threadId: thread,
        turn: { id: `turn-${turn}`, status: "completed", items: [], error: null },
      });
      return;
    }
    if (process.env.ARMADA_HYDRATION_FAILURE && thread === "poisoned-thread") {
      notify("thread/tokenUsage/updated", {
        threadId: thread,
        turnId: `turn-${turn}`,
        tokenUsage: { total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30 } },
      });
      if (process.env.ARMADA_HYDRATION_FAILURE === "after-tool") {
        notify("item/started", {
          threadId: thread,
          turnId: `turn-${turn}`,
          item: {
            type: "commandExecution",
            id: "write",
            command: "touch artifact",
            cwd: ".",
          },
        });
      }
      notify("turn/completed", {
        threadId: thread,
        turn: {
          id: `turn-${turn}`,
          status: "failed",
          items: [],
          error: {
            message: JSON.stringify({
              error: {
                code: "invalid_encrypted_content",
                type: "invalid_request_error",
                message:
                  "The encrypted content for item sample could not be verified. Reason: reasoning hydration failed: Encrypted content could not be decrypted or parsed.",
              },
            }),
            codexErrorInfo: "other",
            additionalDetails: null,
          },
        },
      });
      return;
    }
    if (process.env.ARMADA_EXTERNAL_AUTH) {
      if (!loggedIn) throw Error("missing external login");
      send({
        id: "fixture-auth-refresh",
        method: "account/chatgptAuthTokens/refresh",
        params: { reason: "unauthorized", previousAccountId: "synthetic-account" },
      });
      return;
    }
    if (params.input[0]?.type === "text" && params.input[0].text === "malformed-protocol") {
      process.stderr.write("fixture diagnostic\n");
      const terminal = {
        method: "turn/completed",
        params: { threadId: thread, turn: { id: `turn-${turn}`, status: "completed", items: [], error: null } },
      };
      process.stdout.write(`${JSON.stringify(terminal)}\n{\n`);
      return;
    }
    if (params.input[0]?.type === "text" && params.input[0].text === "message-semantics") {
      notify("item/agentMessage/delta", {
        threadId: "reviewer-thread",
        turnId: "reviewer-turn",
        itemId: "reviewer-answer",
        delta: "review\u2028output\u2029continues",
      });
      for (const id of ["answer-a", "answer-b"]) {
        notify("item/agentMessage/delta", { threadId: thread, turnId: `turn-${turn}`, itemId: id, delta: "Hello" });
        notify("item/completed", {
          threadId: thread,
          turnId: `turn-${turn}`,
          item: { type: "agentMessage", id, text: "Hello world" },
        });
      }
      notify("turn/completed", {
        threadId: thread,
        turn: { id: `turn-${turn}`, status: "completed", items: [], error: null },
      });
      return;
    }
    notify("thread/tokenUsage/updated", {
      threadId: thread,
      turnId: `turn-${turn}`,
      tokenUsage: {
        total: {
          inputTokens: 100 * (turn + usageOffset),
          outputTokens: 20 * (turn + usageOffset),
          cachedInputTokens: 30 * (turn + usageOffset),
          cacheWriteInputTokens: 10 * (turn + usageOffset),
          reasoningOutputTokens: 4 * (turn + usageOffset),
        },
        last: { inputTokens: 40, outputTokens: 5, cachedInputTokens: 10 },
      },
    });
    if (process.env.ARMADA_USAGE_REROUTE) {
      notify("model/rerouted", {
        threadId: process.env.ARMADA_USAGE_REROUTE === "foreign" ? "another-thread" : thread,
        turnId: `turn-${turn}`,
        fromModel: "native-selected",
        toModel: "native-alternate",
        reason: "test",
      });
    }
    notify("item/agentMessage/delta", { threadId: thread, turnId: `turn-${turn}`, itemId: "text", delta: "partial" });
    if (params.input[0]?.type === "text" && params.input[0].text === "output-limit") {
      // Pinned 0.167.0 reports a response cut by the model output limit as a generic `other`
      // terminal whose only discriminant is this exact Display text.
      notify("turn/completed", {
        threadId: thread,
        turn: {
          id: `turn-${turn}`,
          status: "failed",
          items: [],
          error: {
            message: "Incomplete response returned, reason: max_output_tokens",
            codexErrorInfo: "other",
            additionalDetails: null,
            misalignment: null,
          },
        },
      });
      return;
    }
    if (
      params.input[0]?.type === "text" &&
      [
        "recorded-failure",
        "unauthorized",
        "usageLimitExceeded",
        "apiKeySpendLimitExceeded",
        "projectSpendLimitExceeded",
        "organizationSpendLimitExceeded",
        "rateLimitExceeded",
      ].includes(params.input[0].text)
    ) {
      send({
        ...recordedTerminal,
        params: {
          ...recordedTerminal.params,
          threadId: thread,
          turn: {
            ...recordedTerminal.params.turn,
            id: `turn-${turn}`,
            error: {
              ...recordedTerminal.params.turn.error,
              ...(process.env.ARMADA_LIMITS
                ? { message: "private-vendor-error-body", additionalDetails: "private-vendor-error-body" }
                : {}),
              codexErrorInfo:
                params.input[0].text === "recorded-failure"
                  ? recordedTerminal.params.turn.error.codexErrorInfo
                  : params.input[0].text,
            },
          },
        },
      });
      return;
    }
    if (
      params.input[0]?.type === "text" &&
      [
        "redirect",
        "Continue from where the model provider request was rate limited. Do not repeat completed work.",
      ].includes(params.input[0].text)
    ) {
      if (process.env.ARMADA_MCP_INSPECTION)
        notify("item/completed", {
          threadId: thread,
          item: {
            type: "mcpToolCall",
            id: "mcp-fixture",
            server: "remote",
            tool: "read_fixture",
            arguments: {},
            result: { content: [{ type: "text", text: "remote fixture result" }] },
            error: null,
          },
        });

      notify("item/completed", {
        threadId: thread,
        item: { type: "agentMessage", id: "final", text: "redirect delivered once" },
      });
      notify("turn/completed", {
        threadId: thread,
        turn: { id: `turn-${turn}`, status: "completed", items: [], error: null },
      });
    }
  } else if (m.method === "turn/interrupt") {
    reply({});
    notify("turn/completed", {
      threadId: thread,
      turn: { id: `turn-${turn}`, status: "interrupted", items: [], error: null },
    });
  }
});

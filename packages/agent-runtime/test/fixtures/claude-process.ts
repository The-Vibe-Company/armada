#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
// Official SDK control/message shapes; synthetic peer, NOT authenticated Claude evidence.
import recording from "./claude-resume-recorded.json";

if (process.env.ARMADA_MCP_INSPECTION) {
  const header = "mcp-header-fixture-sensitive",
    stdio = "mcp-env-fixture-sensitive";
  const argv = readFileSync("/proc/self/cmdline", "utf8");
  const index = process.argv.indexOf("--mcp-config");
  const input = process.argv[index + 1] ?? "";
  let config: { mcpServers?: Record<string, { headers?: Record<string, string>; env?: Record<string, string> }> },
    pathOnly = false,
    fileMode = -1,
    directoryMode = -1,
    noSymlink = false;
  try {
    config = JSON.parse(input);
  } catch {
    pathOnly = true;
    config = JSON.parse(readFileSync(input, "utf8"));
    fileMode = statSync(input).mode & 0o777;
    directoryMode = statSync(dirname(input)).mode & 0o777;
    noSymlink = !lstatSync(input).isSymbolicLink();
  }
  const credentials = Object.values(config.mcpServers ?? {})
    .flatMap((v) => Object.values(v.headers ?? v.env ?? {}))
    .filter((v) => typeof v === "string" && v.length >= 8);
  writeFileSync(
    process.env.ARMADA_MCP_INSPECTION,
    JSON.stringify({
      pathOnly,
      configPath: pathOnly ? input : null,
      directoryPath: pathOnly ? readlinkSync(dirname(input)) : null,
      fileMode,
      directoryMode,
      noSymlink,
      argvLeak: credentials.some((v) => argv.includes(v)),
      environmentLeak: Object.values(process.env).some((v) => credentials.some((secret) => v?.includes(secret))),
      configured:
        config.mcpServers?.remote?.headers?.Authorization === header &&
        config.mcpServers?.local?.env?.PRIVATE_MCP_VALUE === stdio,
      strict: process.argv.includes("--strict-mcp-config"),
      model: process.argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length),
      serverNames: Object.keys(config.mcpServers ?? {}),
      headerFingerprint: config.mcpServers?.remote?.headers?.Authorization
        ? createHash("sha256").update(config.mcpServers.remote.headers.Authorization).digest("hex")
        : null,
      resumed: process.argv.some((arg) => arg === "--resume" || arg.startsWith("--resume=")),
    }),
  );
  if (config.mcpServers?.remote?.headers?.Authorization)
    process.stderr.write(config.mcpServers.remote.headers.Authorization);
}
const send = (data: unknown) => process.stdout.write(`${JSON.stringify(data)}\n`);
let initial: string | undefined;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    if (process.env.ARMADA_RESUME_PROOF) {
      writeFileSync(process.env.ARMADA_RESUME_PROOF, JSON.stringify({ argv: process.argv, cwd: process.cwd() }));
      if (process.env.ARMADA_RESUME_REFUSE) {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: m.request_id, error: "No conversation found" },
        });
        return;
      }
    }
    send({
      type: "control_response",
      response: { subtype: "success", request_id: m.request_id, response: { commands: [], models: [], account: {} } },
    });
  } else if (m.type === "user") {
    if (process.env.ARMADA_CWD_PROOF) {
      const path = "native-cwd-proof.json";
      let prior: { cwd: string; resumed: boolean; inputs: string[] };
      try {
        prior = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        prior = {
          cwd: process.cwd(),
          resumed: process.argv.some((arg) => arg === "--resume" || arg.startsWith("--resume=")),
          inputs: [],
        };
      }
      prior.inputs.push(m.message.content);
      writeFileSync(path, JSON.stringify(prior));
    }

    if (process.env.ARMADA_THROTTLE_CASE) {
      const nativeRetry = process.env.ARMADA_THROTTLE_CASE === "native-retry";
      const first = !initial && !nativeRetry;
      initial ??= m.uuid;
      if (nativeRetry)
        send({
          type: "system",
          subtype: "api_retry",
          error_status: 429,
          error: "rate_limit",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 20000,
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
        });
      if (first)
        send({
          type: "assistant",
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
          parent_tool_use_id: null,
          error: process.env.ARMADA_THROTTLE_CASE,
          message: {
            id: "throttle",
            type: "message",
            role: "assistant",
            model: "test-model",
            content: [{ type: "text", text: "throttled" }],
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });
      send({
        type: "result",
        subtype: first ? "error_during_execution" : "success",
        is_error: first,
        session_id: "fixture-session",
        uuid: crypto.randomUUID(),
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
        result: first ? undefined : "continued",
        errors: first ? ["throttled"] : undefined,
      });
      return;
    }
    if (
      m.message.content === "orphaned-task-notifications" ||
      m.message.content === "background-subagents" ||
      m.message.content === "background-silent-exit"
    ) {
      const reply = (id: string, text: string, parent: string | null = null) =>
        send({
          type: "assistant",
          uuid: crypto.randomUUID(),
          session_id: "fixture-session",
          parent_tool_use_id: parent,
          message: {
            id,
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        });
      const done = (fields: Record<string, unknown>) =>
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          uuid: crypto.randomUUID(),
          session_id: "fixture-session",
          duration_ms: 10,
          duration_api_ms: 5,
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: {},
          permission_denials: [],
          ...fields,
        });
      if (m.message.content === "orphaned-task-notifications") {
        send({
          type: "system",
          subtype: "task_notification",
          task_id: "orphan-1",
          status: "stopped",
          summary: "Background agent didn't finish before the previous session ended",
          output_file: "",
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
        });
        send({
          type: "command_lifecycle",
          command_uuid: m.uuid,
          state: "queued",
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
        });
        done({
          duration_ms: 35,
          duration_api_ms: 0,
          num_turns: 0,
          result: "",
          origin: { kind: "task-notification" },
          queued_turn_count: 0,
          total_cost_usd: 0,
        });
        reply("real-user-reply", "Executed the user prompt after orphan notifications.");
        done({
          result: "Executed the user prompt after orphan notifications.",
          origin: { kind: "human" },
          total_cost_usd: 0.02,
          user_message_uuid: m.uuid,
          user_message_uuids: [m.uuid],
        });
        return;
      }
      const silent = m.message.content === "background-silent-exit";
      const modelUsage = (inputTokens: number, outputTokens: number, costUSD: number) => ({
        "claude-opus-5-5": {
          inputTokens,
          outputTokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD,
          contextWindow: 200000,
          maxOutputTokens: 16384,
        },
      });
      send({
        type: "system",
        subtype: "background_tasks_changed",
        session_id: "fixture-session",
        uuid: crypto.randomUUID(),
        tasks: [
          { task_id: "bg-agent-1", task_type: "local_agent", subagent_type: "general-purpose", description: "dir 1" },
          { task_id: "bg-agent-2", task_type: "local_agent", subagent_type: "general-purpose", description: "dir 2" },
        ],
      });
      reply("bg-wait", "Waiting for 2 background workers.");
      done({
        result: "Waiting for 2 background workers.",
        total_cost_usd: 0.01,
        modelUsage: modelUsage(10, 5, 0.01),
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
      });
      setTimeout(() => {
        reply("sub-1", "subagent 1 output", "toolu_bg1");
        send({
          type: "system",
          subtype: "background_tasks_changed",
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
          tasks: [
            { task_id: "bg-agent-2", task_type: "local_agent", subagent_type: "general-purpose", description: "dir 2" },
          ],
        });
        send({
          type: "system",
          subtype: "background_tasks_changed",
          session_id: "fixture-session",
          uuid: crypto.randomUUID(),
          tasks: [],
        });
        if (silent) return;
        reply("bg-done", "Synthesized both background workers.");
        done({
          num_turns: 2,
          result: "Synthesized both background workers.",
          total_cost_usd: 0.05,
          modelUsage: modelUsage(40, 20, 0.05),
          user_message_uuid: crypto.randomUUID(),
        });
      }, 15);
      return;
    }
    if (m.message.content === "output-limit") {
      // The CLI reports a response cut by the model output limit as an assistant error frame,
      // then a failed result for the same turn.
      send({
        type: "assistant",
        session_id: "fixture-session",
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        error: "max_output_tokens",
        message: {
          id: "output-limit",
          type: "message",
          role: "assistant",
          model: "test-model",
          content: [],
          stop_reason: "max_tokens",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      send({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: "fixture-session",
        uuid: crypto.randomUUID(),
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        stop_reason: "max_tokens",
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
        errors: ["max_output_tokens"],
      });
      return;
    }
    if (m.message.content === "output-limit-result-only") {
      // The pinned SDK also declares a failed result that carries the output-limit cause
      // only on its own closed fields, with no preceding assistant error frame.
      send({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: "fixture-session",
        uuid: crypto.randomUUID(),
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        stop_reason: "max_tokens",
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
        errors: ["max_output_tokens"],
      });
      return;
    }
    if (["usage-fresh", "usage-resumed", "usage-after-reset", "usage-recorded"].includes(m.message.content)) {
      const result = (sessionId: string, consumed: string[], model = "claude-native") =>
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: m.message.content === "usage-recorded" ? recording.baseline.sessionId : sessionId,
          uuid: crypto.randomUUID(),
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "OK",
          stop_reason: "end_turn",
          total_cost_usd: 1,
          usage: { input_tokens: 10, output_tokens: 2 },
          modelUsage: {
            [model]: {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadInputTokens: 30,
              cacheCreationInputTokens: 10,
              thinkingTokens: 4,
              cacheCreationEphemeral5mInputTokens: 6,
              cacheCreationEphemeral1hInputTokens: 4,
              costUSD: 1,
              webSearchRequests: 2,
            },
          },
          ...(m.message.content === "usage-recorded"
            ? {
                ...recording.resumed,
                ...(process.env.ARMADA_USAGE_CASE === "reset" ? { total_cost_usd: 0 } : {}),
                ...(process.env.ARMADA_USAGE_CASE === "new-model"
                  ? {
                      modelUsage: {
                        ...recording.resumed.modelUsage,
                        "claude-new": recording.resumed.modelUsage["claude-sonnet-5"],
                      },
                    }
                  : {}),
              }
            : {}),
          permission_denials: [],
          user_message_uuid: m.uuid,
          user_message_uuids: consumed,
        });
      if (initial) result("fixture-session", [initial]);
      if (m.message.content === "usage-after-reset") {
        send({ type: "system", subtype: "init", session_id: "fixture-session", uuid: crypto.randomUUID() });
        result("reset-session", [initial, m.uuid].filter(Boolean) as string[], "claude-reset");
      } else result("fixture-session", [initial, m.uuid].filter(Boolean) as string[]);
      return;
    }
    if (m.message.content === "message-semantics") {
      for (const id of ["answer-a", "answer-b"]) {
        const stream = (event: unknown) =>
          send({
            type: "stream_event",
            uuid: crypto.randomUUID(),
            session_id: "fixture-session",
            parent_tool_use_id: null,
            event,
          });
        stream({ type: "message_start", message: { id, type: "message", role: "assistant", content: [] } });
        send({
          type: "stream_event",
          uuid: crypto.randomUUID(),
          session_id: "fixture-session",
          parent_tool_use_id: "subagent-tool",
          event: {
            type: "message_start",
            message: { id: "subagent-message", type: "message", role: "assistant", content: [] },
          },
        });
        stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } });
        stream({ type: "message_stop" });
        for (const content of [
          [{ type: "text", text: "Hello" }],
          [{ type: "text", text: " world" }],
          [{ type: "tool_use", id: `tool-${id}`, name: "Read", input: {} }],
        ])
          send({
            type: "assistant",
            uuid: crypto.randomUUID(),
            session_id: "fixture-session",
            parent_tool_use_id: null,
            message: {
              id,
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content,
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          });
      }
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "fixture-session",
        user_message_uuids: [m.uuid],
      });
      return;
    }
    if (m.message.content === "after-usage") {
      send({
        type: "assistant",
        uuid: "work-after-usage",
        session_id: "fixture-session",
        parent_tool_use_id: null,
        message: {
          id: "work-after-usage",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "work-after-usage" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        uuid: "work-result",
        session_id: "fixture-session",
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        result: "work-after-usage",
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
      });
      return;
    }
    if (m.message.content === "/usage") {
      send({
        type: "stream_event",
        uuid: "quota-partial",
        session_id: "fixture-session",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "private-fallback-quota" } },
      });
      send({
        type: "assistant",
        uuid: "quota-fallback",
        session_id: "fixture-session",
        parent_tool_use_id: null,
        message: {
          id: "quota-fallback",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "private-fallback-quota" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      send({
        type: "system",
        subtype: "local_command_output",
        uuid: "quota-local",
        session_id: "fixture-session",
        content: "private-local-quota",
      });
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        uuid: "quota-result",
        session_id: "fixture-session",
        duration_ms: 1,
        duration_api_ms: 0,
        num_turns: 1,
        result: "",
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [m.uuid],
      });
      return;
    }
    if (!initial) {
      initial = m.uuid;
      send({
        type: "stream_event",
        uuid: "partial",
        session_id: "fixture-session",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
      });
    } else {
      if (m.priority !== "now") throw Error("steer must have native now priority");
      send({
        type: "stream_event",
        uuid: "tool-start",
        session_id: "fixture-session",
        event: {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "tool-call", name: "Read", input: {} },
        },
      });
      send({
        type: "assistant",
        uuid: "quota-report",
        session_id: "fixture-session",
        parent_tool_use_id: null,
        usage_report: {
          session: {
            total_cost_usd: 0,
            total_api_duration_ms: 0,
            total_duration_ms: 0,
            total_lines_added: 0,
            total_lines_removed: 0,
            model_usage: {},
          },
          rate_limits: {
            limits: [
              {
                kind: "session",
                group: "session",
                percent: 25,
                resets_at: "2026-11-10T00:00:00Z",
                severity: "normal",
                is_active: true,
              },
            ],
            extra_usage: {
              is_enabled: true,
              monthly_limit: 2000,
              used_credits: 125,
              utilization: 6.25,
              currency: "EUR",
            },
          },
        },
        message: {
          id: "quota",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "private-account-allowance" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      send({
        type: "assistant",
        uuid: "assistant",
        session_id: "fixture-session",
        parent_tool_use_id: null,
        message: {
          id: "message",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "text", text: "steered" },
            { type: "tool_use", id: "tool-call", name: "Read", input: { file_path: "fixture-only" } },
          ],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      send({
        type: "user",
        uuid: "tool-result",
        session_id: "fixture-session",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-call", content: "fixture output", is_error: false }],
        },
      });
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        uuid: "result",
        session_id: "fixture-session",
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        result: "steered",
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        user_message_uuid: m.uuid,
        user_message_uuids: [initial, m.uuid],
      });
    }
  }
});

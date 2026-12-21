import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk/core";
import { query } from "@anthropic-ai/claude-agent-sdk/core";
import { MODEL_CATALOG } from "@armada/core";
import { ChildOwner } from "./children.ts";
import { ClaudeBackgroundTasks, isMainThreadTurnActivity, isNonHumanResultOrigin } from "./claude-background.ts";
import { ClaudeMessages } from "./claude-messages.ts";
import { type ClaudeQuotaProxy, startClaudeQuotaProxy } from "./claude-quota-proxy.ts";
import { claudeResumeUsage, claudeUsageDelta } from "./claude-resume-usage.ts";
import { validateHarnessCwd } from "./cwd.ts";
import { bounded } from "./deadline.ts";
import {
  claudeResultFailureCode,
  HarnessError,
  type HarnessErrorCode,
  nativeHarnessError,
  RequestRefused,
} from "./errors.ts";
import { PrivateMcpFile } from "./mcp-file.ts";
import { ModelRateLimitWait } from "./model-rate-limit.ts";
import type { Driver, DriverContext, DriverResumeContext, Turn } from "./protocol.ts";

const PLAN_LIMIT_RETRY_CUTOFF_MS = 60_000;
const DEFAULT_BACKGROUND_SETTLE_MS = 5_000;
const UNIX_MS_THRESHOLD = 1e12;
const MAX_UNIX_SECONDS = 253_402_300_799;

function claudeRateLimitResetsAt(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const seconds = value < UNIX_MS_THRESHOLD ? Math.ceil(value) : Math.ceil(value / 1000);
  if (seconds > MAX_UNIX_SECONDS) return undefined;
  return new Date(seconds * 1000).toISOString();
}
/** Each query owns its process and input stream; no global interrupt. */
export class ClaudeDriver implements Driver {
  private children = new ChildOwner();
  private configs = new Set<PrivateMcpFile>();
  private proxies = new Set<ClaudeQuotaProxy>();
  private queries = new Set<ReturnType<typeof query>>();
  constructor(
    private options: { cwd: string; executable: string; env: Record<string, string>; backgroundSettleMs?: number },
  ) {}
  configureReadableVariables(variables: Record<string, string>): void {
    Object.assign(this.options.env, variables);
  }
  /** The native CLI loads --resume before acknowledging initialize; no user input is sent. */
  async resumeSession(c: DriverResumeContext): Promise<{ sessionId: string }> {
    // Definite refusal before any native work starts: replaying the same request ID is safe.
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(c.sessionId) || !c.request.model)
      throw new RequestRefused("invalid_native_resume");
    c.signal.throwIfAborted();
    const cwd = validateHarnessCwd(c.request.cwd ?? this.options.cwd);
    let finish!: () => void;
    const stopped = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const input = async function* (): AsyncGenerator<SDKUserMessage> {
      await stopped;
      yield* [];
    };
    let child: ReturnType<ChildOwner["spawn"]> | undefined;
    const q = query({
      prompt: input(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: this.options.executable,
        env: this.options.env,
        resume: c.sessionId,
        model: c.request.model,
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        spawnClaudeCodeProcess: (options) => {
          child = this.children.spawn(options.command, options.args, {
            cwd,
            env: this.options.env,
            signal: options.signal,
          });
          // Never publish private startup diagnostics.
          child.stderr.resume();
          return child;
        },
      },
    });
    this.queries.add(q);
    const abort = () => q.close();
    c.signal.addEventListener("abort", abort, { once: true });
    try {
      await bounded(q.initializationResult(), 90000);
      c.signal.throwIfAborted();
      return { sessionId: c.sessionId };
    } catch {
      throw Error("native_session_unverified");
    } finally {
      finish();
      q.close();
      this.queries.delete(q);
      c.signal.removeEventListener("abort", abort);
      if (child) await this.children.release(child);
    }
  }
  start(c: DriverContext): Turn {
    const cwd = validateHarnessCwd(c.request.cwd ?? this.options.cwd);
    const catalog = MODEL_CATALOG.claude;
    const model = c.request.model ?? catalog.defaultModel;
    if (c.request.fast && model !== "claude-opus-5-5") throw new RequestRefused("unsupported_fast_model");
    const effort = c.request.reasoningEffort ?? catalog.defaultReasoningEffort;
    if (!catalog.reasoningEfforts.includes(effort)) throw new RequestRefused("invalid_effort");
    let wake: (() => void) | undefined;
    let closed = false;
    let interrupted = false;
    let latest = crypto.randomUUID();
    let latestConsumed = false;
    let latestQueued = false;
    let awaitingSteeredAck = false;
    let privateUsage = false;
    const backgroundTasks = new ClaudeBackgroundTasks();
    let heldFinalResult: Record<string, unknown> | undefined;
    let backgroundSettled = false;
    let backgroundSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearBackgroundSettle = () => {
      if (backgroundSettleTimer) {
        clearTimeout(backgroundSettleTimer);
        backgroundSettleTimer = undefined;
      }
    };
    // The SDK restores cost-state into its cumulative query ledger. Recover that
    // exact pre-query baseline, never infer it from the first resumed result.
    const baseline = c.sessionId ? claudeResumeUsage(c.sessionId, this.options.env, cwd) : null;
    let usageBaselineUnknown = Boolean(c.sessionId) && !baseline;
    let nativeSession: string | undefined;
    const privateInputs = new Set<string>();
    let terminalError: HarnessErrorCode | undefined;
    let rejectedLimit: { resetsAt?: string } | undefined;
    const rateLimitWait = new ModelRateLimitWait();
    const messages = new ClaudeMessages((event) => c.emit(event));
    const inputs: SDKUserMessage[] = [];
    const push = (text: string) => {
      latest = crypto.randomUUID();
      latestConsumed = false;
      latestQueued = false;
      if (/^\/usage(?:\s|$)/.test(text.trim())) privateInputs.add(latest);
      privateUsage = privateInputs.size > 0;
      inputs.push({
        type: "user",
        uuid: latest,
        priority: "now",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
      });
      wake?.();
    };
    push(c.request.text);
    const stream = async function* () {
      while (!closed) {
        const item = inputs.shift();
        if (item) yield item;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    };
    let child: ReturnType<ChildOwner["spawn"]> | undefined;
    const config = c.mcp ? new PrivateMcpFile(this.options.env, c.mcp.servers) : undefined;
    if (config) this.configs.add(config);
    let quotaProxy: ClaudeQuotaProxy | undefined;
    if (this.options.env.CLAUDE_CODE_OAUTH_TOKEN && !this.options.env.ANTHROPIC_BASE_URL) {
      try {
        quotaProxy = startClaudeQuotaProxy({
          onRateLimit: (rate_limit_info) => {
            c.emit({ kind: "other", type: "rate_limit_event", data: { rate_limit_info } });
          },
        });
        this.proxies.add(quotaProxy);
      } catch {
        quotaProxy = undefined;
      }
    }
    const turnEnv = quotaProxy
      ? {
          ...this.options.env,
          ANTHROPIC_BASE_URL: quotaProxy.url,
          _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1",
        }
      : this.options.env;
    let stderrText = "",
      stderrBytes = 0,
      stderrOverflow = false;
    const options: Options = {
      cwd,
      pathToClaudeCodeExecutable: this.options.executable,
      spawnClaudeCodeProcess: (options) => {
        child = this.children.spawn(options.command, options.args, {
          cwd,
          env: turnEnv,
          signal: options.signal,
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (text: string) => {
          if (stderrOverflow) return;
          stderrBytes += Buffer.byteLength(text);
          if (stderrBytes > 65536) {
            stderrOverflow = true;
            stderrText = "";
          } else stderrText += text;
        });
        return child;
      },
      env: turnEnv,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      strictMcpConfig: true,
      settingSources: [],
      persistSession: true,
      settingsDelivery: "initialize",
      ...(c.request.fast ? { settings: { fastMode: true } } : {}),
      model,
      effort: effort as NonNullable<Options["effort"]>,
      ...(c.sessionId ? { resume: c.sessionId } : {}),
      ...(config ? { extraArgs: { "mcp-config": config.path } } : {}),
    };
    let q: ReturnType<typeof query>;
    try {
      q = query({ prompt: stream(), options });
    } catch (error) {
      if (quotaProxy) {
        try {
          quotaProxy.close();
        } finally {
          this.proxies.delete(quotaProxy);
        }
      }
      if (config) {
        try {
          config.close();
        } finally {
          this.configs.delete(config);
        }
      }
      throw error;
    }
    this.queries.add(q);
    const armBackgroundSettle = () => {
      clearBackgroundSettle();
      backgroundSettleTimer = setTimeout(() => {
        backgroundSettleTimer = undefined;
        if (interrupted || !heldFinalResult || backgroundTasks.hasActive) return;
        backgroundSettled = true;
        closed = true;
        wake?.();
        q.close();
      }, this.options.backgroundSettleMs ?? DEFAULT_BACKGROUND_SETTLE_MS);
    };
    const interrupt = async () => {
      interrupted = true;
      clearBackgroundSettle();
      heldFinalResult = undefined;
      rateLimitWait.cancel();
      try {
        await bounded(q.interrupt(), 5000);
      } finally {
        q.close();
      }
    };
    const abort = () => {
      void interrupt().catch(() => {});
    };
    c.signal.addEventListener("abort", abort, { once: true });
    const done = (async () => {
      try {
        for await (const event of q) {
          if (
            (event as { type?: unknown }).type === "command_lifecycle" &&
            (event as { command_uuid?: unknown }).command_uuid === latest
          ) {
            const state = (event as { state?: unknown }).state;
            if (state === "queued") latestQueued = true;
            else if (state === "completed" || state === "cancelled") latestQueued = false;
          }
          backgroundTasks.observe(event);
          if (heldFinalResult && event.type !== "result") {
            if (backgroundTasks.hasActive) {
              clearBackgroundSettle();
            } else if (isMainThreadTurnActivity(event)) {
              clearBackgroundSettle();
              heldFinalResult = undefined;
            } else if (!backgroundSettleTimer) {
              armBackgroundSettle();
            }
          }
          if ("session_id" in event) {
            if (
              !event.session_id ||
              (c.sessionId && c.sessionId !== event.session_id) ||
              (nativeSession !== undefined && nativeSession !== event.session_id)
            )
              usageBaselineUnknown = true;
            nativeSession = event.session_id;
            c.session(event.session_id);
          }
          if (event.type === "system" && event.subtype === "api_retry") {
            if (event.error_status === 429 || event.error_status === 529)
              rateLimitWait.observe(c, event.retry_delay_ms);
          } else if (event.type === "rate_limit_event") {
            c.emit({
              kind: "other",
              type: "rate_limit_event",
              data: { rate_limit_info: event.rate_limit_info },
            });
            if (event.rate_limit_info?.status === "rejected" && event.rate_limit_info.isUsingOverage !== true) {
              const resetsAt = claudeRateLimitResetsAt(event.rate_limit_info.resetsAt);
              const shouldUpdate =
                !rejectedLimit ||
                (resetsAt !== undefined &&
                  (!rejectedLimit.resetsAt || Date.parse(resetsAt) > Date.parse(rejectedLimit.resetsAt)));
              if (shouldUpdate) {
                rejectedLimit = resetsAt ? { resetsAt } : {};
                c.emit({
                  kind: "other",
                  type: "usage_limit",
                  data: { code: "usage_limit_exceeded", ...(resetsAt ? { resetsAt } : {}) },
                });
              }
            }
          } else if (event.type === "stream_event") {
            if (privateUsage) continue;
            messages.stream(event);
          } else if (event.type === "assistant") {
            // /usage is a local native command; preserve its experimental structured report
            // without conflating session API cost with subscription allowance.
            if (event.usage_report) {
              c.emit({ kind: "other", type: "usage_report", data: event.usage_report });
              // Rendered /usage text is equally account-private.
              continue;
            }
            terminalError = event.error ? nativeHarnessError({ code: event.error }, "assistant").code : undefined;
            if (!event.error && !privateUsage) rejectedLimit = undefined;
            if (privateUsage) continue;
            messages.complete(event);
          } else if (event.type === "user") {
            if (privateUsage) continue;
            const content = event.message.content;
            if (Array.isArray(content))
              for (const block of content)
                if (block.type === "tool_result")
                  c.emit({
                    kind: "message",
                    responseKind: "tool_result",
                    ...(event.parent_tool_use_id ? { parentToolUseId: event.parent_tool_use_id } : {}),
                    text: "",
                    partial: false,
                    tools: [
                      {
                        id: block.tool_use_id,
                        name: "tool_result",
                        result: { output: block.content, isError: block.is_error ?? false },
                      },
                    ],
                  });
          } else if (event.type === "result") {
            clearBackgroundSettle();
            heldFinalResult = undefined;
            if (event.subtype === "success" && !event.is_error) {
              terminalError = undefined;
              rejectedLimit = undefined;
            }
            const consumed = event.user_message_uuids ?? (event.user_message_uuid ? [event.user_message_uuid] : []);
            if (consumed.includes(latest)) {
              latestConsumed = true;
              latestQueued = false;
              awaitingSteeredAck = false;
            }
            const nonHumanOrigin = isNonHumanResultOrigin((event as { origin?: unknown }).origin);
            const queuedTurns =
              typeof (event as { queued_turn_count?: unknown }).queued_turn_count === "number" &&
              (event as { queued_turn_count: number }).queued_turn_count > 0;
            const pendingUserInput =
              !interrupted &&
              !latestConsumed &&
              (awaitingSteeredAck || latestQueued || consumed.length > 0 || nonHumanOrigin);
            const waitingForBackground =
              !interrupted &&
              !pendingUserInput &&
              terminalError === undefined &&
              event.subtype === "success" &&
              !event.is_error &&
              (backgroundTasks.hasActive || queuedTurns);
            const intermediate = pendingUserInput || waitingForBackground;
            const measured =
              baseline && !usageBaselineUnknown && !privateUsage
                ? claudeUsageDelta(event.modelUsage, event.total_cost_usd, baseline)
                : null;
            if (baseline && !privateUsage && !measured) usageBaselineUnknown = true;
            const finalResultData = privateUsage
              ? { subtype: event.subtype, is_error: event.is_error }
              : {
                  ...event,
                  ...(measured ?? {}),
                  ...(usageBaselineUnknown
                    ? {
                        // Preserve model identity/metadata, but never substitute the main-loop-only `usage`.
                        modelUsage: Object.fromEntries(
                          Object.entries(event.modelUsage ?? {}).map(([model, usage]) => [
                            model,
                            {
                              ...usage,
                              inputTokens: null,
                              outputTokens: null,
                              cacheReadInputTokens: null,
                              cacheCreationInputTokens: null,
                              thinkingTokens: null,
                              reasoningTokens: null,
                              cacheCreationEphemeral5mInputTokens: null,
                              cacheCreationEphemeral1hInputTokens: null,
                              costUSD: null,
                              webSearchRequests: null,
                            },
                          ]),
                        ),
                        total_cost_usd: null,
                        usageAccounting: { reason: c.sessionId ? "resumed_baseline_unverified" : "session_reset" },
                      }
                    : {}),
                };
            c.emit({
              kind: "other",
              type: "result",
              data: privateUsage
                ? finalResultData
                : intermediate
                  ? {
                      ...event,
                      ...(measured ?? {}),
                      // Do not publish measured shares before the final native turn of this prompt.
                      // A later reset may omit earlier model IDs entirely.
                      modelUsage: {},
                      total_cost_usd: null,
                      usageAccounting: { reason: "intermediate_result" },
                    }
                  : finalResultData,
            });

            for (const id of consumed) privateInputs.delete(id);
            privateUsage = privateInputs.size > 0;
            if (
              !interrupted &&
              awaitingSteeredAck &&
              !consumed.length &&
              !queuedTurns &&
              !latestQueued &&
              !nonHumanOrigin
            )
              throw new HarnessError("invalid_harness_protocol");
            if (pendingUserInput) continue;
            if (waitingForBackground) {
              heldFinalResult = finalResultData;
              if (!backgroundTasks.hasActive) armBackgroundSettle();
              continue;
            }
            if (terminalError === "rate_limited" && !interrupted) {
              if (
                rejectedLimit?.resetsAt &&
                Date.parse(rejectedLimit.resetsAt) - Date.now() > PLAN_LIMIT_RETRY_CUTOFF_MS
              )
                throw new HarnessError("usage_limit_exceeded");
              // An assistant error alone is not terminal: the native CLI may still retry it.
              // Only resume after its result, retaining the same session and queued steering.
              await rateLimitWait.wait(c);
              if (interrupted) return "interrupted" as const;
              terminalError = undefined;
              rejectedLimit = undefined;
              push("Continue from where the model provider request was rate limited. Do not repeat completed work.");
              continue;
            }
            if (terminalError) throw new HarnessError(terminalError);
            if (interrupted) return "interrupted" as const;
            if (event.subtype !== "success" || event.is_error) {
              // A failed result can carry the output-limit cause only on its own closed
              // fields, with no preceding assistant error frame. Classify those here
              // instead of collapsing them into the generic configuration failure.
              const failed = event as { stop_reason?: unknown; errors?: unknown };
              throw new HarnessError(claudeResultFailureCode(failed.stop_reason, failed.errors));
            }
            return "finished" as const;
          } else c.emit({ kind: "other", type: event.type, data: event, rawDiagnostic: true });
        }
        if (interrupted) return "interrupted" as const;
        if (backgroundSettled && heldFinalResult) {
          c.emit({ kind: "other", type: "result", data: heldFinalResult });
          return "finished" as const;
        }
        throw Error("claude_stream_closed_without_result");
      } catch (error) {
        if (interrupted || c.signal.aborted) return "interrupted" as const;
        if (backgroundSettled && heldFinalResult) {
          c.emit({ kind: "other", type: "result", data: heldFinalResult });
          return "finished" as const;
        }
        throw error instanceof HarnessError ? error : nativeHarnessError(error, "session/prompt");
      } finally {
        clearBackgroundSettle();
        closed = true;
        wake?.();
        try {
          q.close();
          this.queries.delete(q);
          if (child) await this.children.release(child);
        } finally {
          if (quotaProxy) {
            try {
              quotaProxy.close();
            } finally {
              this.proxies.delete(quotaProxy);
            }
          }
          if (config) {
            try {
              config.close();
            } finally {
              this.configs.delete(config);
            }
          }
          c.signal.removeEventListener("abort", abort);
          if (stderrOverflow || stderrText)
            c.emit({
              kind: "other",
              type: "harness_stderr",
              data: stderrOverflow ? { truncated: true } : { text: stderrText },
            });
        }
      }
    })();
    return {
      done,
      interrupt,
      steer: async (text) => {
        // Definite pre-side-effect refusal: the stream is closed, so nothing was steered.
        if (closed) throw new RequestRefused("no_running_turn");
        clearBackgroundSettle();
        heldFinalResult = undefined;
        awaitingSteeredAck = true;
        push(text);
      },
    };
  }
  async close() {
    for (const q of this.queries) q.close();
    try {
      await this.children.close();
    } finally {
      for (const proxy of this.proxies) {
        proxy.close();
        this.proxies.delete(proxy);
      }
      for (const config of this.configs) {
        config.close();
        this.configs.delete(config);
      }
    }
  }
}

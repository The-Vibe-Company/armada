import { writeFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { AcpDriver } from "./acp.ts";
import { ChildOwner } from "./children.ts";
import { validateHarnessCwd } from "./cwd.ts";
import { HarnessError, RequestRefused } from "./errors.ts";
import { ModelRateLimitWait } from "./model-rate-limit.ts";
import {
  exportedModelThrottle,
  exportedReasoningOnly,
  exportedToolProofs,
  exportedTurnUsage,
  isOpenCodeRecord as record,
} from "./opencode-export-observations.ts";
import { createOpenCodeRetryObserver } from "./opencode-retry-events.ts";
import type { Driver, DriverContext, DriverResumeContext, Turn } from "./protocol.ts";

const MAX_STDERR_BYTES = 4096;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_DIAGNOSTIC_PREVIEW_BYTES = 256;
const MAX_DIAGNOSTIC_SCAN_CHARS = 8192;

function boundUtf8(text: string, maxBytes: number) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

function sanitizeTokensForImport(tokens: unknown) {
  if (!record(tokens) || !Object.hasOwn(tokens, "total")) return tokens;
  if (typeof tokens.total === "number" && Number.isFinite(tokens.total)) return tokens;
  const { total: _, ...rest } = tokens;
  return rest;
}

function sanitizeExportForImport(saved: Record<string, unknown>) {
  if (!Array.isArray(saved.messages)) return saved;
  return {
    ...saved,
    messages: saved.messages.map((message: unknown) => {
      if (!record(message)) return message;
      let next = message;
      if (record(message.info) && Object.hasOwn(message.info, "tokens")) {
        const tokens = sanitizeTokensForImport(message.info.tokens);
        if (tokens !== message.info.tokens) next = { ...next, info: { ...message.info, tokens } };
      }
      if (Array.isArray(message.parts)) {
        let changed = false;
        const parts = message.parts.map((part: unknown) => {
          if (!record(part) || !Object.hasOwn(part, "tokens")) return part;
          const tokens = sanitizeTokensForImport(part.tokens);
          if (tokens === part.tokens) return part;
          changed = true;
          return { ...part, tokens };
        });
        if (changed) next = { ...next, parts };
      }
      return next;
    }),
  };
}

/** Preserve native sessions as sanitized vendor JSON exports, never the SQLite database/auth/cache. */
export class OpenCodeDriver implements Driver {
  private acp: AcpDriver;
  private children = new ChildOwner();
  private nativeDrivers = new Set<AcpDriver>();
  constructor(
    private options: {
      executable: string;
      root: string;
      cwd: string;
      env: Record<string, string>;
      redact(text: string): string;
      redactToolText?(text: string): string;
      createRetryObserver?: typeof createOpenCodeRetryObserver;
      maxStdoutBytes?: number;
    },
  ) {
    this.acp = new AcpDriver({ ...options, args: ["acp"] });
  }
  configureReadableVariables(variables: Record<string, string>) {
    this.acp.configureReadableVariables(variables);
  }
  private get maxStdoutBytes() {
    return this.options.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  }
  private redactDiagnostic(text: string) {
    return (this.options.redactToolText ?? this.options.redact)(text);
  }
  private boundedDiagnosticPreview(text: string) {
    const sample = text.length > MAX_DIAGNOSTIC_SCAN_CHARS ? text.slice(0, MAX_DIAGNOSTIC_SCAN_CHARS) : text;
    return boundUtf8(this.redactDiagnostic(sample), MAX_DIAGNOSTIC_PREVIEW_BYTES);
  }
  private emitProtocolDiagnostic(
    emit: DriverContext["emit"] | undefined,
    data: { command: string; stage: string; stdoutBytes: number } & Record<string, unknown>,
  ) {
    emit?.({ kind: "other", type: "harness_diagnostic", data: { harness: "opencode", ...data } });
  }
  private emitExportShapeDiagnostic(
    emit: DriverContext["emit"] | undefined,
    command: "export" | "import",
    stdoutBytes: number,
    saved: unknown,
    expectedId: string,
  ) {
    const savedRecord = record(saved) ? saved : undefined;
    const savedInfo = savedRecord && record(savedRecord.info) ? savedRecord.info : undefined;
    this.emitProtocolDiagnostic(emit, {
      command,
      stage: "export_shape",
      stdoutBytes,
      savedType: Array.isArray(saved) ? "array" : saved === null ? "null" : typeof saved,
      hasInfo: savedInfo !== undefined,
      infoIdMatches: savedInfo !== undefined && savedInfo.id === expectedId,
      infoIdType: savedInfo !== undefined ? typeof savedInfo.id : "missing",
      hasMessages: savedRecord !== undefined && Array.isArray(savedRecord.messages),
      messageCount:
        savedRecord !== undefined && Array.isArray(savedRecord.messages) ? savedRecord.messages.length : null,
    });
  }
  private path(id: string, emit?: DriverContext["emit"], command = "export") {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(id)) {
      this.emitProtocolDiagnostic(emit, {
        command,
        stage: "session_id",
        stdoutBytes: 0,
        reason: "invalid_format",
        sessionIdLength: id.length,
        preview: this.boundedDiagnosticPreview(id),
      });
      throw new HarnessError("invalid_harness_protocol");
    }
    return join(this.options.root, "sessions", `${id}.json`);
  }
  private readBoundedStderr(stderr: NodeJS.ReadableStream) {
    return (async () => {
      let text = "";
      let bytes = 0;
      let truncated = false;
      stderr.setEncoding("utf8");
      for await (const chunk of stderr) {
        if (truncated) continue;
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_STDERR_BYTES) {
          truncated = true;
          text = "";
        } else text += chunk;
      }
      return { text, truncated };
    })().catch(() => ({ text: "", truncated: true }));
  }
  private failCommand(
    args: string[],
    exitCode: number | null,
    stderr: { text: string; truncated: boolean },
    emit?: DriverContext["emit"],
  ): never {
    if (emit && (stderr.truncated || stderr.text || exitCode !== null)) {
      const redacted = stderr.truncated || !stderr.text ? "" : this.redactDiagnostic(stderr.text);
      const data = stderr.truncated
        ? { command: args[0], exitCode, truncated: true }
        : { command: args[0], exitCode, ...(redacted ? { text: redacted } : {}), truncated: false };
      emit({ kind: "other", type: "harness_stderr", data });
    }
    throw new HarnessError("harness_failed");
  }
  private async command(args: string[], cwd: string, emit?: DriverContext["emit"]) {
    const child = this.children.spawn(this.options.executable, args, {
      cwd,
      env: this.options.env,
    });
    const readStderr = this.readBoundedStderr(child.stderr);
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", resolve);
      child.once("error", () => resolve(null));
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      child.stdin.end();
      const parts: Buffer[] = [];
      let size = 0;
      const limitBytes = this.maxStdoutBytes;
      for await (const chunk of child.stdout) {
        size += chunk.length;
        if (size > limitBytes) {
          this.emitProtocolDiagnostic(emit, {
            command: args[0] ?? "unknown",
            stage: "stdout_limit",
            stdoutBytes: size,
            limitBytes,
          });
          throw new HarnessError("invalid_harness_protocol");
        }
        parts.push(Buffer.from(chunk));
      }
      const exitCode = await exited;
      const stderr = await readStderr;
      if (exitCode !== 0) this.failCommand(args, exitCode, stderr, emit);
      return Buffer.concat(parts).toString("utf8");
    } finally {
      clearTimeout(timer);
      await this.children.release(child);
      await readStderr;
    }
  }
  private async exportCommand(args: string[], cwd: string, emit?: DriverContext["emit"]) {
    const sessionsDir = join(this.options.root, "sessions");
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    const outPath = join(sessionsDir, `.export-${crypto.randomUUID()}.tmp`);
    let child: ReturnType<ChildOwner["spawnWithStdoutFd"]> | undefined;
    let readStderr: Promise<{ text: string; truncated: boolean }> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sizeGuard: ReturnType<typeof setInterval> | undefined;
    try {
      const handle = await open(outPath, "wx", 0o600);
      try {
        child = this.children.spawnWithStdoutFd(
          this.options.executable,
          args,
          { cwd, env: this.options.env },
          handle.fd,
        );
      } finally {
        await handle.close();
      }
      readStderr = this.readBoundedStderr(child.stderr);
      const exited = new Promise<number | null>((resolve) => {
        child!.once("exit", resolve);
        child!.once("error", () => resolve(null));
      });
      const limitBytes = this.maxStdoutBytes;
      let exceededBytes: number | null = null;
      timer = setTimeout(() => child?.kill("SIGKILL"), 30_000);
      sizeGuard = setInterval(() => {
        void lstat(outPath)
          .then((info) => {
            if (info.size > limitBytes) {
              exceededBytes = info.size;
              child?.kill("SIGKILL");
            }
          })
          .catch(() => {});
      }, 100);
      child.stdin.end();
      const exitCode = await exited;
      clearInterval(sizeGuard);
      sizeGuard = undefined;
      await this.children.release(child);
      const stderr = await readStderr;
      const info = await lstat(outPath);
      if (exceededBytes !== null || info.size > limitBytes) {
        this.emitProtocolDiagnostic(emit, {
          command: args[0] ?? "unknown",
          stage: "stdout_limit",
          stdoutBytes: Math.max(exceededBytes ?? 0, info.size),
          limitBytes,
        });
        throw new HarnessError("invalid_harness_protocol");
      }
      if (exitCode !== 0) this.failCommand(args, exitCode, stderr, emit);
      return await readFile(outPath, "utf8");
    } finally {
      if (timer) clearTimeout(timer);
      if (sizeGuard) clearInterval(sizeGuard);
      if (child) await this.children.release(child);
      if (readStderr) await readStderr;
      await rm(outPath, { force: true });
    }
  }
  private async restore(id: string, cwd: string, emit?: DriverContext["emit"]) {
    const path = this.path(id, emit, "import");
    const pending = await lstat(`${path}.pending`).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (pending) {
      this.emitProtocolDiagnostic(emit, { command: "import", stage: "restore_pending", stdoutBytes: 0 });
      throw new HarnessError("invalid_harness_protocol");
    }
    const info = await lstat(path);
    const limitBytes = this.maxStdoutBytes;
    if (!info.isFile() || info.isSymbolicLink() || info.size > limitBytes) {
      this.emitProtocolDiagnostic(emit, {
        command: "import",
        stage: "restore_file",
        stdoutBytes: info.size,
        limitBytes,
        isFile: info.isFile(),
        isSymbolicLink: info.isSymbolicLink(),
      });
      throw new HarnessError("invalid_harness_protocol");
    }
    const raw = await readFile(path, "utf8");
    const stdoutBytes = Buffer.byteLength(raw, "utf8");
    let saved: unknown;
    try {
      saved = JSON.parse(raw);
    } catch (error) {
      this.emitProtocolDiagnostic(emit, {
        command: "import",
        stage: "json_parse",
        stdoutBytes,
        preview: this.boundedDiagnosticPreview(raw),
        error: this.boundedDiagnosticPreview(error instanceof Error ? error.message : String(error)),
      });
      throw new HarnessError("invalid_harness_protocol");
    }
    if (!record(saved) || !record(saved.info) || saved.info.id !== id || !Array.isArray(saved.messages)) {
      this.emitExportShapeDiagnostic(emit, "import", stdoutBytes, saved, id);
      throw new HarnessError("invalid_harness_protocol");
    }
    await this.command(["import", path], cwd, emit);
    return new Set<string>(
      saved.messages.flatMap((message: unknown) =>
        record(message) && record(message.info) && typeof message.info.id === "string" ? [message.info.id] : [],
      ),
    );
  }
  private async exportSession(id: string, cwd: string, emit?: DriverContext["emit"]) {
    const raw = await this.exportCommand(["export", id], cwd, emit);
    const stdoutBytes = Buffer.byteLength(raw, "utf8");
    let saved: unknown;
    try {
      saved = JSON.parse(raw);
    } catch (error) {
      this.emitProtocolDiagnostic(emit, {
        command: "export",
        stage: "json_parse",
        stdoutBytes,
        preview: this.boundedDiagnosticPreview(raw),
        error: this.boundedDiagnosticPreview(error instanceof Error ? error.message : String(error)),
      });
      throw new HarnessError("invalid_harness_protocol");
    }
    if (!record(saved) || !record(saved.info) || saved.info.id !== id || !Array.isArray(saved.messages)) {
      this.emitExportShapeDiagnostic(emit, "export", stdoutBytes, saved, id);
      throw new HarnessError("invalid_harness_protocol");
    }
    return { saved, stdoutBytes };
  }
  private async persistSession(
    id: string,
    cwd: string,
    saved: Record<string, unknown>,
    emit?: DriverContext["emit"],
    stdoutBytes = 0,
  ) {
    let taskPartCount = 0;
    if (Array.isArray(saved.messages)) {
      for (const message of saved.messages) {
        if (!record(message) || !Array.isArray(message.parts)) continue;
        for (const part of message.parts) {
          if (
            record(part) &&
            part.type === "tool" &&
            part.tool === "task" &&
            record(part.state) &&
            record(part.state.metadata) &&
            typeof part.state.metadata.sessionId === "string"
          )
            taskPartCount++;
        }
      }
    }
    if (taskPartCount > 0) {
      this.emitProtocolDiagnostic(emit, {
        command: "export",
        stage: "task_tool_guard",
        stdoutBytes,
        messageCount: Array.isArray(saved.messages) ? saved.messages.length : 0,
        taskPartCount,
      });
      throw new HarnessError("invalid_harness_protocol");
    }
    const path = this.path(id, emit, "import");
    await mkdir(join(this.options.root, "sessions"), { recursive: true, mode: 0o700 });
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      const importable = sanitizeExportForImport(saved);
      const file = await open(temp, "wx", 0o600);
      try {
        await file.writeFile(this.options.redact(JSON.stringify(importable)));
        await file.sync();
      } finally {
        await file.close();
      }
      // Verify that redaction preserved the pinned vendor's import schema before acknowledging continuity.
      await this.command(["import", temp], cwd, emit);
      await rename(temp, path);
      await rm(`${path}.pending`, { force: true });
    } finally {
      await rm(temp, { force: true });
    }
  }
  async resumeSession(c: DriverResumeContext): Promise<{ sessionId: string }> {
    const cwd = validateHarnessCwd(c.request.cwd ?? this.options.cwd);
    // Definite refusal before any native work starts: replaying the same request ID is safe.
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(c.sessionId)) throw new RequestRefused("invalid_harness_protocol");
    await this.restore(c.sessionId, cwd);
    return this.acp.resumeSession(c);
  }
  start(c: DriverContext): Turn {
    let native: Turn | undefined;
    let sessionId = c.sessionId;
    let interrupted = false;
    let waiting = false;
    let visibleOutput = false;
    const emit: DriverContext["emit"] = (event) => {
      if (event.kind === "other" && event.type === "armada/turnUsage") return;
      if (event.kind === "message" && (event.text.trim() || event.tools.length)) visibleOutput = true;
      c.emit(event);
    };
    const steers: string[] = [];
    const rateLimitWait = new ModelRateLimitWait();
    const startNative = async (context: DriverContext) => {
      const observer = await (this.options.createRetryObserver ?? createOpenCodeRetryObserver)(
        { ...context, request: { ...context.request, cwd: context.request.cwd ?? this.options.cwd } },
        rateLimitWait,
      );
      const driver = new AcpDriver({
        ...this.options,
        args: observer.args,
        env: { ...this.options.env, ...observer.env },
        observation: observer.observation,
      });
      this.nativeDrivers.add(driver);
      try {
        const turn = driver.start(context);
        return {
          ...turn,
          done: turn.done.finally(async () => {
            try {
              await driver.close();
            } finally {
              this.nativeDrivers.delete(driver);
            }
          }),
        };
      } catch (error) {
        try {
          await observer.observation.close();
        } finally {
          try {
            await driver.close();
          } finally {
            this.nativeDrivers.delete(driver);
          }
        }
        throw error;
      }
    };
    const ready = (async () => {
      const cwd = validateHarnessCwd(c.request.cwd ?? this.options.cwd);
      const baseline = sessionId ? await this.restore(sessionId, cwd, c.emit) : new Set<string>();
      c.signal.throwIfAborted();
      await mkdir(join(this.options.root, "sessions"), { recursive: true, mode: 0o700 });
      native = await startNative({
        ...c,
        emit,
        session: (id) => {
          const path = this.path(id, c.emit, "acp");
          writeFileSync(`${path}.pending`, "", { mode: 0o600, flag: "wx" });
          sessionId = id;
          c.session(id);
        },
      });
      return { turn: native, cwd, baseline };
    })();
    return {
      done: (async () => {
        const { turn, cwd, baseline } = await ready;
        let active = turn;
        const throttleBaseline = new Set(baseline);
        for (;;) {
          const result = await active.done.then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          let throttle: { retryAfter?: string } | undefined;
          let reasoningOnly = false;
          if (sessionId) {
            let exported: Record<string, unknown> | null = null;
            try {
              const exportResult = await this.exportSession(sessionId, cwd, c.emit);
              exported = exportResult.saved;
              await this.persistSession(sessionId, cwd, exported, c.emit, exportResult.stdoutBytes);
              if (!result.ok && !interrupted) throttle = exportedModelThrottle(exported, throttleBaseline);
              // A retry's init/auth/transport failure may export no new assistant at all.
              // Never mistake the preceding attempt's throttle for fresh evidence.
              if (Array.isArray(exported.messages))
                for (const message of exported.messages)
                  if (record(message) && record(message.info) && typeof message.info.id === "string")
                    throttleBaseline.add(message.info.id);
              if (!throttle) {
                for (const proof of exportedToolProofs(exported, baseline, c.mcp))
                  c.emit({ kind: "other", type: proof.type, data: proof.data });
                const usage = exportedTurnUsage(exported, baseline);
                reasoningOnly =
                  result.ok &&
                  result.value === "finished" &&
                  !visibleOutput &&
                  exportedReasoningOnly(exported, baseline, usage);
                c.emit({ kind: "other", type: "armada/turnUsage", data: usage });
              }
            } catch (error) {
              c.emit({ kind: "other", type: "armada/turnUsage", data: exportedTurnUsage(exported, baseline) });
              throw error;
            }
          }
          if (interrupted || c.signal.aborted) return "interrupted" as const;
          if (throttle && sessionId) {
            waiting = true;
            try {
              await rateLimitWait.wait(c, throttle.retryAfter);
            } catch (error) {
              if (interrupted || c.signal.aborted) return "interrupted" as const;
              throw error;
            } finally {
              waiting = false;
            }
            if (interrupted || c.signal.aborted) return "interrupted" as const;
            // The export has cleared the pending marker; ACP loads the same native conversation.
            native = await startNative({
              ...c,
              sessionId,
              request: {
                ...c.request,
                text: [
                  "Continue from where the model provider request was rate limited. Do not repeat completed work.",
                  ...steers.splice(0),
                ].join("\n"),
              },
              emit,
              session: (id) => {
                if (id !== sessionId) {
                  this.emitProtocolDiagnostic(c.emit, {
                    command: "acp",
                    stage: "session_id",
                    stdoutBytes: 0,
                    reason: "mismatch",
                  });
                  throw new HarnessError("invalid_harness_protocol");
                }
                writeFileSync(`${this.path(id, c.emit, "acp")}.pending`, "", { mode: 0o600, flag: "wx" });
                c.session(id);
              },
            });
            active = native;
            continue;
          }
          if (!result.ok) throw result.error;
          if (reasoningOnly) throw new HarnessError("reasoning_only");
          return result.value;
        }
      })(),
      interrupt: async () => {
        interrupted = true;
        rateLimitWait.cancel();
        await ready;
        if (!waiting) await native?.interrupt();
      },
      steer: async (text) => {
        await ready;
        if (waiting) {
          steers.push(text);
          return;
        }
        await native?.steer(text);
      },
    };
  }
  async close() {
    await this.acp.close();
    await Promise.all([...this.nativeDrivers].map((driver) => driver.close()));
    await this.children.close();
  }
}

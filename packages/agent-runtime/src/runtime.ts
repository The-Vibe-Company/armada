import { timingSafeEqual } from "node:crypto";
import type { ExecRequest, ExecResult, Harness } from "@armada/core";
import { HARNESSES, validOutputChunk } from "@armada/core";
import { ChildOwner } from "./children.ts";
import { captureCommandOutput, commandOutputLimit } from "./command-output.ts";
import { validateHarnessCwd } from "./cwd.ts";
import { validateDurableActorEvent } from "./durable-actor-driver.ts";
import { HarnessError, RequestRefused } from "./errors.ts";
import { execCredentialValues, validateExecEnvironment, validateExecReadables } from "./exec-env.ts";
import { readGitWork } from "./git-work.ts";
import { githubRuntimeEnvironment } from "./github-tools.ts";
import { checkpointIdentityKey } from "./identity.ts";
import type { Journal } from "./journal.ts";
import { mcpSecretValues, validateMcpConfiguration } from "./mcp.ts";
import { recordMcpRevision } from "./mcp-revisions.ts";
import { withNativeAuthPublication } from "./native-auth-publication.ts";
import { NativeEpoch } from "./native-epoch.ts";
import { observeRuntime } from "./observation.ts";
import { readOutputDirectory, readOutputPart } from "./outputs.ts";
import { groupState, journalGroupState, type ProcessIdentity, processIdentity } from "./processes.ts";
import {
  AUTH_HEADER,
  type ConfigureMcpResult,
  type Driver,
  type ExtendCommandAuthorityResult,
  type Grant,
  type IngestClient,
  type McpConfiguration,
  type RunnerExecutionOptions,
  type RunnerRequest,
  type StoredPrompt,
  type Turn,
} from "./protocol.ts";
import { ReadableConfigurations } from "./readable-configurations.ts";
import { readRuntimeJson } from "./request-framing.ts";
import { type EventSelection, executeWithReceipt } from "./request-receipts.ts";
import { sampleVmResources } from "./resource-sampler.ts";
import { installRuntimeSkills, skillInstallResult } from "./skills.ts";
import {
  createRepositoryTiming,
  executeWorkspace,
  type RepositoryTiming,
  validateWorkspaceExec,
} from "./workspace-exec.ts";

function driverFailureReason(error: unknown, fallback: string) {
  if (error instanceof HarnessError) return error.reason;
  return error instanceof RequestRefused ? error.message : fallback;
}

export class Runner {
  private execChildren = new ChildOwner();
  private execReleases = new Set<Promise<void>>();
  private closing = false;
  private outboxWindow: { timer: ReturnType<typeof setTimeout>; firstSequence: number } | undefined;
  private delivering = false;
  private outboxRetry: ReturnType<typeof setInterval> | undefined;
  private shutdown: Promise<void> | undefined;
  private requests = new Set<Promise<Response>>();
  private active = new Map<
    string,
    { turn: Turn; done: Promise<void>; controller: AbortController; prompt: StoredPrompt; terminal: boolean }
  >();
  private barrier = false;
  private installingSkills = false;
  private preparingWorkspace = false;
  private mcp: McpConfiguration | undefined;
  private nativeEpoch: NativeEpoch;
  private execEnvironment: Readonly<Record<string, string>>;
  private workspaceEnvironment: Readonly<Record<string, string>>;
  private credentialFreeBuilder: boolean;
  private exclusiveNativeAuth = false;
  private publishNativeAuth: (() => Promise<void>) | undefined;
  private refreshNativeSecrets: (() => void) | undefined;
  private commands = new Set<Promise<unknown>>();
  private resumingNative = false;
  private readonly readableConfigurations: ReadableConfigurations;
  private configureGitHub: RunnerExecutionOptions["configureGitHub"];
  constructor(
    readonly journal: Journal,
    readonly grant: Grant,
    readonly drivers: Partial<Record<Harness, Driver>>,
    private ingest?: IngestClient,
    mcp?: McpConfiguration,
    private stripTransientAuth?: () => Promise<void>,
    private readonly execution: RunnerExecutionOptions = {},
  ) {
    if (
      !grant.token ||
      grant.token.length < 16 ||
      !grant.sandboxId ||
      !grant.generation ||
      !Number.isFinite(grant.expiresAt)
    )
      throw Error("invalid_runner_grant");
    if (execution.credentialFreeBuilder !== undefined && typeof execution.credentialFreeBuilder !== "boolean")
      throw Error("invalid_exec_environment");
    this.credentialFreeBuilder = execution.credentialFreeBuilder ?? false;
    this.readableConfigurations = new ReadableConfigurations(drivers, journal);
    this.configureGitHub = execution.configureGitHub;
    this.refreshNativeSecrets = execution.refreshNativeSecrets;
    this.publishNativeAuth = execution.publishNativeAuth;
    this.exclusiveNativeAuth = execution.exclusiveNativeAuth ?? false;
    const execEnv = validateExecEnvironment(execution.execEnv, this.credentialFreeBuilder);
    const workspaceReadables = validateExecReadables(execution.readableVariables, this.credentialFreeBuilder);
    journal.registerSecrets(execCredentialValues(execEnv));
    this.execEnvironment = Object.freeze({
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      ...execEnv,
      ...(execution.ghConfigDir ? { GH_CONFIG_DIR: execution.ghConfigDir } : {}),
      ...(execution.githubToolsRoot
        ? githubRuntimeEnvironment({ PATH: execEnv.PATH ?? process.env.PATH }, execution.githubToolsRoot)
        : {}),
    });
    this.workspaceEnvironment = Object.freeze({ ...workspaceReadables, ...this.execEnvironment });
    journal.assertRestoreSource(grant);
    this.barrier = journal.checkpointPending(grant);
    journal.bindIdentity(grant);
    this.nativeEpoch = new NativeEpoch(
      grant.generation,
      journal,
      checkpointIdentityKey(grant),
      () =>
        this.active.size === 0 &&
        this.commands.size === 0 &&
        !this.resumingNative &&
        !this.barrier &&
        !this.journal.checkpointPending(this.grant),
      () => this.mcp,
      (configuration) => {
        this.configureMcp(configuration, true);
      },
    );
    if (mcp) this.configureMcp(mcp);
    for (const row of journal.processRows("activity")) {
      const state = JSON.parse(row.body);
      if (state.status === "running" || state.status === "running_after_restart")
        journal.db.query("UPDATE processes SET body=? WHERE pid=?").run(
          JSON.stringify({
            ...state,
            status:
              journalGroupState(row.pid, state.identity) === "live" ? "running_after_restart" : "unknown_after_restart",
          }),
          row.pid,
        );
    }
    for (const p of journal.restartPrompts()) journal.transition(p, "failed", "runner_restarted_outcome_unknown");
  }
  /** Dial-out has no independent process lifetime: only bounded synchronous commands may run. */
  handleDialout(request: RunnerRequest, signal?: AbortSignal): Promise<Response> {
    if (
      request.op === "exec" &&
      (!request.input ||
        request.input.detached ||
        typeof request.input.command !== "string" ||
        !request.input.command.trim() ||
        Buffer.byteLength(request.input.command) > 262144 ||
        (request.input.timeoutSeconds !== undefined &&
          (!Number.isInteger(request.input.timeoutSeconds) ||
            request.input.timeoutSeconds < 1 ||
            request.input.timeoutSeconds > 600)))
    )
      return Promise.resolve(
        Response.json({ version: 1, requestId: request.requestId, error: "invalid_request" }, { status: 400 }),
      );
    return this.handle(
      new Request("http://runtime/v1", {
        ...(signal ? { signal } : {}),
        method: "POST",
        headers: { [AUTH_HEADER]: this.grant.token },
        body: JSON.stringify(request),
      }),
    );
  }
  /** Revoke admission first, then terminate owned groups before draining their RPCs. */
  close(): Promise<void> {
    this.closing = true;
    this.shutdown ??= this.drain();
    return this.shutdown;
  }
  private async drain(): Promise<void> {
    // A driver close only terminates processes alive now. A turn waiting out a native backoff
    // has no live child, so cancel it first; otherwise it can start fresh inference after close
    // and record a success during shutdown. Keep already-terminal turns untouched so failures
    // observed before the stop retain their original classification.
    const cancellations = [...this.active.values()]
      .filter((active) => !active.terminal)
      .map((active) => {
        active.controller.abort();
        return active.turn.interrupt().catch(() => {});
      });
    const releases = await Promise.allSettled([...this.execReleases]);
    const owners = await Promise.allSettled([
      ...cancellations,
      this.execChildren.close(),
      ...Object.values(this.drivers).map((driver) => driver.close()),
      ...(this.execution.durableActor ? [this.execution.durableActor.close()] : []),
    ]);
    // Spawn and prompt completion can register more work while shutdown is awaiting
    // owners. Drain to quiescence, including RPC receipts, before releasing the journal.
    while (this.commands.size || this.requests.size || this.active.size) {
      await Promise.allSettled([
        ...this.commands,
        ...this.requests,
        ...[...this.active.values()].map((active) => active.done),
      ]);
    }
    if (this.delivering) {
      this.delivering = false;
      clearInterval(this.outboxRetry);
      this.outboxRetry = undefined;
      this.journal.onAppend = undefined;
    }
    if (this.outboxWindow !== undefined) {
      await this.flushOutbox().catch(() => {});
    } else {
      await this.flushing?.catch(() => {});
    }
    const failed = [...releases, ...owners].find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  handle(request: Request): Promise<Response> {
    const work = this.handleRequest(request);
    this.requests.add(work);
    void work.finally(() => this.requests.delete(work));
    return work;
  }
  private async handleRequest(request: Request): Promise<Response> {
    const token = request.headers.get(AUTH_HEADER) ?? "";
    if (
      Date.now() >= this.grant.expiresAt ||
      Buffer.byteLength(token) !== Buffer.byteLength(this.grant.token) ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(this.grant.token))
    )
      return Response.json({ error: "unauthorized" }, { status: 401 });
    try {
      const r = (await readRuntimeJson(request)) as RunnerRequest;
      if (this.closing) throw Error("sandbox_not_ready");
      if (!r || typeof r !== "object" || Array.isArray(r)) throw Error("invalid_request");
      if (r.version !== 1 || r.sandboxId !== this.grant.sandboxId || typeof r.requestId !== "string" || !r.requestId)
        throw Error("invalid_request");
      if (r.op === "installOrchestratorEpoch" || r.op === "scrubOrchestratorEpoch") {
        if (this.credentialFreeBuilder) throw Error("builder_credentials_forbidden");
        const allowed =
          r.op === "installOrchestratorEpoch"
            ? ["version", "requestId", "sandboxId", "op", "token", "binding", "url"]
            : ["version", "requestId", "sandboxId", "op", "tokenHash"];
        if (
          Object.keys(r).some((key) => !allowed.includes(key)) ||
          (r.op === "installOrchestratorEpoch" &&
            Object.keys(r.binding ?? {}).some((key) => !["epoch", "physicalGeneration"].includes(key)))
        )
          throw Error("invalid_request");
        if (r.requestId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(r.requestId)) throw Error("invalid_request");
        let result: { acknowledged: boolean };
        if (r.op === "installOrchestratorEpoch") result = this.nativeEpoch.install(r.token, r.binding, r.url);
        else {
          this.nativeEpoch.scrub(r.tokenHash);
          result = { acknowledged: true };
        }
        // Never put this private request/body or bearer in the replay cache.
        return new Response(
          this.journal.redact(JSON.stringify({ version: 1, requestId: r.requestId, result }), "requests"),
          {
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (r.op === "testModelConnection") {
        if (
          this.credentialFreeBuilder ||
          this.barrier ||
          this.journal.checkpointPending(this.grant) ||
          this.resumingNative ||
          this.active.size ||
          this.commands.size ||
          !this.execution.testModelConnection ||
          !["claude", "codex", "opencode"].includes(r.harness) ||
          typeof r.model !== "string" ||
          !r.model ||
          r.model.length > 200 ||
          r.requestId.length > 128 ||
          Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op", "harness", "model"].includes(key))
        )
          throw Error("model_connection_test_denied");
        const work = this.execution.testModelConnection(r.harness, r.model, request.signal);
        this.commands.add(work);
        try {
          const result = await work;
          // This health check is fresh and transient: no prompt, event or replay-cache row.
          return Response.json({ version: 1, requestId: r.requestId, result });
        } finally {
          this.commands.delete(work);
        }
      }
      if (r.op === "configureReadableVariables") {
        if (
          this.credentialFreeBuilder ||
          this.barrier ||
          this.journal.checkpointPending(this.grant) ||
          !(HARNESSES as readonly string[]).includes(r.harness) ||
          Object.keys(r).some(
            (k) => !["version", "requestId", "sandboxId", "op", "harness", "variables", "secretKeys"].includes(k),
          )
        )
          throw Error("invalid_request");
        this.readableConfigurations.configure(r.harness, r.variables, r.secretKeys);
        return Response.json({ version: 1, requestId: r.requestId, result: { acknowledged: true } });
      }
      if (r.op === "extendCommandAuthority") {
        const now = Date.now();
        if (now >= this.grant.expiresAt) throw Error("unauthorized");
        if (!this.execution.enrolled || this.credentialFreeBuilder || r.epoch !== this.grant.generation)
          throw Error("command_authority_extension_denied");
        if (this.barrier || this.journal.checkpointPending(this.grant)) throw Error("checkpoint_in_progress");
        if (
          !Number.isSafeInteger(r.expiresAt) ||
          r.expiresAt <= now ||
          Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op", "epoch", "expiresAt"].includes(key))
        )
          throw Error("invalid_request");

        this.grant.expiresAt = Math.max(this.grant.expiresAt, r.expiresAt);
        const result: ExtendCommandAuthorityResult = {
          epoch: this.grant.generation,
          expiresAt: this.grant.expiresAt,
        };
        return Response.json({ version: 1, requestId: r.requestId, result });
      }
      if (r.op === "configureGitHub") {
        // Private configuration is never persisted in request receipts or returned to callers.
        if (
          this.credentialFreeBuilder ||
          this.barrier ||
          this.journal.checkpointPending(this.grant) ||
          !this.configureGitHub
        )
          throw Error("github_configuration_denied");
        if (Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op", "configuration"].includes(key)))
          throw Error("github_configuration_denied");
        if (
          r.configuration &&
          (r.configuration.generation !== this.grant.generation || r.configuration.expiresAt > this.grant.expiresAt)
        )
          throw Error("github_configuration_denied");
        try {
          await this.configureGitHub(r.configuration);
        } catch {
          throw Error("github_configuration_denied");
        }
        return Response.json({ version: 1, requestId: r.requestId, result: { acknowledged: true } });
      }
      if (r.op === "configureMcp") {
        if (r.requestId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(r.requestId)) throw Error("invalid_request");
        if (Object.keys(r).some((k) => !["version", "requestId", "sandboxId", "op", "configuration"].includes(k)))
          throw Error("invalid_mcp_configuration");
        const result = this.configureMcp(r.configuration);
        return Response.json({ version: 1, requestId: r.requestId, result });
      }
      if (r.op === "resourceObservation") {
        if (Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op"].includes(key)))
          throw Error("invalid_request");
        if (this.barrier || this.journal.checkpointPending(this.grant)) throw Error("checkpoint_in_progress");
        // Observation is fresh read-only data: never replay cached request outcomes or journal it.
        const result = await sampleVmResources();
        return Response.json({ version: 1, requestId: r.requestId, result });
      }
      if (r.op === "readGitWork") {
        if (
          !this.execution.enrolled ||
          this.credentialFreeBuilder ||
          this.execution.durableActor ||
          r.requestId.length > 128 ||
          Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op", "directories"].includes(key))
        )
          throw Error("invalid_request");
        const busy = () =>
          this.closing ||
          this.barrier ||
          this.journal.checkpointPending(this.grant) ||
          this.active.size ||
          this.commands.size ||
          this.resumingNative;
        if (busy()) throw Error("sandbox_not_ready");
        const result = await this.trackCommand(readGitWork(this.execChildren, r.directories, request.signal));
        if (busy() || Date.now() >= this.grant.expiresAt) throw Error("sandbox_not_ready");
        return Response.json({ version: 1, requestId: r.requestId, result });
      }
      if (r.op === "readOutputs") {
        if (
          this.credentialFreeBuilder ||
          Object.keys(r).some((key) => !["version", "requestId", "sandboxId", "op", "part"].includes(key))
        )
          throw Error("invalid_request");
        // Fresh fixed-directory data, including during final capture after quiesce.
        if (r.part === null || validOutputChunk(r.part)) {
          const values = r.part === null ? await readOutputPart(null) : await readOutputPart(r.part);
          return Response.json({ version: 1, requestId: r.requestId, result: { values } });
        }
        if (r.part !== undefined) throw Error("invalid_request");
        const files = await readOutputDirectory();
        return Response.json({ version: 1, requestId: r.requestId, result: { files } });
      }
      return await executeWithReceipt(this.journal, r, () => this.dispatch(r, request.signal));
    } catch (error) {
      const message = error instanceof Error ? error.message : "runner_error";
      return new Response(this.journal.redact(JSON.stringify({ error: message }), "requests"), {
        status: message === "unauthorized" ? 401 : 409,
        headers: { "content-type": "application/json" },
      });
    }
  }
  private configureMcp(value: unknown, epochControl = false): ConfigureMcpResult {
    if (Date.now() >= this.grant.expiresAt) throw Error("unauthorized");
    if (this.barrier || this.journal.checkpointPending(this.grant)) throw Error("checkpoint_in_progress");
    const validated = validateMcpConfiguration(value);
    const configuration = !epochControl ? (this.nativeEpoch?.connections(validated) ?? validated) : validated,
      values = mcpSecretValues(configuration);
    if (this.credentialFreeBuilder && Object.keys(configuration.servers).length)
      throw Error("builder_credentials_forbidden");
    if (values.some((v) => v === configuration.revision)) throw Error("invalid_mcp_configuration");
    recordMcpRevision(this.journal, this.grant, configuration, values);
    this.mcp = configuration;
    return { revision: configuration.revision };
  }
  private async dispatch(
    r: Exclude<
      RunnerRequest,
      {
        op:
          | "configureMcp"
          | "configureGitHub"
          | "extendCommandAuthority"
          | "configureReadableVariables"
          | "testModelConnection"
          | "resourceObservation"
          | "readGitWork"
          | "readOutputs"
          | "installOrchestratorEpoch"
          | "scrubOrchestratorEpoch";
      }
    >,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (r.op === "observeOrchestrator") {
      if (
        r.conversationId !== undefined &&
        (typeof r.conversationId !== "string" || !r.conversationId || r.conversationId.length > 256)
      )
        throw new RequestRefused("invalid_request");
      return observeRuntime({
        journal: this.journal,
        grant: this.grant,
        barrier: this.barrier,
        active: this.active,
        commands: this.commands,
        conversationId: r.conversationId,
      });
    }
    if (r.op === "resumeNativeSession") {
      if (this.credentialFreeBuilder || this.barrier || this.active.size || this.commands.size || this.resumingNative)
        throw new RequestRefused("native_resume_unavailable");
      if (
        Object.keys(r).some(
          (key) =>
            !["version", "requestId", "sandboxId", "op", "conversationId", "expectedSessionId", "input"].includes(key),
        ) ||
        !r.input ||
        typeof r.input !== "object" ||
        Array.isArray(r.input) ||
        typeof r.input.model !== "string" ||
        !r.input.model ||
        r.input.model.length > 256 ||
        (r.input.reasoningEffort !== undefined && typeof r.input.reasoningEffort !== "string") ||
        Object.keys(r.input).some(
          (key) => !["sandboxId", "harness", "model", "reasoningEffort", "cwd"].includes(key),
        ) ||
        r.input.sandboxId !== this.grant.sandboxId ||
        !(HARNESSES as readonly string[]).includes(r.input.harness) ||
        typeof r.conversationId !== "string" ||
        !r.conversationId ||
        r.conversationId.length > 256 ||
        typeof r.expectedSessionId !== "string" ||
        !r.expectedSessionId ||
        r.expectedSessionId.length > 256
      )
        throw new RequestRefused("invalid_native_resume");
      const saved = this.journal.db
        .query("SELECT harness,session FROM sessions WHERE conversation=?")
        .get(r.conversationId) as { harness: string; session: string } | null;
      if (!saved || saved.harness !== r.input.harness || saved.session !== r.expectedSessionId)
        throw new RequestRefused("native_session_identity_changed");
      const resume = this.drivers[r.input.harness]?.resumeSession?.bind(this.drivers[r.input.harness]);
      if (!resume) throw new RequestRefused("native_resume_unsupported");
      this.resumingNative = true;
      const work = withNativeAuthPublication(this.execution, () =>
        resume({
          request: r.input,
          sessionId: saved.session,
          signal: AbortSignal.timeout(Math.max(1, Math.min(90000, this.grant.expiresAt - Date.now()))),
          ...(this.mcp ? { mcp: this.mcp } : {}),
        }),
      );
      this.commands.add(work);
      try {
        const result = await work;
        if (
          result.sessionId !== saved.session ||
          this.journal.session(r.conversationId) !== saved.session ||
          Date.now() >= this.grant.expiresAt
        )
          throw Error("native_session_identity_changed");
        return {
          physicalGeneration: this.grant.generation,
          conversationId: r.conversationId,
          nativeSessionId: saved.session,
          verified: true,
        };
      } finally {
        this.commands.delete(work);
        this.resumingNative = false;
      }
    }
    if (r.op === "health") {
      const actor = this.execution.durableActor;
      return {
        ...(this.execution.restoredFrom ? { restoredFrom: this.execution.restoredFrom } : {}),
        ...(actor
          ? { durableActor: { protocol: actor.protocol, actorId: actor.actorId, ready: actor.isReady() } }
          : {}),
        generation: this.grant.generation,
        mcpVersion: 1,
        stdioMcpEnv: true,
        skillsVersion: 1,
        workspaceVersion: 1,
        ...(this.execution.enrolled && !this.credentialFreeBuilder ? { commandAuthorityExtension: 1 as const } : {}),
        ready: !this.barrier && (!actor || actor.isReady()),
        pid: process.pid,
      };
    }
    if (r.op === "getPrompt") {
      const p = this.journal.get(r.promptId);
      if (!p) throw Error("not_found");
      return {
        promptId: p.promptId,
        conversationId: p.conversationId,
        status: p.status,
        done: !["running", "queued"].includes(p.status),
      };
    }
    if (r.op === "events") {
      const after = Number(r.cursor ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw Error("invalid_cursor");
      const limit = Math.max(1, Math.min(r.limit ?? 100, 1000));
      const rows = this.journal.events(after, limit + 1, r.conversationId);
      return { after, rows: rows.slice(0, limit), hasMore: rows.length > limit } satisfies EventSelection;
    }
    if (r.op === "getExec") {
      const row = this.journal.db.query("SELECT body FROM processes WHERE pid=?").get(r.processId) as {
        body: string;
      } | null;
      if (!row) throw Error("not_found");
      const value = JSON.parse(row.body);
      if (value.status === "running_after_restart" && groupState(r.processId, value.identity) !== "live") {
        value.status = "unknown_after_restart";
        this.journal.db.query("UPDATE processes SET body=? WHERE pid=?").run(JSON.stringify(value), r.processId);
      }
      return value;
    }
    if (r.op === "checkpoint") {
      this.nativeEpoch.assertEmpty();
      this.barrier = true;
      this.journal.checkpointFence(this.grant, "preparing");
      for (const row of this.journal.processRows("checkpoint")) {
        const value = JSON.parse(row.body) as { identity?: ProcessIdentity; quiesced?: boolean };
        if (value.quiesced === true) continue;
        const state = journalGroupState(row.pid, value.identity);
        if (state === "live") throw Error("checkpoint_exec_processes_live");
        if (state === "unverifiable") throw Error("checkpoint_exec_identity_unverifiable");
        this.journal.db
          .query("UPDATE processes SET body=? WHERE pid=?")
          .run(JSON.stringify({ ...value, quiesced: true }), row.pid);
      }
      await Promise.all(
        [...this.active.values()].map(async (a) => {
          if (!a.terminal) await a.turn.interrupt();
          await a.done;
        }),
      );
      await Promise.all(this.commands);
      await Promise.all([
        ...Object.values(this.drivers).map((d) => d.close()),
        ...(this.execution.durableActor ? [this.execution.durableActor.close()] : []),
      ]);
      await this.flushOutbox();
      const watermark = this.journal.highWatermark();
      if (this.journal.ack < watermark) throw Error("checkpoint_upstream_unacknowledged");
      await this.configureGitHub?.(null);
      await this.stripTransientAuth?.();
      this.journal.checkpointFence(this.grant, "complete");
      this.journal.flush();
      return { watermark, acknowledgedSequence: this.journal.ack, generation: this.grant.generation };
    }
    if (r.op === "drainDurableActor") {
      if (!this.execution.durableActor) throw new RequestRefused("durable_actor_not_configured");
      if (Object.keys(r).some((k) => !["version", "requestId", "sandboxId", "op"].includes(k)))
        throw new RequestRefused("invalid_request");
      return this.trackCommand(this.execution.durableActor.drain(signal));
    }
    if (this.barrier) throw new RequestRefused("checkpoint_in_progress");
    if (r.op === "deliverDurableEvent") {
      if (!this.execution.durableActor) throw new RequestRefused("durable_actor_not_configured");
      if (Object.keys(r).some((k) => !["version", "requestId", "sandboxId", "op", "event"].includes(k)))
        throw new RequestRefused("invalid_request");
      return this.trackCommand(this.execution.durableActor.deliverEvent(validateDurableActorEvent(r.event), signal));
    }
    if (this.preparingWorkspace && !["getPrompt", "events", "getExec"].includes(r.op))
      throw new RequestRefused("workspace_setup_in_progress");
    if (this.installingSkills && !["getPrompt", "events", "getExec"].includes(r.op))
      throw new RequestRefused("skills_install_in_progress");
    if (r.op === "workspaceExec") {
      if (
        this.credentialFreeBuilder ||
        this.active.size ||
        this.commands.size ||
        this.resumingNative ||
        this.journal.db.query("SELECT 1 FROM prompts LIMIT 1").get()
      )
        throw new RequestRefused("workspace_launch_only");
      const input = validateWorkspaceExec(r.input);
      this.preparingWorkspace = true;
      const workspaceEvent = (
        status: "running" | "finished" | "failed",
        exitCode?: number | null,
        timing?: RepositoryTiming,
      ) => {
        const base = {
          id: `workspace_${r.requestId}_${status}`,
          at: Date.now(),
          kind: "other" as const,
          type: "armada/workspaceStep",
          data: {
            phase: input.phase,
            index: input.index,
            attempt: input.attempt,
            status,
            ...(exitCode !== undefined ? { exitCode } : {}),
          },
        };
        let selected: Parameters<Journal["append"]>[0] = base;
        if (timing) {
          const candidate = { ...base, data: { ...base.data, timing } };
          try {
            const redacted = this.journal.redactEvent(candidate);
            const actual =
              redacted.kind === "other" &&
              redacted.data &&
              typeof redacted.data === "object" &&
              Object.hasOwn(redacted.data, "timing")
                ? (redacted.data as { timing?: unknown }).timing
                : undefined;
            const keys = ["prepareMs", "startMs", "runMs", "drainMs", "finalizeMs"] as const;
            if (
              actual &&
              typeof actual === "object" &&
              !Array.isArray(actual) &&
              Reflect.ownKeys(actual).length === keys.length &&
              keys.every(
                (key) => Object.hasOwn(actual, key) && (actual as Record<string, unknown>)[key] === timing[key],
              )
            )
              selected = candidate;
          } catch {}
        }
        return this.journal.append(selected);
      };
      workspaceEvent("running");
      const timing = input.phase === "repository" ? createRepositoryTiming(this.execution.workspaceHost) : undefined;
      timing?.mark("running");
      const work = (async () => {
        await this.execution.prepareWorkspace?.();
        timing?.mark("prepared");
        const env = input.phase === "repository" ? this.execEnvironment : this.workspaceEnvironment;
        return executeWorkspace(input, this.journal, env, signal, this.execution.workspaceHost, timing);
      })();
      this.commands.add(work);
      try {
        const result = await work;
        workspaceEvent(
          !result.timedOut && result.exitCode === 0 ? "finished" : "failed",
          result.exitCode,
          timing?.finish(),
        );
        return result;
      } catch (error) {
        workspaceEvent("failed", undefined, timing?.finish());
        throw error;
      } finally {
        this.commands.delete(work);
        this.preparingWorkspace = false;
      }
    }
    if (r.op === "installSkills") {
      if (
        this.credentialFreeBuilder ||
        this.active.size ||
        this.commands.size ||
        this.resumingNative ||
        !r.input ||
        !(HARNESSES as readonly string[]).includes(r.input.harness) ||
        !this.drivers[r.input.harness]
      )
        throw new RequestRefused("skills_install_denied");
      if (Object.keys(r.input).some((k) => !["harness", "references", "cwd", "key"].includes(k)))
        throw new RequestRefused("skills_install_denied");
      const cwd = validateHarnessCwd(r.input.cwd);
      this.installingSkills = true;
      const work = installRuntimeSkills({ ...r.input, cwd }, this.journal, this.execEnvironment, signal);
      this.commands.add(work);
      try {
        return await skillInstallResult(work);
      } finally {
        this.commands.delete(work);
        this.installingSkills = false;
      }
    }
    if (r.op === "exec") {
      this.refreshNativeSecrets?.();
      const work = this.exec(r.input, signal);
      this.commands.add(work);
      try {
        return await work;
      } finally {
        this.commands.delete(work);
      }
    }
    if (r.op === "prompt") {
      if (this.resumingNative) throw new RequestRefused("native_resume_in_progress");
      if (this.credentialFreeBuilder) throw new RequestRefused("builder_model_prompts_forbidden");
      if (
        this.exclusiveNativeAuth &&
        r.input.harness === "codex" &&
        [...this.active.values()].some((value) => value.prompt.request.harness === "codex")
      )
        throw new RequestRefused("native_auth_writer_busy");
      if (r.input.conversationId && !this.journal.matchesHarness(r.input.conversationId, r.input.harness))
        throw new RequestRefused("conversation_harness_mismatch");
      if (
        r.input.sandboxId !== this.grant.sandboxId ||
        !(HARNESSES as readonly string[]).includes(r.input.harness) ||
        typeof r.input.text !== "string" ||
        !r.input.text.trim()
      )
        throw new RequestRefused("invalid_request");
      if (r.input.cwd !== undefined) validateHarnessCwd(r.input.cwd);
      const conversationId = r.input.conversationId ?? crypto.randomUUID();
      if (this.active.has(conversationId)) throw new RequestRefused("conversation_busy");
      const p: StoredPrompt = { promptId: crypto.randomUUID(), conversationId, status: "queued", request: r.input };
      this.journal.transition(p, "queued");
      this.start(p, r.requestId);
      return { promptId: p.promptId, conversationId, status: this.journal.get(p.promptId)?.status ?? "failed" };
    }
    const targets = r.conversationId
      ? [this.active.get(r.conversationId)].filter((x) => x !== undefined)
      : [...this.active.values()];
    if (r.op === "interrupt") {
      await Promise.all(
        targets.map(async (a) => {
          if (!a.terminal) await a.turn.interrupt();
          await a.done;
        }),
      );
      return {};
    }
    if (r.op === "steer") {
      const a = targets[0];
      // A completed turn can stay active while native auth publication is pending. It has no
      // running turn to steer, and refusing here keeps the outcome definite before any side effect.
      if (!a || targets.length !== 1 || a.terminal) throw new RequestRefused("no_running_turn");
      await a.turn.steer(r.text);
      this.journal.append({
        id: crypto.randomUUID(),
        at: Date.now(),
        kind: "steer",
        text: r.text,
        conversationId: a.prompt.conversationId,
        promptId: a.prompt.promptId,
      });
      return { conversationId: a.prompt.conversationId, promptId: a.prompt.promptId };
    }
    throw new RequestRefused("invalid_operation");
  }
  private async trackCommand<T>(work: Promise<T>) {
    this.commands.add(work);
    try {
      return await work;
    } finally {
      this.commands.delete(work);
    }
  }
  private start(p: StoredPrompt, requestId: string) {
    const controller = new AbortController();
    this.journal.transition(p, "running");
    try {
      const sessionId = this.journal.session(p.conversationId);
      const driver = this.drivers[p.request.harness];
      if (!driver) throw Error("unsupported_harness");
      const turn = driver.start({
        request: p.request,
        signal: controller.signal,
        ...(sessionId ? { sessionId } : {}),
        ...(this.mcp ? { mcp: this.mcp } : {}),
        session: (id, previousId) => this.journal.saveSession(p.conversationId, p.request.harness, id, previousId),
        emit: (event) => {
          if (event.kind === "other" && event.rawDiagnostic && this.journal.hasShortApplicationSecrets) return;
          const fields = event.kind === "other" ? { kind: event.kind, type: event.type, data: event.data } : event;
          this.journal.append({
            ...fields,
            id: crypto.randomUUID(),
            at: Date.now(),
            conversationId: p.conversationId,
            promptId: p.promptId,
          });
        },
      });
      const active = { turn, controller, prompt: p, done: Promise.resolve(), terminal: false };
      const publish = async () => {
        try {
          await this.publishNativeAuth?.();
        } catch (error) {
          this.execution.reportHarnessFailure?.("native_auth_publish_failed", error, requestId);
          throw error;
        }
      };
      const done = turn.done
        .then(
          async (status) => {
            active.terminal = true;
            await publish();
            this.journal.transition(p, status);
          },
          async (error: unknown) => {
            const stopped = this.closing;
            active.terminal = true;
            // A deliberate shutdown may make any native driver reject its pending RPC.
            // Preserve spontaneous child failures when the runner is still serving.
            if (!stopped)
              this.execution.reportHarnessFailure?.(
                "harness_turn_failed",
                error,
                requestId,
                error instanceof HarnessError ? error.reason : undefined,
              );
            await publish();
            this.journal.transition(
              p,
              stopped ? "interrupted" : "failed",
              stopped ? undefined : driverFailureReason(error, "harness_failed"),
            );
          },
        )
        .catch(() => this.journal.transition(p, "failed", "native_auth_state_unacknowledged"))
        .finally(() => {
          this.active.delete(p.conversationId);
        });
      active.done = done;
      this.active.set(p.conversationId, active);
    } catch (error) {
      this.execution.reportHarnessFailure?.(
        "harness_start_failed",
        error,
        requestId,
        error instanceof HarnessError ? error.reason : undefined,
      );
      // Keep a definite start refusal's own code instead of flattening it into a generic failure.
      this.journal.transition(p, "failed", driverFailureReason(error, "harness_start_failed"));
    }
  }
  startOutboxDelivery(): void {
    if (!this.ingest || this.closing || this.delivering) return;
    this.delivering = true;
    const flush = () => {
      void this.flushScheduledOutbox().catch(() => {});
    };
    const armRetry = () => {
      this.outboxRetry ??= setInterval(flush, 1000).unref();
    };
    if (this.journal.highWatermark() > this.journal.ack) armRetry();
    this.journal.onAppend = (firstSequence) => {
      armRetry();
      if (this.outboxWindow) return;
      const timer = setTimeout(() => {
        this.outboxWindow = undefined;
        flush();
      }, 20).unref();
      this.outboxWindow = { timer, firstSequence };
    };
  }
  private flushing: Promise<void> | undefined;
  async flushOutbox(): Promise<void> {
    // Checkpoint and shutdown drain after writers quiesce.
    clearTimeout(this.outboxWindow?.timer);
    this.outboxWindow = undefined;
    if (this.flushing) await this.flushing;
    // The previous drain may have already stopped at the coalescing boundary.
    await this.flushScheduledOutbox();
  }
  private flushScheduledOutbox(): Promise<void> {
    if (!this.flushing)
      this.flushing = this.drainOutbox().finally(() => {
        this.flushing = undefined;
      });
    return this.flushing;
  }
  private async drainOutbox() {
    if (!this.ingest) return;
    // Give writes during a POST their own window, even if the ACK arrives early.
    for (;;) {
      const pending = this.journal.pendingEvents(this.journal.ack, this.outboxWindow?.firstSequence ?? Infinity);
      const batch: Parameters<IngestClient["append"]>[0] = {
        sandboxId: this.grant.sandboxId,
        generation: this.grant.generation,
        events: [],
      };
      // Modal ingest caps the entire JSON body at 1 MiB, not 100 events.
      // Count UTF-8 bytes (including envelope, sequence wrappers and commas);
      // never truncate or skip a journal entry to make a batch fit.
      let bytes = Buffer.byteLength(JSON.stringify(batch));
      for (const item of pending) {
        const size = Buffer.byteLength(JSON.stringify(item)) + (batch.events.length ? 1 : 0);
        if (bytes + size > 1048576) {
          if (!batch.events.length) throw Error("ingest_event_too_large");
          break;
        }
        batch.events.push(item);
        bytes += size;
      }
      if (!batch.events.length) {
        if (!this.outboxWindow) {
          clearInterval(this.outboxRetry);
          this.outboxRetry = undefined;
        }
        return;
      }
      const { events } = batch;
      const result: unknown = await this.ingest.append(batch);
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        !("acknowledgedSequence" in result) ||
        typeof result.acknowledgedSequence !== "number" ||
        !Number.isSafeInteger(result.acknowledgedSequence) ||
        result.acknowledgedSequence < 0
      )
        throw Error("invalid_ingest_ack");
      if (
        result.acknowledgedSequence < this.journal.ack ||
        result.acknowledgedSequence > (events.at(-1)?.sequence ?? 0)
      )
        throw Error("invalid_ingest_ack");
      if (result.acknowledgedSequence === this.journal.ack) throw Error("ingest_no_progress");
      this.journal.ack = result.acknowledgedSequence;
    }
  }
  private async exec(r: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    signal?.throwIfAborted();
    if (r.sandboxId !== this.grant.sandboxId || typeof r.command !== "string")
      throw new RequestRefused("invalid_request");
    const child = this.execChildren.spawn("/bin/bash", ["-s"], {
      cwd: r.cwd ?? process.cwd(),
      env: this.execEnvironment,
    });
    child.stdin.on("error", () => {});
    child.stdin.end(r.command);
    const output = {
      stdout: captureCommandOutput(child.stdout),
      stderr: captureCommandOutput(child.stderr),
    };
    let timedOut = false;
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const pid = child.pid as number;
    const terminate = () => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    };
    signal?.addEventListener("abort", terminate, { once: true });
    if (signal?.aborted) terminate();
    const save = (value: unknown) =>
      this.journal.db
        .query("INSERT OR REPLACE INTO processes VALUES(?,?)")
        .run(pid, this.journal.redact(JSON.stringify(value), "processes"));
    const identity = processIdentity(pid);
    save({ pid, status: "running", identity });
    const timer = setTimeout(
      () => {
        timedOut = true;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
      },
      (r.timeoutSeconds ?? 3600) * 1000,
    );
    const done = new Promise<ExecResult>((resolve) =>
      child.once("close", (exitCode) => {
        clearTimeout(timer);
        // Synchronous commands own their whole process group, including background descendants.
        terminate();
        signal?.removeEventListener("abort", terminate);
        try {
          this.refreshNativeSecrets?.();
        } catch {
          const safe: ExecResult = {
            detached: false,
            exitCode: null,
            stdout: "",
            stderr: "Native auth state could not be safely redacted.",
            timedOut: false,
            truncated: true,
          };
          save({ pid, status: "exited", identity, ...safe });
          resolve(safe);
          return;
        }
        const stdout = this.journal.redactCommandOutput(output.stdout, commandOutputLimit);
        const stderr = this.journal.redactCommandOutput(output.stderr, commandOutputLimit);
        const result: ExecResult = {
          detached: false,
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          timedOut,
          truncated: stdout.truncated || stderr.truncated,
        };
        save({ pid, status: "exited", identity, ...result });
        resolve(result);
      }),
    );
    this.commands.add(done);
    void done.finally(() => this.commands.delete(done));
    if (r.detached) return { detached: true, processId: pid };
    const result = await done;
    if (!this.closing) {
      const release = this.execChildren.release(child);
      this.execReleases.add(release);
      try {
        await release;
      } finally {
        this.execReleases.delete(release);
      }
    }
    return result;
  }
}

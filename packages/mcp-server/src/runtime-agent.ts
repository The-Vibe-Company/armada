import { randomUUID } from "node:crypto";
import { type ExtendCommandAuthorityResult, PROTOCOL_VERSION, type RunnerRequest } from "@armada/agent-runtime";
import {
  type EventPage,
  type EventsRequest,
  type ExecRequest,
  type ExecResult,
  type GitHubRuntimeConfiguration,
  type Harness,
  type InterruptRequest,
  isModelConnectionTestResult,
  type ModelChoice,
  type ModelConnectionTestResult,
  type PromptReceipt,
  type PromptRequest,
  type PromptState,
  ProviderError,
  type ProviderErrorCode,
  resolveModelChoice,
  type SandboxRecord,
  type SkillReceipt,
  type SteerReceipt,
  type SteerRequest,
} from "@armada/core";
import { EXEC_RESULT_GRACE_SECONDS } from "@armada/core/contract/sandbox";
import type { Sql } from "@armada/core/server";
import { PRIVATE_SKILL_FAILURES, PrivateSkillError } from "../../core/src/private-skill-error.ts";
import { UUID } from "./control-input.ts";
import { authorityExtensionRequestId } from "./runtime-authority-extension.ts";
import { type createRuntimeCommands, RuntimeCommandRefused, readRuntimeCommandSuccess } from "./runtime-commands.ts";
import { type RuntimeRestore, runtimeHealthMatches } from "./runtime-health.ts";
import { MissingSteerConversation } from "./sandbox-conversation.ts";

const errors: Record<string, ProviderErrorCode> = {
  not_found: "not_found",
  no_running_turn: "no_running_turn",
  invalid_request: "invalid_request",
  invalid_cursor: "invalid_request",
  invalid_cwd: "invalid_request",
  unsupported_fast_model: "invalid_request",
  invalid_effort: "invalid_request",
  invalid_native_resume: "invalid_request",
  native_resume_unsupported: "invalid_request",
  builder_model_prompts_forbidden: "invalid_request",
  invalid_operation: "invalid_request",
  invalid_harness_protocol: "invalid_request",
  workspace_request_invalid: "invalid_request",
  unselected_runtime_harness: "invalid_request",
  conversation_harness_mismatch: "invalid_request",
  conversation_busy: "conflict",
  native_resume_unavailable: "conflict",
  native_session_identity_changed: "conflict",
  native_resume_in_progress: "conflict",
  workspace_launch_only: "conflict",
  skills_install_denied: "conflict",
  native_auth_writer_busy: "conflict",
  checkpoint_in_progress: "sandbox_not_ready",
  workspace_setup_in_progress: "sandbox_not_ready",
  skills_install_in_progress: "sandbox_not_ready",
  request_outcome_unknown: "conflict",
};
function runtimeRefusal(
  provider: "boat" | "modal" | "docker",
  code: ProviderErrorCode,
  requestId?: string,
): ProviderError {
  return new ProviderError({
    provider,
    code,
    message: "Armada runtime operation refused.",
    retryable: false,
    ...(requestId ? { details: { runtimeRequestId: requestId, runtimeOutcome: "unknown" } } : {}),
  });
}

/** Build the bridge from persisted identity; callers retain owner/defaults and any authoritative cwd. */
export function runtimeAgentFor(
  commands: Parameters<typeof createRuntimeAgent>[0],
  ownerId: string,
  sandbox: Pick<SandboxRecord, "id" | "harness" | "providerSandboxId" | "repositoryDir"> & {
    provider: "boat" | "modal" | "docker";
  },
  defaults: ModelChoice,
  cwd = sandbox.repositoryDir ? `/home/user/${sandbox.repositoryDir}` : "/home/user",
) {
  return createRuntimeAgent(commands, {
    provider: sandbox.provider,
    harness: sandbox.harness,
    ownerId,
    sandboxId: sandbox.id,
    providerSandboxId: sandbox.providerSandboxId,
    cwd,
    defaults,
  });
}

export function workspaceCommandId(
  epoch: string,
  step: { phase: "repository" | "init"; index: number; attempt: number },
) {
  return `workspace_${epoch}_${step.phase}_${step.index}_${step.attempt}`;
}

/** Agent operations only, NOT a complete Provider. Never wraps/falls back to native Boat APIs.
 * Launch admission must select this bridge explicitly and supply trusted persisted binding.
 */
export function createRuntimeAgent(
  commands: Pick<ReturnType<typeof createRuntimeCommands>, "call"> &
    Partial<Pick<ReturnType<typeof createRuntimeCommands>, "callAuthorityExtension">>,
  binding: {
    provider?: "boat" | "modal" | "docker";
    harness: Harness;
    ownerId: string;
    sandboxId: string;
    providerSandboxId: string;
    cwd: string;
    defaults: ModelChoice;
  },
) {
  const { ownerId, sandboxId, providerSandboxId, cwd, provider = "boat" } = binding;
  const refusal = (code: ProviderErrorCode, requestId?: string) => runtimeRefusal(provider, code, requestId);
  const defaults = { ...binding.defaults };
  function target(id: string) {
    if (id !== providerSandboxId) throw refusal("invalid_request");
  }
  async function invoke<T>(
    command: RunnerRequest,
    signal?: AbortSignal,
    expectedEpoch?: string,
    timeoutMs?: number,
    check?: (result: T) => void,
    assertClaim?: (tx: Sql) => Promise<void>,
  ): Promise<T> {
    // The command boundary records the request-correlated outcome. `check` is the caller's own
    // semantic validation (it throws the caller's public error); the boundary reuses it so a
    // well-formed reply that Armada then rejects is never recorded as `ok`.
    const valid = (result: unknown) => {
      try {
        check?.(result as T);
        return true;
      } catch {
        return false;
      }
    };
    let reply: Awaited<ReturnType<typeof commands.call>>;
    try {
      reply = await commands.call(ownerId, command, {
        ...(signal ? { signal } : {}),
        ...(command.op === "workspaceExec" ? { timeoutMs: 610_000 } : timeoutMs ? { timeoutMs } : {}),
        ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
        ...(assertClaim ? { assertClaim } : {}),
        accept: (candidate) => "result" in candidate.body && valid(candidate.body.result),
      });
    } catch (error) {
      if (error instanceof ProviderError || error instanceof PrivateSkillError) throw error;
      // Refused before admission: nothing was written, so the refusal is definite.
      if (error instanceof RuntimeCommandRefused) throw refusal("conflict");
      // A lost wait is not proof of non-execution. Preserve the exact identity for
      // reconciliation; never include transport errors or private payloads.
      throw refusal("conflict", command.requestId);
    }
    const body = reply.body;
    const identified = body.version !== undefined || body.requestId !== undefined;
    if (identified && (body.version !== 1 || body.requestId !== command.requestId))
      throw refusal("unavailable", command.requestId);
    if (body.error && (identified || reply.status === 409)) {
      const name = typeof body.error === "string" ? body.error : undefined;
      const code = name && Object.hasOwn(errors, name) ? errors[name] : undefined;
      throw refusal(code ?? "unknown", name === "request_outcome_unknown" || !code ? command.requestId : undefined);
    }
    if (reply.status < 200 || reply.status >= 300 || !identified || !("result" in body))
      throw refusal("unavailable", command.requestId);
    check?.(body.result as T);
    return body.result as T;
  }
  const identity = (requestId: string = randomUUID()) => ({ version: 1 as const, sandboxId, requestId });
  return {
    /** The launcher must first await enrolment; no native readiness/resume is implied. */
    async health(
      signal?: AbortSignal,
      expectedRestore?: RuntimeRestore,
      admission?: {
        expectedEpoch: string;
        assertClaim: (tx: Sql) => Promise<void>;
        requireCommandAuthorityExtension?: true;
      },
    ): Promise<{ runtime: "armada"; epoch: string }> {
      const command = { ...identity(), op: "health" as const };
      const requiresExtension = admission?.requireCommandAuthorityExtension === true;
      const matches = (value: unknown, epoch: string) =>
        runtimeHealthMatches(value, epoch, expectedRestore) &&
        (!requiresExtension ||
          (epoch === admission.expectedEpoch &&
            (value as { commandAuthorityExtension?: unknown }).commandAuthorityExtension === 1));
      // Retain epoch alongside the result for provenance validation.
      let reply: Awaited<ReturnType<typeof commands.call>>;
      try {
        reply = await commands.call(ownerId, command, {
          ...(signal ? { signal } : {}),
          ...(admission ? { expectedEpoch: admission.expectedEpoch, assertClaim: admission.assertClaim } : {}),
          ...(requiresExtension
            ? {
                timeoutMs: 5_000,
                strictDeadline: true,
                assertClaim: async (tx: Sql) => {
                  signal?.throwIfAborted();
                  await admission.assertClaim(tx);
                  const live = await tx.query(
                    `select 1 from public.runtime_enrolments
                     where sandbox_id=$1 and epoch=$2 and runtime_protocol_version=$3`,
                    [sandboxId, admission.expectedEpoch, PROTOCOL_VERSION],
                  );
                  if (!live.rows.length) throw new RuntimeCommandRefused();
                },
              }
            : {}),
          accept: (candidate) => matches(candidate.body.result, candidate.epoch),
        });
      } catch {
        throw refusal("sandbox_not_ready");
      }
      const body = reply.body;
      if (
        reply.status !== 200 ||
        body.version !== 1 ||
        body.requestId !== command.requestId ||
        body.error !== undefined ||
        !matches(body.result, reply.epoch)
      )
        throw refusal("sandbox_not_ready");
      return { runtime: "armada", epoch: reply.epoch };
    },
    async extendCommandAuthority(input: {
      jobId: string;
      leaseEpoch: string;
      expectedEpoch: string;
      expiresAt: number;
      signal: AbortSignal;
      assertClaim: (tx: Sql) => Promise<void>;
    }) {
      const { jobId, expectedEpoch, expiresAt, signal } = input;
      const requestId = authorityExtensionRequestId(jobId);
      if (!commands.callAuthorityExtension) throw refusal("unavailable");
      if (!Number.isSafeInteger(expiresAt)) throw refusal("invalid_request");
      const assertClaim = async (tx: Sql) => {
        signal.throwIfAborted();
        await input.assertClaim(tx);
        const active = await tx.query(
          `select 1 from public.sandboxes s join public.runtime_enrolments e on e.sandbox_id=s.id
           where s.id=$1 and s.boat_runtime and s.status in ('ready','running')
           and e.epoch=$2 and e.runtime_protocol_version=$3
           and not exists (
             select 1 from public.runtime_checkpoints c where c.sandbox_id=s.id and c.epoch=e.epoch
           )`,
          [sandboxId, expectedEpoch, PROTOCOL_VERSION],
        );
        signal.throwIfAborted();
        if (!active.rows.length) throw new RuntimeCommandRefused();
      };

      await this.health(signal, undefined, {
        expectedEpoch,
        assertClaim,
        requireCommandAuthorityExtension: true,
      });

      const readAck = (reply: Awaited<ReturnType<typeof commands.call>>) => {
        const result = readRuntimeCommandSuccess(reply, expectedEpoch, requestId);
        const deadline = result?.expiresAt;
        if (
          result?.epoch === expectedEpoch &&
          typeof deadline === "number" &&
          Number.isSafeInteger(deadline) &&
          deadline >= expiresAt
        )
          return { epoch: expectedEpoch, expiresAt: deadline } satisfies ExtendCommandAuthorityResult;
      };
      const reply = await commands.callAuthorityExtension(
        ownerId,
        { ...identity(requestId), op: "extendCommandAuthority", epoch: expectedEpoch, expiresAt },
        {
          signal,
          expectedEpoch,
          leaseEpoch: input.leaseEpoch,
          timeoutMs: 5_000,
          strictDeadline: true,
          assertClaim,
          accept: (value) => !!readAck(value),
        },
      );
      const ack = readAck(reply);
      if (!ack) throw refusal("unavailable", requestId);
      return ack;
    },
    async testModelConnection(
      request: Parameters<NonNullable<import("@armada/core").Provider["testModelConnection"]>>[0],
    ) {
      target(request.sandboxId);
      if (request.harness !== binding.harness) throw refusal("invalid_request");
      resolveModelChoice(request.harness, { model: request.model });
      const { epoch } = await this.health(request.signal);
      return invoke<ModelConnectionTestResult>(
        { ...identity(), op: "testModelConnection", harness: request.harness, model: request.model },
        request.signal,
        epoch,
        30000,
        (candidate) => {
          if (!isModelConnectionTestResult(candidate)) throw refusal("unavailable");
        },
      );
    },
    async workspaceHealth(epoch: string, signal?: AbortSignal, requestId?: string) {
      await invoke<{ ready?: unknown; generation?: unknown; workspaceVersion?: unknown }>(
        { ...identity(requestId), op: "health" },
        signal,
        epoch,
        undefined,
        (health) => {
          if (health.ready !== true || health.generation !== epoch || health.workspaceVersion !== 1)
            throw new Error("Runtime workspace setup requires updated runtime artifacts; no native fallback.");
        },
      );
    },
    async workspaceExec(
      request: import("@armada/core").ExecRequest,
      step: { phase: "repository" | "init"; index: number; attempt: number },
      epoch: string,
      signal?: AbortSignal,
      assertClaim?: (tx: Sql) => Promise<void>,
    ) {
      target(request.sandboxId);
      if (request.detached) throw refusal("invalid_request");
      const result = await invoke<Extract<ExecResult, { detached: false }>>(
        {
          ...identity(workspaceCommandId(epoch, step)),
          op: "workspaceExec",
          input: {
            command: request.command,
            cwd: request.cwd ?? "/home/user",
            timeoutSeconds: request.timeoutSeconds ?? 600,
            ...step,
          },
        },
        signal,
        epoch,
        undefined,
        (result) => {
          if (
            !result ||
            result.detached !== false ||
            typeof result.stdout !== "string" ||
            typeof result.stderr !== "string" ||
            !(result.exitCode === null || Number.isInteger(result.exitCode))
          )
            throw refusal("unavailable");
        },
        assertClaim,
      );
      return result;
    },
    async installSkills(
      references: string[],
      key: string | null,
      epoch: string,
      signal?: AbortSignal,
      requestId?: string,
      assertClaim?: (tx: Sql) => Promise<void>,
    ): Promise<SkillReceipt[]> {
      await invoke<{ ready?: unknown; generation?: unknown; skillsVersion?: unknown }>(
        { ...identity(requestId ? `${requestId}_health` : undefined), op: "health" },
        signal,
        epoch,
        undefined,
        (health) => {
          if (health.ready !== true || health.generation !== epoch || health.skillsVersion !== 1)
            throw new PrivateSkillError("skillpack_transport_failed", "transport");
        },
        assertClaim,
      );
      const result = await invoke<{ receipts: SkillReceipt[]; failure?: { reason?: unknown } }>(
        {
          ...identity(requestId ?? `skills_${sandboxId}`),
          op: "installSkills",
          input: { harness: binding.harness, references, cwd, ...(key ? { key } : {}) },
        },
        signal,
        epoch,
        undefined,
        (candidate) => {
          if (candidate?.failure) {
            const reason = candidate.failure.reason;
            if (
              typeof reason === "string" &&
              [
                ...PRIVATE_SKILL_FAILURES,
                "skillpack_credential_missing",
                "skillpack_credential_refused",
                "skillpack_skill_unavailable",
              ].includes(reason as never)
            )
              throw new PrivateSkillError(reason as ConstructorParameters<typeof PrivateSkillError>[0], "install");
            throw new PrivateSkillError("skillpack_install_state_invalid", "install");
          }
          if (!Array.isArray(candidate?.receipts) || candidate.receipts.length !== references.length)
            throw new PrivateSkillError("skillpack_receipt_invalid", "receipt");
          for (const [i, receipt] of candidate.receipts.entries()) {
            const reference = references[i],
              version = reference?.split("@")[1];
            if (
              !receipt ||
              receipt.reference !== reference ||
              receipt.version !== version ||
              typeof receipt.checksum !== "string" ||
              !/^sha256:[a-f0-9]{64}$/.test(receipt.checksum) ||
              typeof receipt.skillId !== "string" ||
              !/^[a-f0-9-]{36}$/.test(receipt.skillId) ||
              receipt.origin !== "https://skillpack.app/v1" ||
              (!reference?.includes("/") &&
                (typeof receipt.workspaceId !== "string" ||
                  !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(receipt.workspaceId)))
            )
              throw new PrivateSkillError("skillpack_receipt_invalid", "receipt");
          }
        },
        assertClaim,
      );
      return result.receipts.map(({ reference, version, skillId, checksum, origin, workspaceId }) => ({
        reference,
        version,
        skillId,
        checksum,
        origin,
        ...(!reference.includes("/") && workspaceId ? { workspaceId } : {}),
      }));
    },
    async configureGitHub(
      configuration: GitHubRuntimeConfiguration,
      requestId: string,
      assertClaim?: (tx: Sql) => Promise<void>,
    ): Promise<void> {
      await invoke<{ acknowledged?: boolean }>(
        { ...identity(requestId), op: "configureGitHub", configuration },
        undefined,
        assertClaim ? configuration.generation : undefined,
        undefined,
        (result) => {
          if (result?.acknowledged !== true) throw refusal("unavailable", requestId);
        },
        assertClaim,
      );
    },
    /** Supply the same requestId to reconcile an uncertain prompt admission. `check` is the
     * caller's receipt validation (it throws the caller's error); the runtime record reuses it. */
    async prompt(
      request: PromptRequest,
      requestId: string = randomUUID(),
      expectedEpoch?: string,
      check?: (receipt: PromptReceipt) => void,
      assertClaim?: (tx: Sql) => Promise<void>,
    ): Promise<PromptReceipt> {
      target(request.sandboxId);
      if (request.harness !== binding.harness || !request.text.trim()) throw refusal("invalid_request");
      const choice = resolveModelChoice(binding.harness, request, defaults);
      return invoke(
        {
          ...identity(requestId),
          op: "prompt",
          input: {
            sandboxId,
            harness: binding.harness,
            text: request.text,
            ...choice,
            cwd,
            ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
            ...(request.fast === undefined ? {} : { fast: request.fast }),
          },
        },
        request.signal,
        expectedEpoch,
        undefined,
        check,
        assertClaim,
      );
    },
    async steer(request: SteerRequest, requestId: string = randomUUID()): Promise<SteerReceipt> {
      target(request.sandboxId);
      if (!request.text.trim() || Buffer.byteLength(request.text) > 262144) throw refusal("invalid_request");
      if (!request.conversationId) throw new MissingSteerConversation(provider);
      const receipt = await invoke<SteerReceipt>(
        { ...identity(requestId), op: "steer", conversationId: request.conversationId, text: request.text },
        undefined,
        undefined,
        undefined,
        (receipt) => {
          if (
            !receipt ||
            receipt.conversationId !== request.conversationId ||
            typeof receipt.promptId !== "string" ||
            !receipt.promptId
          )
            throw refusal("unavailable", requestId);
        },
      );
      return {
        conversationId: receipt.conversationId,
        promptId: receipt.promptId,
        ...(typeof receipt.mode === "string" ? { mode: receipt.mode } : {}),
      };
    },
    async interrupt(request: InterruptRequest, requestId: string = randomUUID()): Promise<void> {
      target(request.sandboxId);
      await invoke({
        ...identity(requestId),
        op: "interrupt",
        ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      });
    },
    async exec(request: ExecRequest, requestId: string = randomUUID()): Promise<ExecResult> {
      target(request.sandboxId);
      if (
        !request.command.trim() ||
        Buffer.byteLength(request.command) > 262144 ||
        request.detached ||
        (request.timeoutSeconds !== undefined &&
          (!Number.isInteger(request.timeoutSeconds) || request.timeoutSeconds < 1 || request.timeoutSeconds > 600))
      )
        throw refusal("invalid_request");
      const { signal, ...input } = request;
      if (UUID.test(requestId)) {
        requestId = requestId.toLowerCase();
        if (input.requestId !== undefined) input.requestId = requestId;
      }
      const result = await invoke<Extract<ExecResult, { detached: false }>>(
        {
          ...identity(requestId),
          op: "exec",
          input: {
            ...input,
            sandboxId,
            command: request.command,
            cwd: request.cwd ?? cwd,
            timeoutSeconds: request.timeoutSeconds ?? 120,
          },
        },
        signal,
        undefined,
        ((request.timeoutSeconds ?? 120) + EXEC_RESULT_GRACE_SECONDS) * 1000,
        (result) => {
          if (
            result?.detached !== false ||
            (result.exitCode !== null && !Number.isInteger(result.exitCode)) ||
            typeof result.stdout !== "string" ||
            typeof result.stderr !== "string" ||
            typeof result.timedOut !== "boolean" ||
            typeof result.truncated !== "boolean"
          )
            throw refusal("unavailable", requestId);
        },
      );
      return {
        detached: false,
        exitCode: result.exitCode,
        stdout: result.stdout.slice(0, 65536),
        stderr: result.stderr.slice(0, 65536),
        timedOut: result.timedOut,
        truncated: result.truncated || result.stdout.length > 65536 || result.stderr.length > 65536,
      };
    },
    async getPrompt(request: { sandboxId: string; promptId: string; signal?: AbortSignal }): Promise<PromptState> {
      target(request.sandboxId);
      return invoke({ ...identity(), op: "getPrompt", promptId: request.promptId }, request.signal);
    },
    async events(request: EventsRequest): Promise<EventPage> {
      target(request.sandboxId);
      // Runtime RPC currently offers forward raw journal pages only. Do not silently
      // pretend it supports the richer stored-history projection contract.
      if (
        request.direction === "backward" ||
        request.maxBytes !== undefined ||
        request.coalesce ||
        (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 1000))
      )
        throw refusal("invalid_request");
      return invoke(
        {
          ...identity(),
          op: "events",
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
          ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
        },
        request.signal,
      );
    },
  };
}

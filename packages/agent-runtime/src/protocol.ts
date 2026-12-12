// oxlint-disable-next-line landmines-style/no-comments -- Keep wire compatibility rules with the version constant.
/**
 * Bump the version only when an older runtime can no longer work with the new server.
 * Breaking changes include removing or renaming an op or field, changing a field's
 * type or meaning, making an optional field required, or changing authentication.
 * Adding optional fields an older runtime can ignore, or ops it never receives, is additive.
 */
export const PROTOCOL_VERSION = 1;

import type { AgentEvent, ExecRequest, Harness, OutputChunkRequest, PromptRequest, PromptStatus } from "@armada/core";
import type { DURABLE_ACTOR_PROTOCOL, DurableActorEvent } from "@armada/core/durable-agents";
import type { GitHubBrokerConfiguration } from "./github-broker.ts";
import type { ModelConnectionTestResult } from "./model-connection-test.ts";
export const MAX_COMMAND_RESPONSE_BYTES = 1_048_576;
export const AUTH_HEADER = "x-armada-runner-grant";
export type McpConnection =
  | { type: "http"; url: string; headers?: Record<string, string> }
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> };
/** Values are transient. Persist only revision; server owns refresh and grants. */
export interface McpConfiguration {
  revision: string;
  servers: Record<string, McpConnection>;
}
export interface ConfigureMcpRequest {
  op: "configureMcp";
  configuration: McpConfiguration;
}
export interface ConfigureMcpResult {
  revision: string;
}
export interface ExtendCommandAuthorityResult {
  epoch: string;
  expiresAt: number;
}
/** Trusted private control only; never a model tool or a public owner DTO. */
export interface OrchestratorEpochBinding {
  epoch: string;
  physicalGeneration: string;
}
interface InstallOrchestratorEpochRequest {
  op: "installOrchestratorEpoch";
  token: string;
  binding: OrchestratorEpochBinding;
  url: string;
}
interface ScrubOrchestratorEpochRequest {
  op: "scrubOrchestratorEpoch";
  tokenHash?: string;
}
export interface Grant {
  token: string;
  sandboxId: string;
  generation: string;
  expiresAt: number;
}
export type CheckpointIdentity = Pick<Grant, "sandboxId" | "generation">;
export type DriverEvent =
  | Omit<Extract<AgentEvent, { kind: "message" }>, "id" | "at" | "conversationId" | "promptId">
  | { kind: "other"; type: string; data: unknown; rawDiagnostic?: true };
export interface RuntimePromptRequest extends PromptRequest {
  /** Private native cwd supplied by the provider after server-side repository validation. */
  cwd?: string;
}
/** Trusted private bootstrap only, not a Provider.exec or runner HTTP request field. */
export interface ExecEnvironment {
  GH_TOKEN?: string;
  GITHUB_TOKEN?: string;
  HOME?: string;
  PATH?: string;
  GIT_CONFIG_GLOBAL?: string;
  GIT_TERMINAL_PROMPT?: "0";
}
export interface DurableActorEventDeliveryResult {
  id: string;
  status: "acked" | "failed";
  httpStatus?: number;
  error?: string;
}
export interface DurableActorDrainResult {
  drained: boolean;
  httpStatus?: number;
  error?: string;
}
export interface DurableActorHandler {
  readonly protocol: typeof DURABLE_ACTOR_PROTOCOL;
  readonly actorId: string;
  isReady(): boolean;
  deliverEvent(event: DurableActorEvent, signal?: AbortSignal): Promise<DurableActorEventDeliveryResult>;
  drain(signal?: AbortSignal): Promise<DurableActorDrainResult>;
  close(): Promise<void>;
}
export interface RunnerExecutionOptions {
  durableActor?: DurableActorHandler;
  enrolled?: boolean;
  workspaceHost?: import("./workspace-exec.ts").WorkspaceExecutionHost;
  prepareWorkspace?: () => Promise<void>;
  reportHarnessFailure?: (
    stage: import("../../core/src/runtime-startup-failure.ts").RuntimeHarnessFailureStage,
    error: unknown,
    requestId: string,
    reason?: string,
  ) => void;
  /** Set by enrolled main after checkpoint/native verification. Null conversation means a verified empty journal. */
  restoredFrom?: { epoch: string; watermark: number; conversationId: string | null };
  /** Only runtime bootstrap supplies this callback; RPC cannot supply credentials or destinations. */
  testModelConnection?: (
    harness: "claude" | "codex" | "opencode",
    model: string,
    signal: AbortSignal,
  ) => Promise<ModelConnectionTestResult>;
  configureGitHub?: (configuration: GitHubBrokerConfiguration | null) => Promise<void>;
  /** Private process-local callback, never accepted over runner HTTP. */
  refreshNativeSecrets?: () => void;
  exclusiveNativeAuth?: boolean;
  publishNativeAuth?: () => Promise<void>;
  execEnv?: ExecEnvironment;
  /** Validated non-secret bootstrap configuration, never accepted from RPC commands. */
  readableVariables?: Record<string, string>;
  credentialFreeBuilder?: boolean;
  ghConfigDir?: string;
  /** Trusted process-local installation path, never accepted through runtime commands. */
  githubToolsRoot?: string;
}
export interface DriverContext {
  request: RuntimePromptRequest;
  sessionId?: string;
  signal: AbortSignal;
  emit(event: DriverEvent): void;
  session(id: string, previousId?: string): void;
  mcp?: McpConfiguration;
}
export interface Turn {
  done: Promise<"finished" | "interrupted">;
  interrupt(): Promise<void>;
  steer(text: string): Promise<void>;
}
/** Native handshake only; there is deliberately no user text in this input. */
export type DriverResumeContext = Omit<DriverContext, "request" | "session" | "emit" | "sessionId"> & {
  request: Omit<RuntimePromptRequest, "text">;
  sessionId: string;
};
export interface Driver {
  /** Trusted bootstrap: only future native workload processes receive these values. */
  configureReadableVariables?(variables: Record<string, string>): void;
  /** Optional only when the native SDK can verify an existing session without a turn. */
  resumeSession?(context: DriverResumeContext): Promise<{ sessionId: string }>;
  start(context: DriverContext): Turn;
  close(): Promise<void>;
}
export interface IngestClient {
  append(batch: {
    sandboxId: string;
    generation: string;
    events: { sequence: number; event: AgentEvent }[];
  }): Promise<{ acknowledgedSequence: number }>;
}
export type RunnerRequest = { version: 1; requestId: string; sandboxId: string } & (
  | { op: "health" }
  | { op: "testModelConnection"; harness: "claude" | "codex" | "opencode"; model: string }
  | { op: "observeOrchestrator"; conversationId?: string }
  | {
      op: "resumeNativeSession";
      conversationId: string;
      expectedSessionId: string;
      input: Omit<RuntimePromptRequest, "text">;
    }
  | { op: "configureReadableVariables"; harness: Harness; variables: Record<string, string>; secretKeys?: string[] }
  | { op: "workspaceExec"; input: import("./workspace-exec.ts").WorkspaceExec }
  | { op: "installSkills"; input: import("./skills.ts").SkillInstallInput }
  | { op: "configureGitHub"; configuration: GitHubBrokerConfiguration | null }
  | { op: "extendCommandAuthority"; epoch: string; expiresAt: number }
  | { op: "resourceObservation" }
  | { op: "readGitWork"; directories: string[] }
  | { op: "readOutputs"; part?: OutputChunkRequest | null }
  | ConfigureMcpRequest
  | InstallOrchestratorEpochRequest
  | ScrubOrchestratorEpochRequest
  | { op: "prompt"; input: RuntimePromptRequest }
  | { op: "getPrompt"; promptId: string }
  | { op: "steer"; conversationId: string; text: string }
  | { op: "interrupt"; conversationId?: string }
  | { op: "events"; cursor?: string; limit?: number; conversationId?: string }
  | { op: "exec"; input: ExecRequest }
  | { op: "getExec"; processId: number }
  | { op: "checkpoint" }
  | { op: "deliverDurableEvent"; event: DurableActorEvent }
  | { op: "drainDurableActor" }
);
export interface StoredPrompt {
  promptId: string;
  conversationId: string;
  status: PromptStatus;
  request: RuntimePromptRequest;
}

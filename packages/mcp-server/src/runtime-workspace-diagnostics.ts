import type { AgentEvent } from "@armada/core";
import type { RuntimeSessionScope } from "./runtime-enrolment.ts";

const commandPattern =
  /^(?:workspace_(?:health_[a-f0-9-]{36}_[0-9]+|[0-9]+_(?:repository|init)_[0-9]+_[0-9]+)|docker_checkout_[a-f0-9-]{36})$/;

export function logWorkspaceCommand(
  { sandboxId, epoch }: RuntimeSessionScope,
  commandId: string,
  stage:
    | "admitted"
    | "admission_replayed"
    | "sent_poll"
    | "sent_socket"
    | "result_acknowledged"
    | "observed"
    | "wait_ended",
  observedAtMs: number,
  timings?: { durationMs?: number; resultReads?: number; resultReadMs?: number },
) {
  if (!commandPattern.test(commandId)) return;
  try {
    console.info(
      JSON.stringify({
        event: "runtime_workspace_command",
        sandboxId,
        epoch,
        commandId,
        stage,
        observedAtMs,
        ...timings,
      }),
    );
  } catch {}
}

const MAX_REPOSITORY_TIMING_MS = 3_600_000;
const REPOSITORY_TIMING_KEYS = ["prepareMs", "startMs", "runMs", "drainMs", "finalizeMs"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readTimingMs(timing: Record<string, unknown>, key: (typeof REPOSITORY_TIMING_KEYS)[number]) {
  if (!Object.hasOwn(timing, key)) return undefined;
  const value = timing[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_REPOSITORY_TIMING_MS) {
    return undefined;
  }
  return value === 0 ? 0 : value;
}

function readRepositoryTiming(epoch: string, event: Extract<AgentEvent, { kind: "other" }>) {
  try {
    if (!Object.hasOwn(event, "data")) return undefined;
    const data: unknown = event.data;
    if (
      !isRecord(data) ||
      !Object.hasOwn(data, "phase") ||
      !Object.hasOwn(data, "index") ||
      !Object.hasOwn(data, "attempt") ||
      !Object.hasOwn(data, "status") ||
      !Object.hasOwn(data, "timing")
    ) {
      return undefined;
    }
    const { phase, index, attempt, status, timing: rawTiming } = data;
    if (
      phase !== "repository" ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > 100 ||
      (attempt !== 0 && attempt !== 1) ||
      (status !== "finished" && status !== "failed") ||
      event.id !== `workspace_workspace_${epoch}_repository_${index}_${attempt}_${status}`
    ) {
      return undefined;
    }
    if (
      !isRecord(rawTiming) ||
      Object.keys(rawTiming).length !== REPOSITORY_TIMING_KEYS.length ||
      Reflect.ownKeys(rawTiming).length !== REPOSITORY_TIMING_KEYS.length
    ) {
      return undefined;
    }
    const prepareMs = readTimingMs(rawTiming, "prepareMs");
    const startMs = readTimingMs(rawTiming, "startMs");
    const runMs = readTimingMs(rawTiming, "runMs");
    const drainMs = readTimingMs(rawTiming, "drainMs");
    const finalizeMs = readTimingMs(rawTiming, "finalizeMs");
    if (
      prepareMs === undefined ||
      startMs === undefined ||
      runMs === undefined ||
      drainMs === undefined ||
      finalizeMs === undefined ||
      prepareMs + startMs + runMs + drainMs + finalizeMs > MAX_REPOSITORY_TIMING_MS
    ) {
      return undefined;
    }
    return { prepareMs, startMs, runMs, drainMs, finalizeMs };
  } catch {
    return undefined;
  }
}

export function logWorkspaceExecution(scope: RuntimeSessionScope, event: AgentEvent) {
  if (event.kind !== "other" || event.type !== "armada/workspaceStep") return;
  const match = /^workspace_(workspace_([0-9]+)_(?:repository|init)_[0-9]+_[0-9]+)_(running|finished|failed)$/.exec(
    event.id,
  );
  if (!match || match[2] !== scope.epoch) return;
  const timing = readRepositoryTiming(scope.epoch, event);
  try {
    console.info(
      JSON.stringify({
        event: "runtime_workspace_execution",
        sandboxId: scope.sandboxId,
        epoch: scope.epoch,
        commandId: match[1],
        stage: match[3],
        runtimeAtMs: event.at,
        ...(timing ? { timing } : {}),
      }),
    );
  } catch {}
}

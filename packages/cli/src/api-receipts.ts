import { CREDENTIAL_KINDS } from "@armada/core";
import { sandboxOperations } from "@armada/core/contract";

export function parseApiReceipt(path: string, value: unknown) {
  const { sendPrompt, steerSandbox } = sandboxOperations;
  if (path === sendPrompt.route.path || path === steerSandbox.route.path) {
    const operation = path === sendPrompt.route.path ? sendPrompt : steerSandbox;
    const receipt = operation.output.safeParse(value);
    if (!receipt.success) return null;
    // The contract allows empty strings, but the CLI needs usable IDs for confirmation.
    const { id, promptId, conversationId } = receipt.data;
    return id && promptId && conversationId ? receipt.data : null;
  }
  return validApiReceipt(path, value) ? value : null;
}

function validApiReceipt(path: string, value: unknown): boolean {
  if (!record(value)) return false;
  const text = (key: string) => typeof value[key] === "string" && value[key] !== "";
  const bool = (key: string) => typeof value[key] === "boolean";
  switch (path) {
    case "/api/v1/creds/list": {
      const accounts = (rows: unknown) => Array.isArray(rows) && rows.every(validAccount);
      return (
        accounts(value.user) &&
        Array.isArray(value.orgs) &&
        value.orgs.every(
          (org) =>
            record(org) && typeof org.name === "string" && typeof org.role === "string" && accounts(org.credentials),
        )
      );
    }
    case "/api/v1/sandbox/stop":
      return text("id") && typeof value.status === "string" && ["stopping", "stopped", "failed"].includes(value.status);
    case "/api/v1/sandbox/interrupt":
      return text("id") && value.interrupted === true;
    case "/api/v1/sandbox/exec":
      return (
        text("id") &&
        (value.exitCode === null || Number.isInteger(value.exitCode)) &&
        typeof value.stdout === "string" &&
        typeof value.stderr === "string" &&
        bool("timedOut") &&
        bool("truncated")
      );
    case "/api/v1/sandbox/status":
    case "/api/v1/sandbox/wait":
      return (
        text("id") &&
        member(value.status, ["starting", "ready", "running", "stopping", "stopped", "failed", "deleted"]) &&
        bool("settled") &&
        validPrompt(value.prompt) &&
        (path !== "/api/v1/sandbox/wait" || bool("timedOut"))
      );
    case "/api/v1/logs/read":
      return (
        Array.isArray(value.events) &&
        value.events.every(validEvent) &&
        (value.cursor === null || typeof value.cursor === "string") &&
        bool("hasMore") &&
        (value.settled === undefined || bool("settled"))
      );
    case "/api/v1/golden/list":
      return (
        Array.isArray(value.goldens) &&
        value.goldens.every(
          (row) =>
            record(row) &&
            typeof row.name === "string" &&
            member(row.provider, ["boat", "modal", "docker"]) &&
            (row.visibility === undefined || member(row.visibility, ["org", "private"])) &&
            record(row.config) &&
            Array.isArray(row.config.repos),
        )
      );
    case "/api/v1/org/list":
      return (
        Array.isArray(value.orgs) &&
        value.orgs.every(
          (row) =>
            record(row) && typeof row.id === "string" && typeof row.name === "string" && typeof row.role === "string",
        )
      );
    default:
      return true;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function member(value: unknown, choices: readonly string[]): boolean {
  return typeof value === "string" && choices.includes(value);
}

function validAccount(row: unknown) {
  if (!record(row) || typeof row.kind !== "string" || !Object.hasOwn(CREDENTIAL_KINDS, row.kind)) return false;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (
    ["createdAt", "exhaustedUntil", "name", "status", "id"].some(
      (key) => row[key] != null && typeof row[key] !== "string",
    )
  )
    return false;
  if (["maxAgents", "runningAgents", "waitingAgents"].some((key) => row[key] != null && !count(row[key]))) return false;
  if (row.modelLimits != null && (!record(row.modelLimits) || !Object.values(row.modelLimits).every(count)))
    return false;
  if (
    row.modelCounts != null &&
    (!record(row.modelCounts) ||
      !Object.values(row.modelCounts).every(
        (entry) => record(entry) && count(entry.runningAgents) && count(entry.waitingAgents),
      ))
  )
    return false;
  const spend = row.monthlySpend;
  if (spend != null && (!record(spend) || typeof spend.usd !== "string" || !count(spend.unpricedTurns))) return false;
  const quota = row.quota;
  return (
    quota == null ||
    (record(quota) &&
      Array.isArray(quota.windows) &&
      quota.windows.every(
        (window) =>
          record(window) &&
          typeof window.id === "string" &&
          typeof window.kind === "string" &&
          typeof window.label === "string" &&
          (window.model == null || typeof window.model === "string") &&
          (window.usedPercent == null || typeof window.usedPercent === "number") &&
          (window.resetsAt == null || typeof window.resetsAt === "string"),
      ))
  );
}

function validPrompt(value: unknown): boolean {
  if (value === null) return true;
  return (
    record(value) &&
    typeof value.promptId === "string" &&
    (value.conversationId === null || typeof value.conversationId === "string") &&
    member(value.state, ["queued", "running", "finished", "interrupted", "failed"]) &&
    (value.reason === null || typeof value.reason === "string") &&
    (value.rateLimit == null ||
      (record(value.rateLimit) &&
        typeof value.rateLimit.message === "string" &&
        typeof value.rateLimit.retryCount === "number" &&
        typeof value.rateLimit.totalWaitMs === "number"))
  );
}

function validEvent(value: unknown): boolean {
  if (!record(value) || typeof value.id !== "string" || typeof value.at !== "number") return false;
  if (value.kind === "other") {
    if (value.type === "armada/modelRateLimit" && record(value.data) && typeof value.data.message === "string")
      return typeof value.data.retryCount === "number" && typeof value.data.totalWaitMs === "number";
    return typeof value.type === "string";
  }
  if (value.kind === "message" || value.kind === "prompt" || value.kind === "steer")
    return typeof value.text === "string";
  return false;
}

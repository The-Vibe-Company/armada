import { isSandboxPlacementProvider } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";

export type DurableBackingState = "ordinary" | "durable" | "unknown";

export const DURABLE_HOST_DRIVING_REFUSAL =
  "This sandbox backs a durable agent. Commands and direct messages are disabled here; logs and manual stop remain available.";

export const UNKNOWN_HOST_DRIVING_REFUSAL =
  "This sandbox's durable agent backing could not be verified. Commands and direct messages are disabled; logs and manual stop remain available.";

export function classifyDurableBacking(sandboxId: string, row: Record<string, unknown>) {
  if (!sandboxId || !Object.hasOwn(row, "durable_agent_sandboxes")) return "unknown" satisfies DurableBackingState;
  const link = row.durable_agent_sandboxes;
  if (link === null) return "ordinary" satisfies DurableBackingState;
  if (typeof link !== "object" || Array.isArray(link) || !Object.hasOwn(link, "sandbox_id"))
    return "unknown" satisfies DurableBackingState;
  const linkedId = (link as Record<string, unknown>).sandbox_id;
  return (typeof linkedId === "string" && linkedId === sandboxId ? "durable" : "unknown") satisfies DurableBackingState;
}

export function hostDrivingRefusal(sandbox: {
  provider: string | null;
  durableBacking?: DurableBackingState | undefined;
}) {
  if (!isSandboxPlacementProvider(sandbox.provider) || capabilities(sandbox.provider).launchSource !== "host") {
    return null;
  }
  if (sandbox.durableBacking === "ordinary") return null;
  return sandbox.durableBacking === "durable" ? DURABLE_HOST_DRIVING_REFUSAL : UNKNOWN_HOST_DRIVING_REFUSAL;
}

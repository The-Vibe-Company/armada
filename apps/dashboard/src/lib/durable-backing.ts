import { isSandboxPlacementProvider } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";

export type DurableBackingState = "ordinary" | "durable" | "unknown";

export const DURABLE_HOST_DRIVING_REFUSAL =
  "This sandbox backs a durable agent. Commands, direct messages, and relay access are disabled here.";

export const UNKNOWN_HOST_DRIVING_REFUSAL =
  "This sandbox's durable agent backing could not be verified. Commands, direct messages, and relay access are disabled here.";

export function classifyDurableBacking(sandboxId: string, row: Record<string, unknown>) {
  let state: DurableBackingState = "unknown";
  if (!sandboxId || !Object.hasOwn(row, "durable_agent_sandboxes")) return state;
  const link = row.durable_agent_sandboxes;
  if (link === null) state = "ordinary";
  else if (typeof link === "object" && !Array.isArray(link) && Object.hasOwn(link, "sandbox_id")) {
    if ((link as Record<string, unknown>).sandbox_id === sandboxId) state = "durable";
  }
  return state;
}

export function hostDrivingRefusal(sandbox: {
  provider: string | null;
  durableBacking?: DurableBackingState | undefined;
}) {
  if (!isSandboxPlacementProvider(sandbox.provider) || capabilities(sandbox.provider).launchSource !== "host")
    return null;
  if (sandbox.durableBacking === "ordinary") return null;
  return sandbox.durableBacking === "durable" ? DURABLE_HOST_DRIVING_REFUSAL : UNKNOWN_HOST_DRIVING_REFUSAL;
}

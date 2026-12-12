import { isRecord } from "../packages/core/src/record.ts";

export function smokeHostRefusal(inventory: unknown, hostId: string) {
  if (!isRecord(inventory) || !Array.isArray(inventory.hosts)) return "invalid_response";
  let state: string | undefined;
  for (const host of inventory.hosts) {
    if (!isRecord(host) || typeof host.id !== "string" || typeof host.state !== "string") return "invalid_response";
    if (host.id.toLowerCase() !== hostId.toLowerCase()) continue;
    if (state !== undefined) return "invalid_response";
    state = host.state;
  }
  switch (state) {
    case undefined:
      return "docker_host_unlisted";
    case "pending":
      return "docker_host_pending";
    case "revoked":
      return "docker_host_revoked";
    case "online":
    case "offline":
    case "draining":
      return;
    default:
      return "invalid_response";
  }
}

export function modalSmokeSetupFailed(status: { settled?: boolean; statusMessage?: string | null }) {
  return status.settled === true && status.statusMessage === "Modal launch setup failed.";
}

export function modalSmokeSetupReason(reason: unknown) {
  if (
    typeof reason === "string" &&
    /^(?:invalid_modal_initial_turn|modal_initial_turn_(?:unavailable|budget_exhausted|environment_refused|workspace_refused|skills_refused|mcp_refused|scoped_access_unavailable|scoped_reference_refused|refused|unclassified))$/.test(
      reason,
    )
  )
    return reason;
}

export async function observeSmokeLaunch<T>(
  until: number,
  io: { now(): number; sleep(ms: number): Promise<void> },
  read: (timeoutMs: number) => Promise<T | undefined>,
) {
  let remaining = until - io.now();
  while (remaining > 0) {
    const result = await read(remaining);
    remaining = until - io.now();
    if (result !== undefined && remaining >= 0) return result;
    if (remaining > 0) await io.sleep(Math.min(1_000, remaining));
    remaining = until - io.now();
  }
}

import { sandboxControlRefusal } from "@armada/core";

export function sandboxFailure(path: string, status: number, serverCode: unknown, serverMessage: unknown) {
  if (
    !/^\/api\/v1\/sandbox\/(?:list|status|recovery|advice|report|bind-credential|send|steer|interrupt|exec|stop|extend|wait)$/.test(
      path,
    ) &&
    !/^\/api\/v1\/sandboxes\/[0-9a-f-]+(?:\?.*)?$/i.test(path) &&
    path !== "/api/v1/logs/read"
  )
    return undefined;
  if (status === 401) return undefined;
  const inspect = "Run armada ls --json to find a visible sandbox ID and check its state and selected organization.";
  const help: Record<string, string> = {
    sandbox_terminal: `This sandbox cannot accept this operation. Start a new sandbox on the same branch. ${inspect}`,
    not_found: `Sandbox not found or not accessible. ${inspect}`,
    forbidden:
      "Sandbox access denied. Check your organization membership and ask the sandbox owner or an org admin for access.",
    invalid_request: `The server rejected the sandbox request. Check arguments with armada COMMAND --help (replace COMMAND with the command you ran). ${inspect}`,
    sandbox_retention_ended:
      "This sandbox's local retention period has ended, so its disk was removed. Launch a new sandbox.",
    conflict: `The sandbox state conflicts with this operation. ${inspect} Wait for any start/stop operation to settle before retrying.`,
    sandbox_not_ready: `The sandbox is not ready for this operation. ${inspect} Wait until it is ready before sending another request.`,
    no_running_turn:
      "No turn is running. Check armada info ID; use armada prompt ID TEXT to start a turn without --steer.",
    unsupported: `This operation is not supported by the selected sandbox provider or harness. ${inspect}`,
    credential_refused:
      "The selected account cannot be used. Check that it is active, accessible, and supports this agent and current model with armada account ls.",
    credential_binding_required:
      "The sandbox needs an account binding. Ask its owner to inspect armada account ls and use armada bind-credential after stopping safely.",
    credential_binding_unsupported:
      "This native Boat sandbox cannot refresh model accounts safely yet. Launch a new sandbox using the chosen account; existing work is unchanged.",
    credential_binding_unsafe:
      "Wait for the turn or lifecycle operation to finish and inspect retained-work warnings before retrying as the owner. The account was not changed.",
    provider_not_configured: "The sandbox provider is not configured. Ask an org admin to check armada org setup.",
    rate_limited:
      "Sandbox request rate limited. Wait before retrying; inspect sandbox state first if this was a mutation.",
  };
  const code =
    status === 404
      ? "not_found"
      : status === 403
        ? "forbidden"
        : typeof serverCode === "string" && Object.hasOwn(help, serverCode)
          ? serverCode
          : status === 400
            ? "invalid_request"
            : status === 409
              ? "conflict"
              : status === 429
                ? "rate_limited"
                : "unavailable";
  const bindingReasons: Record<string, string> = {
    "This sandbox is already bound; its account cannot change.":
      "This sandbox is already bound; its account cannot change. Run armada info ID to inspect the existing binding; keep that account.",
    "The Modal workspace is already bound; its account cannot change.":
      "The Modal workspace is already bound; its account cannot change. Run armada info ID to inspect the existing binding; keep that account.",
    "The workspace was bound concurrently; no account change was made.":
      "The workspace was bound concurrently; no account change was made. Run armada info ID to inspect the winning binding before continuing.",
  };
  const bindingReason =
    path === "/api/v1/sandbox/bind-credential" &&
    status === 409 &&
    typeof serverMessage === "string" &&
    Object.hasOwn(bindingReasons, serverMessage)
      ? bindingReasons[serverMessage]
      : undefined;
  const execReasons: Record<string, string> = {
    "Application-secret exposed sandboxes cannot execute commands or restore retained disks.":
      "Application-secret exposed sandboxes cannot execute commands or restore retained disks. Use armada prompt to instruct the running agent, or launch a sandbox without application secrets for shell exec.",
  };
  const execReason =
    path === "/api/v1/sandbox/exec" &&
    status === 409 &&
    serverCode === "conflict" &&
    typeof serverMessage === "string" &&
    Object.hasOwn(execReasons, serverMessage)
      ? execReasons[serverMessage]
      : undefined;
  const controlReason =
    ["sandbox_terminal", "invalid_request", "conflict"].includes(String(serverCode)) &&
    typeof serverMessage === "string" &&
    ["boat", "modal", "docker"].some((provider) =>
      ["stopped", "failed", "expired", "deleted", "removed"].some((state) =>
        [false, true].some((runtime) =>
          [null, "checkpoint_failed_disk_not_retained"].some((preservationNote) =>
            [null, "idle_paused"].some(
              (statusReason) =>
                sandboxControlRefusal(
                  { provider, status: state, boatRuntime: runtime, preservationNote, statusReason },
                  new Date(0),
                  "exec",
                ) === serverMessage,
            ),
          ),
        ),
      ),
    )
      ? serverMessage
      : undefined;
  const validationMessage =
    status === 400 && serverCode === "invalid_request" && typeof serverMessage === "string" && serverMessage.trim()
      ? serverMessage.trim()
      : undefined;
  return {
    code,
    exitCode: code === "invalid_request" ? (2 as const) : (1 as const),
    message:
      controlReason ??
      bindingReason ??
      execReason ??
      validationMessage ??
      help[code] ??
      `Sandbox operation failed (${status}). Check access and sandbox status. ${inspect} A mutation may already have been accepted; check its outcome before retrying.`,
  };
}

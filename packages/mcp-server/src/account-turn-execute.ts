import { type SendResult, sandboxOperations } from "@armada/core/contract";
import type { Caller } from "./caller.ts";
import type { ControlOptions } from "./control-options.ts";
import type { DataSource, ScopedData } from "./data.ts";
import type { RuntimeFollowupInput } from "./runtime-followup.ts";
import type { RuntimeTurnClaim } from "./runtime-resume.ts";
import { checkSandboxControl, visibleSandbox } from "./sandbox-control-refusal.ts";
import { ToolError } from "./tool-error.ts";

export type TurnContext = Pick<ControlOptions, "dockerControls" | "runtimeSend"> & {
  caller: Caller;
  data: ScopedData;
  now(): Date;
};

export function requireSendResult(
  value: unknown,
  input?: Pick<RuntimeFollowupInput, "id" | "request_id">,
): asserts value is SendResult {
  const receipt = sandboxOperations.sendPrompt.output.safeParse(value);
  if (!receipt.success) throw new ToolError("internal", "Output validation error for tool send.");
  if (!input) return;
  const { id, requestId } = receipt.data;
  // The queue normalizes UUIDs and can generate a key when the caller omitted it.
  if (
    id.toLowerCase() !== input.id.toLowerCase() ||
    (requestId !== undefined &&
      input.request_id !== undefined &&
      requestId !== input.request_id &&
      requestId !== input.request_id.toLowerCase())
  )
    throw new ToolError("internal", "Send receipt does not match the requested turn.");
}

export const dispatchTurn: (
  context: TurnContext,
  input: RuntimeFollowupInput,
  authority: "direct" | RuntimeTurnClaim,
) => Promise<SendResult> = async (context, input, authority) => {
  const { caller, data, dockerControls, runtimeSend } = context;
  if (authority !== "direct") await checkSandboxControl(context, input.id, "send");
  const routed = await dockerControls?.invoke(
    caller,
    "send",
    { ...input },
    authority === "direct" ? undefined : { claim: authority },
  );
  if (routed?.handled) {
    requireSendResult(routed.result);
    return routed.result;
  }
  await visibleSandbox(data, input.id);
  if (!runtimeSend) throw new ToolError("unsupported", "Runtime follow-up is unavailable.");
  return authority === "direct"
    ? runtimeSend(caller, input)
    : runtimeSend(caller, input, authority, { fromQueue: true });
};

export function createTurnExecutor(
  data: DataSource,
  services: Pick<ControlOptions, "dockerControls" | "runtimeSend" | "now">,
) {
  const now = services.now ?? (() => new Date());
  return (caller: Caller, input: RuntimeFollowupInput, claim: RuntimeTurnClaim) =>
    dispatchTurn({ ...services, caller, data: data(caller), now }, input, claim);
}

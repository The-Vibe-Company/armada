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

export function requireSendResult(value: unknown): asserts value is SendResult {
  if (!sandboxOperations.sendPrompt.output.safeParse(value).success)
    throw new ToolError("internal", "Output validation error for tool send.");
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
  {
    dockerControls,
    runtimeSend,
    now = () => new Date(),
  }: Pick<ControlOptions, "dockerControls" | "runtimeSend" | "now">,
) {
  return (caller: Caller, input: RuntimeFollowupInput, claim: RuntimeTurnClaim) =>
    dispatchTurn(
      {
        caller,
        data: data(caller),
        now,
        ...(dockerControls ? { dockerControls } : {}),
        ...(runtimeSend ? { runtimeSend } : {}),
      },
      input,
      claim,
    );
}

import { isRecord } from "@armada/core";
import { type RelayTicketRequest, relayTicketResponse, sandboxOperations } from "@armada/core/contract";
import { ControlError, type createControlClient } from "./control.ts";
import { describeFailure } from "./failure.ts";
import type { SendArgs } from "./model-choice.ts";

export class GatewayError extends Error {
  override readonly name = "GatewayError";
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sandboxGateway(control: ReturnType<typeof createControlClient>) {
  async function request(route: string, body: Record<string, unknown>) {
    try {
      return await control.post<unknown>(route, body);
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      const unconfirmed = error.outcomeUnknown || (!error.code && (error.status === 408 || (error.status ?? 0) >= 500));
      const code =
        unconfirmed && (route === "sandbox/send" || route === "sandbox/steer") ? "outcome_unknown" : error.code;
      throw new GatewayError(describeFailure(code)?.hint ?? error.message, error.status, code);
    }
  }

  async function post(route: string, body: Record<string, unknown>): Promise<unknown> {
    const result = await request(route, body);
    if (!isRecord(result)) throw new GatewayError("The Armada server sent something unreadable.");
    return result;
  }

  return {
    logs: (
      sandboxId: string,
      since?: string | null,
      read: {
        all?: true;
        limit?: number;
        maxBytes?: number;
        direction?: "forward" | "backward";
        coalesce?: boolean;
      } = {},
    ) => post("logs/read", { id: sandboxId, ...(since ? { cursor: since } : {}), ...read }),
    status: (sandboxId: string, promptId?: string) =>
      post("sandbox/status", { id: sandboxId, ...(promptId ? { prompt_id: promptId } : {}) }),
    stop: (sandboxId: string) => post("sandbox/stop", { id: sandboxId }),
    async delete(sandboxId: string) {
      const receipt = await control.deleteSandbox(sandboxId);
      if (!isRecord(receipt) || receipt.id !== sandboxId.toLowerCase() || receipt.status !== "deleted") {
        throw new ControlError("The delete request could not be confirmed.", undefined, undefined, {
          outcomeUnknown: true,
        });
      }
    },
    async extend(sandboxId: string, ttlSeconds: number) {
      const receipt = await control.post("sandbox/extend", { id: sandboxId, ttlSeconds });
      if (
        !isRecord(receipt) ||
        receipt.id !== sandboxId.toLowerCase() ||
        typeof receipt.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(receipt.expiresAt)) ||
        receipt.ttlSeconds !== ttlSeconds
      ) {
        throw new ControlError(
          "The extension could not be confirmed. Reload the sandbox to check its deadline before trying again.",
          undefined,
          undefined,
          { outcomeUnknown: true },
        );
      }
    },
    async send(sandboxId: string, prompt: string, override: SendArgs = {}, requestId?: string) {
      const receipt = sandboxOperations.sendPrompt.output.safeParse(
        await request("sandbox/send", {
          id: sandboxId,
          prompt,
          ...override,
          ...(requestId ? { request_id: requestId } : {}),
        }),
      );
      if (
        !receipt.success ||
        receipt.data.id.toLowerCase() !== sandboxId.toLowerCase() ||
        (requestId &&
          receipt.data.requestId !== undefined &&
          receipt.data.requestId !== requestId &&
          receipt.data.requestId !== requestId.toLowerCase())
      )
        throw new GatewayError("The send could not be confirmed.", undefined, "outcome_unknown");
      return receipt.data;
    },
    async steer(sandboxId: string, text: string) {
      const receipt = sandboxOperations.steerSandbox.output.safeParse(
        await request("sandbox/steer", { id: sandboxId, text }),
      );
      if (!receipt.success || receipt.data.id.toLowerCase() !== sandboxId.toLowerCase())
        throw new GatewayError("The steer could not be confirmed.", undefined, "outcome_unknown");
      return receipt.data;
    },
    interrupt: (sandboxId: string) => post("sandbox/interrupt", { id: sandboxId }),
    exec: (sandboxId: string, command: string, timeoutSeconds?: number) =>
      post("sandbox/exec", {
        id: sandboxId,
        command,
        ...(timeoutSeconds === undefined ? {} : { timeout_seconds: timeoutSeconds }),
      }),
    async relayTicket(sandboxId: string, input: RelayTicketRequest) {
      const parsed = relayTicketResponse.safeParse(
        await post(`sandboxes/${encodeURIComponent(sandboxId)}/relay-ticket`, input),
      );
      if (!parsed.success) throw new GatewayError("The Armada server sent an unreadable relay ticket.");
      return parsed.data;
    },
  };
}

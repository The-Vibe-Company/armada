import { z } from "zod";
import type { GoldenErrorCode } from "../golden-config.ts";
import { SANDBOX_STATUSES } from "./sandbox.ts";

export const modalLaunchReceipt = z.strictObject({
  sandbox: z.strictObject({
    id: z.uuid().describe("Armada sandbox ID."),
    status: z.enum(SANDBOX_STATUSES),
  }),
});

export type ModalLaunchReceipt = z.infer<typeof modalLaunchReceipt>;

const admissionReceipts = new Map([
  ["boat", modalLaunchReceipt],
  ["modal", modalLaunchReceipt],
  ["docker", modalLaunchReceipt],
]);

export function parseLaunchAdmissionReceipt(provider: string, value: unknown) {
  const parsed = admissionReceipts.get(provider)?.safeParse(value);
  return parsed?.success ? parsed.data : undefined;
}

export const launchEnvelope = z.strictObject({
  sandbox: z
    .object({
      id: z.string().describe("Armada sandbox ID: pass it as `id` to status, send, wait, logs, exec and stop."),
      provider: z.string(),
      providerSandboxId: z.string(),
      status: z.string(),
      externalRef: z.string().optional().describe("Opaque caller reference, when provided."),
    })
    .passthrough(),
  golden: z
    .object({ id: z.string(), name: z.string() })
    .passthrough()
    .nullable()
    .describe("The selected Boat or Modal launch snapshot. Null for Docker launches."),
  promptId: z.string().nullable(),
  conversationId: z.string().nullable(),
  ttlSeconds: z.number(),
  expiresAt: z.string().nullable(),
  github: z.object({ status: z.string() }).passthrough(),
  helper: z.object({ status: z.string() }).passthrough().nullable(),
  runtime: z.object({ kind: z.literal("armada"), epoch: z.string() }).nullable(),
  armadaAccess: z.object({ enabled: z.literal(true), maxActiveChildren: z.number().int() }).optional(),
});

export const pinnedModalLaunchReceipt = modalLaunchReceipt.extend({
  sandbox: modalLaunchReceipt.shape.sandbox.extend({
    templateManifest: z.object({
      templateId: z.string(),
      revision: z.number(),
      revisionId: z.string(),
      golden: z.object({ id: z.string(), orgId: z.string(), provider: z.literal("modal") }),
      account: z.object({ id: z.string(), version: z.number(), model: z.string().optional() }),
      definition: z.record(z.string(), z.unknown()),
      variables: z.record(z.string(), z.string()),
      resolvedSkills: z.array(z.string()).optional(),
    }),
  }),
});
export const launchResponse = z.union([modalLaunchReceipt, pinnedModalLaunchReceipt, launchEnvelope]);
export type PinnedModalLaunchReceipt = z.infer<typeof pinnedModalLaunchReceipt>;

export type LaunchEnvelope = z.infer<typeof launchEnvelope>;

const TEMPLATE_LAUNCH_STATES = ["claimed", "allocating", "succeeded", "failed", "reconciling"] as const;

const TEMPLATE_LAUNCH_RECEIPT = z
  .object({
    requestId: z.string().describe("The durable request. Replay the same requestKey to read it again."),
    state: z.enum(TEMPLATE_LAUNCH_STATES),
    id: z.string().describe("Armada sandbox ID reserved for this request."),
    reason: z.string().nullable().optional(),
    message: z.string().optional(),
    provider: z.string().optional(),
    providerSandboxId: z.string().optional(),
    status: z.string().optional(),
    promptId: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
  })
  .passthrough()
  .describe("A recorded launch request.");

const GOLDEN_ERROR_CODES = [
  "invalid_config",
  "forbidden",
  "not_found",
  "conflict",
  "setup_failed",
  "snapshot_failed",
  "build_failed",
] as const satisfies readonly GoldenErrorCode[];
const goldenCodesComplete: [Exclude<GoldenErrorCode, (typeof GOLDEN_ERROR_CODES)[number]>] extends [never]
  ? true
  : never = true;
void goldenCodesComplete;

const TEMPLATE_LAUNCH_REFUSAL = z
  .strictObject({
    state: z.literal("failed"),
    reason: z.enum(GOLDEN_ERROR_CODES),
    message: z.string(),
  })
  .describe("Snapshot admission refused the launch before a request was recorded. Nothing was launched.");

export const templateLaunchResponse = z
  .union([TEMPLATE_LAUNCH_RECEIPT, TEMPLATE_LAUNCH_REFUSAL])
  .describe("A receipt has requestId; a pre-admission refusal has none.");

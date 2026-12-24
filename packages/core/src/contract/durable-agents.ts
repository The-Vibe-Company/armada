import { z } from "zod";
import { DEFAULT_DURABLE_IDLE_TIMEOUT_SECONDS, DEFAULT_DURABLE_STATE_DIR } from "../durable-agents.ts";
import { assertDurableVolumeSupported, capabilities } from "../machine-capabilities.ts";
import { CONTROL_BODY_MAX_BYTES } from "../public-control-routes.ts";
import { SANDBOX_PLACEMENT_PROVIDERS } from "../sandbox-provider.ts";
import { SANDBOX_STATUSES } from "../sandbox-statuses.ts";
import { sandboxStatusErrors, stopSandboxErrors } from "./failures.ts";
import type { Operation } from "./index.ts";
import { launchExternalRef } from "./launch.ts";
import { modelRateLimitOutput } from "./sandbox.ts";

export * from "../durable-agents.ts";
export { assertDurableVolumeSupported };

const id = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const provider = z
  .enum(SANDBOX_PLACEMENT_PROVIDERS)
  .refine((value) => capabilities(value).durableVolume, "Provider does not support durable volumes.");
const externalRef = launchExternalRef.unwrap();
const org = externalRef.regex(/\S/).describe("Organization slug or UUID.").optional();
const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const eventLabel = externalRef.max(128).regex(/\S/);
const positiveInt = z.int32().positive();

const reservedMounts = [
  "/bin",
  "/dev",
  "/etc",
  "/home/user",
  "/lib",
  "/lib64",
  "/opt/armada",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
];
export const durableStateDir = z
  .string()
  .max(4095)
  .regex(/^(?:\/[A-Za-z0-9._-]{1,255})+$/, "Use an absolute POSIX path with nonempty components.")
  .refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "Use a normalized path.")
  .refine(
    (path) =>
      !reservedMounts.some((root) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`)),
    "Choose a mount path outside system and Armada runtime directories.",
  );

const argument = z.string().refine((value) => !value.includes("\0"), "Arguments cannot contain NUL bytes.");
const entrypoint = z.tuple([argument.regex(/\S/, "An executable is required.")], argument);
const event = {
  type: eventLabel,
  payload: z.json(),
};

export const durableActorEvent = z.strictObject({ id, idempotencyKey, ...event });
export type DurableActorEvent = z.infer<typeof durableActorEvent>;

export const durableAgentModelAccountIds = z.array(id).max(8);
const accountFields = {
  orgSubscriptionAccess: z.boolean().default(false),
  modelAccountIds: durableAgentModelAccountIds.default([]),
};
export const updateDurableAgentAccountsRequest = z.strictObject({
  orgSubscriptionAccess: z.boolean().optional(),
  modelAccountIds: durableAgentModelAccountIds.optional(),
});
export type UpdateDurableAgentAccountsRequest = z.input<typeof updateDurableAgentAccountsRequest>;

export const durableAgentImageSource = z.union([
  z.strictObject({ templateId: id, templateRevision: z.int32().positive() }),
  z.strictObject({ goldenId: id }),
]);
export type DurableAgentImageSource = z.infer<typeof durableAgentImageSource>;
export const updateDurableAgentImageRequest = z.strictObject({
  expectedGeneration: z.int32().nonnegative(),
  expected: durableAgentImageSource,
  target: durableAgentImageSource,
  allowDefinitionChange: z
    .boolean()
    .optional()
    .describe(
      "Accept a target template revision whose secrets, variables, model or reasoning effort differ from the current revision.",
    ),
});
export type UpdateDurableAgentImageRequest = z.input<typeof updateDurableAgentImageRequest>;

const createFields = {
  ...accountFields,
  externalRef,
  provider,
  entrypoint,
  stateDir: durableStateDir.default(DEFAULT_DURABLE_STATE_DIR),
  allowedChildTemplates: z.array(id).default([]),
  idleTimeoutSeconds: positiveInt.default(DEFAULT_DURABLE_IDLE_TIMEOUT_SECONDS),
};
export const createDurableAgentRequest = z.union([
  z.strictObject({ ...createFields, goldenId: id }),
  z.strictObject({ ...createFields, templateId: id, templateRevision: positiveInt.optional() }),
]);

export const durableAgent = z.strictObject({
  ...accountFields,
  id,
  orgId: id,
  ownerId: id,
  externalRef,
  provider,
  goldenId: id.nullable(),
  templateId: id.nullable(),
  templateRevision: positiveInt.nullable(),
  entrypoint,
  stateDir: durableStateDir,
  allowedChildTemplates: z.array(id),
  idleTimeoutSeconds: positiveInt,
  status: z.enum(["sleeping", "waking", "running", "draining", "error", "archived"]),
  activeSandboxId: id.nullable(),
  generation: z.int32().nonnegative(),
  lastEventAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type DurableAgent = z.infer<typeof durableAgent>;

export const listDurableAgentsResponse = z.strictObject({ agents: z.array(durableAgent) });
export const enqueueDurableAgentEventRequest = z.strictObject({ idempotencyKey, ...event });
export const enqueueDurableAgentEventResponse = z.strictObject({
  id,
  status: z.enum(["queued", "dispatched", "acked", "failed"]),
});
export const archiveDurableAgentResponse = z.strictObject({ id, status: z.literal("archived") });

export const selfAlarmRequest = z.strictObject({
  alarmKey: eventLabel,
  wakeAt: timestamp,
  payload: z.json().optional(),
});
export const selfAlarmResponse = z.strictObject({ id, status: z.literal("scheduled") });
export const selfEmitRequest = z.strictObject(event);
export const selfEmitResponse = z.strictObject({ accepted: z.literal(true) });
export const selfSpawnChildRequest = z.strictObject({
  templateId: id,
  idempotencyKey,
  prompt: z.string().regex(/\S/).optional(),
  stopOnIdleSeconds: z
    .number()
    .int()
    .min(0)
    .max(86400)
    .optional()
    .describe("Stop the child after it has been idle for this many seconds, secret-tainted children included."),
});
export const selfSpawnChildResponse = z.strictObject({ sandboxId: id });
export const selfReadChildResponse = z.strictObject({
  sandboxId: id,
  status: z.enum(SANDBOX_STATUSES),
  rateLimit: modelRateLimitOutput
    .nullable()
    .describe(
      "Model provider retry evidence of the current turn. null means no known wait, including when the evidence could not be read.",
    ),
});
export const selfStopChildResponse = z.strictObject({ sandboxId: id, status: z.enum(["stopped", "stopping"]) });
export const selfIdleRequest = z.strictObject({}).default({});
export const selfIdleResponse = z.strictObject({ status: z.literal("draining") });

const orgQuery = z.strictObject({ org });
const orgInput = { query: orgQuery };
const agentInput = { ...orgInput, path: { id } };
const errors = ["invalid", "unauthorized", "forbidden", "not_found", "conflict", "unavailable", "internal"] as const;
const orgOperation = {
  audience: "public",
  destructive: false,
  errors,
} as const;
const selfOperation = {
  ...orgOperation,
  audience: "agent",
  readOnly: false,
} as const;

export const durableAgentOperations = {
  create: {
    ...orgOperation,
    name: "createDurableAgent",
    route: { method: "POST", path: "/api/v1/durable-agents" },
    input: { ...orgInput, body: createDurableAgentRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: durableAgent,
    successStatus: 201,
    readOnly: false,
    description: "Create an organization-private durable agent from a golden or launch template.",
  },
  list: {
    ...orgOperation,
    name: "listDurableAgents",
    route: { method: "GET", path: "/api/v1/durable-agents" },
    input: { ...orgInput, body: z.undefined() },
    output: listDurableAgentsResponse,
    readOnly: true,
    description: "List durable agents in the selected organization.",
  },
  get: {
    ...orgOperation,
    name: "getDurableAgent",
    route: { method: "GET", path: "/api/v1/durable-agents/{id}" },
    input: { ...agentInput, body: z.undefined() },
    output: durableAgent,
    readOnly: true,
    description: "Read durable agent metadata in the selected organization.",
  },
  updateAccounts: {
    ...orgOperation,
    name: "updateDurableAgentAccounts",
    route: { method: "POST", path: "/api/v1/durable-agents/{id}/accounts" },
    input: { ...agentInput, body: updateDurableAgentAccountsRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: durableAgent,
    readOnly: false,
    description: "Update organization model account access for the durable agent's next wake.",
  },
  updateImage: {
    ...orgOperation,
    name: "updateDurableAgentImage",
    route: { method: "POST", path: "/api/v1/durable-agents/{id}/image" },
    input: { ...agentInput, body: updateDurableAgentImageRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: durableAgent,
    readOnly: false,
    description:
      "Owner only: move a detached, idle durable agent that is sleeping, or in error after a failed start, to another revision of its template or another golden in the same Modal workspace, app and environment. Status, state volume, identity and settings are kept; the next event wakes it from the new image. Set allowDefinitionChange to accept a revision whose secrets, variables, model or reasoning effort differ; the owner must be able to use the target's secrets and variables. Swap expected and target to roll back.",
  },
  enqueueEvent: {
    ...orgOperation,
    name: "enqueueDurableAgentEvent",
    route: { method: "POST", path: "/api/v1/durable-agents/{id}/events" },
    input: { ...agentInput, body: enqueueDurableAgentEventRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: enqueueDurableAgentEventResponse,
    readOnly: false,
    description: "Queue an event in the selected organization and return the existing event on idempotent replay.",
  },
  archive: {
    ...orgOperation,
    name: "archiveDurableAgent",
    route: { method: "POST", path: "/api/v1/durable-agents/{id}/archive" },
    input: { ...agentInput, body: z.undefined() },
    output: archiveDurableAgentResponse,
    readOnly: false,
    destructive: true,
    description: "Archive a durable agent in the selected organization and remove its state volume.",
  },
  selfAlarm: {
    ...selfOperation,
    name: "selfAlarm",
    route: { method: "POST", path: "/api/v1/actors/self/alarms" },
    input: { body: selfAlarmRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: selfAlarmResponse,
    description: "Schedule a wake-up alarm keyed to the authenticated actor.",
  },
  selfEmit: {
    ...selfOperation,
    name: "selfEmit",
    route: { method: "POST", path: "/api/v1/actors/self/emit" },
    input: { body: selfEmitRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: selfEmitResponse,
    description: "Emit an event to the authenticated actor's organization webhooks.",
  },
  selfSpawnChild: {
    ...selfOperation,
    name: "selfSpawnChild",
    errors: [...errors, "account_low_quota", "start_failed"],
    route: { method: "POST", path: "/api/v1/actors/self/children" },
    input: { body: selfSpawnChildRequest, maxBodyBytes: CONTROL_BODY_MAX_BYTES },
    output: selfSpawnChildResponse,
    description: "Launch a child sandbox from a template allowed for the authenticated actor.",
  },
  selfReadChild: {
    ...selfOperation,
    name: "selfReadChild",
    errors: [...errors, "absent", "dependency_unavailable", ...sandboxStatusErrors],
    route: { method: "GET", path: "/api/v1/actors/self/children/{id}" },
    input: { path: { id }, body: z.undefined() },
    output: selfReadChildResponse,
    readOnly: true,
    description:
      "Read the status and model provider retry evidence of a child launched by the authenticated actor. Another actor's child, an ordinary sandbox and an unknown ID all return not_found; a deleted child returns absent (HTTP 410).",
  },
  selfStopChild: {
    ...selfOperation,
    name: "selfStopChild",
    errors: [...errors, "absent", "dependency_unavailable", ...stopSandboxErrors],
    route: { method: "POST", path: "/api/v1/actors/self/children/{id}/stop" },
    input: { path: { id }, body: z.undefined(), bodyRequired: false },
    output: selfStopChildResponse,
    destructive: true,
    description:
      "Stop a child launched by the authenticated actor through the normal sandbox stop. Idempotent: an already stopped child returns stopped; stopping means the machine is still shutting down. A child stopped while starting may never emit child.completed: read the child, or call stop again, until it is stopped. Another actor's child, an ordinary sandbox and an unknown ID all return not_found; a deleted child returns absent (HTTP 410).",
  },
  selfIdle: {
    ...selfOperation,
    name: "selfIdle",
    route: { method: "POST", path: "/api/v1/actors/self/idle" },
    input: { body: selfIdleRequest, bodyRequired: false },
    output: selfIdleResponse,
    description: "Request drain and hibernation for the authenticated actor.",
  },
} as const satisfies Record<string, Operation<z.ZodType, z.ZodType>>;

export type DurableAgentOrgQuery = z.input<typeof orgQuery>;
export type DurableAgentPath = { id: z.input<typeof id> };
export type CreateDurableAgentRequest = z.input<typeof createDurableAgentRequest>;
export type CreateDurableAgentResponse = DurableAgent;
export type ListDurableAgentsResponse = z.infer<typeof listDurableAgentsResponse>;
export type GetDurableAgentResponse = DurableAgent;
export type UpdateDurableAgentImageResponse = DurableAgent;
export type EnqueueDurableAgentEventRequest = z.input<typeof enqueueDurableAgentEventRequest>;
export type EnqueueDurableAgentEventResponse = z.infer<typeof enqueueDurableAgentEventResponse>;
export type ArchiveDurableAgentResponse = z.infer<typeof archiveDurableAgentResponse>;
export type SelfAlarmRequest = z.input<typeof selfAlarmRequest>;
export type SelfAlarmResponse = z.infer<typeof selfAlarmResponse>;
export type SelfEmitRequest = z.input<typeof selfEmitRequest>;
export type SelfEmitResponse = z.infer<typeof selfEmitResponse>;
export type SelfSpawnChildRequest = z.input<typeof selfSpawnChildRequest>;
export type SelfSpawnChildResponse = z.infer<typeof selfSpawnChildResponse>;
export type SelfReadChildResponse = z.infer<typeof selfReadChildResponse>;
export type SelfStopChildResponse = z.infer<typeof selfStopChildResponse>;
export type SelfIdleRequest = z.input<typeof selfIdleRequest>;
export type SelfIdleResponse = z.infer<typeof selfIdleResponse>;

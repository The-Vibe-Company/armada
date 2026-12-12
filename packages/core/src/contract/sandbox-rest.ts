import { z } from "zod";
import { MAX_SANDBOX_EXTENSION_TTL_SECONDS } from "../sandbox-lifetime.ts";
import type { Operation } from "./index.ts";
import { sandboxIdInput as id } from "./sandbox.ts";

const org = z.string().nullish();
const controlErrors = [
  "internal",
  "invalid",
  "unavailable",
  "dependency_unavailable",
  "unauthorized",
  "forbidden",
  "not_found",
] as const;

export const sandboxExtensionLifetime = z.number().int().positive().max(MAX_SANDBOX_EXTENSION_TTL_SECONDS);
const absent = z.never().optional();
const extendBody = z.union([
  z.object({ id, ttlSeconds: sandboxExtensionLifetime, ttl_seconds: absent, org }),
  z.object({ id, ttl_seconds: sandboxExtensionLifetime, ttlSeconds: absent, org }),
]);
const runtimeRequest = z.object({ id, request_id: z.string().uuid(), runtimeVersion: z.literal(1), org });
const runtime = z.object({ kind: z.literal("armada"), epoch: z.string() });

export const sandboxRestOperations = {
  deleteSandbox: {
    name: "deleteSandbox",
    route: { method: "DELETE", path: "/api/v1/sandboxes/{id}" },
    readOnly: false,
    destructive: true,
    audience: "public",
    errors: [
      ...controlErrors,
      "conflict",
      "sandbox_busy",
      "sandbox_not_ready",
      "provider_unavailable",
      "provider_routing_unavailable",
      "provider_mismatch",
      "rate_limited",
    ],
    description:
      "Owner/admin only. Permanently removes provider resources and recovery archives. Stop first. Legacy orchestrator parents and children are refused; ordinary delegated children require a deleted parent. Reuse requestId to replay an uncertain Docker deletion.",
    input: {
      body: z.undefined(),
      path: { id: id.regex(/^[0-9a-fA-F-]+$/) },
      query: z.object({ org: z.string().optional(), requestId: z.uuid().optional() }),
    },
    output: z.object({ id: z.string(), status: z.literal("deleted") }),
  },
  resumeSandbox: {
    name: "resumeSandbox",
    route: { method: "POST", path: "/api/v1/sandbox/resume" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: [...controlErrors, "unsupported", "conflict", "docker_host_upgrade_required", "sandbox_retention_ended"],
    description:
      "Owner-only. Restarts the same Docker allocation with fresh runtime enrolment, keeping history and the original TTL. Reuse request_id after uncertainty.",
    input: { body: z.object({ id, request_id: z.string().uuid(), org }) },
    output: z.object({ id: z.string(), status: z.literal("ready") }),
  },
  extendSandbox: {
    name: "extendSandbox",
    route: { method: "POST", path: "/api/v1/sandbox/extend" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: [
      ...controlErrors,
      "extension_maximum",
      "extension_not_allowed",
      "extension_not_found",
      "extension_state",
      "conflict",
      "provider_routing_unavailable",
      "provider_mismatch",
      "rate_limited",
    ],
    description:
      "Set a later expiry, measured from now. Owner/admin only. Modal extensions must fit inside the current physical machine lifetime; stop and resume for a new physical lifetime.",
    input: { body: extendBody },
    output: z.object({ id: z.string(), expiresAt: z.string(), ttlSeconds: z.number().int() }),
  },
  sandboxAdvice: {
    name: "sandboxAdvice",
    route: { method: "POST", path: "/api/v1/sandbox/advice" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: controlErrors,
    description:
      "Collects one bounded read-only VM observation and reports the last ten comparable repository sessions. Missing evidence causes abstention; never resizes or changes defaults.",
    input: { body: z.object({ id, org }) },
    output: z.object({ advice: z.unknown() }),
  },
  saveSandboxWork: {
    name: "saveSandboxWork",
    route: { method: "POST", path: "/api/v1/sandbox/save-work" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: [...controlErrors, "conflict"],
    description:
      "Owner only. Save bounded Git changes from declared Docker checkouts. Replaces the last save only on success. Never starts or stops compute.",
    input: { body: z.strictObject({ id: id.uuid(), org }) },
    output: z.discriminatedUnion("status", [
      z.strictObject({ status: z.literal("clean"), generation: z.string(), previous_recovery_id: z.uuid().nullable() }),
      z.strictObject({
        status: z.literal("saved"),
        generation: z.string(),
        recovery_id: z.uuid(),
        saved_at: z.iso.datetime(),
        bytes: z.int().positive(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    ]),
  },
  recoverSandbox: {
    name: "recoverSandbox",
    route: { method: "POST", path: "/api/v1/sandbox/recovery" },
    readOnly: true,
    destructive: false,
    audience: "public",
    errors: controlErrors,
    description: "Owner/admin only. Returns sensitive base64 recovery archive; never log it.",
    input: { body: z.object({ id, recovery_id: z.string().uuid().optional(), org }) },
    output: z.object({ archive: z.string().nullable() }),
  },
  postSandboxCheckpointRuntimeV1: {
    name: "postSandboxCheckpointRuntimeV1",
    directServer: true,
    route: { method: "POST", path: "/api/v1/sandbox/checkpoint-runtime-v1" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: [...controlErrors, "unsupported", "conflict"],
    description: "Capture the current Armada runtime checkpoint.",
    input: { body: runtimeRequest },
    output: z.object({
      id: z.string(),
      requestId: z.string(),
      runtime,
      checkpoint: z.object({
        state: z.literal("complete"),
        watermark: z.number().int().nonnegative(),
        acknowledgedSequence: z.number().int().nonnegative(),
      }),
    }),
  },
  postSandboxResumeRuntimeV1: {
    name: "postSandboxResumeRuntimeV1",
    directServer: true,
    route: { method: "POST", path: "/api/v1/sandbox/resume-runtime-v1" },
    readOnly: false,
    destructive: false,
    audience: "public",
    errors: [...controlErrors, "unsupported", "conflict"],
    description: "Resume an Armada runtime from its checkpoint and queue a prompt.",
    input: {
      body: runtimeRequest.extend({
        prompt: z.string().min(1),
      }),
    },
    output: z.object({
      id: z.string(),
      requestId: z.string(),
      promptId: z.string(),
      conversationId: z.string(),
      status: z.enum(["queued", "running", "finished", "failed", "interrupted"]),
      resumed: z.literal(true),
      runtime,
      sourceCheckpoint: z.object({
        epoch: z.string(),
        watermark: z.number().int().nonnegative(),
        empty: z.literal(true).optional(),
      }),
    }),
  },
} as const satisfies Record<string, Operation<z.ZodType, z.ZodType>>;

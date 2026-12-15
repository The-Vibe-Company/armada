import { z } from "zod";
import type { Operation } from "./index.ts";

export const budgetResetSchema = z.discriminatedUnion("frequency", [
  z.strictObject({ frequency: z.literal("never") }),
  z.strictObject({
    frequency: z.enum(["once", "daily", "weekly", "monthly"]),
    anchor: z.iso.datetime({ precision: 3 }),
  }),
]);
export type BudgetReset = z.infer<typeof budgetResetSchema>;

const successHeaders = { "Cache-Control": z.literal("no-store") };

const budgetTarget = z.strictObject({ org: z.guid(), scope: z.enum(["account", "template"]) });
export const apiBudgetSettings = z.strictObject({
  capUsd: z.string().regex(/^(0|[1-9]\d{0,14})(\.\d{1,18})?$/),
  reset: budgetResetSchema,
});
const apiBudgetSummary = apiBudgetSettings.extend({
  id: z.guid(),
  startsAt: z.iso.datetime().nullable(),
  resetsAt: z.iso.datetime().nullable(),
  spentUsd: z.string().regex(/^\d+(\.\d{1,18})?$/),
  unpricedTurns: z.int().nonnegative(),
  approximateTurns: z.int().nonnegative(),
});
export type ApiBudgetSummary = z.infer<typeof apiBudgetSummary>;
const budgetOperation = {
  audience: "admin",
  scopedAuth: ["personalSession"],
  destructive: false,
  successHeaders,
  errors: ["invalid", "unauthorized", "forbidden", "not_found", "unavailable", "dependency_unavailable", "internal"],
} as const;

export const accountOperations = {
  listApiBudgets: {
    ...budgetOperation,
    name: "listApiBudgets",
    route: { method: "POST", path: "/api/v1/budgets/list" },
    readOnly: true,
    description: "List visible API spending limits and estimated USD usage for the current UTC periods.",
    input: { body: budgetTarget },
    output: z.strictObject({ budgets: z.array(apiBudgetSummary) }),
  },
  setApiBudget: {
    ...budgetOperation,
    name: "setApiBudget",
    route: { method: "POST", path: "/api/v1/budgets/set" },
    readOnly: false,
    description:
      "Set a per-account or per-template API spending limit. Send null to remove it. Work already admitted can exceed the limit.",
    input: { body: budgetTarget.extend({ id: z.guid(), budget: apiBudgetSettings.nullable() }) },
    output: z.strictObject({ budget: apiBudgetSummary.nullable() }),
  },
  readAccountStatus: {
    name: "readAccountStatus",
    route: { method: "POST", path: "/api/v1/account/status" },
    audience: "admin",
    readOnly: true,
    destructive: false,
    description:
      "Read the caller's identity, visible organization memberships, authentication kind and server version.",
    input: { body: z.undefined() },
    output: z.strictObject({
      userId: z.string(),
      orgs: z.array(z.strictObject({ orgId: z.string(), role: z.enum(["admin", "member"]) })).readonly(),
      authentication: z.enum(["service", "mcp", "supabase"]),
      version: z.string(),
    }),
    successHeaders,
    errors: ["invalid", "unauthorized", "dependency_unavailable", "internal"],
  },
  logoutAccount: {
    name: "logoutAccount",
    route: { method: "POST", path: "/api/v1/account/logout" },
    audience: "admin",
    readOnly: false,
    destructive: true,
    description: "Sign out the current personal login session.",
    scopedAuth: ["personalSession"],
    input: { body: z.undefined() },
    output: z.strictObject({ ok: z.literal(true) }),
    successHeaders,
    errors: ["invalid", "unauthorized", "forbidden", "unavailable", "dependency_unavailable", "internal"],
  },
} as const satisfies Record<string, Operation<z.ZodType, z.ZodType>>;

const loginPath = "/api/v1/model-accounts/antigravity/login";
const loginId = z.uuid();
const organization = { org: z.string().trim().min(1).max(256).optional() };
const loginOperation = {
  audience: "admin",
  readOnly: false,
  destructive: false,
  successHeaders,
  errors: ["invalid", "unauthorized", "forbidden", "not_found", "conflict", "unavailable", "internal"],
} as const;

export const antigravityLoginOperations = {
  startAntigravityLogin: {
    ...loginOperation,
    name: "startAntigravityLogin",
    route: { method: "POST", path: loginPath },
    description: "Start Google sign-in. An explicit org selects an organization-owned account.",
    input: {
      body: z.union([
        z.strictObject({ ...organization, name: z.string().trim().min(1).max(120) }),
        z.strictObject({ ...organization, id: z.uuid(), expectedVersion: z.int().positive() }),
      ]),
    },
    output: z.strictObject({ loginId, authorizationUrl: z.url(), expiresAt: z.iso.datetime() }),
  },
  completeAntigravityLogin: {
    ...loginOperation,
    name: "completeAntigravityLogin",
    route: { method: "POST", path: `${loginPath}/{loginId}` },
    description: "Submit the Google code or callback URL to the instance that started the sign-in.",
    input: { path: { loginId }, body: z.strictObject({ code: z.string().min(1).max(8192) }) },
    output: z.strictObject({
      account: z.object({
        id: z.uuid(),
        kind: z.literal("antigravity"),
        name: z.string(),
        createdAt: z.string().nullable(),
        version: z.int().positive(),
      }),
    }),
  },
  cancelAntigravityLogin: {
    ...loginOperation,
    name: "cancelAntigravityLogin",
    route: { method: "DELETE", path: `${loginPath}/{loginId}` },
    description: "Cancel the pending Google sign-in on this instance.",
    input: { path: { loginId }, body: z.undefined() },
    output: z.strictObject({ ok: z.literal(true) }),
  },
} as const satisfies Record<string, Operation<z.ZodType, z.ZodType>>;

export function antigravityLoginPath(id: string) {
  return `${loginPath}/${loginId.parse(id)}` as const;
}

export function isAntigravityLoginPath(path: string) {
  return path.startsWith(`${loginPath}/`) && loginId.safeParse(path.slice(loginPath.length + 1)).success;
}

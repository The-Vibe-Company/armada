import { expect, test } from "bun:test";
import type { Sql } from "../src/golden-store.ts";
import {
  assertLaunchSecretBindings,
  createRoutineScheduler,
  resolveLaunchSecrets,
  resolveLaunchVariables,
  TemplateLaunchRefusal,
} from "../src/server.ts";
import { VaultError } from "../src/vault-error.ts";

const run = {
  id: "run",
  routine_id: "routine",
  org_id: "org",
  owner_id: "owner",
  request_key: "key",
  state: "admitted",
  lease_id: "lease",
};

// Recover one durable occurrence, then exercise real dispatch/settlement without timers or providers.
async function failure(
  error?: unknown,
  savedReason?: string,
  result?: Record<string, unknown>,
  registeredSandboxId: string | null = null,
) {
  let recovered = false;
  let settled: unknown[] = [];
  const sql = {
    transaction: async (work: (tx: Sql) => Promise<unknown>) => work(sql as Sql),
    query: async (query: string, params: unknown[] = []) => {
      let rows: unknown[] = [];
      if (query.startsWith("select * from public.routine_runs where state in") && !recovered) {
        recovered = true;
        rows = [run];
      } else if (query.startsWith("update public.routine_runs set lease_id")) rows = [run];
      else if (query.includes("from public.template_launch_requests") && savedReason)
        rows = [{ id: "claim", state: "failed", reason: savedReason, sandbox_id: registeredSandboxId }];
      else if (query.includes("from public.routine_run_inputs where"))
        rows = [{ template_id: "template", template_revision: 1, prompt: "hello", ttl_seconds: 60 }];
      else if (query.includes("select m.role,r.scope")) rows = [{ role: "admin", scope: "personal" }];
      else if (query.startsWith("update public.routine_runs set state=")) {
        settled = params;
        rows = [{ id: run.id }];
      }
      return { rows };
    },
  } as Sql;
  const scheduler = createRoutineScheduler(sql, {
    observe: async () => "unknown",
    launch: async () => {
      if (error) throw error;
      return result ?? {};
    },
  });
  await scheduler.tick();
  await scheduler.drain();
  return { reason: settled[3], claim: settled[4], sandbox: settled[5], refusal: settled[8] };
}

test.each([
  ["secret_unavailable", false],
  ["secret_version_changed", true],
  ["variable_unavailable", false],
  ["variable_version_changed", true],
] as const)("pre-claim %s survives a wording change", async (reason, changed) => {
  const sql = { query: async () => ({ rows: changed ? [{ version: 2 }] : [] }) } as Sql;
  const actor = { userId: run.owner_id, orgId: run.org_id };
  const binding = { key: "SETTING", version: 1 };
  const secrets = [{ ...binding, secretId: "secret" }];
  const attempts = reason.startsWith("secret_")
    ? [() => assertLaunchSecretBindings(sql, actor, secrets), () => resolveLaunchSecrets(sql, actor, secrets)]
    : [() => resolveLaunchVariables(sql, actor, [{ ...binding, variableId: "variable" }])];
  for (const attempt of attempts) {
    const error = await attempt().catch((error: unknown) => error);
    if (!(error instanceof VaultError)) throw Error("Expected a vault refusal.");
    expect(error.code).toBe("conflict");
    expect(error.message).toBe(`Template launch refused: ${reason}.`);
    const expected = { reason: "launch_failed", claim: null, sandbox: null, refusal: reason };
    expect(await failure(error)).toEqual(expected);
    error.message = "The binding needs attention.";
    expect(await failure(error)).toEqual(expected);
  }
});

test("generic pre-claim errors use only allowlisted codes, even with matching refusal text", async () => {
  expect((await failure(new TemplateLaunchRefusal("external_ref_unavailable"))).refusal).toBe("conflict");
  expect(
    (await failure(new VaultError("conflict", "Template launch refused: variable_version_changed."))).refusal,
  ).toBe("conflict");
  for (const code of ["missing_credential", "credential_refused", "credential_busy"] as const)
    expect((await failure(new VaultError(code, "private_value"))).refusal).toBe(code);
  for (const error of [
    new Error("private_value"),
    new VaultError("invalid", "Template launch refused: private_value."),
  ])
    expect((await failure(error)).refusal).toBeNull();
});

test("failed durable claims retain the allowlisted refusal during recovery", async () => {
  expect(await failure(undefined, "secret_version_changed")).toEqual({
    reason: "launch_failed",
    claim: "claim",
    sandbox: null,
    refusal: "secret_version_changed",
  });
  expect((await failure(undefined, "private_value")).refusal).toBeNull();
  for (const reason of ["skillpack_credential_missing", "skillpack_credential_refused"])
    expect((await failure(undefined, reason)).refusal).toBe(reason);
});

test("failed durable claim retains its registered sandbox for the next occurrence's admission", async () => {
  expect(await failure(undefined, "secret_version_changed", undefined, "registered-sandbox")).toMatchObject({
    reason: "launch_failed",
    sandbox: "registered-sandbox",
  });
});

test("returned pre-claim refusals are terminal and sanitized", async () => {
  expect(
    await failure(undefined, undefined, { state: "failed", reason: "no_credentials", message: "private_value" }),
  ).toEqual({ reason: "launch_failed", claim: null, sandbox: null, refusal: "no_credentials" });
});

test("authorized history retains refusal for paused routines and denies nonmembers", async () => {
  const { createRoutineService } = await import("../src/routine-service.ts");
  const org = "00000000-0000-0000-0000-000000000001";
  const id = "00000000-0000-0000-0000-000000000002";
  let member = true;
  const sql = {
    transaction: async (work: (tx: Sql) => Promise<unknown>) => work(sql as Sql),
    query: async (query: string) => ({
      rows: query.includes("select role from public.members")
        ? member
          ? [{ role: "admin" }]
          : []
        : query.includes("select * from public.routines")
          ? [{ id, status: "paused", pause_reason: "repeated_launch_failures" }]
          : [{ reason: "launch_failed", launch_refusal: "variable_version_changed" }],
    }),
  } as Sql;
  const service = createRoutineService(sql);
  const actor = { userId: "owner", orgs: [{ orgId: org }] };
  const history = await service.command(actor, "history", { org, id });
  expect(history.items).toMatchObject([{ launchRefusal: "variable_version_changed" }]);
  member = false;
  await expect(service.command(actor, "history", { org, id })).rejects.toThrow("Routine access denied.");
});

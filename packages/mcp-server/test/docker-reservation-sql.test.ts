import { expect, test } from "bun:test";
import type { Sql } from "@armada/core";
import { failureDiagnostic } from "@armada/core/server";
import { reservationSql } from "../src/docker-reservation-sql.ts";
import { createDockerSandboxService, dockerSandboxDenialCode } from "../src/docker-sandbox-service.ts";

test("the shared Docker transaction boundary keeps diagnostics off the public denial", async () => {
  const origin = Object.assign(new Error("private_value"), { name: "PostgresError", code: "40001" });
  const service = createDockerSandboxService({
    query: async () => ({ rows: [] }),
    async transaction() {
      throw origin;
    },
  });
  const actor = { userId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  const denied = await service.get(actor, crypto.randomUUID()).catch((error: unknown) => error);
  expect(denied).toBeInstanceOf(Error);
  expect((denied as Error).message).toBe("Docker sandbox denied");
  expect((denied as Error).cause).toBeUndefined();
  expect(JSON.stringify(denied)).toBe('{"name":"DockerSandboxDenied"}');
  expect(dockerSandboxDenialCode(denied)).toBe("transaction_failure");
  expect(failureDiagnostic(denied)).toMatchObject({ errorClass: "PostgresError", message: "SQLSTATE 40001" });
  expect(dockerSandboxDenialCode(new Error("transaction_failure"))).toBeUndefined();
});

test("reservation SQL failures identify the statement and database object without values", async () => {
  const logs: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(args);
  try {
    for (const metadata of [
      { errno: "23514", constraint: "sandboxes_docker_binding_chk", table: "sandboxes" },
      { code: "23514", constraint_name: "sandboxes_docker_binding_chk", table_name: "sandboxes" },
    ]) {
      const error = Object.assign(new Error("private_message"), metadata, {
        detail: "private_detail",
        hint: "private_hint",
      });
      const tx: Sql = {
        query: async () => {
          throw error;
        },
      };
      await expect(
        reservationSql(tx).query("insert into public.sandboxes(id) values($1)", ["private_value"]),
      ).rejects.toBe(error);
    }
    expect(logs).toEqual(
      Array.from({ length: 2 }, () => [
        "docker_reservation_statement_failed",
        {
          statement: "insert:public.sandboxes",
          sqlstate: "23514",
          constraint: "sandboxes_docker_binding_chk",
          relation: "sandboxes",
        },
      ]),
    );
    expect(JSON.stringify(logs)).not.toContain("private_");
  } finally {
    console.warn = warn;
  }
});

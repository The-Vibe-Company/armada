import { describe, expect, test } from "bun:test";
import { configFromEnv, DEFAULT_EVENT_RETENTION_HOURS, DEFAULT_JOB_RETENTION_DAYS } from "./config.ts";
import { ServerConfigError } from "./server-config-error.ts";

const ENV = {
  ARMADA_DATABASE_URL: "postgres://postgres:pw@db.example.com:5432/postgres",
  SUPABASE_URL: "https://project.supabase.co/",
  SUPABASE_ANON_KEY: "anon",
  ARMADA_AUTH_SECRET: "a-test-auth-secret-of-enough-length",
  ARMADA_PUBLIC_URL: "https://armada.example.com",
  ARMADA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  ARMADA_MODAL_DIALOUT: "1",
  ARMADA_MODAL_RUNTIME_MANIFEST: "/opt/runtime.json",
};

function expectRejected(envKey: string, values: readonly string[]) {
  for (const invalid of values) {
    let caught: unknown;
    try {
      configFromEnv({ ...ENV, [envKey]: invalid });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ServerConfigError);
    expect(String(caught)).toContain(envKey);
    if (invalid.trim().length > 1) expect(String(caught)).not.toContain(invalid.trim());
  }
}

describe("retention config", () => {
  test("defaults to 72 event hours and 7 job days", () => {
    expect(DEFAULT_EVENT_RETENTION_HOURS).toBe(72);
    expect(DEFAULT_JOB_RETENTION_DAYS).toBe(7);
    expect(configFromEnv(ENV)).toMatchObject({ eventRetentionHours: 72, jobRetentionDays: 7 });
  });

  test("accepts valid bounds for ARMADA_EVENT_RETENTION_HOURS and ARMADA_JOB_RETENTION_DAYS", () => {
    for (const [input, expected] of [
      ["1", 1],
      [" 72 ", 72],
      ["8760", 8760],
    ] as const)
      expect(configFromEnv({ ...ENV, ARMADA_EVENT_RETENTION_HOURS: input }).eventRetentionHours).toBe(expected);
    for (const [input, expected] of [
      ["1", 1],
      [" 7 ", 7],
      ["365", 365],
    ] as const)
      expect(configFromEnv({ ...ENV, ARMADA_JOB_RETENTION_DAYS: input }).jobRetentionDays).toBe(expected);
  });

  test("rejects invalid retention values with ServerConfigError without echoing values", () => {
    expectRejected("ARMADA_EVENT_RETENTION_HOURS", ["", " ", "0", "-1", "8761", "1.5", "72h", "1e2", "NaN", "bad-val"]);
    expectRejected("ARMADA_JOB_RETENTION_DAYS", ["", " ", "0", "-7", "366", "2.5", "7d", "1e1", "Infinity", "bad-val"]);
  });
});

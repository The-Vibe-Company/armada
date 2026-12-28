import { describe, expect, mock, test } from "bun:test";
import type { Supabase } from "@/lib/supabase/server";

mock.module("./selected-org", () => ({
  selectedOrganization: async () => ({ org: { id: "selected_org" } }),
}));

const { listGoldens, listGoldenHistory, findRemovedGolden } = await import("./goldens");
const { getSandbox } = await import("./sandboxes");

/** Model PostgREST projection against a row with a newly introduced, unapproved column. */
function database(row: Record<string, unknown>) {
  let columns = "*";
  const filters: unknown[][] = [];
  const query = {
    select(value: string) {
      columns = value;
      return query;
    },
    eq(...args: unknown[]) {
      filters.push(args);
      return query;
    },
    is: () => query,
    not: () => query,
    order: async () => ({ data: [project()], error: null }),
    maybeSingle: async () => ({ data: project(), error: null }),
  };
  function project() {
    const selected = columns.split(",").map((column) => column.trim());
    return Object.fromEntries(
      Object.entries(row).filter(
        ([key]) =>
          columns === "*" ||
          selected.includes(key) ||
          (key === "durable_agent_sandboxes" && selected.includes("durable_agent_sandboxes(sandbox_id)")),
      ),
    );
  }
  return {
    client: {
      from: () => query,
      rpc: async () => ({ data: "failed", error: null }),
    } as unknown as Supabase,
    filters,
  };
}

describe("dashboard JWT projections", () => {
  for (const [name, read, single] of [
    ["active goldens", listGoldens, false],
    ["golden history", listGoldenHistory, false],
    ["removed golden", (db: Supabase) => findRemovedGolden(db, "golden_id"), true],
    ["sandbox interior", (db: Supabase) => getSandbox(db, "sandbox_id"), true],
  ] as const) {
    test(`${name} preserves readable data without implicitly fetching new columns`, async () => {
      const details =
        name === "sandbox interior" ? { harness: "antigravity", status: "ready", durable_agent_sandboxes: null } : {};
      const db = database({
        id: "row_id",
        org_id: "selected_org",
        created_at: "created_time",
        ...details,
        future_private_column: "not_approved",
      });
      const result = await read(db.client);
      const row = single ? result : (result as unknown[])[0];
      expect(row).toEqual({
        id: "row_id",
        org_id: "selected_org",
        created_at: "created_time",
        ...(name === "sandbox interior"
          ? { harness: "antigravity", status: "ready", publicStatus: "failed", durableBacking: "ordinary" }
          : {}),
      });
      expect(row).not.toHaveProperty("durable_agent_sandboxes");
      expect(db.filters).toContainEqual(["org_id", "selected_org"]);
    });
  }

  test("sandbox interior classifies durable, ordinary and unknown embeds without exposing the raw join", async () => {
    const base = { id: "sandbox_id", org_id: "selected_org", harness: "codex", status: "ready" };
    const durable = await getSandbox(
      database({ ...base, durable_agent_sandboxes: { sandbox_id: "sandbox_id" } }).client,
      "sandbox_id",
    );
    expect(durable?.durableBacking).toBe("durable");
    expect(durable).not.toHaveProperty("durable_agent_sandboxes");

    for (const extra of [
      {},
      { durable_agent_sandboxes: { sandbox_id: "other_id" } },
      { durable_agent_sandboxes: [{ sandbox_id: "sandbox_id" }] },
    ]) {
      const unknown = await getSandbox(database({ ...base, ...extra }).client, "sandbox_id");
      expect(unknown?.durableBacking).toBe("unknown");
      expect(unknown).not.toHaveProperty("durable_agent_sandboxes");
    }
  });

  test("sandbox interior omits rows with an unknown harness", async () => {
    const db = database({ id: "sandbox_id", org_id: "selected_org", harness: "unknown-harness" });
    expect(await getSandbox(db.client, "sandbox_id")).toBeNull();
  });
});

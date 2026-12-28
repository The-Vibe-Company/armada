import { expect, test } from "bun:test";
import { createClient } from "@supabase/supabase-js";
import type { Database as Generated } from "../../../../../packages/core/src/database.types";
import { mockSupabase } from "../../../e2e/mock-supabase";
import { parseSandboxFilters } from "../sandbox-filters";
import type { Database } from "../supabase/types";
import { loadSandboxInventory, scopedSandboxMetadata } from "./sandbox-inventory";

type FixtureDatabase = Database & {
  public: { Functions: Pick<Generated["public"]["Functions"], "sandbox_list_metadata_page" | "sandbox_list_summary"> };
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const acme = id(10);
const large = id(14);

async function fixtureClient(name: string) {
  const client = createClient<FixtureDatabase>("http://fixture.test", "fixture", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => mockSupabase.fetch(new Request(input, init)),
        { preconnect: fetch.preconnect },
      ),
    },
  });
  const { data, error } = await client.auth.verifyOtp({ email: `${name}@example.com`, token: "123456", type: "email" });
  expect(error).toBeNull();
  return { client, viewerId: data.user!.id };
}

test("Acme inventory applies SQL filters and facets through the Sandboxes loader", async () => {
  const { client, viewerId } = await fixtureClient("bob");
  const filters = parseSandboxFilters({
    q: "BX_BOB_SECRET",
    status: "ready",
    provider: "boat",
    harness: "claude",
    model: "unknown",
    size: "unknown",
    owner: "me",
    page: "2",
  });
  const inventory = await loadSandboxInventory(client, acme, filters, viewerId, "active", null);
  expect(inventory.page).toBe(1);
  expect(inventory.rows.map(({ id, canOpen }) => ({ id, canOpen }))).toEqual([{ id: id(32), canOpen: true }]);
  expect(inventory.inventoryTotal).toBe(3);
  expect(inventory.total).toBe(1);
  expect(inventory.counts).toEqual({ all: 1, active: 1, need: 0, stopped: 0, failed: 0 });
  expect(Object.fromEntries(inventory.facets.provider)).toEqual({ boat: 1, modal: 0 });
  expect(Object.fromEntries(inventory.facets.status)).toEqual({ ready: 1, failed: 0, running: 0 });

  const { data } = await client.rpc("sandbox_list_metadata_page", { target_org: acme, search_query: "bx%bob_secret" });
  expect(data).toEqual([]);
});

test("Large inventory sorts and paginates across the full organization", async () => {
  const { client, viewerId } = await fixtureClient("alice");
  const second = await loadSandboxInventory(client, large, parseSandboxFilters({ page: "2" }), viewerId, "all", null);
  expect(second.rows.map((row) => row.id)).toEqual(Array.from({ length: 50 }, (_, i) => id(11050 + i)));
  expect(second.total).toBe(600);
  expect(second.counts).toEqual({ all: 600, active: 420, need: 0, stopped: 120, failed: 60 });

  const oldest = await loadSandboxInventory(
    client,
    large,
    parseSandboxFilters({ sort: "oldest" }),
    viewerId,
    "failed",
    null,
  );
  expect(oldest.rows.map((row) => row.id)).toEqual(Array.from({ length: 50 }, (_, i) => id(11596 - 10 * i)));
});

test("working and waiting IDs affect the page tabs and summary counts", async () => {
  const { client } = await fixtureClient("alice");
  const args = { target_org: large, working_ids: [id(11004)], waiting_ids: [id(11003)] };
  const { data: summary } = await client.rpc("sandbox_list_summary", args);
  expect(summary).toMatchObject({ counts: { all: 600, active: 421, need: 1, stopped: 119, failed: 60 } });
  for (const [activity_tab, expected] of [
    ["active", [11000, 11001, 11002, 11003, 11004]],
    ["need", [11003]],
    ["stopped", [11005, 11014, 11015, 11024, 11025]],
  ] as const) {
    const { data } = await client.rpc("sandbox_list_metadata_page", { ...args, activity_tab, row_limit: 5 });
    expect(data?.map((row) => row.id)).toEqual(expected.map(id));
  }
});

test("inventory includes safe private metadata and masks interiors for members", async () => {
  const alice = await fixtureClient("alice");
  const bob = await fixtureClient("bob");
  const outsider = await fixtureClient("carol");
  const { data: acmeRows } = await alice.client.rpc("sandbox_list_metadata_page", { target_org: acme });
  expect(acmeRows?.find((row) => row.id === id(32))).toMatchObject({ canOpen: true, canManage: true });
  const { data: privateRows } = await alice.client.rpc("sandbox_list_metadata_page", {
    target_org: large,
    search_query: id(11020),
  });
  expect(privateRows).toEqual([expect.objectContaining({ id: id(11020), canOpen: false, canManage: false })]);

  const args = { target_org: large, search_query: id(11023) };
  const { data: memberRows } = await alice.client.rpc("sandbox_list_metadata_page", args);
  expect(memberRows).toEqual([
    expect.objectContaining({ id: id(11023), canOpen: false, canManage: false, taskOutcome: null, pullRequests: null }),
  ]);
  const { data: adminRows } = await bob.client.rpc("sandbox_list_metadata_page", args);
  expect(adminRows).toEqual([
    expect.objectContaining({
      id: id(11023),
      canOpen: true,
      canManage: true,
      taskOutcome: expect.objectContaining({ prNumber: 123 }),
      pullRequests: [expect.objectContaining({ number: 123 })],
    }),
  ]);
  expect((await outsider.client.rpc("sandbox_list_metadata_page", args)).data).toEqual([]);
  expect((await outsider.client.rpc("sandbox_list_summary", args)).data).toEqual({
    inventoryTotal: 0,
    total: 0,
    counts: { all: 0, active: 0, need: 0, stopped: 0, failed: 0 },
    facets: { status: {}, provider: {}, harness: {}, model: {}, owner: {}, size: {} },
  });
});

test("fixture models durable_agent_sandboxes LEFT 1:1 embed with matching object, explicit null, and list exclusion", async () => {
  const [alice, bob, carol] = await Promise.all([fixtureClient("alice"), fixtureClient("bob"), fixtureClient("carol")]);
  const durableId = id(33);
  const read = (c: typeof alice.client, sid: string, org: string) =>
    c
      .from("sandboxes")
      .select("id,provider,visibility,access_owner_id,docker_host_id,durable_agent_sandboxes(sandbox_id)")
      .eq("id", sid)
      .eq("org_id", org)
      .maybeSingle()
      .then((r) => r.data);
  const byId = (c: typeof alice.client) =>
    scopedSandboxMetadata(c, { target_org: acme, include_deleted: true, target_id: durableId, row_limit: 1 }).then(
      (r) => r.data,
    );

  expect(await read(alice.client, durableId, acme)).toEqual({
    id: durableId,
    provider: "docker",
    visibility: "private",
    access_owner_id: alice.viewerId,
    docker_host_id: id(19),
    durable_agent_sandboxes: { sandbox_id: durableId },
  });
  for (const [sid, org, provider] of [
    [id(30), acme, "boat"],
    [id(11002), large, "docker"],
  ] as const)
    expect(await read(alice.client, sid, org)).toMatchObject({ id: sid, provider, durable_agent_sandboxes: null });
  expect(await read(bob.client, durableId, acme)).toBeNull();
  expect(await byId(bob.client)).toEqual([
    expect.objectContaining({ id: durableId, canOpen: false, canManage: false }),
  ]);
  expect(
    (await alice.client.rpc("sandbox_list_metadata_page", { target_org: acme })).data?.map((r) => r.id),
  ).not.toContain(durableId);
  expect(await read(carol.client, durableId, acme)).toBeNull();
  expect(await byId(carol.client)).toEqual([]);
});

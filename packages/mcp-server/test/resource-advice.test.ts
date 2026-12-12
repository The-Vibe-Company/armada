import { afterAll, beforeAll, expect, test } from "bun:test";
import type {
  ProviderResourceObservation,
  ProviderTarget,
  ResourceAdviceResponse,
  ResourceProject,
} from "@armada/core";
import { createSqlVaultStore } from "@armada/core/server";
import { openMigratedDatabase } from "../../../scripts/test-support/migrated-database.ts";
import { handleControlRequest } from "../src/control.ts";
import { createSqlData } from "../src/data.ts";
import { createJobsStore, withJobLease } from "../src/jobs/store.ts";
import { createRuntimeProvider } from "../src/runtime-provider.ts";
import { bindModalLaunchMachine } from "../src/sandbox-lifecycle.ts";
import { bunLikeSql, call, ENCRYPTION_KEY, harness, launchSandboxId, PUBLIC_URL, seedDatabase } from "./support.ts";

async function prepareFixture() {
  const db = await openMigratedDatabase();
  try {
    const server = await harness({ enrolledLaunch: true }, await seedDatabase(db));
    return { db, server };
  } catch (error) {
    try {
      await db.close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Resource advice fixture setup and cleanup failed");
    }
    throw error;
  }
}

let fixture: ReturnType<typeof prepareFixture> | undefined;
beforeAll(async () => {
  fixture = prepareFixture();
  await fixture;
});
afterAll(async () => {
  const setup = fixture;
  fixture = undefined;
  const owned = await setup?.catch(() => undefined);
  if (!owned) return;
  try {
    await owned.server.close();
  } finally {
    await owned.db.close();
  }
});

test("The advice API collects bounded samples, pins project identity and abstains without complete workload evidence", async () => {
  const setup = fixture;
  if (!setup) throw new Error("Missing resource advice harness fixture");
  const { server } = await setup;
  if (fixture !== setup) throw new Error("Resource advice fixture teardown has started");
  const token = await server.token(server.people.owner);
  const client = await server.client(token);
  const launched = await call(client, "launch", {
    provider: "boat",
    golden: "shared",
    org: server.people.org,
    harness: "claude",
    repo: "web",
    size: "small",
  });
  expect(launched.isError).toBe(false);
  const id = launchSandboxId(launched.data);
  const sql = bunLikeSql(server.db);
  const jobs = createJobsStore(sql, ENCRYPTION_KEY);
  const worker = crypto.randomUUID();
  const job = (await jobs.claim("launch", worker, 30, 1))!;
  const physical = await server.boat.provider.fork({ from: "shared" });
  await jobs.modalLaunchJournal(job).compareAndSet(id, undefined, {
    revision: 1,
    intent: id,
    operation: "create",
    phase: "allocated",
    machineId: physical.id,
  });
  expect(
    await withJobLease(sql, job, (tx) =>
      bindModalLaunchMachine(tx, { sandboxId: id, generation: 1, machineId: physical.id }, "boat"),
    ),
  ).toBe(true);
  await jobs.complete(job, worker, { status: "done" });
  await sql.query("update sandboxes set status='ready' where id=$1", [id]);
  await sql.query("update jobs set state='done' where sandbox_id=$1 and kind='launch_initial_turn'", [id]);
  const row = (
    await server.db.query<{ resource_project: ResourceProject | null; provider_sandbox_id: string }>(
      "select resource_project,provider_sandbox_id from sandboxes where id=$1",
      [id],
    )
  ).rows[0];
  if (!row) throw Error("missing launch");
  expect(row.resource_project).toMatchObject({ version: 1, dir: "web", url: "https://github.com/example/web.git" });
  let collected = 0,
    fail = false,
    partial = false;
  // Synthetic transport counters only, never claimed as real provider utilization.
  server.boat.provider.observeResources = async (providerSandboxId): Promise<ProviderResourceObservation> => {
    if (fail) throw Error("collector unavailable");
    collected++;
    return {
      version: 1,
      providerSandboxId,
      physicalId: "vm-1",
      generation: "boot-1",
      scope: "dedicated-vm",
      runtimeProvenance: "boat-dedicated-vm",
      limitations: ["sampled-memory-not-peak", "hypervisor-throttling-unavailable"],
      reading: {
        version: 1,
        bootId: "00000000-0000-0000-0000-000000000001",
        uptimeMs: collected * 10000,
        captureDurationMs: 10,
        cpuLogicalCpus: partial ? null : 2,
        cpuTotalTicks: collected * 1000,
        cpuBusyTicks: collected * 100,
        cpuStealTicks: 0,
        memoryTotalBytes: 4 * 1024 ** 3,
        memoryAvailableBytes: 3 * 1024 ** 3,
        cpuPressureSomeUsec: (collected - 1) * 1000000,
        oomKills: 0,
      },
    };
  };
  const defaultId = crypto.randomUUID();
  const dialoutId = crypto.randomUUID();
  let dialoutLookups = 0;
  const control = {
    authStore: server.auth,
    supabase: { supabaseUrl: "https://unused.test", anonKey: "test" },
    store: createSqlVaultStore(server.db),
    encryptionKey: ENCRYPTION_KEY,
    data: createSqlData(server.db),
    providers: {
      resolve: async (target: ProviderTarget) => {
        if (target.id === dialoutId) dialoutLookups++;
        return createRuntimeProvider(
          server.boat.provider,
          target.id === defaultId ? defaultId : physical.id,
          server.boat.provider,
        );
      },
    },
    now: () => server.clock.now,
  };
  const http = async (bearer = token, sandboxId = id) => {
    const response = await handleControlRequest(
      new Request(`${PUBLIC_URL}/api/v1/sandbox/advice`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ id: sandboxId }),
      }),
      control,
    );
    if (!response) throw Error("missing route");
    return response;
  };
  const first = await http();
  expect(first.status).toBe(200);
  const body = (await first.json()) as ResourceAdviceResponse;
  expect(body.advice).toMatchObject({
    version: 1,
    reason: "insufficient_coverage",
    recommendedSize: null,
    window: { considered: 1, sufficient: 0 },
    sampled: { points: 1, intervals: 0 },
    observations: { memoryPeakBytes: null, activeSeconds: null },
  });
  const same = await http();
  expect(await same.json()).toEqual(body);
  expect(collected).toBe(1);
  server.clock.now = new Date(server.clock.now.getTime() + 10000);
  const concurrent = await Promise.all([http(), http()]);
  expect(concurrent.map((r) => r.status)).toEqual([200, 200]);
  expect(collected).toBe(2);
  const second = (await (await http()).json()) as ResourceAdviceResponse;
  expect(second.advice.sampled).toMatchObject({
    points: 2,
    intervals: 1,
    allActivityCpuAverageBusyCores: 0.2,
    memoryMaxObservedBytes: 1024 ** 3,
    oomKills: 0,
  });
  expect(second.advice.observations.cpuAverageBusyCores).toBeNull();
  expect(second.advice.reason).toBe("resource_pressure");
  await expect(server.db.query("update sandboxes set resource_project=null where id=$1", [id])).rejects.toThrow(
    "immutable",
  );
  await server.db.query("update goldens set config=$1::jsonb where name='shared'", [
    JSON.stringify({ repos: [{ url: "https://github.com/acme/other.git", branch: "main", dir: "web" }], init: [] }),
  ]);
  expect(((await (await http()).json()) as ResourceAdviceResponse).advice.scope.project).toEqual(row.resource_project);
  const memberToken = await server.token(server.people.member);
  const member = await server.client(memberToken);
  const list = await call(member, "list");
  const metadata = (list.data.sandboxes as Record<string, unknown>[]).find((row) => row.id === id);
  expect(metadata).toMatchObject({ id, canOpen: false, machineSize: "small" });
  expect(metadata).not.toHaveProperty("resourceProject");
  expect(JSON.stringify(metadata)).not.toContain(row.resource_project!.url);
  expect((await http(memberToken)).status).toBe(404);
  expect(collected).toBe(2);
  expect((await http(await server.token(server.people.admin))).status).toBe(200);
  expect(collected).toBe(2);
  partial = true;
  server.clock.now = new Date(server.clock.now.getTime() + 10000);
  expect((await http()).status).toBe(200);
  fail = true;
  server.clock.now = new Date(server.clock.now.getTime() + 10000);
  expect((await http()).status).toBe(200);
  expect(
    (await server.db.query<{ count: number }>("select count(*)::integer as count from resource_observations")).rows[0]
      ?.count,
  ).toBe(2);

  await sql.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,boat_runtime)
     select $1,golden_id,org_id,owner_id,provider,$2,harness,'ready',true from sandboxes where id=$3`,
    [defaultId, defaultId, id],
  );
  fail = false;
  partial = false;
  const unpinned = await http(token, defaultId);
  expect(unpinned.status).toBe(200);
  expect(((await unpinned.json()) as ResourceAdviceResponse).advice).toMatchObject({
    scope: { project: null, size: null },
    reason: "unknown_project",
    sampled: { points: 1, intervals: 0 },
    window: { considered: 1, sufficient: 0 },
    recommendedSize: null,
  });
  await sql.query(
    `with image as (
       insert into goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id,config)
       select org_id,owner_id,'dialout-advice','private','modal','master','image','workspace','main','app','{"repos":[],"init":[]}' from sandboxes where id=$3
       returning id,org_id,owner_id
     )
     insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,runtime_transport,visibility)
     select $1,id,org_id,owner_id,'modal',$2,'codex','ready','dialout','private' from image`,
    [dialoutId, dialoutId, id],
  );
  expect((await http(token, dialoutId)).status).toBe(200);
  expect(dialoutLookups).toBe(0);
});

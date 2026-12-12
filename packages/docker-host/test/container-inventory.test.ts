import { expect, test } from "bun:test";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { createDockerContainerInventory } from "../src/container-inventory.ts";
import type { State } from "../src/daemon.ts";
import { hostFailureDetails, httpApi } from "../src/host.ts";

const state: State = {
  server: "https://armada.example.test",
  installationId: "11111111-1111-1111-1111-111111111111",
  hostId: "22222222-2222-2222-2222-222222222222",
  hostToken: "host_token",
  receipts: [],
};
const deploymentId = `https://canonical.example.test/${state.hostId}/${state.installationId}`;
const owned = "a".repeat(64);
const foreign = "b".repeat(64);
const untagged = "c".repeat(64);
const sandboxId = "33333333-3333-3333-3333-333333333333";
const generation = "44444444-4444-4444-4444-444444444444";
const created = "2026-11-18T15:01:02.123456789Z";

function inspection(machineId: string, installationId: string, hostId: string, sandbox: string) {
  const labels = { installation: installationId, host: hostId, sandbox, generation };
  return {
    Id: machineId,
    Created: created,
    Name: "/observed-container",
    Config: {
      Labels: Object.fromEntries(Object.entries(labels).map(([key, value]) => [`dev.armada.machine.${key}`, value])),
    },
  };
}

function engine(list: () => Promise<unknown>, inspect: (id: string) => unknown = () => null) {
  return createDockerEngineClient("unix:///test.sock", {
    async fetch(url, init) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/containers/json") {
        expect(searchParams.get("all")).toBe("1");
        expect(JSON.parse(searchParams.get("filters")!)).toEqual({
          label: [`dev.armada.machine.installation=${state.installationId}`, `dev.armada.machine.host=${state.hostId}`],
        });
        return Response.json(await list());
      }
      const row = inspect(pathname.split("/")[2]!);
      return row ? Response.json(row) : Response.json({ message: "No such container" }, { status: 404 });
    },
  });
}

test("lists physical containers for the loaded registration even without local receipts", async () => {
  const rows = {
    [owned]: inspection(owned, state.installationId, state.hostId, sandboxId),
    [foreign]: inspection(foreign, state.installationId, sandboxId, sandboxId),
    [untagged]: inspection(untagged, state.installationId, state.hostId, ""),
  };
  const inventory = createDockerContainerInventory(
    engine(
      async () => [owned, foreign, untagged].map((Id) => ({ Id })),
      (id) => rows[id],
    ),
    state,
    deploymentId,
  );

  expect(await Array.fromAsync(inventory.listInventory())).toEqual([
    {
      machineId: owned,
      deploymentId,
      sandboxId,
      generation,
      createdAt: new Date("2026-11-18T15:01:02.123Z"),
      containerName: "observed-container",
    },
  ]);
});

test("a container disappearing before inspection makes the inventory incomplete", async () => {
  const inventory = createDockerContainerInventory(
    engine(async () => [{ Id: owned }]),
    state,
    deploymentId,
  );
  await expect(Array.fromAsync(inventory.listInventory())).rejects.toThrow("Incomplete Docker container inspection");
});

test("a malformed or duplicated Engine listing fails closed before inspection", async () => {
  for (const rows of [[{ Id: owned }, { Id: owned }], [{ Id: "short" }], { message: "nope" }]) {
    const inventory = createDockerContainerInventory(
      engine(async () => rows),
      state,
      deploymentId,
    );
    await expect(Array.fromAsync(inventory.listInventory())).rejects.toThrow("Invalid Docker container inventory");
  }
});

const identityOffers = [
  ["canonical", deploymentId, deploymentId],
  ["preceding release", undefined, `${state.server}/${state.hostId}/${state.installationId}`],
] as const;

test.each(identityOffers)("posts authenticated inventory for the %s offer", async (_name, offer, expectedId) => {
  let capability: number | undefined;
  let scans = 0;
  const reports: unknown[] = [];
  const listing = Promise.withResolvers<void>();
  const api = httpApi(
    (async (url, init) => {
      if (String(url).endsWith("/poll"))
        return Response.json({
          job: null,
          containerInventory: capability,
          containerInventoryDeploymentId: offer,
        });
      expect(url).toBe(`${state.server}/api/docker-host/container-inventory`);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${state.hostToken}`);
      expect(init?.redirect).toBe("error");
      reports.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    undefined,
    undefined,
    undefined,
    {
      engine: engine(
        async () => {
          scans++;
          await listing.promise;
          return [{ Id: owned }];
        },
        () => inspection(owned, state.installationId, state.hostId, sandboxId),
      ),
      failed: () => reports.push("report failed"),
    },
  );

  await api.poll(state);
  capability = 2;
  await api.poll(state);
  expect(scans).toBe(0);

  capability = 1;
  expect(await api.poll(state, { waitSeconds: 20 })).toMatchObject({ job: null });
  await api.poll(state);
  expect(scans).toBe(1);
  expect(reports).toEqual([]);

  listing.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await api.poll(state);
  expect(scans).toBe(1);
  expect(reports).toEqual([
    {
      installationId: state.installationId,
      containers: [
        {
          machineId: owned,
          sandboxId,
          generation,
          deploymentId: expectedId,
          containerName: "observed-container",
          createdAt: "2026-11-18T15:01:02.123Z",
        },
      ],
    },
  ]);
});

test("stopping inventory drains the current Docker call and prevents publishing or starting another scan", async () => {
  let scans = 0;
  let reports = 0;
  const listing = Promise.withResolvers<void>();
  const api = httpApi(
    (async (url) => {
      if (String(url).endsWith("/poll")) return Response.json({ job: null, containerInventory: 1 });
      reports++;
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    undefined,
    undefined,
    undefined,
    {
      engine: engine(async () => {
        scans++;
        await listing.promise;
        return [];
      }),
      failed: () => {
        throw new Error("Stopping inventory should not report an error");
      },
    },
  );

  await api.poll(state);
  let drained = false;
  const stopping = api.stopInventory().then(() => {
    drained = true;
  });
  await api.poll(state);
  expect(drained).toBe(false);
  listing.resolve();
  await stopping;
  await api.poll(state);
  expect(scans).toBe(1);
  expect(reports).toBe(0);
});

test("inventory reports HTTP refusal as an upload failure without response data", async () => {
  const failure = Promise.withResolvers<{ phase: string; errorClass: string; httpStatus?: number }>();
  const api = httpApi(
    (async (url) =>
      String(url).endsWith("/poll")
        ? Response.json({ job: null, containerInventory: 1 })
        : new Response("private server detail", { status: 503 })) as typeof fetch,
    undefined,
    undefined,
    undefined,
    {
      engine: engine(async () => []),
      failed(phase, error) {
        failure.resolve({ phase, ...hostFailureDetails(error) });
      },
    },
  );
  try {
    await api.poll(state);
    expect(await failure.promise).toEqual({
      phase: "inventory_upload",
      errorClass: "HostRequestDenied",
      httpStatus: 503,
    });
  } finally {
    await api.stopInventory();
  }
});

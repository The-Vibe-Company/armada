import { expect, test } from "bun:test";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { dockerResourcePolicy } from "../../core/src/docker-resources.ts";
import {
  availableForArmada,
  createAvailabilitySampler,
  createLinuxObserver,
  smoothHeadroom,
} from "../src/availability.ts";
import type { State } from "../src/daemon.ts";

const GIB = 1024 ** 3;

test("headroom credits Armada working set and CPU, excludes external use and never exceeds hardware", () => {
  const own = { cpus: 2, memoryBytes: 2.5 * GIB };
  expect(availableForArmada({ cpus: 8, memoryBytes: 32 * GIB }, 10 * GIB, 5, own)).toEqual({
    availableCpus: 5,
    availableMemoryBytes: 12.5 * GIB,
  });
  expect(availableForArmada({ cpus: 2, memoryBytes: 4 * GIB }, 4 * GIB, 0, own)).toEqual({
    availableCpus: 2,
    availableMemoryBytes: 4 * GIB,
  });
});

test("availability drops immediately and recovers gradually without permanently losing a boundary slot", () => {
  const high = { availableCpus: 8, availableMemoryBytes: 32 * GIB };
  const low = { availableCpus: 2, availableMemoryBytes: 8 * GIB };
  expect(smoothHeadroom(high, low)).toEqual(low);
  let value = smoothHeadroom(low, high);
  expect(value).toEqual({ availableCpus: 3.5, availableMemoryBytes: 14 * GIB });
  for (let i = 0; i < 40; i++) value = smoothHeadroom(value, high);
  expect(value).toEqual(high);
});

test("blocked tasks that inflate the load average do not hide idle CPUs", async () => {
  let times = "100 0 100 800 0 0 0 0 0 0";
  let load = 40;
  let cores = "cpu0 1\ncpu1 1\ncpu2 1\ncpu3 1\n";
  const observe = createLinuxObserver(
    async (path) => (path === "/proc/meminfo" ? "MemAvailable: 1024 kB\n" : `cpu  ${times}\n${cores}`),
    () => load,
  );
  const next = async (value: string) => {
    times = value;
    return (await observe()).load;
  };
  expect(await observe()).toEqual({ memAvailable: 1024 ** 2, load: 40 });
  expect(await next("150 0 150 1000 100 0 0 0 0 0")).toBe(1);
  expect(await next("150 0 150 1000 100 0 0 0 0 0")).toBe(40);
  expect(await next("150 0 150 1100 100 0 0 100 50 0")).toBe(2);
  expect(await next("500 0 150 1100 100 20 20 110 50 0")).toBe(40);
  expect(await next("400 0 150 1400 100 20 20 110 50 0")).toBe(40);
  load = 0.5;
  expect(await next("500 0 150 1500 100 20 20 110 50 0")).toBe(0.5);
  load = 40;
  cores = "";
  expect(await next("600 0 150 1600 100 20 20 110 50 0")).toBe(40);
});

test("one-shot stats credit CPU deltas and working set and tolerate a disappearing container", async () => {
  let system = 100;
  const failures: unknown[] = [];
  const Id = "a".repeat(64);
  const sample = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch(url, init) {
        expect(init.unix).toBe("/test.sock");
        if (new URL(url).pathname === "/containers/json")
          return Response.json([
            { Id, Labels: { "dev.armada.machine.installation": "installation", "dev.armada.machine.host": "host" } },
          ]);
        expect(url).toEndWith(`/${Id}/stats?stream=false&one-shot=true`);
        if (system === 300) return new Response(null, { status: 404 });
        return Response.json({
          cpu_stats: { cpu_usage: { total_usage: system / 2 }, system_cpu_usage: system, online_cpus: 2 },
          memory_stats: { usage: 1024, stats: { total_inactive_file: 2048, inactive_file: 256 } },
        });
      },
    }),
    (error) => failures.push(error),
    { platform: "linux", observeLinux: async () => ({ memAvailable: 0, load: 1 }) },
  );
  const state = { installationId: "installation", hostId: "host" } as State;
  const observed = await sample(state);
  expect(observed.availableCpus).toBe(observed.cpus - 1);
  expect(observed.availableMemoryBytes).toBe(768);
  system = 200;
  expect((await sample(state)).availableCpus).toBe(observed.cpus - 0.75);
  system = 300;
  expect((await sample(state)).availableMemoryBytes).toBe(0);
  expect(failures).toHaveLength(0);
});

test("macOS bounds host headroom by Docker VM resources even when host load exceeds VM core count", async () => {
  const paths: string[] = [];
  const sample = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch(url) {
        const { pathname } = new URL(url);
        paths.push(pathname);
        return Response.json(pathname === "/info" ? { NCPU: 2, MemTotal: 8 * GIB } : []);
      },
    }),
    undefined,
    {
      platform: "darwin",
      resources: () => ({ cpus: 8, memoryBytes: 32 * GIB }),
      darwinOs: { freemem: () => 12 * GIB, loadavg: () => [3, 10, 20] },
    },
  );
  const state = { installationId: "installation", hostId: "host" } as State;
  expect(await sample(state)).toEqual({
    cpus: 2,
    memoryBytes: 8 * GIB,
    availableCpus: 2,
    availableMemoryBytes: 8 * GIB,
  });
  expect(paths).toEqual(["/info", "/containers/json"]);
});

test("macOS caps cached observations after a VM resize during an inventory failure", async () => {
  let vm = { NCPU: 8, MemTotal: 16 * GIB };
  let inventoryDown = false;
  const sample = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch(url) {
        if (new URL(url).pathname === "/info") return Response.json(vm);
        return inventoryDown ? new Response(null, { status: 500 }) : Response.json([]);
      },
    }),
    undefined,
    {
      platform: "darwin",
      resources: () => ({ cpus: 12, memoryBytes: 32 * GIB }),
      darwinOs: { freemem: () => 20 * GIB, loadavg: () => [1, 0, 0] },
    },
  );
  const state = { installationId: "installation", hostId: "host" } as State;
  expect((await sample(state)).availableMemoryBytes).toBe(16 * GIB);
  vm = { NCPU: 4, MemTotal: 6 * GIB };
  inventoryDown = true;
  expect(await sample(state)).toEqual({
    cpus: 4,
    memoryBytes: 6 * GIB,
    availableCpus: 4,
    availableMemoryBytes: 6 * GIB,
  });
});

test("macOS withholds unknown VM capacity and preserves verified totals if Engine info later fails", async () => {
  let infoRequests = 0;
  const failures: unknown[] = [];
  const sample = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch(url) {
        if (new URL(url).pathname !== "/info") return Response.json([]);
        infoRequests++;
        if (infoRequests === 2) return Response.json({ NCPU: 12, MemTotal: 0 });
        if (infoRequests === 3) return Response.json({ NCPU: 2, MemTotal: 8 * GIB });
        throw new Error("Engine unavailable");
      },
    }),
    (error) => failures.push(error),
    {
      platform: "darwin",
      resources: () => ({ cpus: 12, memoryBytes: 32 * GIB }),
      darwinOs: { freemem: () => 20 * GIB, loadavg: () => [1, 0, 0] },
    },
  );
  const state = { installationId: "installation", hostId: "host" } as State;
  for (let attempt = 0; attempt < 2; attempt++) {
    const resources = await sample(state);
    expect(resources).toEqual({ cpus: 0.01, memoryBytes: 6 * 1024 ** 2, availableCpus: 0, availableMemoryBytes: 0 });
    expect(dockerResourcePolicy(resources).capacity).toBe(0);
  }
  expect(await sample(state)).toEqual({
    cpus: 2,
    memoryBytes: 8 * GIB,
    availableCpus: 2,
    availableMemoryBytes: 8 * GIB,
  });
  expect(await sample(state)).toEqual({ cpus: 2, memoryBytes: 8 * GIB, availableCpus: 0, availableMemoryBytes: 0 });
  expect(failures).toHaveLength(3);
});

test("failed collection cannot replay idle capacity under Linux memory pressure", async () => {
  let available = 16 * GIB;
  const sample = createAvailabilitySampler(
    createDockerEngineClient("unix:///test.sock", {
      async fetch() {
        return available < 16 * GIB ? new Response(null, { status: 503 }) : Response.json([]);
      },
    }),
    undefined,
    {
      platform: "linux",
      resources: () => ({ cpus: 8, memoryBytes: 16 * GIB }),
      observeLinux: async () => {
        if (available < 0) throw Error("missing meminfo");
        return { memAvailable: available, load: 0 };
      },
    },
  );
  const state = { installationId: "installation", hostId: "host" } as State;
  expect(dockerResourcePolicy(await sample(state)).capacity).toBe(3);
  available = GIB;
  expect(dockerResourcePolicy(await sample(state)).capacity).toBe(0);
  available = -1;
  expect(await sample(state)).toMatchObject({ availableCpus: 0, availableMemoryBytes: 0 });
});

test.each([10, 25, 50, 100])(
  "samples %i containers without waiting on the slowest probe in each group",
  async (count) => {
    const Labels = { "dev.armada.machine.installation": "installation", "dev.armada.machine.host": "host" };
    const rows = Array.from({ length: count }, (_, i) => ({ Id: i.toString(16).padStart(64, "0"), Labels }));
    const first = Promise.withResolvers<void>();
    let probes = 0,
      active = 0,
      peak = 0;
    const sample = createAvailabilitySampler(
      createDockerEngineClient("unix:///test.sock", {
        async fetch(url) {
          if (new URL(url).pathname === "/containers/json") return Response.json(rows);
          peak = Math.max(peak, ++active);
          if (++probes === 1) await first.promise;
          else await Promise.resolve();
          active--;
          return Response.json({ cpu_stats: { cpu_usage: { total_usage: 1 } }, memory_stats: { usage: 1024 } });
        },
      }),
      undefined,
      { platform: "linux", observeLinux: async () => ({ memAvailable: 0, load: 0 }) },
    );
    const result = sample({ installationId: "installation", hostId: "host" } as State);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = probes;
    first.resolve();
    expect((await result).availableMemoryBytes).toBe(count * 1024);
    expect(started).toBe(count);
    expect(peak).toBe(Math.min(count, 32));
  },
);

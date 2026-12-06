import { expect, test } from "bun:test";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { availableForArmada, createAvailabilitySampler, smoothHeadroom } from "../src/availability.ts";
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
    async () => ({ memAvailable: 0, load: 1 }),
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

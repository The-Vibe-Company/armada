import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOCKER_DISK_FLOOR_BYTES,
  DockerDiskFloorError,
  requireDockerDiskSpace,
} from "../../core/src/docker-disk-policy.ts";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import type { DockerMachineRequest } from "../../core/src/docker-machine.ts";
import { dockerDiskFreeBytes, stoppedSandboxBytes, withDiskFloor } from "../src/disk.ts";

test("fresh disk proof gates allocating work at the floor but never gates cleanup", async () => {
  const effects: string[] = [];
  let samples = 0;
  let free: number | null = DOCKER_DISK_FLOOR_BYTES - 1;
  const executor = withDiskFloor(
    {
      async create() {
        effects.push("create");
      },
      async resume() {
        effects.push("resume");
      },
      async stop() {
        effects.push("stop");
      },
      async delete() {
        effects.push("delete");
      },
      async stopIfExpired() {
        effects.push("expire");
      },
    },
    async () => {
      samples++;
      return free;
    },
  );
  const request = {} as DockerMachineRequest;
  for (const unavailable of [free, null, -1, NaN]) {
    free = unavailable;
    await expect(executor.create(request)).rejects.toBeInstanceOf(DockerDiskFloorError);
    await expect(executor.resume!(request)).rejects.toBeInstanceOf(DockerDiskFloorError);
  }
  expect(effects).toEqual([]);
  expect(samples).toBe(8);
  await executor.stop(request);
  await executor.delete(request);
  await executor.stopIfExpired(request);
  free = DOCKER_DISK_FLOOR_BYTES;
  await executor.create(request);
  expect(effects).toEqual(["stop", "delete", "expire", "create"]);
});

test("stopped usage counts owned writable layers and each attached volume once, including pre-start containers", async () => {
  const state = { installationId: "installation", hostId: "host" };
  let wrongOwner = false;
  const engine = createDockerEngineClient("unix:///test.sock", {
    async fetch(url) {
      const path = new URL(url);
      if (path.pathname === "/containers/json") {
        expect(path.searchParams.get("all")).toBe("1");
        expect(path.searchParams.get("size")).toBe("1");
        expect(JSON.parse(path.searchParams.get("filters")!)).toEqual({
          status: ["exited", "dead", "created"],
          label: ["dev.armada.machine.installation=installation", "dev.armada.machine.host=host"],
        });
        const Labels = {
          "dev.armada.machine.installation": wrongOwner ? "other" : state.installationId,
          "dev.armada.machine.host": state.hostId,
        };
        return Response.json(
          ["home", "home", "created-home"].map((Name, index) => ({
            Id: String(index).padStart(64, "0"),
            Labels,
            State: index === 2 ? "created" : "exited",
            SizeRw: index === 2 ? undefined : 100,
            Mounts: [{ Type: "volume", Name }],
          })),
        );
      }
      expect(path.pathname + path.search).toBe("/system/df?type=volume");
      return Response.json({
        Volumes: [
          { Name: "home", UsageData: { Size: 1_200_000_000 } },
          { Name: "created-home", UsageData: { Size: 1000 } },
        ],
      });
    },
  });
  expect(await stoppedSandboxBytes(engine, state)).toBe(1_200_001_200);
  wrongOwner = true;
  expect(await stoppedSandboxBytes(engine, state)).toBeNull();
});

test("concurrent disk checks share an Engine root lookup and refresh it after socket replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-disk-test-"));
  const socket = join(directory, "docker.sock");
  const calls: string[] = [];
  const engine = createDockerEngineClient(`unix://${socket}`, {
    async fetch(url) {
      calls.push(new URL(url).pathname);
      return Response.json({ DockerRootDir: directory });
    },
  });
  const sample = () => dockerDiskFreeBytes(engine, socket, directory);
  try {
    await writeFile(socket, "");
    for (const bytes of await Promise.all([sample(), sample()])) expect(bytes).toBeGreaterThanOrEqual(0);
    expect(await sample()).toBeGreaterThanOrEqual(0);
    expect(calls).toEqual(["/info"]);
    await rename(socket, `${socket}.old`);
    await writeFile(socket, "");
    expect(await sample()).toBeGreaterThanOrEqual(0);
    expect(calls).toEqual(["/info", "/info"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  { platform: "darwin", rootError: "ENOENT", free: DOCKER_DISK_FLOOR_BYTES, fallback: true, allowed: true },
  { platform: "darwin", rootError: "ENOENT", free: DOCKER_DISK_FLOOR_BYTES - 1, fallback: true, allowed: false },
  { platform: "darwin", rootError: "ENOENT", free: null, fallback: true, allowed: false },
  { platform: "darwin", rootError: "EACCES", free: DOCKER_DISK_FLOOR_BYTES, fallback: false, allowed: false },
  { platform: "linux", rootError: "ENOENT", free: DOCKER_DISK_FLOOR_BYTES, fallback: false, allowed: false },
  { platform: "darwin", rootError: null, free: DOCKER_DISK_FLOOR_BYTES - 1, fallback: false, allowed: false },
  { platform: "linux", rootError: null, free: DOCKER_DISK_FLOOR_BYTES, fallback: false, allowed: true },
] as const)(
  "disk floor uses stateDir only for a missing Darwin Docker root (%p)",
  async ({ platform, rootError, free, fallback, allowed }) => {
    const directory = await mkdtemp(join(tmpdir(), "armada-disk-test-"));
    const socket = join(directory, "docker.sock");
    const root = "/var/lib/docker";
    const paths: string[] = [];
    const failures: unknown[] = [];
    const engine = createDockerEngineClient(`unix://${socket}`, {
      async fetch(url) {
        expect(new URL(url).pathname).toBe("/info");
        return Response.json({ DockerRootDir: root });
      },
    });
    try {
      await writeFile(socket, "");
      const bytes = await dockerDiskFreeBytes(engine, socket, directory, (error) => failures.push(error), {
        platform,
        async readDisk(path) {
          paths.push(path);
          const code = path === root ? rootError : free === null ? "EIO" : null;
          if (code) throw Object.assign(new Error("statfs failed"), { code });
          return { bavail: BigInt(free!), bsize: 1n };
        },
      });
      expect(paths).toEqual(fallback ? [root, directory] : [root]);
      expect(bytes).toBe(rootError && !fallback ? null : free);
      expect(failures).toHaveLength(bytes === null ? 1 : 0);
      if (allowed) expect(() => requireDockerDiskSpace(bytes)).not.toThrow();
      else expect(() => requireDockerDiskSpace(bytes)).toThrow(DockerDiskFloorError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_DEFAULT_IMAGE } from "../src/docker-api.ts";
import { DOCKER_DISK_FLOOR_BYTES, DockerDiskFloorError, requireDockerDiskSpace } from "../src/docker-disk-policy.ts";
import { canonicalDockerHostJob, dockerMachineJobId, parseDockerHostJob } from "../src/docker-host-job.ts";
import { DOCKER_LOCAL_IMAGE_LABELS } from "../src/docker-image.ts";
import {
  createDockerMachineExecutor,
  DOCKER_IMAGE_PULL_TIMEOUT_MS,
  type DockerMachineRequest,
  DockerMountPreparationInterrupted,
} from "../src/docker-machine.ts";
import { dockerResourceArgs } from "../src/docker-resources.ts";
import { officialSandboxImage } from "../src/official-sandbox-image.ts";

const installationId = "11111111-1111-1111-1111-111111111111";
const hostId = "22222222-2222-2222-2222-222222222222";
const request: DockerMachineRequest = {
  sandboxId: "33333333-3333-3333-3333-333333333333",
  generation: "44444444-4444-4444-4444-444444444444",
  image: `debian@sha256:${"a".repeat(64)}`,
  ttlSeconds: 60,
};
const localImageId = `sha256:${"f".repeat(64)}`;
const durableVolume = {
  actorId: "aaaaaaa1-1111-4111-8111-111111111111",
  mountPath: "/var/lib/armada-state",
  initialize: true,
};
const actor = { ...request, durableVolume };
const replay = { ...actor, requireExistingDurableVolume: true } as const;
const nextWake = {
  ...request,
  sandboxId: "55555555-5555-5555-5555-555555555555",
  generation: "66666666-6666-6666-6666-666666666666",
  durableVolume: { ...durableVolume, initialize: false },
};

// Minimal independent Docker state machine: inspect returns stored Docker-shaped records,
// not receipts or ownership decisions supplied by the executor.
function fixture(
  limits?: () => { cpus: number; memoryBytes: number; pids: number },
  sharedArtifacts?: { dir: string; ensure(): Promise<boolean> },
  beforeRestoreAllocation?: () => Promise<void>,
) {
  const containers = new Map<string, any>();
  const volumes = new Map<string, any>();
  const calls: {
    argv: readonly string[];
    stdin: string | Uint8Array | undefined;
    options?: { timeoutMs?: number };
  }[] = [];
  const copies = new Map<string, Uint8Array>();
  const writableRoots = new Set<string>();
  const workspaces = new Map<string, string>();
  let time = 1000;
  let failCommand = "";
  let retainRemoved = false;
  let refuseBinds = false;
  let nextContainerId = 1;
  // Images present on the host (by reference, as `docker image inspect` reports them), and those its registry serves.
  const images = new Map<string, unknown>([[request.image, { Id: request.image }]]);
  const registry = new Set<string>();
  const cli = {
    async run(argv: readonly string[], stdin?: string | Uint8Array, options?: { timeoutMs?: number }) {
      calls.push({ argv, stdin, ...(options ? { options } : {}) });
      const [kind, action] = argv;
      if (kind === "image") {
        const image = argv.at(-1) ?? "";
        if (action === "pull" && registry.has(image)) images.set(image, { Id: image });
        return {
          exitCode: images.has(image) ? 0 : 1,
          stdout: action === "inspect" ? JSON.stringify([images.get(image)]) : "",
        };
      }
      if (kind === "run") {
        const name = argv[argv.indexOf("--name") + 1];
        if (!name || containers.has(name)) return { exitCode: 1, stdout: "" };
        const sourceId = argv[argv.indexOf("--volumes-from") + 1]?.replace(/:ro$/, "");
        const source = [...containers.values()].find((container) => container.Id === sourceId);
        const destination = argv[argv.indexOf("--mount") + 1]?.match(/^type=volume,src=([^,]+),/)?.[1];
        if (!source || !destination || !volumes.has(destination)) return { exitCode: 1, stdout: "" };
        if (failCommand === "copy helper start") {
          const label = argv[argv.indexOf("--label") + 1] ?? "";
          const equals = label.indexOf("=");
          containers.set(name, {
            Id: String(nextContainerId++).padStart(64, "0"),
            Name: `/${name}`,
            Config: {
              Image: argv[argv.indexOf("--entrypoint") + 2],
              Labels: { [label.slice(0, equals)]: label.slice(equals + 1) },
            },
            HostConfig: { VolumesFrom: [`${sourceId}:ro`] },
            State: { Status: "created", Running: false },
            Mounts: [
              { ...source.Mounts[0], RW: false },
              { Type: "volume", Name: destination, Destination: "/restore", RW: true },
            ],
          });
          return { exitCode: 1, stdout: "" };
        }
        const workspace = workspaces.get(source.Mounts[0].Name) ?? "";
        workspaces.set(destination, failCommand === "copy" ? workspace.slice(0, 1) : workspace);
        return { exitCode: failCommand === "copy" ? 1 : 0, stdout: "" };
      }
      if (`${kind} ${action}` === failCommand) return { exitCode: 1, stdout: "SECRET Docker diagnostic" };
      if (kind === "cp") {
        const [name, destination] = (argv.at(-1) ?? "").split(":");
        const container = containers.get(name ?? "") ?? [...containers.values()].find((c) => c.Id === name);
        if (!name || !container?.State.Running || !(stdin instanceof Uint8Array))
          return { exitCode: 1, stdout: "invalid copy destination or archive" };
        if (destination !== "/home") {
          const leaf = Buffer.from(stdin).toString("utf8", 0, 100).split("\0")[0];
          const mount = container.Mounts.find(
            (m: { Destination: string }) => m.Destination === `${destination}/${leaf}`,
          );
          if (!mount) return { exitCode: 1, stdout: "" };
          writableRoots.add(mount.Name);
        }
        copies.set(name, stdin);
        return { exitCode: 0, stdout: "" };
      }
      const store = kind === "container" ? containers : volumes;
      const last = argv.at(-1)!;
      const value = (flag: string) => argv[argv.indexOf(flag) + 1]!;
      const labels: Record<string, string> = {};
      argv.forEach((arg, i) => {
        if (arg === "--label") {
          const pair = argv[i + 1]!;
          const split = pair.indexOf("=");
          labels[pair.slice(0, split)] = pair.slice(split + 1);
        }
      });
      if (action === "ls") {
        const filter = argv.find((arg) => arg.startsWith("volume="))?.slice(7);
        const rows =
          kind === "container" && (argv.includes("--quiet") || value("--format") === "{{.ID}}")
            ? [...containers.values()]
                .filter((c) => !filter || c.Mounts.some((m: { Name: string }) => m.Name === filter))
                .map((container) => container.Id)
            : [...store.keys()].map((name) => JSON.stringify(name));
        return { exitCode: 0, stdout: rows.join("\n") };
      }
      if (action === "inspect") return { exitCode: store.has(last) ? 0 : 1, stdout: JSON.stringify([store.get(last)]) };
      if (action === "create" && kind === "volume") {
        const volume = { Name: last, Driver: "local", Scope: "local", Options: null, Labels: labels };
        if (!store.has(last)) store.set(last, { ...volume, Mountpoint: `/volumes/${last}` });
      } else if (action === "create") {
        const name = value("--name");
        if (store.has(name)) return { exitCode: 1, stdout: "name already exists" };
        if (refuseBinds && argv.some((arg) => arg.startsWith("type=bind,")))
          return { exitCode: 1, stdout: "bind source path does not exist" };
        const mountOptions = argv
          .flatMap((arg, i) => (arg === "--mount" ? [argv[i + 1]!] : []))
          .map((spec) => Object.fromEntries(spec.split(",").map((part) => part.split("="))));
        const workspace = mountOptions.find((mount) => mount.dst === "/home/user")!;
        const home = workspace.src;
        if (home && !workspaces.get(home) && !("volume-nocopy" in workspace))
          workspaces.set(home, "image default workspace");
        const mounts = mountOptions.map((mount) =>
          mount.type === "bind"
            ? { Type: "bind", Source: mount.src, Destination: mount.dst, RW: !("readonly" in mount) }
            : {
                Type: mount.type,
                Name: mount.src,
                Destination: mount.dst,
                RW: true,
                ...(mount.src !== home && { Driver: "local", Source: volumes.get(mount.src!)?.Mountpoint }),
              },
        );
        store.set(name, {
          Id: String(nextContainerId++).padStart(64, "0"),
          Image: localImageId,
          Name: `/${name}`,
          Config: { Image: argv[argv.indexOf("--entrypoint") + 2], User: value("--user"), Labels: labels },
          HostConfig: {
            Privileged: false,
            CapDrop: [value("--cap-drop")],
            SecurityOpt: [value("--security-opt")],
            Mounts: mountOptions.map((m) => ({
              Type: m.type,
              Source: m.src,
              Target: m.dst,
              VolumeOptions: { NoCopy: "volume-nocopy" in m },
            })),
          },
          Mounts: mounts,
          State: { Status: "created", Running: false },
        });
      } else if (action === "start" || action === "stop" || action === "update") {
        const container = store.get(last) ?? [...containers.values()].find((container) => container.Id === last);
        if (!container) return { exitCode: 1, stdout: "missing" };
        if (action === "update") container.resourcesUpdated = true;
        else container.State = { Status: action === "start" ? "running" : "exited", Running: action === "start" };
      } else if (action === "rm") {
        if (
          kind === "volume" &&
          [...containers.values()].some((c) => c.Mounts.some((m: { Name?: string }) => m.Name === last))
        )
          return { exitCode: 1, stdout: "" };
        const name =
          kind === "container" ? ([...containers].find(([, container]) => container.Id === last)?.[0] ?? last) : last;
        if (!retainRemoved) {
          store.delete(name);
          if (kind === "volume") {
            workspaces.delete(name);
            writableRoots.delete(name);
          }
        }
      } else if (action === "exec" && argv.at(-2) === "armada-state") {
        const container = [...containers.values()].find((c) => c.Id === argv[6]);
        const mount = container?.Mounts.find((m: { Destination: string }) => m.Destination === last);
        if (!mount || !container.State.Running || value("--user") !== "1000:1000") return { exitCode: 1, stdout: "" };
        if (writableRoots.has(mount.Name)) return { exitCode: 0, stdout: "ready" };
        return { exitCode: 0, stdout: workspaces.has(mount.Name) ? "" : "0:0:755" };
      } else if (action !== "exec") throw new Error("Unexpected fake Docker operation");
      return { exitCode: 0, stdout: "" };
    },
  };
  const executor = createDockerMachineExecutor({
    ...(beforeRestoreAllocation ? { beforeRestoreAllocation } : {}),
    installationId,
    hostId,
    cli,
    now: () => time,
    readArchive: () => Promise.reject(Error("Unexpected output collection")),
    ...(limits ? { limits } : {}),
    ...(sharedArtifacts ? { sharedArtifacts } : {}),
  });
  return {
    executor,
    containers,
    volumes,
    calls,
    copies,
    workspaces,
    images,
    setTime: (v: number) => {
      time = v;
    },
    fail: (v: string) => {
      failCommand = v;
    },
    refuseBinds: () => {
      refuseBinds = true;
    },
    retainRemoved: () => {
      retainRemoved = true;
    },
    registry,
    cli,
  };
}

function expireAfter(f: ReturnType<typeof fixture>, end: number, matches: (argv: readonly string[]) => boolean) {
  const run = f.cli.run;
  f.cli.run = async (...args) => {
    const result = await run(...args);
    if (matches(args[0])) f.setTime(end);
    return result;
  };
}

describe("Docker machine executor", () => {
  test("durable mailbox jobs use canonical descriptors and a separate archive identity", () => {
    const requestId = dockerMachineJobId(actor.generation, "deleteDurableVolume");
    const job = { requestId, operation: "deleteDurableVolume", request: actor } as const;
    expect(requestId).toBe("bc24e09c-b752-eaab-3847-8d5353a91137");
    expect(requestId).not.toBe(dockerMachineJobId(actor.generation, "delete"));
    expect(parseDockerHostJob(job)).toEqual(job);
    const reordered = { initialize: true, mountPath: durableVolume.mountPath, actorId: durableVolume.actorId };
    expect(canonicalDockerHostJob({ ...job, request: { ...request, durableVolume: reordered } })).toBe(
      JSON.stringify({ operation: job.operation, request: actor }),
    );
    expect(() => parseDockerHostJob({ ...job, request })).toThrow();
    expect(() => parseDockerHostJob({ ...job, machineId: "a".repeat(64) })).toThrow();
    expect(() => parseDockerHostJob({ ...job, operation: "create", request: replay })).toThrow();
  });

  test("durable volume admission rejects unsafe descriptors before any Docker access", async () => {
    const f = fixture();
    const paths = ["/", "/data/../user", "/tmp", "/tmp/x", "/var/tmp/x", "/var/run", "/var", "/dev", "/opt"];
    const invalid = [
      { actorId: durableVolume.actorId.toUpperCase() },
      { actorId: "invalid" },
      { initialize: 1 },
      { initialize: undefined },
      { name: "unmanaged" },
      ...[...paths, "/home/user", "/opt/armada/cache", "/data,ro"].map((mountPath) => ({ mountPath })),
    ].map((change) => ({ ...durableVolume, ...change }));
    for (const value of [...invalid, undefined, null, [], Object.create(durableVolume)]) {
      const bad = { ...request, durableVolume: value } as DockerMachineRequest;
      expect(() => parseDockerHostJob({ requestId: request.sandboxId, operation: "create", request: bad })).toThrow();
      await expect(f.executor.create(bad)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const inherited = Object.assign(Object.create({ durableVolume }), request);
    expect(() => parseDockerHostJob({ requestId: actor.sandboxId, operation: "create", request: inherited })).toThrow();
    await expect(f.executor.create(inherited)).rejects.toThrow("invalid_request");
    await expect(f.executor.deleteDurableVolume(request)).rejects.toThrow("invalid_request");
    expect(f.calls).toHaveLength(0);
  });

  test("a missing durable volume never becomes an empty wake or an interrupted create replay", async () => {
    const f = fixture();
    await expect(f.executor.create(nextWake)).rejects.toThrow("ownership_mismatch");
    await expect(f.executor.create(replay)).rejects.toThrow("ownership_mismatch");
    expect(f.volumes.size).toBe(0);
    f.fail("container create");
    await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
    const name = [...f.volumes.keys()].find((key) => !key.endsWith("-home"))!;
    expect(f.volumes.delete(name)).toBe(true);
    f.fail("");
    await expect(f.executor.create(actor)).rejects.toThrow("ownership_mismatch");
    expect(f.volumes.has(name)).toBe(false);
    expect(f.containers.size).toBe(0);
  });

  test.each(["container start", "container exec"])(
    "CLI replay after interrupted %s prepares the exact mount once and keeps it across wakes",
    async (interrupted) => {
      const f = fixture();
      f.fail(interrupted);
      await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
      const original = [...f.containers.values()][0];
      const disk = original.Mounts[1].Name;
      const volume = f.volumes.get(disk);
      f.fail("");
      f.calls.length = 0;
      expect((await f.executor.create(replay)).machineId).toBe(original.Id);
      expect(f.calls.some(({ argv }) => argv[1] === "create")).toBe(false);
      const probe = f.calls.find(({ argv }) => argv.at(-2) === "armada-state")!.argv;
      expect(probe.at(-3)).toContain('find "$1" -maxdepth 0 -type d -empty -printf "%U:%G:%m"');
      f.workspaces.set(disk, "persist");
      await f.executor.delete(actor);
      await f.executor.create(nextWake);
      expect(f.volumes.get(disk)).toBe(volume);
      expect(f.workspaces.get(disk)).toBe("persist");
      expect(f.calls.filter(({ argv }) => argv[0] === "cp")).toHaveLength(1);
    },
  );

  test("CLI refuses to change ownership of a nonempty first mount on either admission or replay", async () => {
    const f = fixture();
    f.fail("container exec");
    await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
    const disk = [...f.containers.values()][0].Mounts[1].Name;
    f.workspaces.set(disk, "existing");
    f.fail("");
    for (const input of [actor, replay]) await expect(f.executor.create(input)).rejects.toThrow("ownership_mismatch");
    expect(f.workspaces.get(disk)).toBe("existing");
    expect(f.calls.some(({ argv }) => argv[0] === "cp" || argv[1] === "rm")).toBe(false);
  });

  test("CLI reports an interrupted attachment read only after probing the pristine mount", async () => {
    const f = fixture();
    f.fail("container exec");
    await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
    f.fail("");
    const run = f.cli.run;
    let probed = false;
    f.cli.run = async (...args) => {
      if (probed && args[0].includes("--filter")) return { exitCode: 1, stdout: "" };
      const result = await run(...args);
      if (args[0].at(-2) === "armada-state" && result.stdout === "0:0:755") probed = true;
      return result;
    };
    await expect(f.executor.create(replay)).rejects.toBeInstanceOf(DockerMountPreparationInterrupted);
    expect(f.copies.size).toBe(0);
  });

  test.each(["init", "0:0:700", "0:0:2755", "0:0:777", "0:1000:755", "1000:0:755", "0:0:755\n"])(
    "CLI rejects an ambiguous or changed first mount probe (%j)",
    async (status) => {
      const f = fixture();
      const run = f.cli.run;
      f.cli.run = async (...args) =>
        args[0].at(-2) === "armada-state" ? { exitCode: 0, stdout: status } : run(...args);
      await expect(f.executor.create(actor)).rejects.toThrow("ownership_mismatch");
      await expect(f.executor.create(replay)).rejects.toThrow("ownership_mismatch");
      expect(f.copies.size).toBe(0);
    },
  );

  test.each([
    ["attachment check", 2000, 2000],
    ["mount probe", 2000, 2000],
    ["attachment check", 62000, 61000],
    ["mount probe", 62000, 61000],
  ] as const)(
    "CLI expiry during the %s prevents actor writes (deadline %i, effective end %i)",
    async (phase, expiresAt, end) => {
      const f = fixture();
      expireAfter(f, end, (argv) =>
        phase === "attachment check" ? argv.includes("--filter") : argv.at(-2) === "armada-state",
      );
      await expect(f.executor.create({ ...actor, expiresAt })).rejects.toThrow("expired");
      expect(f.volumes.size).toBe(phase === "attachment check" ? 0 : 2);
      expect(f.calls.some(({ argv }) => argv[0] === "cp")).toBe(false);
    },
  );

  test("CLI expiry while inspecting a warm actor volume leaves no new HOME", async () => {
    const f = fixture();
    const first = await f.executor.create(actor);
    const disk = f.containers.get(first.containerName).Mounts[1].Name;
    await f.executor.delete(actor);
    expireAfter(f, 2000, (argv) => argv[1] === "inspect" && argv.at(-1) === disk);
    await expect(f.executor.create({ ...nextWake, expiresAt: 2000 })).rejects.toMatchObject({ code: "expired" });
    expect([...f.volumes.keys()]).toEqual([disk]);
    expect(f.containers.size).toBe(0);
  });

  test.each([1, 2])(
    "CLI refuses create attempt %i if actor state disappears during the attachment query",
    async (attempt) => {
      const f = fixture(undefined, { dir: "/cache", ensure: async () => true });
      const first = await f.executor.create(actor);
      const disk = f.containers.get(first.containerName).Mounts[1].Name;
      await f.executor.delete(actor);
      f.calls.length = 0;
      if (attempt === 2) f.refuseBinds();
      let checks = 0;
      const run = f.cli.run;
      f.cli.run = async (...args) => {
        const result = await run(...args);
        if (f.volumes.size === 2 && args[0].includes(`volume=${disk}`) && ++checks === attempt) f.volumes.delete(disk);
        return result;
      };
      await expect(f.executor.create(nextWake)).rejects.toMatchObject({ code: "ownership_mismatch" });
      expect(f.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "create")).toHaveLength(attempt - 1);
      expect(f.volumes.has(disk)).toBe(false);
      expect(f.calls.some(({ argv }) => argv[1] === "rm")).toBe(false);
    },
  );

  test.each([1, 2])("CLI expiry in the final attachment check blocks container create attempt %i", async (attempt) => {
    const f = fixture(undefined, { dir: "/cache", ensure: async () => true });
    if (attempt === 2) f.refuseBinds();
    let checks = 0;
    expireAfter(f, 2000, (argv) => f.volumes.size === 2 && argv.includes("--filter") && ++checks === attempt);
    const job = { ...actor, expiresAt: 2000 };
    await expect(f.executor.create(job)).rejects.toMatchObject({ code: "expired" });
    expect(f.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "create")).toHaveLength(attempt - 1);
    expect(f.containers.size).toBe(0);
    await f.executor.delete(job);
    await f.executor.deleteDurableVolume(job);
    expect(f.volumes.size).toBe(0);
  });

  test.each(["attachment check", "update"])("CLI expiry during replay %s blocks further mutations", async (phase) => {
    let preparations = 0;
    const f = fixture(undefined, {
      dir: "/cache",
      ensure: async () => {
        preparations++;
        return true;
      },
    });
    const job = { ...actor, expiresAt: 62000 };
    f.fail("container start");
    await expect(f.executor.create(job)).rejects.toThrow("docker_failed");
    f.fail("");
    f.calls.length = 0;
    preparations = 0;
    f.setTime(21000);
    expireAfter(f, 61000, (argv) => (phase === "update" ? argv[1] === "update" : argv.includes("--filter")));
    await expect(f.executor.create(job)).rejects.toMatchObject({ code: "expired" });
    const writes = f.calls.map(({ argv }) => argv[1]).filter((action) => action !== "ls" && action !== "inspect");
    expect(writes).toEqual(phase === "update" ? ["update"] : []);
    expect(preparations).toBe(0);
  });

  test.each(["start", "cp"])("CLI expiry during %s prevents a subsequent mount probe", async (action) => {
    const f = fixture();
    expireAfter(f, 2000, (argv) => (action === "cp" ? argv[0] === "cp" : argv[1] === "start"));
    await expect(f.executor.create({ ...actor, expiresAt: 2000 })).rejects.toMatchObject({ code: "expired" });
    expect(f.calls.filter(({ argv }) => argv[1] === "exec")).toHaveLength(action === "cp" ? 1 : 0);
  });

  test("CLI expiry during image inspection prevents a pull", async () => {
    const f = fixture();
    f.images.delete(request.image);
    f.registry.add(request.image);
    expireAfter(f, 2000, (argv) => argv[0] === "image" && argv[1] === "inspect");
    await expect(f.executor.create({ ...actor, expiresAt: 2000 })).rejects.toMatchObject({ code: "expired" });
    expect(f.images.has(request.image)).toBe(false);
    expect(f.containers.size).toBe(0);
  });

  test("CLI actor state survives expiry and HOME cleanup across isolated wakes, then archives once", async () => {
    const f = fixture(undefined, { dir: "/cache", ensure: async () => true });
    const first = await f.executor.create(actor);
    const container = f.containers.get(first.containerName);
    const name = container.Mounts[1].Name;
    const original = f.volumes.get(name);
    f.workspaces.set(name, "first wake marker");
    expect(container.Mounts).toHaveLength(3);
    expect(name).toContain(durableVolume.actorId);
    expect(name).not.toContain(actor.sandboxId);
    const args = f.calls.find(({ argv }) => argv[0] === "container" && argv[1] === "create")!.argv;
    expect(args).toContain(`type=volume,src=${name},dst=${durableVolume.mountPath},volume-nocopy`);
    expect(args).toContain("no-new-privileges");
    const header = Buffer.from(f.copies.get(first.machineId)!);
    expect(header.length).toBe(1536);
    expect(header[156]).toBe("5".charCodeAt(0));
    expect([100, 108, 116].map((offset) => Number.parseInt(header.toString("ascii", offset, offset + 8), 8))).toEqual([
      0o700, 1000, 1000,
    ]);
    expect(await f.executor.create(actor)).toEqual(first);
    await expect(f.executor.delete(request)).rejects.toThrow("ownership_mismatch");
    await expect(f.executor.create(nextWake)).rejects.toThrow("ownership_mismatch");
    f.setTime(first.expiresAt);
    expect(await f.executor.stopIfExpired(actor)).toBe(true);
    expect(container.State.Status).toBe("exited");
    await expect(f.executor.deleteDurableVolume(actor)).rejects.toThrow("ownership_mismatch");
    expect(await f.executor.readExpiredOutputs(actor)).toBeNull();
    expect(await f.executor.isRetainedStop(actor)).toBe(false);
    await f.executor.deleteStopped(actor);
    expect(await f.executor.isAbsent(actor)).toBe(true);
    expect([...f.volumes.keys()]).toEqual([name]);
    const moved = { ...nextWake, durableVolume: { ...nextWake.durableVolume, mountPath: "/other" } };
    await expect(f.executor.create(moved)).rejects.toThrow("ownership_mismatch");
    const second = await f.executor.create(nextWake);
    expect(second.volumeName).not.toBe(first.volumeName);
    expect(f.containers.get(second.containerName).Mounts[1].Name).toBe(name);
    expect(f.volumes.get(name)).toBe(original);
    expect(f.workspaces.get(name)).toBe("first wake marker");
    expect(f.calls.filter(({ argv }) => argv[0] === "cp")).toHaveLength(1);
    await f.executor.delete(nextWake, { scope: "physical-and-retained", machineId: second.machineId });
    const other = { ...actor, durableVolume: { ...durableVolume, actorId: request.sandboxId } };
    const otherMachine = await f.executor.create(other);
    const otherVolume = f.containers.get(otherMachine.containerName).Mounts[1].Name;
    await f.executor.deleteDurableVolume(nextWake);
    await f.executor.deleteDurableVolume(nextWake);
    expect(f.volumes.has(name)).toBe(false);
    expect(f.workspaces.has(name)).toBe(false);
    expect(f.volumes.has(otherVolume)).toBe(true);
    expect(f.calls.filter(({ argv }) => argv[1] === "rm" && argv.at(-1) === name)).toHaveLength(1);
  });

  test("replay without initialization authority cannot repair an unwritable volume", async () => {
    const f = fixture();
    f.fail("container exec");
    await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
    f.fail("");
    await expect(f.executor.create({ ...replay, durableVolume: nextWake.durableVolume })).rejects.toThrow(
      "ownership_mismatch",
    );
    expect(f.copies.size).toBe(0);
  });

  test("a lost ownership transfer response reuses the same volume and running machine", async () => {
    const f = fixture();
    const run = f.cli.run;
    f.cli.run = async (...args) => {
      const result = await run(...args);
      if (args[0][0] === "cp") throw Error();
      return result;
    };
    await expect(f.executor.create(actor)).rejects.toThrow("docker_failed");
    const receipt = await f.executor.create({ ...actor, durableVolume: nextWake.durableVolume });
    expect(receipt.machineId).toBe([...f.containers.values()][0].Id);
    expect(f.calls.filter(({ argv }) => argv[1] === "create")).toHaveLength(3);
    expect(f.calls.filter(({ argv }) => argv[0] === "cp")).toHaveLength(1);
  });

  test("foreign volume identities, drivers, options and labels reject both mount and archive", async () => {
    const f = fixture();
    const { containerName } = await f.executor.create(actor);
    const name = f.containers.get(containerName).Mounts[1].Name;
    await f.executor.delete(actor);
    const original = f.volumes.get(name);
    f.calls.length = 0;
    for (const changed of [
      { Name: "foreign" },
      { Driver: "other" },
      { Scope: "global" },
      { Options: { type: "bind" } },
      { Labels: { ...original.Labels, extra: "foreign" } },
      ...Object.keys(original.Labels).map((key) => ({ Labels: { ...original.Labels, [key]: "other" } })),
    ]) {
      f.volumes.set(name, { ...original, ...changed });
      await expect(f.executor.create(nextWake)).rejects.toThrow("ownership_mismatch");
      await expect(f.executor.deleteDurableVolume(actor)).rejects.toThrow("ownership_mismatch");
    }
    expect(f.calls.every(({ argv }) => ["ls", "inspect"].includes(argv[1]!))).toBe(true);
  });

  test("create, stop and delete check the exact durable mount and privileges", async () => {
    const f = fixture();
    const { containerName } = await f.executor.create(actor);
    const original = f.containers.get(containerName);
    f.calls.length = 0;
    const fields = ["Name", "Driver", "Destination", "Type", "RW", "Source", "NoCopy", "Subpath"];
    for (const field of [...fields, "CapDrop", "CapAdd", "SecurityOpt"]) {
      const container = structuredClone(original);
      if (!fields.includes(field)) container.HostConfig[field] = ["SYS_ADMIN"];
      else if (field === "NoCopy") container.HostConfig.Mounts[1].VolumeOptions.NoCopy = false;
      else if (field === "Subpath") container.HostConfig.Mounts[1].VolumeOptions.Subpath = "unexpected";
      else container.Mounts[1][field] = field === "RW" ? false : "other";
      f.containers.set(containerName, container);
      await expect(f.executor.create(actor)).rejects.toThrow("ownership_mismatch");
      await expect(f.executor.stop(actor)).rejects.toThrow("ownership_mismatch");
      await expect(f.executor.delete(actor)).rejects.toThrow("ownership_mismatch");
    }
    expect(f.calls.every(({ argv }) => ["ls", "inspect"].includes(argv[1]!))).toBe(true);
  });

  test("actor mounts cannot be inherited by restore, resume, or snapshot jobs", async () => {
    const f = fixture();
    const target = { ...request, generation: nextWake.generation, expiresAt: 60000 };
    const requestId = nextWake.sandboxId;
    for (const source of [request, actor]) {
      const destination = source === actor ? target : { ...target, durableVolume };
      const predecessor = { request: source, machineId: "a".repeat(64) };
      expect(() =>
        parseDockerHostJob({ requestId, operation: "restore", request: destination, predecessor }),
      ).toThrow();
      await expect(f.executor.restore(destination, predecessor)).rejects.toThrow("invalid_request");
      await expect(f.executor.reconcileRestore(destination, predecessor)).rejects.toThrow("invalid_request");
    }
    const build = {
      id: actor.sandboxId,
      ownerId: requestId,
      visibility: "org" as const,
      token: "x",
      armadaVersion: "1.0.0",
      config: { repos: [{ url: "https://github.com/acme/example", branch: "main", dir: "example" }], init: [] },
    };
    const snapshot = { requestId, operation: "buildSnapshot" as const, request: actor, build };
    expect(parseDockerHostJob({ ...snapshot, request }).operation).toBe("buildSnapshot");
    expect(() => parseDockerHostJob(snapshot)).toThrow();
    await expect(f.executor.buildSnapshot(snapshot)).rejects.toThrow("invalid_request");
    const bootstrap = {
      serverUrl: "https://example.test",
      artifact: { sha256: "a".repeat(64), bytes: 1 },
      enrolmentToken: `armada_enrol_${"b".repeat(64)}`,
    };
    const job = { requestId, operation: "bootstrap", request: actor, bootstrap };
    expect(parseDockerHostJob(job).request).toEqual(actor);
    expect(() => parseDockerHostJob({ ...job, operation: "resume" })).toThrow();
    await expect(f.executor.resume(actor)).rejects.toThrow("invalid_request");
    expect(f.calls).toHaveLength(0);
  });

  test.each([
    [6, 3, 1.5],
    [128, 64, 32],
    [1024, 256, 256],
    [4096, 512, 512],
  ])("clamps sandbox shm and tmpfs to the memory budget (%i MiB)", (memory, shm, tmp) => {
    const mib = 1024 ** 2;
    const resources = { cpus: 1, memoryBytes: 4 * 1024 * mib };
    const overrides = { memoryBytes: memory * mib };
    const updateArgs = dockerResourceArgs(resources, overrides);
    expect(dockerResourceArgs(resources, overrides, "create")).toEqual([
      ...updateArgs,
      "--shm-size",
      String(shm * mib),
      "--tmpfs",
      `/tmp:rw,nosuid,nodev,size=${tmp * mib},mode=1777`,
    ]);
  });

  test("inspects typed state only for the owned container and discards Docker error text", async () => {
    const f = fixture();
    expect(await f.executor.inspectState(request)).toBeNull();
    const { containerName } = await f.executor.create(request);
    const container = f.containers.get(containerName);
    container.State = { Running: false, Status: "exited", OOMKilled: true, ExitCode: 137, Error: "private input" };
    expect(await f.executor.inspectState(request)).toEqual({
      oomKilled: true,
      exitCode: 137,
      error: "container_error",
    });
    container.State = { Running: false, Status: "exited", OOMKilled: false, ExitCode: 0, Error: "" };
    expect(await f.executor.inspectState(request)).toEqual({ oomKilled: false, exitCode: 0, error: null });
    container.State = { Running: false, OOMKilled: "true", ExitCode: -1 };
    expect(await f.executor.inspectState(request)).toEqual({ oomKilled: null, exitCode: null, error: null });
    container.Config.Image = "foreign";
    await expect(f.executor.inspectState(request)).rejects.toThrow("ownership_mismatch");
  });

  test.each([
    ["local image ID", request.image, localImageId, localImageId],
    ["verified original reference", request.image, undefined, request.image],
    ["cached official collector for the legacy image", DOCKER_DEFAULT_IMAGE, localImageId, officialSandboxImage()],
  ] as const)("expiry collection uses %s without pulling", async (_mode, image, id, expectedImage) => {
    const f = fixture();
    const target = { ...request, image };
    f.images.set(target.image, { Id: localImageId });
    const { containerName, expiresAt, machineId } = await f.executor.create(target);
    f.containers.get(containerName).Image = id;
    await f.executor.stop(target);
    f.setTime(expiresAt);
    const bytes = new Uint8Array([1, 2, 3]);
    const calls: (readonly string[])[] = [];
    const executor = createDockerMachineExecutor({
      installationId: "11111111-1111-1111-1111-111111111111",
      hostId: "22222222-2222-2222-2222-222222222222",
      cli: f.cli,
      now: () => expiresAt,
      readArchive: async (argv) => {
        calls.push(argv);
        return bytes;
      },
    });
    expect(await executor.readExpiredOutputs(target)).toBe(bytes);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!;
    expect(argv).toContain("--pull=never");
    expect(argv).toContain(`${machineId}:ro`);
    expect(argv[argv.indexOf("--entrypoint") + 2]).toBe(expectedImage);
  });

  test("stop proves absence of the exact container ID, including renamed containers in its inventory", async () => {
    const f = fixture();
    const { machineId } = await f.executor.create(request);
    const [name, container] = [...f.containers.entries()][0]!;
    f.containers.delete(name);
    f.containers.set("renamed", container);
    await expect(f.executor.stop(request, machineId)).rejects.toThrow();
    f.containers.clear();
    expect(await f.executor.stop(request, machineId)).toEqual({ absentMachineId: machineId });
  });

  test("stop returns the exact retained container ID and is a no-op on replay", async () => {
    const f = fixture();
    expect(await f.executor.stop(request)).toBeUndefined();
    const { machineId } = await f.executor.create(request);
    expect(await f.executor.stop(request)).toEqual({ machineId });
    expect(await f.executor.stop(request)).toEqual({ machineId });
    expect(f.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "stop").map(({ argv }) => argv)).toEqual(
      [["container", "stop", "--time", "10", machineId]],
    );
  });

  test.each(["update", "start"])(
    "allocation cannot %s a different container that takes the verified name",
    async (action) => {
      const f = fixture();
      if (action === "update") {
        f.fail("container start");
        await expect(f.executor.create(request)).rejects.toMatchObject({ code: "docker_failed" });
        f.fail("");
      }
      const run = f.cli.run;
      f.cli.run = async (argv, stdin, options) => {
        if (argv[0] === "container" && argv[1] === action) {
          const [name, container] = [...f.containers.entries()][0]!;
          f.containers.set(name, { ...container, Id: "f".repeat(64), resourcesUpdated: false });
        }
        return run(argv, stdin, options);
      };
      await expect(f.executor.create(request)).rejects.toMatchObject({ code: "docker_failed" });
      expect([...f.containers.values()][0]).toMatchObject({
        resourcesUpdated: false,
        State: { Running: false },
      });
    },
  );

  test("fresh create skips redundant container update and target inspects while recovery still updates limits", async () => {
    let limits = { cpus: 1, memoryBytes: 1024 ** 3, pids: 4096 };
    const fresh = fixture(() => limits);
    const created = await fresh.executor.create(request);
    const argv = fresh.calls.find(({ argv }) => argv[0] === "container" && argv[1] === "create")?.argv ?? [];
    expect(argv).toContain("--init");
    expect(argv[argv.indexOf("--shm-size") + 1]).toBe(String(256 * 1024 ** 2));
    expect(argv[argv.indexOf("--tmpfs") + 1]).toBe(`/tmp:rw,nosuid,nodev,size=${256 * 1024 ** 2},mode=1777`);
    expect(fresh.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "update")).toHaveLength(0);
    expect(fresh.calls.filter(({ argv }) => argv[0] === "volume" && argv[1] === "inspect")).toHaveLength(1);
    expect(fresh.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "inspect")).toHaveLength(1);
    expect(fresh.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "ls")).toHaveLength(2);
    expect(fresh.calls.filter(({ argv }) => argv[0] === "volume" && argv[1] === "ls")).toHaveLength(2);
    expect(fresh.containers.get(created.containerName).resourcesUpdated).toBeUndefined();

    const recovery = fixture(() => limits);
    recovery.fail("container start");
    await expect(recovery.executor.create(request)).rejects.toMatchObject({ code: "docker_failed" });
    expect(recovery.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "update")).toHaveLength(0);
    recovery.calls.length = 0;
    recovery.fail("");
    limits = { cpus: 0.5, memoryBytes: 512 * 1024 ** 2, pids: 4096 };
    const recovered = await recovery.executor.create(request);
    const updates = recovery.calls.filter(({ argv }) => argv[0] === "container" && argv[1] === "update");
    expect(updates.map(({ argv }) => argv)).toEqual([
      [
        "container",
        "update",
        "--cpus",
        "0.5",
        "--memory",
        String(512 * 1024 ** 2),
        "--memory-swap",
        String(512 * 1024 ** 2),
        "--pids-limit",
        "4096",
        recovered.machineId,
      ],
    ]);
    expect(recovery.containers.get(recovered.containerName)).toMatchObject({
      resourcesUpdated: true,
      State: { Running: true },
    });
  });

  test("restore retries an incomplete copy into a separate incarnation and adopts a created target", async () => {
    let free = 0;
    const f = fixture(undefined, undefined, async () => requireDockerDiskSpace(free));
    const source = await f.executor.create(request);
    const sourceContainer = f.containers.get(source.containerName);
    expect(source.machineId).toBe(sourceContainer.Id);
    const predecessor = { request, machineId: source.machineId };
    const target = {
      ...request,
      image: `debian@sha256:${"b".repeat(64)}`,
      generation: "55555555-5555-5555-5555-555555555555",
    };
    f.images.set(target.image, { Id: target.image });
    f.workspaces.set(source.volumeName, "retained workspace");
    await f.executor.stop(request);

    await expect(f.executor.restore(target, predecessor)).rejects.toBeInstanceOf(DockerDiskFloorError);
    expect(f.volumes.size).toBe(1);
    free = DOCKER_DISK_FLOOR_BYTES;
    f.fail("copy");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("docker_failed");
    const copy = f.calls.find(({ argv }) => argv[0] === "run")?.argv ?? [];
    expect(copy).toContain("--pull=never");
    expect(copy[copy.indexOf("--entrypoint") + 2]).toBe(localImageId);
    expect(f.containers.size).toBe(1);
    await expect(f.executor.create(target)).rejects.toThrow("ownership_mismatch");

    f.fail("copy helper start");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("docker_failed");
    expect(f.containers.size).toBe(2);

    f.fail("container start");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("docker_failed");
    const replacement = [...f.containers.values()].find((container) => container.Id !== predecessor.machineId);
    expect(replacement?.State.Status).toBe("created");
    free = 0;
    f.fail("copy");
    const restored = await f.executor.restore(target, predecessor);
    expect(f.containers.get(restored.containerName).Id).toBe(replacement?.Id);
    expect(restored.machineId).toBe(replacement?.Id);
    expect(await f.executor.restore(target, predecessor)).toEqual(restored);
    expect(await f.executor.isRunning(target)).toBe(true);
    expect(await f.executor.isStopped(request)).toBe(true);
    expect(f.workspaces.get(restored.volumeName)).toBe("retained workspace");
    expect(f.workspaces.get(source.volumeName)).toBe("retained workspace");
    expect(f.copies.size).toBe(0);
  });

  test("restore rejects a running or different predecessor and cannot adopt an unrelated target", async () => {
    const f = fixture();
    const source = await f.executor.create(request);
    const predecessor = { request, machineId: f.containers.get(source.containerName).Id };
    const target = { ...request, generation: "55555555-5555-5555-5555-555555555555" };
    await expect(f.executor.restore(request, predecessor)).rejects.toThrow("invalid_request");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("ownership_mismatch");
    await f.executor.stop(request);
    await expect(f.executor.restore(target, { ...predecessor, machineId: "a".repeat(64) })).rejects.toThrow(
      "ownership_mismatch",
    );
    expect(f.volumes.size).toBe(1);
    await f.executor.create(target);
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("ownership_mismatch");
  });

  test("restore preserves an empty workspace even when the image has home contents", async () => {
    const f = fixture();
    const source = await f.executor.create(request);
    const predecessor = { request, machineId: f.containers.get(source.containerName).Id };
    const target = { ...request, generation: "55555555-5555-5555-5555-555555555555" };
    f.workspaces.set(source.volumeName, "");
    await f.executor.stop(request);
    const restored = await f.executor.restore(target, predecessor);
    expect(f.workspaces.get(restored.volumeName)).toBe("");
  });

  test("full cleanup reclaims a dead restore helper after the target expires", async () => {
    const f = fixture();
    const source = await f.executor.create(request);
    const predecessor = { request, machineId: f.containers.get(source.containerName).Id };
    const target = { ...request, generation: "55555555-5555-5555-5555-555555555555", expiresAt: 2000 };
    await f.executor.stop(request);
    f.fail("copy helper start");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("docker_failed");
    const helper = [...f.containers.values()].find((container) => container.Id !== predecessor.machineId);
    expect(helper).toBeDefined();
    helper.State = { Status: "dead", Running: false };
    helper.HostConfig.VolumesFrom = [`${"a".repeat(64)}:ro`];
    await expect(f.executor.delete(target)).rejects.toThrow("ownership_mismatch");
    helper.HostConfig.VolumesFrom = [`${source.machineId}:ro`];
    f.setTime(2000);
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("expired");
    await f.executor.delete(request, { scope: "physical-only", machineId: source.machineId });
    await f.executor.delete(target);
    expect(await f.executor.isAbsent(target)).toBe(true);
    expect(f.containers.size).toBe(0);
    expect(f.volumes.size).toBe(1);
    expect(await f.executor.isStopped(request)).toBe(true);
  });

  test("restore does not launch a new copy after helper removal crosses expiry", async () => {
    const f = fixture();
    const source = await f.executor.create(request);
    await f.executor.stop(request);
    const predecessor = { request, machineId: source.machineId };
    const target = { ...request, generation: nextWake.generation, expiresAt: 2000 };
    f.fail("copy helper start");
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("docker_failed");
    f.fail("");
    f.calls.length = 0;
    expireAfter(f, 2000, (argv) => argv[0] === "container" && argv[1] === "rm");
    await expect(f.executor.restore(target, predecessor)).rejects.toMatchObject({ code: "expired" });
    expect(f.calls.some(({ argv }) => argv[0] === "run")).toBe(false);
    expect(f.containers.size).toBe(1);
  });

  test("a retained container cannot restart on expiry during cache preparation", async () => {
    let prepare = () => {};
    const f = fixture(undefined, {
      dir: "/cache",
      ensure: async () => {
        prepare();
        return true;
      },
    });
    const { expiresAt } = await f.executor.create(request);
    await f.executor.stop(request);
    prepare = () => f.setTime(expiresAt);
    await expect(f.executor.resume(request)).rejects.toMatchObject({ code: "expired" });
    expect(await f.executor.isStopped(request)).toBe(true);
  });

  test("restore refuses to start after its deadline expires during cache preparation", async () => {
    let prepare = () => {};
    const f = fixture(undefined, {
      dir: "/state/artifact-cache",
      ensure: async () => {
        prepare();
        return true;
      },
    });
    const source = await f.executor.create(request);
    const predecessor = { request, machineId: f.containers.get(source.containerName).Id };
    const target = { ...request, generation: "55555555-5555-5555-5555-555555555555", expiresAt: 2000 };
    await f.executor.stop(request);
    let preparations = 0;
    prepare = () => {
      if (++preparations === 2) f.setTime(2000);
    };
    await expect(f.executor.restore(target, predecessor)).rejects.toThrow("expired");
    expect(await f.executor.isRunning(target)).toBe(false);
    expect(await f.executor.isStopped(request)).toBe(true);
  });

  test("new containers mount the host's shared artifact cache read-only; retained ones without it stay owned", async () => {
    const shared = "/state/artifact-cache";
    let ensured = 0;
    let prepared = true;
    const f = fixture(undefined, {
      dir: shared,
      ensure: async () => {
        ensured++;
        return prepared;
      },
    });
    const created = await f.executor.create(request);
    // Prepared before the create and again before the start.
    expect(ensured).toBe(2);
    const container = f.containers.get(created.containerName);
    expect(container.Mounts).toEqual([
      { Type: "volume", Name: created.volumeName, Destination: "/home/user", RW: true },
      { Type: "bind", Source: shared, Destination: "/opt/armada/artifact-cache", RW: false },
    ]);
    // A container created before the host had a shared cache resumes unchanged.
    container.Mounts = [container.Mounts[0]];
    expect(await f.executor.isRunning(request)).toBe(true);
    // Any other bind, a writable cache or a foreign source is not ours.
    for (const bind of [
      { Type: "bind", Source: shared, Destination: "/opt/armada/artifact-cache", RW: true },
      { Type: "bind", Source: "/var/run/docker.sock", Destination: "/opt/armada/artifact-cache", RW: false },
      { Type: "bind", Source: shared, Destination: "/home/user/cache", RW: false },
    ]) {
      container.Mounts = [container.Mounts[0], bind];
      await expect(f.executor.isRunning(request)).rejects.toThrow("ownership_mismatch");
    }
    // Without a configured cache, the shared bind is refused too.
    container.Mounts = [
      container.Mounts[0],
      { Type: "bind", Source: shared, Destination: "/opt/armada/artifact-cache", RW: false },
    ];
    const plain = createDockerMachineExecutor({
      installationId: "11111111-1111-1111-1111-111111111111",
      hostId: "22222222-2222-2222-2222-222222222222",
      cli: f.cli,
      now: () => 1000,
    });
    await expect(plain.isRunning(request)).rejects.toThrow("ownership_mismatch");
    // A host whose preparation now fails still owns (stops, deletes) mounted containers,
    // and creates new ones without the mount.
    prepared = false;
    expect(await f.executor.isRunning(request)).toBe(true);
    const other = { ...request, generation: "55555555-5555-5555-5555-555555555555" };
    const unmounted = await f.executor.create(other);
    expect(f.containers.get(unmounted.containerName).Mounts).toHaveLength(1);
    // An engine that refuses the bind (confinement, remote engine) launches without it.
    prepared = true;
    f.refuseBinds();
    const third = { ...request, generation: "66666666-6666-6666-6666-666666666666" };
    const fallback = await f.executor.create(third);
    expect(f.containers.get(fallback.containerName).Mounts).toEqual([
      { Type: "volume", Name: fallback.volumeName, Destination: "/home/user", RW: true },
    ]);
    expect(() =>
      createDockerMachineExecutor({
        installationId: "11111111-1111-1111-1111-111111111111",
        hostId: "22222222-2222-2222-2222-222222222222",
        cli: f.cli,
        now: () => 1000,
        sharedArtifacts: { dir: "/state,dst=/home/user", ensure: async () => true },
      }),
    ).toThrow("invalid_request");
  });

  test("fetches an image the host does not have with a pull's own bound, and names a failed fetch", async () => {
    const fresh = { ...request, image: `buildpack-deps@sha256:${"b".repeat(64)}` };
    const pulled = fixture();
    pulled.registry.add(fresh.image);
    await pulled.executor.create(fresh);
    expect(pulled.images.has(fresh.image)).toBe(true);
    const pull = pulled.calls.find((call) => call.argv[0] === "image" && call.argv[1] === "pull");
    expect(pull?.options).toEqual({ timeoutMs: DOCKER_IMAGE_PULL_TIMEOUT_MS });
    expect(pulled.containers.size).toBe(1);
    // Present images are never pulled again.
    const present = fixture();
    await present.executor.create(request);
    expect(present.calls.some((call) => call.argv[1] === "pull")).toBe(false);

    const missing = fixture();
    await expect(missing.executor.create(fresh)).rejects.toMatchObject({ code: "image_unavailable" });
    expect(missing.containers.size).toBe(0);
    const broken = fixture();
    broken.registry.add(fresh.image);
    const run = broken.cli.run;
    broken.cli.run = async (argv, stdin, options) => {
      if (argv[1] === "pull") throw new Error("killed after its bound");
      return run(argv, stdin, options);
    };
    await expect(broken.executor.create(fresh)).rejects.toMatchObject({ code: "image_unavailable" });
  });

  test("installs the fixed runtime archive with private modes and numeric workspace ownership", async () => {
    const f = fixture();
    const receipt = await f.executor.create(request);
    const executable = new Uint8Array([0, 255, 128, 10, 42]);
    await f.executor.installRuntime(request, executable);
    const archive = f.copies.get(receipt.containerName);
    if (!archive) throw new Error("Runtime archive was not copied to the owned machine");
    const directory = mkdtempSync(join(tmpdir(), "armada-runtime-tar-"));
    try {
      const listing = spawnSync("tar", ["--list", "--verbose", "--numeric-owner", "--file", "-"], { input: archive });
      expect(listing.status).toBe(0);
      expect(listing.stdout.toString().trim().split("\n")).toEqual([
        expect.stringMatching(/^drwx------ 1000\/1000\s+0 .* user\/$/),
        expect.stringMatching(/^-rwx------ 1000\/1000\s+5 .* user\/armada-runtime$/),
      ]);
      const extraction = spawnSync("tar", ["--extract", "--no-same-owner", "--file", "-", "--directory", directory], {
        input: archive,
      });
      expect(extraction.status).toBe(0);
      expect(readdirSync(directory)).toEqual(["user"]);
      expect(readdirSync(join(directory, "user"))).toEqual(["armada-runtime"]);
      expect(new Uint8Array(readFileSync(join(directory, "user/armada-runtime")))).toEqual(executable);
      expect(statSync(join(directory, "user")).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory, "user/armada-runtime")).mode & 0o777).toBe(0o700);
      await f.executor.installRuntime(request, executable);
      expect(f.copies.get(receipt.containerName)).toEqual(archive);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("runtime installation refuses changed identity, expiry, stopped machines and empty artifacts before copying", async () => {
    for (const mutation of ["container-label", "volume-label", "image", "expired", "stopped", "empty"]) {
      const f = fixture();
      const receipt = await f.executor.create(request);
      const container = f.containers.get(receipt.containerName);
      if (mutation === "container-label") container.Config.Labels["dev.armada.machine.host"] = "foreign";
      if (mutation === "volume-label")
        f.volumes.get(receipt.volumeName).Labels["dev.armada.machine.generation"] = "foreign";
      if (mutation === "image") container.Config.Image = "debian:latest";
      if (mutation === "expired") f.setTime(receipt.expiresAt);
      if (mutation === "stopped") await f.executor.stop(request);
      const before = f.calls.length;
      await expect(
        f.executor.installRuntime(request, new Uint8Array(mutation === "empty" ? 0 : 1)),
      ).rejects.toMatchObject({
        code:
          mutation === "expired"
            ? "expired"
            : mutation === "stopped"
              ? "not_found"
              : mutation === "empty"
                ? "invalid_request"
                : "ownership_mismatch",
      });
      expect(f.calls.slice(before).every((c) => ["ls", "inspect"].includes(c.argv[1] ?? ""))).toBe(true);
      expect(f.copies.size).toBe(0);
    }
  });

  test("runtime copy failures expose no Docker diagnostics", async () => {
    const f = fixture();
    await f.executor.create(request);
    f.fail("cp --archive");
    await expect(f.executor.installRuntime(request, new Uint8Array([1]))).rejects.toThrow(
      "Docker machine docker_failed",
    );
    expect(f.copies.size).toBe(0);
  });

  test("creates one durable machine, retries without allocation, bootstraps privately, stops and deletes exact resources", async () => {
    const f = fixture();
    const first = await f.executor.create(request);
    f.setTime(2000);
    expect(await f.executor.create(request)).toEqual(first);
    expect(f.containers.size).toBe(1);
    expect(f.volumes.size).toBe(1);
    expect(f.calls.filter((c) => c.argv[1] === "create")).toHaveLength(2);
    const container = f.containers.get(first.containerName);
    expect(container.Config.User).toBe("1000:1000");
    expect(container.Mounts).toEqual([{ Type: "volume", Name: first.volumeName, Destination: "/home/user", RW: true }]);
    await f.executor.bootstrap(request, { command: ["/opt/armada/runtime", "dialout"], stdin: "PRIVATE_ENROLMENT" });
    expect(JSON.stringify(f.calls.map((c) => c.argv))).not.toContain("PRIVATE_ENROLMENT");
    expect(f.calls.at(-1)?.stdin).toBe("PRIVATE_ENROLMENT");
    await f.executor.stop(request);
    expect(container.State.Running).toBe(false);
    await expect(f.executor.create(request)).rejects.toMatchObject({ code: "ownership_mismatch" });
    await f.executor.delete(request);
    await f.executor.delete(request);
    expect(f.containers.size).toBe(0);
    expect(f.volumes.size).toBe(0);
  });

  test("absolute expiry survives delayed allocation and retry, stops at its deadline and permits cleanup", async () => {
    const f = fixture();
    const absolute = { ...request, expiresAt: 61000 };
    f.setTime(21000);
    f.fail("container create");
    await expect(f.executor.create(absolute)).rejects.toMatchObject({ code: "docker_failed" });
    const volume = [...f.volumes.values()][0];
    expect(volume.Labels["dev.armada.machine.created-at"]).toBe("21000");
    expect(volume.Labels["dev.armada.machine.expires-at"]).toBe("61000");
    f.setTime(31000);
    f.fail("");
    const receipt = await f.executor.create(absolute);
    expect(receipt.expiresAt).toBe(61000);
    expect(await f.executor.create(absolute)).toEqual(receipt);
    expect(f.calls.filter((c) => c.argv[0] === "volume" && c.argv[1] === "create")).toHaveLength(1);
    expect(await f.executor.stopIfExpired(absolute)).toBe(false);
    f.setTime(61000);
    await expect(f.executor.create(absolute)).rejects.toMatchObject({ code: "expired" });
    expect(await f.executor.stopIfExpired(absolute)).toBe(true);
    expect(f.containers.get(receipt.containerName).State.Running).toBe(false);
    await f.executor.stop(absolute);
    await f.executor.delete(absolute);
    expect(f.containers.size).toBe(0);
    expect(f.volumes.size).toBe(0);
  });

  test("rejects expired queued allocation but caps future absolute deadlines to the local TTL", async () => {
    for (const expiresAt of [1000, 999]) {
      const f = fixture();
      await expect(f.executor.create({ ...request, expiresAt })).rejects.toMatchObject({ code: "expired" });
      expect(f.calls.some((c) => c.argv[1] === "create")).toBe(false);
      expect(f.containers.size).toBe(0);
      expect(f.volumes.size).toBe(0);
    }
    const f = fixture();
    const absolute = { ...request, expiresAt: 62000 };
    const receipt = await f.executor.create(absolute);
    expect(receipt.expiresAt).toBe(61000);
    expect(f.volumes.get(receipt.volumeName).Labels["dev.armada.machine.absolute-expiry"]).toBe("62000");
    f.setTime(2000);
    expect(await f.executor.create(absolute)).toEqual(receipt);
    f.setTime(61000);
    expect(await f.executor.stopIfExpired(absolute)).toBe(true);
  });

  test("changed or omitted absolute deadline cannot mutate the same generation even with an identical effective cap", async () => {
    const f = fixture();
    const absolute = { ...request, expiresAt: 62000 };
    await f.executor.create(absolute);
    const before = f.calls.length;
    for (const changed of [{ ...absolute, expiresAt: 63000 }, request]) {
      for (const operation of [
        () => f.executor.create(changed),
        () => f.executor.stop(changed),
        () => f.executor.stopIfExpired(changed),
        () => f.executor.delete(changed),
        () => f.executor.bootstrap(changed, { command: ["/opt/armada/runtime"], stdin: "secret" }),
        () => f.executor.installRuntime(changed, new Uint8Array([1])),
      ]) {
        await expect(operation()).rejects.toMatchObject({ code: "ownership_mismatch" });
      }
    }
    expect(f.calls.slice(before).every((c) => ["ls", "inspect"].includes(c.argv[1] ?? ""))).toBe(true);
    expect([...f.containers.values()][0].State.Running).toBe(true);
    expect(f.volumes.size).toBe(1);
  });

  test.each(["container-label", "volume-label", "image", "bind-mount"])(
    "refuses mismatched %s before mutating any resource",
    async (mutation) => {
      const f = fixture();
      const receipt = await f.executor.create(request);
      const container = f.containers.get(receipt.containerName);
      if (mutation === "container-label") container.Config.Labels["dev.armada.machine.host"] = "foreign";
      if (mutation === "volume-label")
        f.volumes.get(receipt.volumeName).Labels["dev.armada.machine.generation"] = "foreign";
      if (mutation === "image") container.Config.Image = "debian:latest";
      if (mutation === "bind-mount")
        container.Mounts = [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/home/user", RW: true }];
      const before = f.calls.length;
      for (const operation of [
        () => f.executor.create(request),
        () => f.executor.stop(request),
        () => f.executor.delete(request),
        () => f.executor.bootstrap(request, { command: ["/opt/armada/runtime"], stdin: "secret" }),
      ]) {
        await expect(operation()).rejects.toMatchObject({ code: "ownership_mismatch" });
      }
      expect(f.calls.slice(before).every((c) => ["ls", "inspect"].includes(c.argv[1]!))).toBe(true);
      expect(f.containers.size).toBe(1);
      expect(f.volumes.size).toBe(1);
    },
  );

  test.each(["container rm", "container ls", "container inspect", "rm-keeps-container"])(
    "preserves volume when container removal is unproven: %s",
    async (failure) => {
      const f = fixture();
      await f.executor.create(request);
      if (failure === "rm-keeps-container") f.retainRemoved();
      else f.fail(failure);
      await expect(f.executor.delete(request)).rejects.toMatchObject({ code: "docker_failed" });
      expect(f.volumes.size).toBe(1);
      expect(f.calls.some((c) => c.argv[0] === "volume" && c.argv[1] === "rm")).toBe(false);
    },
  );

  test("recovers orphaned owned volume after create failure without extending TTL", async () => {
    const f = fixture();
    f.fail("container create");
    await expect(f.executor.create(request)).rejects.toMatchObject({ code: "docker_failed" });
    expect(f.volumes.size).toBe(1);
    f.setTime(2000);
    f.fail("");
    const receipt = await f.executor.create(request);
    expect(receipt.expiresAt).toBe(61000);
    expect(f.volumes.size).toBe(1);
  });

  test("host sweep stops an expired exact machine; retries cannot extend or bootstrap it", async () => {
    const f = fixture();
    const receipt = await f.executor.create(request);
    expect(await f.executor.stopIfExpired(request)).toBe(false);
    f.setTime(receipt.expiresAt);
    await expect(
      f.executor.bootstrap(request, { command: ["/opt/armada/runtime"], stdin: "secret" }),
    ).rejects.toMatchObject({ code: "expired" });
    await expect(f.executor.create(request)).rejects.toMatchObject({ code: "expired" });
    expect(await f.executor.stopIfExpired(request)).toBe(true);
    expect(f.containers.get(receipt.containerName).State.Running).toBe(false);
    expect(f.volumes.size).toBe(1);
  });

  test("ignores unrelated listed resources without inspecting or mutating them", async () => {
    const f = fixture();
    const unrelatedContainer = { Name: "/someone-else", Mounts: [{ Name: "someone-else-home" }] };
    const unrelatedVolume = { Name: "someone-else-home" };
    f.containers.set("someone-else", unrelatedContainer);
    f.volumes.set("someone-else-home", unrelatedVolume);
    await f.executor.create(request);
    await f.executor.delete(request);
    expect([...f.containers.values()]).toEqual([unrelatedContainer]);
    expect([...f.volumes.values()]).toEqual([unrelatedVolume]);
    expect(
      f.calls
        .filter((call) => call.argv[1] === "inspect")
        .every((call) => !call.argv.includes("someone-else") && !call.argv.includes("someone-else-home")),
    ).toBe(true);
  });

  test.each([
    { image: "debian:latest" },
    { image: "sha256:abcdef" },
    { image: `sha256:${"A".repeat(64)}` },
    { sandboxId: "--privileged" },
    { generation: "../other" },
    { ttlSeconds: 0 },
    { ttlSeconds: 86401 },
    { ttlSeconds: 1.5 },
    { expiresAt: 0 },
    { expiresAt: -1 },
    { expiresAt: 1.5 },
    { expiresAt: Number.NaN },
    { expiresAt: Number.POSITIVE_INFINITY },
    { expiresAt: 8_640_000_000_000_001 },
  ])("rejects invalid admission before any CLI access: %j", async (change) => {
    const f = fixture();
    await expect(f.executor.create({ ...request, ...change })).rejects.toMatchObject({ code: "invalid_request" });
    expect(f.calls).toHaveLength(0);
  });

  test("Docker diagnostics and bootstrap secrets do not escape in errors", async () => {
    const f = fixture();
    await f.executor.create(request);
    f.fail("container exec");
    await expect(
      f.executor.bootstrap(request, { command: ["/opt/armada/runtime"], stdin: "PRIVATE_ENROLMENT" }),
    ).rejects.toThrow("Docker machine docker_failed");
  });
});

test("resume starts only the retained owned stopped machine without reallocating or extending TTL", async () => {
  let limits = { cpus: 1, memoryBytes: 1024 ** 3, pids: 4096 };
  const f = fixture(() => limits);
  const original = await f.executor.create(request);
  await f.executor.stop(request);
  f.calls.length = 0;
  limits = { cpus: 0.5, memoryBytes: 512 * 1024 ** 2, pids: 4096 };
  await f.executor.resume(request);
  const update = f.calls.find((call) => call.argv[1] === "update")!.argv;
  expect(update).toEqual([
    "container",
    "update",
    "--cpus",
    "0.5",
    "--memory",
    String(512 * 1024 ** 2),
    "--memory-swap",
    String(512 * 1024 ** 2),
    "--pids-limit",
    "4096",
    original.containerName,
  ]);
  expect(f.calls.indexOf(f.calls.find((call) => call.argv === update)!)).toBeLessThan(
    f.calls.findIndex((call) => call.argv[1] === "start"),
  );
  expect(f.containers.get(original.containerName).State.Running).toBe(true);
  expect(f.volumes.size).toBe(1);
  expect(f.calls.filter((call) => call.argv[1] === "create")).toHaveLength(0);
  await f.executor.stop(request);
  f.setTime(original.expiresAt);
  await expect(f.executor.resume(request)).rejects.toThrow("expired");
  await f.executor.delete(request);
  await expect(f.executor.resume(request)).rejects.toThrow("not_found");
});

test("a snapshot-bound actor requires the frozen binding through replay, bootstrap and cleanup", async () => {
  const f = fixture();
  const unbound = { ...actor, image: localImageId, expiresAt: 60000 };
  const snapshot = { id: nextWake.sandboxId, ownerId: nextWake.generation, visibility: "private" as const };
  const frozen = { ...unbound, snapshot };
  f.images.set(localImageId, {
    Id: localImageId,
    Config: {
      Labels: {
        [DOCKER_LOCAL_IMAGE_LABELS.installation]: installationId,
        [DOCKER_LOCAL_IMAGE_LABELS.host]: hostId,
        [DOCKER_LOCAL_IMAGE_LABELS.scope]: snapshot.visibility,
        [DOCKER_LOCAL_IMAGE_LABELS.owner]: snapshot.ownerId,
        [DOCKER_LOCAL_IMAGE_LABELS.snapshot]: snapshot.id,
      },
    },
  });
  const receipt = await f.executor.create(frozen);
  f.images.delete(localImageId);
  f.calls.length = 0;
  const input = { command: ["/opt/armada/runtime"], stdin: "" };
  const target = { scope: "physical-and-retained" as const, machineId: receipt.machineId };
  await expect(f.executor.create(unbound)).rejects.toThrow("ownership_mismatch");
  for (const change of [{ id: request.sandboxId }, { ownerId: request.sandboxId }, { visibility: "org" as const }]) {
    const changed = { ...frozen, snapshot: { ...snapshot, ...change } };
    await expect(f.executor.isRunning(changed)).rejects.toThrow("ownership_mismatch");
  }
  await expect(f.executor.bootstrap(unbound, input)).rejects.toThrow("ownership_mismatch");
  await expect(f.executor.stop(unbound, receipt.machineId)).rejects.toThrow("ownership_mismatch");
  await expect(f.executor.delete(unbound, target)).rejects.toThrow("ownership_mismatch");
  expect(f.calls.every(({ argv }) => ["ls", "inspect"].includes(argv[1]!))).toBe(true);

  expect(await f.executor.create(frozen)).toEqual(receipt);
  await f.executor.bootstrap(frozen, input);
  await f.executor.stop(frozen, receipt.machineId);
  await f.executor.delete(frozen, target);
  expect(await f.executor.isAbsent(frozen)).toBe(true);
  expect(f.volumes.size).toBe(1);
});

test.each(["container", "HOME"])("an unbound request rejects each stray %s snapshot label", async (resource) => {
  const f = fixture();
  const { containerName, volumeName } = await f.executor.create(request);
  const labels = resource === "HOME" ? f.volumes.get(volumeName).Labels : f.containers.get(containerName).Config.Labels;
  f.calls.length = 0;
  for (const suffix of ["snapshot", "snapshot-owner", "snapshot-visibility"]) {
    const key = `dev.armada.machine.${suffix}`;
    labels[key] = suffix === "snapshot-visibility" ? "org" : nextWake.sandboxId;
    await expect(f.executor.delete(request)).rejects.toThrow("ownership_mismatch");
    delete labels[key];
  }
  expect(f.calls.every(({ argv }) => ["ls", "inspect"].includes(argv[1]!))).toBe(true);
  await f.executor.delete(request);
  expect(await f.executor.isAbsent(request)).toBe(true);
});

test.each([
  "approved",
  "foreign-host",
  "foreign-installation",
  "private",
  "missing-approval",
  "wrong-id",
  "missing-image",
  "private-authorized",
  "private-wrong-owner",
])("local immutable image admission requires exact host org approval (%s)", async (mode) => {
  const f = fixture();
  const image = `sha256:${"b".repeat(64)}`;
  const labels: Record<string, string> = {
    [DOCKER_LOCAL_IMAGE_LABELS.installation]: installationId,
    [DOCKER_LOCAL_IMAGE_LABELS.host]: hostId,
    [DOCKER_LOCAL_IMAGE_LABELS.scope]: "org",
  };
  if (mode === "foreign-host") labels[DOCKER_LOCAL_IMAGE_LABELS.host] = "55555555-5555-5555-5555-555555555555";
  if (mode === "foreign-installation")
    labels[DOCKER_LOCAL_IMAGE_LABELS.installation] = "55555555-5555-5555-5555-555555555555";
  if (mode === "private" || mode.startsWith("private-")) labels[DOCKER_LOCAL_IMAGE_LABELS.scope] = "private";
  if (mode.startsWith("private-")) {
    labels[DOCKER_LOCAL_IMAGE_LABELS.owner] = request.sandboxId;
    labels[DOCKER_LOCAL_IMAGE_LABELS.snapshot] = request.sandboxId;
  }
  if (mode === "missing-approval") delete labels[DOCKER_LOCAL_IMAGE_LABELS.scope];
  if (mode !== "missing-image")
    f.images.set(image, { Id: mode === "wrong-id" ? `sha256:${"c".repeat(64)}` : image, Config: { Labels: labels } });
  const local = {
    ...request,
    image,
    ...(mode.startsWith("private-")
      ? {
          snapshot: {
            id: request.sandboxId,
            ownerId: mode === "private-wrong-owner" ? "55555555-5555-5555-5555-555555555555" : request.sandboxId,
            visibility: "private" as const,
          },
        }
      : {}),
  };
  if (mode !== "approved" && mode !== "private-authorized") {
    await expect(f.executor.create(local)).rejects.toMatchObject({
      code: mode === "missing-image" ? "docker_failed" : "ownership_mismatch",
    });
    expect(f.containers.size).toBe(0);
    expect(f.volumes.size).toBe(0);
    return;
  }
  await f.executor.create(local);
  expect([...f.containers.values()][0].Config.Image).toBe(image);
  expect(f.calls.filter((call) => call.argv[0] === "image").map((call) => call.argv)).toEqual([
    ["image", "inspect", image],
  ]);
  // Retained operations must not depend on the shared image cache remaining present.
  f.images.delete(image);
  await f.executor.stop(local);
  await f.executor.resume(local);
  await f.executor.delete(local);
  expect(f.containers.size).toBe(0);
  expect(f.volumes.size).toBe(0);
});

test("registry digest references whose repository is named sha256 do not require local-image approval", async () => {
  const f = fixture();
  const image = `sha256:base@sha256:${"a".repeat(64)}`;
  f.registry.add(image);
  await f.executor.create({ ...request, image });
  expect(f.containers.size).toBe(1);
  // Only the presence check and the fetch of a registry image (#1507), never a local-image approval inspect.
  expect(f.calls.filter((call) => call.argv[0] === "image").map((call) => call.argv)).toEqual([
    ["image", "inspect", "--format", "{{.Id}}", image],
    ["image", "pull", "--quiet", image],
  ]);
});

test("retention deletion refuses running or foreign allocations and preserves snapshot images", async () => {
  const f = fixture();
  await f.executor.create(request);
  expect(await f.executor.isStopped(request)).toBe(false);
  await expect(f.executor.deleteStopped(request)).rejects.toThrow("ownership_mismatch");
  await f.executor.stop(request);
  expect(await f.executor.isStopped(request)).toBe(true);
  const container = [...f.containers.values()][0];
  container.Config.Labels["dev.armada.machine.host"] = "another_host";
  await expect(f.executor.deleteStopped(request)).rejects.toThrow("ownership_mismatch");
  expect(f.containers.size).toBe(1);
  expect(f.volumes.size).toBe(1);
  container.Config.Labels["dev.armada.machine.host"] = "22222222-2222-2222-2222-222222222222";
  await f.executor.deleteStopped(request);
  await f.executor.deleteStopped(request);
  expect(f.containers.size).toBe(0);
  expect(f.volumes.size).toBe(0);
  expect(f.images.size).toBe(1);
});

test("absence requires successful owned inventories and container-only loss still proves expiry", async () => {
  const f = fixture();
  await f.executor.create(request);
  expect(await f.executor.isAbsent(request)).toBe(false);
  f.containers.clear();
  expect(await f.executor.isAbsent(request)).toBe(false);
  expect(await f.executor.isStopped(request)).toBe(true);
  expect(await f.executor.stopIfExpired(request)).toBe(false);
  f.setTime(61000);
  expect(await f.executor.stopIfExpired(request)).toBe(true);
  const volume = [...f.volumes.values()][0];
  volume.Labels["dev.armada.machine.host"] = "foreign";
  await expect(f.executor.isAbsent(request)).rejects.toThrow();
  f.volumes.clear();
  expect(await f.executor.isAbsent(request)).toBe(true);
  f.fail("volume ls");
  await expect(f.executor.isAbsent(request)).rejects.toThrow();
});

test.each(["physical-only", "physical-and-retained"] as const)(
  "%s deletion replays and refuses a replacement container",
  async (scope) => {
    const f = fixture();
    const { containerName, volumeName } = await f.executor.create(request);
    const target = { scope, machineId: f.containers.get(containerName).Id };
    await f.executor.delete(request, target);
    expect(f.containers.has(containerName)).toBe(false);
    expect(f.volumes.has(volumeName)).toBe(scope === "physical-only");
    expect(f.calls.find(({ argv }) => argv[0] === "container" && argv[1] === "rm")?.argv.at(-1)).toBe(target.machineId);

    await f.executor.delete(request, target);
    expect(f.volumes.has(volumeName)).toBe(scope === "physical-only");

    await f.executor.create(request);
    await expect(f.executor.delete(request, target)).rejects.toMatchObject({ code: "ownership_mismatch" });
    expect(f.containers.has(containerName)).toBe(true);
    expect(f.volumes.has(volumeName)).toBe(true);
  },
);

test("physical-only deletion refuses to confirm absence when the target was renamed", async () => {
  const f = fixture();
  const { containerName, volumeName } = await f.executor.create(request);
  const container = f.containers.get(containerName);
  f.containers.delete(containerName);
  f.containers.set("renamed", { ...container, Name: "/renamed" });

  await expect(f.executor.delete(request, { scope: "physical-only", machineId: container.Id })).rejects.toMatchObject({
    code: "ownership_mismatch",
  });
  expect(f.containers.has("renamed")).toBe(true);
  expect(f.volumes.has(volumeName)).toBe(true);
});

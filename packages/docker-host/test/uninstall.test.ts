import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { State } from "../src/daemon.ts";
import { removeDrainedInstallation, stateDirectory, validateInstallation } from "../src/service.ts";

async function installation(active = true, unitFileState = "enabled") {
  const enabled = unitFileState !== "disabled";
  const home = await mkdtemp(join(tmpdir(), "armada-uninstall-"));
  const directory = stateDirectory(home);
  const binary = join(home, ".local/bin/armada-docker-host");
  const unit = join(home, ".config/systemd/user/armada-docker-host.service");
  const hook = join(`${unit}.d`, "armada-update.conf");
  const previous = `${binary}.previous`;
  const registration = join(directory, "state.json");
  const marker = join(directory, "managed.json");
  const lock = join(directory, "daemon-11111111-1111-1111-1111-111111111111.lock");
  const state: State = {
    server: "https://armada.example",
    installationId: "11111111-1111-1111-1111-111111111111",
    hostId: "22222222-2222-2222-2222-222222222222",
    hostToken: "",
    receipts: [],
  };
  const service = `[Service]\nExecStart="${binary}" run --state-dir "${directory}"\n`;
  const startup = `[Service]\nExecStartPre="${previous}" recover-update --state-dir "${directory}"\n`;
  const binarySha256 = createHash("sha256").update("installed").digest("hex");
  const contents = JSON.stringify({ installationId: state.installationId, unit: service, binarySha256 });
  for (const dir of [directory, dirname(binary), dirname(hook)]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const files = new Map([
    [unit, service],
    [hook, startup],
    [binary, "installed"],
    [previous, "previous"],
    [registration, JSON.stringify(state)],
    [marker, contents],
    [lock, "owner"],
  ]);
  for (const [path, data] of files)
    await writeFile(path, data, { mode: path === binary || path === previous ? 0o700 : 0o600 });
  const inode = async (path: string) => (await lstat(path)).ino;
  const original = await Promise.all([directory, registration, marker, lock, previous].map(inode));
  let locked = false;
  const store = {
    async load() {
      const saved: State = JSON.parse(await readFile(registration, "utf8"));
      return saved;
    },
    async lock() {
      locked = true;
      return async () => {
        locked = false;
      };
    },
    async assertLock() {
      if (!locked || (await inode(lock)) !== original[3]) throw new Error("Lost lock");
    },
  };
  const status = { active, enabled };
  const events: string[] = [];
  const io = {
    home,
    platform: "linux" as const,
    inventory: {
      run: async () => ({ exitCode: 0, stdout: "" }),
      readVolumes: async () => ({ Volumes: [], Warnings: null }),
    },
    files: { rename: (from: string, to: string) => rename(from, to), unlink: (path: string) => unlink(path) },
    async service(args: string[]) {
      if (args.includes("--property=ActiveState")) return active ? "active" : "inactive";
      if (args.includes("--property=UnitFileState")) return unitFileState;
      const verb = args[2]!;
      events.push(verb);
      if (verb === "stop") status.active = false;
      if (verb === "disable") status.enabled = false;
      if (verb === "enable") {
        expect(args.includes("--runtime")).toBe(unitFileState === "enabled-runtime");
        status.enabled = true;
      }
      if (verb === "start" || (verb === "enable" && args.includes("--now"))) {
        expect(locked).toBe(false);
        status.active = true;
      }
    },
  };
  return {
    directory,
    binary,
    unit,
    hook,
    previous,
    lock,
    registration,
    store,
    io,
    events,
    remove: () => removeDrainedInstallation(store, state, undefined, io),
    async restored() {
      expect(locked).toBe(false);
      expect(await Promise.all([directory, registration, marker, lock, previous].map(inode))).toEqual(original);
      for (const [path, data] of files) expect(await readFile(path, "utf8")).toBe(data);
      expect((await lstat(previous)).mode & 0o700).toBe(0o700);
      await validateInstallation(await store.load(), home, undefined, "linux");
      expect(status).toEqual({ active, enabled });
    },
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

test.each([
  ["enabled", false],
  ["disabled", true],
  ["enabled-runtime", false],
] as const)("failed disable restores an initially %s service", async (unitFileState, active) => {
  const f = await installation(active, unitFileState);
  try {
    const service = f.io.service;
    f.io.service = async (args) => {
      const output = await service(args);
      if (args.includes("disable")) throw new Error("Interrupted disable");
      return output;
    };
    await expect(f.remove()).rejects.toThrow(/^User service command failed during Docker host uninstall\.$/);
    expect(f.events).toContain("disable");
    await f.restored();
    expect(f.events.includes("start")).toBe(active);
    expect(f.events.includes("enable")).toBe(unitFileState !== "disabled");
  } finally {
    await f.cleanup();
  }
});

test("unknown systemd enablement aborts before stopping the service", async () => {
  const f = await installation(true, "masked");
  try {
    await expect(f.remove()).rejects.toThrow("Cannot confirm Docker host service enablement");
    expect(f.events).toEqual([]);
    await f.restored();
  } finally {
    await f.cleanup();
  }
});

test.each(["original", "replacement"])(
  "a failed enable response restarts only the original unit (%s)",
  async (owner) => {
    const f = await installation();
    try {
      const service = f.io.service;
      f.io.service = async (args) => {
        const output = await service(args);
        if (args.includes("enable") && owner === "replacement") await writeFile(f.unit, "replacement");
        if (args.includes("disable") || args.includes("enable")) throw new Error("Interrupted response");
        return output;
      };
      await expect(f.remove()).rejects.toThrow();
      expect(f.events).toContain("enable");
      expect(f.events.includes("start")).toBe(owner === "original");
      if (owner === "original") await f.restored();
      else expect(await readFile(f.unit, "utf8")).toBe("replacement");
    } finally {
      await f.cleanup();
    }
  },
);

test("last ownership check preserves the executable needed by the restored update hook", async () => {
  const f = await installation();
  try {
    const assertLock = f.store.assertLock;
    let interrupted = false;
    f.store.assertLock = async () => {
      await assertLock();
      if (!interrupted && !(await readdir(dirname(f.binary))).includes("armada-docker-host")) {
        interrupted = true;
        throw new Error("Interrupted retirement");
      }
    };
    await expect(f.remove()).rejects.toThrow("Installation restored");
    expect(interrupted).toBe(true);
    await f.restored();
  } finally {
    await f.cleanup();
  }
});

test.each([
  ["stop", "hook", "replace"],
  ["disable", "previous", "replace"],
  ["daemon-reload", "hook", "insert"],
  ["enable", "previous", "insert"],
  ["enable", "hook", "replace"],
  ["enable", "binary", "replace"],
  ["enable", "unit", "replace"],
  ["enable", "previous", "remove"],
  ["enable", "previous", "edit"],
  ["enable", "hook", "edit"],
] as const)("recovery stops after %s changes %s (%s)", async (step, dependency, change) => {
  const f = await installation();
  try {
    const path = f[dependency];
    const bytes = await readFile(path);
    if (change === "edit") await utimes(path, 1, 1);
    if (change === "insert") {
      await unlink(f.hook);
      await unlink(f.previous);
    }
    const service = f.io.service;
    f.io.service = async (args) => {
      const output = await service(args);
      if (args.includes(step)) {
        if (change === "edit") {
          await writeFile(path, bytes.fill(1));
          await utimes(path, 1, 1);
          return output;
        } else {
          if (change !== "insert") await rename(path, `${path}.original`);
          if (change !== "remove") {
            const mode = dependency === "hook" || dependency === "unit" ? 0o600 : 0o700;
            await writeFile(path, bytes, { flag: "wx", mode });
          }
        }
        throw new Error("Interrupted command");
      }
      if (args.includes("disable")) throw new Error("Interrupted disable");
      return output;
    };
    await expect(f.remove()).rejects.toThrow("Cannot safely restore");
    expect(f.events.at(-1)).toBe(step);
    if (change === "remove") await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(path)).toEqual(bytes);
  } finally {
    await f.cleanup();
  }
});

test.each(["hook", "previous", "binary"] as const)(
  "a successful disable cannot transfer ownership of %s",
  async (key) => {
    const f = await installation();
    try {
      const bytes = await readFile(f[key]);
      const service = f.io.service;
      f.io.service = async (args) => {
        const output = await service(args);
        if (args.includes("disable")) {
          await rename(f[key], `${f[key]}.original`);
          await writeFile(f[key], bytes, { flag: "wx", mode: key === "hook" ? 0o600 : 0o700 });
        }
        return output;
      };
      await expect(f.remove()).rejects.toThrow("Cannot safely restore");
      expect(f.events).toEqual(["stop", "disable"]);
      expect(await readFile(f[key])).toEqual(bytes);
      await f.store.load();
    } finally {
      await f.cleanup();
    }
  },
);

test.each([
  [true, "enabled-runtime"],
  [true, "disabled"],
  [false, "enabled"],
] as const)("reload failure still recovers verified service state (%j, %s)", async (active, enabled) => {
  const f = await installation(active, enabled);
  try {
    const service = f.io.service;
    f.io.service = async (args) => {
      const output = await service(args);
      if (args.includes("daemon-reload")) throw new Error("Lost reload response");
      return output;
    };
    await expect(f.remove()).rejects.toThrow(/^User service command failed during Docker host uninstall\.$/);
    expect(f.events.filter((verb) => verb === "daemon-reload")).toHaveLength(2);
    expect(f.events.includes("enable")).toBe(enabled !== "disabled");
    expect(f.events.includes("start")).toBe(active);
    await f.restored();
  } finally {
    await f.cleanup();
  }
});

test.each(["binary", "directory", "restore"] as const)(
  "lost %s rename response restores the original files",
  async (step) => {
    const f = await installation();
    try {
      let interrupted = false;
      f.io.files.rename = async (from, to) => {
        await rename(from, to);
        if (step === "restore" ? to === f.directory : from === f[step]) {
          interrupted = true;
          throw new Error("Lost rename response");
        }
      };
      f.io.files.unlink = async (path) => {
        if (step === "restore" && !interrupted && path.startsWith(`${f.binary}.uninstall-`))
          throw new Error("Interrupted retirement");
        await unlink(path);
      };
      await expect(f.remove()).rejects.toThrow("Installation restored");
      expect(interrupted).toBe(true);
      await f.restored();
      for (const path of [f.binary, f.directory])
        expect((await readdir(dirname(path))).some((name) => name.includes(".uninstall-"))).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

test.each([
  ["binary", "source"],
  ["directory", "source"],
  ["binary", "destination"],
  ["directory", "destination"],
] as const)("an uncertain %s move cannot reclaim a replaced %s", async (step, side) => {
  const f = await installation();
  try {
    let retired = "";
    let replaced = "";
    f.io.files.rename = async (from, to) => {
      await rename(from, to);
      if (from !== f[step]) return;
      retired = side === "source" ? to : `${to}.original`;
      replaced = side === "source" ? from : to;
      if (side === "destination") await rename(to, retired);
      if (step === "directory") await mkdir(replaced, { mode: 0o700 });
      else await writeFile(replaced, "replacement", { flag: "wx", mode: 0o700 });
      throw new Error("Lost rename response");
    };
    await expect(f.remove()).rejects.toThrow("Cannot safely restore");
    if (step === "directory") expect(await readdir(replaced)).toEqual([]);
    else expect(await readFile(replaced, "utf8")).toBe("replacement");
    if (side === "destination") await expect(lstat(f[step])).rejects.toMatchObject({ code: "ENOENT" });
    const preserved = step === "directory" ? f.lock.replace(f.directory, retired) : retired;
    expect(await readFile(preserved, "utf8")).toBe(step === "directory" ? "owner" : "installed");
    expect(f.events).toEqual(["stop", "disable", "daemon-reload"]);
  } finally {
    await f.cleanup();
  }
});

test("recovery never starts a hook without its previous executable", async () => {
  const f = await installation();
  try {
    await unlink(f.previous);
    const service = f.io.service;
    f.io.service = async (args) => {
      const output = await service(args);
      if (args.includes("disable")) throw new Error("Interrupted disable");
      return output;
    };
    await expect(f.remove()).rejects.toThrow("Cannot safely restore");
    expect(f.events).toEqual(["stop", "disable"]);
    await expect(lstat(f.previous)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await f.cleanup();
  }
});

test.each(["hook", "unit"] as const)("lost %s unlink response restores the verified startup files", async (key) => {
  const f = await installation();
  try {
    f.io.files.unlink = async (path) => {
      await unlink(path);
      if (path === f[key]) throw new Error("Lost unlink response");
    };
    await expect(f.remove()).rejects.toThrow("Installation restored");
    await f.restored();
  } finally {
    await f.cleanup();
  }
});

test.each(["hook directory", "previous", "absent previous"])(
  "rollback does not publish startup files if the %s changes during the return move",
  async (change) => {
    const f = await installation();
    try {
      if (change === "absent previous") {
        await unlink(f.hook);
        await unlink(f.previous);
      }
      f.io.files.rename = async (from, to) => {
        await rename(from, to);
        if (from === f.directory) throw new Error("Lost retirement response");
        if (to !== f.directory) return;
        if (change === "hook directory") {
          await rename(dirname(f.hook), `${dirname(f.hook)}.original`);
          await mkdir(dirname(f.hook), { mode: 0o700 });
        } else {
          if (change === "previous") await rename(f.previous, `${f.previous}.original`);
          await writeFile(f.previous, "replacement", { flag: "wx", mode: 0o700 });
        }
        throw new Error("Lost restore response");
      };
      await expect(f.remove()).rejects.toThrow("Cannot safely restore");
      await f.store.load();
      if (change !== "hook directory") expect(await readFile(f.previous, "utf8")).toBe("replacement");
      for (const path of [f.hook, f.unit, f.binary])
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.events).toEqual(["stop", "disable", "daemon-reload"]);
    } finally {
      await f.cleanup();
    }
  },
);

test.each(["hook", "previous"] as const)(
  "a replaced %s after unlock blocks recovery of a restored unit",
  async (key) => {
    const f = await installation();
    try {
      const lock = f.store.lock;
      f.store.lock = async () => {
        const release = await lock();
        return async () => {
          await release();
          await rename(f[key], `${f[key]}.original`);
          await writeFile(f[key], "replacement", { flag: "wx", mode: key === "hook" ? 0o600 : 0o700 });
        };
      };
      f.io.files.rename = async (from, to) => {
        if (from === f.directory) throw new Error("Interrupted retirement");
        await rename(from, to);
      };
      await expect(f.remove()).rejects.toThrow("Cannot safely restore");
      expect(await readFile(f[key], "utf8")).toBe("replacement");
      expect(f.events).toEqual(["stop", "disable", "daemon-reload"]);
    } finally {
      await f.cleanup();
    }
  },
);

test.each([
  ["directory rename", true, false],
  ["binary unlink", false, false],
  ["persistent binary unlink", false, true],
  ["directory rename and cleanup", true, true],
] as const)("failed %s restores the exact managed installation", async (_step, failRename, persistent) => {
  const f = await installation();
  try {
    const retired = (path: string) => path.startsWith(`${f.binary}.uninstall-`);
    let interrupted = false;
    f.io.files.rename = async (from, to) => {
      if (failRename && from === f.directory) throw new Error("Interrupted rename");
      await rename(from, to);
    };
    f.io.files.unlink = async (path) => {
      if (retired(path) && (persistent || (!failRename && !interrupted))) {
        interrupted = true;
        throw new Error("Interrupted unlink");
      }
      await unlink(path);
    };
    await expect(f.remove()).rejects.toThrow(persistent ? "remains for inspection" : "Installation restored");
    await f.restored();
    expect((await readdir(dirname(f.binary))).filter((name) => name.includes(".uninstall-"))).toHaveLength(
      persistent ? 1 : 0,
    );
    f.io.files = { rename, unlink };
    await f.remove();
    for (const path of [f.unit, f.hook, f.previous, f.binary, f.directory])
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await f.cleanup();
  }
});

test.each(["registration", "binary", "unit", "hook", "previous"] as const)(
  "retirement rollback never overwrites or starts a competing %s",
  async (replacement) => {
    const f = await installation();
    try {
      const path = f[replacement];
      f.io.files.unlink = async (target) => {
        if (!target.startsWith(`${f.binary}.uninstall-`)) return unlink(target);
        if (replacement === "registration") {
          await mkdir(f.directory, { mode: 0o700 });
          await writeFile(f.lock, "another owner", { mode: 0o600 });
        }
        if (replacement === "previous") await rename(path, `${path}.original`);
        await writeFile(path, "replacement", { flag: "wx", mode: 0o600 });
        throw new Error("Interrupted unlink");
      };
      await expect(f.remove()).rejects.toThrow("Cannot safely restore");
      expect(await readFile(path, "utf8")).toBe("replacement");
      if (replacement !== "hook") await expect(lstat(f.hook)).rejects.toMatchObject({ code: "ENOENT" });
      if (replacement !== "unit") await expect(lstat(f.unit)).rejects.toMatchObject({ code: "ENOENT" });
      if (replacement === "registration") {
        expect(await readFile(f.lock, "utf8")).toBe("another owner");
        await expect(lstat(f.binary)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(f.events).toEqual(["stop", "disable", "daemon-reload"]);
    } finally {
      await f.cleanup();
    }
  },
);

test("successful retirement does not remove a replacement registration or lock", async () => {
  const f = await installation();
  try {
    f.io.files.unlink = async (path) => {
      await unlink(path);
      if (!path.startsWith(`${f.binary}.uninstall-`)) return;
      await mkdir(f.directory, { mode: 0o700 });
      await writeFile(f.registration, "replacement", { mode: 0o600 });
      await writeFile(f.lock, "another owner", { mode: 0o600 });
    };
    await f.remove();
    expect(await readFile(f.registration, "utf8")).toBe("replacement");
    expect(await readFile(f.lock, "utf8")).toBe("another owner");
  } finally {
    await f.cleanup();
  }
});

test("a lock replaced inside the retired directory is never deleted", async () => {
  const f = await installation();
  try {
    let replaced = "";
    f.io.files.rename = async (from, to) => {
      await rename(from, to);
      if (from !== f.directory) return;
      replaced = f.lock.replace(f.directory, to);
      await rename(replaced, `${replaced}.original`);
      await writeFile(replaced, "another owner", { mode: 0o600 });
    };
    await expect(f.remove()).rejects.toThrow("Cannot safely restore");
    expect(await readFile(replaced, "utf8")).toBe("another owner");
    expect(f.events).toEqual(["stop", "disable", "daemon-reload"]);
  } finally {
    await f.cleanup();
  }
});

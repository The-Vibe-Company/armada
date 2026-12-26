import { expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { fstatSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { State } from "../src/daemon.ts";
import { fileStore } from "../src/host.ts";
import { launchdPlist } from "../src/launchd.ts";
import {
  installService,
  removeDrainedInstallation,
  removeInstallation,
  servicePreflight,
  stateDirectory,
  upgradeService,
  validateInstallation,
} from "../src/service.ts";

const label = "co.thevibecompany.armada-docker-host";
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

function launchdIo(home: string) {
  const commands: string[] = [];
  let loaded = false;
  return {
    commands,
    io: {
      home,
      platform: "darwin" as const,
      uid: 501,
      async service(args: string[]) {
        commands.push(args.join(" "));
        const [tool, verb] = args;
        if (tool !== "launchctl") throw new Error("unexpected tool");
        if (verb === "print" && !loaded) throw new Error("not loaded");
        if (verb === "bootstrap") loaded = true;
        if (verb === "bootout") loaded = false;
      },
    },
  };
}

test("darwin preflight checks docker, perl flock and the launchd GUI session, then refuses existing agents", async () => {
  const home = await mkdtemp(join(tmpdir(), "armada-launchd-preflight-"));
  try {
    const calls: string[] = [];
    let session = false;
    const io = {
      home,
      platform: "darwin" as const,
      execPath: join(home, ".local/bin/armada-docker-host"),
      uid: 501,
      docker: async (args: readonly string[]) => {
        calls.push(`docker ${args.join(" ")}`);
        return { exitCode: 0 };
      },
      service: async (args: string[]) => {
        calls.push(args.join(" "));
        if (args[0] === "launchctl" && !session) throw new Error("raw-stderr");
        return "";
      },
    };
    await expect(servicePreflight(undefined, io)).rejects.toThrow(/^launchd user session unavailable: run install/);
    session = true;
    await servicePreflight(undefined, io);
    expect(calls.slice(3)).toEqual(["docker info", "/usr/bin/perl -MFcntl=:flock -e 1", "launchctl print gui/501"]);
    await mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
    await writeFile(join(home, "Library/LaunchAgents", `${label}.plist`), "");
    await expect(servicePreflight(undefined, io)).rejects.toThrow("An installation already exists");
    await expect(servicePreflight(undefined, { ...io, platform: "win32" })).rejects.toThrow(
      "Linux with systemd user services or macOS with launchd is required.",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("darwin plist escapes XML and rejects control characters in paths", () => {
  const files = { home: "/Users/a&b", binary: "/Users/a&b/<bin>", directory: "/state", logs: "/logs" };
  const plist = launchdPlist(files, "a".repeat(64));
  expect(plist).toContain(`<string>${label}.${"a".repeat(64)}</string>`);
  expect(plist).toContain("<string>/Users/a&amp;b/&lt;bin&gt;</string>");
  expect(plist).toContain("<string>/Users/a&amp;b/.docker/bin:/Users/a&amp;b/.orbstack/bin:/opt/homebrew/bin:");
  expect(() => launchdPlist({ ...files, binary: "/bin\nx" })).toThrow("Unsupported installation path.");
});

async function installAgent(home: string) {
  const binary = join(home, ".local/bin/armada-docker-host");
  const directory = stateDirectory(home);
  const plistFile = join(home, "Library/LaunchAgents", `${label}.plist`);
  const logs = join(home, "Library/Logs/armada-docker-host");
  await mkdir(join(home, ".local/bin"), { recursive: true, mode: 0o700 });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(binary, "old binary", { mode: 0o700 });
  const state: State = {
    server: "https://armada.example",
    installationId: crypto.randomUUID(),
    hostId: crypto.randomUUID(),
    hostToken: "fixture-token",
    receipts: [],
  };
  await writeFile(join(directory, "state.json"), JSON.stringify(state), { mode: 0o600 });
  const { io, commands } = launchdIo(home);
  await installService(state, undefined, io);
  return { binary, directory, plistFile, logs, state, io, commands };
}

test.each([true, false])("a failed uninstall recheck preserves launchd load state (loaded %s)", async (loaded) => {
  const home = await mkdtemp(join(tmpdir(), "armada-launchd-"));
  try {
    const { state, io, commands, plistFile } = await installAgent(home);
    if (!loaded) await io.service(["launchctl", "bootout", `gui/501/${label}`]);
    commands.length = 0;
    let locked = false;
    const store = {
      load: async () => state,
      lock: async () => {
        locked = true;
        return async () => {
          locked = false;
        };
      },
    };
    await expect(
      removeDrainedInstallation(store, state, undefined, {
        ...io,
        cli: { run: async () => ({ exitCode: locked ? 1 : 0, stdout: "" }) },
      }),
    ).rejects.toThrow("Docker inventory unavailable");
    expect(locked).toBe(false);
    expect(commands.filter((cmd) => !cmd.startsWith("launchctl print "))).toEqual(
      loaded
        ? [
            `launchctl bootout gui/501/${label}`,
            `launchctl enable gui/501/${label}`,
            `launchctl bootstrap gui/501 ${plistFile}`,
            `launchctl kickstart gui/501/${label}`,
          ]
        : [],
    );
    await validateInstallation(state, home, undefined, "darwin");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("darwin installs, upgrades and removes a launchd user agent with private files", async () => {
  const home = await mkdtemp(join(tmpdir(), "armada-launchd-"));
  try {
    const { binary, directory, plistFile, logs, state, io, commands } = await installAgent(home);

    const plist = await readFile(plistFile, "utf8");
    expect((await lstat(plistFile)).mode & 0o777).toBe(0o600);
    expect((await lstat(logs)).mode & 0o777).toBe(0o700);
    expect(plist).toContain(
      `<key>ProgramArguments</key><array><string>${binary}</string><string>run</string><string>--state-dir</string><string>${directory}</string></array>`,
    );
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain(`<key>StandardErrorPath</key><string>${logs}/daemon.log</string>`);
    expect(plist).not.toContain(state.hostToken);
    expect(JSON.parse(await readFile(join(directory, "managed.json"), "utf8")).unit).toBe(plist);
    expect(commands.splice(0)).toEqual([
      `launchctl enable gui/501/${label}`,
      `launchctl bootstrap gui/501 ${plistFile}`,
    ]);
    await validateInstallation(state, home, undefined, "darwin");

    const events: string[] = [];
    const store = {
      load: async () => state,
      lock: async () => {
        events.push(...commands.splice(0), "lock");
        return async () => {};
      },
    };
    const fetch = async (url: string) =>
      url.endsWith("install.json")
        ? Response.json({ [process.arch]: hash("linux binary"), [`darwin-${process.arch}`]: hash("new binary") })
        : new Response("new binary");
    expect(await upgradeService(store, state.server, { ...io, fetch }, undefined)).toBe(true);
    expect(await readFile(binary, "utf8")).toBe("new binary");
    expect([...events, ...commands.splice(0)]).toEqual([
      `launchctl print gui/501/${label}`,
      `launchctl bootout gui/501/${label}`,
      "lock",
      `launchctl print gui/501/${label}`,
      `launchctl enable gui/501/${label}`,
      `launchctl bootstrap gui/501 ${plistFile}`,
      `launchctl kickstart gui/501/${label}`,
    ]);

    await writeFile(join(directory, "daemon.lock"), "", { mode: 0o600 });
    await removeInstallation(undefined, io);
    expect(commands).toEqual([]);
    for (const path of [plistFile, directory, binary, logs])
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function fakeLockHolder() {
  const calls: { command: string; args: readonly string[]; fd: unknown }[] = [];
  let holder: EventEmitter | undefined;
  const spawnLock = ((command: string, args: readonly string[], options: { stdio: unknown[] }) => {
    calls.push({ command, args, fd: options.stdio[3] });
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stdin: { end() {} } });
    const close = () => queueMicrotask(() => child.emit("close", child === holder ? 0 : 1));
    child.stdin.end = () => {
      if (holder === child) holder = undefined;
      close();
    };
    queueMicrotask(() => {
      if (holder) return close();
      holder = child;
      child.stdout.emit("data", "ready");
    });
    return child;
  }) as unknown as typeof spawn;
  const crash = () => {
    holder?.emit("close", 137);
    holder = undefined;
  };
  return { calls, spawnLock, crash };
}

test("losing the daemon lock invalidates an otherwise empty uninstall inventory", async () => {
  const home = await mkdtemp(join(tmpdir(), "armada-uninstall-lock-"));
  try {
    const { state, directory, io, commands } = await installAgent(home);
    const { calls, spawnLock, crash } = fakeLockHolder();
    const { lock } = await fileStore(directory, "darwin", spawnLock);
    await expect(
      removeDrainedInstallation({ load: async () => state, lock }, state, undefined, {
        ...io,
        cli: {
          async run(args) {
            if (calls.length && args.includes(`label=dev.armada.durable.host=${state.hostId}`)) crash();
            return { exitCode: 0, stdout: "" };
          },
        },
      }),
    ).rejects.toThrow("Docker host lock lost");
    expect(commands).not.toContain(`launchctl disable gui/501/${label}`);
    await validateInstallation(state, home, undefined, "darwin");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const lockState = (hostToken: string) =>
  ({
    server: "https://armada.example",
    installationId: "00000000-0000-4000-8000-000000000001",
    hostId: "00000000-0000-4000-8000-000000000002",
    hostToken,
    receipts: [],
  }) satisfies State;

const fdInode = (fd: unknown) => {
  try {
    return fstatSync(fd as number).ino;
  } catch {
    return undefined;
  }
};

for (const platform of ["darwin", "linux"] as const) {
  const onPlatform = test.skipIf(platform === "linux" && process.platform !== "linux");
  onPlatform(`${platform} daemon lock keeps its flock fd until unlock, then releases for reacquisition`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "armada-launchd-lock-"));
    try {
      await chmod(directory, 0o700);
      const { calls, spawnLock } = fakeLockHolder();
      const lost: Error[] = [];
      const release = await (await fileStore(directory, platform, spawnLock)).lock((error) => lost.push(error));
      await expect((await fileStore(directory, platform, spawnLock)).lock()).rejects.toThrow(
        "Docker host already running",
      );
      const lockFile = (await readdir(directory)).find((name) => name.endsWith(".lock")) ?? "";
      expect(lockFile).toMatch(platform === "darwin" ? /^daemon\.lock$/ : /^daemon-[0-9a-f-]{36}\.lock$/);
      const lock = await lstat(join(directory, lockFile));
      expect(lock.mode & 0o777).toBe(0o600);
      expect(fdInode(calls[0]?.fd)).toBe(lock.ino);
      await release();
      expect(fdInode(calls[0]?.fd)).not.toBe(lock.ino);
      await (await (await fileStore(directory, platform, spawnLock)).lock())();
      expect(lost).toEqual([]);
      expect(calls[0]?.command).toBe(platform === "darwin" ? "/usr/bin/perl" : "sh");
      expect(calls[0]?.args.join(" ")).toContain(
        platform === "darwin" ? "flock($l, LOCK_EX | LOCK_NB) or exit 1" : "flock --exclusive --nonblock 3",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  onPlatform(`${platform} daemon lock fails closed and aborts when its flock holder dies`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "armada-launchd-lock-"));
    try {
      await chmod(directory, 0o700);
      const { spawnLock, crash } = fakeLockHolder();
      const first = await fileStore(directory, platform, spawnLock);
      const lost: Error[] = [];
      const releaseFirst = await first.lock((error) => lost.push(error));
      await first.save(lockState("a".repeat(64)));
      crash();
      expect(lost.map((error) => error.message)).toEqual(["Docker host lock helper exited; state writes refused"]);
      const second = await fileStore(directory, platform, spawnLock);
      const releaseSecond = await second.lock();
      await second.save(lockState("b".repeat(64)));
      await expect(first.save(lockState("a".repeat(64)))).rejects.toThrow("Docker host lock helper exited");
      await expect(first.lock()).rejects.toThrow("Docker host lock helper exited");
      expect((await second.load()).hostToken).toBe("b".repeat(64));
      await releaseFirst();
      await releaseSecond();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

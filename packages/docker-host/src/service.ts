import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type DockerHostUpdateResult,
  dockerHostReleasePattern as releasePattern,
} from "../../core/src/contract/docker-host.ts";
import { createDockerEngineClient } from "../../core/src/docker-engine-client.ts";
import type { DockerMachineCli } from "../../core/src/docker-machine.ts";
import { VERSION } from "../../core/src/version.ts";
import { installationLabels } from "./container-inventory.ts";
import { type State, type Store, serverOrigin } from "./daemon.ts";
import { dockerCli, dockerEngineEndpoint, type fileStore } from "./host.ts";
import { launchctl, launchdPaths, launchdPlist } from "./launchd.ts";

export function instanceName(instance?: string) {
  if (instance !== undefined && !/^[a-f0-9]{64}$/.test(instance)) throw new Error("Invalid Docker host instance.");
  return instance ? `armada-docker-host@${instance}` : "armada-docker-host";
}
export const stateDirectory = (home = homedir(), instance?: string) =>
  join(home, ".local/state", instanceName(instance));
const serviceName = (instance?: string) => `${instanceName(instance)}.service`;
function paths(home = homedir(), instance?: string, platform: NodeJS.Platform = process.platform) {
  const binary = join(home, ".local/bin", instanceName(instance));
  if (platform === "darwin") return { binary, ...launchdPaths(home, instanceName(instance), instance) };
  return {
    binary,
    units: join(home, ".config/systemd/user"),
    unit: join(home, ".config/systemd/user", serviceName(instance)),
    logs: undefined,
  };
}
const USER_SERVICE_ERROR = "User service command failed; check systemd user services and linger permissions.";
const LINGER_ACTION = "enable systemd user lingering with 'loginctl enable-linger' or ask an administrator.";

async function command(args: string[]) {
  try {
    const child = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const output = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) throw new Error();
    return output.trim();
  } catch {
    throw new Error(
      process.platform === "darwin" ? "User service command failed; check launchd user agents." : USER_SERVICE_ERROR,
    );
  }
}
interface ServiceIo {
  home: string;
  service(args: string[]): Promise<unknown>;
  platform?: NodeJS.Platform;
  uid?: number | undefined;
}
export interface ServicePreflightIo extends ServiceIo {
  docker(args: readonly string[]): Promise<{ exitCode: number }>;
  platform: NodeJS.Platform;
  execPath: string;
  uid: number | undefined;
}
const localService: () => ServiceIo = () => ({
  home: homedir(),
  service: command,
  platform: process.platform,
  uid: process.getuid?.(),
});
const localPreflight = () => ({
  ...localService(),
  docker: (args: readonly string[]) => dockerCli.run(args),
  platform: process.platform,
  execPath: process.execPath,
  uid: process.getuid?.(),
});
function userService(io: ServiceIo, instance?: string) {
  const platform = io.platform ?? process.platform;
  const p = paths(io.home, instance, platform);
  const name = serviceName(instance);
  const systemctl = async (...args: string[]) => {
    await io.service(["systemctl", "--user", ...args]);
  };
  if (platform === "darwin")
    return {
      ...p,
      platform,
      ...launchctl(io.service, io.uid ?? process.getuid?.(), p.unit, instance),
      render: (directory: string) =>
        launchdPlist({ home: io.home, binary: p.binary, directory, logs: p.logs ?? "" }, instance),
      installed: "Installed Armada Docker host launchd user agent.",
    };
  return {
    ...p,
    platform,
    render: (directory: string) =>
      `[Unit]\nDescription=Armada Docker host\nAfter=network-online.target\n\n[Service]\nExecStart=${quoted(p.binary)} run --state-dir ${quoted(directory)}\nRestart=on-failure\nRestartSec=10\nTimeoutStopSec=90\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`,
    async install() {
      await systemctl("daemon-reload");
      await systemctl("enable", "--now", name);
    },
    async active() {
      const state = await io.service(["systemctl", "--user", "show", name, "--property=ActiveState", "--value"]);
      if (state === "active") return true;
      if (state === "inactive" || state === "failed") return false;
      throw new Error("Cannot confirm Docker host service state. Retry uninstall.");
    },
    async enabled() {
      const state = await io.service(["systemctl", "--user", "show", name, "--property=UnitFileState", "--value"]);
      if (state === "enabled" || state === "enabled-runtime" || state === "disabled") return state;
      throw new Error("Cannot confirm Docker host service enablement. Retry uninstall.");
    },
    enable: (runtime: boolean) => systemctl("enable", ...(runtime ? ["--runtime"] : []), name),
    start: () => systemctl("start", name),
    stop: () => systemctl("stop", name),
    disable: () => systemctl("disable", "--now", name),
    reload: () => systemctl("daemon-reload"),
    installed: "Installed Armada Docker host user service with linger. Use armada-docker-host status.",
  };
}
async function runPreflight(service: ServiceIo["service"], args: string[], failureMessage: string) {
  try {
    const output = await service(args);
    return typeof output === "string" ? output.trim() : "";
  } catch {
    throw new Error(failureMessage);
  }
}
export async function servicePreflight(instance?: string, io: ServicePreflightIo = localPreflight()) {
  if (io.platform !== "linux" && io.platform !== "darwin")
    throw new Error("Linux with systemd user services or macOS with launchd is required.");
  let dockerReady = false;
  try {
    dockerReady = (await io.docker(["info"])).exitCode === 0;
  } catch {}
  if (!dockerReady)
    throw new Error(
      "Docker preflight failed: ensure Docker is installed, the Docker daemon is running and accessible, or ask an administrator for Docker access.",
    );
  if (io.platform === "darwin") await darwinPreflight(io);
  else await linuxPreflight(io);
  const p = paths(io.home, instance, io.platform);
  if (io.execPath !== p.binary)
    throw new Error("Run the downloaded binary from its selected ~/.local/bin installation path.");
  for (const file of [p.unit, join(stateDirectory(io.home, instance), "managed.json")]) {
    try {
      await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    throw new Error("An installation already exists; inspect it rather than overwriting it.");
  }
}
async function linuxPreflight(io: ServicePreflightIo) {
  await runPreflight(
    io.service,
    ["flock", "--version"],
    "Missing required tool 'flock': install util-linux (flock) and retry.",
  );
  await runPreflight(
    io.service,
    ["systemctl", "--user", "show-environment"],
    "Systemd user session unavailable: ensure systemd (systemctl) is installed and run from an active systemd user session.",
  );
  await runPreflight(
    io.service,
    ["loginctl", "enable-linger"],
    `Failed to enable systemd user lingering: ensure loginctl is installed and ${LINGER_ACTION}`,
  );
  if (io.uid === undefined)
    throw new Error(`Failed to verify systemd user lingering: Linux user ID unavailable; ${LINGER_ACTION}`);
  const linger = await runPreflight(
    io.service,
    ["loginctl", "show-user", String(io.uid), "--property=Linger", "--value"],
    `Failed to verify systemd user lingering: ensure loginctl is available and ${LINGER_ACTION}`,
  );
  if (linger !== "yes") throw new Error(`Systemd user lingering is not enabled: ${LINGER_ACTION}`);
}
async function darwinPreflight(io: ServicePreflightIo) {
  await runPreflight(
    io.service,
    ["/usr/bin/perl", "-MFcntl=:flock", "-e", "1"],
    "Missing required tool '/usr/bin/perl' with Fcntl flock: restore the macOS system perl and retry.",
  );
  if (io.uid === undefined) throw new Error("launchd user session unavailable: macOS user ID unavailable.");
  await runPreflight(
    io.service,
    ["launchctl", "print", `gui/${io.uid}`],
    "launchd user session unavailable: run install from the logged-in macOS user's session.",
  );
}
function quoted(value: string) {
  if (/[\r\n\0]/.test(value)) throw new Error("Unsupported installation path.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;
}

export async function installService(state: State, instance?: string, io = localService()) {
  const p = userService(io, instance);
  const unit = p.render(stateDirectory(io.home, instance));
  await mkdir(p.units, { recursive: true, mode: 0o700 });
  if (p.logs) await mkdir(p.logs, { recursive: true, mode: 0o700 });
  await writeFile(p.unit, unit, { flag: "wx", mode: 0o600 });
  await writeFile(
    join(stateDirectory(io.home, instance), "managed.json"),
    JSON.stringify({
      installationId: state.installationId,
      binarySha256: createHash("sha256")
        .update(await readFile(p.binary))
        .digest("hex"),
      unit,
    }),
    { flag: "wx", mode: 0o600 },
  );
  await p.install();
  console.log(p.installed);
}

type InventoryIo = typeof dockerCli & { readVolumes(path: string): Promise<unknown> };

export async function inventory(state: Pick<State, "installationId" | "hostId">, io?: InventoryIo) {
  const cli: DockerMachineCli = { run: (args) => (io ?? dockerCli).run(args, undefined, { rejectStderr: true }) };
  const machine = installationLabels(state, "machine");
  const filters = machine.flatMap((label) => ["--filter", `label=${label}`]);
  try {
    const containers = async (...flags: string[]) => {
      const result = await cli.run(["container", "ls", ...flags, ...filters, "--format", "{{.ID}}"]);
      if (result.exitCode !== 0 || result.stderr) throw new Error();
      return result.stdout.trim();
    };
    const running = await containers();
    const all = await containers("--all");
    const read = io?.readVolumes ?? createDockerEngineClient(await dockerEngineEndpoint(cli)).json;
    const volumes = async (label: string[]) => {
      const rows = await read(`/volumes?filters=${encodeURIComponent(JSON.stringify({ label }))}`);
      if (
        !rows ||
        typeof rows !== "object" ||
        !("Volumes" in rows) ||
        !("Warnings" in rows) ||
        (rows.Volumes !== null && !Array.isArray(rows.Volumes)) ||
        (rows.Warnings !== null && (!Array.isArray(rows.Warnings) || rows.Warnings.length))
      )
        throw new Error();
      return rows.Volumes?.length ?? 0;
    };
    const homes = await volumes(machine);
    const actors = await volumes(installationLabels(state, "durable"));
    return { running: running ? running.split("\n").length : 0, empty: !running && !all && !homes && !actors };
  } catch {
    throw new Error("Docker inventory unavailable; no cleanup performed.");
  }
}

type ManagedInstallation = {
  installationId: string;
  binarySha256: string;
  unit: string;
  pendingBinarySha256?: string;
  update?: {
    attempts: string[];
    version: string;
    at: number;
    status: "failed" | "updated" | "pending" | "starting";
    detail?: NonNullable<DockerHostUpdateResult["detail"]>;
  };
};
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const CACHE_DIRECTORIES = ["runtime-cache", "artifact-cache", "artifact-cache-private"];

async function safeAncestors(path: string, home: string) {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      ((directory === home || directory.startsWith(`${home}/`)) &&
        (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0))
    )
      throw new Error("Unsafe installation directory; registration preserved.");
    if (directory === dirname(directory)) break;
  }
}
async function ownedFile(path: string, home: string, executable = false): Promise<Buffer> {
  await safeAncestors(path, home);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (executable ? (info.mode & 0o022) !== 0 || (info.mode & 0o100) === 0 : (info.mode & 0o777) !== 0o600)
    )
      throw new Error("Installation ownership is unknown; registration preserved.");
    return await file.readFile();
  } finally {
    await file.close();
  }
}
async function readManagedInstallation(
  state: State,
  home = homedir(),
  instance?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ManagedInstallation> {
  const p = paths(home, instance, platform);
  const directory = stateDirectory(home, instance);
  const marker = JSON.parse((await ownedFile(join(directory, "managed.json"), home)).toString("utf8"));
  const actualDigest = sha256(await ownedFile(p.binary, home, true));
  if (
    !marker ||
    typeof marker !== "object" ||
    Array.isArray(marker) ||
    Object.keys(marker).some(
      (key) => !["installationId", "binarySha256", "pendingBinarySha256", "unit", "update"].includes(key),
    ) ||
    marker.installationId !== state.installationId ||
    typeof marker.binarySha256 !== "string" ||
    !digestPattern.test(marker.binarySha256) ||
    ("pendingBinarySha256" in marker &&
      (typeof marker.pendingBinarySha256 !== "string" || !digestPattern.test(marker.pendingBinarySha256))) ||
    (marker.binarySha256 !== actualDigest && marker.pendingBinarySha256 !== actualDigest) ||
    (marker.update !== undefined && !validUpdate(marker.update, marker.pendingBinarySha256)) ||
    typeof marker.unit !== "string" ||
    marker.unit !== (await ownedFile(p.unit, home)).toString("utf8")
  )
    throw new Error("Installation files changed; inspect them before uninstalling or upgrading.");
  return marker;
}

export async function validateInstallation(
  state: State,
  home = homedir(),
  instance?: string,
  platform: NodeJS.Platform = process.platform,
) {
  const marker = await readManagedInstallation(state, home, instance, platform);
  const directory = stateDirectory(home, instance);
  for (const entry of await readdir(directory)) {
    if (
      !["state.json", "daemon.lock", "managed.json", ...CACHE_DIRECTORIES].includes(entry) &&
      !/^daemon-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.lock$/.test(entry)
    )
      throw new Error("Unknown files in installation directory; preserve and inspect before uninstalling.");
    const entryStat = await lstat(join(directory, entry));
    if (
      entryStat.isSymbolicLink() ||
      entryStat.uid !== process.getuid?.() ||
      (!CACHE_DIRECTORIES.includes(entry) &&
        (!entryStat.isFile() || entryStat.nlink !== 1 || (entryStat.mode & 0o777) !== 0o600))
    )
      throw new Error("Unsafe installation file.");
  }
  return marker;
}

function validUpdate(value: NonNullable<ManagedInstallation["update"]>, pending?: string) {
  return (
    value &&
    typeof value.version === "string" &&
    releasePattern.test(value.version) &&
    Number.isSafeInteger(value.at) &&
    Array.isArray(value.attempts) &&
    value.attempts.every((version) => typeof version === "string" && releasePattern.test(version)) &&
    value.attempts.includes(value.version) &&
    (value.status === "updated" ||
      value.status === "failed" ||
      (!!pending && (value.status === "pending" || value.status === "starting")))
  );
}

export interface UpgradeServiceIo extends ServiceIo {
  fetch(input: string, init: RequestInit): Promise<Response>;
}
class UpdateReleaseUnavailable extends Error {}

async function fetchUpgradeFile(io: UpgradeServiceIo, url: string, offeredArtifact = false) {
  const response = await io.fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (offeredArtifact && response.status === 404) throw new UpdateReleaseUnavailable();
  if (!response.ok) throw new Error(`Upgrade download returned HTTP ${response.status}.`);
  return response;
}

async function pinnedUpgrade(
  io: UpgradeServiceIo,
  origin: string,
  installed: ManagedInstallation,
  retry: string,
  offer?: { version: string; beforeVerify(): Promise<void> },
) {
  try {
    const arch = process.arch;
    if (arch !== "x64" && arch !== "arm64") throw new Error("Unsupported host architecture.");
    const manifest = (await (await fetchUpgradeFile(io, `${origin}/api/docker-host/install.json`)).json()) as Partial<
      Record<string, unknown>
    > | null;
    if (offer && manifest?.version !== offer.version) {
      if (typeof manifest?.version === "string" && releasePattern.test(manifest.version))
        throw new UpdateReleaseUnavailable();
      throw new Error("Invalid installer manifest release.");
    }
    const digest = manifest?.[(io.platform ?? process.platform) === "darwin" ? `darwin-${arch}` : arch];
    if (typeof digest !== "string" || !digestPattern.test(digest)) throw new Error("Invalid host artifact pin.");
    if (installed.binarySha256 === digest && installed.pendingBinarySha256 === undefined) return { digest };
    const artifact = await fetchUpgradeFile(io, `${origin}/api/runtime/artifacts/${digest}`, !!offer);
    await offer?.beforeVerify();
    const bytes = new Uint8Array(await artifact.arrayBuffer());
    if (sha256(bytes) !== digest) throw new Error("Host artifact SHA-256 mismatch.");
    return { digest, bytes };
  } catch (error) {
    if (error instanceof UpdateReleaseUnavailable) throw error;
    const reason =
      error instanceof Error && error.constructor === Error
        ? error.message
        : "Could not read the host upgrade download.";
    throw new Error(`${reason} Check the server and retry: ${retry}`);
  }
}

async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function atomicReplace(path: string, bytes: Uint8Array, mode: number, temporaryDirectory = dirname(path)) {
  const temporary = join(temporaryDirectory, `.armada-host-upgrade-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", mode);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
const autoUpdateCooldown = 60 * 60_000;
function isNewerRelease(target: unknown, current: string) {
  if (typeof target !== "string" || !releasePattern.test(target) || !releasePattern.test(current)) return false;
  const [major = 0, minor = 0, patch = 0] = target.split(".").map(Number);
  const [a = 0, b = 0, c = 0] = current.split(".").map(Number);
  return (major - a || minor - b || patch - c) > 0;
}

function updatePaths(home: string, instance?: string, platform: NodeJS.Platform = process.platform) {
  const { binary, unit } = paths(home, instance, platform);
  const directory = stateDirectory(home, instance);
  return {
    binary,
    unit,
    directory,
    previous: `${binary}.previous`,
    hook: join(`${unit}.d`, "armada-update.conf"),
    marker: join(directory, "managed.json"),
  };
}

const managedFiles = { ownedFile, atomicReplace, mkdir, syncDirectory, readManagedInstallation, safeAncestors };
type UpdateIo = UpgradeServiceIo & { now(): number; version: string; files?: typeof managedFiles };

export function createManagedUpdater(
  directory: string,
  recovering = false,
  executable = process.execPath,
  io: UpdateIo = { ...localService(), fetch: globalThis.fetch, now: Date.now, version: VERSION },
) {
  const files = io.files ?? managedFiles;
  const leaf = directory.split("/").at(-1) ?? "";
  const instance = /^armada-docker-host@([a-f0-9]{64})$/.exec(leaf)?.[1];
  const p = updatePaths(io.home, instance);
  if (process.platform !== "linux" || directory !== p.directory || executable !== (recovering ? p.previous : p.binary))
    return;
  const expectedHook = `[Service]\nType=notify\nNotifyAccess=all\nTimeoutStartSec=120\nExecStartPre=${quoted(p.previous)} recover-update --state-dir ${quoted(directory)}\n`;
  const readBinary = (path: string) => files.ownedFile(path, io.home, true);
  const readMarker = (state: State) => files.readManagedInstallation(state, io.home, instance);
  const save = (marker: ManagedInstallation) =>
    files.atomicReplace(p.marker, Buffer.from(JSON.stringify(marker)), 0o600, dirname(directory));
  const systemd = (...args: string[]) => io.service(["systemctl", "--user", ...args]);
  let lastAttempt: ManagedInstallation["update"];
  const unit = serviceName(instance);
  const deferred = (target: string) =>
    lastAttempt && (lastAttempt.attempts.includes(target) || io.now() - lastAttempt.at < autoUpdateCooldown);
  let staged: { bytes: Uint8Array; digest: string; marker: ManagedInstallation } | undefined;
  return {
    result() {
      if (lastAttempt?.status === "updated" || lastAttempt?.status === "failed") {
        const { version, status, at, detail } = lastAttempt;
        return `${version};${status};${at}${detail ? `;${detail}` : ""}`;
      }
    },
    async checkStartup(state: State, healthy: () => Promise<void>) {
      const marker = await readMarker(state).catch(() => undefined);
      if (!marker) return;
      lastAttempt = marker.update;
      if (marker.update?.status === "pending") throw new Error("Docker host update requires systemd recovery.");
      if (marker.update?.status !== "starting") return;
      if (
        marker.update.version !== io.version ||
        !marker.pendingBinarySha256 ||
        sha256(await readBinary(p.binary)) !== marker.pendingBinarySha256
      )
        throw new Error("Pending Docker host update does not match the active binary.");
      await healthy();
      const updated = { ...marker.update, status: "updated" as const, at: io.now() };
      const { pendingBinarySha256, ...stable } = marker;
      await save({ ...stable, binarySha256: pendingBinarySha256, update: updated });
      lastAttempt = updated;
    },
    async stage(state: State, target: string | undefined) {
      if (!target || !isNewerRelease(target, io.version) || deferred(target)) return false;
      const loaded = await readMarker(state).catch(() => undefined);
      if (!loaded || loaded.pendingBinarySha256) return false;
      lastAttempt = loaded.update;
      if (deferred(target)) return false;
      const show = await systemd(
        "show",
        unit,
        "--all",
        "--property=MainPID,FragmentPath,DropInPaths,NeedDaemonReload,Restart",
      ).catch(() => undefined);

      if (typeof show !== "string") return false;
      const properties = new Map(
        show.split("\n").map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
      );
      const dropIns = properties.get("DropInPaths");
      if (
        properties.get("MainPID") !== String(process.pid) ||
        properties.get("FragmentPath") !== p.unit ||
        properties.get("NeedDaemonReload") !== "no" ||
        properties.get("Restart") !== "on-failure" ||
        (dropIns !== "" && dropIns !== p.hook)
      )
        return false;
      const notifier = await io.service(["systemd-notify", "--version"]).catch(() => undefined);
      if (typeof notifier !== "string" || Number(/^systemd (\d+) /.exec(notifier)?.[1] ?? 0) < 246) return false;
      const update = {
        attempts: [...(loaded.update?.attempts ?? []), target],
        version: target,
        at: io.now(),
        status: "failed" as const,
      };
      const marker = { ...loaded, update };
      const artifact = await pinnedUpgrade(io, state.server, marker, "inspect the installer release", {
        version: target,
        async beforeVerify() {
          await save(marker);
          lastAttempt = update;
        },
      }).catch(async (error: unknown) => {
        if (error instanceof UpdateReleaseUnavailable) return undefined;
        const failed = { ...update, detail: "download_failed" as const };
        await save({ ...marker, update: failed });
        lastAttempt = failed;
        throw error;
      });
      if (!artifact?.bytes) return false;
      staged = { bytes: artifact.bytes, digest: artifact.digest, marker };
      return true;
    },
    async swap() {
      if (!staged) return false;
      const { bytes, digest, marker } = staged;
      if (!marker.update) throw new Error("Missing Docker host update attempt.");
      const previous = await readBinary(p.binary);
      if (sha256(previous) !== marker.binarySha256) throw new Error("Active Docker host binary changed.");
      await files.atomicReplace(p.previous, previous, 0o700);
      await files.mkdir(dirname(p.hook), { mode: 0o700, recursive: true });
      await files.safeAncestors(p.hook, io.home);
      await files.atomicReplace(p.hook, Buffer.from(expectedHook), 0o600);
      await files.syncDirectory(dirname(p.unit));
      await systemd("daemon-reload");
      if ((await systemd("show", unit, "--property=DropInPaths", "--value")) !== p.hook)
        throw new Error("Systemd did not load the Docker host update hook.");
      await save({
        ...marker,
        pendingBinarySha256: digest,
        update: { ...marker.update, status: "pending" },
      });
      await files.atomicReplace(p.binary, bytes, 0o700);
      return true;
    },
    async beforeStart(state: State) {
      const marker = await readMarker(state);
      const { update, pendingBinarySha256, ...stable } = marker;
      if (!update || !pendingBinarySha256 || update.status === "failed" || update.status === "updated") return;
      const active = sha256(await readBinary(p.binary));
      if (active === pendingBinarySha256 && update.status === "pending") {
        await save({ ...marker, update: { ...update, status: "starting" } });
        return;
      }
      if (active !== stable.binarySha256) {
        const previous = await readBinary(p.previous);
        if (sha256(previous) !== stable.binarySha256)
          throw new Error("Previous Docker host binary failed verification.");
        await files.atomicReplace(p.binary, previous, 0o700);
      }
      await save({ ...stable, update: { ...update, status: "failed", at: io.now(), detail: "startup_failed" } });
    },
  };
}

export async function notifyServiceReady(required = false) {
  if (process.env.NOTIFY_SOCKET) await command(["systemd-notify", "--ready"]);
  else if (required) throw new Error("Updated Docker host must start within its systemd user service.");
}

export async function upgradeService(
  store: Pick<Store, "load"> & { lock(): Promise<() => Promise<void>> },
  server: string,
  io: UpgradeServiceIo = { ...localService(), fetch: globalThis.fetch },
  instance?: string,
) {
  const origin = serverOrigin(server);
  const initial = await store.load();
  if (origin !== initial.server)
    throw new Error("Upgrade server does not match the registered host; registration preserved.");
  const initialMarker = await validateInstallation(initial, io.home, instance, io.platform);
  if (initialMarker.update?.status === "pending" || initialMarker.update?.status === "starting")
    throw new Error("Docker host self-update is pending; let its service reconcile first.");
  const p = userService(io, instance);
  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const serverArg = shellQuote(origin);
  const retry =
    process.execPath === p.binary
      ? `${shellQuote(p.binary)} upgrade --server ${serverArg}${instance ? ` --instance ${instance}` : ""}`
      : "run a fresh installer command from armada host add or the dashboard";
  const { bytes, digest } = await pinnedUpgrade(io, origin, initialMarker, retry);
  const verifyInstalled = async () => {
    if (sha256(await ownedFile(p.binary, io.home, true)) !== digest)
      throw new Error(`Installed Docker host SHA-256 differs from the server pin. Retry: ${retry}`);
  };
  if (!bytes) {
    await p.start();
    await verifyInstalled();
    return false;
  }
  try {
    await p.stop();
    const unlock = await store.lock();
    try {
      const state = await store.load();
      if (state.server !== origin || state.installationId !== initial.installationId || state.hostId !== initial.hostId)
        throw new Error("Installation identity changed; registration preserved.");
      const marker = await validateInstallation(state, io.home, instance, io.platform);
      if (marker.update?.status === "pending" || marker.update?.status === "starting")
        throw new Error("Docker host self-update is pending; let its service reconcile first.");
      if (marker.update) {
        const { hook } = updatePaths(io.home, instance, io.platform);
        try {
          await ownedFile(hook, io.home);
          await unlink(hook);
          await syncDirectory(dirname(hook));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await p.reload();
      }
      const directory = stateDirectory(io.home, instance);
      const markerFile = join(directory, "managed.json");
      const currentDigest = sha256(await ownedFile(p.binary, io.home, true));
      const { pendingBinarySha256: _pending, ...saved } = marker;
      const stable = { ...saved, binarySha256: currentDigest };
      await atomicReplace(
        markerFile,
        Buffer.from(JSON.stringify({ ...stable, pendingBinarySha256: digest })),
        0o600,
        dirname(directory),
      );
      await atomicReplace(p.binary, bytes, 0o700);
      await verifyInstalled();
      await atomicReplace(
        markerFile,
        Buffer.from(JSON.stringify({ ...stable, binarySha256: digest })),
        0o600,
        dirname(directory),
      );
    } finally {
      await unlock();
    }
  } finally {
    await p.start();
  }
  await verifyInstalled();
  return true;
}

type RemovalIo = ServiceIo & {
  inventory?: InventoryIo;
  files?: { rename(from: string, to: string): Promise<void>; unlink(path: string): Promise<void> };
};

class InstallationUnavailable extends Error {
  constructor(message = "Cannot safely restore the Docker host. Inspect the installation before retrying.") {
    super(message);
  }
}

export async function removeDrainedInstallation(
  store: Pick<Awaited<ReturnType<typeof fileStore>>, "load" | "lock" | "assertLock">,
  drained: State,
  instance?: string,
  io: RemovalIo = localService(),
) {
  const serviceError = "User service command failed during Docker host uninstall.";
  const run = (args: string[]) => runPreflight(io.service, args, serviceError);
  const service = userService({ ...io, service: run }, instance);
  async function verifyIdentity() {
    const state = await store.load();
    if (
      state.server !== drained.server ||
      state.installationId !== drained.installationId ||
      state.hostId !== drained.hostId ||
      state.hostToken !== drained.hostToken
    )
      throw new Error("Installation identity changed; registration preserved.");
  }
  async function verifyRegistration() {
    await verifyIdentity();
    await validateInstallation(drained, io.home, instance, io.platform);
  }
  async function checkInventory() {
    if (!(await inventory(drained, io.inventory)).empty)
      throw new Error("Host resources remain after drain; preserve registration files and inspect through Armada.");
  }

  await verifyRegistration();
  const startup = await removalStartup(io, instance);
  await checkInventory();
  const active = await service.active();
  const enabled = "enabled" in service ? await service.enabled() : undefined;
  await startup.verify();
  let disableAttempted = false;
  try {
    if (active) await service.stop();
    const unlock = await store.lock();
    try {
      await verifyRegistration();
      await checkInventory();
      await startup.verify();
      await store.assertLock();
      disableAttempted = true;
      await service.disable();
      await verifyRegistration();
      await startup.verify();
      await store.assertLock();
      await removeInstallation(instance, io, startup, async () => {
        await verifyIdentity();
        await store.assertLock();
      });
    } finally {
      await unlock();
    }
  } catch (error) {
    if (error instanceof InstallationUnavailable || (!active && !disableAttempted)) throw error;
    async function verifyRestart() {
      await verifyRegistration();
      await startup.verify("restart");
    }
    if ("enable" in service) {
      let failed = false;
      const attempt = async (action: () => Promise<void>) => {
        await verifyRestart();
        try {
          await action();
        } catch {
          failed = true;
        }
      };
      if (disableAttempted) {
        await attempt(service.reload);
        if (enabled !== "disabled") await attempt(() => service.enable(enabled === "enabled-runtime"));
      }
      if (active) await attempt(service.start);
      if (failed) throw new Error(serviceError);
    } else if (active) {
      const recovery = userService(
        {
          ...io,
          async service(args) {
            await verifyRestart();
            return run(args);
          },
        },
        instance,
      );
      if (disableAttempted) await recovery.install();
      else await recovery.start();
    }
    throw error;
  }
}

async function removalTarget(path: string, kind: "private" | "directory" | "binary" = "private", created?: FileHandle) {
  const original = created ? await created.stat() : await lstat(path);
  const directory = kind === "directory";
  if (
    original.uid !== process.getuid?.() ||
    (original.mode & 0o022) !== 0 ||
    (kind === "private" && (original.mode & 0o777) !== 0o600) ||
    (kind === "binary" && (original.mode & 0o100) === 0) ||
    (directory ? !original.isDirectory() : !original.isFile() || original.nlink !== 1)
  )
    throw new Error("Unverified installation path. Inspect before uninstalling.");
  return async (current = path) => {
    const info = await lstat(current);
    if (
      info.dev !== original.dev ||
      info.ino !== original.ino ||
      info.uid !== original.uid ||
      info.mode !== original.mode ||
      (!directory &&
        (info.nlink !== 1 ||
          info.size !== original.size ||
          info.mtimeMs !== original.mtimeMs ||
          (current === path && info.ctimeMs !== original.ctimeMs)))
    )
      throw new Error("Installation changed during uninstall.");
  };
}

async function occupied(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function requireVacant(path: string) {
  if (await occupied(path)) throw new InstallationUnavailable();
}

async function observeMove(from: string, to: string, verify: (path: string) => Promise<void>) {
  const moved = !(await occupied(from));
  if (!moved) await requireVacant(to);
  await verify(moved ? to : from);
  return moved;
}

async function removalStartup(io: RemovalIo, instance?: string) {
  const p = paths(io.home, instance, io.platform);
  const sameBinDirectory = await removalTarget(dirname(p.binary), "directory");
  const sameBinary = await removalTarget(p.binary, "binary");
  let activeBinary = sameBinary;
  async function restoreBinary(retired: string) {
    await safeAncestors(p.binary, io.home);
    await sameBinDirectory();
    await sameBinary(retired);
    await copyFile(retired, p.binary, constants.COPYFILE_EXCL);
    activeBinary = await removalTarget(p.binary, "binary");
  }
  const { hook, previous } = updatePaths(io.home, instance, io.platform);
  const extra = p.logs ?? previous;
  const sameExtra = (await occupied(extra)) ? await removalTarget(extra, p.logs ? "directory" : "binary") : undefined;
  const previousDigest = sameExtra && !p.logs ? sha256(await ownedFile(previous, io.home, true)) : undefined;
  async function startupFile(path: string) {
    const sameParent = await removalTarget(dirname(path), "directory");
    let sameFile = await removalTarget(path);
    const bytes = await ownedFile(path, io.home);
    async function checkDestination() {
      await safeAncestors(path, io.home);
      await sameParent();
      await requireVacant(path);
    }
    return {
      path,
      checkDestination,
      async check() {
        await sameParent();
        await sameFile();
        if (!(await ownedFile(path, io.home)).equals(bytes)) throw new InstallationUnavailable();
      },
      async restore() {
        await checkDestination();
        const file = await open(path, "wx", 0o600);
        try {
          await file.writeFile(bytes);
          sameFile = await removalTarget(path, "private", file);
        } finally {
          await file.close();
        }
      },
    };
  }
  const files = [await startupFile(p.unit)];
  const hasHook = await occupied(hook);
  if (hasHook) files.unshift(await startupFile(hook));
  async function checkDependencies() {
    await sameBinDirectory();
    if (!hasHook) await requireVacant(hook);
    if (sameExtra) await sameExtra();
    else await requireVacant(extra);
  }
  async function verify(phase: "removal" | "restart" = "removal") {
    try {
      await activeBinary();
      await checkDependencies();
      for (const file of files) await file.check();
      if (phase === "restart" && !p.logs) {
        if (hasHook && !sameExtra) throw new InstallationUnavailable();
        if (previousDigest && sha256(await ownedFile(previous, io.home, true)) !== previousDigest)
          throw new InstallationUnavailable();
      }
    } catch {
      throw new InstallationUnavailable();
    }
  }
  return { files, verify, checkDependencies, sameBinary, restoreBinary, extra, sameExtra };
}

async function removeInstallation(
  instance: string | undefined,
  io: RemovalIo,
  startup: Awaited<ReturnType<typeof removalStartup>>,
  assertOwner: () => Promise<void>,
) {
  const files = io.files ?? { rename, unlink };
  const p = userService(io, instance);
  const directory = stateDirectory(io.home, instance);
  const retired = `${directory}.uninstall-${randomUUID()}`;
  const binary = `${p.binary}.uninstall-${randomUUID()}`;
  const sameDirectory = await removalTarget(directory, "directory");
  const locks = (await readdir(directory)).filter(
    (entry) =>
      (p.platform === "darwin" && entry === "daemon.lock") ||
      /^daemon-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.lock$/.test(entry),
  );
  const privateFiles = await Promise.all(
    [...locks, "state.json", "managed.json"].map(async (name) => ({
      name,
      check: await removalTarget(join(directory, name)),
    })),
  );
  async function checkRegistration(path: string) {
    await sameDirectory(path);
    for (const { name, check } of privateFiles) await check(join(path, name));
  }
  const { sameBinary, extra, sameExtra } = startup;
  const removed: typeof startup.files = [];
  async function checkStartupPaths() {
    await startup.checkDependencies();
    for (const file of startup.files) {
      if (removed.includes(file)) await file.checkDestination();
      else await file.check();
    }
  }
  try {
    await assertOwner();
    for (const file of startup.files) {
      await file.check();
      try {
        await files.unlink(file.path);
      } catch {
        if (!(await occupied(file.path))) removed.push(file);
        throw new InstallationUnavailable();
      }
      removed.push(file);
    }
    await p.reload();
    await checkStartupPaths();
    await assertOwner();
    for (const cache of CACHE_DIRECTORIES) await rm(join(directory, cache), { recursive: true, force: true });
    await assertOwner();
    await requireVacant(binary);
    await sameBinary();
    await files.rename(p.binary, binary);
    await assertOwner();
    await requireVacant(retired);
    await checkRegistration(directory);
    await files.rename(directory, retired);
    await checkRegistration(retired);
    await checkStartupPaths();
    await sameBinary(binary);
    await files.unlink(binary);
  } catch {
    let binaryMoved: boolean;
    try {
      binaryMoved = await observeMove(p.binary, binary, sameBinary);
      const directoryMoved = await observeMove(directory, retired, checkRegistration);
      await checkStartupPaths();
      if (directoryMoved) {
        await safeAncestors(directory, io.home);
        await checkRegistration(retired);
        await mkdir(directory, { mode: 0o700 });
        try {
          await files.rename(retired, directory);
        } catch {
          await requireVacant(retired);
        }
        await checkStartupPaths();
      }
      await checkRegistration(directory);
      if (binaryMoved) await startup.restoreBinary(binary);
      for (const file of removed) await file.restore();
      await startup.verify();
      await assertOwner();
    } catch {
      throw new InstallationUnavailable();
    }
    if (binaryMoved) {
      try {
        await sameBinary(binary);
        await files.unlink(binary);
      } catch {
        throw new Error("Installation restored. A retired Docker host executable remains for inspection.");
      }
    }
    throw new Error("Docker host removal interrupted. Installation restored. Retry uninstall.");
  }
  try {
    await sameDirectory(retired);
    for (const { name, check } of privateFiles) {
      const path = join(retired, name);
      await check(path);
      await files.unlink(path);
    }
    await rmdir(retired);
    if (sameExtra) {
      await sameExtra();
      await rm(extra, { recursive: !!p.logs });
    }
  } catch {
    throw new InstallationUnavailable("Docker host binary removed. Inspect the remaining installation files.");
  }
}

import {
  API_FAILURE_HELP,
  DOCKER_LAUNCH_FAILURE_MESSAGES,
  type DockerHostListResponse,
  type DockerHostSummary,
  launchFailureHelp,
  parseDockerMemory,
  validDockerHostResources,
} from "@armada/core";
import {
  dockerHostReleasePattern,
  isDockerHostUpdatePolicy,
  isDockerHostUpdateResult,
  isDockerHostVersionStatus,
} from "@armada/core/docker-host";
import { relativeAge } from "./relative-time.ts";
import type { ResourceState } from "./resource-list.ts";

/**
 * The Hosts page (#1380): an organization's owned Docker hosts. Pure logic only; the server calls live in
 * `lib/data/docker-hosts.ts` and `app/actions/docker-hosts.ts`.
 *
 * The routes and their DTOs are the server's (#1165, `@armada/core`). Without `ARMADA_DOCKER_HOSTS=1` the server
 * does not mount them: the list answers 404, which the dashboard reads as "Docker is not enabled here", so the Hosts
 * entry and page stay hidden. Answers are still parsed strictly: the types say what the server promises, not what
 * arrived.
 */
export const DOCKER_HOST_ROUTES = {
  list: "docker/hosts/list",
  registerToken: "docker/hosts/register-token",
  revoke: "docker/hosts/revoke",
  limits: "docker/hosts/limits",
  retention: "docker/hosts/retention",
  updatePolicy: "docker/hosts/update-policy",
  updateNow: "docker/hosts/update-now",
} as const;

export const HOSTS_PATH = "/providers/cloud";

/** A parsed host: the daemon version is narrowed to a non-empty string or null (unknown). */
export type DockerHost = Omit<DockerHostSummary, "version"> & { version: string | null };
export type DockerHostState = DockerHost["state"];

/** `skipped`: hosts the server listed that do not match the contract, left out of the list (#1398). */
export type DockerHostList = Omit<DockerHostListResponse, "hosts"> & { hosts: DockerHost[]; skipped: number };

const STATES: readonly DockerHostState[] = ["pending", "online", "offline", "draining", "revoked"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const optionalDate = (value: unknown): value is string | null => value === null || isDate(value);

function parseHost(value: unknown): DockerHost | null {
  if (!isRecord(value)) return null;
  const { id, name, state, createdAt, lastSeenAt, revokedAt, sandboxes, version, versionStatus } = value;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    !(name === null || (typeof name === "string" && name.trim() !== "")) ||
    !STATES.includes(state as DockerHostState) ||
    !isDate(createdAt) ||
    !optionalDate(lastSeenAt) ||
    !optionalDate(revokedAt) ||
    (state === "revoked") !== (revokedAt !== null) ||
    typeof sandboxes !== "number" ||
    !Number.isInteger(sandboxes) ||
    sandboxes < 0 ||
    (value.retentionSeconds !== undefined &&
      value.retentionSeconds !== null &&
      (!Number.isInteger(value.retentionSeconds) ||
        Number(value.retentionSeconds) < 0 ||
        Number(value.retentionSeconds) > 31536000)) ||
    (value.nextCleanupAt !== undefined && !optionalDate(value.nextCleanupAt)) ||
    (value.retentionOverrideSeconds !== undefined &&
      value.retentionOverrideSeconds !== null &&
      (!Number.isInteger(value.retentionOverrideSeconds) ||
        Number(value.retentionOverrideSeconds) < 0 ||
        Number(value.retentionOverrideSeconds) > 31536000)) ||
    (value.stoppedSandboxBytes !== undefined &&
      value.stoppedSandboxBytes !== null &&
      (!Number.isSafeInteger(value.stoppedSandboxBytes) || Number(value.stoppedSandboxBytes) < 0)) ||
    (value.diskFreeBytes !== undefined &&
      value.diskFreeBytes !== null &&
      (!Number.isSafeInteger(value.diskFreeBytes) || Number(value.diskFreeBytes) < 0)) ||
    (value.canManageLimits !== undefined && typeof value.canManageLimits !== "boolean") ||
    (value.protocol !== null && (!Number.isSafeInteger(value.protocol) || Number(value.protocol) < 0)) ||
    typeof value.upgradeRequired !== "boolean" ||
    (versionStatus !== undefined && !isDockerHostVersionStatus(versionStatus)) ||
    (value.limitsSupported !== undefined && typeof value.limitsSupported !== "boolean") ||
    (value.running !== undefined && (!Number.isSafeInteger(value.running) || Number(value.running) < 0)) ||
    (value.resources !== undefined && value.resources !== null && !validDockerHostResources(value.resources))
  )
    return null;
  const { updatePolicy, pinnedVersion, updateRequested, lastUpdateResult } = value;
  if (
    (updatePolicy !== undefined && !isDockerHostUpdatePolicy(updatePolicy)) ||
    (updatePolicy === "pinned"
      ? typeof pinnedVersion !== "string" || !dockerHostReleasePattern.test(pinnedVersion)
      : pinnedVersion != null) ||
    (updateRequested !== undefined && typeof updateRequested !== "boolean") ||
    (lastUpdateResult != null && !isDockerHostUpdateResult(lastUpdateResult))
  )
    return null;
  return {
    id,
    ...(updatePolicy === undefined ? {} : { updatePolicy }),
    ...(typeof pinnedVersion === "string" ? { pinnedVersion } : {}),
    ...(updateRequested === undefined ? {} : { updateRequested }),
    ...(lastUpdateResult === undefined ? {} : { lastUpdateResult }),
    name: name === null ? null : name.trim(),
    state: state as DockerHostState,
    createdAt,
    lastSeenAt,
    revokedAt,
    sandboxes,
    ...(value.retentionSeconds === undefined ? {} : { retentionSeconds: value.retentionSeconds as number | null }),
    ...(value.retentionOverrideSeconds === undefined
      ? {}
      : { retentionOverrideSeconds: value.retentionOverrideSeconds as number | null }),
    ...(value.nextCleanupAt === undefined ? {} : { nextCleanupAt: value.nextCleanupAt as string | null }),
    ...(value.stoppedSandboxBytes === undefined
      ? {}
      : { stoppedSandboxBytes: value.stoppedSandboxBytes as number | null }),
    ...(value.diskFreeBytes === undefined ? {} : { diskFreeBytes: value.diskFreeBytes as number | null }),
    ...(value.canManageLimits === undefined ? {} : { canManageLimits: value.canManageLimits as boolean }),
    protocol: value.protocol as number | null,
    upgradeRequired: value.upgradeRequired,
    ...(versionStatus === undefined ? {} : { versionStatus }),
    ...(value.limitsSupported === undefined ? {} : { limitsSupported: value.limitsSupported as boolean }),
    ...(value.running === undefined ? {} : { running: value.running as number }),
    ...(value.resources === undefined
      ? {}
      : { resources: value.resources as Exclude<DockerHost["resources"], undefined> }),
    version: typeof version === "string" && version.trim() !== "" ? version.trim() : null,
  };
}

/**
 * The list answer, or null when its envelope is not the expected shape or a host id repeats. A host that does not
 * match the contract is left out and counted in `skipped`, so one unexpected host never hides the others (#1398).
 */
export function parseDockerHostList(value: unknown): DockerHostList | null {
  if (!isRecord(value) || typeof value.placement !== "boolean" || !Array.isArray(value.hosts)) return null;
  const list = value.hosts.map(parseHost).filter((host): host is DockerHost => host !== null);
  if (new Set(list.map((host) => host.id)).size !== list.length) return null;
  return {
    placement: value.placement,
    ...(typeof value.serverVersion === "string" ? { serverVersion: value.serverVersion } : {}),
    ...(typeof value.targetVersion === "string" ? { targetVersion: value.targetVersion } : {}),
    ...(typeof value.minimumVersion === "string" ? { minimumVersion: value.minimumVersion } : {}),
    hosts: list,
    skipped: value.hosts.length - list.length,
  };
}

/**
 * What `register-token` answers (#1453, #1471): the single shell line to paste on the machine, with its one-use
 * token inside, and when it stops working. The command is shown once and kept nowhere: not in storage, a URL or a
 * log. Any token field the server also sends is dropped here, so the dialog never holds it on its own.
 */
export type HostRegistration = { hostId: string; command: string; expiresAt: string };

/** Longest command accepted: one line, far longer than the installer's. */
const COMMAND_MAX = 2048;

export function parseHostRegistration(value: unknown): HostRegistration | null {
  if (!isRecord(value)) return null;
  const { hostId, command, expiresAt } = value;
  if (typeof hostId !== "string" || !UUID.test(hostId)) return null;
  if (typeof command !== "string" || command.trim() === "" || command.length > COMMAND_MAX) return null;
  // One line: what is copied is exactly what is shown and runs as a single command.
  if (/[\r\n]/.test(command)) return null;
  if (!isDate(expiresAt)) return null;
  return { hostId, command: command.trim(), expiresAt };
}

/** Longest optional host name the dialog sends. */
export const HOST_NAME_MAX = 64;

/** The optional name from the dialog: trimmed, null when blank, an error when too long. */
export function hostNameInput(raw: string): { ok: true; name: string | null } | { ok: false; error: string } {
  const name = raw.trim();
  if (name === "") return { ok: true, name: null };
  if (name.length > HOST_NAME_MAX) return { ok: false, error: `A host name is at most ${HOST_NAME_MAX} characters.` };
  return { ok: true, name };
}

/** Time left before the command expires as `m:ss`, or null once it has. */
export function expiryCountdown(expiresAt: string, now: number): string | null {
  const left = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  if (!(left > 0)) return null;
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/**
 * The router reports an unmounted route as `unknown_route`. The host list also treats uncoded 404 or 405 replies
 * as a server with Docker hosts disabled.
 */
export function isRouteAbsent(error: { status: number | undefined; code: string | undefined }): boolean {
  return (
    (error.status === 404 && error.code === "unknown_route") ||
    ((error.status === 404 || error.status === 405) && error.code === undefined)
  );
}

/** How long a registration token works (the server's `registration_expires_at`). */
const REGISTRATION_TTL_MS = 5 * 60_000;

/** The first block of a host ID, which is what the page shows until hosts have names. */
function shortHostId(id: string): string {
  return id.slice(0, 8);
}

export function hostName(host: Pick<DockerHost, "id" | "name">): string {
  return host.name ?? "Unnamed host";
}

/** Why a host cannot take a snapshot build now, in the dialog's words; null when it can. */
export function hostBuildBlocker(host: Pick<DockerHost, "state">): string | null {
  if (host.state === "online") return null;
  if (host.state === "draining")
    return "This Docker host is draining for uninstall. Finish or retry the uninstall on the machine before building.";
  return "Bring this Docker host online to build.";
}

/** A host's state in the page's words and where it sorts: an offline host needs a look first. */
export function hostState(host: DockerHost, now: number): ResourceState & { detail: string } {
  const seen = host.lastSeenAt ? relativeAge(host.lastSeenAt, now) : null;
  switch (host.state) {
    case "online":
      return {
        bucket: "ready",
        tone: "success",
        label: "Online",
        detail: seen ? `Checked in ${seen}.` : "Checked in.",
      };
    case "offline":
      return {
        bucket: "action",
        tone: "warning",
        label: "Offline",
        detail: `${seen ? `Last seen ${seen}. ` : ""}Check that the machine is on and Docker is running.`,
      };
    case "draining":
      return {
        bucket: "action",
        tone: "warning",
        label: "Draining",
        detail:
          "An uninstall is in progress, so this Docker host takes no new work. Finish or retry the uninstall on the machine; it takes new work again only after the uninstall completes.",
      };
    case "pending":
      if (now - Date.parse(host.createdAt) > REGISTRATION_TTL_MS)
        return {
          bucket: "action",
          tone: "warning",
          label: "Registration expired",
          detail:
            "Its registration command expired before the Docker host checked in. Unlink this entry and add the Docker host again.",
        };
      return {
        bucket: "action",
        tone: "info",
        label: "Waiting for check-in",
        detail: "Registered here, not yet checked in from the machine.",
      };
    case "revoked":
      return {
        bucket: "rest",
        tone: "neutral",
        label: "Unlinked",
        detail: "Unlinked: this Docker host can take no new work.",
      };
  }
}

export function sandboxCount(count: number): string {
  if (count === 0) return "No sandboxes";
  return count === 1 ? "1 sandbox" : `${count} sandboxes`;
}

/** The name of the host the dialog registered once it has connected from the machine, else null. */
export function connectedHostName(list: DockerHostList, hostId: string): string | null {
  const host = list.hosts.find((candidate) => candidate.id === hostId);
  if (!host || host.state === "pending" || host.state === "revoked") return null;
  return hostName(host);
}

export function hostVersionWarning(host: Pick<DockerHost, "version" | "versionStatus">) {
  if (host.versionStatus === "outdated") return "Outdated daemon";
  if (host.versionStatus === "ahead") return "Daemon newer than target";
  if (host.versionStatus === "unknown" && host.version) return "Unrecognized daemon version";
  return null;
}

/** What revoking a host does, said before it happens. */
export function revokeWarning(sandboxes: number): string {
  const base =
    "Only admins can unlink a Docker host. This cannot be undone. Nothing is removed from the machine; to add it again later, run the uninstall command there first.";
  if (sandboxes === 0) return `${base} Queued launches fail at once and stop holding a capacity slot.`;
  const count = sandboxCount(sandboxes).toLowerCase();
  return `${base} Its ${count} ${sandboxes === 1 ? "stays" : "stay"} on the machine: launches and resumes that have not started fail at once, and an organization admin can still request stop or delete so the host cleans them up.`;
}

/** A Docker sandbox's host in its page's details: the host's name when the list has it, else its short id (#1526). */
export function sandboxHostLabel(list: DockerHostList | null, hostId: string | null): string {
  if (!hostId) return "Unknown";
  const host = list?.hosts.find((candidate) => candidate.id === hostId);
  return host ? hostName(host) : `Host ${shortHostId(hostId)}`;
}

/** Blank fields preserve existing overrides; automatic resets all of them. */
export function dockerHostLimitsInput(
  data: FormData,
):
  | { ok: true; patch: { auto: true } | { cpus?: number; memoryBytes?: number; maxSandboxes?: number } }
  | { ok: false; error: string } {
  if (data.get("mode") === "auto") return { ok: true, patch: { auto: true } };
  const patch: { cpus?: number; memoryBytes?: number; maxSandboxes?: number } = {};
  for (const field of ["cpus", "maxSandboxes"] as const) {
    const raw = String(data.get(field) ?? "").trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || (field === "maxSandboxes" && !Number.isSafeInteger(value)))
      return {
        ok: false,
        error: field === "cpus" ? "Enter a positive CPU count." : "Enter a positive whole sandbox count.",
      };
    patch[field] = value;
  }
  const memory = String(data.get("memory") ?? "").trim();
  if (memory) {
    try {
      patch.memoryBytes = parseDockerMemory(memory);
    } catch {
      return { ok: false, error: "Enter memory in bytes or with a unit, such as 4g or 512m." };
    }
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: "Enter a limit to change, or choose Use automatic." };
  return { ok: true, patch };
}

/** Host action guidance, without provider/API diagnostics; launch admission policy stays in the action. */
export function dockerHostActionFailure(
  status: number | undefined,
  action: "register" | "revoke" | "limits" | "launch",
  code?: string,
  message?: string,
): string {
  if (code === "account_low_quota") {
    return (
      launchFailureHelp(code, undefined, message?.trim() ? message : undefined) ??
      "The selected model account has 10% or less quota remaining."
    );
  }
  if (action === "launch") {
    if (status === 422 && code === "borrowed_credit_unsupported") return API_FAILURE_HELP[code];
    if (code === "disk_full" || (code === "conflict" && message === DOCKER_LAUNCH_FAILURE_MESSAGES.disk))
      return DOCKER_LAUNCH_FAILURE_MESSAGES.disk;
    if (code === "host_full" || code === "docker_host_upgrade_required") {
      return launchFailureHelp(code) ?? "Check the host and try again.";
    }
  }
  // A draining host is a state refusal, not a permission failure: name the uninstall to finish or retry.
  if (code === "host_draining")
    return "This host is draining for uninstall. Finish or retry the uninstall on the machine; it takes new work again only after the uninstall completes.";
  if (status === 401) return "This session cannot manage Hosts. Sign in again, then reload Hosts.";
  if (status === 403)
    return action === "limits"
      ? "Only the host owner can change its limits. Reload Hosts to check your access."
      : "You no longer have permission for this host action. Ask an organization admin for help.";
  if (status === 404)
    return action === "register"
      ? "Host setup is not available here. Ask an Armada administrator to check server setup, then reload Hosts."
      : action === "launch"
        ? "This launch setup is no longer available. Reload Hosts and choose an available host and model account."
        : "This host is no longer available. Reload Hosts to check its current state.";
  if (status === 400) return "The host settings were not accepted. Check the form before trying again.";
  if (action === "register")
    return "Host setup could not be confirmed. Reload Hosts and check Unfinished setup before adding the machine again.";
  if (action === "launch")
    return "The server could not complete this launch. Reload Hosts and check the host's capacity and model account before trying again. Refresh any selected variables or secrets.";
  return "The host change could not be confirmed. Reload Hosts to check its current state before trying again.";
}

export function formatRetentionDuration(seconds: number) {
  if (seconds === 0) return "0 seconds (next sweep)";
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const secs = seconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (secs > 0) parts.push(`${secs}s`);
  return parts.join(" ");
}

export const RETENTION_UNITS = { days: 86_400, hours: 3_600, minutes: 60, seconds: 1 } as const;

export function dockerRetentionInput(data: FormData) {
  const duration = data.get("retentionDuration");
  const unit = data.get("retentionUnit");
  if (
    typeof duration !== "string" ||
    !/^[0-9]+$/.test(duration) ||
    typeof unit !== "string" ||
    !Object.hasOwn(RETENTION_UNITS, unit)
  )
    return null;
  const seconds = Number(duration) * RETENTION_UNITS[unit as keyof typeof RETENTION_UNITS];
  return seconds <= 31_536_000 ? seconds : null;
}

export function dockerHostHeadroom(host: DockerHost) {
  const machine = host.resources?.machine;
  const floor = 10_000_000_000;
  const disk = host.diskFreeBytes == null ? null : host.diskFreeBytes - floor;
  return {
    compute:
      machine?.availableCpus == null || machine.availableMemoryBytes == null
        ? null
        : `${machine.availableCpus.toFixed(2)} CPUs · ${(machine.availableMemoryBytes / 1024 ** 3).toFixed(2)} GiB RAM`,
    disk:
      disk === null
        ? null
        : `${(Math.abs(disk) / 1e9).toFixed(2)} GB ${disk < 0 ? "below" : "above"} the 10 GB launch floor`,
    belowDiskFloor: disk !== null && disk < 0,
  };
}

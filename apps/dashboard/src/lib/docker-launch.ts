import type {
  DockerLaunchRequest,
  Harness,
  LaunchCapabilityName,
  LaunchProviderCapabilities,
  LaunchProviderOption,
} from "@armada/core";
import {
  API_FAILURE_HELP,
  configFromFlags,
  DOCKER_DEFAULT_IMAGE,
  HARNESSES,
  isSandboxPlacementProvider,
  parseApplicationSecretBindings,
  parseReadableVariableBindings,
} from "@armada/core";
import { capabilities as machineCapabilities } from "@armada/core/machine-capabilities";
import { isUuid } from "./action.ts";
import type { DockerHost } from "./docker-hosts.ts";

/**
 * Launching a sandbox on an owned Docker host (#1380) through the server's contract (#1165, `@armada/core`): the Docker
 * entry of `launch/options`' `providers` (`LaunchProviderOption`), and the normal `sandbox/launch` route with
 * `provider: "docker"` (`DockerLaunchRequest`). A wrong shape disables Docker; an unknown value is ignored.
 */
export const LAUNCH_OPTIONS_ROUTE = "launch/options";

type DockerCapability = LaunchCapabilityName;
export type DockerLaunchOption = Omit<LaunchProviderOption, "id"> & { id: "docker" };

/** How each capability reads in the dialog; exhaustive, so a capability the server adds must be named here. */
const CAPABILITY_LABELS: Record<DockerCapability, string> = {
  launch: "Launch",
  followupPrompts: "Follow-up messages",
  stop: "Stop",
  delete: "Delete",
  resume: "Resume",
  goldens: "Snapshots",
  repositories: "Repositories",
  variables: "Readable variables",
  secrets: "Application secret bindings",
  github: "GitHub",
  mcp: "MCP tools",
  skills: "Skills",
  exec: "Commands",
  steer: "Steering",
  interrupt: "Interrupt",
  machineSizes: "Machine sizes",
  status: "Status",
  logs: "Conversation",
};

export const DOCKER_CAPABILITIES = Object.keys(CAPABILITY_LABELS) as DockerCapability[];
const SOURCES = ["golden", "image"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The values of a string list this dashboard knows; an unknown one (a newer server's) is ignored, not fatal. */
const knownOf = <T extends string>(value: unknown, known: readonly T[]): T[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value.filter((item): item is T => known.includes(item as T))
    : null;

/**
 * The Docker entry of a `launch/options` answer, or null when the server has none or its shape is wrong. A value this
 * dashboard does not know (a newer source, harness or capability) is ignored, and a capability the answer does not
 * name is unsupported: a newer or older server never takes away what it does say it supports.
 */
export function dockerLaunchOption(payload: unknown): DockerLaunchOption | null {
  if (!isRecord(payload) || !Array.isArray(payload.providers)) return null;
  const entry = payload.providers.find(
    (provider) =>
      isRecord(provider) &&
      isSandboxPlacementProvider(provider.id) &&
      machineCapabilities(provider.id).launchSource === "host",
  );
  if (!isRecord(entry)) return null;
  const { enabled, launchSources, harnesses, capabilities, unsupportedReasons } = entry;
  const sources = knownOf(launchSources, SOURCES);
  const agents = knownOf<Harness>(harnesses, HARNESSES);
  if (typeof enabled !== "boolean" || !sources || !agents || !isRecord(capabilities)) return null;
  if (Object.values(capabilities).some((value) => typeof value !== "boolean")) return null;
  const reasons: Partial<Record<DockerCapability, string>> = {};
  if (unsupportedReasons !== undefined) {
    if (!isRecord(unsupportedReasons)) return null;
    for (const name of DOCKER_CAPABILITIES) {
      const reason = unsupportedReasons[name];
      if (typeof reason === "string" && reason.trim()) reasons[name] = reason.trim().slice(0, 200);
    }
  }
  return {
    id: "docker",
    enabled,
    launchSources: sources,
    harnesses: agents,
    capabilities: Object.fromEntries(
      DOCKER_CAPABILITIES.map((name) => [name, capabilities[name] === true]),
    ) as unknown as LaunchProviderCapabilities,
    unsupportedReasons: reasons,
  };
}

/**
 * Whether this host takes a launch now, or why not. The launch needs the server to say it launches on Docker
 * (`capabilities.launch`, in the official Armada environment, with at least one agent) and the host list's `placement`; the host itself must be
 * online. The server checks all of it again.
 */
export function dockerLaunchBlocker(
  option: DockerLaunchOption | null,
  placement: boolean,
  host: Pick<DockerHost, "state"> & Partial<Pick<DockerHost, "upgradeRequired">>,
): string | null {
  if (host.state === "revoked") return "This host is revoked.";
  if (host.state === "draining")
    return "This host is draining for uninstall. Finish or retry the uninstall on the machine; it takes new work again only after the uninstall completes.";
  if (!option?.enabled) return "This Armada server does not launch on Docker hosts yet.";
  if (!option.capabilities.launch)
    return option.unsupportedReasons.launch ?? "This Armada server does not launch on Docker hosts yet.";
  if (!placement) return "This Armada server does not launch on Docker hosts yet.";
  if (!option.launchSources.includes("image") || option.harnesses.length === 0)
    return "This Armada server does not launch an agent in the official Armada environment on Docker hosts.";
  if (host.upgradeRequired) return API_FAILURE_HELP.docker_host_upgrade_required;
  if (host.state !== "online") return "The host must be online to launch on it.";
  return null;
}

/**
 * The refusal for a launch whose outcome nobody knows. Only then does the dialog keep its request key, so launching
 * again with the same choices is reconciled by the server; after any other answer the next launch is a new request.
 */
export const UNKNOWN_DOCKER_LAUNCH =
  "The Armada server did not confirm the launch. Launch again without changing anything: the server recognises the same request and does not start a second sandbox.";

const DOCKER_LAUNCH_KEY_PREFIX = "docker:";

export function createDockerLaunchKey() {
  return DOCKER_LAUNCH_KEY_PREFIX + crypto.randomUUID();
}

export function isDockerLaunchKey(key: string) {
  return key.startsWith(DOCKER_LAUNCH_KEY_PREFIX) && isUuid(key.slice(DOCKER_LAUNCH_KEY_PREFIX.length));
}

export const PREVIOUS_DOCKER_LAUNCH = "Inspect the sandbox from the previous launch before submitting a new request.";

/** Where the dialog keeps one host's unconfirmed launch key, across closing and reopening it. */
export function dockerLaunchKeyStorage(hostId: string): string {
  return `armada-docker-launch:${hostId}`;
}

/** What is not available on Docker yet, each with the server's short reason, for the launch dialog to say. */
export function dockerUnavailable(option: DockerLaunchOption): { name: string; reason: string }[] {
  return DOCKER_CAPABILITIES.filter((name) => name !== "launch" && !option.capabilities[name]).map((name) => ({
    name: CAPABILITY_LABELS[name],
    reason: option.unsupportedReasons[name] ?? "Not available on Docker hosts yet.",
  }));
}

/**
 * The agents the dialog offers on Docker (#1507): those the server launches there, in Armada's usual order, Codex
 * first chosen when offered (the first agent Docker hosts ran).
 */
export function dockerHarnesses(option: DockerLaunchOption | null): { offered: Harness[]; initial: Harness | null } {
  const offered = HARNESSES.filter((harness) => option?.harnesses.includes(harness));
  return { offered, initial: offered.includes("codex") ? "codex" : (offered[0] ?? null) };
}

/**
 * The agent the dialog starts on: the server's first choice when the viewer has a usable account for it, else the
 * first offered agent they can launch with, else the first choice (the dialog then says an account is needed).
 */
export function preferredHarness(
  offered: readonly Harness[],
  initial: Harness,
  usable: (harness: Harness) => boolean,
): Harness {
  const first = offered.includes(initial) ? initial : (offered[0] ?? initial);
  if (usable(first)) return first;
  return offered.find(usable) ?? first;
}

type DockerLaunchArgs = {
  org: string;
  hostId: string;
  harness: Harness;
  credentialId: string;
  idempotencyKey: string;
  model: string;
  reasoningEffort: string;
  prompt?: string;
  ttlSeconds?: number;
  force?: true;
} & Pick<DockerLaunchRequest, "repos" | "variables" | "secrets">;

export function dockerLaunchInputs(data: FormData) {
  const selections = data.getAll("repos");
  const repos = selections.length
    ? configFromFlags(
        selections.map((repo) => {
          if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+(?:@[^\s]+)?$/.test(repo))
            throw Error("Invalid GitHub repository.");
          return `https://github.com/${repo}`;
        }),
        [],
      ).repos
    : [];
  const variables = parseReadableVariableBindings(data.getAll("variables").map((value) => JSON.parse(String(value))));
  const secrets = parseApplicationSecretBindings(data.getAll("secrets").map((value) => JSON.parse(String(value))));
  if (
    variables.length + secrets.length > 64 ||
    secrets.some((secret) => variables.some(({ key }) => key === secret.key))
  )
    throw Error("Conflicting environment bindings.");
  return { repos, variables, secrets };
}

/** The `sandbox/launch` body for a Docker host: an agent in the official Armada environment, private, with no image override. */
export function dockerLaunchBody(args: DockerLaunchArgs): DockerLaunchRequest {
  if (![args.org, args.hostId, args.credentialId].every(isUuid) || !isDockerLaunchKey(args.idempotencyKey))
    throw new Error("Docker launch identifiers or launch key are invalid.");
  return {
    org: args.org,
    provider: "docker",
    hostId: args.hostId,
    harness: args.harness,
    credentialId: args.credentialId,
    idempotencyKey: args.idempotencyKey,
    model: args.model,
    reasoningEffort: args.reasoningEffort,
    visibility: "private",
    ...(args.repos?.length ? { repos: args.repos } : {}),
    ...(args.variables?.length ? { variables: args.variables } : {}),
    ...(args.secrets?.length ? { secrets: args.secrets } : {}),
    ...(args.ttlSeconds === undefined ? {} : { ttlSeconds: args.ttlSeconds }),
    ...(args.prompt ? { prompt: args.prompt } : {}),
    ...(args.force ? { force: true } : {}),
  };
}

/** The capabilities that act on an existing sandbox, in the order its page names them. */
const SANDBOX_CAPABILITIES = [
  "logs",
  "followupPrompts",
  "steer",
  "interrupt",
  "stop",
  "delete",
  "resume",
  "exec",
] as const satisfies readonly DockerCapability[];

export type DockerSandboxControls = {
  /** Why each control is unavailable; absent means the server supports it on Docker. */
  reasons: Partial<Record<(typeof SANDBOX_CAPABILITIES)[number], string>>;
  /** What the page lists as unavailable on Docker, with the server's reasons. */
  unavailable: { name: string; reason: string }[];
};

const NO_OPTIONS = "What Docker sandboxes support could not be read from the Armada server.";

/**
 * What a Docker sandbox's page may offer, from the server's Docker capabilities. Without a readable Docker option
 * every control is unavailable: the page shows the reason, never a button the server would refuse.
 */
export function dockerSandboxControls(option: DockerLaunchOption | null): DockerSandboxControls {
  const reasons: DockerSandboxControls["reasons"] = {};
  for (const name of SANDBOX_CAPABILITIES) {
    if (option?.enabled && option.capabilities[name]) continue;
    // A present option says why, even when Docker is disabled there; only an unreadable one is unknown.
    reasons[name] = option ? (option.unsupportedReasons[name] ?? "Not available on Docker hosts yet.") : NO_OPTIONS;
  }
  return {
    reasons,
    unavailable: SANDBOX_CAPABILITIES.flatMap((name) => {
      const reason = reasons[name];
      return reason ? [{ name: CAPABILITY_LABELS[name], reason }] : [];
    }),
  };
}

/**
 * A Docker sandbox's image in its page's details (#1526): Armada's default image by name, a custom one by its
 * repository (or "Local image" and its short ID for a host-approved image ID). `detail` is the full reference with
 * its digest, for a tooltip.
 */
export function dockerImageLabel(image: string | null): { label: string; detail: string | null } {
  if (!image) return { label: "Unknown", detail: null };
  if (image === DOCKER_DEFAULT_IMAGE) return { label: "Armada default", detail: image };
  // Which local image, at a glance: the first digest characters, as `docker images` shows an image ID.
  if (image.startsWith("sha256:")) return { label: `Local image ${image.slice(7, 19)}`, detail: image };
  return { label: image.split("@")[0] || image, detail: image };
}

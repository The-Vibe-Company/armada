"use server";

import { type Harness, validateSkillPins } from "@armada/core";
import { dockerHostReleasePattern, isDockerHostUpdatePolicy } from "@armada/core/contract";
import { revalidatePath } from "next/cache";
import { type ActionResult, done, fail, formString, isUuid } from "@/lib/action";
import { CONNECTION_CHOICE_FIELD, launchSelection } from "@/lib/connections";
import { ControlError } from "@/lib/control";
import { listSelectedConnections } from "@/lib/data/connections";
import { readDockerLaunchOption, readSelectedDockerHosts, viewerDockerHosts } from "@/lib/data/docker-hosts";
import { listSelectedAccounts } from "@/lib/data/model-accounts";
import { isSelectedOrganization, selectedOrganization } from "@/lib/data/selected-org";
import { listSelectedVault } from "@/lib/data/variables";
import { requireViewer } from "@/lib/data/viewer";
import {
  connectedHostName,
  dockerHostActionFailure,
  dockerHostLimitsInput,
  dockerRetentionInput,
  HOSTS_PATH,
  hostNameInput,
} from "@/lib/docker-hosts";
import {
  dockerHarnesses,
  dockerLaunchBlocker,
  dockerLaunchBody,
  dockerLaunchInputs,
  isDockerLaunchKey,
  PREVIOUS_DOCKER_LAUNCH,
  UNKNOWN_DOCKER_LAUNCH,
} from "@/lib/docker-launch";
import { mcpUrl } from "@/lib/env";
import { HARNESS_LABELS } from "@/lib/labels";
import { postSandboxLaunch } from "@/lib/launch";
import { LAUNCH_KEY_FIELD } from "@/lib/launch-key";
import { checkAccountChoice } from "@/lib/model-accounts";
import { modelChoice } from "@/lib/model-choice";
import { ttlChoice } from "@/lib/templates";

/**
 * The Hosts page's writes (#1380), one control API call each as the signed-in viewer from the dashboard's server.
 * The server checks the organization admin role; these checks only give a clearer refusal first.
 */
async function adminControl(org: string) {
  const selected = await selectedOrganization();
  if (!selected) return fail("Create an organization first.");
  if (org !== selected.org.id) return fail("Switch to that organization first.");
  if (selected.role !== "admin") return fail("Only an organization admin manages its Docker hosts.");
  const control = await viewerDockerHosts();
  if (!control) return fail("The Armada server is not configured for this dashboard.");
  return control;
}

type HostRegistrationResult =
  | { ok: true; hostId: string; command: string; expiresAt: string }
  | { ok: false; error: string };

/**
 * Asks the server for a host's one install command, with an optional name. The command carries a one-use token and
 * goes back to the dialog that asked, once: it is not stored, logged or put in a URL here, and the server keeps only
 * the token's hash.
 */
export async function registerDockerHost(
  _previous: HostRegistrationResult | null,
  data: FormData,
): Promise<HostRegistrationResult> {
  const name = hostNameInput(formString(data, "name"));
  if (!name.ok) return name;
  const control = await adminControl(formString(data, "org"));
  if ("ok" in control) return control as { ok: false; error: string };
  try {
    const registration = await control.register(formString(data, "org"), name.name);
    revalidatePath(HOSTS_PATH);
    return { ok: true, ...registration };
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return { ok: false, error: dockerHostActionFailure(error.status, "register") };
  }
}

/**
 * Whether the host the dialog registered has connected: its name once it has, false while it has not, null when
 * that cannot be read now.
 */
export async function dockerHostConnected(org: string, hostId: string): Promise<{ name: string } | false | null> {
  if (!isUuid(org) || !isUuid(hostId)) return null;
  const selected = await selectedOrganization();
  if (!selected || selected.org.id !== org) return null;
  const control = await viewerDockerHosts();
  if (!control) return null;
  try {
    const name = connectedHostName(await control.list(org), hostId);
    if (name === null) return false;
    revalidatePath(HOSTS_PATH);
    return { name };
  } catch (error) {
    if (error instanceof ControlError) return null;
    throw error;
  }
}

export async function revokeDockerHost(_previous: ActionResult | null, data: FormData): Promise<ActionResult> {
  const hostId = formString(data, "hostId");
  if (!isUuid(hostId)) return fail("That request is not valid.");
  const control = await adminControl(formString(data, "org"));
  if ("ok" in control) return control;
  try {
    await control.revoke(formString(data, "org"), hostId);
    revalidatePath(HOSTS_PATH);
    return done("The host is revoked: it takes no new work.");
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail(dockerHostActionFailure(error.status, "revoke"));
  }
}

/**
 * Launches the chosen agent from Armada's image on one of the organization's Docker hosts, as the signed-in viewer, then
 * answers the new sandbox's id for the dialog to follow. The form's request key is the server's `idempotencyKey`: a retry of the same form
 * (same choices) after an unanswered launch reuses it, so the server reconciles it instead of starting another.
 */
export async function readDockerLaunchBindings(org: string) {
  if (!isUuid(org) || !(await isSelectedOrganization(org))) return null;
  const vault = await listSelectedVault();
  return vault.state === "ready"
    ? vault.items
        .filter(({ status }) => status === "active")
        .map(({ id, kind, name, scope, version }) => ({ id, kind, name, scope, version }))
    : null;
}

export async function launchOnDockerHost(
  _previous: ActionResult | null,
  data: FormData,
): Promise<ActionResult & { sandboxId?: string; code?: string }> {
  const org = formString(data, "org");
  const hostId = formString(data, "hostId");
  const idempotencyKey = formString(data, LAUNCH_KEY_FIELD);
  const rawForce = data.get("force");
  const force = formString(data, "force");
  if (!isUuid(org) || !isUuid(hostId)) return fail("That request is not valid.");
  if (data.getAll("force").length > 1 || (rawForce !== null && rawForce !== "" && rawForce !== "on"))
    return fail("That request is not valid.");
  if (isUuid(idempotencyKey))
    return fail(PREVIOUS_DOCKER_LAUNCH, { href: `/sandboxes/${idempotencyKey}`, label: "Inspect previous sandbox" });
  if (!isDockerLaunchKey(idempotencyKey)) return fail("That launch key is not valid.");
  if (!(await isSelectedOrganization(org))) return fail("Switch to that organization first.");
  const [hosts, option, accounts] = await Promise.all([
    readSelectedDockerHosts(),
    readDockerLaunchOption(),
    listSelectedAccounts(),
  ]);
  if (hosts.state !== "ready") return fail("Docker hosts are not available right now.");
  const host = hosts.list.hosts.find((candidate) => candidate.id === hostId);
  if (!host) return fail("That host is not in this organization.");
  const blocker = dockerLaunchBlocker(option, hosts.list.placement, { state: host.state });
  if (blocker) return fail(blocker);
  // A form without an agent is one from before the choice existed: it launched Codex.
  const harness = (formString(data, "harness") || "codex") as Harness;
  if (!dockerHarnesses(option).offered.includes(harness))
    return fail("This Armada server does not launch that agent on Docker hosts.");
  const ttl = ttlChoice(formString(data, "ttl"), "docker");
  if (!ttl.ok) return fail(ttl.error);
  const choice = modelChoice(harness, {
    model: formString(data, "model"),
    otherModel: formString(data, "other_model"),
    reasoningEffort: formString(data, "reasoning_effort"),
  });
  if (!choice.ok) return fail(choice.error);
  const account = checkAccountChoice(accounts, harness, formString(data, "credential"), Date.now());
  if (!account.ok) return fail(account.error);
  if (!account.id) return fail(`Choose which ${HARNESS_LABELS[harness]} account the agent runs on.`);

  const skills = data.getAll("skills");
  try {
    validateSkillPins(skills);
  } catch {
    return fail("Choose exact skill pins.");
  }
  let connections: string[] | undefined;
  if (formString(data, CONNECTION_CHOICE_FIELD) === "explicit") {
    const requested = data.getAll("connections").map(String);
    if (!requested.length) connections = [];
    else {
      const current = await listSelectedConnections();
      if (current.state !== "ready") return fail("Connections are unavailable.");
      const result = launchSelection({ connections: requested, available: current.connections });
      if (!result.ok) return fail(result.error);
      connections = result.value.connections;
    }
  }

  const viewer = await requireViewer();
  const serverUrl = mcpUrl();
  if (!serverUrl || !viewer.token) return fail("The Armada server is not configured for this dashboard.");
  let inputs: ReturnType<typeof dockerLaunchInputs>;
  try {
    inputs = dockerLaunchInputs(data);
  } catch {
    return fail("Check the repository selections and choose up to 64 variables and secrets with unique names.");
  }
  const prompt = formString(data, "prompt").trim();
  let id: string;
  try {
    const receipt = await postSandboxLaunch(
      { serverUrl, token: viewer.token },
      {
        ...dockerLaunchBody({
          ...inputs,
          org,
          hostId,
          harness,
          credentialId: account.id,
          idempotencyKey,
          model: choice.args.model,
          reasoningEffort: choice.args.reasoningEffort,
          ...(ttl.value === undefined ? {} : { ttlSeconds: ttl.value }),
          ...(prompt ? { prompt } : {}),
          ...(force === "on" ? { force: true } : {}),
        }),
        ...(skills.length ? { skills } : {}),
        ...(connections === undefined ? {} : { connections }),
      },
      "launching on Docker hosts",
    );
    id = receipt.sandbox.id;
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    if (error.outcomeUnknown || error.code === "outcome_unknown")
      return fail(UNKNOWN_DOCKER_LAUNCH, { href: "/sandboxes?owner=me&sort=newest", label: "See newest sandboxes" });
    return {
      ...fail(dockerHostActionFailure(error.status, "launch", error.code, error.message)),
      ...(error.code ? { code: error.code } : {}),
    };
  }
  revalidatePath("/sandboxes");
  // The dialog navigates once it has forgotten this launch's request key, so a later launch is a new request.
  return { ok: true, message: "Launched. Opening the sandbox…", sandboxId: id };
}

/** The host owner, not the organization's admin role, controls its machine's resource limits. */
export async function updateDockerHostLimits(_previous: ActionResult | null, data: FormData): Promise<ActionResult> {
  const org = formString(data, "org");
  const hostId = formString(data, "hostId");
  if (!isUuid(org) || !isUuid(hostId)) return fail("That request is not valid.");
  if (!(await isSelectedOrganization(org))) return fail("Switch to that organization first.");
  const input = dockerHostLimitsInput(data);
  if (!input.ok) return fail(input.error);
  const control = await viewerDockerHosts();
  if (!control) return fail("The Armada server is not configured for this dashboard.");
  try {
    const host = (await control.list(org)).hosts.find((candidate) => candidate.id === hostId);
    if (!host?.canManageLimits) return fail("Only the host owner can change its limits.");
    if (!host.limitsSupported)
      return fail("Update the host daemon and wait for it to report resources before changing limits.");
    if (!host.resources && !("auto" in input.patch))
      return fail("Current resources are unavailable. Use automatic to clear overrides first.");
    if (host.state !== "online") return fail("The host must be online to change limits.");
    await control.limits(org, hostId, input.patch);
    revalidatePath(HOSTS_PATH);
    return done("Host limits updated. They apply to future starts and resumes.");
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail(dockerHostActionFailure(error.status, "limits"));
  }
}

/** The member who added this machine controls its retention. Server rechecks ownership. */
export async function updateDockerHostRetention(_previous: ActionResult | null, data: FormData): Promise<ActionResult> {
  const org = formString(data, "org");
  const hostId = formString(data, "hostId");
  const seconds = dockerRetentionInput(data);
  if (!isUuid(org) || !isUuid(hostId)) return fail("That request is not valid.");
  if (seconds === null) return fail("Enter a whole duration between 0 and 365 days.");
  if (!(await isSelectedOrganization(org))) return fail("Switch to that organization first.");
  const control = await viewerDockerHosts();
  if (!control) return fail("The Armada server is not configured.");
  try {
    await control.retention(org, hostId, seconds);
    revalidatePath(HOSTS_PATH);
    return done("Retention saved. The server applies it on its next check-in.");
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail(
      error.status === 403
        ? "Only the member who added this Docker host can change retention."
        : "Could not update retention.",
    );
  }
}

export async function configureDockerHostUpdate(_previous: ActionResult | null, data: FormData) {
  const org = formString(data, "org");
  const hostId = formString(data, "hostId");
  const policy = formString(data, "policy");
  const pinnedVersion = formString(data, "pinnedVersion").trim();
  const now = formString(data, "intent") === "now";
  if (!isUuid(hostId) || (!now && !isDockerHostUpdatePolicy(policy))) return fail("That request is not valid.");
  const control = await adminControl(org);
  if ("ok" in control) return control;
  try {
    if (now) await control.configureUpdate(org, hostId, "now");
    else if (isDockerHostUpdatePolicy(policy)) {
      if (policy === "pinned" && !dockerHostReleasePattern.test(pinnedVersion))
        return fail("Enter the full Docker host release version to pin.");
      await control.configureUpdate(org, hostId, { policy, ...(policy === "pinned" ? { pinnedVersion } : {}) });
    }
    revalidatePath(HOSTS_PATH);
    return done(now ? "Update requested for the next check-in." : "Update policy saved.");
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail("Could not change this host's update settings.");
  }
}

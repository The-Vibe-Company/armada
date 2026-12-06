"use server";
import {
  HARNESSES,
  type Harness,
  parseDockerSnapshotRecord,
  parseSnapshotConfig,
  validateSkillPins,
} from "@armada/core";
import { deleteDockerSnapshot } from "@armada/core/contract";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { type ActionResult, done, fail, formString, isUuid } from "@/lib/action";
import { CONNECTION_CHOICE_FIELD, launchSelection } from "@/lib/connections";
import { ControlError, controlPost } from "@/lib/control";
import { listSelectedConnections } from "@/lib/data/connections";
import { readDockerLaunchOption, readSelectedDockerHosts } from "@/lib/data/docker-hosts";
import { listSelectedAccounts } from "@/lib/data/model-accounts";
import { selectedOrganization } from "@/lib/data/selected-org";
import { requireViewer } from "@/lib/data/viewer";
import { isDockerLaunchKey, PREVIOUS_DOCKER_LAUNCH, UNKNOWN_DOCKER_LAUNCH } from "@/lib/docker-launch";
import { snapshotBuildHostBlocker } from "@/lib/docker-snapshots";
import { mcpUrl } from "@/lib/env";
import { launchFailureMessage, postSandboxLaunch } from "@/lib/launch";
import { LAUNCH_KEY_FIELD } from "@/lib/launch-key";
import { checkAccountChoice } from "@/lib/model-accounts";
import { chosenConnection, modelChoice } from "@/lib/model-choice";
import { snapshotActionFailure } from "@/lib/snapshot-action-errors";
import { ttlChoice } from "@/lib/templates";

type SnapshotCreateResult = { ok: true; message: string; snapshotId: string } | { ok: false; error: string };
const createFail = (error: string): SnapshotCreateResult => ({ ok: false, error });
export async function buildDockerSnapshot(
  _previous: SnapshotCreateResult | null,
  data: FormData,
): Promise<SnapshotCreateResult> {
  const selected = await selectedOrganization();
  if (!selected || formString(data, "org") !== selected.org.id) return createFail("Switch to that organization first.");
  const name = formString(data, "name");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name))
    return createFail(
      "Use a name of up to 80 letters, numbers, dots, underscores or hyphens, starting with a letter or number.",
    );
  const hostId = formString(data, "hostId"),
    requestId = formString(data, "requestId"),
    visibility = formString(data, "visibility");
  if (!isUuid(hostId) || !isUuid(requestId) || (visibility !== "private" && visibility !== "org"))
    return createFail("That snapshot request is not valid.");
  if (visibility === "org" && selected.role !== "admin")
    return createFail("Only an organization admin publishes shared snapshots.");
  const [hosts, option] = await Promise.all([readSelectedDockerHosts(), readDockerLaunchOption()]);
  if (hosts.state !== "ready" || !hosts.list.placement || !option?.enabled || !option.capabilities.goldens)
    return createFail("Choose an online host with snapshot support.");
  // A stale form may still name a host that started draining; the shared blocker names the uninstall to finish.
  const blocked = snapshotBuildHostBlocker(hosts.list.hosts, hostId);
  if (blocked) return createFail(blocked);
  let config: ReturnType<typeof parseSnapshotConfig>;
  try {
    config = parseSnapshotConfig(JSON.parse(formString(data, "config")));
  } catch {
    return createFail("Choose a snapshot JSON file with repositories and init commands, without credentials.");
  }
  const viewer = await requireViewer(),
    serverUrl = mcpUrl();
  if (!viewer.token || !serverUrl) return createFail("The Armada server is not configured.");
  try {
    const row = parseDockerSnapshotRecord(
      (
        await controlPost(
          { serverUrl, token: viewer.token },
          "/api/v1/docker/snapshots/create",
          { org: selected.org.id, hostId, requestId, name, visibility, config },
          "building a host snapshot",
        )
      ).snapshot,
    );
    revalidatePath("/snapshots");
    return { ok: true, message: "Snapshot build started.", snapshotId: row.id };
  } catch (error) {
    return createFail(
      error instanceof ControlError && error.outcomeUnknown
        ? "Build outcome unknown. Retry this unchanged form; do not start a second build."
        : error instanceof ControlError
          ? snapshotActionFailure(error, "build")
          : "Snapshot build could not be started.",
    );
  }
}
export async function launchFromDockerSnapshot(_previous: ActionResult | null, data: FormData): Promise<ActionResult> {
  const selected = await selectedOrganization(),
    org = formString(data, "org"),
    snapshotId = formString(data, "snapshotId"),
    idempotencyKey = formString(data, LAUNCH_KEY_FIELD),
    harness = formString(data, "harness") as Harness;
  if (!selected || org !== selected.org.id) return fail("Switch to that organization first.");
  if (isUuid(idempotencyKey))
    return fail(PREVIOUS_DOCKER_LAUNCH, { href: `/sandboxes/${idempotencyKey}`, label: "Inspect previous sandbox" });
  if (!isUuid(snapshotId) || !isDockerLaunchKey(idempotencyKey) || !HARNESSES.includes(harness))
    return fail("That launch request is not valid.");
  const rawForce = data.get("force");
  if (data.getAll("force").length > 1 || (rawForce !== null && rawForce !== "" && rawForce !== "on"))
    return fail("That launch request is not valid.");
  const force = formString(data, "force");
  if (formString(data, "armada_access")) return fail("Armada delegation is not supported for host snapshots yet.");
  const ttl = ttlChoice(formString(data, "ttl"), "docker");
  if (!ttl.ok) return fail(ttl.error);
  const choice = modelChoice(harness, {
    model: formString(data, "model"),
    otherModel: formString(data, "other_model"),
    reasoningEffort: formString(data, "reasoning_effort"),
  });
  if (!choice.ok) return fail(choice.error);
  const fields = {
    model: formString(data, "model"),
    otherModel: formString(data, "other_model"),
    reasoningEffort: formString(data, "reasoning_effort"),
  };
  const picked = chosenConnection(fields);
  if (picked !== null && picked !== formString(data, "credential"))
    return fail("That model belongs to another account.");
  const account = checkAccountChoice(await listSelectedAccounts(), harness, formString(data, "credential"), Date.now());
  if (!account.ok) return fail(account.error);
  if (!account.id) return fail("Choose the account this agent runs on.");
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
  const viewer = await requireViewer(),
    serverUrl = mcpUrl();
  if (!viewer.token || !serverUrl) return fail("The Armada server is not configured.");
  let id: string;
  try {
    const receipt = await postSandboxLaunch(
      { serverUrl, token: viewer.token },
      {
        org,
        provider: "docker",
        snapshotId,
        idempotencyKey,
        harness,
        credentialId: account.id,
        model: choice.args.model,
        reasoningEffort: choice.args.reasoningEffort,
        ...(ttl.value === undefined ? {} : { ttlSeconds: ttl.value }),
        ...(formString(data, "prompt").trim() ? { prompt: formString(data, "prompt").trim() } : {}),
        ...(skills.length ? { skills } : {}),
        ...(connections === undefined ? {} : { connections }),
        ...(force === "on" ? { force: true } : {}),
      },
      "launching a host snapshot",
    );
    id = receipt.sandbox.id;
  } catch (error) {
    return fail(
      error instanceof ControlError && (error.outcomeUnknown || error.code === "outcome_unknown")
        ? UNKNOWN_DOCKER_LAUNCH
        : error instanceof ControlError
          ? launchFailureMessage(error)
          : "Launch could not be confirmed.",
      { href: "/sandboxes?owner=me&sort=newest", label: "See newest sandboxes" },
    );
  }
  revalidatePath("/sandboxes");
  redirect(`/sandboxes/${id}`);
}

/** Reuse only the saved server-side snapshot configuration; the browser cannot change its build inputs. */
export async function rebuildDockerSnapshot(
  _previous: SnapshotCreateResult | null,
  data: FormData,
): Promise<SnapshotCreateResult> {
  const selected = await selectedOrganization();
  if (!selected || formString(data, "org") !== selected.org.id) return createFail("Switch to that organization first.");
  const id = formString(data, "snapshotId"),
    requestId = formString(data, "requestId");
  if (!isUuid(id) || !isUuid(requestId)) return createFail("That rebuild request is not valid.");
  const viewer = await requireViewer(),
    serverUrl = mcpUrl();
  if (!viewer.token || !serverUrl) return createFail("The Armada server is not configured.");
  try {
    const row = parseDockerSnapshotRecord(
      (
        await controlPost(
          { serverUrl, token: viewer.token },
          "/api/v1/docker/snapshots/rebuild",
          { org: selected.org.id, id, requestId },
          "rebuilding a host snapshot",
        )
      ).snapshot,
    );
    if (row.id !== requestId)
      return createFail("Rebuild outcome unknown. Retry this same rebuild; do not start another request.");
    revalidatePath("/snapshots");
    return { ok: true, message: "Snapshot rebuild started.", snapshotId: row.id };
  } catch (error) {
    return createFail(
      error instanceof ControlError && !error.outcomeUnknown && error.code !== "outcome_unknown"
        ? snapshotActionFailure(error, "build")
        : "Rebuild outcome unknown. Retry this same rebuild; do not start another request.",
    );
  }
}

export async function removeDockerSnapshot(_previous: ActionResult | null, data: FormData) {
  const selected = await selectedOrganization();
  const org = formString(data, "org");
  if (!selected || org !== selected.org.id) return fail("Switch to that organization first.");
  const request = deleteDockerSnapshot.input.body.safeParse({ org, id: formString(data, "snapshotId") });
  if (!request.success) return fail("Choose a valid snapshot to remove.");
  const viewer = await requireViewer();
  const serverUrl = mcpUrl();
  if (!viewer.token || !serverUrl) return fail("The Armada server is not configured.");
  try {
    const result = await controlPost(
      { serverUrl, token: viewer.token },
      deleteDockerSnapshot.route.path,
      request.data,
      "removing Docker snapshots",
    );
    if (result.deleted === true) {
      revalidatePath("/snapshots");
      return done("Snapshot removed.");
    }
  } catch (error) {
    if (error instanceof ControlError && error.status !== undefined && error.status < 500) return fail(error.message);
  }
  return fail("Removal could not be confirmed. Retry removing this snapshot.");
}

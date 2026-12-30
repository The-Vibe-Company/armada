import { isSandboxPlacementProvider, launchFailureHelp } from "@armada/core";
import { type GoldenLaunchInput, launchEnvelope, parseLaunchAdmissionReceipt } from "@armada/core/contract";
import { capabilities } from "@armada/core/machine-capabilities";
import { isUuid } from "./action.ts";
import { type ArmadaApiOptions, ControlError, controlPost, LAUNCH_TIMEOUT_MS } from "./control.ts";
import type { LaunchArgs } from "./model-choice.ts";
import { skillLaunchFailure } from "./skills";
import { launchReason } from "./templates.ts";

/**
 * How long the dashboard waits for a launch: the CLI's own launch deadline. The server forks the golden's snapshot,
 * starts the agent and sends the first prompt inside the request, which takes about 15 seconds on Modal today, so the
 * short control default (`CONTROL_TIMEOUT_MS`) would report a launch that succeeds as a failure. The routes that run
 * the launch action keep `maxDuration` above it.
 */
export { LAUNCH_TIMEOUT_MS } from "./control.ts";

/** The canonical sandbox launch route. */
const LAUNCH_PATH = "/api/v1/sandbox/launch";

/** A successful HTTP status with an unusable receipt leaves allocation uncertain. */
export async function postSandboxLaunch(
  options: ArmadaApiOptions,
  body: { provider: string } & Record<string, unknown>,
  feature: string,
) {
  const invalidReceipt = () =>
    new ControlError("The Armada server sent an invalid launch response.", undefined, undefined, {
      outcomeUnknown: true,
    });
  const payload = await controlPost(
    { ...options, timeoutMs: options.timeoutMs ?? LAUNCH_TIMEOUT_MS },
    LAUNCH_PATH,
    body,
    feature,
  ).catch((error: unknown) => {
    if (error instanceof ControlError && error.status !== undefined && error.status >= 200 && error.status < 300)
      throw invalidReceipt();
    throw error;
  });
  const admitted = parseLaunchAdmissionReceipt(body.provider, payload);
  if (admitted) return admitted;
  if (isSandboxPlacementProvider(body.provider) && capabilities(body.provider).launchSource === "host")
    throw invalidReceipt();
  const receipt = launchEnvelope.safeParse(payload);
  if (!receipt.success || !receipt.data.sandbox.id) throw invalidReceipt();
  return receipt.data;
}

type SnapshotLaunch = Omit<LaunchArgs, "force"> &
  Pick<GoldenLaunchInput, "force"> & { ttlSeconds?: number; idempotencyKey: string };

/**
 * Launches a sandbox as the signed-in viewer. The body carries what the person chose: golden, org, agent, model and
 * effort, the connections when the person chose them (absent: the server applies the defaults), the optional
 * repository context (`repo`, a golden `repos[].dir`), the optional machine size override (`size`), the model account
 * (`credentialId`) and the optional first prompt. Answers the new sandbox's id.
 *
 * Send the sizing and scoped-access selectors in the request body when requested.
 */
export async function launchSandbox(options: ArmadaApiOptions, args: SnapshotLaunch): Promise<{ id: string }> {
  if (!isUuid(args.idempotencyKey)) throw new ControlError("Invalid launch key.", 400);
  if (args.armadaAccess && (args.harness !== "codex" || !isUuid(args.credentialId)))
    throw new ControlError("Armada access requires an explicit named Codex account.");
  const sized = args.size !== undefined || args.sizePolicy === true;
  const receipt = await postSandboxLaunch(
    options,
    {
      ...(args.armadaAccess ? { armadaAccessVersion: 1, armadaAccess: { maxActiveChildren: 3 } } : {}),
      idempotencyKey: args.idempotencyKey,
      golden: args.golden,
      provider: args.provider,
      org: args.org,
      harness: args.harness,
      model: args.model,
      reasoningEffort: args.reasoning_effort,
      ...(args.ttlSeconds === undefined ? {} : { ttlSeconds: args.ttlSeconds }),
      ...(args.skills?.length ? { skills: args.skills } : {}),
      ...(args.connections === undefined ? {} : { connections: args.connections }),
      ...(args.repo === undefined ? {} : { repo: args.repo }),
      ...(args.credentialId === undefined ? {} : { credentialId: args.credentialId }),
      ...(args.size === undefined ? {} : { size: args.size }),
      ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
      ...(args.force === undefined ? {} : { force: args.force }),
      ...(sized ? { sizePolicyVersion: 1 } : {}),
    },
    args.armadaAccess
      ? "launching with Armada access"
      : sized
        ? "launching with machine sizes"
        : "launching from the dashboard",
  );
  return { id: receipt.sandbox.id };
}

export type FollowedLaunch = { state: "started"; id: string } | { state: "unknown"; since: number };

/** Only older dashboard actions wrote this cookie. They never sent the UUID to Armada. */
export function launchAttemptCookie(key: string): string {
  return `armada_launch_${key}`;
}

/** Older attempts cannot be confirmed by replay. Leave them uncertain even on subsequent submits. */
export async function followLaunch(
  options: ArmadaApiOptions,
  args: SnapshotLaunch,
  hasUnkeyedAttempt: boolean,
  now: () => number = Date.now,
): Promise<FollowedLaunch> {
  if (hasUnkeyedAttempt) return { state: "unknown", since: now() };
  const request = structuredClone(args);
  const client = { ...options };
  const launch = (): Promise<{ id: string }> => launchSandbox(client, request);
  return confirmLaunch({
    key: request.idempotencyKey,
    now,
    launch,
    uncertain: (error) =>
      unknownOutcome(error) ||
      (error instanceof ControlError && (error.status === 500 || (error.status === 503 && error.code === "internal"))),
    recover: async (since) => {
      const timeoutMs = (client.timeoutMs ?? LAUNCH_TIMEOUT_MS) - Math.max(0, now() - since);
      if (timeoutMs <= 0) return null;
      try {
        return (await launchSandbox({ ...client, timeoutMs }, request)).id;
      } catch (error) {
        // Replay preflight can fail before the receipt lookup. Only a confirmed sandbox resolves the original request.
        if (!(error instanceof ControlError)) throw error;
        return null;
      }
    },
  });
}

/** One bounded confirmation on an uncertain delivery, never on a definite refusal. */
async function confirmLaunch(deps: {
  now: () => number;
  key: string;
  launch: () => Promise<{ id: string }>;
  uncertain: (error: unknown) => boolean;
  recover: (since: number) => Promise<string | null>;
}): Promise<FollowedLaunch> {
  const since = deps.now();
  try {
    return { state: "started", id: (await deps.launch()).id };
  } catch (error) {
    if (!isUuid(deps.key) || !deps.uncertain(error)) throw error;
    const id = await deps.recover(since);
    return id ? { state: "started", id } : { state: "unknown", since };
  }
}

/**
 * A launch whose result nobody knows: no answer came back, the server said so (`outcome_unknown`, a provider fork
 * that may have allocated), or a gateway in front of it answered instead of it.
 */
function unknownOutcome(error: unknown): boolean {
  return (
    error instanceof ControlError &&
    (error.outcomeUnknown ||
      error.code === "outcome_unknown" ||
      // A gateway's answer carries no Armada error code; the server's own 503 refusals (routing) do.
      (error.code === undefined && (error.status === 502 || error.status === 503 || error.status === 504)))
  );
}

/** Only curated guidance reaches the launch dialog; followLaunch owns uncertain outcomes and request keys. */
export function launchFailureMessage(
  error: Pick<ControlError, "status" | "code" | "message"> & { details?: unknown },
): string {
  const help = launchFailureHelp(error.code, error.details, error.message.trim() ? error.message : undefined);
  if (help) return help;
  if (error.code?.startsWith("skillpack_")) return skillLaunchFailure(error.code);
  if (
    error.code?.startsWith("model_account_") ||
    ["missing_credential", "credential_refused", "credential_busy"].includes(error.code ?? "")
  )
    return launchReason(error.code);
  if (
    (error.status === 404 && error.code === "unknown_route") ||
    ((error.status === 404 || error.status === 405) && error.code === undefined)
  ) {
    for (const feature of [
      "launching with Armada access",
      "launching with machine sizes",
      "launching from the dashboard",
    ]) {
      const known = `This Armada server does not offer ${feature} yet.`;
      if (error.message === known)
        return `${known} Ask an Armada administrator to finish setup, then reload Snapshots.`;
    }
  }
  if (error.status === 401) return "Your session ended. Sign in again, then reload Snapshots.";
  if (error.status === 403 || error.code === "forbidden")
    return "Launch access was refused. Check provider and organization permissions.";
  if (error.status === 404)
    return "This snapshot or launch service is no longer available. Reload Snapshots and choose a ready snapshot.";
  if (error.status === 400)
    return "The launch settings were not accepted. Reload Snapshots and check the chosen agent and account.";
  if (error.status === 409)
    return "The launch setup changed. Reload Snapshots and check its current state before trying again.";
  return "The launch result could not be confirmed. Check Sandboxes before retrying, then reload Snapshots.";
}

/** Templates (including routine revisions) retain server-side idempotency; recovery replays that exact request. */
export async function followTemplateLaunch(deps: {
  key: string;
  launch: () => Promise<import("./templates.ts").LaunchOutcome>;
  exists: (id: string) => Promise<boolean>;
}): Promise<FollowedLaunch> {
  let outcome: import("./templates.ts").LaunchOutcome | undefined;
  return confirmLaunch({
    now: Date.now,
    uncertain: unknownOutcome,
    key: deps.key.replace(/^dashboard:/, ""),
    launch: async () => {
      outcome = await deps.launch();
      if (outcome.state === "succeeded") return { id: outcome.id };
      if (outcome.state === "failed") throw new ControlError(launchReason(outcome.reason), 400, outcome.reason);
      throw new ControlError("Launch is still being confirmed.", undefined, "outcome_unknown");
    },
    recover: async () => {
      outcome ??= await deps.launch();
      if (outcome.state === "succeeded") return outcome.id;
      if (outcome.state === "failed") throw new ControlError(launchReason(outcome.reason), 400, outcome.reason);
      return outcome.state === "reconciling" && outcome.id && (await deps.exists(outcome.id)) ? outcome.id : null;
    },
  });
}

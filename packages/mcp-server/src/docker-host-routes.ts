import { BodyTooLargeError, readBoundedText } from "@armada/auth";
import {
  API_FAILURE_STATUS,
  DOCKER_HOST_PROTOCOL_HEADER,
  DOCKER_JOB_FAILURE_REASONS,
  type DockerJobFailureReason,
  OUTPUT_ARCHIVE_LIMIT,
} from "@armada/core";
import {
  DOCKER_HOST_UPDATE_HEALTH_HEADER,
  DOCKER_HOST_UPDATE_RESULT_HEADER,
  deleteDockerSnapshot,
  dockerHostReleasePattern,
  isDockerHostUpdatePolicy,
  parseDockerHostUpdateReport,
} from "@armada/core/contract";
import { isSnapshotBaselineTool, VaultError } from "@armada/core/server";
import { DOCKER_HOST_TELEMETRY_FAILURE_REASONS } from "../../core/src/docker-api.ts";
import {
  DOCKER_HOST_CREATE_BOOTSTRAP_HEADER,
  DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER,
  DOCKER_HOST_PHASES,
  DOCKER_HOST_PREFER_STARTUP_HEADER,
  DOCKER_HOST_RESTORE_RECOVERY_HEADER,
  type DockerHostPollResponse,
  type DockerHostResultTelemetry,
  MAX_DOCKER_EXIT_CODE,
  MAX_DOCKER_HOST_PHASE_MS,
} from "../../core/src/docker-host-wire.ts";
import { type DockerHostResources, validDockerAvailability } from "../../core/src/docker-resource-policy.ts";
import { dockerResourceLimits } from "../../core/src/docker-resources.ts";
import { parseDockerSnapshotBuildProgress } from "../../core/src/docker-snapshot.ts";
import { VERSION } from "../../core/src/version.ts";
import type { CallerResult } from "./caller.ts";
import { fail, VAULT_STATUS } from "./control-response.ts";
import { DockerHostDraining, DockerLimitsRefused } from "./docker-capacity.ts";
import { type createDockerHostStore, DockerHostDenied, DockerHostPinned } from "./docker-host-store.ts";
import {
  DockerHostUpgradeRequired,
  dockerHostVersionOffer,
  supportsDockerHostProtocol,
} from "./docker-host-version.ts";
import { dockerInventoryDeploymentId, dockerMachineInventory } from "./docker-machine-inventory.ts";
import type { DockerSnapshots } from "./docker-snapshots.ts";
import type { Route } from "./http.ts";
import { createProviderReaper } from "./provider-reaper.ts";
import { withRequestBodyCeiling } from "./request-body-ceiling.ts";
import { runtimeWakes, waitForTimeout } from "./wake-bus.ts";

const snapshotProgressPath = "/api/docker-host/snapshot-progress";
const snapshotImagesPath = "/api/docker-host/collect-snapshot-images";
const deleteSnapshotPath = deleteDockerSnapshot.route.path;
const inventoryPath = "/api/docker-host/container-inventory";
const inventoryMaxContainers = 4096;
const inventoryMaxBytes = 5 * 1024 * 1024;
const machinePaths = [
  inventoryPath,
  snapshotImagesPath,
  snapshotProgressPath,
  "/api/docker-host/register",
  "/api/docker-host/poll",
  "/api/docker-host/results",
  "/api/docker-host/retained-outputs",
  "/api/docker-host/unregister",
];
const reusePath = "/api/docker-host/reuse-registration";
const ownerPaths = [
  "/api/v1/docker/snapshots/list",
  "/api/v1/docker/snapshots/get",
  "/api/v1/docker/snapshots/create",
  "/api/v1/docker/snapshots/rebuild",
  deleteSnapshotPath,
  "/api/v1/docker/hosts/list",
  "/api/v1/docker/hosts/limits",
  "/api/v1/docker/hosts/retention",
  "/api/v1/docker/hosts/update-policy",
  "/api/v1/docker/hosts/update-now",
  "/api/v1/docker/hosts/register-token",
  "/api/v1/docker/hosts/revoke",
];
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
class InvalidInput extends Error {}
function fields(value: Record<string, unknown>, names: readonly string[]) {
  if (Object.keys(value).length !== names.length || names.some((name) => !(name in value))) throw new InvalidInput();
}
function string(value: unknown): string {
  if (typeof value !== "string") throw new InvalidInput();
  return value;
}
function boundedInteger(value: unknown, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw new InvalidInput();
  return value;
}
function resultTelemetry(body: Record<string, unknown>) {
  const telemetry: DockerHostResultTelemetry = {};
  for (const phase of DOCKER_HOST_PHASES)
    if (phase in body) telemetry[phase] = boundedInteger(body[phase], MAX_DOCKER_HOST_PHASE_MS);
  if ("containerState" in body) {
    const state = body.containerState;
    if (!object(state) || !("oomKilled" in state || "exitCode" in state)) throw new InvalidInput();
    fields(state, [...("oomKilled" in state ? ["oomKilled"] : []), ...("exitCode" in state ? ["exitCode"] : [])]);
    if ("oomKilled" in state && typeof state.oomKilled !== "boolean") throw new InvalidInput();
    telemetry.containerState = {
      ...(typeof state.oomKilled === "boolean" ? { oomKilled: state.oomKilled } : {}),
      ...("exitCode" in state ? { exitCode: boundedInteger(state.exitCode, MAX_DOCKER_EXIT_CODE) } : {}),
    };
  }
  return telemetry;
}
function deadlinesOf(value: unknown): { sandboxId: string; generation: string; deadline: string }[] {
  if (!Array.isArray(value) || value.length > 4096) throw new InvalidInput();
  return value.map((entry) => {
    if (!object(entry)) throw new InvalidInput();
    fields(entry, ["sandboxId", "generation", "deadline"]);
    const sandboxId = string(entry.sandboxId);
    const generation = string(entry.generation);
    const deadline = string(entry.deadline);
    if (!uuid.test(sandboxId) || !uuid.test(generation) || !Number.isFinite(Date.parse(deadline)))
      throw new InvalidInput();
    return { sandboxId, generation, deadline };
  });
}

function containersOf(value: unknown) {
  if (!Array.isArray(value) || value.length > inventoryMaxContainers) throw new InvalidInput();
  return value.map((entry) => {
    if (!object(entry)) throw new InvalidInput();
    fields(entry, ["machineId", "sandboxId", "generation", "deploymentId", "createdAt", "containerName"]);
    const machineId = string(entry.machineId);
    const sandboxId = string(entry.sandboxId);
    const generation = string(entry.generation);
    const deploymentId = string(entry.deploymentId);
    const containerName = string(entry.containerName);
    const timestamp = string(entry.createdAt);
    const createdAt = new Date(timestamp);
    if (
      !/^[a-f0-9]{64}$/.test(machineId) ||
      !uuid.test(sandboxId) ||
      !uuid.test(generation) ||
      deploymentId.length > 512 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(containerName) ||
      !Number.isFinite(createdAt.getTime()) ||
      createdAt.toISOString() !== timestamp
    )
      throw new InvalidInput();
    return { machineId, sandboxId, generation, deploymentId, createdAt, containerName };
  });
}

/** Longest a daemon poll is held open waiting for work (#2561). */
export const DOCKER_HOST_POLL_HOLD_SECONDS = 20;
/** Most machine operations a daemon may report as still executing. */
export const DOCKER_HOST_MAX_RUNNING = 16;
export interface DockerHostPollClock {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}
const pollClock: DockerHostPollClock = {
  now: () => Date.now(),
  wait: waitForTimeout,
};

/** Mounted only by ARMADA_DOCKER_HOSTS=1. Machine authority never authenticates a user API. */
export function createDockerHostRoutes(
  store: ReturnType<typeof createDockerHostStore>,
  authenticate: (request: Request) => Promise<CallerResult>,
  options: {
    placement?: boolean;
    publicUrl?: string;
    snapshots?: DockerSnapshots;
    clock?: DockerHostPollClock;
    pollShutdown?: AbortSignal;
    log?: (line: string) => void;
    configureRequestTimeout?: (request: Request, seconds: number) => void;
  } = {},
) {
  const clock = options.clock ?? pollClock;
  const uploadingOutputs = new Set<string>();
  const route: Route = async (request) => {
    const path = new URL(request.url).pathname;
    const owner = ownerPaths.includes(path);
    if (!owner && path !== reusePath && !machinePaths.includes(path)) return null;
    const headers = { "cache-control": "no-store" };
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "POST" } });
    try {
      // Explicit bearer authority only, including dashboard server-side user sessions.
      if (request.headers.has("origin")) throw new InvalidInput();
      let actor: { userId: string; orgId: string } | undefined;
      if (owner) {
        const result = await authenticate(request);
        if (!result.ok)
          return path === deleteSnapshotPath
            ? fail(401, "unauthorized", "A personal session or service token is required.")
            : Response.json({ error: "unauthorized" }, { status: 401, headers });
        if (path === deleteSnapshotPath && result.caller.via === "mcp")
          return fail(403, "forbidden", "A personal session or service token is required.");
        const bodyLimit = path.includes("/snapshots/") ? 1048576 : 4096;
        const body: unknown = JSON.parse(
          await readBoundedText(
            request,
            path === deleteSnapshotPath ? deleteDockerSnapshot.input.maxBodyBytes : bodyLimit,
          ),
        );
        if (!object(body)) throw new InvalidInput();
        if (path.includes("/snapshots/")) {
          if (!options.snapshots) throw new InvalidInput();
          return Response.json(await options.snapshots.command(result.caller, path.split("/").at(-1) ?? "", body), {
            headers,
          });
        }
        const updatePolicy = path.endsWith("/update-policy");
        const updateNow = path.endsWith("/update-now");
        fields(
          body,
          updatePolicy
            ? ["org", "hostId", "policy", ...("pinnedVersion" in body ? ["pinnedVersion"] : [])]
            : updateNow
              ? ["org", "hostId"]
              : path.endsWith("/retention")
                ? ["org", "hostId", "retentionSeconds"]
                : path.endsWith("/limits")
                  ? ["org", "hostId", ...["cpus", "memoryBytes", "maxSandboxes", "auto"].filter((k) => k in body)]
                  : path.endsWith("/revoke")
                    ? ["org", "hostId"]
                    : path.endsWith("/register-token") && "name" in body
                      ? ["org", "name"]
                      : ["org"],
        );
        const orgId = string(body.org);
        const listing = path.endsWith("/list");
        const limits = path.endsWith("/limits");
        const retention = path.endsWith("/retention");
        if (
          !uuid.test(orgId) ||
          !result.caller.orgs.some(
            (org) => org.orgId === orgId && (listing || limits || retention || org.role === "admin"),
          )
        )
          throw new DockerHostDenied();
        actor = { userId: result.caller.userId, orgId };
        if (updatePolicy || updateNow) {
          const hostId = string(body.hostId);
          if (!uuid.test(hostId)) throw new InvalidInput();
          if (updateNow) await store.configureUpdate(actor, hostId, "now");
          else {
            const { policy, pinnedVersion } = body;
            if (!isDockerHostUpdatePolicy(policy)) throw new InvalidInput();
            if (
              policy === "pinned"
                ? typeof pinnedVersion !== "string" || !dockerHostReleasePattern.test(pinnedVersion)
                : pinnedVersion !== undefined
            )
              throw new InvalidInput();
            await store.configureUpdate(actor, hostId, {
              policy,
              pinnedVersion: typeof pinnedVersion === "string" ? pinnedVersion : null,
            });
          }
          return Response.json({ ok: true }, { headers });
        }
        if (retention)
          return Response.json(await store.setRetention(actor, string(body.hostId), body.retentionSeconds as number), {
            headers,
          });
        if (limits) {
          const { org: _org, hostId, ...patch } = body;
          return Response.json(await store.setLimits(actor, string(hostId), patch), { headers });
        }
        if (listing)
          return Response.json(
            {
              ...dockerHostVersionOffer,
              serverVersion: VERSION,
              placement: options.placement === true,
              hosts: await store.list(actor),
            },
            { headers },
          );
        if (path.endsWith("/register-token")) {
          const origin = new URL(options.publicUrl ?? request.url).origin;
          if (!origin.startsWith("https://")) throw new InvalidInput();
          const ticket = await store.issueRegistration(actor, "name" in body ? string(body.name) : undefined);
          const scriptUrl = `${origin}/install-host.sh`.replaceAll("'", "'\\''");
          const command = `curl -fsSL --proto '=https' --proto-redir '=https' '${scriptUrl}' | sh -s -- --token ${ticket.registrationToken}`;
          return Response.json({ ...ticket, command }, { headers });
        }
        await store.revoke(actor, string(body.hostId));
        return Response.json({ revoked: true }, { headers });
      }
      const token = request.headers.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!token) throw new DockerHostDenied();
      const protocolHeader = request.headers.get(DOCKER_HOST_PROTOCOL_HEADER);
      const protocol = protocolHeader && /^(?:0|[1-9][0-9]*)$/.test(protocolHeader) ? Number(protocolHeader) : null;
      if (!supportsDockerHostProtocol(protocol)) throw new DockerHostUpgradeRequired();
      if (path === "/api/docker-host/retained-outputs") {
        const installationId = string(request.headers.get("x-armada-installation-id"));
        const requestId = string(request.headers.get("x-armada-request-id"));
        if (!uuid.test(installationId) || !uuid.test(requestId)) throw new InvalidInput();
        if (request.body && request.headers.get("content-type") !== "application/x-tar") throw new InvalidInput();
        const uploadKey = `${installationId.toLowerCase()}:${token}`;
        if (request.body && (uploadingOutputs.size >= 4 || uploadingOutputs.has(uploadKey)))
          return new Response(null, { status: 503, headers });
        if (request.body) {
          options.configureRequestTimeout?.(request, 45);
          uploadingOutputs.add(uploadKey);
        }
        try {
          return await withRequestBodyCeiling(request, OUTPUT_ARCHIVE_LIMIT, async (bounded) => {
            const signal = AbortSignal.any([bounded.signal, AbortSignal.timeout(40_000)]);
            const status = await store.retainedOutputs(token, installationId, requestId, bounded.body, signal);
            return new Response(null, { status, headers });
          });
        } finally {
          if (request.body) uploadingOutputs.delete(uploadKey);
        }
      }
      const inventoryDeploymentId = (hostId: string, installationId: string) =>
        dockerInventoryDeploymentId(options.publicUrl ?? request.url, hostId, installationId);
      if (path === snapshotProgressPath) {
        const body: unknown = JSON.parse(await readBoundedText(request, 1024));
        if (!object(body) || !options.snapshots) throw new InvalidInput();
        fields(body, ["installationId", "requestId", "generation", "progress"]);
        const installationId = string(body.installationId);
        const requestId = string(body.requestId);
        const generation = string(body.generation);
        const progress = parseDockerSnapshotBuildProgress(body.progress);
        if (!uuid.test(installationId) || !uuid.test(requestId) || !uuid.test(generation) || !progress)
          throw new InvalidInput();
        if (!(await options.snapshots.reportProgress(token, installationId, requestId, generation, progress)))
          throw new DockerHostDenied();
        return new Response(null, { status: 204, headers });
      }
      if (path === snapshotImagesPath) {
        const body: unknown = JSON.parse(await readBoundedText(request, 16384));
        if (!object(body)) throw new InvalidInput();
        fields(body, ["installationId", "candidates"]);
        const installationId = string(body.installationId);
        if (!uuid.test(installationId) || !Array.isArray(body.candidates) || body.candidates.length > 50)
          throw new InvalidInput();
        const candidates = body.candidates.map((candidate: unknown) => {
          if (!object(candidate)) throw new InvalidInput();
          fields(candidate, ["id", "generation", "image_id"]);
          const id = string(candidate.id),
            generation = string(candidate.generation),
            image_id = string(candidate.image_id);
          if (!uuid.test(id) || !uuid.test(generation) || !/^sha256:[a-f0-9]{64}$/.test(image_id))
            throw new InvalidInput();
          return { id, generation, image_id };
        });
        if (new Set(candidates.map(({ id }) => id)).size !== candidates.length) throw new InvalidInput();
        return Response.json(
          { ids: await store.collectibleSnapshotImages(token, installationId, candidates) },
          { headers },
        );
      }
      if (path === inventoryPath) {
        const body: unknown = JSON.parse(await readBoundedText(request, inventoryMaxBytes));
        if (!object(body)) throw new InvalidInput();
        fields(body, ["installationId", "containers"]);
        const installationId = string(body.installationId);
        if (!uuid.test(installationId)) throw new InvalidInput();
        const machines = containersOf(body.containers);
        if (new Set(machines.map(({ machineId }) => machineId)).size !== machines.length) throw new InvalidInput();
        const { hostId, rows } = await store.inventoryOwnership(token, installationId, [
          ...new Set(machines.map(({ sandboxId }) => sandboxId)),
        ]);
        const reaper = createProviderReaper(
          dockerMachineInventory(hostId, inventoryDeploymentId(hostId, installationId), machines, rows),
          options.log,
          () => clock.now(),
        );
        await reaper.reconcileOne(request.signal);
        return new Response(null, { status: 204, headers });
      }
      // The poll carries the host's per-generation retention deadlines, so its
      // body grows with the number of retained sandboxes; other machine calls
      // stay small. Bound it well above a full host's deadline list.
      const body: unknown = JSON.parse(await readBoundedText(request, path.endsWith("/poll") ? 1048576 : 4096));
      if (!object(body)) throw new InvalidInput();
      // Registration-token capability, not user or installed-machine authority.
      if (path === reusePath) {
        fields(body, ["hostId"]);
        const hostId = string(body.hostId);
        if (!uuid.test(hostId)) throw new InvalidInput();
        return Response.json(await store.reuseRegistration(token, hostId), { headers });
      }
      fields(
        body,
        path.endsWith("/results")
          ? [
              "installationId",
              "requestId",
              ...("claimed" in body
                ? ["claimed"]
                : "cleaned" in body
                  ? ["cleaned", ...("cleanupReason" in body ? ["cleanupReason"] : [])]
                  : "expired" in body
                    ? ["expired"]
                    : "reason" in body
                      ? ["outcome", "reason"]
                      : ["outcome"]),
              ...("imageId" in body ? ["imageId"] : []),
              ...("outcome" in body && "machineId" in body ? ["machineId"] : []),
              ...("outcome" in body && "bootstrapOutcome" in body ? ["bootstrapOutcome"] : []),
              ...("outcome" in body && "absentMachineId" in body ? ["absentMachineId"] : []),
              ...("baselineVersion" in body ? ["baselineVersion"] : []),
              ...("baselineTool" in body ? ["baselineTool"] : []),
              ...("missingRefIndex" in body ? ["missingRefIndex"] : []),
              ...("outcome" in body && "retained" in body ? ["retained"] : []),
              ...("outcome" in body ? [...DOCKER_HOST_PHASES, "containerState"].filter((key) => key in body) : []),
            ]
          : path.endsWith("/poll") && "version" in body
            ? [
                "installationId",
                "version",
                ...("resumeClaimProtocol" in body ? ["resumeClaimProtocol"] : []),
                ...("resources" in body ? ["resources"] : []),
                ...("resourcePolicyVersion" in body ? ["resourcePolicyVersion"] : []),
                ...("skipSnapshots" in body ? ["skipSnapshots"] : []),
                ...("retentionSeconds" in body ? ["retentionSeconds", "nextCleanupAt"] : []),
                ...("deadlines" in body ? ["deadlines"] : []),
                ...("diskFreeBytes" in body ? ["diskFreeBytes"] : []),
                ...("stoppedSandboxBytes" in body ? ["stoppedSandboxBytes"] : []),
                ...("waitSeconds" in body ? ["waitSeconds"] : []),
                ...("running" in body ? ["running"] : []),
              ]
            : ["installationId"],
      );
      const installationId = string(body.installationId);
      if (path.endsWith("/register"))
        return Response.json(await store.exchangeRegistration(token, installationId), { headers });
      if (path.endsWith("/unregister")) {
        return Response.json({ revoked: await store.unregister(token, installationId) }, { headers });
      }
      if (path.endsWith("/poll")) {
        if (body.resources !== undefined) {
          if (!object(body.resources)) throw new InvalidInput();
          fields(body.resources, [
            "cpus",
            "memoryBytes",
            ...("availableCpus" in body.resources ? ["availableCpus", "availableMemoryBytes"] : []),
          ]);
          if (!validDockerAvailability(body.resources as DockerHostResources)) throw new InvalidInput();
          try {
            dockerResourceLimits(body.resources as { cpus: number; memoryBytes: number });
          } catch {
            throw new InvalidInput();
          }
        }
        if (body.resourcePolicyVersion !== undefined && body.resourcePolicyVersion !== 1) throw new InvalidInput();
        const version = body.version === undefined ? undefined : string(body.version);
        if (version !== undefined && !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new InvalidInput();
        if (body.skipSnapshots !== undefined && body.skipSnapshots !== true) throw new InvalidInput();
        if (
          "retentionSeconds" in body &&
          (!Number.isInteger(body.retentionSeconds) ||
            Number(body.retentionSeconds) < 0 ||
            Number(body.retentionSeconds) > 31536000 ||
            !(
              body.nextCleanupAt === null ||
              (typeof body.nextCleanupAt === "string" && Number.isFinite(Date.parse(body.nextCleanupAt)))
            ))
        )
          throw new InvalidInput();
        if (
          body.stoppedSandboxBytes !== undefined &&
          body.stoppedSandboxBytes !== null &&
          (!Number.isSafeInteger(body.stoppedSandboxBytes) || Number(body.stoppedSandboxBytes) < 0)
        )
          throw new InvalidInput();
        if (
          body.diskFreeBytes !== undefined &&
          body.diskFreeBytes !== null &&
          (!Number.isSafeInteger(body.diskFreeBytes) || Number(body.diskFreeBytes) < 0)
        )
          throw new InvalidInput();
        // Deadlines are the per-generation detail of the retention report; they
        // are meaningless without the policy they belong to.
        if ("deadlines" in body && !("retentionSeconds" in body)) throw new InvalidInput();
        const deadlines = "deadlines" in body ? deadlinesOf(body.deadlines) : undefined;
        // A daemon may opt into a held poll: the response waits until a job or an
        // unacknowledged resume claim exists, so a launch never waits out the
        // daemon's idle period. The ingress deadline also budgets for final database reads.
        const wait = body.waitSeconds;
        if (wait !== undefined && (!Number.isSafeInteger(wait) || Number(wait) < 1)) throw new InvalidInput();
        const holdSeconds = Math.min(Number(wait ?? 0), DOCKER_HOST_POLL_HOLD_SECONDS);
        // Machine operations the daemon is still executing. Their sandboxes stay
        // serial; jobs of other sandboxes are handed out while they run.
        const running = body.running;
        if (
          running !== undefined &&
          (!Array.isArray(running) ||
            running.length > DOCKER_HOST_MAX_RUNNING ||
            running.some((item) => typeof item !== "string" || !uuid.test(item)))
        )
          throw new InvalidInput();
        if (holdSeconds > 0) options.configureRequestTimeout?.(request, holdSeconds + 10);
        const holdUntil = clock.now() + holdSeconds * 1000;
        const retention =
          "retentionSeconds" in body
            ? {
                retentionSeconds: body.retentionSeconds as number,
                nextCleanupAt: body.nextCleanupAt as string | null,
                ...(deadlines === undefined ? {} : { deadlines }),
              }
            : undefined;
        const offerRequest =
          request.headers.get(DOCKER_HOST_UPDATE_HEALTH_HEADER) === "1"
            ? undefined
            : {
                target: dockerHostVersionOffer.targetVersion,
                report: parseDockerHostUpdateReport(request.headers.get(DOCKER_HOST_UPDATE_RESULT_HEADER)),
              };
        const hasLimits = body.resourcePolicyVersion === 1;
        const supportsRestoreRecovery = request.headers.get(DOCKER_HOST_RESTORE_RECOVERY_HEADER) === "1";
        const skipSnapshots = body.skipSnapshots === true;
        const supportsPhysicalDelete = request.headers.get("x-armada-docker-host-delete-physical") === "1";
        const supportsRestore = supportsRestoreRecovery && request.headers.get("x-armada-docker-host-restore") === "1";
        const supportsMachineBootstrap = request.headers.get(DOCKER_HOST_MACHINE_BOOTSTRAP_HEADER) === "1";
        const supportsDurableVolume = request.headers.get("x-armada-durable-volume") === "1";
        const preferStartup = request.headers.get(DOCKER_HOST_PREFER_STARTUP_HEADER) === "1";
        const runningIds = (running as string[] | undefined) ?? [];
        let wake: ReturnType<typeof runtimeWakes.watch> | undefined;
        let retried = false;
        const poll = (initial: boolean) => {
          retried = !initial;
          return store.pollHost(
            token,
            installationId,
            version,
            skipSnapshots,
            body.resources as DockerHostResources | undefined,
            body.resourcePolicyVersion as 1 | undefined,
            body.diskFreeBytes as number | null | undefined,
            body.stoppedSandboxBytes as number | null | undefined,
            runningIds,
            protocol,
            supportsPhysicalDelete,
            supportsRestore,
            preferStartup,
            supportsMachineBootstrap,
            supportsRestoreRecovery,
            {
              createBootstrap: request.headers.get(DOCKER_HOST_CREATE_BOOTSTRAP_HEADER) === "1",
              supportsDurableVolume,
              heldRetry: !initial,
              retention: initial ? retention : undefined,
              offer: request.signal.aborted ? undefined : offerRequest,
              onHost: (hostId) => {
                if (holdSeconds) wake ??= runtimeWakes.watch(`host:${hostId}`);
              },
              deferIdleResponse: initial && holdSeconds > 0,
            },
          );
        };
        const delivery = await (async () => {
          try {
            const result = await poll(true);
            if (!wake || result.job || result.restoreRecovery) return result;
            const idle = options.pollShutdown
              ? AbortSignal.any([request.signal, options.pollShutdown])
              : request.signal;
            // Recheck every second with a read-only probe; the full poll above
            // (host reconciliation, heartbeat and claim writes) runs again only
            // when something may be ready, not once a second per idle host.
            while (!idle.aborted) {
              const remaining = holdUntil - clock.now();
              if (remaining <= 0) break;
              // Either dispatch after a positive probe or refresh metadata at
              // timeout. Both paths spend at most one more host transaction.
              await wake.wait(idle, Math.min(1000, remaining), clock.wait.bind(clock));
              if (idle.aborted) break;
              if (
                (await store.mayHaveWork(
                  token,
                  installationId,
                  skipSnapshots,
                  runningIds,
                  supportsPhysicalDelete,
                  supportsRestore,
                  supportsMachineBootstrap,
                  hasLimits,
                  supportsDurableVolume,
                )) &&
                !idle.aborted
              )
                return poll(false);
            }
            if (request.signal.aborted) return result;
            const details = await store.finishPoll(token, installationId, supportsRestore, hasLimits, offerRequest);
            return { ...result, ...details };
          } finally {
            wake?.close();
          }
        })();
        const { hostId, retentionSeconds, job, restoreRecovery, pendingStarts, limits, offer } = delivery;
        return Response.json(
          {
            ...(retentionSeconds === undefined ? {} : { retentionSeconds }),
            ...(wait !== undefined && (!retried || job || restoreRecovery) ? { held: true } : {}),
            minimumVersion: dockerHostVersionOffer.minimumVersion,
            ...offer,
            containerInventory: 1,
            containerInventoryDeploymentId: inventoryDeploymentId(hostId, installationId),
            resumeClaims: [],
            ...(restoreRecovery ? { restoreRecovery } : {}),
            job,
            ...(delivery.allocationBootstrap ? { allocationBootstrap: delivery.allocationBootstrap } : {}),
            // Every generation with a queued resume/bootstrap, so the daemon
            // fences all of them, not only the single job it was handed.
            pendingStarts,
            ...(limits === undefined ? {} : { limits }),
          } satisfies DockerHostPollResponse,
          {
            headers: {
              ...headers,
              "x-armada-docker-retained-stop": "1",
              "x-armada-docker-stop-identity": "1",
              "x-armada-docker-stop-absence": "1",
            },
          },
        );
      }
      if ("cleaned" in body) {
        if (body.cleaned !== true) throw new InvalidInput();
        const requestId = string(body.requestId);
        if (
          body.cleanupReason !== undefined &&
          body.cleanupReason !== "retention_elapsed" &&
          body.cleanupReason !== "disk_pressure"
        )
          throw new InvalidInput();
        await store.cleaned(token, installationId, {
          requestId,
          ...(body.cleanupReason === undefined ? {} : { cleanupReason: body.cleanupReason }),
        });
        return Response.json({ requestId }, { headers });
      }
      if ("expired" in body) {
        if (body.expired !== true) throw new InvalidInput();
        const requestId = string(body.requestId);
        if ((await store.expired(token, installationId, { requestId })) === false)
          return new Response(null, { status: 503, headers });
        return Response.json({ requestId }, { headers });
      }
      const outcome = string(body.outcome);
      if (outcome !== "completed" && outcome !== "failed") throw new InvalidInput();
      const requestId = string(body.requestId);
      if ("retained" in body && (body.retained !== true || outcome !== "failed")) throw new InvalidInput();
      const machineId = "machineId" in body ? string(body.machineId) : undefined;
      if (machineId !== undefined && (outcome !== "completed" || !/^[a-f0-9]{64}$/.test(machineId)))
        throw new InvalidInput();
      const bootstrapOutcome = body.bootstrapOutcome;
      if (bootstrapOutcome !== undefined && bootstrapOutcome !== "completed" && bootstrapOutcome !== "failed")
        throw new InvalidInput();
      const absentMachineId = "absentMachineId" in body ? string(body.absentMachineId) : undefined;
      if (
        absentMachineId !== undefined &&
        (outcome !== "completed" || machineId !== undefined || !/^[a-f0-9]{64}$/.test(absentMachineId))
      )
        throw new InvalidInput();
      // A fused receipt can explain a bootstrap failure after successful allocation.
      const reason = body.reason === undefined ? undefined : string(body.reason);
      const startupReason = DOCKER_HOST_TELEMETRY_FAILURE_REASONS.some((candidate) => candidate === reason);
      if (
        reason !== undefined &&
        (!DOCKER_JOB_FAILURE_REASONS.includes(reason as DockerJobFailureReason) ||
          (outcome !== "failed" && !(startupReason && bootstrapOutcome === "failed")))
      )
        throw new InvalidInput();
      const baselineTool = body.baselineTool;
      if ("baselineTool" in body && (reason !== "snapshot_build_failed" || !isSnapshotBaselineTool(baselineTool)))
        throw new InvalidInput();
      const missingRefIndex = body.missingRefIndex;
      if (
        "missingRefIndex" in body &&
        (reason !== "snapshot_build_failed" ||
          "baselineTool" in body ||
          typeof missingRefIndex !== "number" ||
          !Number.isInteger(missingRefIndex) ||
          missingRefIndex < 1 ||
          missingRefIndex > 16)
      )
        throw new InvalidInput();
      const baselineVersion = body.baselineVersion;
      if (
        baselineVersion !== undefined &&
        (outcome !== "completed" ||
          typeof baselineVersion !== "number" ||
          !Number.isSafeInteger(baselineVersion) ||
          baselineVersion < 1 ||
          baselineVersion > 2147483647)
      )
        throw new InvalidInput();
      const telemetry = resultTelemetry(body);
      if (telemetry.containerState && outcome !== "failed" && bootstrapOutcome !== "failed") throw new InvalidInput();
      const recorded = await store.complete(token, installationId, {
        requestId,
        outcome,
        ...(reason === undefined ? {} : { reason: reason as DockerJobFailureReason }),
        ...("imageId" in body ? { imageId: string(body.imageId) } : {}),
        ...(machineId === undefined ? {} : { machineId }),
        ...(bootstrapOutcome === undefined ? {} : { bootstrapOutcome }),
        ...(absentMachineId === undefined ? {} : { absentMachineId }),
        ...(typeof baselineVersion === "number" ? { baselineVersion } : {}),
        ...(isSnapshotBaselineTool(baselineTool) ? { baselineTool } : {}),
        ...(typeof missingRefIndex === "number" ? { missingRefIndex } : {}),
        ...(body.retained === true ? { retained: true } : {}),
        ...(Object.keys(telemetry).length ? { telemetry } : {}),
      });
      if (recorded && (startupReason || Object.keys(telemetry).length)) {
        (options.log ?? console.info)(
          JSON.stringify({
            event: "docker_host_startup_result",
            ...recorded,
            outcome,
            bootstrapOutcome,
            reason,
            ...telemetry,
          }),
        );
      }
      return Response.json({ requestId }, { headers });
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(413, "invalid", error.message);
      if (path === deleteSnapshotPath) {
        if (error instanceof VaultError) return fail(VAULT_STATUS[error.code], error.code, error.message);
        if (error instanceof InvalidInput || error instanceof SyntaxError)
          return fail(400, "invalid", "Invalid snapshot request.");
        return fail(503, "unavailable", "Snapshot retirement unavailable. Retry the same snapshot ID.");
      }
      if (error instanceof DockerHostPinned) return fail(VAULT_STATUS[error.code], error.code, error.message);
      if (error instanceof DockerLimitsRefused)
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: error.code === "invalid_request" ? 400 : 409, headers },
        );
      // A drain is a typed state refusal so the dashboard can show the uninstall reason, not a generic conflict.
      if (error instanceof DockerHostUpgradeRequired) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: API_FAILURE_STATUS[error.code], headers },
        );
      }
      if (error instanceof DockerHostDraining)
        return Response.json({ error: { code: error.code, message: error.message } }, { status: 409, headers });
      return Response.json(
        {
          error:
            error instanceof DockerHostDenied
              ? "docker_host_denied"
              : error instanceof Error && "code" in error
                ? "snapshot_request_refused"
                : "docker_host_unavailable",
        },
        {
          status:
            error instanceof DockerHostDenied
              ? owner
                ? 403
                : 401
              : error instanceof InvalidInput || error instanceof SyntaxError
                ? 400
                : error instanceof Error && "code" in error
                  ? ((
                      { invalid: 400, invalid_config: 400, forbidden: 403, not_found: 404, conflict: 409 } as Record<
                        string,
                        number
                      >
                    )[String(error.code)] ?? 503)
                  : 503,
          headers,
        },
      );
    }
  };
  return route;
}

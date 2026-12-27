import { createHash } from "node:crypto";
import type {
  DOCKER_HOST_TELEMETRY_FAILURE_REASONS,
  DockerJobFailureReason,
  DockerSnapshotBuildProgress,
} from "../../core/src/docker-api.ts";
import { DOCKER_DISK_FLOOR_BYTES, DockerDiskFloorError } from "../../core/src/docker-disk-policy.ts";
import {
  type BootstrapDescriptor,
  canonicalDockerHostJob,
  type DockerHostJob,
  dockerMachineJobId,
  parseDockerHostJob,
} from "../../core/src/docker-host-job.ts";
import {
  type DockerHostPollResponse,
  type DockerHostResultTelemetry,
  MAX_DOCKER_EXIT_CODE,
} from "../../core/src/docker-host-wire.ts";
import {
  DockerMachineError,
  type DockerMachineExecutionRequest,
  type DockerMachineRequest,
  type DockerMachineState,
  DockerMountPreparationInterrupted,
  DockerMountRecheckInterrupted,
  dockerPhaseMs,
} from "../../core/src/docker-machine.ts";
import type { DockerSandboxLimits } from "../../core/src/docker-resource-policy.ts";
import {
  DockerSnapshotBaselineError,
  type DockerSnapshotBuildReceipt,
  DockerSnapshotMissingRefError,
  type ReportSnapshotBuildProgress,
} from "../../core/src/docker-snapshot-build.ts";

import type { SnapshotBaselineTool } from "../../core/src/snapshot-baseline.ts";

export type Job = DockerHostJob;
type StartupFailureReason = (typeof DOCKER_HOST_TELEMETRY_FAILURE_REASONS)[number];
type LegacyFailureReason = Exclude<DockerJobFailureReason, StartupFailureReason>;
export type Receipt = {
  requestId: string;
  request: DockerMachineRequest;
  outcome?: "completed" | "failed";
  actorRefused?: true;
  reason?: LegacyFailureReason;
  retentionProofPending?: true;
  expired?: true;
  cleaned?: true;
  expiryReported?: true;
  expiryOutputsPending?: true;
  physicalExpiresAt?: number;
  bootstrapOutcome?: "completed" | "failed";
  legacyBootstrapFailure?: "pending" | "acknowledged";
  telemetry?: DockerHostResultTelemetry & { failureReason?: StartupFailureReason };
} & (
  | { operation: "delete" | "deleteDurableVolume" }
  | { operation: "create"; machineId?: string; stateRequired?: true; preparationPending?: true }
  | { operation: "stop"; machineId?: string; absentMachineId?: string }
  | { operation: "bootstrap" | "resume" | "deletePhysical"; inputHash: string }
  | { operation: "restore"; inputHash: string; predecessorKey: string; machineId?: string }
  | {
      operation: "buildSnapshot";
      inputHash: string;
      imageId?: string;
      baselineVersion?: number;
      baselineTool?: SnapshotBaselineTool;
      missingRefIndex?: number;
    }
);
export type State = {
  server: string;
  installationId: string;
  hostId: string;
  hostToken: string;
  receipts: Receipt[];
  retired?: [
    requestId: string,
    hash: string,
    generation: string,
    machineHash: string,
    operation: Receipt["operation"],
    outcome: "completed" | "failed",
    reason: LegacyFailureReason | null,
    imageId: string | null,
    baselineVersion?: number | null,
    baselineTool?: SnapshotBaselineTool | null,
    missingRefIndex?: number | null,
    machineId?: string | null,
    absentMachineId?: string | null,
    bootstrapOutcome?: Receipt["bootstrapOutcome"],
    telemetry?: Receipt["telemetry"],
    legacyBootstrapFailure?: true,
    actor?: { actorId: string; cleaned?: true; stateRequired?: true; preparationPending?: true; actorRefused?: true },
  ][];
  cleanupLimit?: number;
  retention?: {
    request: DockerMachineRequest;
    requestId: string;
    deadline: number;
    observedStoppedAt?: number;
    cleanupAuthorized?: true;
    deleted?: true;
    cleanupReason?: "retention_elapsed" | "disk_pressure";
  }[];
  cleanupGenerations?: string[];
  resumeClaims?: { requestId: string; sandboxId: string; generation: string; accepted: boolean; active: boolean }[];
  retentionSeconds?: number;
  retentionPolicyFromServer?: true;
  retentionScanAfter?: string;
  retentionDeleteAfter?: string;
  retentionReportAfter?: string;
  lastPollAt?: string;
  activeTtl?: string[];
  expiryReportAfter?: string;
  retentionProofAfter?: string;
  legacyBootstrapCleanupAfter?: string;
};
export interface Store {
  load(): Promise<State>;
  save(state: State): Promise<void>;
}
export interface Api {
  register(server: string, token: string, installationId: string): Promise<{ hostId: string; hostToken: string }>;
  poll(
    state: State,
    options?: {
      skipSnapshots?: boolean;
      signal?: AbortSignal;
      saturated?: true;
      waitSeconds?: number;
      running?: string[];
      preferStartup?: boolean;
      updateResult?: string;
      updateHealth?: true;
    },
  ): Promise<DockerHostPollResponse & { retainedStopProof?: true | undefined }>;
  result(state: State, receipt: Receipt, expired?: true, retained?: true): Promise<void | "legacy-bootstrap-failure">;
  snapshotProgress?(
    state: State,
    requestId: string,
    generation: string,
    progress: DockerSnapshotBuildProgress,
  ): Promise<void>;
  retainedOutputs?(state: State, requestId: string, read: () => Promise<Uint8Array<ArrayBuffer> | null>): Promise<void>;
  claim?(state: State, requestId: string, accepted: boolean): Promise<void>;
  cleaned?(state: State, requestId: string, reason?: "retention_elapsed" | "disk_pressure"): Promise<void>;
}
export interface Executor {
  diskFreeBytes?(): Promise<number | null>;
  cleanupImages?(): Promise<void>;
  configureLimits?(limits: DockerSandboxLimits | undefined): void;
  buildSnapshot?(
    job: Extract<Job, { operation: "buildSnapshot" }>,
    recoverOnly?: boolean,
    report?: ReportSnapshotBuildProgress,
  ): Promise<DockerSnapshotBuildReceipt>;
  inspectState?(request: DockerMachineRequest): Promise<DockerMachineState | null>;
  isDockerAvailable?(): Promise<boolean>;
  startRuntime?(request: DockerMachineRequest, bootstrap: BootstrapDescriptor): Promise<unknown>;
  resume?(request: DockerMachineExecutionRequest): Promise<unknown>;
  restore?(
    request: DockerMachineExecutionRequest,
    predecessor: Extract<Job, { operation: "restore" }>["predecessor"],
  ): Promise<unknown>;
  reconcileRestore?(
    request: DockerMachineRequest,
    predecessor: Extract<Job, { operation: "restore" }>["predecessor"],
  ): Promise<string | null>;
  create(request: DockerMachineExecutionRequest): Promise<unknown>;
  deleteDurableVolume?(request: DockerMachineRequest): Promise<void>;
  stop(request: DockerMachineRequest, machineId?: string): Promise<unknown>;
  delete(
    request: DockerMachineRequest,
    target?: { scope: "physical-only" | "physical-and-retained"; machineId: string },
  ): Promise<unknown>;
  stopIfExpired(request: DockerMachineRequest): Promise<unknown>;
  deleteStopped?(request: DockerMachineRequest): Promise<void>;
  isRunning?(request: DockerMachineRequest): Promise<boolean>;
  isAbsent?(request: DockerMachineRequest): Promise<boolean>;
  stoppedAt?(request: DockerMachineRequest): Promise<number | null>;
  isStopped?(request: DockerMachineRequest): Promise<boolean>;
  isRetainedStop?(request: DockerMachineRequest): Promise<boolean>;
}
export function createExpiryOutputSweep(
  store: Store,
  upload: NonNullable<Api["retainedOutputs"]>,
  read: (request: DockerMachineRequest) => Promise<Uint8Array<ArrayBuffer> | null>,
  now = Date.now,
) {
  let pending: Promise<void> | undefined;
  let after: string | undefined;
  const retryAfter = new Map<string, number>();
  async function capture() {
    const state = await store.load();
    const candidates = state.receipts.filter(
      (item) => item.expiryReported && !item.cleaned && item.expiryOutputsPending,
    );
    const ids = new Set(candidates.map(({ requestId }) => requestId));
    for (const id of retryAfter.keys()) if (!ids.has(id)) retryAfter.delete(id);
    const cursor = candidates.findIndex((receipt) => receipt.requestId === after);
    const time = now();
    const receipt = [...candidates.slice(cursor + 1), ...candidates.slice(0, cursor + 1)].find(
      ({ requestId }) => (retryAfter.get(requestId) ?? 0) <= time,
    );
    if (!receipt) return;
    after = receipt.requestId;
    retryAfter.set(receipt.requestId, time + 120_000);
    await upload(state, receipt.requestId, () => read(receipt.request));
    await exclusive(store, async () => {
      const current = await store.load();
      const target = current.receipts.find((item) => item.requestId === receipt.requestId);
      if (!target || target.cleaned) return;
      delete target.expiryOutputsPending;
      await store.save(current);
    });
    retryAfter.delete(receipt.requestId);
  }
  return {
    sweep() {
      pending ??= capture()
        .catch(() => {})
        .finally(() => {
          pending = undefined;
        });
    },
    async drain() {
      await pending;
    },
  };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function validId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}
export function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
export function serverOrigin(server: string): string {
  const url = new URL(server);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("Invalid server origin");
  return url.origin;
}
function fingerprint(job: Pick<Job, "request">): string {
  const r = job.request;
  return JSON.stringify([
    r.sandboxId,
    r.generation,
    r.image,
    r.ttlSeconds,
    ...(r.expiresAt === undefined ? [] : [r.expiresAt]),
    ...(r.snapshot ? [r.snapshot] : []),
    ...(r.durableVolume ? [r.durableVolume] : []),
  ]);
}

const operations = new Set<Receipt["operation"]>([
  "create",
  "bootstrap",
  "stop",
  "delete",
  "deletePhysical",
  "deleteDurableVolume",
  "resume",
  "restore",
  "buildSnapshot",
]);

export function validateLedger(state: State) {
  const invalid = () => {
    throw Error("Invalid host ledger");
  };
  const identities = new Set<string>();
  const bindings = new Map<string, string>();
  const flag = (value: unknown) => value === undefined || value === true;
  const failedStartup = (operation: Receipt["operation"], outcome: Receipt["outcome"]) =>
    (operation === "create" || operation === "bootstrap") && outcome === "failed";
  function bind(key: string, hash: string, actorId?: string) {
    const binding = hash + (actorId ?? "");
    if (bindings.has(key) && bindings.get(key) !== binding) invalid();
    bindings.set(key, binding);
  }
  if (
    (state.retired !== undefined && !Array.isArray(state.retired)) ||
    (state.retention !== undefined && !Array.isArray(state.retention)) ||
    state.retention?.some(
      (entry) =>
        !flag(entry.deleted) ||
        !flag(entry.cleanupAuthorized) ||
        (entry.request.durableVolume && ("operation" in entry || !Number.isFinite(entry.deadline))),
    )
  )
    invalid();
  for (const record of state.retired ?? []) {
    if (
      !Array.isArray(record) ||
      record.length < 8 ||
      record.length > 17 ||
      !flag(record[16]?.cleaned) ||
      !flag(record[16]?.stateRequired) ||
      (record[16]?.stateRequired && record[4] !== "create") ||
      !flag(record[16]?.preparationPending) ||
      (record[16]?.preparationPending &&
        (record[4] !== "create" ||
          record[5] !== "failed" ||
          record[11] != null ||
          record[13] != null ||
          record[15] != null ||
          record[16].stateRequired ||
          record[16].actorRefused)) ||
      !flag(record[16]?.actorRefused) ||
      (record[16]?.actorRefused &&
        (!failedStartup(record[4], record[5]) || record[11] != null || record[16].stateRequired)) ||
      (record[16] &&
        Object.keys(record[16]).some(
          (key) => !["actorId", "cleaned", "stateRequired", "preparationPending", "actorRefused"].includes(key),
        )) ||
      (record[16] && ["resume", "restore", "buildSnapshot"].includes(record[4])) ||
      (record[12] != null && (record[4] !== "stop" || !validToken(record[12]))) ||
      !validId(record[0]) ||
      identities.has(record[0]) ||
      !validToken(record[1]) ||
      !validToken(record[2]) ||
      !validToken(record[3]) ||
      !operations.has(record[4]) ||
      (record[5] !== "failed" && record[5] !== "completed") ||
      ((record[16] !== undefined || record[4] === "deleteDurableVolume") && !validId(record[16]?.actorId))
    )
      invalid();
    identities.add(record[0]);
    bind(record[2], record[3], record[16]?.actorId);
  }
  for (const receipt of state.receipts) {
    const { requestId, operation, outcome } = receipt;
    if (
      !operations.has(operation) ||
      identities.has(requestId) ||
      !flag(receipt.cleaned) ||
      !flag(receipt.expired) ||
      !flag(receipt.actorRefused) ||
      (receipt.actorRefused &&
        (!receipt.request.durableVolume ||
          !failedStartup(operation, outcome) ||
          "machineId" in receipt ||
          "stateRequired" in receipt)) ||
      ("absentMachineId" in receipt && (operation !== "stop" || !validToken(receipt.absentMachineId))) ||
      ("stateRequired" in receipt &&
        (operation !== "create" || !receipt.request.durableVolume || !flag(receipt.stateRequired))) ||
      ("preparationPending" in receipt &&
        (receipt.preparationPending !== true ||
          operation !== "create" ||
          outcome !== "failed" ||
          !receipt.request.durableVolume?.initialize ||
          "machineId" in receipt ||
          receipt.bootstrapOutcome ||
          receipt.legacyBootstrapFailure ||
          receipt.stateRequired ||
          receipt.actorRefused)) ||
      (outcome !== undefined && outcome !== "failed" && outcome !== "completed") ||
      (operation === "deleteDurableVolume" &&
        requestId !== dockerMachineJobId(receipt.request.generation, operation)) ||
      (receipt.request.durableVolume &&
        (operation === "resume" || operation === "restore" || operation === "buildSnapshot"))
    )
      invalid();
    identities.add(requestId);
  }
  for (const item of [...state.receipts, ...(state.retention ?? [])]) {
    const operation = "operation" in item && item.operation === "deleteDurableVolume" ? item.operation : "create";
    item.request = parseDockerHostJob({ requestId: item.requestId, request: item.request, operation }).request;
    bind(generationKey(item.request), digest(fingerprint(item)), item.request.durableVolume?.actorId);
  }
}

function updateActiveTtl(state: State, receipt: Receipt): void {
  const active = state.activeTtl;
  if (!active || receipt.actorRefused) return;
  const same = (id: string) => {
    const other = state.receipts.find((item) => item.requestId === id);
    return (
      other?.request.sandboxId === receipt.request.sandboxId && other.request.generation === receipt.request.generation
    );
  };
  if (
    receipt.cleaned ||
    receipt.expired ||
    ((receipt.operation === "stop" || receipt.operation === "delete") && receipt.outcome === "completed")
  ) {
    state.activeTtl = active.filter((id) => !same(id));
  } else if (
    (receipt.operation === "create" ||
      receipt.operation === "bootstrap" ||
      receipt.operation === "resume" ||
      receipt.operation === "restore") &&
    !active.some(same) &&
    !state.receipts.some(
      (item) =>
        item.expired &&
        item.request.sandboxId === receipt.request.sandboxId &&
        item.request.generation === receipt.request.generation,
    )
  ) {
    active.push(receipt.requestId);
  }
}
function initialActiveTtl(state: State) {
  const initialized = { ...state, activeTtl: [] as string[] };
  const terminal = new Set<string>();
  const stopped = new Set<string>();
  const resumed = new Set(state.receipts.filter((r) => r.operation === "resume").map((r) => generationKey(r.request)));
  for (const retired of state.retired ?? []) {
    if (retired[16]?.actorRefused) continue;
    if ((retired[4] === "stop" || retired[4] === "delete") && retired[5] !== "completed") continue;
    if (retired[4] === "stop") stopped.add(retired[2]);
    else if (retired[4] !== "buildSnapshot" && retired[4] !== "deletePhysical" && retired[4] !== "deleteDurableVolume")
      terminal.add(retired[2]);
  }
  for (const receipt of state.receipts) {
    const key = generationKey(receipt.request);
    if (terminal.has(key) || (stopped.has(key) && !resumed.has(key))) continue;
    updateActiveTtl(initialized, receipt);
  }
  return initialized.activeTtl;
}

export async function register(store: Store, api: Api, server: string, token: string): Promise<void> {
  if (!validToken(token)) throw new Error("Invalid registration token");
  const origin = serverOrigin(server);
  const installationId = crypto.randomUUID();
  const result = await api.register(origin, token, installationId);
  if (!validId(result.hostId) || !validToken(result.hostToken)) throw new Error("Invalid host registration");
  await store.save({
    server: origin,
    installationId,
    hostId: result.hostId,
    hostToken: result.hostToken,
    receipts: [],
  });
}
const PHYSICAL_EXPIRY_CONCURRENCY = 4;

export function createPhysicalExpirySweep(store: Store, executor: Executor, now = Date.now) {
  const pending = new Map<string, Promise<unknown>>();
  const queued = new Map<string, DockerMachineRequest>();
  let closed = false;

  function stopIfExpired(request: DockerMachineRequest) {
    const key = generationKey(request);
    const existing = pending.get(key);
    if (existing) return existing;
    if (closed || pending.size >= PHYSICAL_EXPIRY_CONCURRENCY) return Promise.resolve(false);
    queued.delete(key);
    const task: Promise<unknown> = Promise.resolve()
      .then(() => executor.stopIfExpired(request))
      .finally(() => {
        pending.delete(key);
        pump();
      });
    pending.set(key, task);
    return task;
  }

  function pump() {
    for (const request of queued.values()) {
      if (pending.size >= PHYSICAL_EXPIRY_CONCURRENCY) break;
      void stopIfExpired(request).catch(() => {});
    }
  }

  return {
    stopIfExpired,
    close() {
      closed = true;
      queued.clear();
    },
    async sweep(): Promise<void> {
      const state = await store.load();
      if (closed) return;
      const candidates = new Map<string, DockerMachineRequest>();
      const active = state.activeTtl ? new Set(state.activeTtl) : undefined;
      const deadlines = verifiedPhysicalDeadlines(state);
      const time = now();
      for (const receipt of state.receipts) {
        if (receipt.actorRefused || (active && !active.has(receipt.requestId))) continue;
        if (
          !receipt.expired &&
          (receipt.operation === "create" ||
            receipt.operation === "bootstrap" ||
            receipt.operation === "resume" ||
            receipt.operation === "restore")
        ) {
          const key = generationKey(receipt.request);
          if (!pending.has(key) && (deadlines.get(key) ?? 0) <= time) candidates.set(key, receipt.request);
        }
      }
      for (const key of queued.keys()) if (!candidates.has(key)) queued.delete(key);
      for (const [key, request] of candidates) queued.set(key, request);
      pump();
    },
    async drain(): Promise<void> {
      while (pending.size) await Promise.allSettled(pending.values());
    },
  };
}

function verifiedPhysicalDeadlines(state: State) {
  const deadlines = new Map<string, number>();
  for (const { request, physicalExpiresAt } of state.receipts) {
    if (physicalExpiresAt !== undefined) deadlines.set(generationKey(request), physicalExpiresAt);
  }
  return deadlines;
}

export type TickOutcome = "worked" | "held" | "busy" | "idle" | { deferredArchive: string };
type IterationPhase = "admission" | "poll" | "resume_claim" | "job_decode" | "job";
export type TickOptions = {
  stopping?: () => boolean;
  pollSignal?: AbortSignal | undefined;
  phase?: (phase: IterationPhase) => void;
  monotonicNow?: () => number;
  waitSeconds?: number;
  running?: ReadonlySet<string>;
  sandboxes?: ReadonlySet<string>;
  actors?: ReadonlySet<string>;
  snapshots?: ReadonlySet<string>;
  deferUncertain?: ReadonlySet<string>;
  preferStartup?: boolean;
  restoreConflicts?: Map<string, string>;
  update?: ((state: State, target: string | undefined) => Promise<boolean>) | undefined;
  updateResult?: (() => string | undefined) | undefined;
  dispatch?: (job: Job, work: Promise<void>) => void;
  executed?: (job: Job) => void;
};

const ledgers = new WeakMap<Store, Promise<void>>();
async function acquire(store: Store): Promise<() => void> {
  const previous = ledgers.get(store) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  ledgers.set(
    store,
    previous.then(() => next),
  );
  await previous;
  return release;
}
async function exclusive<T>(store: Store, work: () => Promise<T>): Promise<T> {
  const release = await acquire(store);
  try {
    return await work();
  } finally {
    release();
  }
}

type AdmissionLock = { release: () => void; housekeepingDone: Promise<void>; work?: Promise<void> };

export async function tick(
  store: Store,
  api: Api,
  executor: Executor,
  skipSnapshots = false,
  now = Date.now,
  options: TickOptions = {},
): Promise<TickOutcome> {
  const housekeeping = Promise.withResolvers<void>();
  const lock: AdmissionLock = { release: await acquire(store), housekeepingDone: housekeeping.promise };
  try {
    return await admitLocked(store, api, executor, skipSnapshots, now, options, lock);
  } finally {
    lock.release();
    housekeeping.resolve();
    await lock.work;
  }
}

export const DOCKER_HOST_CONCURRENT_JOBS = 4;
export const DOCKER_HOST_POLL_WAIT_SECONDS = 20;
const MAX_POLL_EXCLUSIONS = 16;
export const DOCKER_HOST_IDLE_MS = 20_000;
export const DOCKER_HOST_HEARTBEAT_MS = 25_000;

export async function runJobs(
  store: Store,
  api: Api,
  executor: Executor,
  loop: {
    stopping(): boolean;
    pollSignal?: AbortSignal;
    sleep(ms: number): Promise<unknown>;
    beforeTick?(): Promise<void>;
    update?: TickOptions["update"];
    updateResult?: TickOptions["updateResult"];
    failed?(what: "tick" | "job", phase: IterationPhase, error: unknown): void;
    now?: () => number;
  },
): Promise<void> {
  const running = new Map<string, Promise<void>>();
  const live = {
    running: new Set<string>(),
    sandboxes: new Set<string>(),
    actors: new Set<string>(),
    snapshots: new Set<string>(),
  };
  const sandboxOwners = new Map<string, string>();
  const releaseSandbox = (job: Job) => {
    if (sandboxOwners.get(job.request.sandboxId) !== job.requestId) return;
    sandboxOwners.delete(job.request.sandboxId);
    live.sandboxes.delete(job.request.sandboxId);
    if (job.request.durableVolume) live.actors.delete(job.request.durableVolume.actorId);
  };
  let finished = 0;
  const deferUncertain = new Map<string, "cleanup" | "restore" | "archive">();
  const restoreConflicts = new Map<string, string>();
  const settled = () => Promise.race(running.values());
  try {
    while (!loop.stopping()) {
      await loop.beforeTick?.();
      if (loop.stopping()) break;
      const finishedBefore = finished;
      const excluded = new Set(deferUncertain.keys());
      const preferStartup =
        deferUncertain.size >= MAX_POLL_EXCLUSIONS - running.size &&
        [...deferUncertain.values()].some((kind) => kind !== "restore");
      for (const [id, kind] of deferUncertain) if (preferStartup || kind === "restore") deferUncertain.delete(id);
      let outcome: TickOutcome;
      let phase: IterationPhase = "admission";
      try {
        outcome = await tick(store, api, executor, live.snapshots.size > 0, loop.now ?? Date.now, {
          stopping: () => loop.stopping(),
          pollSignal: loop.pollSignal,
          phase(next) {
            phase = next;
          },
          waitSeconds: DOCKER_HOST_POLL_WAIT_SECONDS,
          ...live,
          deferUncertain: excluded,
          preferStartup,
          restoreConflicts,
          update: loop.update,
          updateResult: loop.updateResult,
          executed: releaseSandbox,
          dispatch(job, work) {
            const done = work
              .catch((error) => {
                if (isUncertainDockerFailure(job.operation, error) && deferUncertain.size < MAX_POLL_EXCLUSIONS)
                  deferUncertain.set(job.requestId, job.operation === "restore" ? "restore" : "cleanup");
                loop.failed?.("job", "job", error);
              })
              .finally(() => {
                running.delete(job.requestId);
                live.running.delete(job.requestId);
                releaseSandbox(job);
                live.snapshots.delete(job.requestId);
                finished++;
              });
            running.set(job.requestId, done);
            live.running.add(job.requestId);
            live.sandboxes.add(job.request.sandboxId);
            if (job.request.durableVolume) live.actors.add(job.request.durableVolume.actorId);
            sandboxOwners.set(job.request.sandboxId, job.requestId);
            if (job.operation === "buildSnapshot") live.snapshots.add(job.requestId);
          },
        });
      } catch (error) {
        loop.failed?.("tick", phase, error);
        outcome = "idle";
      }
      if (loop.stopping()) break;
      if (typeof outcome === "object") {
        if (!preferStartup && deferUncertain.size < MAX_POLL_EXCLUSIONS) {
          deferUncertain.set(outcome.deferredArchive, "archive");
          continue;
        }
        outcome = "busy";
      }
      if (outcome === "held" || outcome === "idle") deferUncertain.clear();
      if (outcome === "worked")
        for (const [id, kind] of deferUncertain) if (kind === "archive") deferUncertain.delete(id);
      if (outcome === "busy" && finished !== finishedBefore) continue;
      if (outcome === "busy" && running.size) await Promise.race([settled(), loop.sleep(DOCKER_HOST_IDLE_MS)]);
      else if (outcome === "busy" || outcome === "idle") await loop.sleep(DOCKER_HOST_IDLE_MS);
    }
  } finally {
    await Promise.all(running.values());
  }
}

async function admitLocked(
  store: Store,
  api: Api,
  executor: Executor,
  skipSnapshots: boolean,
  now: () => number,
  options: TickOptions,
  lock: AdmissionLock,
): Promise<TickOutcome> {
  const saturated = (options.running?.size ?? 0) >= DOCKER_HOST_CONCURRENT_JOBS;
  if (options.stopping?.()) return "idle";
  let state = await store.load();
  state.retention ??= [];
  let baseline = JSON.stringify(state);
  function fenceLegacyCleanup(ledger: State) {
    const generations = new Set(
      ledger.receipts
        .filter((receipt) => receipt.legacyBootstrapFailure && !receipt.cleaned)
        .map((receipt) => generationKey(receipt.request)),
    );
    ledger.retention = (ledger.retention ?? []).filter((entry) => !generations.has(generationKey(entry.request)));
    return generations;
  }
  let legacyCleanupGenerations = fenceLegacyCleanup(state);
  const saveIfChanged = async () => {
    if (JSON.stringify(state) === baseline) return;
    await store.save(state);
    baseline = JSON.stringify(state);
  };
  const retentionSeconds = state.retentionSeconds ?? 86400;
  if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 0) throw Error("Invalid retention policy");
  const deadline = (request: DockerMachineRequest, stoppedAt: number) => {
    const retainedUntil = stoppedAt + (state.retentionSeconds ?? 86400) * 1000;
    return state.retentionPolicyFromServer || request.expiresAt === undefined
      ? retainedUntil
      : Math.min(retainedUntil, request.expiresAt);
  };
  for (const entry of state.retention) {
    entry.observedStoppedAt ??= entry.deadline - retentionSeconds * 1000;
    if (!entry.deleted) entry.deadline = deadline(entry.request, entry.observedStoppedAt);
  }
  const restoreStillRecoverable = (receipt: Receipt) =>
    options.running?.has(receipt.requestId) || (receipt.request.expiresAt ?? 0) > now();
  const readyForRetention = (receipt: Receipt) =>
    receipt.outcome !== undefined || (receipt.operation === "restore" && !restoreStillRecoverable(receipt));
  const expired = (ledger: State) =>
    new Set(
      [...ledger.receipts, ...(ledger.retention ?? [])]
        .filter((receipt) => receipt.request.expiresAt !== undefined && receipt.request.expiresAt <= now())
        .map((receipt) => generationKey(receipt.request)),
    );
  let expiredGenerations = expired(state);
  let releasedClaim = false;
  for (const claim of state.resumeClaims ?? []) {
    if (claim.active && expiredGenerations.has(generationKey(claim))) {
      claim.active = false;
      releasedClaim = true;
    }
  }
  if (releasedClaim) await store.save(state);
  if (executor.isStopped && !saturated) {
    const candidates = new Map<string, Receipt>();
    const deleted = deletedGenerations(state);
    for (const receipt of state.receipts) {
      if (
        receipt.actorRefused ||
        receipt.cleaned ||
        legacyCleanupGenerations.has(generationKey(receipt.request)) ||
        deleted.has(generationKey(receipt.request)) ||
        receipt.operation === "buildSnapshot" ||
        receipt.operation === "delete" ||
        receipt.operation === "deleteDurableVolume" ||
        receipt.operation === "deletePhysical"
      )
        continue;
      candidates.set(generationKey(receipt.request), receipt);
    }
    const values = [...candidates.values()].filter(readyForRetention);
    const after = values.findIndex((receipt) => receipt.requestId === state.retentionScanAfter);
    const receipt = values[(after + 1) % values.length];
    if (receipt) {
      state.retentionScanAfter = receipt.requestId;
      const key = generationKey(receipt.request);
      const scheduled = state.retention.find((entry) => generationKey(entry.request) === key);
      try {
        const absent = (await executor.isAbsent?.(receipt.request)) === true;
        const stopped = absent || (await executor.isStopped(receipt.request));
        if (absent && scheduled) scheduled.deleted = true;
        if (!stopped && scheduled && !scheduled.deleted && (await executor.isRunning?.(receipt.request)) === true) {
          state.retention = state.retention.filter((entry) => entry !== scheduled);
          await store.save(state);
        }
        if (
          stopped &&
          !scheduled &&
          !state.resumeClaims?.some((claim) => claim.active && claim.accepted && generationKey(claim) === key)
        ) {
          state.retention.push({
            request: receipt.request,
            requestId: receipt.requestId,
            deadline: deadline(receipt.request, now()),
            observedStoppedAt: now(),
            ...(absent ? { deleted: true as const } : {}),
          });
          await store.save(state);
        }
      } catch {}
    }
  }
  const exclusions = new Set(options.running);
  for (const requestId of options.deferUncertain ?? []) exclusions.add(requestId);
  if (options.restoreConflicts?.size) {
    const pending = new Set(
      state.receipts
        .filter((receipt) => receipt.operation === "restore" && !receipt.outcome && restoreStillRecoverable(receipt))
        .map((receipt) => receipt.requestId),
    );
    for (const [requestId, owner] of options.restoreConflicts) {
      if (pending.has(owner)) exclusions.add(requestId);
      else options.restoreConflicts.delete(requestId);
    }
  }
  const excludedRequestIds = [...exclusions].slice(0, MAX_POLL_EXCLUSIONS);
  const reload = Boolean(options.running?.size || api.retainedOutputs);
  if (reload) await saveIfChanged();
  if (options.stopping?.()) return "idle";
  lock.release();
  const updateResult = options.updateResult?.();
  let polled: Awaited<ReturnType<Api["poll"]>> | undefined;
  let pollFailure: { phase: "poll" | "resume_claim"; error: unknown } | undefined;
  try {
    polled = await api.poll(state, {
      ...(options.pollSignal && { signal: options.pollSignal }),
      skipSnapshots,
      ...(saturated ? { saturated: true } : {}),
      ...(updateResult ? { updateResult } : {}),
      ...(options.waitSeconds === undefined
        ? {}
        : {
            waitSeconds: options.waitSeconds,
            running: excludedRequestIds,
            ...(options.preferStartup ? { preferStartup: true } : {}),
          }),
    });
    if (options.stopping?.() || (await options.update?.(state, polled.targetVersion))) return "idle";
  } catch (error) {
    pollFailure = { phase: "poll", error };
  } finally {
    lock.release = await acquire(store);
  }
  if (options.stopping?.()) return "idle";
  if (reload) {
    state = await store.load();
    if (options.stopping?.()) return "idle";
    state.retention ??= [];
    baseline = JSON.stringify(state);
    legacyCleanupGenerations = fenceLegacyCleanup(state);
    expiredGenerations = expired(state);
  }
  if (polled) {
    const at = now();
    const elapsed = state.lastPollAt ? at - Date.parse(state.lastPollAt) : Number.NaN;
    if (!(elapsed >= 0 && elapsed < DOCKER_HOST_HEARTBEAT_MS)) state.lastPollAt = new Date(at).toISOString();
  }
  if (saturated) {
    if (pollFailure) {
      options.phase?.(pollFailure.phase);
      throw pollFailure.error;
    }
    await saveIfChanged();
    return "busy";
  }
  const afterLegacyCleanup = state.receipts.findIndex((entry) => entry.requestId === state.legacyBootstrapCleanupAfter);
  const pendingLegacyCleanup = [
    ...state.receipts.slice(afterLegacyCleanup + 1),
    ...state.receipts.slice(0, afterLegacyCleanup + 1),
  ].find(
    (entry) =>
      entry.legacyBootstrapFailure &&
      !entry.cleaned &&
      entry.requestId !== polled?.job?.requestId &&
      entry.requestId !== polled?.restoreRecovery?.requestId &&
      !options.sandboxes?.has(entry.request.sandboxId),
  );
  if (pendingLegacyCleanup) {
    state.legacyBootstrapCleanupAfter = pendingLegacyCleanup.requestId;
    try {
      await store.save(state);
      await settleLegacyBootstrapFailure(state, pendingLegacyCleanup);
    } catch {}
  }
  if (options.stopping?.()) return "idle";
  if (polled?.restoreRecovery && executor.reconcileRestore) {
    const recovery = parseDockerHostJob(polled.restoreRecovery);
    if (recovery.operation !== "restore") throw Error("Invalid restore reconciliation");
    if (!options.running?.has(recovery.requestId) && !options.sandboxes?.has(recovery.request.sandboxId)) {
      const inputHash = createHash("sha256")
        .update(JSON.stringify({ requestId: recovery.requestId, input: canonicalDockerHostJob(recovery) }))
        .digest("hex");
      let receipt = state.receipts.find((entry) => entry.requestId === recovery.requestId);
      if (receipt && (receipt.operation !== "restore" || receipt.inputHash !== inputHash))
        throw Error("Changed restore reconciliation");
      const retired = state.retired?.find((entry) => entry[0] === recovery.requestId);
      if (!receipt && retired) {
        receipt = replayRetired(recovery, inputHash, retired);
      } else if (!receipt?.outcome) {
        const machineId = await executor.reconcileRestore(recovery.request, recovery.predecessor);
        receipt = {
          requestId: recovery.requestId,
          request: recovery.request,
          operation: "restore",
          inputHash,
          predecessorKey: generationKey(recovery.predecessor.request),
          outcome: machineId ? "completed" : "failed",
          ...(machineId ? { machineId } : {}),
        };
        state.receipts = state.receipts.filter((entry) => entry.requestId !== recovery.requestId);
        state.receipts.push(receipt);
        updateActiveTtl(state, receipt);
        await store.save(state);
      }
      await reportReceipt(state, receipt, true);
    }
  }
  const restoreHolds = new Map<string, string>();
  for (const receipt of state.receipts) {
    if (receipt.operation === "restore" && !receipt.outcome && restoreStillRecoverable(receipt)) {
      restoreHolds.set(receipt.predecessorKey, receipt.requestId);
      restoreHolds.set(generationKey(receipt.request), receipt.requestId);
    }
  }
  let unacknowledged = 0;
  for (const intent of polled?.resumeClaims ?? []) {
    if (options.stopping?.()) return "idle";
    state.resumeClaims ??= [];
    let claim = state.resumeClaims.find((item) => item.requestId === intent.requestId);
    if (!claim) {
      const key = generationKey(intent);
      const lost =
        restoreHolds.has(key) ||
        expiredGenerations.has(key) ||
        state.cleanupGenerations?.includes(key) ||
        state.retention.some(
          (entry) => generationKey(entry.request) === key && (entry.cleanupAuthorized || entry.deleted),
        ) ||
        state.receipts.some(
          (receipt) =>
            generationKey(receipt.request) === key &&
            (receipt.request.durableVolume ||
              receipt.cleaned ||
              receipt.operation === "delete" ||
              (receipt.operation === "deletePhysical" && receipt.outcome !== "failed")),
        ) ||
        state.retired?.some(
          (receipt) =>
            receipt[2] === key &&
            (receipt[16] || receipt[4] === "delete" || (receipt[4] === "deletePhysical" && receipt[5] === "completed")),
        );
      claim = { ...intent, accepted: !lost, active: !lost };
      state.resumeClaims.push(claim);
      if (claim.accepted) state.retention = state.retention.filter((entry) => generationKey(entry.request) !== key);
      await store.save(state);
    }
    if (expiredGenerations.has(generationKey(claim))) {
      unacknowledged++;
      continue;
    }
    try {
      await api.claim?.(state, claim.requestId, claim.accepted);
    } catch (error) {
      pollFailure = { phase: "resume_claim", error };
    }
  }
  const claimed = new Set<string>();
  for (const request of polled?.pendingStarts ?? []) {
    const key = generationKey(request);
    if (!expiredGenerations.has(key)) claimed.add(key);
  }
  let job: Job | undefined;
  if (polled?.job) {
    try {
      const observed = parseDockerHostJob(polled.job);
      job = observed;
      if (observed.operation === "bootstrap" || observed.operation === "resume")
        if (!expiredGenerations.has(generationKey(observed.request))) claimed.add(generationKey(observed.request));
    } catch {}
  }
  const restoreDeliveryKeys = new Set<string>();
  if (
    job?.operation === "restore" &&
    (job.request.expiresAt ?? 0) > now() &&
    !state.receipts.some((receipt) => receipt.requestId === job?.requestId && receipt.outcome) &&
    !state.retired?.some((receipt) => receipt[0] === job?.requestId)
  ) {
    restoreDeliveryKeys.add(generationKey(job.request));
    restoreDeliveryKeys.add(generationKey(job.predecessor.request));
  }
  const protectedByRestore = (key: string) => restoreHolds.has(key) || restoreDeliveryKeys.has(key);
  if (claimed.size)
    state.retention = state.retention.filter((entry) => {
      const key = generationKey(entry.request);
      return entry.deleted || protectedByRestore(key) || !claimed.has(key);
    });
  if (polled) {
    executor.configureLimits?.(polled.limits);
    if (polled.retentionSeconds !== undefined) {
      const seconds = polled.retentionSeconds;
      if (!Number.isSafeInteger(seconds) || seconds < 0) throw Error("Invalid retention policy");
      if (state.retentionSeconds !== seconds) state.retentionSeconds = seconds;
      if (!state.retentionPolicyFromServer) state.retentionPolicyFromServer = true;
      for (const entry of state.retention) {
        if (entry.deleted) continue;
        const nextDeadline = deadline(entry.request, entry.observedStoppedAt!);
        if (entry.deadline !== nextDeadline) entry.deadline = nextDeadline;
      }
      await saveIfChanged();
    }
  }
  state.activeTtl ??= initialActiveTtl(state);
  const id = state.activeTtl[0];
  const rotateTtl = state.activeTtl.length > 1;
  const dispatched = Boolean(options.dispatch && polled?.held);
  let activeJob: Job | undefined;
  let interruptedIntent: Receipt | undefined;
  function inUse(request: DockerMachineRequest) {
    const actor = request.durableVolume?.actorId;
    return (
      activeJob?.request.sandboxId === request.sandboxId ||
      options.sandboxes?.has(request.sandboxId) ||
      (actor && (activeJob?.request.durableVolume?.actorId === actor || options.actors?.has(actor)))
    );
  }
  if (options.stopping?.()) return "idle";
  const step = await admitJob({
    store,
    state,
    options,
    job,
    polled,
    pollFailure,
    unacknowledged,
    restoreHolds,
    excludedRequestIds,
    saveIfChanged,
    prepare,
    start,
    now,
    skipSnapshots,
    reportRetired(receipt) {
      serial(exclusive(store, async () => reportReceipt(await store.load(), receipt, true)));
    },
  }).then(
    (outcome) => ({ outcome }),
    (error: unknown) => ({ error }),
  );

  const pressure = async () => {
    const bytes = await executor.diskFreeBytes?.();
    return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 && bytes < DOCKER_DISK_FLOOR_BYTES;
  };
  if (await pressure()) {
    const latest = new Map<string, Receipt>();
    for (const receipt of state.receipts)
      if (
        !receipt.actorRefused &&
        receipt.operation !== "deletePhysical" &&
        receipt.operation !== "deleteDurableVolume"
      )
        latest.set(generationKey(receipt.request), receipt);
    for (const [key, receipt] of latest) {
      if (
        inUse(receipt.request) ||
        !readyForRetention(receipt) ||
        receipt.cleaned ||
        legacyCleanupGenerations.has(key) ||
        receipt.operation === "delete" ||
        receipt.operation === "buildSnapshot" ||
        claimed.has(key) ||
        protectedByRestore(key) ||
        state.resumeClaims?.some((claim) => claim.active && claim.accepted && generationKey(claim) === key) ||
        state.retention.some((entry) => generationKey(entry.request) === key)
      )
        continue;
      try {
        if (await executor.isStopped?.(receipt.request)) {
          state.retention.push({
            request: receipt.request,
            requestId: receipt.requestId,
            deadline: deadline(receipt.request, now()),
            observedStoppedAt: now(),
          });
        }
      } catch {}
    }
    await store.save(state);
    const stoppedTimes = new Map<string, number>();
    for (const entry of state.retention) {
      try {
        const stoppedAt = await executor.stoppedAt?.(entry.request);
        if (stoppedAt !== null && stoppedAt !== undefined) stoppedTimes.set(entry.requestId, stoppedAt);
      } catch {}
    }
    const age = (entry: NonNullable<State["retention"]>[number]) =>
      stoppedTimes.get(entry.requestId) ?? entry.observedStoppedAt ?? entry.deadline - retentionSeconds * 1000;
    for (const entry of [...state.retention].sort((a, b) => age(a) - age(b))) {
      if (!(await pressure())) break;
      const key = generationKey(entry.request);
      if (
        entry.deleted ||
        inUse(entry.request) ||
        claimed.has(key) ||
        protectedByRestore(key) ||
        state.resumeClaims?.some((claim) => claim.active && claim.accepted && generationKey(claim) === key)
      )
        continue;
      if (!executor.deleteStopped) break;
      try {
        if (!(await executor.isStopped?.(entry.request))) continue;
        entry.cleanupReason ??= "disk_pressure";
        entry.cleanupAuthorized = true;
        state.cleanupGenerations ??= [];
        if (!state.cleanupGenerations.includes(key)) state.cleanupGenerations.push(key);
        await store.save(state);
        await executor.deleteStopped(entry.request);
        entry.deleted = true;
        await store.save(state);
      } catch {}
    }
    if (await pressure()) {
      try {
        await executor.cleanupImages?.();
      } catch {}
    }
  }
  const deleteAfter = state.retention.findIndex((entry) => entry.requestId === state.retentionDeleteAfter);
  const due = [...state.retention.slice(deleteAfter + 1), ...state.retention.slice(0, deleteAfter + 1)].find(
    (entry) =>
      !entry.deleted &&
      entry.deadline <= now() &&
      !inUse(entry.request) &&
      !protectedByRestore(generationKey(entry.request)),
  );
  if (due && executor.deleteStopped) {
    try {
      state.retentionDeleteAfter = due.requestId;
      await store.save(state);
      due.cleanupReason ??= "retention_elapsed";
      due.cleanupAuthorized = true;
      state.cleanupGenerations ??= [];
      if (!state.cleanupGenerations.includes(generationKey(due.request)))
        state.cleanupGenerations.push(generationKey(due.request));
      await store.save(state);
      await executor.deleteStopped(due.request);
      due.deleted = true;
      await store.save(state);
    } catch {}
  }
  if (id && rotateTtl) {
    state.activeTtl.push(state.activeTtl.shift()!);
    try {
      await store.save(state);
    } catch {}
  }
  if (id) {
    const receipt = state.receipts.find((r) => r.requestId === id);
    if (
      receipt &&
      (verifiedPhysicalDeadlines(state).get(generationKey(receipt.request)) ?? 0) <= now() &&
      !(receipt.operation === "restore" && (inUse(receipt.request) || options.running?.has(id)))
    ) {
      try {
        if ((await executor.stopIfExpired(receipt.request)) === true) {
          receipt.expired = true;
          state.activeTtl = state.activeTtl.filter((item) => item !== id);
          try {
            await store.save(state);
          } catch {
            delete receipt.expired;
            state.activeTtl.push(id);
          }
        }
      } catch {}
    }
  }
  const cleanAfter = state.retention.findIndex((entry) => entry.requestId === state.retentionReportAfter);
  const cleaned = [...state.retention.slice(cleanAfter + 1), ...state.retention.slice(0, cleanAfter + 1)].find(
    (entry) => entry.deleted,
  );
  if (cleaned && api.cleaned) {
    try {
      state.retentionReportAfter = cleaned.requestId;
      const key = generationKey(cleaned.request);
      state.cleanupGenerations ??= [];
      if (!state.cleanupGenerations.includes(key)) state.cleanupGenerations.push(key);
      await store.save(state);
      await api.cleaned(state, cleaned.requestId, cleaned.cleanupReason);
      for (const receipt of state.receipts) {
        if (receipt.operation !== "deleteDurableVolume" && generationKey(receipt.request) === key)
          receipt.cleaned = true;
      }
      for (const record of state.retired ?? []) if (record[16] && record[2] === key) record[16].cleaned = true;
      state.activeTtl = state.activeTtl?.filter(
        (id) => !state.receipts.some((receipt) => receipt.requestId === id && receipt.cleaned),
      );
      state.retention = state.retention.filter((entry) => entry !== cleaned);
      await store.save(state);
    } catch {}
  }
  const after = state.receipts.findIndex((receipt) => receipt.requestId === state.expiryReportAfter);
  const report = [...state.receipts.slice(after + 1), ...state.receipts.slice(0, after + 1)].find(
    (receipt) =>
      receipt.expired &&
      !receipt.expiryReported &&
      !receipt.cleaned &&
      !legacyCleanupGenerations.has(generationKey(receipt.request)),
  );
  if (report) {
    try {
      state.expiryReportAfter = report.requestId;
      await store.save(state);
      await api.result(state, report, true);
      report.expiryReported = true;
      if (api.retainedOutputs) report.expiryOutputsPending = true;
      await store.save(state);
    } catch {}
  }
  function retentionRemoved(ledger: State, receipt: Receipt) {
    const key = generationKey(receipt.request);
    return (
      receipt.cleaned ||
      ledger.cleanupGenerations?.includes(key) ||
      deletedGenerations(ledger).has(key) ||
      ledger.retention?.some(
        (entry) => (entry.deleted || entry.cleanupAuthorized) && generationKey(entry.request) === key,
      ) ||
      ledger.receipts.some(
        (entry) =>
          entry.operation === "deletePhysical" && entry.outcome === "completed" && generationKey(entry.request) === key,
      ) ||
      ledger.retired?.some((entry) => entry[2] === key && entry[4] === "deletePhysical" && entry[5] === "completed")
    );
  }
  async function reportReceipt(ledger: State, receipt: Receipt, locked = false) {
    if (receipt.operation === "stop" && receipt.machineId && retentionRemoved(ledger, receipt)) {
      const { machineId: _removed, ...exit } = receipt;
      await api.result(ledger, exit);
      return;
    }
    if (!receipt.legacyBootstrapFailure && (await api.result(ledger, receipt)) !== "legacy-bootstrap-failure") return;
    if (locked) await settleLegacyBootstrapFailure(ledger, receipt);
    else await exclusive(store, async () => settleLegacyBootstrapFailure(await store.load(), receipt));
  }
  async function settleLegacyBootstrapFailure(ledger: State, delivered: Receipt) {
    const saved = ledger.receipts.find((entry) => entry.requestId === delivered.requestId);
    const receipt = saved ?? delivered;
    if (
      (receipt.operation !== "create" && receipt.operation !== "restore") ||
      !receipt.machineId ||
      receipt.bootstrapOutcome !== "failed"
    )
      throw new Error("Missing failed bootstrap allocation identity");
    const { machineId, request } = receipt;
    if (!receipt.legacyBootstrapFailure) {
      if (!saved) {
        const index = ledger.retired?.findIndex((entry) => entry[0] === receipt.requestId) ?? -1;
        if (index === -1) throw new Error("Missing durable receipt");
        ledger.retired?.splice(index, 1);
        ledger.receipts.push(receipt);
      }
      receipt.legacyBootstrapFailure = "pending";
      if (ledger.retention)
        ledger.retention = ledger.retention.filter((entry) => generationKey(entry.request) !== generationKey(request));
      await store.save(ledger);
    }
    if (receipt.legacyBootstrapFailure === "pending" || receipt.cleaned) {
      const { bootstrapOutcome: _bootstrap, reason: _reason, telemetry: _telemetry, ...legacy } = receipt;
      await api.result(ledger, { ...legacy, outcome: "failed" });
      if (receipt.cleaned) return;
      receipt.legacyBootstrapFailure = "acknowledged";
      await store.save(ledger);
    }
    await executor.delete(request, { scope: "physical-and-retained", machineId });
    receipt.cleaned = true;
    updateActiveTtl(ledger, receipt);
    await store.save(ledger);
  }
  async function reportRetainedStop(ledger: State, receipt: Receipt) {
    const key = generationKey(receipt.request);
    const eligible =
      !retentionRemoved(ledger, receipt) &&
      !receipt.expired &&
      !expired(ledger).has(key) &&
      !claimed.has(key) &&
      !ledger.resumeClaims?.some((claim) => claim.active && claim.accepted && generationKey(claim) === key);
    const retained = eligible && (await executor.isRetainedStop?.(receipt.request).catch(() => false));
    await api.result(ledger, receipt, undefined, retained ? true : undefined);
    delete receipt.retentionProofPending;
    await store.save(ledger);
  }

  if (polled?.retainedStopProof && !pollFailure) {
    const pending = state.receipts.filter((receipt) => receipt.retentionProofPending);
    const after = pending.findIndex((receipt) => receipt.requestId === state.retentionProofAfter);
    const report = [...pending.slice(after + 1), ...pending.slice(0, after + 1)].find(
      (receipt) => receipt.requestId !== polled?.job?.requestId && !inUse(receipt.request),
    );
    if (report) {
      state.retentionProofAfter = report.requestId;
      try {
        await store.save(state);
        await reportRetainedStop(state, report);
      } catch {}
    }
  }

  async function prepare(receipt: Receipt): Promise<unknown> {
    try {
      if (
        (receipt.operation === "stop" || receipt.operation === "delete" || receipt.operation === "deletePhysical") &&
        state.resumeClaims?.some(
          (claim) => claim.active && claim.accepted && generationKey(claim) === generationKey(receipt.request),
        )
      )
        throw new Error("Generation claimed for resume");
      if (receipt.operation === "delete") {
        state.cleanupGenerations ??= [];
        const key = generationKey(receipt.request);
        if (!state.cleanupGenerations.includes(key)) {
          state.cleanupGenerations.push(key);
          await store.save(state);
        }
      }
      return undefined;
    } catch (error) {
      if (receipt.operation === "delete" && receipt.request.durableVolume) throw error;
      return error;
    }
  }
  async function bootstrapRuntime(receipt: Receipt, descriptor: BootstrapDescriptor) {
    const monotonicNow = options.monotonicNow ?? (() => performance.now());
    const start = monotonicNow();
    try {
      if (!executor.startRuntime) throw new Error("Bootstrap unavailable");
      await executor.startRuntime(receipt.request, descriptor);
    } finally {
      receipt.telemetry = { ...receipt.telemetry, bootstrapMs: dockerPhaseMs(start, monotonicNow()) };
    }
  }

  async function diagnoseStartupFailure(receipt: Receipt) {
    if ((await executor.isDockerAvailable?.().catch(() => undefined)) === false) {
      receipt.telemetry = { ...receipt.telemetry, failureReason: "docker_unavailable" };
      return;
    }
    const state = await executor.inspectState?.(receipt.request).catch(() => null);
    if (state) {
      const { oomKilled, exitCode } = state;
      const containerState = {
        ...(typeof oomKilled === "boolean" ? { oomKilled } : {}),
        ...(typeof exitCode === "number" &&
        Number.isInteger(exitCode) &&
        exitCode >= 0 &&
        exitCode <= MAX_DOCKER_EXIT_CODE
          ? { exitCode }
          : {}),
      };
      if (Object.keys(containerState).length) receipt.telemetry = { ...receipt.telemetry, containerState };
    }
    const failureReason =
      state?.oomKilled === true
        ? "oom_killed"
        : receipt.telemetry?.bootstrapMs !== undefined
          ? "bootstrap_failed"
          : undefined;
    if (failureReason) receipt.telemetry = { ...receipt.telemetry, failureReason };
  }

  async function persistMountIntent(job: Job) {
    const latest = await store.load();
    const intent = latest.receipts.find((entry) => entry.requestId === job.requestId);
    const actor = actorHistory(latest, job, generationKey(job.request));
    if (
      intent?.operation !== "create" ||
      intent.outcome ||
      fingerprint(intent) !== fingerprint(job) ||
      !actor ||
      actor.unavailable ||
      actor.requireReadyMount
    )
      throw Error("Actor mount unavailable");
    intent.stateRequired = true;
    await store.save(latest);
  }

  async function perform(receipt: Receipt, job: Job, recoverOnly: boolean, refusal: unknown, retryDisk = true) {
    const timings: NonNullable<DockerMachineExecutionRequest["timings"]> = {};
    const request: DockerMachineExecutionRequest = { ...receipt.request, timings };
    let writingIntent = false;
    try {
      if (refusal) throw refusal;
      if (receipt.operation === "buildSnapshot") {
        if (job.operation !== "buildSnapshot" || !executor.buildSnapshot) throw Error("Snapshot builds unavailable.");
        let sweeping: Promise<unknown> | undefined;
        const timer = dispatched
          ? undefined
          : setInterval(async () => {
              if (sweeping) return;
              sweeping = tick(store, api, executor, true, now, {
                ...(options.stopping && { stopping: options.stopping }),
                pollSignal: options.pollSignal,
              }).catch(() => {});
              await sweeping;
              sweeping = undefined;
            }, 10000);
        const report =
          api.snapshotProgress &&
          ((progress: DockerSnapshotBuildProgress) => {
            void Promise.resolve()
              .then(() => api.snapshotProgress!(state, job.requestId, request.generation, progress))
              .catch(() => {});
          });
        try {
          const built = await executor.buildSnapshot(job, recoverOnly, report);
          receipt.imageId = built.imageId;
          if (built.baselineVersion !== null) receipt.baselineVersion = built.baselineVersion;
        } finally {
          clearInterval(timer);
          await sweeping;
        }
      } else if (receipt.operation === "bootstrap" || receipt.operation === "resume") {
        const machineBootstrap =
          job.operation === "bootstrap" && job.requestId === dockerMachineJobId(job.request.generation, "bootstrap");
        if (
          (recoverOnly && !machineBootstrap) ||
          (job.operation !== "bootstrap" && job.operation !== "resume") ||
          !executor.startRuntime
        )
          throw new Error("Unknown bootstrap outcome");
        if (receipt.operation === "resume") {
          if (!executor.resume) throw new Error("Resume unavailable");
          await executor.resume(request);
        }
        await bootstrapRuntime(receipt, job.bootstrap);
      } else if (receipt.operation === "restore") {
        if (job.operation !== "restore" || !executor.restore) throw Error("Restore unavailable");
        recordAllocation(receipt, await executor.restore(request, job.predecessor));
      } else if (receipt.operation === "stop") {
        const key = generationKey(receipt.request);
        const allocation = state.receipts.find(
          (entry) =>
            (entry.operation === "create" || entry.operation === "restore") &&
            entry.outcome === "completed" &&
            entry.machineId !== undefined &&
            generationKey(entry.request) === key,
        );
        const retired = state.retired?.find(
          (entry) =>
            entry[2] === key &&
            (entry[4] === "create" || entry[4] === "restore") &&
            entry[5] === "completed" &&
            Boolean(entry[11]),
        );
        const expectedId =
          allocation && "machineId" in allocation ? allocation.machineId : (retired?.[11] ?? undefined);
        const result = await executor.stop(receipt.request, expectedId);
        const machineId = allocationMachineId(result);
        if (machineId !== undefined) receipt.machineId = machineId;
        if (
          result &&
          typeof result === "object" &&
          "absentMachineId" in result &&
          typeof result.absentMachineId === "string" &&
          /^[a-f0-9]{64}$/.test(result.absentMachineId)
        )
          receipt.absentMachineId = result.absentMachineId;
      } else if (receipt.operation === "create") {
        if (request.durableVolume) {
          if (receipt.stateRequired) request.durableVolume = { ...request.durableVolume, initialize: false };
          else if (request.durableVolume.initialize) {
            request.requireDurableState = async () => {
              writingIntent = true;
              await exclusive(store, () => persistMountIntent(job));
              receipt.stateRequired = true;
              writingIntent = false;
            };
          }
          if (recoverOnly) request.requireExistingDurableVolume = true;
        }
        recordAllocation(receipt, await executor.create(request));
      } else if (receipt.operation === "deleteDurableVolume") {
        if (!executor.deleteDurableVolume) throw Error("Volume deletion unavailable");
        await executor.deleteDurableVolume(receipt.request);
      } else if (receipt.operation === "deletePhysical") {
        if (job.operation !== "deletePhysical") throw Error("Changed host job");
        await executor.delete(receipt.request, { scope: "physical-only", machineId: job.machineId });
      } else {
        await executor[receipt.operation](receipt.request);
      }
      if (polled?.allocationBootstrap && (receipt.operation === "create" || receipt.operation === "restore")) {
        if (!receipt.machineId) throw new Error("Missing allocation identity");
        try {
          await bootstrapRuntime(receipt, polled.allocationBootstrap.bootstrap);
          receipt.bootstrapOutcome = "completed";
        } catch {
          receipt.bootstrapOutcome = "failed";
          await diagnoseStartupFailure(receipt);
        }
      }
      receipt.outcome = "completed";
    } catch (error) {
      if (writingIntent || isUncertainDockerFailure(receipt.operation, error)) throw error;
      if (receipt.operation === "stop" && !refusal && polled?.retainedStopProof && executor.isRetainedStop)
        receipt.retentionProofPending = true;
      if (error instanceof DockerDiskFloorError) {
        if (
          retryDisk &&
          executor.diskFreeBytes &&
          (job.operation === "create" ||
            job.operation === "resume" ||
            job.operation === "restore" ||
            job.operation === "buildSnapshot")
        ) {
          await lock.housekeepingDone;
          await perform(receipt, job, recoverOnly, refusal, false);
          return;
        }
        if (receipt.operation === "create" && request.requireExistingDurableVolume && request.durableVolume?.initialize)
          receipt.preparationPending = true;
        receipt.reason = "disk_full";
      } else if (receipt.operation === "buildSnapshot") {
        receipt.reason = "snapshot_build_failed";
        if (error instanceof DockerSnapshotBaselineError) receipt.baselineTool = error.tool;
        if (error instanceof DockerSnapshotMissingRefError) receipt.missingRefIndex = error.index;
        console.error(
          `Snapshot ${receipt.request.sandboxId}: ${
            error instanceof DockerSnapshotBaselineError || error instanceof DockerSnapshotMissingRefError
              ? error.message
              : "Snapshot image build failed. Check registry access, repository access, init commands and the secret scan; build output is suppressed to protect secrets."
          }`,
        );
      } else if (
        !refusal &&
        (receipt.operation === "create" ||
          receipt.operation === "restore" ||
          receipt.operation === "resume" ||
          receipt.operation === "bootstrap")
      ) {
        if (receipt.operation === "create" && request.durableVolume?.initialize) {
          if (error instanceof DockerMountRecheckInterrupted && receipt.stateRequired) interruptedIntent = receipt;
          if (error instanceof DockerMountPreparationInterrupted) {
            if (error.code === "ownership_mismatch") receipt.stateRequired = true;
            else receipt.preparationPending = true;
          }
        }
        if (error instanceof DockerMachineError && error.code === "image_unavailable") receipt.reason = error.code;
        else await diagnoseStartupFailure(receipt);
      }
      receipt.outcome = "failed";
    } finally {
      if (Object.keys(timings).length) receipt.telemetry = { ...receipt.telemetry, ...timings };
    }
  }
  async function finish(receipt: Receipt, refused: boolean) {
    const latest = await store.load();
    const saved = latest.receipts.find((item) => item.requestId === receipt.requestId);
    if (!saved) throw Error("Missing durable receipt");
    if (receipt === interruptedIntent && receipt.operation === "create" && receipt.outcome === "failed") {
      if (
        saved.operation !== "create" ||
        !saved.stateRequired ||
        saved.outcome ||
        fingerprint(saved) !== fingerprint(receipt)
      )
        throw Error("Changed actor mount intent");
      const actor = actorHistory(latest, receipt, generationKey(receipt.request), saved);
      if (actor && !actor.unavailable && !actor.requireReadyMount && !retentionRemoved(latest, saved)) {
        delete saved.stateRequired;
        delete receipt.stateRequired;
        receipt.preparationPending = true;
      }
    }
    Object.assign(saved, receipt);
    for (const claim of latest.resumeClaims ?? [])
      if (
        claim.requestId === receipt.requestId ||
        (receipt.operation === "resume" && generationKey(claim) === generationKey(receipt.request))
      )
        claim.active = false;
    if ((receipt.operation === "resume" || receipt.operation === "delete") && receipt.outcome === "completed")
      latest.retention = (latest.retention ?? []).filter(
        (entry) => generationKey(entry.request) !== generationKey(receipt.request),
      );
    if (!refused || !receipt.request.durableVolume) updateActiveTtl(latest, saved);
    await store.save(latest);
    Object.assign(state, latest);
  }
  if ("error" in step) throw step.error;
  return step.outcome;

  function serial(work: Promise<void>) {
    lock.work = work;
    void work.catch(() => {});
  }

  function start(job: Job, accepted: Receipt, recoverOnly: boolean, refusal: unknown) {
    if (!accepted.outcome) activeJob = job;
    async function work() {
      if (accepted.outcome) await lock.housekeepingDone;
      else {
        await perform(accepted, job, recoverOnly, refusal);
        if (
          recoverOnly &&
          accepted.operation === "create" &&
          accepted.request.durableVolume &&
          !accepted.preparationPending
        ) {
          if (refusal && !accepted.stateRequired) accepted.preparationPending = true;
          else accepted.stateRequired = true;
        }
        await exclusive(store, () => finish(accepted, Boolean(refusal)));
      }
      if (accepted.retentionProofPending && polled?.retainedStopProof) {
        await exclusive(store, async () => {
          const latest = await store.load();
          const saved = latest.receipts.find((item) => item.requestId === accepted.requestId);
          if (saved?.retentionProofPending) await reportRetainedStop(latest, saved);
        });
      } else if (accepted.operation === "stop") {
        await exclusive(store, async () => {
          const latest = await store.load();
          const saved = latest.receipts.find((item) => item.requestId === accepted.requestId) ?? accepted;
          await reportReceipt(latest, saved, true);
        });
      } else {
        options.executed?.(job);
        await reportReceipt(state, accepted);
      }
    }
    if (!dispatched) options.phase?.("job");
    const running = work();
    if (options.dispatch && dispatched) options.dispatch(job, running);
    else serial(running);
  }
}

function actorHistory(state: State, job: Job, key: string, provisionalIntent?: Receipt) {
  const actorId = job.request.durableVolume?.actorId;
  if (
    !actorId ||
    (job.operation !== "create" && job.operation !== "bootstrap" && job.operation !== "deleteDurableVolume")
  )
    return;
  let creation: Receipt["outcome"];
  let requireReadyMount = false;
  let requireExistingVolume = false;
  let closed = state.cleanupGenerations?.includes(key) ?? false;
  const writers = new Set<string>();
  const removed = new Set<string>();
  function observe(generation: string, operation: Receipt["operation"], outcome: Receipt["outcome"], absent?: boolean) {
    if (operation === "deleteDurableVolume") {
      if (outcome !== "failed") closed = true;
      return;
    }
    if (operation === "create") {
      if (generation === key) creation = outcome;
      if (outcome === "completed") requireReadyMount = true;
      else if (!outcome) requireExistingVolume = true;
      writers.add(generation);
    }
    if (operation === "delete" && outcome !== "completed") writers.add(generation);
    if (outcome === "completed" && (operation === "delete" || operation === "deletePhysical" || absent))
      removed.add(generation);
    if (
      generation === key &&
      (operation === "delete" || ((operation === "stop" || operation === "deletePhysical") && outcome !== "failed"))
    )
      closed = true;
  }
  for (const r of state.receipts) {
    if (r.request.durableVolume?.actorId !== actorId) continue;
    const generation = generationKey(r.request);
    if (r.requestId !== job.requestId && !r.actorRefused)
      observe(generation, r.operation, r.outcome, r.operation === "stop" && !!r.absentMachineId);
    if (
      r.operation === "create" &&
      ((r.stateRequired && r !== provisionalIntent) || (!r.actorRefused && !r.request.durableVolume.initialize))
    )
      requireReadyMount = true;
    if (r.operation === "create" && r.preparationPending) requireExistingVolume = true;
    if (r.cleaned) removed.add(generation);
    if (generation === key && r.expired) closed = true;
  }
  for (const r of state.retired ?? []) {
    if (r[16]?.actorId !== actorId || r[0] === job.requestId) continue;
    if (!r[16].actorRefused) observe(r[2], r[4], r[5], !!r[12]);
    if (r[16].stateRequired) requireReadyMount = true;
    if (r[16].preparationPending) requireExistingVolume = true;
    if (r[16].cleaned) removed.add(r[2]);
  }
  for (const entry of state.retention ?? [])
    if (entry.deleted && entry.request.durableVolume?.actorId === actorId) removed.add(generationKey(entry.request));
  for (const generation of removed) writers.delete(generation);
  if (job.operation === "deleteDurableVolume") {
    if (job.requestId !== dockerMachineJobId(job.request.generation, job.operation))
      throw Error("Unverified actor volume deletion");
    return { awaitingRemoval: !removed.has(key) || writers.size > 0 };
  }
  if (job.operation === "bootstrap") {
    if (creation !== "completed") closed = true;
    writers.delete(key);
  }
  return { requireReadyMount, requireExistingVolume, unavailable: closed || removed.has(key) || writers.size > 0 };
}

async function admitJob({
  store,
  state,
  options,
  job,
  polled,
  pollFailure,
  unacknowledged,
  restoreHolds,
  excludedRequestIds,
  saveIfChanged,
  prepare,
  start,
  reportRetired,
  now,
  skipSnapshots,
}: {
  store: Store;
  state: State;
  options: TickOptions;
  job: Job | undefined;
  polled: Awaited<ReturnType<Api["poll"]>> | undefined;
  pollFailure: { phase: "poll" | "resume_claim"; error: unknown } | undefined;
  unacknowledged: number;
  restoreHolds: ReadonlyMap<string, string>;
  excludedRequestIds: string[];
  saveIfChanged(): Promise<void>;
  prepare(receipt: Receipt): Promise<unknown>;
  start(job: Job, receipt: Receipt, recoverOnly: boolean, refusal: unknown): void;
  reportRetired(receipt: Receipt): void;
  now(): number;
  skipSnapshots: boolean;
}): Promise<TickOutcome> {
  if (pollFailure) {
    options.phase?.(pollFailure.phase);
    throw pollFailure.error;
  }
  if (!polled) throw new Error("Host poll unavailable");
  if (!polled.job) {
    await saveIfChanged();
    return polled.held && !unacknowledged ? "held" : "idle";
  }
  if (!job) {
    options.phase?.("job_decode");
    throw new Error("Invalid host job");
  }
  const machineKey = generationKey(job.request);
  const restoreKey = job.operation === "restore" ? generationKey(job.predecessor.request) : undefined;
  const restoreOwner = (key: string) => {
    const owner = restoreHolds.get(key);
    return owner === job.requestId ? undefined : owner;
  };
  const pendingOwner = restoreOwner(machineKey) ?? (restoreKey === undefined ? undefined : restoreOwner(restoreKey));
  if ((job.operation === "bootstrap" || job.operation === "resume") && job.bootstrap.serverUrl !== state.server)
    throw new Error("Wrong bootstrap origin");
  if (polled.allocationBootstrap) {
    const bootstrap = parseDockerHostJob(polled.allocationBootstrap);
    if (
      (job.operation !== "create" && job.operation !== "restore") ||
      bootstrap.operation !== "bootstrap" ||
      bootstrap.bootstrap.serverUrl !== state.server ||
      bootstrap.requestId !== dockerMachineJobId(job.request.generation, "bootstrap") ||
      JSON.stringify(bootstrap.request) !== JSON.stringify(job.request)
    )
      throw new Error("Invalid allocation bootstrap");
  }
  if (pendingOwner && polled.held && options.restoreConflicts && !excludedRequestIds.includes(job.requestId)) {
    const conflicts = options.restoreConflicts;
    conflicts.delete(job.requestId);
    if (conflicts.size >= MAX_POLL_EXCLUSIONS - DOCKER_HOST_CONCURRENT_JOBS) {
      const oldest = conflicts.keys().next();
      if (!oldest.done) conflicts.delete(oldest.value);
    }
    conflicts.set(job.requestId, pendingOwner);
    await saveIfChanged();
    return "held";
  }
  const archiveConflict =
    job.operation === "deleteDurableVolume" && polled.held && !excludedRequestIds.includes(job.requestId)
      ? { deferredArchive: job.requestId }
      : undefined;
  if (
    (options.running?.size ?? 0) >= DOCKER_HOST_CONCURRENT_JOBS ||
    pendingOwner !== undefined ||
    options.deferUncertain?.has(job.requestId) ||
    options.running?.has(job.requestId) ||
    (options.running?.size && !polled.held) ||
    options.sandboxes?.has(job.request.sandboxId) ||
    (job.request.durableVolume && options.actors?.has(job.request.durableVolume.actorId)) ||
    ((options.snapshots ? options.snapshots.size > 0 : skipSnapshots) && job.operation === "buildSnapshot")
  ) {
    await saveIfChanged();
    return archiveConflict ?? "busy";
  }
  const inputHash =
    job.operation === "bootstrap" ||
    job.operation === "resume" ||
    job.operation === "buildSnapshot" ||
    job.operation === "restore" ||
    job.operation === "deletePhysical"
      ? createHash("sha256")
          .update(JSON.stringify({ requestId: job.requestId, input: canonicalDockerHostJob(job) }))
          .digest("hex")
      : undefined;
  let receipt = state.receipts.find((r) => r.requestId === job.requestId);
  if (
    receipt &&
    (receipt.operation !== job.operation ||
      fingerprint(receipt) !== fingerprint(job) ||
      ("inputHash" in receipt ? receipt.inputHash : undefined) !== inputHash)
  )
    throw new Error("Changed host job");
  const old = !receipt && state.retired?.find((r) => r[0] === job.requestId);
  if (!receipt) {
    const retired = state.retired ?? [];
    if (old) {
      const replay = replayRetired(job, inputHash, old);
      await saveIfChanged();
      reportRetired(replay);
      return "worked";
    }
    const oldGeneration = retired.filter((r) => r[2] === machineKey);
    const cleanup = job.operation === "stop" || job.operation === "delete" || job.operation === "deleteDurableVolume";
    if (
      oldGeneration.some((r) => r[3] !== digest(fingerprint(job))) ||
      oldGeneration.some(
        (r) =>
          ((r[4] === "create" || r[4] === "restore") && (job.operation === "create" || job.operation === "restore")) ||
          (r[4] === job.operation && (job.operation === "bootstrap" || job.operation === "buildSnapshot")),
      )
    )
      throw new Error("Retired machine generation");
    const count = retired.length + state.receipts.length;
    state.cleanupLimit ??= Math.max(17408, count + 1024);
    if (count >= (cleanup ? state.cleanupLimit : 16384))
      throw new Error("Host replay ledger capacity reached; retire installation");
    if (!cleanup && Buffer.byteLength(serializeLedger(state)) > 8 * 1024 * 1024)
      throw new Error("Host admission capacity reached; cleanup remains available");
    const generation = state.receipts.filter(
      (r) => r.request.sandboxId === job.request.sandboxId && r.request.generation === job.request.generation,
    );
    if (
      generation.some(
        (r) =>
          fingerprint(r) !== fingerprint(job) ||
          ((r.operation === "create" || r.operation === "restore") &&
            (job.operation === "create" || job.operation === "restore")) ||
          (r.operation === "bootstrap" && job.operation === "bootstrap"),
      )
    )
      throw new Error("Changed machine generation");
  }
  const actor = !receipt?.outcome ? actorHistory(state, job, machineKey) : undefined;
  const recoverOnly = !!receipt || (job.operation === "create" && actor?.requireExistingVolume === true);
  if (actor?.awaitingRemoval) {
    if (!archiveConflict) throw Error("Unverified actor volume deletion");
    await saveIfChanged();
    return archiveConflict;
  }
  if (!receipt) {
    const base = { requestId: job.requestId, request: { ...job.request } };
    const created: Receipt =
      job.operation === "restore"
        ? {
            ...base,
            operation: "restore",
            inputHash: inputHash as string,
            predecessorKey: generationKey(job.predecessor.request),
          }
        : job.operation === "buildSnapshot"
          ? { ...base, operation: "buildSnapshot", inputHash: inputHash as string }
          : job.operation === "bootstrap" || job.operation === "resume" || job.operation === "deletePhysical"
            ? { ...base, operation: job.operation, inputHash: inputHash as string }
            : { ...base, operation: job.operation };
    receipt = created;
    state.receipts.push(created);
    if (actor?.unavailable) {
      created.outcome = "failed";
      created.actorRefused = true;
    } else updateActiveTtl(state, created);
    await store.save(state);
  }
  const accepted = { ...receipt };
  let refusal = accepted.outcome ? undefined : await prepare(accepted);
  if (actor?.unavailable && !accepted.outcome) refusal = new Error("Actor machine unavailable");
  if (job.operation === "restore" && !accepted.outcome) {
    const predecessorKey = generationKey(job.predecessor.request);
    const deleted = deletedGenerations(state);
    if (
      (job.request.expiresAt ?? 0) <= now() ||
      [machineKey, predecessorKey].some(
        (key) =>
          state.cleanupGenerations?.includes(key) ||
          deleted.has(key) ||
          state.retention?.some(
            (entry) => generationKey(entry.request) === key && (entry.cleanupAuthorized || entry.deleted),
          ) ||
          state.resumeClaims?.some((claim) => claim.active && claim.accepted && generationKey(claim) === key),
      )
    )
      refusal = new Error("Restore generation unavailable");
  }
  if (
    accepted.operation === "create" &&
    !accepted.outcome &&
    accepted.request.durableVolume &&
    ((!refusal && actor?.requireReadyMount) || !accepted.request.durableVolume.initialize)
  )
    accepted.stateRequired = true;
  start(job, accepted, recoverOnly, refusal);
  return "worked";
}

function replayRetired(job: Job, inputHash: string | undefined, old: NonNullable<State["retired"]>[number]) {
  if (
    old[2] !== generationKey(job.request) ||
    old[3] !== digest(fingerprint(job)) ||
    old[4] !== job.operation ||
    old[16]?.actorId !== job.request.durableVolume?.actorId ||
    old[1] !== digest(JSON.stringify([job.operation, fingerprint(job), inputHash ?? null]))
  )
    throw new Error("Changed retired host job");
  return {
    requestId: job.requestId,
    request: job.request,
    operation: job.operation,
    ...(inputHash ? { inputHash } : {}),
    outcome: old[5],
    ...(old[6] ? { reason: old[6] } : {}),
    ...(old[7] ? { imageId: old[7] } : {}),
    ...(old[8] ? { baselineVersion: old[8] } : {}),
    ...(old[9] ? { baselineTool: old[9] } : {}),
    ...(old[10] ? { missingRefIndex: old[10] } : {}),
    ...(old[11] ? { machineId: old[11] } : {}),
    ...(old[12] ? { absentMachineId: old[12] } : {}),
    ...(old[13] ? { bootstrapOutcome: old[13] } : {}),
    ...(old[14] ? { telemetry: old[14] } : {}),
    ...(old[16]?.cleaned ? { cleaned: true } : {}),
    ...(old[16]?.stateRequired ? { stateRequired: true } : {}),
    ...(old[16]?.preparationPending ? { preparationPending: true } : {}),
    ...(old[16]?.actorRefused ? { actorRefused: true } : {}),
    ...(job.operation === "restore" ? { predecessorKey: generationKey(job.predecessor.request) } : {}),
    ...(old[15] ? { legacyBootstrapFailure: "acknowledged" as const, cleaned: true as const } : {}),
  } as Receipt;
}

function recordAllocation(receipt: Extract<Receipt, { operation: "create" | "restore" }>, result: unknown) {
  const machineId = allocationMachineId(result);
  if (machineId !== undefined) receipt.machineId = machineId;
  if (result && typeof result === "object" && "expiresAt" in result) {
    const { expiresAt } = result;
    if (typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > 0)
      receipt.physicalExpiresAt = expiresAt;
  }
}

function allocationMachineId(result: unknown) {
  if (result === null || typeof result !== "object" || !("machineId" in result)) return undefined;
  const { machineId } = result;
  return typeof machineId === "string" && /^[a-f0-9]{64}$/.test(machineId) ? machineId : undefined;
}

function isUncertainDockerFailure(operation: Job["operation"], error: unknown) {
  return (
    (operation === "restore" ||
      operation === "stop" ||
      operation === "delete" ||
      operation === "deletePhysical" ||
      operation === "deleteDurableVolume") &&
    error instanceof DockerMachineError &&
    error.code === "docker_failed"
  );
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function generationKey(request: { sandboxId: string; generation: string }): string {
  return digest(JSON.stringify([request.sandboxId, request.generation]));
}

type ActorRow<T> = [row: T, preceding: string[]];
type Retained = NonNullable<State["retention"]>[number];
type Retired = NonNullable<State["retired"]>[number];
type StoredLedger = Omit<State, "retired"> & {
  retired?: (Retired | [requestId: string, marker: "actor", generation: string, full: ActorRow<Receipt>])[];
  actorRetention?: ActorRow<Retained>[];
};

function separateActors<T extends Receipt | Retained>(rows: T[], save: (actor: ActorRow<T>) => void) {
  let preceding: string[] = [];
  return rows.filter((row) => {
    if (!row.request.durableVolume) {
      preceding.push(row.requestId);
      return true;
    }
    save([row, preceding]);
    preceding = [];
    return false;
  });
}

export function serializeLedger(state: State) {
  const actors = state.receipts.some((row) => row.request.durableVolume);
  const retained = state.retention?.some((row) => row.request.durableVolume);
  if (!actors && !retained) return JSON.stringify(state);
  const disk: StoredLedger = { ...state };
  if (actors) {
    // WARNING: Older daemons count retired entries. Non-digest slots 1 and 3 fence replay and generation reuse.
    const records: NonNullable<StoredLedger["retired"]> = [...(state.retired ?? [])];
    disk.receipts = separateActors(state.receipts, (full) => {
      const [row] = full;
      records.push([row.requestId, "actor", generationKey(row.request), full]);
    });
    disk.retired = records;
    disk.activeTtl ??= initialActiveTtl(state);
  }
  if (retained) {
    const entries: ActorRow<Retained>[] = [];
    disk.retention = separateActors(state.retention!, (entry) => entries.push(entry));
    disk.actorRetention = entries;
  }
  return JSON.stringify(disk);
}

function restoreActors<T extends Receipt | Retained>(rows: T[], actors: ActorRow<T>[]) {
  const remaining = new Map(rows.map((row) => [row.requestId, row]));
  if (remaining.size !== rows.length || rows.some((row) => row.request.durableVolume))
    throw Error("Invalid host ledger");
  const restored: T[] = [];
  const seen = new Set<string>();
  for (const entry of actors) {
    if (!Array.isArray(entry) || entry.length !== 2 || !entry[0]?.request?.durableVolume || !Array.isArray(entry[1]))
      throw Error("Invalid host ledger");
    const [actor, preceding] = entry;
    for (const id of preceding) {
      if (!validId(id) || seen.has(id)) throw Error("Invalid host ledger");
      seen.add(id);
      const row = remaining.get(id);
      if (row) restored.push(row);
      remaining.delete(id);
    }
    if (seen.has(actor.requestId) || remaining.has(actor.requestId)) throw Error("Invalid host ledger");
    seen.add(actor.requestId);
    restored.push(actor);
  }
  return restored.concat([...remaining.values()]);
}

export function parseLedger(serialized: string) {
  const { retired, actorRetention, ...rest }: StoredLedger = JSON.parse(serialized);
  const state: State = rest;
  if (!Array.isArray(state.receipts)) throw Error("Invalid host state");
  if (retired !== undefined) {
    if (!Array.isArray(retired)) throw Error("Invalid host ledger");
    const actors: ActorRow<Receipt>[] = [];
    state.retired = [];
    for (const record of retired) {
      if (!Array.isArray(record)) throw Error("Invalid host ledger");
      if (record.length !== 4) state.retired.push(record);
      else {
        const [id, marker, key, full] = record;
        if (
          marker !== "actor" ||
          !validId(id) ||
          !Array.isArray(full) ||
          full[0]?.requestId !== id ||
          !full[0].request ||
          generationKey(full[0].request) !== key
        )
          throw Error("Invalid host ledger");
        actors.push(full);
      }
    }
    if (actors.length) {
      state.receipts = restoreActors(state.receipts, actors);
      if (!state.retired.length) delete state.retired;
    }
  }
  if (actorRetention !== undefined) {
    if (!Array.isArray(actorRetention) || !actorRetention.length || !Array.isArray(state.retention))
      throw Error("Invalid host ledger");
    state.retention = restoreActors(state.retention, actorRetention);
  }
  validateLedger(state);
  return state;
}

export const COMPACTION_BYTES = 1024 * 1024;
function deletedGenerations(state: State) {
  const keys = new Set<string>();
  for (const receipt of state.receipts)
    if (receipt.operation === "delete" && receipt.outcome === "completed") keys.add(generationKey(receipt.request));
  for (const entry of state.retired ?? []) if (entry[4] === "delete" && entry[5] === "completed") keys.add(entry[2]);
  return keys;
}
export function compactReceipts(state: State, bytes = Buffer.byteLength(serializeLedger(state))): void {
  state.cleanupLimit ??= Math.max(17408, state.receipts.length + (state.retired?.length ?? 0) + 1024);
  if (bytes < COMPACTION_BYTES) return;
  state.retired ??= [];
  const retired = state.retired;
  const deleted = deletedGenerations(state);
  const covered = new Set([...deleted, ...(state.retention ?? []).map((entry) => generationKey(entry.request))]);
  for (const receipt of state.receipts) if (receipt.cleaned) covered.add(generationKey(receipt.request));
  state.receipts = state.receipts.filter((receipt) => {
    if (
      !receipt.outcome ||
      receipt.retentionProofPending ||
      (receipt.legacyBootstrapFailure && !receipt.cleaned) ||
      retired.length >= state.cleanupLimit!
    )
      return true;
    const closed =
      receipt.actorRefused ||
      receipt.cleaned ||
      (deleted.has(generationKey(receipt.request)) &&
        !(receipt.expired && (!receipt.expiryReported || receipt.expiryOutputsPending))) ||
      receipt.operation === "stop" ||
      receipt.operation === "delete" ||
      receipt.operation === "deletePhysical" ||
      receipt.operation === "deleteDurableVolume" ||
      receipt.operation === "buildSnapshot" ||
      (receipt.expired && receipt.expiryReported && !receipt.expiryOutputsPending);
    if (!closed) return true;
    if (
      !receipt.actorRefused &&
      receipt.operation !== "delete" &&
      receipt.operation !== "deletePhysical" &&
      receipt.operation !== "deleteDurableVolume" &&
      receipt.operation !== "buildSnapshot" &&
      !covered.has(generationKey(receipt.request))
    )
      return true;
    const compacted: NonNullable<State["retired"]>[number] = [
      receipt.requestId,
      digest(
        JSON.stringify([receipt.operation, fingerprint(receipt), "inputHash" in receipt ? receipt.inputHash : null]),
      ),
      generationKey(receipt.request),
      digest(fingerprint(receipt)),
      receipt.operation,
      receipt.outcome,
      receipt.reason ?? null,
      receipt.operation === "buildSnapshot" ? (receipt.imageId ?? null) : null,
      receipt.operation === "buildSnapshot" ? (receipt.baselineVersion ?? null) : null,
      receipt.operation === "buildSnapshot" ? (receipt.baselineTool ?? null) : null,
      receipt.operation === "buildSnapshot" ? (receipt.missingRefIndex ?? null) : null,
    ];
    if (
      (receipt.operation === "create" || receipt.operation === "restore" || receipt.operation === "stop") &&
      receipt.machineId
    )
      compacted[11] = receipt.machineId;
    if (receipt.operation === "stop" && receipt.absentMachineId) {
      compacted[11] = null;
      compacted[12] = receipt.absentMachineId;
    }
    if (receipt.bootstrapOutcome) {
      compacted[12] ??= null;
      compacted[13] = receipt.bootstrapOutcome;
    }
    if (receipt.telemetry) compacted[14] = receipt.telemetry;
    if (receipt.legacyBootstrapFailure) compacted[15] = true;
    if (receipt.request.durableVolume) {
      compacted[16] = { actorId: receipt.request.durableVolume.actorId };
      if (receipt.cleaned) compacted[16].cleaned = true;
      if (receipt.actorRefused) compacted[16].actorRefused = true;
      if (receipt.operation === "create" && receipt.stateRequired) compacted[16].stateRequired = true;
      if (receipt.operation === "create" && receipt.preparationPending) compacted[16].preparationPending = true;
    }
    retired.push(compacted);
    return false;
  });
  const fenced = new Set(
    retired.filter((entry) => entry[4] === "delete" && entry[5] === "completed").map((entry) => entry[2]),
  );
  const live = new Set(state.receipts.map((receipt) => generationKey(receipt.request)));
  const prunable = (key: string) => fenced.has(key) && !live.has(key);
  if (state.resumeClaims)
    state.resumeClaims = state.resumeClaims.filter((c) => c.active || !prunable(generationKey(c)));
  if (state.cleanupGenerations) state.cleanupGenerations = state.cleanupGenerations.filter((key) => !prunable(key));
}

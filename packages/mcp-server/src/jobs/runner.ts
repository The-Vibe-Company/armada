import type { Sql } from "@armada/core";
import { failureDiagnostic } from "@armada/core/server";
import {
  type ClaimSettlement,
  noteJobGeneration,
  noteTurnOutcome,
  observeJobAttempt,
  recordJobOutcome,
  recordOperatorDiagnostic,
} from "../request-observability.ts";
import type { ServerLifecycleLane } from "../server-workers.ts";

export interface Job {
  id: string;
  kind: string;
  sandbox_id: string | null;
  generation: string | null;
  lease_epoch: string;
  lease_owner?: string;
  attempts: number;
  max_attempts: number;
  dispatchBudgetMs?: number;
  payload: unknown;
  outcome: unknown;
}

export interface GenerationHandoff {
  lockPrerequisites(tx: Sql): Promise<void>;
  advance(tx: Sql, job: Job): Promise<void>;
}

export type JobResult = (
  | { status: "done"; outcome?: unknown; confirmLaunch?: (tx: Sql) => Promise<boolean> }
  | { status: "retry"; after: Date; outcome?: unknown }
  | { status: "fail"; reason: string; outcome?: unknown }
) & { commit?: (tx: Sql) => Promise<void>; unattempted?: true };

export interface JobStore {
  claimNext(
    kinds: readonly string[],
    limits: readonly number[],
    owner: string,
    seconds: number,
    onSettlement?: (job: Job, settlement: ClaimSettlement) => void,
  ): Promise<Job | undefined>;
  inspect(job: Job, owner: string, tx?: Sql): Promise<"dispatch" | "reconcile" | "stale" | "lost">;
  retireStale(job: Job, owner: string, phase?: "no_dispatch"): Promise<void>;
  handoffGeneration(job: Job, owner: string, handoff: GenerationHandoff): Promise<string>;
  renew(job: Job, owner: string, seconds: number): Promise<boolean>;
  complete(job: Job, owner: string, result: JobResult): Promise<boolean>;
}

export interface JobContext {
  signal: AbortSignal;
  canDispatch(tx?: Sql): Promise<boolean>;
  handoffGeneration(handoff: GenerationHandoff): Promise<string>;
}

export interface JobKind {
  prepare?(): Promise<boolean>;
  drain?(): Promise<void>;
  concurrency: number;
  timeoutMs?: number;
  run(job: Job, context: JobContext): Promise<JobResult>;
}

export const DURABLE_WAKE = "durable_wake";
export const DURABLE_ALARM = "durable_alarm";
export const MODAL_INITIAL_TURN = "launch_initial_turn";

export type DurableJobHandlers = Record<typeof DURABLE_WAKE | typeof DURABLE_ALARM, JobKind>;

const LEASE_SECONDS = 30;

export function createJobsRunner(
  store: JobStore,
  kinds: Readonly<Record<string, JobKind>>,
  log: (line: string) => void = console.error,
  schedule = (ms: number, run: () => void) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
  logActivity: (line: string) => void = console.info,
) {
  const owner = crypto.randomUUID();
  const shutdown = new AbortController();
  const registrations = Object.entries(kinds).map(([kind, handler]) => {
    if (!Number.isSafeInteger(handler.concurrency) || handler.concurrency <= 0)
      throw new Error("Invalid jobs concurrency.");
    return { kind, handler, active: 0, leased: 0 };
  });
  const pending = new Set<Promise<void>>();
  let nextKind = 0;

  async function run(
    job: Job,
    handler: JobKind,
    cancelClaimExpiry: () => void,
    lease: AbortController,
    releaseLease: () => void,
  ) {
    const budget = job.dispatchBudgetMs;
    if (budget !== undefined && budget <= 0) lease.abort();
    const cancelBudget = budget !== undefined && budget > 0 ? schedule(budget, () => lease.abort()) : undefined;
    const ownership = AbortSignal.any([lease.signal, shutdown.signal]);
    const deadline = handler.timeoutMs === undefined ? undefined : new AbortController();
    const signal = deadline ? AbortSignal.any([ownership, deadline.signal]) : ownership;
    const cancelDeadline =
      handler.timeoutMs === undefined ? undefined : schedule(handler.timeoutMs, () => deadline?.abort());
    let cancelExpiry = cancelClaimExpiry;
    let renewal: Promise<void> | undefined;
    let cancelRenewal: (() => void) | undefined;
    async function renew() {
      if (signal.aborted) return;
      // WARNING: Arm expiry before renewal so a delayed response cannot extend local ownership.
      const cancelNextExpiry = schedule(LEASE_SECONDS * 1000, () => lease.abort());
      try {
        if (!(await store.renew(job, owner, LEASE_SECONDS))) {
          lease.abort();
          await store.retireStale(job, owner);
        }
        if (ownership.aborted) return;
        cancelExpiry();
        cancelExpiry = cancelNextExpiry;
        if (!signal.aborted) scheduleRenewal();
      } catch {
        lease.abort();
      } finally {
        if (ownership.aborted) cancelNextExpiry();
      }
    }
    const scheduleRenewal = () => {
      cancelRenewal = schedule((LEASE_SECONDS * 1000) / 3, () => (renewal = renew()));
    };
    const settle = async (result: JobResult) => {
      if (ownership.aborted) return recordJobOutcome("lost");
      if (await store.complete(job, owner, result)) return recordJobOutcome(result.status);
      await store.retireStale(job, owner, result.unattempted ? "no_dispatch" : undefined);
      recordJobOutcome("stale");
    };
    try {
      if (signal.aborted) return recordJobOutcome("lost");
      const state = await store.inspect(job, owner).catch(async (error: unknown) => {
        if (job.kind !== "launch") throw error;
        if (signal.aborted) return recordJobOutcome("lost");
        await settle({ status: "retry", after: new Date(Date.now() + 1_000), unattempted: true });
      });
      if (!state) return;
      if (signal.aborted || state === "lost") return recordJobOutcome("lost");
      if (state === "stale") {
        await store.retireStale(job, owner, "no_dispatch");
        return recordJobOutcome("stale");
      }
      if (state === "reconcile" && job.kind === "boat_runtime_extend") {
        await settle({ status: "fail", reason: "extension_budget_exhausted" });
        return;
      }
      scheduleRenewal();
      const result = await handler.run(job, {
        signal,
        async canDispatch(tx) {
          return !signal.aborted && (await store.inspect(job, owner, tx)) === "dispatch" && !signal.aborted;
        },
        async handoffGeneration(handoff) {
          signal.throwIfAborted();
          const generation = await store.handoffGeneration(job, owner, {
            lockPrerequisites: handoff.lockPrerequisites,
            async advance(tx, claimedJob) {
              signal.throwIfAborted();
              await handoff.advance(tx, claimedJob);
              signal.throwIfAborted();
            },
          });
          noteJobGeneration(generation);
          signal.throwIfAborted();
          return generation;
        },
      });
      releaseLease();
      await settle(result);
    } catch (error) {
      recordJobOutcome(ownership.aborted ? "lost" : "uncertain");
      throw error;
    } finally {
      lease.abort();
      cancelExpiry();
      cancelBudget?.();
      cancelDeadline?.();
      cancelRenewal?.();
      await renewal;
    }
  }

  return {
    independentJobs: true,
    async reconcileOne(signal) {
      const eligible: Array<{ index: number; registration: (typeof registrations)[number] }> = [];
      for (let count = 0; count < registrations.length && !signal.aborted && !shutdown.signal.aborted; count++) {
        const index = (nextKind + count) % registrations.length;
        const registration = registrations[index]!;
        const { handler } = registration;
        if (
          registration.leased >= handler.concurrency ||
          (handler.timeoutMs !== undefined && registration.active >= handler.concurrency)
        )
          continue;
        try {
          if (handler.prepare && !(await handler.prepare())) continue;
        } catch (error) {
          recordOperatorDiagnostic(`jobs.${registration.kind}`, failureDiagnostic(error), {
            code: "job_preparation_unavailable",
            log,
          });
          continue;
        }
        if (signal.aborted || shutdown.signal.aborted) return false;
        eligible.push({ index, registration });
      }
      if (eligible.length === 0 || signal.aborted || shutdown.signal.aborted) return false;
      const lease = new AbortController();
      const cancelExpiry = schedule(LEASE_SECONDS * 1000, () => lease.abort());
      let claimed = false;
      try {
        let observed: Job | undefined;
        const job = await store.claimNext(
          eligible.map(({ registration }) => registration.kind),
          eligible.map(({ registration }) => registration.handler.concurrency),
          owner,
          LEASE_SECONDS,
          (settled, result) => {
            observed = settled;
            observeJobAttempt(settled, logActivity, () => {
              if (result.turnOutcome) noteTurnOutcome(result.turnOutcome);
              recordJobOutcome(result.outcome);
            });
          },
        );
        if (!job) return false;
        if (signal.aborted || shutdown.signal.aborted) {
          if (job !== observed) observeJobAttempt(job, logActivity, () => recordJobOutcome("interrupted"));
          return false;
        }
        const matched = eligible.find(({ registration }) => registration.kind === job.kind);
        if (!matched) return false;
        const { index, registration } = matched;
        nextKind = (index + 1) % registrations.length;
        claimed = true;
        registration.active++;
        registration.leased++;
        let releaseLease = () => {
          registration.leased--;
          releaseLease = () => {};
        };
        lease.signal.addEventListener("abort", () => releaseLease(), { once: true });
        const execute = () =>
          run(job, registration.handler, cancelExpiry, lease, () => releaseLease()).catch((error: unknown) => {
            recordOperatorDiagnostic(`jobs.${registration.kind}`, failureDiagnostic(error), {
              code: "job_execution_unavailable",
              sandboxId: job.sandbox_id ?? undefined,
              operationId: job.id,
              operationSequence: job.lease_epoch,
              log,
            });
          });
        const work = (job === observed ? execute() : observeJobAttempt(job, logActivity, execute)).finally(() => {
          releaseLease();
          registration.active--;
          pending.delete(work);
        });
        pending.add(work);
        return true;
      } finally {
        if (!claimed) cancelExpiry();
      }
    },
    stopAdmission: () => shutdown.abort(),
    async drain() {
      await Promise.allSettled(pending);
      await Promise.all(registrations.map(({ handler }) => handler.drain?.()));
    },
  } satisfies ServerLifecycleLane;
}

import type { ApplicationVault, Sql } from "@armada/core/server";
import { DEFAULT_EVENT_RETENTION_HOURS, DEFAULT_JOB_RETENTION_DAYS } from "./config.ts";
import { pruneCompletedDockerHostJobs } from "./docker-host-store.ts";
import { pruneEventLogBatch } from "./event-feed.ts";
import type { Job, JobResult } from "./jobs/runner.ts";
import { type createJobsStore, pruneCompletedJobs, rescheduleRecurringJob } from "./jobs/store.ts";
import { pruneMcpInvalidations } from "./mcp-http-integration.ts";
import { pruneCompletedWebhookDeliveries } from "./outbound-webhooks.ts";
import { pruneExpiredSandboxOutputs } from "./output-transfers.ts";
import { pruneResourceObservations } from "./resource-store.ts";
import { pruneRuntimeCommandsBatch, pruneRuntimeEventsBatch } from "./runtime-history-prune.ts";
import {
  expiredSandboxHistoryBatch,
  markSandboxHistoryPruned,
  type SandboxHistoryPruneResult,
} from "./sandbox-lifecycle.ts";

const INTERVAL_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface RetentionMaintenanceOptions {
  encryptionKey?: string | undefined;
  eventRetentionHours?: number;
  jobRetentionDays?: number;
  report?: (line: string) => void;
}

// This service-wide job has no owning organization or sandbox.
export function seedRetentionMaintenance(jobs: Pick<ReturnType<typeof createJobsStore>, "enqueue">) {
  return jobs.enqueue("maintenance", null, null, "server-retention", null, {
    orgId: "00000000-0000-0000-0000-000000000000",
    maxAttempts: 1,
  });
}

export function retentionMaintenanceJob(
  sql: Sql,
  vault: Pick<ApplicationVault, "purgeExpired"> | undefined,
  log: (line: string) => void = console.error,
  now = () => new Date(),
  options?: RetentionMaintenanceOptions,
) {
  const eventRetentionHours = options?.eventRetentionHours ?? DEFAULT_EVENT_RETENTION_HOURS;
  const jobRetentionDays = options?.jobRetentionDays ?? DEFAULT_JOB_RETENTION_DAYS;
  if (!Number.isSafeInteger(eventRetentionHours) || eventRetentionHours < 1)
    throw new RangeError("eventRetentionHours must be a positive safe integer");
  if (!Number.isSafeInteger(jobRetentionDays) || jobRetentionDays < 1)
    throw new RangeError("jobRetentionDays must be a positive safe integer");

  return {
    concurrency: 1,
    async run(job: Job): Promise<JobResult> {
      const cutoff = now();
      const eventCutoff = new Date(cutoff.getTime() - eventRetentionHours * HOUR_MS);
      const jobCutoff = new Date(cutoff.getTime() - jobRetentionDays * DAY_MS);
      const results = await Promise.allSettled([
        Promise.resolve().then(() => vault?.purgeExpired()),
        Promise.resolve().then(() => pruneResourceObservations(sql, cutoff)),
        Promise.resolve().then(() => pruneMcpInvalidations(sql, cutoff)),
        Promise.resolve().then(() =>
          pruneExpiredSandboxHistory(sql, eventCutoff, { now: cutoff, encryptionKey: options?.encryptionKey }),
        ),
        Promise.resolve().then(() => pruneExpiredSandboxOutputs(sql, eventCutoff, cutoff)),
        Promise.resolve().then(() => pruneCompletedJobs(sql, jobCutoff, cutoff)),
        Promise.resolve().then(() => pruneCompletedDockerHostJobs(sql, jobCutoff)),
        Promise.resolve().then(() => pruneCompletedWebhookDeliveries(sql, jobCutoff)),
      ]);
      const failures = results.filter((result) => result.status === "rejected").length;
      if (failures) log("armada: retention maintenance unavailable; retrying.");
      const [, , , history, , jobs] = results;
      const finished = now().getTime();
      const report = {
        event: "retention_maintenance",
        durationMs: finished - cutoff.getTime(),
        failures,
        history: history.status === "fulfilled" ? history.value : null,
        jobs: jobs.status === "fulfilled" ? jobs.value : null,
      };
      try {
        (options?.report ?? console.info)(JSON.stringify(report));
      } catch {}
      const after = new Date(finished + INTERVAL_MS);
      return { status: "retry", after, commit: (tx) => rescheduleRecurringJob(tx, job, after) };
    },
  };
}

export async function pruneExpiredSandboxHistory(
  sql: Sql,
  cutoff: Date,
  options?: { now?: Date; sandboxBatchLimit?: number; rowBatchLimit?: number; encryptionKey?: string | undefined },
) {
  const { candidateIds, rowBatchLimit, nowIso } = await expiredSandboxHistoryBatch(sql, cutoff, options);
  if (!candidateIds.length)
    return {
      candidates: 0,
      runtimeEventsDeleted: 0,
      runtimeCommandsDeleted: 0,
      eventLogDeleted: 0,
      sandboxesMarkedPruned: 0,
    } satisfies SandboxHistoryPruneResult;
  const runtimeEventsDeleted = await pruneRuntimeEventsBatch(sql, candidateIds, rowBatchLimit);
  const runtimeCommandsDeleted = await pruneRuntimeCommandsBatch(
    sql,
    candidateIds,
    rowBatchLimit,
    options?.encryptionKey,
  );
  const eventLogDeleted = await pruneEventLogBatch(sql, candidateIds, rowBatchLimit);

  const sandboxesMarkedPruned = await markSandboxHistoryPruned(sql, candidateIds, nowIso);

  return {
    candidates: candidateIds.length,
    runtimeEventsDeleted,
    runtimeCommandsDeleted,
    eventLogDeleted,
    sandboxesMarkedPruned,
  } satisfies SandboxHistoryPruneResult;
}

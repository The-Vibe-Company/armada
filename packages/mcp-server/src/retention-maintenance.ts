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
import { markSandboxHistoryPruned } from "./sandbox-lifecycle.ts";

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

export interface SandboxHistoryPruneResult {
  candidates: number;
  runtimeEventsDeleted: number;
  runtimeCommandsDeleted: number;
  eventLogDeleted: number;
  sandboxesMarkedPruned: number;
}

export async function pruneExpiredSandboxHistory(
  sql: Sql,
  cutoff: Date,
  options?: { now?: Date; sandboxBatchLimit?: number; rowBatchLimit?: number; encryptionKey?: string | undefined },
) {
  const now = options?.now ?? new Date();
  const sandboxBatchLimit = options?.sandboxBatchLimit ?? 50;
  const rowBatchLimit = options?.rowBatchLimit ?? 5000;
  if (!Number.isFinite(cutoff.getTime())) throw new RangeError("cutoff must be a valid Date");
  if (!Number.isFinite(now.getTime())) throw new RangeError("now must be a valid Date");
  if (!Number.isSafeInteger(sandboxBatchLimit) || sandboxBatchLimit < 1)
    throw new RangeError("sandboxBatchLimit must be a positive safe integer");
  if (!Number.isSafeInteger(rowBatchLimit) || rowBatchLimit < 1)
    throw new RangeError("rowBatchLimit must be a positive safe integer");

  const cutoffIso = cutoff.toISOString();
  const nowIso = now.toISOString();

  const candidateRows = (
    await sql.query<{ id: string }>(
      `select s.id from public.sandboxes s
       where s.events_pruned_at is null and s.status in ('stopped', 'failed', 'deleted')
         and ((s.status = 'deleted' and coalesce(s.deleted_at, s.stopped_at, s.created_at) < $1::timestamptz)
           or (s.status = 'failed' and s.stopped_at is not null and s.stopped_at < $1::timestamptz)
           or (s.status = 'stopped' and s.expires_at <= $2::timestamptz
             and greatest(coalesce(s.stopped_at, s.created_at), s.expires_at) < $1::timestamptz))
         and not exists (
           select 1 from public.jobs j
           where j.sandbox_id = s.id and j.state in ('queued', 'leased')
             and j.kind in ('launch', 'stop', 'resume', 'delete', 'langfuse_export')
         )
       order by coalesce(s.deleted_at, s.stopped_at, s.created_at) asc limit $3`,
      [cutoffIso, nowIso, sandboxBatchLimit],
    )
  ).rows;

  const candidateIds = candidateRows.map((row) => row.id);
  if (!candidateIds.length) {
    return {
      candidates: 0,
      runtimeEventsDeleted: 0,
      runtimeCommandsDeleted: 0,
      eventLogDeleted: 0,
      sandboxesMarkedPruned: 0,
    } satisfies SandboxHistoryPruneResult;
  }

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

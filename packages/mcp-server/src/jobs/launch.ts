import { recordOperatorDiagnostic } from "../request-observability.ts";
import type { Job, JobContext, JobKind } from "./runner.ts";
import type { createJobsStore } from "./store.ts";

export function enqueueLaunch(
  store: ReturnType<typeof createJobsStore>,
  ...args: Parameters<typeof store.enqueueWithDisposition> extends [string, ...infer Args] ? Args : never
) {
  return store.enqueueWithDisposition("launch", ...args);
}

export const activeLaunchAccount = `exists(
  select 1 from public.credentials c where c.id=s.credential_id and c.version=s.credential_version
    and c.status='active' and (c.expires_at is null or c.expires_at>clock_timestamp())
    and ((c.scope='org' and c.owner_id=s.org_id) or (c.scope='user' and c.owner_id=s.owner_id))
)`;

export const LAUNCH_RECONCILE_DELAY_MS = 30_000;
export type LaunchResolver = (job: Job, context: JobContext) => Promise<JobKind["run"] | "lost" | "stale" | undefined>;

export function createLaunchJob(
  resolve: LaunchResolver,
  options: Partial<Pick<JobKind, "concurrency" | "drain">> & { now?: () => number } = {},
) {
  return {
    concurrency: options.concurrency ?? 8,
    async run(job, context) {
      context.signal.throwIfAborted();
      const run = await resolve(job, context);
      context.signal.throwIfAborted();
      if (run === "stale" || run === "lost")
        return { status: "fail", reason: run === "stale" ? "stale_generation" : "lease_lost" };
      if (run) return run(job, context);
      recordOperatorDiagnostic(
        "jobs.launch",
        { errorClass: "LaunchError", message: "Launch placement or adapter unavailable.", stack: [] },
        {
          code: "launch_provider_unavailable",
          sandboxId: job.sandbox_id ?? undefined,
          operationId: job.id,
          operationSequence: job.lease_epoch,
        },
      );
      // WARNING: Refunding an observation attempt can reopen dispatch after the last grant.
      return { status: "retry", after: new Date((options.now ?? Date.now)() + LAUNCH_RECONCILE_DELAY_MS) };
    },
    ...(options.drain ? { drain: () => options.drain!() } : {}),
  } satisfies JobKind;
}

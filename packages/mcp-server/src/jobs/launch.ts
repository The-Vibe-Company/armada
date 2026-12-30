import type { Job, JobContext, JobKind } from "./runner.ts";
import type { createJobsStore } from "./store.ts";

export function enqueueLaunch(
  store: ReturnType<typeof createJobsStore>,
  ...args: Parameters<typeof store.enqueueWithDisposition> extends [string, ...infer Args] ? Args : never
) {
  return store.enqueueWithDisposition("launch", ...args);
}

export type LaunchResolver = (job: Job, context: JobContext) => Promise<JobKind["run"] | undefined>;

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
      // Preserve the journal and the spent attempt, including on a final observation claim.
      if (!run) return { status: "retry", after: new Date((options.now ?? Date.now)() + 1000) };
      return run(job, context);
    },
    ...(options.drain ? { drain: () => options.drain!() } : {}),
  } satisfies JobKind;
}

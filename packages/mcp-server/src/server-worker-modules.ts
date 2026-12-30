import { createTemplatePause } from "./account-template-pause.ts";
import { createTurnDispatchJob } from "./account-turn-dispatch.ts";
import { createQueuedSandboxDispatch } from "./control-dispatch.ts";
import { createDockerHostStore } from "./docker-host-store.ts";
import { durableWorkers } from "./durable-agents-jobs.ts";
import { createGoldenRuntimeEnvironment } from "./golden-runtime-environment.ts";
import { createGoldenBuildJob } from "./golden-worker.ts";
import { startInvitationWorker } from "./invitations.ts";
import { createModalInitialTurnJob } from "./jobs/modal-launch.ts";
import { createJobsRunner, MODAL_INITIAL_TURN } from "./jobs/runner.ts";
import { createStopJob } from "./jobs/stop.ts";
import { OUTPUTS_CAPTURE } from "./jobs/store.ts";
import { createMcpSandboxProviderResolver } from "./mcp-sandbox-provider.ts";
import { createProviderReaper } from "./provider-reaper.ts";
import { retentionMaintenanceJob, seedRetentionMaintenance } from "./retention-maintenance.ts";
import type { ControlRoutes } from "./routes.ts";
import { startRoutineWorker } from "./routine-worker.ts";
import { createRuntimeAgent } from "./runtime-agent.ts";
import { scopedRuntimeSql } from "./runtime-enrolment.ts";
import { createRuntimeIdle } from "./runtime-idle.ts";
import { createFinishedDockerCleanup } from "./sandbox-finish.ts";
import { createSandboxLifecycle } from "./sandbox-lifecycle.ts";
import { createPullRequestScanJob } from "./sandbox-pull-requests.ts";
import { dockerMounts, outputMounts, runtimeMounts } from "./server-mounts.ts";
import type { ServerModule } from "./server-registration.ts";
import { createServerRoutineScheduler } from "./server-routines.ts";
import type { ServerServices } from "./server-services.ts";
import type { ServerLifecycleLane } from "./server-workers.ts";

export function createWorkerServices(services: ServerServices, controlRoutes: ControlRoutes) {
  const { sql, providers } = services;
  const lifecycleProvider = createMcpSandboxProviderResolver(sql, providers);
  const lifecycle = createSandboxLifecycle(sql, lifecycleProvider);
  return { ...services, lifecycle, controlRoutes };
}

type WorkerServices = ReturnType<typeof createWorkerServices>;
export type LaneFactory = (services: WorkerServices) => ServerLifecycleLane | undefined;

const jobsLane: LaneFactory = ({
  githubApp,
  goldenBuilds,
  goldenRetirements,
  sql,
  jobs,
  store,
  config,
  providers,
  runtimeCommands,
  runtimeCheckpoint,
  relayHub,
  dockerBootstrap,
  dockerEnabled,
  runtimeGitHub,
  runtimeMcp,
  webhooks,
  options,
  outputs,
  langfuse,
  control,
  controlRoutes,
  modal,
  launchJob,
  resumeJob,
  launchCleanupJob,
  accountTurns,
  deploymentId,
}) => {
  const prScan = githubApp
    ? createPullRequestScanJob(
        sql,
        jobs,
        { store, app: githubApp, encryptionKey: config.encryptionKey },
        async (target, request) => {
          const epoch = target.runtime_epoch;
          if (epoch === null) throw Error("No enrolled runtime for PR scan.");
          return createRuntimeAgent(
            {
              call: (owner, command, options) =>
                runtimeCommands.call(owner, command, { ...options, expectedEpoch: epoch }),
            },
            {
              provider: target.provider,
              harness: target.harness,
              ownerId: target.owner_id,
              sandboxId: target.id,
              providerSandboxId: target.provider_sandbox_id,
              cwd: "/home/user",
              defaults: { model: "", reasoningEffort: "" },
            },
          ).exec(request);
        },
      )
    : undefined;
  const { stop: wrapStop, ...durable } =
    sql?.transaction && config.encryptionKey
      ? durableWorkers({ sql, jobs, config, modal, runtimeCommands, runtimeMcp, dockerEnabled })
      : {};
  const createWorkerStop: typeof createStopJob = (...args) => {
    const job = createStopJob(...args);
    return wrapStop?.(job) ?? job;
  };
  const runner = createJobsRunner(
    jobs,
    {
      delete: launchCleanupJob ?? modal.launchCleanupJob,
      ...(launchJob ? { launch: launchJob } : {}),
      ...(config.encryptionKey
        ? {
            resume: resumeJob,
            ...durable,
            stop: createWorkerStop(
              sql,
              config.encryptionKey,
              undefined,
              undefined,
              createMcpSandboxProviderResolver(sql, providers),
              deploymentId,
            ),
            [MODAL_INITIAL_TURN]: createModalInitialTurnJob(
              sql,
              config.encryptionKey,
              accountTurns,
              createGoldenRuntimeEnvironment(sql, config.encryptionKey),
              runtimeCommands,
              runtimeMcp.prepare,
              runtimeGitHub,
              control.sandboxArmadaAccess?.restoreEnrolled,
            ),
            turn_dispatch: createTurnDispatchJob(
              sql,
              config.encryptionKey,
              createQueuedSandboxDispatch(controlRoutes, control),
              Date.now,
              createTemplatePause(sql, runtimeCheckpoint, {
                hasActiveRelay: (id) => relayHub.hasActiveRelay(id),
                ...(dockerBootstrap
                  ? {
                      dockerStop: (actor, id, requestId) =>
                        createDockerHostStore(sql, config.encryptionKey).enqueueStop(actor, id, requestId, {
                          checkpoint: requestId,
                        }),
                    }
                  : {}),
              }),
            ),
          }
        : {}),
      golden_build: createGoldenBuildJob(goldenBuilds),
      langfuse_export: langfuse.exportJob,
      maintenance: retentionMaintenanceJob(sql, control.applicationVault, options.logError, undefined, {
        eventRetentionHours: config.eventRetentionHours,
        jobRetentionDays: config.jobRetentionDays,
      }),
      webhook: { concurrency: 16, run: webhooks.run },
      ...(prScan ? { pr_scan: prScan } : {}),
      ...(config.encryptionKey ? { [OUTPUTS_CAPTURE]: outputs.captureJob } : {}),
      snapshot_retirement: {
        concurrency: 4,
        timeoutMs: 30_000,
        run: (job, context) => goldenRetirements.runJob(job.id, context),
      },
    },
    options.logError,
  );
  let seeded = false;
  let nextCaptureEnqueueAt = 0;
  return {
    ...runner,
    async reconcileOne(signal) {
      if (!seeded && !signal.aborted) {
        try {
          await seedRetentionMaintenance(jobs);
          seeded = true;
        } catch {
          (options.logError ?? console.error)("armada: retention maintenance scheduling unavailable.");
        }
      }
      const now = control.now?.().getTime() ?? Date.now();
      if (now >= nextCaptureEnqueueAt) {
        nextCaptureEnqueueAt = now + 30_000;
        try {
          await outputs.enqueueCaptures(jobs, signal);
        } catch {
          (options.logError ?? console.error)("armada: output capture scheduling unavailable.");
        }
      }
      return runner.reconcileOne(signal);
    },
    async drain() {
      await runner.drain();
      await outputs.drain();
    },
  };
};

const idleLane: LaneFactory = ({ sql, config, runtimeCheckpoint, idleDelayMs, dockerBootstrap, relayHub }) =>
  createRuntimeIdle(sql, config.encryptionKey, runtimeCheckpoint, {
    delayMs: idleDelayMs,
    hasActiveRelay: (sandboxId) => relayHub.hasActiveRelay(sandboxId),
    ...(dockerBootstrap
      ? {
          dockerStop: (actor, id, requestId) =>
            createDockerHostStore(sql, config.encryptionKey).enqueueStop(actor, id, requestId, {
              checkpoint: requestId,
            }),
          dockerDirectStop: (tx, actor, id) =>
            createDockerHostStore(scopedRuntimeSql(tx), config.encryptionKey).enqueueCleanup(actor, id, {
              requestId: crypto.randomUUID(),
              operation: "stop",
            }),
        }
      : {}),
  });

const dockerCleanupLane: LaneFactory = ({ sql, config }) => createFinishedDockerCleanup(sql, config.encryptionKey);
const invitationWorker = ({ env, control }: ServerServices) => {
  const invitations = control.invitations;
  return env.ARMADA_INVITATION_MAIL === "supabase" && invitations
    ? () => startInvitationWorker(invitations)
    : undefined;
};

const routineWorker =
  ({ sql, control, templates, providers, data, options }: ServerServices) =>
  () =>
    startRoutineWorker(createServerRoutineScheduler({ sql, control, templates, providers, data }), options.logError);

export function extraReaperLanes({ options }: ServerServices) {
  return (options.providerReaperSources ?? []).map((source) => ({
    name: `${source.provider}-inventory:${source.sourceId}`,
    lane: createProviderReaper(source, options.log),
  }));
}

export const jobsModule: ServerModule = ({ workers }) => {
  workers.managed.set("jobs", jobsLane);
};
export const outputModule: ServerModule = ({ mounts }) => {
  mounts.push(outputMounts);
};
export const delegatedAccessModule: ServerModule = ({ workers }) => {
  workers.managed.set("delegated-access", ({ delegatedAccess }) => delegatedAccess.childWorker);
};
export const dockerModule: ServerModule = ({ mounts, workers }) => {
  mounts.push(dockerMounts);
  workers.managed.set("docker-cleanup", dockerCleanupLane);
};
export const runtimeModule: ServerModule = ({ mounts, workers, shutdown }) => {
  mounts.push(runtimeMounts);
  workers.managed.set("runtime-idle", idleLane);
  shutdown.stopSockets = async ({ runtimeSockets, relayHub, relayPreview }) => {
    await Promise.all([runtimeSockets.stop(), relayPreview.stop(), relayHub.stop()]);
  };
};
const modalArtifactWorker = ({ modal, modalArtifactCache, options }: ServerServices) => {
  if (!modalArtifactCache) return undefined;
  return () => {
    const stop = new AbortController();
    const logError = options.logError ?? console.error;
    const done = modal
      .warmRegisteredArtifactCaches(modalArtifactCache, stop.signal, logError)
      .catch(() => logError("Modal startup artifact warming failed while accessing the registry database."));
    return { stop: () => stop.abort(), done };
  };
};

export const modalModule: ServerModule = ({ workers }) => {
  workers.background.set("modal-artifacts", modalArtifactWorker);
  workers.isolated.set("modal-inventory", ({ modal, options }) => modal.inventoryReaper(options.log));
};
export const mcpBackgroundModule: ServerModule = ({ workers }) =>
  workers.beforeListen.push(({ mcp }) => mcp.startBackground());
export const mcpModule: ServerModule = ({ mounts, shutdown }) => {
  mounts.push(({ mcp }) => [mcp.route]);
  shutdown.closeMcp = ({ mcp }) => mcp.close();
};
export const invitationModule: ServerModule = ({ workers }) => workers.background.set("invitations", invitationWorker);
export const routineModule: ServerModule = ({ workers }) => workers.background.set("routines", routineWorker);

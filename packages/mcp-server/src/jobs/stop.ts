import { type MachineIdentity, type Provider, ProviderError, type Sql, VaultError } from "@armada/core/server";
import type { ModalProvider } from "@armada/provider-modal";
import { carryPausedTurns } from "../account-template-pause.ts";
import { type DurableDockerStop, durableStopOptions, lockCancelledDockerLaunch } from "../docker-durable-stop.ts";
import { createDockerHostStore, DockerHostDenied } from "../docker-host-store.ts";
import { DockerMachinePending } from "../docker-machine-adapter.ts";
import { createDockerOutputReader } from "../docker-outputs.ts";
import { durableChildCompleted } from "../durable-agents-children.ts";
import {
  assertDisputedStop,
  assertStopSettlement,
  resolveStopBinding,
  resolveStopClaim,
  type StopBinding,
  sameStopTarget,
} from "../machine-binding.ts";
import { scopedRuntimeSql } from "../runtime-enrolment.ts";
import { holdModalStop, recordDockerCleanupReceipt, settleModalStop, transitionSandbox } from "../sandbox-lifecycle.ts";
import { enqueueStopOutput, type StagedOutput, stageStopOutputs } from "../sandbox-outputs.ts";
import { preserveBeforeStop } from "../work-preservation.ts";
import { createBoatStop } from "./boat-stop.ts";
import { CREATE_ABSENCE_GRACE_MS } from "./modal-launch.ts";
import type { Job, JobContext, JobKind, JobResult } from "./runner.ts";
import { createJobsStore, mergeStopOutcome, recordDockerLaunchEvidence, withJobLease } from "./store.ts";
export interface DockerStopIntent {
  actor: { userId: string; orgId: string };
  actorEpoch: string;
  checkpoint?: string;
  workMerged?: boolean;
  machineId?: string;
  generation: number;
  runtimeEpoch?: string;
  idleSequence?: string;
  exitPending?: true;
  retryAfter?: string;
  daemonGeneration?: string;
  hostId: string;
  installationId: string;
  captureUntil: number;
}
type DockerExpiry = { expired: true; orgId: string };
export type BoundStopHandler = (job: Job, context: JobContext, binding: StopBinding) => Promise<JobResult>;
type StopDispute = Extract<Awaited<ReturnType<typeof resolveStopClaim>>, { disputed: boolean }>;
type StopOperation = (...args: Parameters<BoundStopHandler>) => Promise<JobResult | StopDispute>;

class ModalStopArchived extends Error {}

class ModalStopDisputed extends Error {
  constructor(readonly dispute: StopDispute) {
    super("Modal stop evidence disputed.");
  }
}

function modalStopHold(sandboxId: string, generation: string) {
  return {
    status: "retry",
    after: new Date("9999-01-01T00:00:00Z"),
    async commit(tx) {
      await holdModalStop(tx, sandboxId, generation);
    },
  } satisfies JobResult;
}

export function createStopJob(
  sql: Sql,
  key: string,
  readOutputs = createDockerOutputReader(sql, key),
  now = Date.now,
  resolveModal?: (sandboxId: string) => Promise<Provider>,
  deploymentId = "",
  resolveBoat?: Parameters<typeof createBoatStop>[4],
  durableModal?: BoundStopHandler,
) {
  const boatStop = createBoatStop(sql, key, deploymentId, now, resolveBoat);
  const hosts = createDockerHostStore(sql, key);
  const jobs = createJobsStore(sql, key);
  const runDurable: BoundStopHandler = async (job, context, binding) => {
    const { sandboxId, generation, orgId, ownerId, host, docker, actor: durable } = binding;
    const intent = job.payload as DurableDockerStop | null;
    if (
      !host ||
      !docker ||
      !durable ||
      !intent ||
      intent.durableDocker !== durable.id ||
      intent.orgId !== orgId ||
      intent.ownerId !== ownerId ||
      intent.hostId !== host.hostId ||
      intent.installationId !== host.installationId ||
      intent.daemonGeneration !== host.daemonGeneration ||
      intent.machineGeneration !== docker.machineGeneration ||
      !!intent.removeOnly !== !!docker.removalSource ||
      ("machineId" in intent
        ? !docker.machineId || intent.machineId !== docker.machineId
        : intent.pendingCreate?.actorGeneration !== durable.generation)
    )
      return { status: "fail", reason: "stop_authority_changed" };
    const { hostId, installationId, daemonGeneration } = host;
    const actor = { userId: ownerId, orgId };
    const canDispatch = async (tx: Sql) => {
      const allowed = await context.canDispatch(tx);
      const current = await resolveStopBinding(tx, job, key);
      context.signal.throwIfAborted();
      if (!current || !sameStopTarget(binding, current)) throw new DockerMachinePending("unknown");
      return allowed;
    };
    const assertEvidence = async (tx: Sql, operation?: "stop" | "delete") => {
      const command = operation && docker.commands?.[operation];
      if (
        operation &&
        (!command ||
          command.cancelled ||
          command.outcome !== "completed" ||
          command.hostId !== hostId ||
          command.ownerId !== ownerId ||
          (docker.ownerEpoch !== null && command.epoch !== docker.ownerEpoch))
      )
        throw new Error("Docker backing stop target changed.");
      if ("pendingCreate" in intent && !(await lockCancelledDockerLaunch(tx, sandboxId, intent)))
        throw new Error("Docker backing stop target changed.");
    };
    let dispatched: boolean | undefined;
    let handoff = false;
    let undispatched = false;
    const machine = hosts.machineCleanup(actor, {
      hostId,
      installationId,
      durable: {
        id: durable.id,
        lifecycle: generation,
        jobId: job.id,
        daemonGeneration,
        async dispatch(tx, operation, retry) {
          if (intent.removeOnly && operation !== "delete") throw new DockerHostDenied();
          dispatched = await canDispatch(tx);
          handoff = !dispatched && operation === "delete" && !retry && !intent.removeOnly;
          return dispatched;
        },
      },
    });
    try {
      const allocation =
        "machineId" in intent
          ? intent
          : await hosts.reconcilePendingStop(job, intent, async (tx) => {
              dispatched = await canDispatch(tx);
              return dispatched;
            });
      if (!allocation || allocation === "unknown") throw new DockerHostDenied();
      if (allocation === "pending") throw new DockerMachinePending("pending");
      if (typeof allocation === "string") undispatched = allocation === "undispatched";
      else {
        if (!docker.machineId || allocation.machineId !== docker.machineId)
          return { status: "retry", after: new Date(now() + 2000), unattempted: true };
        const target = { sandboxId, generation: Number(docker.machineGeneration), machineId: docker.machineId };
        if (await machine.stop({ ...target, retain: false, signal: context.signal }))
          return { status: "fail", reason: "stop_retention_unexpected" };
      }
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof DockerHostDenied) return { status: "fail", reason: "stop_authority_changed" };
      if (!(error instanceof DockerMachinePending)) throw error;
      if (handoff)
        return {
          status: "done",
          async commit(tx) {
            await assertEvidence(tx, "stop");
            const requestId = `remove:${daemonGeneration}`;
            const removal: DurableDockerStop = { ...intent, removeOnly: true };
            const options = durableStopOptions(orgId, now);
            const nextId = await jobs.enqueue("stop", sandboxId, Number(generation), requestId, removal, options, tx);
            await mergeStopOutcome(tx, job.id, { docker_removal_job: nextId });
          },
        };
      if (dispatched === false) return { status: "fail", reason: "stop_dispatch_deadline" };
      return {
        status: "retry",
        after: new Date(now() + ((await context.canDispatch()) ? 2_000 : 30_000)),
        ...(!dispatched && { unattempted: true as const }),
      };
    }
    return {
      status: "done",
      outcome: undispatched ? { docker_undispatched: daemonGeneration } : { docker_removed: daemonGeneration },
      async commit(tx) {
        await assertEvidence(tx, undispatched ? undefined : "delete");
        const result = await recordDockerCleanupReceipt(tx, sandboxId, Number(generation), "stop");
        if (result.kind === "conflict") throw new Error("Docker backing stop target changed.");
        if (undispatched && "pendingCreate" in intent) {
          await recordDockerLaunchEvidence(tx, intent.pendingCreate.launchId, {
            docker_undispatched: daemonGeneration,
          });
        }
        if (intent.expired)
          await transitionSandbox(tx, {
            sandboxId,
            expectedGeneration: generation,
            fromStates: ["stopped", "failed"],
            toState: "stopped",
            actor: "docker_host",
            code: "docker_expiry_observed",
            effects: [],
          });
      },
    };
  };
  const runModal: StopOperation = async (job, context, binding) => {
    const { sandboxId, generation, recordId, orgId, deadline } = binding;
    if (!resolveModal) return { status: "fail", reason: "modal_stop_unavailable" };
    const {
      rows: [target],
    } = await sql.query<{
      status: "failed" | "stopping" | "stopped";
      confirmed_exit: boolean;
      resume_generation: string | null;
      resume_deadline_at: Date | null;
      expires_at: Date;
      retention_required: boolean;
      checkpoint: { epoch: string; watermark: number } | null;
    }>(
      `select s.status,s.stopped_at is not null as confirmed_exit,s.expires_at,
       (coalesce(s.status_reason in ('idle_paused','work_merged'),false) or exists(
         select 1 from public.sandbox_transitions t where t.sandbox_id=s.id and t.generation=$2
           and t.code='runtime_retained_stop'
       )) as retention_required,
       p.checkpoint,resume.generation::text as resume_generation,resume.deadline_at as resume_deadline_at
       from public.sandboxes s
       left join lateral (
         select r.generation,r.state,r.deadline_at,coalesce(r.outcome#>'{evidence,checkpoint}',r.outcome->'checkpoint') as checkpoint
         from public.jobs r where r.sandbox_id=s.id and r.org_id=s.org_id
           and r.kind='resume' and r.generation in (s.lifecycle_generation,s.lifecycle_generation-1)
         order by r.generation desc limit 1
       ) resume on true
       left join lateral (
         select jsonb_build_object('epoch',p.epoch::text,'watermark',p.watermark) as checkpoint
         from public.runtime_enrolments r join public.runtime_checkpoints p on p.sandbox_id=r.sandbox_id
         where r.sandbox_id=s.id and not s.application_secret_tainted and p.completed_at is not null
           and p.watermark=(select coalesce(max(sequence),0) from public.runtime_events where sandbox_id=s.id)
           and (p.epoch=r.epoch or (
             resume.state<>'done' and p.epoch::text=resume.checkpoint->>'epoch'
               and r.epoch::text=resume.checkpoint->>'target'
               and p.watermark::text=resume.checkpoint->>'watermark'
           ))
         order by p.epoch desc limit 1
       ) p on true
       where s.id=$1 and s.lifecycle_generation=$2 and s.provider=$4 and s.runtime_transport='dialout'
         and ((s.status in ('stopping','failed') and s.stop_requested_at is not null and s.stopped_at is null)
           or (s.status in ('stopped','failed') and s.stop_requested_at is null and s.stopped_at is not null))
         and s.provider_sandbox_id=$3 and s.deleted_at is null`,
      [sandboxId, generation, recordId, binding.provider],
    );
    if (!target) return { status: "fail", reason: "modal_stop_target_changed" };
    const publish = async (tx: Sql) => {
      await durableChildCompleted(tx, key, sandboxId, "stopped");
      await enqueueStopOutput(tx, jobs, sandboxId, orgId, generation);
    };
    if (target.confirmed_exit) return { status: "done", commit: publish };
    const prior = job.outcome as {
      modal_checkpoint?: typeof target.checkpoint;
      modal_capture_complete?: boolean;
      modal_physical?: Pick<MachineIdentity, "machineId" | "generation">;
      output?: StagedOutput;
    } | null;
    const checkpoint = prior?.modal_checkpoint === undefined ? target.checkpoint : prior.modal_checkpoint;
    const retain = Boolean(checkpoint) || target.retention_required;
    const reconcileOnly = (retain && !checkpoint) || !(deadline > now()) || !(await context.canDispatch());
    let dispatched = false;
    const checkArchive = (current: StopBinding | undefined) => {
      if (
        binding.ordinaryModal &&
        binding.actor &&
        binding.actor.status !== "archived" &&
        current?.actor?.attached &&
        current.actor.status === "archived" &&
        current.actor.id === binding.actor.id &&
        current.actor.generation === binding.actor.generation
      )
        throw new ModalStopArchived("Modal stop actor archived.");
    };
    const write = async (work: (tx: Sql) => Promise<void>) => {
      const current = await withJobLease(sql, job, async (tx) => {
        context.signal.throwIfAborted();
        await work(tx);
        return resolveStopClaim(tx, job, key);
      });
      context.signal.throwIfAborted();
      if (current && "disputed" in current) throw new ModalStopDisputed(current);
      checkArchive(current);
      if (!current || !sameStopTarget(binding, current) || current.resuming)
        throw new Error("Modal stop claim changed.");
      if (!current.ownerIsMember) throw new VaultError("forbidden", "Modal stop authority changed.");
      if (!reconcileOnly && !(deadline > now())) throw new Error("Modal stop deadline elapsed.");
    };
    const { signal } = context;
    const retry = { status: "retry", after: new Date(now() + (reconcileOnly ? 30_000 : 1_000)) } satisfies JobResult;
    const hold = modalStopHold(sandboxId, generation);
    if (!binding.ownerIsMember) return hold;
    let retentionLost = false;
    try {
      const provider = (await resolveModal(sandboxId)) as ModalProvider;
      const creatingAbsenceEligible =
        target.resume_deadline_at !== null &&
        now() >=
          Math.min(new Date(target.resume_deadline_at).getTime(), new Date(target.expires_at).getTime()) +
            CREATE_ABSENCE_GRACE_MS;
      const { machine, physical, stopped } = await provider.runtimeStopMachine({
        recordId,
        sandboxId,
        generation: Number(generation),
        resumeGeneration: target.resume_generation === null ? undefined : Number(target.resume_generation),
        physical: prior?.modal_physical,
        checkpoint,
        write,
        signal,
        reconcileOnly,
        creatingAbsenceEligible,
        deadlineAt: reconcileOnly ? undefined : deadline,
      });
      if (
        prior?.modal_physical &&
        (physical.machineId !== prior.modal_physical.machineId ||
          physical.generation !== prior.modal_physical.generation)
      )
        return retry;
      if (!reconcileOnly && !prior?.modal_physical) {
        await write((tx) => mergeStopOutcome(tx, job.id, { modal_checkpoint: checkpoint, modal_physical: physical }));
        binding.physical = physical;
      }
      if (!reconcileOnly && !stopped && !prior?.modal_capture_complete && !prior?.output) {
        const preservation = await preserveBeforeStop(sql, provider, sandboxId, recordId, {
          token: `${job.id}:${job.lease_epoch}`,
          generation: Number(generation),
          signal,
        });
        const currentCheckpoint =
          checkpoint &&
          target.checkpoint?.epoch === checkpoint.epoch &&
          target.checkpoint.watermark === checkpoint.watermark;
        if (preservation === "pending" || (preservation === "requires_retention" && !currentCheckpoint)) return retry;
        await stageStopOutputs(sql, key, job, context, provider, deadline - 90_000 - now());
        await write((tx) => mergeStopOutcome(tx, job.id, { modal_capture_complete: true }));
      }
      const current = await resolveStopClaim(sql, job, key);
      if (current && "disputed" in current) return current;
      checkArchive(current);
      if (!current || !sameStopTarget(binding, current) || current.resuming) return retry;
      if (!current.ownerIsMember) return hold;
      if (!reconcileOnly && !(await context.canDispatch())) return retry;
      const remaining = deadline - now();
      if (!reconcileOnly && !(remaining > 0)) return retry;
      const stopSignal = reconcileOnly ? signal : AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      signal.throwIfAborted();
      dispatched = true;
      const retained = await machine.stop({
        machineId: physical.machineId,
        generation: Number(generation),
        sandboxId,
        retain,
        signal: stopSignal,
      });
      signal.throwIfAborted();
      if (stopSignal.aborted) return retry;
      retentionLost = retain && retained === null;
      if (
        retained &&
        (retained.kind !== "image" || retained.generation !== Number(generation) || retained.sandboxId !== sandboxId)
      )
        return retry;
    } catch (error) {
      signal.throwIfAborted();
      // WARNING: The write callback also journals effects inside machine.stop. Those attempts stay charged.
      if (!dispatched && error instanceof ModalStopArchived) return { ...retry, unattempted: true };
      if (!dispatched && error instanceof ModalStopDisputed) return error.dispute;
      if (
        (error instanceof VaultError &&
          ["missing_credential", "credential_refused", "forbidden"].includes(error.code)) ||
        (error instanceof ProviderError && ["unauthorized", "forbidden"].includes(error.code))
      )
        return hold;
      return retry;
    }
    return {
      status: "done",
      async commit(tx) {
        await settleModalStop(
          tx,
          sandboxId,
          generation,
          target.status === "failed" ? "failed" : "stopping",
          retentionLost,
        );
        if (checkpoint && !retentionLost) await mergeStopOutcome(tx, job.id, { modal_checkpoint: checkpoint });
        await publish(tx);
      },
    };
  };

  const durableOperations: Partial<Record<StopBinding["provider"], BoundStopHandler | undefined>> = {
    docker: runDurable,
    modal: durableModal,
  };
  const operations: Record<StopBinding["provider"], StopOperation> = {
    boat(job, context, binding) {
      return boatStop(job, {
        ...context,
        async canDispatch(tx) {
          const current = await resolveStopBinding(tx ?? sql, job, key);
          return (
            !!current &&
            sameStopTarget(binding, current) &&
            !current.resuming &&
            binding.deadline > now() &&
            context.canDispatch(tx)
          );
        },
      });
    },
    modal: runModal,
    async docker(job, context, binding) {
      const { sandboxId, generation, orgId, host } = binding;
      if (!host || !job.payload || typeof job.payload !== "object")
        return { status: "fail", reason: "stop_intent_missing" };
      const expired = host.expiryReported;
      const finish = (retentionLost = false) =>
        ({
          status: "done",
          async commit(tx) {
            const settled = expired
              ? await transitionSandbox(tx, {
                  sandboxId,
                  expectedGeneration: generation,
                  fromStates: ["starting", "ready", "running", "stopping", "stopped", "failed"],
                  toState: "stopped",
                  actor: "docker_host",
                  code: "docker_expiry_observed",
                  effects: [],
                })
              : await recordDockerCleanupReceipt(
                  tx,
                  sandboxId,
                  Number(job.generation),
                  retentionLost ? "stop_retention_lost" : "stop",
                );
            if (settled.kind !== "applied") throw new Error("Docker stop settlement changed generation.");
            await durableChildCompleted(tx, key, sandboxId, "stopped");
            await enqueueStopOutput(tx, jobs, sandboxId, orgId, expired ? generation : settled.generation);
          },
        }) satisfies JobResult;
      if (expired) {
        const report = job.payload as DockerExpiry;
        if (report.expired !== true || report.orgId !== orgId || "durableDocker" in report)
          return { status: "fail", reason: "stop_authority_changed" };
        return finish();
      }
      const intent = job.payload as DockerStopIntent;
      if (
        "expired" in intent ||
        intent.actor?.orgId !== orgId ||
        intent.hostId !== host.hostId ||
        intent.installationId !== host.installationId ||
        (intent.daemonGeneration !== undefined && intent.daemonGeneration !== host.daemonGeneration)
      )
        return { status: "fail", reason: "stop_authority_changed" };
      const { signal } = context;
      const retry = (delay = 2_000) => ({ status: "retry", after: new Date(now() + delay) }) satisfies JobResult;
      const deadlineFailure = {
        status: "fail",
        reason: "stop_dispatch_deadline",
        commit: (tx) => hosts.settleLateStop(tx, sandboxId, generation, intent),
      } satisfies JobResult;
      const advanced = generation !== String(intent.generation);
      if (advanced || intent.exitPending) {
        const outcome = await hosts.stopOutcome(sandboxId, generation, intent);
        signal.throwIfAborted();
        if (outcome === "stopped" || outcome === "retention_lost") return finish(outcome === "retention_lost");
        if (outcome === "retention_unknown") return retry(30_000);
        if (outcome === "refused") return { status: "fail", reason: "stop_receipt_refused" };
      }
      const mayDispatch = await context.canDispatch();
      if (advanced) return mayDispatch ? { ...retry(), unattempted: true } : retry(30_000);
      if (!mayDispatch) return deadlineFailure;
      if (!job.outcome && !intent.exitPending) {
        if (await hosts.pendingLaunchPrompt(sandboxId, intent)) return { ...retry(), unattempted: true };
        await stageStopOutputs(
          sql,
          key,
          job,
          context,
          readOutputs(sandboxId, intent.runtimeEpoch),
          Math.min(intent.captureUntil, binding.deadline - 98_000) - now(),
        );
      }
      signal.throwIfAborted();
      if (!(await context.canDispatch())) return deadlineFailure;
      let target: Awaited<ReturnType<typeof hosts.lockStop>>;
      let retainedWithoutDispatch = false;
      const lockPrerequisites = async (tx: Sql) => {
        const current = await resolveStopBinding(tx, job, key);
        if (!current || !sameStopTarget(binding, current)) throw new DockerHostDenied();
        target = await hosts.lockStop(tx, sandboxId, intent);
      };
      const dispatch = async (tx: Sql) => {
        if (!target) throw new Error("Docker stop dispatch requires a Machine binding.");
        const machine = createDockerHostStore(scopedRuntimeSql(tx), key).machineCleanup(intent.actor, intent);
        await machine.stop({ sandboxId, ...target, retain: true, signal }).catch((error) => {
          if (!(error instanceof DockerMachinePending)) throw error;
        });
      };
      try {
        if (intent.exitPending) {
          const dispatchIfCurrent = async (tx: Sql) => {
            if (!(await context.canDispatch(tx))) return;
            if (target) await dispatch(tx);
            else retainedWithoutDispatch = true;
          };
          await withJobLease(sql, job, dispatchIfCurrent, lockPrerequisites);
        } else {
          await context.handoffGeneration({
            lockPrerequisites,
            async advance(tx) {
              const idleCode = intent.workMerged ? "docker_work_merged" : "docker_idle_paused";
              const result = await transitionSandbox(tx, {
                sandboxId,
                expectedGeneration: intent.generation,
                fromStates: ["starting", "ready", "running"],
                toState: "stopping",
                actor: intent.checkpoint ? "idle" : "owner",
                code: intent.checkpoint ? idleCode : "docker_stop_admitted",
                effects: [],
              });
              if (result.kind === "conflict") throw new Error("Docker stop target changed.");
              if (intent.checkpoint && !intent.workMerged) await carryPausedTurns(tx, sandboxId, result.generation);
              if (target) return dispatch(tx);
              const settled = await recordDockerCleanupReceipt(tx, sandboxId, result.generation, "stop");
              if (settled.kind === "conflict") throw new Error("Docker stop settlement changed generation.");
              await durableChildCompleted(tx, key, sandboxId, "stopped");
              retainedWithoutDispatch = true;
            },
          });
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DockerMachinePending) return { ...retry(), unattempted: true };
        if (error instanceof DockerHostDenied) return { status: "fail", reason: "stop_authority_changed" };
        throw error;
      }
      if (retainedWithoutDispatch) return finish();
      return intent.exitPending ? { ...retry(), unattempted: true } : retry();
    },
  };
  const disputedStop = (job: Job, binding: StopDispute) => {
    const current = now();
    if (binding.deadline > current) {
      const slowRetry = 30_000;
      const dispatchRetry = 1_000;
      const checkpointBudget = 1_000;
      const remainingAfterSlowRetry = binding.deadline - current - slowRetry;
      const delay = remainingAfterSlowRetry >= dispatchRetry + checkpointBudget ? slowRetry : dispatchRetry;
      return { status: "retry", after: new Date(current + delay), unattempted: true } satisfies JobResult;
    }
    const hold = modalStopHold(binding.sandboxId, binding.generation);
    return {
      ...hold,
      unattempted: true,
      async commit(tx) {
        await assertDisputedStop(tx, job, key, binding.deadline);
        await hold.commit(tx);
      },
    } satisfies JobResult;
  };
  return {
    concurrency: 32,
    async run(job, context) {
      context.signal.throwIfAborted();
      const binding = await resolveStopClaim(sql, job, key);
      context.signal.throwIfAborted();
      if (!binding) return { status: "fail", reason: "stop_target_changed" };
      if ("disputed" in binding) return disputedStop(job, binding);
      if (!binding.host) {
        if ((!binding.actor || binding.ordinaryModal) && job.payload !== null)
          return { status: "fail", reason: "stop_target_changed" };
        if (binding.resuming) return { status: "retry", after: new Date(now() + 1_000), unattempted: true };
      }
      const operation =
        binding.actor && !binding.ordinaryModal ? durableOperations[binding.provider] : operations[binding.provider];
      if (!operation || (binding.actor && (!binding.actor.attached || !binding.capabilities.durableVolume)))
        return { status: "fail", reason: "stop_authority_changed" };
      const result = await operation(job, context, binding);
      if ("disputed" in result) return disputedStop(job, result);
      const commit = result.commit;
      if (!commit) return result;
      return {
        ...result,
        async commit(tx) {
          await assertStopSettlement(tx, job, binding, key);
          if (binding.actor) context.signal.throwIfAborted();
          await commit(tx);
          if (binding.actor) context.signal.throwIfAborted();
        },
      };
    },
  } satisfies JobKind;
}

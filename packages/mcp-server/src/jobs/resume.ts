import { createHash } from "node:crypto";
import {
  DOCKER_LAUNCH_FAILURE_MESSAGES,
  DockerRetentionEnded,
  dockerWorkspaceReclaimedMessage,
  HARNESS_CAPABILITIES,
  isSandboxProvider,
  ProviderError,
  type SandboxPlacementProviderId,
} from "@armada/core";
import { dockerStartupDiagnostic } from "@armada/core/contract";
import {
  decryptSecret,
  encryptSecret,
  failureDiagnostic,
  SANDBOX_STOP_MARGIN_SECONDS,
  type Sql,
  toBytea,
  VaultError,
} from "@armada/core/server";
import type { startBoatRuntime } from "@armada/provider-boat";
import type { ModalProvider } from "@armada/provider-modal";
import { lockTemplateResume, recordTemplateResume } from "../account-template-turn.ts";
import { type AccountTurnQueue, accountTurnInputDigest } from "../account-turn-queue.ts";
import { failTurnReceipt, lockTurnReceiptWrites, resetResumeTurn, turnJobRequest } from "../account-turn-recovery.ts";
import type { Caller } from "../caller.ts";
import { createSqlData, type SandboxView } from "../data.ts";
import { admitDockerCapacity } from "../docker-capacity.ts";
import { createDockerHostStore } from "../docker-host-store.ts";
import { DockerHostUpgradeRequired, supportsDockerHostProtocol } from "../docker-host-version.ts";
import { createDockerLaunchEnvironment } from "../docker-launch-environment.ts";
import { DockerMachinePending } from "../docker-machine-adapter.ts";
import { createDockerSandboxService } from "../docker-sandbox-service.ts";
import { createGoldenRuntimeEnvironment } from "../golden-runtime-environment.ts";
import { isHostResume, lockResumeBinding, type ResumeTarget, readResumeBinding } from "../machine-binding.ts";
import type { createObservedBoatProvider } from "../observed-boat.ts";
import { recordOperatorDiagnostic } from "../request-observability.ts";
import { lockRuntimeAccount } from "../runtime-account-admission.ts";
import { runtimeAgentFor } from "../runtime-agent.ts";
import type { createRuntimeCommands } from "../runtime-commands.ts";
import { createRuntimeEnrolments } from "../runtime-enrolment.ts";
import type { RuntimeGitHub } from "../runtime-github.ts";
import type { RuntimeMcp } from "../runtime-mcp.ts";
import type { RuntimeResumeInput, RuntimeResumeReceipt, RuntimeTurnClaim } from "../runtime-resume.ts";
import type { RestoreScopedRuntimeAccess } from "../sandbox-armada-access.ts";
import {
  adoptDockerRestoreForCleanup,
  failDockerStartup,
  pendingModalStopOutput,
  prepareResumeGeneration,
  recordBoatResumeCoverage,
  restoreResumeSchedule,
  stopUnfinishedResume,
  transitionSandbox,
} from "../sandbox-lifecycle.ts";
import { ResumeTurnDeferred } from "../tool-error.ts";
import { runtimeWakes, SANDBOX_ADMISSION_WAKE, waitForTimeout } from "../wake-bus.ts";
import { createBoatResumeMachine } from "./boat-resume.ts";
import type { JobKind, JobResult } from "./runner.ts";
import {
  JOBS_WAKE,
  recordResumeAuthority,
  recordResumeBootstrapAcknowledged,
  recordResumeBootstrapTicket,
  wakeEnrolledSandboxJobs,
  withJobLease,
} from "./store.ts";

export type Payload = {
  ownerId: string;
  orgId: string;
  requestId: string;
  source: string;
  target: string;
  watermark: number;
  conversationId: string | null;
  boatMachineId?: string;
  withoutPrompt?: true;
  retainedWorkspace?: true;
};
type Proof = RuntimeResumeReceipt["sourceCheckpoint"] & { target: string };

function resumeProof(input: Payload) {
  return {
    epoch: input.source,
    target: input.target,
    watermark: input.watermark,
    ...(input.conversationId === null ? { empty: true } : {}),
  } satisfies Proof;
}
type Ticket = Parameters<Parameters<ModalProvider["runtimeResumeMachine"]>[0]["ticket"]>[0];
type ResumePreparation = Promise<
  Omit<Descriptor, "enrolmentToken"> & {
    configuration: Record<string, unknown>;
    credentialId?: string;
    credentialVersion?: number;
  }
>;
type Descriptor = NonNullable<Awaited<ReturnType<Parameters<ModalProvider["runtimeResumeMachine"]>[0]["ticket"]>>>;
const conflict = (message = "Resume is pending. Retry with the same request ID.") =>
  new VaultError("conflict", message);

export function createResumeJob(options: {
  sql: Sql;
  key: string;
  commands: ReturnType<typeof createRuntimeCommands>;
  turns: AccountTurnQueue;
  provider(caller: Caller, sandbox: SandboxView): Promise<ModalProvider>;
  boat?(
    caller: Caller,
    sandbox: SandboxView,
  ): Promise<{
    host: ReturnType<typeof createObservedBoatProvider>;
    bootstrap: typeof startBoatRuntime;
    providerAuthority: string;
    legacyLabels?: Readonly<Record<string, string>>;
    authorize(): Promise<void>;
  }>;
  docker?: {
    prepareResume(actor: { userId: string; orgId: string }, id: string): ResumePreparation;
  };
  prepare(
    sandbox: SandboxView,
  ): Promise<Omit<Descriptor, "enrolmentToken"> & { configuration: Record<string, unknown> }>;
  prepareMcp: RuntimeMcp["prepare"];
  prepareGitHub?: RuntimeGitHub["prepareLaunch"];
  restoreScopedAccess: RestoreScopedRuntimeAccess;
}) {
  const { sql, key, commands } = options;
  const authority = createRuntimeEnrolments(sql, key, { allowDockerIssue: true });
  const dockerHosts = createDockerHostStore(sql, key);
  const environment = createGoldenRuntimeEnvironment(sql, key);
  const admitResume = async (
    caller: Caller,
    found: ResumeTarget,
    requestId: string,
    admission:
      | { withoutPrompt: true; readReceipt(tx: Sql): Promise<{ state: string } | undefined> }
      | { withoutPrompt: false; claim: RuntimeTurnClaim | undefined },
  ) => {
    const { withoutPrompt } = admission;
    const claim = withoutPrompt ? undefined : admission.claim;
    if (!HARNESS_CAPABILITIES[found.harness].resume)
      throw new VaultError("unavailable", "This harness cannot resume a stopped conversation.");
    if (!sql.transaction) throw new Error("Resume requires transactional admission.");
    const id = found.id;
    if (found.ownerId !== caller.userId || !caller.orgs.some((org) => org.orgId === found.orgId))
      throw new VaultError("not_found", "No owned runtime resume target.");
    const docker = isHostResume(found) ? found : undefined;
    if (docker && !options.docker) throw conflict("Docker resume is unavailable.");
    if (isSandboxProvider(found.provider))
      await environment.validate(found.provider, { userId: caller.userId, orgId: found.orgId }, id);
    let step: Awaited<ReturnType<typeof lockTemplateResume>>;
    const lockAccount = async (tx: Sql) => {
      await lockTurnReceiptWrites(tx);
      let issuerId: string | undefined;
      if (docker) {
        const members = await tx.query<{ user_id: string; issuer: boolean }>(
          `select m.user_id,m.user_id=h.owner_id as issuer from public.members m join public.docker_hosts h on h.org_id=m.org_id
           where h.id=$1 and h.org_id=$3 and m.user_id in ($2,h.owner_id) order by m.user_id for update of m`,
          [docker.hostId, caller.userId, found.orgId],
        );
        if (admission.withoutPrompt && (await admission.readReceipt(tx))) throw conflict();
        issuerId = members.rows.find((member) => member.issuer)?.user_id;
        if (!issuerId) throw conflict("The retained Docker host is unavailable.");
      }
      if (claim) step = await lockTemplateResume(tx, id, caller.userId, found.orgId, key);
      await lockRuntimeAccount(
        tx,
        caller,
        step
          ? { ...found, credentialId: step.credentialId, credentialVersion: step.credentialVersion, model: step.model }
          : found,
        "Pinned runtime account is unavailable.",
        undefined,
        !step,
      );
      if (docker) {
        const host = await tx.query<{ restore_recovery_supported: boolean }>(
          `select restore_recovery_supported from public.docker_hosts where id=$1 and org_id=$2 and installation_id=$3
             and owner_id=$4 and revoked_at is null and hash is not null and registration_hash is null
             and draining_at is null for update`,
          [docker.hostId, found.orgId, docker.installationId, issuerId],
        );
        if (!host.rows.length) throw conflict("The retained Docker host is unavailable.");
        if (!host.rows[0]?.restore_recovery_supported) throw new DockerHostUpgradeRequired();
        await admitDockerCapacity(tx, docker.hostId);
      }
    };
    const admit = async (tx: Sql) => {
      const binding = await lockResumeBinding(tx, found);
      if (!binding) throw conflict("Resume requires the admitted retained stop.");
      const { generation, conversationId, boatMachineId, expiresAt } = binding;
      if (await pendingModalStopOutput(tx, id, generation))
        throw conflict("Final stop outputs are awaiting publication.");
      const {
        rows: [checkpoint],
      } = await tx.query<{ epoch: string; prior_epoch: string; watermark: string; retained_workspace: boolean }>(
        `select coalesce(c.epoch,e.epoch)::text as epoch,e.epoch::text as prior_epoch,
            coalesce(c.watermark,archive.watermark)::text as watermark,c.epoch is null as retained_workspace
          from public.runtime_enrolments e
          cross join lateral (select coalesce(max(sequence),0) as watermark from public.runtime_events where sandbox_id=$1) archive
          left join public.runtime_checkpoints c on c.sandbox_id=e.sandbox_id and (not $6::boolean or (c.epoch=e.epoch and c.completed_at is not null))
          where e.sandbox_id=$1 and e.runtime_hash is null and e.lifecycle_generation<=$3::bigint
            and (($6::boolean and c.epoch is null and e.epoch>0)
              or (c.completed_at is not null and c.watermark=archive.watermark
            and (c.epoch=e.epoch or exists(select 1 from public.jobs wake
              where wake.sandbox_id=e.sandbox_id and wake.org_id=$7 and wake.kind='resume'
              and wake.generation between $3::bigint-1 and $3::bigint
              and (wake.state='failed' or (wake.generation<$3::bigint and wake.state in ('queued','leased')))
              and coalesce(wake.outcome->'evidence',wake.outcome)->>'boatMachineId'=$4
              and coalesce(wake.outcome->'evidence',wake.outcome)#>>'{checkpoint,epoch}'=c.epoch::text
              and coalesce(wake.outcome->'evidence',wake.outcome)#>>'{checkpoint,watermark}'=c.watermark::text
              and coalesce(wake.outcome->'evidence',wake.outcome)#>>'{checkpoint,target}'=e.epoch::text)
            or exists(select 1 from public.jobs stop where $8::boolean and stop.sandbox_id=e.sandbox_id and stop.org_id=$7
              and stop.kind='stop' and stop.state='done' and stop.generation=$3::bigint
              and stop.outcome#>>'{modal_checkpoint,epoch}'=c.epoch::text
              and stop.outcome#>>'{modal_checkpoint,watermark}'=c.watermark::text))))
            and ($5::boolean or exists(select 1 from public.account_turn_queue q
              join public.mcp_actor_epochs a on a.org_id=q.org_id and a.user_id=q.owner_id and a.epoch=q.actor_epoch
              where q.sandbox_id=e.sandbox_id and q.request_id=$2 and q.state='dispatching'
                and q.org_id=$7 and q.owner_id=$9 and q.account_id=$10 and q.credential_version=$11
                and q.queued_generation=$3::bigint and q.dispatch_generation=$3::bigint for update of q)) order by c.epoch desc limit 1`,
        [
          id,
          requestId,
          generation,
          boatMachineId ?? null,
          withoutPrompt,
          binding.ordinaryDockerStop,
          found.orgId,
          binding.capabilities.stopRetention === "image",
          caller.userId,
          found.credentialId,
          found.credentialVersion,
        ],
      );
      if (!checkpoint || (!conversationId && binding.taskPromptId) || !found.model || !found.reasoningEffort)
        throw conflict("No verified runtime checkpoint and pinned settings are available.");
      if (!withoutPrompt && !claim) throw conflict("The queued request changed.");
      const intent: Payload = {
        ownerId: caller.userId,
        orgId: found.orgId,
        requestId,
        source: checkpoint.epoch,
        target: String(BigInt(checkpoint.prior_epoch) + 1n),
        watermark: Number(checkpoint.watermark),
        conversationId,
        ...(checkpoint.retained_workspace ? { retainedWorkspace: true } : {}),
        ...(withoutPrompt ? { withoutPrompt: true } : {}),
        ...(boatMachineId ? { boatMachineId } : {}),
      };
      const moved = await transitionSandbox(tx, {
        sandboxId: id,
        expectedGeneration: generation,
        fromStates: ["stopped"],
        toState: "starting",
        actor: "resume_admission",
        code: "runtime_resume_job_admitted",
        effects: [
          {
            kind: "resume",
            idem_key: binding.provider,
            max_attempts: 240,
            payload_enc: toBytea(await encryptSecret(JSON.stringify(intent), key)),
            deadline_at: new Date(Math.min(expiresAt.getTime(), Date.now() + 240_000)).toISOString(),
          },
        ],
      });
      if (moved.kind !== "applied" || moved.generation !== binding.targetGeneration)
        throw conflict("Resume admission lost its stopped generation.");
      await prepareResumeGeneration(tx, id, moved.generation, step);
      if (step) await recordTemplateResume(tx, id, requestId, step);
      if (
        !(await recordResumeAuthority(
          tx,
          id,
          moved.generation,
          requestId,
          expiresAt.toISOString(),
          resumeProof(intent),
          intent.boatMachineId,
          withoutPrompt,
        ))
      )
        throw conflict("Resume owner authority changed.");
    };
    if (claim) {
      await claim.handoffGeneration({
        lockPrerequisites: lockAccount,
        async advance(tx, job) {
          const turn = turnJobRequest(job);
          if (
            turn.sandboxId !== id ||
            turn.requestId !== requestId ||
            job.generation !== String(found.lifecycleGeneration)
          )
            throw conflict("The queued request changed.");
          await admit(tx);
        },
      });
    } else {
      await sql.transaction(async (tx) => {
        await lockAccount(tx);
        await admit(tx);
      });
    }
    runtimeWakes.notify(JOBS_WAKE);
  };

  const wake = async (caller: Caller, found: ResumeTarget, requestId: string, claim?: RuntimeTurnClaim) => {
    await admitResume(caller, found, requestId, { withoutPrompt: false, claim });
    throw new ResumeTurnDeferred();
  };

  const resumeDocker = async (
    caller: Caller,
    target: {
      id: string;
      owner_id: string;
      org_id: string;
      harness: ResumeTarget["harness"];
      status: string;
      status_reason: string | null;
      docker_host_id: string;
    },
    requestId?: string,
  ) => {
    const { id } = target;
    if (target.owner_id !== caller.userId)
      throw new ProviderError({
        provider: "docker",
        code: "not_found",
        message: "Sandbox not found.",
        retryable: false,
      });
    if (!HARNESS_CAPABILITIES[target.harness].resume)
      throw new VaultError("unavailable", "This harness cannot resume a stopped conversation.");
    if (target.status === "deleted" && dockerWorkspaceReclaimedMessage(target.status_reason))
      throw new DockerRetentionEnded(target.status_reason);
    if (!requestId)
      throw new ProviderError({
        provider: "docker",
        code: "invalid_request",
        message: "Invalid Docker sandbox request.",
        retryable: false,
      });
    const {
      rows: [host],
    } = await sql.query<{ daemon_protocol: number | null }>(
      "select daemon_protocol from public.docker_hosts where id=$1 and org_id=$2",
      [target.docker_host_id, target.org_id],
    );
    if (!supportsDockerHostProtocol(host?.daemon_protocol)) throw new DockerHostUpgradeRequired();
    const sandbox = await createDockerSandboxService(sql).get({ userId: caller.userId, orgId: target.org_id }, id);
    if (sandbox.ownerId !== caller.userId) throw new VaultError("not_found", "No owned Docker resume target.");
    const readReceipt = async (db: Sql = sql) => {
      const {
        rows: [prior],
      } = await db.query<{ state: string; reason: string | null }>(
        `select j.state,j.outcome->>'reason' as reason from public.jobs j join public.sandboxes s on s.id=j.sandbox_id
           join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
           join public.mcp_actor_epochs e on e.org_id=m.org_id and e.user_id=m.user_id
           where s.id=$1 and s.owner_id=$2 and s.org_id=$3 and j.kind='resume'
             and coalesce(j.outcome->'evidence',j.outcome)->>'requestId'=$4
             and coalesce(j.outcome->'evidence',j.outcome)->>'withoutPrompt'='true'
             and coalesce(j.outcome->'evidence',j.outcome)->>'actorEpoch'=e.epoch::text
           order by j.generation desc limit 1`,
        [id, caller.userId, sandbox.orgId, requestId],
      );
      return prior;
    };
    const wait = runtimeWakes.watch(SANDBOX_ADMISSION_WAKE);
    const signal = AbortSignal.timeout(30_000);
    try {
      let admitted = false;
      while (!signal.aborted) {
        const prior = await readReceipt();
        if (prior?.state === "done") return { id, status: "ready" as const };
        if (prior?.state === "failed")
          throw conflict(prior.reason === "disk_full" ? DOCKER_LAUNCH_FAILURE_MESSAGES.disk : "Docker resume failed.");
        if (!prior && !admitted) {
          try {
            await admitResume(caller, sandbox, requestId, { withoutPrompt: true, readReceipt });
          } catch (error) {
            if (!(error instanceof VaultError) || error.code !== "conflict" || !(await readReceipt())) throw error;
          }
          admitted = true;
        }
        await wait.wait(signal, 250, waitForTimeout);
      }
      throw conflict();
    } finally {
      wait.close();
    }
  };

  const resume = async (caller: Caller, found: SandboxView, input: RuntimeResumeInput) => {
    const wait = runtimeWakes.watch(SANDBOX_ADMISSION_WAKE);
    const signal = AbortSignal.timeout(30_000);
    const request = { id: found.id, request_id: input.request_id, prompt: input.prompt };
    const digest = accountTurnInputDigest(request);
    let submitted = false;
    try {
      while (!signal.aborted) {
        const {
          rows: [row],
        } = await sql.query<{
          proof: Proof | null;
          state: string;
          input_hash: string;
          result_enc: Uint8Array<ArrayBuffer> | null;
        }>(
          `select j.outcome->'checkpoint' as proof,q.state,q.input_hash,q.result_enc from public.account_turn_queue q
             join public.sandboxes s on s.id=q.sandbox_id and s.owner_id=q.owner_id
               and s.org_id=q.org_id and s.deleted_at is null
             join public.members m on m.org_id=q.org_id and m.user_id=q.owner_id
             join public.mcp_actor_epochs e on e.org_id=q.org_id and e.user_id=q.owner_id and e.epoch=q.actor_epoch
             left join public.jobs j on j.sandbox_id=q.sandbox_id and j.generation=q.queued_generation+1
               and j.kind='resume' and j.state='done' and j.generation=q.dispatch_generation
           where q.sandbox_id=$1 and q.request_id=$2 and q.owner_id=$3`,
          [found.id, request.request_id, caller.userId],
        );
        if (!row) {
          if (submitted) throw new VaultError("not_found", "Resume request ownership changed.");
          if (!(await options.turns.accept(caller, request, { resumeOnly: true }))) throw conflict();
          submitted = true;
          continue;
        }
        if (row.input_hash !== digest) throw conflict("Reuse the original resume request ID with identical input.");
        if (row.state === "failed") throw conflict("The queued resume prompt was cancelled.");
        if (row.result_enc) {
          if (!row.proof) throw conflict("The request is not a retained resume.");
          const { target, ...sourceCheckpoint } = row.proof;
          const result = JSON.parse(await decryptSecret(row.result_enc, key)) as Pick<
            RuntimeResumeReceipt,
            "id" | "promptId" | "conversationId" | "status"
          >;
          return {
            ...result,
            requestId: request.request_id,
            resumed: true,
            runtime: { kind: "armada", epoch: target },
            sourceCheckpoint,
          } satisfies RuntimeResumeReceipt;
        }
        await wait.wait(signal, 250, waitForTimeout);
      }
      throw conflict();
    } finally {
      wait.close();
    }
  };

  const adapters: Record<
    SandboxPlacementProviderId,
    {
      disk?: typeof options.boat | undefined;
      image?: typeof options.provider;
      host?: typeof options.docker | undefined;
    }
  > = {
    boat: { disk: options.boat },
    modal: { image: options.provider },
    docker: { host: options.docker },
  };

  const handler: JobKind = {
    concurrency: 8,
    async run(job, context) {
      const { sandbox_id: id, generation: generationText } = job;
      const input = job.payload as Payload | null;
      if (!id || !generationText || !input?.source) return { status: "fail", reason: "resume_intent_missing" };
      const generation = Number(generationText);
      const caller: Caller = { userId: input.ownerId, orgs: [{ orgId: input.orgId, role: "member" }], via: "service" };
      const retry = () => ({ status: "retry", after: new Date(Date.now() + 1_000) }) satisfies JobResult;
      const target = (db: Sql, settled?: "done" | "failed") =>
        readResumeBinding(db, job, input, resumeProof(input), key, settled);
      const current = await withJobLease(sql, job, target);
      const readTicket = async (saved: string, expected: string | null) => {
        const descriptor = JSON.parse(await decryptSecret(Buffer.from(saved, "hex"), key)) as Descriptor & {
          machineId: string;
        };
        if (!expected || descriptor.machineId !== expected) throw conflict("Runtime bootstrap machine changed.");
        return descriptor;
      };
      const unresolved = () => ({ status: "retry", after: new Date(Date.now() + 30_000) }) satisfies JobResult;
      if (!current || (!current.valid && !current.restore_failure && !current.startupFailure)) return unresolved();
      const sameSource = (next: typeof current | undefined) =>
        next?.source === current.source && (!current.machineId || current.machineId === next.machineId);
      if (current.startupFailure || current.restore_failure || current.cancelled || !(await context.canDispatch())) {
        if (current.ticket) {
          try {
            if (!current.fused) await readTicket(current.ticket, current.machineId);
          } catch {
            return unresolved();
          }
        } else if (current.startupFailure || current.bootstrap_acknowledged || current.enrolled) return unresolved();
        return {
          status: "fail",
          reason: current.restore_failure ?? "resume_dispatch_ended",
          outcome: {
            ...(input.withoutPrompt ? { withoutPrompt: true, actorEpoch: current.actor_epoch } : {}),
            requestId: input.requestId,
            checkpoint: resumeProof(input),
            ...(input.boatMachineId ? { boatMachineId: input.boatMachineId } : {}),
            ...(current.boat_restore_dispatched ? { boat_restore_dispatched: true } : {}),
            ...(current.boat_restore_observed ? { boat_restore_observed: true } : {}),
          },
          async commit(tx) {
            const final = await target(tx, "failed");
            if (
              !final ||
              !sameSource(final) ||
              current.record_id !== final.record_id ||
              current.machineId !== final.machineId ||
              current.ticket !== final.ticket ||
              current.fused?.replacement !== final.fused?.replacement ||
              current.fused?.predecessor !== final.fused?.predecessor ||
              current.fused?.machine !== final.fused?.machine ||
              current.restore_failure !== final.restore_failure ||
              current.startupFailure !== final.startupFailure ||
              (current.valid && !final.valid)
            )
              throw conflict();
            if (
              final.fused &&
              !final.attached &&
              !(await adoptDockerRestoreForCleanup(
                tx,
                id,
                generation,
                final.fused.predecessor,
                final.fused.replacement,
              ))
            )
              throw conflict();
            if (!current.startupFailure) {
              if (current.docker) {
                await failDockerStartup(
                  tx,
                  id,
                  generation,
                  "docker_startup_failed",
                  DOCKER_LAUNCH_FAILURE_MESSAGES.startup,
                  dockerStartupDiagnostic.safeParse(current.docker_startup_diagnostic).data,
                );
              } else await stopUnfinishedResume(tx, id, generation, current.disk);
            }
            if (!input.withoutPrompt) await failTurnReceipt(tx, id, input.requestId);
          },
        };
      }
      const adapter = adapters[current.provider];
      if (!(adapter.disk || adapter.image || adapter.host)) return retry();
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(Math.max(1, new Date(current.deadline_at).getTime() - Date.now())),
      ]);
      const dockerActor = { userId: input.ownerId, orgId: input.orgId };
      const goldenSandbox = current.docker ? null : await createSqlData(sql)(caller).sandboxes.get(id);
      const sandbox = current.docker ? await createDockerSandboxService(sql).get(dockerActor, id) : goldenSandbox;
      if (!sandbox?.model || !sandbox.reasoningEffort || sandbox.lifecycleGeneration !== generation) return retry();
      const providerId = current.provider;
      const isBoat = current.disk;
      if (sandbox.provider !== providerId || sandbox.providerSandboxId !== current.record_id) return retry();
      let machineId = current.machineId;
      let publishing = false;
      const checked = async (db: Sql, settled?: "done") => {
        const next = await target(db, settled);
        if (
          !next?.valid ||
          !sameSource(next) ||
          next.cancelled ||
          next.restore_failure ||
          (machineId && next.machineId !== machineId) ||
          (!machineId && current.docker && current.record_id !== next.record_id) ||
          (publishing && (!next.live || !next.enrolled || !machineId)) ||
          (!settled && !(await context.canDispatch(db)))
        )
          throw conflict();
        signal.throwIfAborted();
        return next;
      };
      const guard = async (db: Sql) => {
        await checked(db);
      };
      const checkpoint = {
        epoch: input.source,
        watermark: input.watermark,
        conversationId: input.conversationId,
      };
      const agent = runtimeAgentFor(commands, input.ownerId, sandbox, {
        model: sandbox.model,
        reasoningEffort: sandbox.reasoningEffort,
      });
      const enrolled = async () =>
        authority
          .withOwner(id, input.ownerId, async (_, scope) => scope.epoch, generationText)
          .then(
            (epoch) => epoch === input.target,
            () => false,
          );
      const retryWaitingForEnrolment = () =>
        ({
          ...retry(),
          unattempted: true,
          commit: (tx) => wakeEnrolledSandboxJobs(tx, id, generation, ["resume"]),
        }) satisfies JobResult;
      try {
        const isEnrolled = await enrolled();
        if (current.enrolled && !isEnrolled) return retry();
        if (!isEnrolled && current.bootstrap_acknowledged) {
          return retryWaitingForEnrolment();
        }
        const boat = goldenSandbox && (await adapter.disk?.(caller, goldenSandbox));
        if (
          boat &&
          current.boat_restore_authority !== null &&
          boat.providerAuthority !== current.boat_restore_authority
        )
          throw conflict("Boat resume authority changed.");
        const modalProvider = goldenSandbox && (await adapter.image?.(caller, goldenSandbox));
        const provider = boat?.host ?? modalProvider;

        const verifyCoverage = async (machineId: string) => {
          if (!provider) throw conflict("Runtime resume provider is unavailable.");
          const coverage = await provider.get(sandbox.providerSandboxId, { signal });
          const physicalDeadline = coverage.expiresAt?.getTime();
          const minimum = new Date(current.expires_at).getTime() + (isBoat ? SANDBOX_STOP_MARGIN_SECONDS * 1000 : 0);
          if (
            (coverage.state !== "ready" && (!isBoat || coverage.state !== "running")) ||
            coverage.id !== sandbox.providerSandboxId ||
            coverage.physicalExitConfirmed ||
            (isBoat
              ? coverage.id !== machineId ||
                (boat?.legacyLabels &&
                  !Object.entries(boat.legacyLabels).every(([name, value]) => coverage.labels[name] === value))
              : coverage.physicalGeneration !== String(current.source_generation + 1)) ||
            physicalDeadline === undefined ||
            !Number.isFinite(physicalDeadline) ||
            physicalDeadline < minimum
          )
            throw conflict("Restored compute does not cover the sandbox lifetime.");
          return physicalDeadline;
        };
        const docker = adapter.host ? await dockerHosts.resumeMachineTarget(dockerActor, job) : undefined;
        if (
          docker &&
          (docker.hostId !== current.host_id ||
            docker.installationId !== current.installation ||
            (!current.attached && docker.predecessor.ref !== current.host_machine))
        )
          throw conflict();
        if (current.ticket && !docker) {
          await readTicket(current.ticket, machineId);
          if (boat && (!current.boat_restore_dispatched || !current.boat_restore_observed)) throw conflict();
        }
        if (!docker && isEnrolled && !current.ticket) throw conflict();
        const resumeConfiguration = (configuration: Record<string, unknown>, physicalDeadline: number) => ({
          ...configuration,
          grant: { ...(configuration.grant as object), expiresAt: physicalDeadline },
          ...(!input.retainedWorkspace && {
            restoreCheckpoint: { ...checkpoint, model: sandbox.model, reasoningEffort: sandbox.reasoningEffort },
          }),
        });
        const binding = {
          recordId: sandbox.providerSandboxId,
          sandboxId: id,
          generation,
          checkpoint,
          deadlineAt: new Date(current.deadline_at).getTime(),
          async write(work: (tx: Sql) => Promise<unknown>) {
            const saved = await withJobLease(sql, job, async (tx) => {
              await guard(tx);
              await work(tx);
              return true;
            });
            if (!saved) throw conflict();
          },
          async authorize() {
            await boat?.authorize();
            const next = await checked(sql);
            if (next.enrolled || next.bootstrap_acknowledged) throw conflict();
          },
          async ticket(request: Ticket) {
            if (await enrolled()) return null;
            if (request.sandboxId !== id || request.generation !== generation || request.machineId !== machineId)
              throw conflict();
            const next = await checked(sql);
            if (next.bootstrap_acknowledged || next.enrolled) throw conflict();
            if (next.ticket) {
              const descriptor = await readTicket(next.ticket, machineId);
              if (createHash("sha256").update(descriptor.enrolmentToken).digest("hex") !== next.pending_hash)
                throw conflict();
              if (!docker) await verifyCoverage(request.machineId);
              return descriptor;
            }
            if (docker ? !adapter.host : !goldenSandbox) throw conflict();
            const { configuration, serverUrl, artifact, cacheDir } = docker
              ? await adapter.host!.prepareResume(dockerActor, id)
              : await options.prepare(goldenSandbox!);
            const descriptor = { serverUrl, artifact, cacheDir };
            const physicalDeadline = docker?.expiresAt ?? (await verifyCoverage(request.machineId));
            const result = await authority.issue({
              ownerId: input.ownerId,
              sandboxId: id,
              expectedGeneration: generation,
              ...(docker ? {} : { expectedProviderSandboxId: sandbox.providerSandboxId }),
              commandGrantExpiresAt: physicalDeadline,
              configuration: resumeConfiguration(configuration, physicalDeadline),
              assertClaim: guard,
              ticketGuard: {
                async lockPrerequisites(tx) {
                  await tx.query("set local lock_timeout = '750ms'");
                  await lockRuntimeAccount(tx, caller, sandbox, "Pinned runtime account is unavailable.");
                },
                async check(tx) {
                  const { rows } = await tx.query(
                    "select 1 from public.jobs where id=$1 and outcome ? 'bootstrap_ticket_enc'",
                    [job.id],
                  );
                  if (rows.length) throw conflict();
                  if (boat) await recordBoatResumeCoverage(tx, id, request.machineId, generation, physicalDeadline);
                },
              },
              async recordIssued(tx, enrolmentToken) {
                const ticket = await encryptSecret(
                  JSON.stringify({ ...descriptor, enrolmentToken, machineId: request.machineId }),
                  key,
                );
                await recordResumeBootstrapTicket(tx, job.id, Buffer.from(ticket).toString("hex"));
              },
            });
            if (result.epoch !== input.target) throw conflict("Runtime resume epoch changed.");
            return { ...descriptor, enrolmentToken: result.enrolmentToken };
          },
        };
        const machine = boat
          ? createBoatResumeMachine(
              boat.host,
              {
                ...binding,
                providerAuthority: boat.providerAuthority,
                ...(boat.legacyLabels ? { legacyLabels: boat.legacyLabels } : {}),
              },
              job.id,
              sql,
              boat.bootstrap,
            )
          : await modalProvider?.runtimeResumeMachine(binding);
        if (docker) {
          await guard(sql);
          const scope = {
            actor: dockerActor,
            hostId: docker.hostId,
            installationId: docker.installationId,
            async canDispatch(tx: Sql) {
              await guard(tx);
              return true;
            },
          };
          const prepared = docker.queued
            ? undefined
            : await adapter.host?.prepareResume(dockerActor, id).catch(() => undefined);
          const startup =
            prepared?.credentialId && prepared.credentialVersion !== undefined
              ? {
                  ...prepared,
                  runnerId: job.id,
                  credentialId: prepared.credentialId,
                  credentialVersion: prepared.credentialVersion,
                  resumeEpoch: input.target,
                  configuration: resumeConfiguration(prepared.configuration, docker.expiresAt),
                }
              : undefined;
          const identity = await dockerHosts.machine({ ...scope, restoreClaim: job, startup }).resume({
            sandboxId: id,
            generation,
            size: null,
            computeTtlSeconds: docker.ttl,
            predecessor: docker.predecessor,
            signal,
          });
          machineId = identity.machineId;
          await guard(sql);
          const observation = await dockerHosts.machine(scope).observe({ ...identity, signal });
          if (observation.kind !== "present" || observation.phase === "stopped" || observation.phase === "stopping")
            throw new DockerMachinePending("unknown");
          const descriptor = await binding.ticket({ ...identity, bindingRef: job.id });
          if (descriptor) {
            const { serverUrl, artifact, enrolmentToken } = descriptor;
            const bindingRef = createHash("sha256").update(enrolmentToken).digest("hex");
            if (observation.receipt?.operation === "bootstrap") {
              if (observation.receipt.bindingRef !== bindingRef) throw conflict();
            } else
              await dockerHosts
                .machine({ ...scope, bootstrapDescriptor: { serverUrl, artifact, enrolmentToken } })
                .bootstrap({ ...identity, bindingRef, signal });
          }
          if (!(await enrolled())) {
            await binding.write((tx) => recordResumeBootstrapAcknowledged(tx, job.id));
            return retryWaitingForEnrolment();
          }
        } else if (!isEnrolled) {
          if (
            !machine ||
            machine.predecessor.sandboxId !== id ||
            machine.predecessor.generation !== generation - 1 ||
            machine.predecessor.kind !== current.policy.stopRetention ||
            machine.predecessor.ref !== (isBoat ? current.record_id : current.image)
          )
            throw conflict();
          await guard(sql);
          const identity = await machine.resume({
            sandboxId: id,
            generation,
            size: null,
            computeTtlSeconds: Math.min(
              current.policy.maxTtlSeconds,
              Math.max(1, isBoat ? current.remaining + SANDBOX_STOP_MARGIN_SECONDS : current.duration + 120),
            ),
            predecessor: machine.predecessor,
            signal,
          });
          if (identity.sandboxId !== id || identity.generation !== generation || !identity.machineId) throw conflict();
          machineId = identity.machineId;
          const restored = await checked(sql);
          if (!restored.enrolled && !restored.bootstrap_acknowledged)
            await machine.bootstrap({ ...identity, bindingRef: job.id, signal });
          if (!(await enrolled())) {
            await binding.write((tx) => recordResumeBootstrapAcknowledged(tx, job.id));
            return retryWaitingForEnrolment();
          }
        }
        publishing = true;
        const live = await checked(sql);
        if (
          !live.ticket ||
          (boat && (!live.boat_restore_observed || live.boat_restore_authority !== boat.providerAuthority))
        )
          throw conflict();
        await readTicket(live.ticket, machineId);
        await agent.health(signal, input.retainedWorkspace ? undefined : checkpoint, {
          expectedEpoch: input.target,
          assertClaim: guard,
        });
        if (current.docker) await createDockerLaunchEnvironment(sql, key)(caller, id, guard);
        else if (isSandboxProvider(providerId))
          await environment.deliver(
            providerId,
            { userId: input.ownerId, orgId: input.orgId },
            id,
            input.target,
            signal,
            guard,
          );
        await options.prepareGitHub?.(caller, id, guard);
        await options.prepareMcp(caller, id, signal, guard);
        await options.restoreScopedAccess(input.ownerId, id, input.target, generationText, signal, guard);
        await boat?.authorize();
        if (!docker) await verifyCoverage(machineId!);
        await guard(sql);
        return {
          status: "done",
          outcome: {
            requestId: input.requestId,
            checkpoint: resumeProof(input),
            ...(input.withoutPrompt ? { withoutPrompt: true, actorEpoch: current.actor_epoch } : {}),
          },
          async commit(tx) {
            await checked(tx, "done");
            await restoreResumeSchedule(tx, id);
            if (!input.withoutPrompt) await resetResumeTurn(tx, id, input.requestId, generationText);
          },
        };
      } catch (error) {
        if (error instanceof DockerMachinePending) return { ...retry(), unattempted: true };
        recordOperatorDiagnostic("jobs.resume.run", failureDiagnostic(error), {
          sandboxId: id,
          operationId: job.id,
          code: "retry",
        });
        return retry();
      }
    },
  };
  return { handler, resume, resumeDocker, wake };
}

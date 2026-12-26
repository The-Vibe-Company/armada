import { DOCKER_LAUNCH_FAILURE_MESSAGES, ProviderError, type Sql, VaultError } from "@armada/core";
import type { ServerConfig } from "./config.ts";
import { admitDockerCapacity, admitDockerDisk } from "./docker-capacity.ts";
import type { DockerDurableLaunchPayload } from "./docker-durable-admission.ts";
import { lockDockerDurableLaunch } from "./docker-durable-authority.ts";
import { cancelDockerLaunchMailbox, createDockerHostStore, DockerHostDenied } from "./docker-host-store.ts";
import { DockerMachinePending } from "./docker-machine-adapter.ts";
import { durableActorAccountPinsCurrent } from "./durable-agents-accounts.ts";
import { first, hash, unavailable } from "./durable-agents-store.ts";
import type { JobKind, JobResult } from "./jobs/runner.ts";
import { createRuntimeEnrolments, liveRuntime, RuntimeEnrolmentDenied, scopedRuntimeSql } from "./runtime-enrolment.ts";
import { prepareDurableActorRuntime } from "./runtime-launch-environment.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import { failDockerStartup } from "./sandbox-lifecycle.ts";

export function createDockerDurableLaunch(
  sql: Sql,
  { encryptionKey: key, publicUrl }: Pick<ServerConfig, "encryptionKey" | "publicUrl">,
  manifest: unknown,
  now = Date.now,
) {
  const retry = () => ({ status: "retry", after: new Date(now() + 1000) }) as const;
  const run: JobKind["run"] = async (job, context) => {
    const { sandbox_id: sandboxId, generation } = job;
    const { signal, canDispatch } = context;
    const failure: JobResult = {
      status: "fail",
      reason: "docker_launch_inactive",
      async commit(tx) {
        if (!sandboxId || !generation) return;
        // WARNING: Cancellation fences dispatch. Only durableCreateEvidence can prove no allocation.
        const message = DOCKER_LAUNCH_FAILURE_MESSAGES.startup;
        await failDockerStartup(tx, sandboxId, generation, "docker_startup_failed", message);
        await cancelDockerLaunchMailbox(tx, sandboxId, generation);
      },
    };
    if (!manifest || !sql.transaction || !sandboxId || !generation || !(await canDispatch())) return failure;
    const assertClaim = async (tx: Sql) => {
      if (!(await canDispatch(tx))) throw unavailable();
      signal.throwIfAborted();
    };
    try {
      return await sql.transaction<JobResult>(async (tx) => {
        const payload = job.payload as DockerDurableLaunchPayload;
        const { orgId, ownerId, host, durableActor: program } = payload;
        if (program.controlUrl !== publicUrl) throw unavailable();
        const target = await lockDockerDurableLaunch(tx, job, payload, "dispatch");
        await assertClaim(tx);
        const local = scopedRuntimeSql(tx);
        const hosts = createDockerHostStore(local, key);
        const { hostId, installationId, snapshotId, image } = host;
        const scope = { actor: { orgId, userId: ownerId }, hostId, installationId, canDispatch };
        const machine = hosts.machine(scope);
        const incarnation = { sandboxId, generation: requireGenerationHeadroom(generation, 1), signal };
        const pending = async () => {
          await assertClaim(tx);
          return { ...retry(), unattempted: true as const };
        };
        // WARNING: A pending Machine intent must commit together with its ticket.
        const submitted = (error: unknown) => {
          if (!(error instanceof DockerMachinePending) || error.outcome !== "pending") throw error;
        };
        if (target.allocation === "new") {
          await admitDockerDisk(tx, hostId);
          await admitDockerCapacity(tx, hostId, sandboxId);
          await machine
            .create({
              ...incarnation,
              size: null,
              computeTtlSeconds: target.ttl,
              source: snapshotId ? { kind: "snapshot", ref: snapshotId } : { kind: "image", ref: image },
            })
            .catch(submitted);
          return pending();
        }

        const observed = await machine.observe(incarnation);
        if (observed.kind === "unknown") return pending();
        const receipt = await hosts.durableCreateEvidence(tx, sandboxId, generation);
        if (
          observed.kind !== "present" ||
          typeof receipt === "string" ||
          observed.machine.machineId !== receipt.machineId ||
          !["starting", "running"].includes(observed.phase)
        )
          throw unavailable();

        const runtime = await first(
          tx.query<{ enrolled: boolean; binding: string | null }>(
            `select ${liveRuntime("r", "s")} as enrolled,
               case when r.lifecycle_generation=s.lifecycle_generation and r.docker_issuer_fence=$2
                 and r.enrolment_expires_at>clock_timestamp() then r.enrolment_hash end as binding
             from public.runtime_enrolments r join public.sandboxes s on s.id=r.sandbox_id
             where s.id=$1 for update of r`,
            [sandboxId, payload.issuerFence],
          ),
        );
        if (runtime?.enrolled && observed.receipt?.operation === "bootstrap" && observed.phase === "running") {
          await assertClaim(tx);
          return { status: "done" };
        }
        if (target.status !== "starting") throw unavailable();
        let adapter = machine;
        let bindingRef = runtime?.binding;
        if (!runtime) {
          const { durableActorSecretBindings: secrets, durableActorOrgSubscriptions: accounts } = payload;
          const prepared = await prepareDurableActorRuntime(local, key, target, manifest, program, secrets, accounts);
          const pins = prepared.configuration.durableActorAccountPins;
          if (pins && !(await durableActorAccountPinsCurrent(tx, orgId, pins))) throw unavailable();
          const { enrolmentToken } = await createRuntimeEnrolments(local, key, { allowDockerIssue: true }).issue({
            sandboxId,
            ownerId,
            configuration: prepared.configuration,
            expectedGeneration: incarnation.generation,
            dockerAllocationDeadline: target.deadline,
            assertClaim,
          });
          const bootstrapDescriptor = { serverUrl: publicUrl, artifact: prepared.artifact, enrolmentToken };
          adapter = hosts.machine({ ...scope, bootstrapDescriptor });
          bindingRef = hash(enrolmentToken);
        }
        if (!bindingRef) throw unavailable();
        await adapter.bootstrap({ ...observed.machine, bindingRef, signal }).catch(submitted);
        return pending();
      });
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof VaultError ||
        error instanceof DockerHostDenied ||
        error instanceof RuntimeEnrolmentDenied ||
        error instanceof ProviderError ||
        error instanceof DockerMachinePending ||
        job.attempts >= job.max_attempts ||
        !(await canDispatch())
      )
        return failure;
      return retry();
    }
  };
  return run;
}

import { DOCKER_LAUNCH_FAILURE_MESSAGES, ProviderError, type Sql, VaultError } from "@armada/core";
import type { ServerConfig } from "./config.ts";
import { admitDockerCapacity, admitDockerDisk } from "./docker-capacity.ts";
import type { DockerDurableLaunchPayload } from "./docker-durable-admission.ts";
import { dockerEnrolmentReceipt, lockDockerDurableLaunch } from "./docker-durable-authority.ts";
import { cancelDockerLaunchMailbox, createDockerHostStore, DockerHostDenied } from "./docker-host-store.ts";
import { DockerMachinePending } from "./docker-machine-adapter.ts";
import { durableActorAccountPinsCurrent } from "./durable-agents-accounts.ts";
import { first, hash, unavailable } from "./durable-agents-store.ts";
import type { Job, JobKind, JobResult } from "./jobs/runner.ts";
import { createRuntimeEnrolments, liveRuntime, RuntimeEnrolmentDenied, scopedRuntimeSql } from "./runtime-enrolment.ts";
import { prepareDurableActorRuntime } from "./runtime-launch-environment.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import { failDockerStartup } from "./sandbox-lifecycle.ts";
import { shareTransactionWakes } from "./wake-bus.ts";

export function inactiveDockerDurableLaunch({ sandbox_id: sandboxId, generation }: Job) {
  return {
    status: "fail",
    reason: "docker_launch_inactive",
    async commit(tx) {
      if (!sandboxId || !generation) return;
      // WARNING: Cancellation fences dispatch. Only durableCreateEvidence can prove no allocation.
      const message = DOCKER_LAUNCH_FAILURE_MESSAGES.startup;
      await failDockerStartup(tx, sandboxId, generation, "docker_startup_failed", message);
      await cancelDockerLaunchMailbox(tx, sandboxId, generation);
    },
  } satisfies JobResult;
}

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
    const failure = inactiveDockerDurableLaunch(job);
    if (!sql.transaction || !sandboxId || !generation) return failure;
    signal.throwIfAborted();
    const assertClaim = async (tx: Sql) => {
      if (!(await canDispatch(tx))) throw unavailable();
      signal.throwIfAborted();
    };
    let awaitingObservationSql = false;
    try {
      const payload = job.payload as DockerDurableLaunchPayload;
      const { orgId, ownerId, host, durableActor: program } = payload;
      if (program.controlUrl !== publicUrl) throw unavailable();
      const { hostId, installationId, snapshotId, image } = host;
      const scope = { actor: { orgId, userId: ownerId }, hostId, installationId, canDispatch };
      const incarnation = { sandboxId, generation: requireGenerationHeadroom(generation, 1), signal };
      const observe = async (tx: Sql, hosts: ReturnType<typeof createDockerHostStore>) => {
        const observed = await hosts.machine(scope).observe(incarnation);
        if (observed.kind === "unknown") return;
        const receipt = await hosts.durableCreateEvidence(tx, sandboxId, generation);
        if (
          observed.kind !== "present" ||
          typeof receipt === "string" ||
          observed.machine.machineId !== receipt.machineId
        )
          throw unavailable();
        return observed;
      };
      // WARNING: Repeat this read-only check inside settlement. Never dispatch from a reconciliation claim.
      const inspect = async (tx: Sql) => {
        const target = await lockDockerDurableLaunch(tx, job, payload);
        if (target.status === "starting") return { state: "starting", target } as const;
        if (target.allocation !== "allocated") throw unavailable();
        const observed = await observe(tx, createDockerHostStore(scopedRuntimeSql(tx), key));
        if (observed?.phase !== "running" || observed.receipt?.operation !== "bootstrap") throw unavailable();
        const runtime = await first(
          tx.query<{ epoch: string; runtime_hash: string; receipt: string }>(
            `select r.epoch::text,r.runtime_hash,j.outcome->>'docker_enrolment' as receipt
             from public.runtime_enrolments r join public.sandboxes s on s.id=r.sandbox_id
             join public.jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation
             where s.id=$1 and r.docker_issuer_fence=$2 and s.expires_at>clock_timestamp() and ${liveRuntime("r", "s")}
               and j.id=$3 and j.lease_owner=$4 and j.lease_epoch=$5 and j.lease_until>clock_timestamp()
             for update of r`,
            [sandboxId, payload.issuerFence, job.id, job.lease_owner ?? null, job.lease_epoch],
          ),
        );
        signal.throwIfAborted();
        if (!runtime) throw unavailable();
        const { machine, receipt } = observed;
        const expected = dockerEnrolmentReceipt(
          job,
          machine.machineId,
          receipt.bindingRef,
          runtime.epoch,
          runtime.runtime_hash,
        );
        if (runtime.receipt !== expected) throw unavailable();
        return { state: "enrolled" } as const;
      };
      awaitingObservationSql = true;
      return await sql.transaction<JobResult>(async (connection) => {
        awaitingObservationSql = false;
        // WARNING: An existing bootstrap can enrol between a failed read and settlement of the last lease.
        let readOnly = true;
        const tx = shareTransactionWakes(connection, {
          async query<T>(statement: string, params?: unknown[]) {
            try {
              return await connection.query<T>(statement, params);
            } catch (error) {
              awaitingObservationSql = readOnly;
              throw error;
            }
          },
        });
        const current = await inspect(tx);
        if (current.state === "enrolled") {
          awaitingObservationSql = true;
          return {
            status: "done",
            async confirmLaunch(tx) {
              try {
                return (await inspect(tx)).state === "enrolled";
              } catch (error) {
                if (error instanceof VaultError || error instanceof DockerHostDenied) return false;
                throw error;
              }
            },
          };
        }
        if (!manifest) throw unavailable();
        await assertClaim(tx);
        const { target } = current;
        const local = scopedRuntimeSql(tx);
        const hosts = createDockerHostStore(local, key);
        const machine = hosts.machine(scope);
        const pending = async () => {
          await assertClaim(tx);
          // WARNING: A lost COMMIT reply can hide a new create or bootstrap. Enrolment may race settlement.
          awaitingObservationSql = true;
          return { ...retry(), unattempted: true as const };
        };
        // WARNING: A pending Machine intent must commit together with its ticket.
        const submitted = (error: unknown) => {
          if (!(error instanceof DockerMachinePending) || error.outcome !== "pending") throw error;
        };
        if (target.allocation === "new") {
          readOnly = false;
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

        const observed = await observe(tx, hosts);
        // WARNING: Machine.observe can hide a SQL outage as "unknown". Do not refund that attempt.
        if (awaitingObservationSql) throw unavailable();
        if (!observed) return pending();
        if (observed.phase !== "starting") throw unavailable();

        const runtime = await first(
          tx.query<{ binding: string | null }>(
            `select case when lifecycle_generation=$3 and docker_issuer_fence=$2
               and enrolment_expires_at>clock_timestamp() then enrolment_hash end as binding
             from public.runtime_enrolments where sandbox_id=$1 for update`,
            [sandboxId, payload.issuerFence, generation],
          ),
        );
        let adapter = machine;
        let bindingRef = runtime?.binding;
        if (!runtime) {
          readOnly = false;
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
      // WARNING: Refunding the last attempt here would reopen dispatch while waiting for evidence.
      if (awaitingObservationSql) return retry();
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

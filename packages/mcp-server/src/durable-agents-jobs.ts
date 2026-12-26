import type { RunnerRequest } from "@armada/agent-runtime";
import { type GoldenRecord, LaunchError, ProviderError, resolveModelChoice } from "@armada/core";
import { resolveLaunchVariables, type Sql, VaultError } from "@armada/core/server";
import { createModalMachine, type ModalMachineJournal, modalDeploymentId } from "@armada/provider-modal";
import { ModalClient } from "modal";
import { admitDockerDurableLaunch } from "./docker-durable-admission.ts";
import { durableSource } from "./durable-agents-source.ts";
import { type Actor, durableStore, first, token, unavailable, type Wake } from "./durable-agents-store.ts";
import { admitModalLaunch, type ModalLaunchAdmission } from "./jobs/modal-launch.ts";
import { DURABLE_ALARM, DURABLE_WAKE, type Job, type JobContext, type JobKind, type JobResult } from "./jobs/runner.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { readRuntimeCommandSuccess } from "./runtime-commands.ts";
import { liveRuntime, scopedRuntimeSql } from "./runtime-enrolment.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import { requestFailedModalStop, settleModalStop, transitionSandbox } from "./sandbox-lifecycle.ts";
import type { ServerServices } from "./server-services.ts";

const done = { status: "done" } as const;
export const pending = `from public.durable_agent_events where actor_id=$1 and org_id=$2 and status in ('queued','dispatched')`;
export const WAKE_HEALTH_DEADLINE_MS = 5 * 60_000;
export const MAX_UNHEALTHY_WAKES = 3;
export const MAX_EVENT_DELIVERIES = 3;
const UNHEALTHY = "durable_actor_unhealthy";
const MAX_WAKE_ADMISSIONS = 3;
type Sandbox = {
  id: string;
  status: string;
  machine: string | null;
  generation: string;
  stopped_at: Date | null;
  epoch: string | null;
  allocation: string | null;
  launch_generation: string | null;
  launch_failed: boolean;
  ready_at: Date | null;
  unhealthy: boolean;
};
async function sandboxRow(tx: Sql, actor: Actor) {
  if (!actor.activeSandboxId) return;
  const enrolled = usesHostLaunch(actor.provider)
    ? liveRuntime("r", "s")
    : "r.lifecycle_generation=s.lifecycle_generation and r.runtime_hash is not null";
  const { rows } = await tx.query<Sandbox>(
    `select s.id,s.status,s.provider_sandbox_id as machine,s.lifecycle_generation::text as generation,s.stopped_at,
      case when s.status in ('starting','ready','running') and s.stop_requested_at is null and s.deleted_at is null
        and s.expires_at>now() then r.epoch::text end as epoch,case when j.state='done' then j.id end as allocation,j.state='failed' as launch_failed,
      j.generation::text as launch_generation,
      case when s.status in ('ready','running') then (select max(t.at) from public.sandbox_transitions t
        where t.sandbox_id=s.id and t.to_status='ready' and t.generation=s.lifecycle_generation) end as ready_at,
      exists(select 1 from public.sandbox_transitions t where t.sandbox_id=s.id and t.code=$4) as unhealthy
     from public.sandboxes s left join public.jobs j on j.org_id=s.org_id and j.sandbox_id=s.id and j.kind='launch'
     left join public.runtime_enrolments r on r.sandbox_id=s.id and ${enrolled}
     where s.id=$1 and s.org_id=$2 and s.owner_id=$3`,
    [actor.activeSandboxId, actor.orgId, actor.ownerId, UNHEALTHY],
  );
  return rows[0];
}

export async function requestDurableIdle(tx: Sql, store: ReturnType<typeof durableStore>, actor: Actor) {
  if (actor.status !== "running" || (await first(tx.query(`select 1 ${pending} limit 1`, [actor.id, actor.orgId]))))
    throw new VaultError("conflict", "Durable agent is busy.");
  await store.set(tx, actor, "draining");
  await store.schedule(tx, DURABLE_WAKE, actor, `drain:${actor.id}:${actor.generation}`);
}

type Services = {
  sql: Sql;
  dockerEnabled: ServerServices["dockerEnabled"];
  jobs: ServerServices["jobs"];
  config: Pick<ServerServices["config"], "encryptionKey" | "publicUrl">;
  modal: Pick<ServerServices["modal"], "modalTokensFor">;
  runtimeCommands: Pick<ServerServices["runtimeCommands"], "call">;
  runtimeMcp: Pick<ServerServices["runtimeMcp"], "bindLaunch">;
};
type HostWake = {
  actor: Actor;
  sandbox: Sandbox | undefined;
  scope: Wake;
  job: Job;
  context: JobContext;
  commit: (result: JobResult, work: (tx: Sql, current: Actor) => Promise<void>) => JobResult;
  call: (
    requestId: string,
    request: { op: "health" | "drainDurableActor" },
  ) => Promise<Record<string, unknown> | undefined>;
  event: { id: string; attempts: number } | undefined;
  settled: JobResult;
  unhealthyStreak: () => Promise<number>;
};
function admissionRefused(error: unknown) {
  return (
    error instanceof VaultError ||
    (error instanceof LaunchError && error.code === "invalid_request") ||
    (error instanceof ProviderError && !error.retryable)
  );
}

async function wakeEvent(sql: Sql, actor: Actor, scope: Wake) {
  if (!scope.eventId || actor.status === "archived" || actor.status === "draining") return;
  return first(
    sql.query<{
      id: string;
      idempotency_key: string;
      event_type: string;
      payload_enc: Uint8Array<ArrayBuffer>;
      attempts: number;
    }>(
      `select id,idempotency_key,event_type,payload_enc,attempts ${pending}
       and exists(select 1 ${pending} and id=$3) order by created_at,id limit 1`,
      [actor.id, actor.orgId, scope.eventId],
    ),
  );
}

type ModalConnection = Pick<ModalClient, "apps" | "images" | "sandboxes" | "cpClient" | "volumes" | "close">;
type ConnectModal = (options: ConstructorParameters<typeof ModalClient>[0]) => ModalConnection;
export function durableWorkers(
  { sql, jobs, config, modal, runtimeCommands, runtimeMcp, dockerEnabled }: Services,
  now = Date.now,
  connect: ConnectModal = (options) => new ModalClient(options),
) {
  const key = config.encryptionKey;
  const store = durableStore(sql, key, jobs);
  const retry = () => ({ status: "retry", after: new Date(now() + 1000), unattempted: true }) satisfies JobResult;
  function hostWake({ actor, sandbox, scope, job, commit, event, settled }: HostWake) {
    // WARNING: A planned host name cannot establish a physical allocation or a safe detach.
    if (actor.status === "archived") return actor.generation === 1 && !actor.activeSandboxId ? undefined : retry();
    if (actor.status === "draining") return retry();
    if (scope.idleGeneration !== undefined || !event) return;
    if (actor.activeSandboxId) {
      if (
        (actor.status === "waking" || actor.status === "running") &&
        sandbox?.allocation &&
        sandbox.launch_generation === sandbox.generation &&
        sandbox.epoch &&
        !sandbox.stopped_at &&
        (sandbox.status === "ready" || sandbox.status === "running")
      )
        return;
      return retry();
    }
    if (actor.status === "sleeping" || actor.status === "error") return;
    const refuse = async (tx: Sql, current: Actor) => {
      await store.set(tx, current, "error", null);
      await store.eventStatus(tx, current, event.id, "failed");
    };
    if (!dockerEnabled || job.attempts > MAX_WAKE_ADMISSIONS) return commit(settled, refuse);
    return commit(retry(), async (tx, current) => {
      // WARNING: A refusal can follow a generation reservation. Keep the actor and job locks through settlement.
      await tx.query("savepoint host_admission");
      const launch = await admitDockerDurableLaunch(tx, config, current, now).catch(async (error: unknown) => {
        if (!admissionRefused(error)) throw error;
        await tx.query("rollback to savepoint host_admission");
      });
      if (!launch) return refuse(tx, current);
      await store.set(tx, current, "waking", launch.sandbox.id);
    });
  }
  async function withMachine<T>(
    golden: GoldenRecord,
    ownerId: string,
    signal: AbortSignal,
    journal: ModalMachineJournal,
    work: (machine: ReturnType<typeof createModalMachine>) => Promise<T>,
  ) {
    const binding = golden.modal!;
    const { rows } = await sql.query<{ app_name: string }>(
      "select app_name from public.modal_server_apps where org_id=$1 and app_id=$2 and environment=$3",
      [golden.orgId, binding.appId, binding.environment],
    );
    const app = rows[0];
    if (!app) throw unavailable();
    const { tokenId, tokenSecret } = await modal.modalTokensFor(golden, { userId: ownerId });
    signal.throwIfAborted();
    const client = connect({
      tokenId,
      tokenSecret,
      maxThrottleWaitSecs: 0,
      grpcMiddleware: [
        async function* (call, options) {
          const bounded = { ...options, signal, retries: 0 };
          return yield* call.next(call.request, bounded);
        },
      ],
    });
    try {
      const deploymentId = modalDeploymentId(binding.environment, config.publicUrl);
      const machine = createModalMachine({
        client,
        binding,
        appName: app.app_name,
        deploymentId,
        journal,
        resolveRuntimeTicket: async () => null,
      });
      return await work(machine);
    } finally {
      await client.close();
    }
  }
  const wake: JobKind = {
    concurrency: 8,
    async run(job, context) {
      const scope = job.payload as Wake;
      const actor = await store.read(sql, scope);
      if (!actor || !(await context.canDispatch())) return done;
      const archiving = actor.status === "archived";
      if (archiving && scope.archiveGeneration !== actor.generation) return done;
      const ids = [actor.id, actor.orgId];
      const sandbox = await sandboxRow(sql, actor);
      const isCurrent = (current: Actor | undefined) =>
        current?.status === actor.status &&
        current.generation === actor.generation &&
        current.activeSandboxId === actor.activeSandboxId;
      const commit = (result: JobResult, work: (tx: Sql, current: Actor) => Promise<void>) => ({
        ...result,
        async commit(tx: Sql) {
          const current = await store.read(tx, actor, true);
          if (current && isCurrent(current)) await work(tx, current);
        },
      });
      const call = async (
        requestId: string,
        request:
          | Omit<Extract<RunnerRequest, { op: "deliverDurableEvent" }>, "version" | "requestId" | "sandboxId">
          | { op: "health" | "drainDurableActor" },
      ) => {
        if (!sandbox?.epoch) return;
        const epoch = sandbox.epoch;
        const assertClaim = async (tx: Sql) => {
          if (!(await context.canDispatch(tx)) || !isCurrent(await store.read(tx, actor))) throw unavailable();
        };
        const timeoutMs = request.op === "deliverDurableEvent" ? 65_000 : 15_000;
        const command = { version: 1 as const, sandboxId: sandbox.id, requestId, ...request };
        const reply = await runtimeCommands.call(actor.ownerId, command, {
          expectedEpoch: epoch,
          signal: context.signal,
          timeoutMs,
          assertClaim,
        });
        return readRuntimeCommandSuccess(reply, epoch, requestId);
      };
      const stopJob = (tx: Sql, sandboxId: string, generation: number, allocation: string) =>
        jobs.enqueue(
          "stop",
          sandboxId,
          generation,
          `actor:${actor.id}`,
          { durableActor: scope, allocation },
          { orgId: actor.orgId, maxAttempts: 30, deadline: new Date(now() + 900_000) },
          tx,
        );
      const unhealthyStreak = async () =>
        (await first(
          sql.query<{ streak: number }>(
            `select count(*)::int as streak from (
               select d.sandbox_id from public.durable_agent_sandboxes d
               where d.actor_id=$1 and d.org_id=$2 order by d.generation desc,d.created_at desc limit $3
             ) d where exists(select 1 from public.sandbox_transitions t where t.sandbox_id=d.sandbox_id and t.code=$4)`,
            [...ids, MAX_UNHEALTHY_WAKES, UNHEALTHY],
          ),
        ))!.streak;
      const stopFailed = ({ id, generation }: Sandbox, allocation: string) =>
        commit(retry(), async (tx) => {
          const current = requireGenerationHeadroom(generation, 0);
          if (await requestFailedModalStop(tx, id, generation)) await stopJob(tx, id, current, allocation);
        });
      try {
        const event = await wakeEvent(sql, actor, scope);
        const settled = event && event.id !== scope.eventId ? retry() : done;
        if (usesHostLaunch(actor.provider)) {
          const result = hostWake({
            actor,
            sandbox,
            scope,
            job,
            context,
            commit,
            call,
            event,
            settled,
            unhealthyStreak,
          });
          if (result) return result;
        }
        if (archiving || actor.status === "draining") {
          if (sandbox && !sandbox.stopped_at && (sandbox.machine || !sandbox.launch_failed)) {
            if (!sandbox.allocation || sandbox.status === "stopping") return retry();
            if (sandbox.status === "failed") return stopFailed(sandbox, sandbox.allocation);
            if (
              typeof (await call(`actor-drain-${actor.generation}`, { op: "drainDurableActor" }))?.drained !== "boolean"
            )
              return retry();
            return commit(retry(), async (tx) => {
              const stopped = await transitionSandbox(tx, {
                sandboxId: sandbox.id,
                expectedGeneration: sandbox.generation,
                fromStates: ["ready", "running"],
                toState: "stopping",
                actor: "finish",
                code: "agent_finished",
                effects: [],
              });
              if (stopped.kind === "applied") await stopJob(tx, sandbox.id, stopped.generation, sandbox.allocation!);
            });
          }
          if (archiving) {
            const mayHaveVolume = actor.generation > 1;
            if (mayHaveVolume) {
              const source = await durableSource(sql, actor.orgId, actor.ownerId, actor, true);
              if ("host" in source) throw unavailable();
              const { golden } = source;
              const unusedJournal = { read: async () => undefined, compareAndSet: async () => false };
              await withMachine(golden, actor.ownerId, context.signal, unusedJournal, async (machine) => {
                if (!(await context.canDispatch())) throw unavailable();
                await machine.deleteDurableVolume(actor.volumeName);
              });
            }
            return commit(done, (tx, current) => store.set(tx, current, "archived", null));
          }
          return commit(scope.eventId ? retry() : done, (tx, current) => store.set(tx, current, "sleeping", null));
        }
        if (scope.idleGeneration !== undefined) {
          const idleSince = new Date(actor.lastEventAt ?? 0).getTime();
          if (
            scope.idleGeneration !== actor.generation ||
            actor.status !== "running" ||
            idleSince + actor.idleTimeoutSeconds * 1000 > now()
          )
            return done;
          const hasPending = (tx: Sql) => first(tx.query(`select 1 ${pending} limit 1`, ids));
          if (await hasPending(sql)) return done;
          return commit(retry(), async (tx, current) => {
            if (!(await hasPending(tx))) await store.set(tx, current, "draining");
          });
        }
        if (!event) return done;
        if (actor.status === "sleeping" || actor.status === "error")
          return commit(retry(), (tx, current) => store.set(tx, current, "waking", null, current.generation + 1));
        if (sandbox?.stopped_at && actor.status === "running" && event.attempts < MAX_EVENT_DELIVERIES)
          return commit(retry(), (tx, current) => store.set(tx, current, "sleeping", null));
        if (sandbox?.stopped_at && sandbox.unhealthy) {
          const streak = await unhealthyStreak();
          const replace = streak < MAX_UNHEALTHY_WAKES;
          const cause = `The agent server did not become healthy on ${streak} ${streak === 1 ? "machine" : "machines in a row"}.`;
          return commit(replace ? retry() : settled, async (tx, current) => {
            await store.set(tx, current, replace ? "sleeping" : "error", null);
            await tx.query("update public.durable_agents set last_error=$3 where id=$1 and org_id=$2", [...ids, cause]);
            if (replace) return;
            await tx.query(
              "update public.durable_agent_events set status='failed',last_error=$4 where actor_id=$1 and org_id=$2 and id=$3",
              [...ids, event.id, "actor_unhealthy"],
            );
          });
        }
        if (
          (!sandbox && job.attempts > MAX_WAKE_ADMISSIONS) ||
          sandbox?.stopped_at ||
          (sandbox?.launch_failed && !sandbox.machine)
        )
          return commit(settled, async (tx, current) => {
            await store.set(tx, current, "error", null);
            await store.eventStatus(tx, actor, event.id, "failed");
          });
        if (!sandbox)
          return commit(retry(), async (tx, current) => {
            const source = await durableSource(tx, actor.orgId, actor.ownerId, actor);
            if ("host" in source) throw unavailable();
            const { golden, definition } = source;
            const ttl = 3600;
            const owner = { orgId: actor.orgId, userId: actor.ownerId };
            const env = await resolveLaunchVariables(tx, owner, definition?.variables ?? []);
            const size = {
              version: 1,
              requested: null,
              effective: null,
              source: "legacy",
              repositoryDir: null,
              capacity: null,
            } as const;
            const input: ModalLaunchAdmission = {
              orgId: actor.orgId,
              ownerId: actor.ownerId,
              maxAttempts: 3,
              connections: [],
              deadline: new Date(now() + 900000),
              sandbox: {
                goldenId: golden.id,
                harness: definition?.harness ?? "codex",
                ...resolveModelChoice(definition?.harness ?? "codex", definition ?? {}),
                effectiveTtlSeconds: ttl,
                visibility: "private",
                stopWhenWorkMerged: false,
                machineSize: size,
              },
              allocation: {
                source: { kind: "snapshot", ref: golden.providerSnapshotId! },
                computeTtlSeconds: ttl,
                durableVolume: { name: actor.volumeName, mountPath: actor.stateDir },
              },
              durableActor: {
                actorId: actor.id,
                actorToken: token(key, actor, actor.generation),
                stateDir: actor.stateDir,
                entrypoint: actor.entrypoint,
                port: 8080,
                controlUrl: config.publicUrl,
                env,
              },
              ...(definition?.secrets && { durableActorSecretBindings: definition.secrets }),
              durableActorOrgSubscriptions: {
                enabled: current.orgSubscriptionAccess,
                accountIds: current.modelAccountIds,
              },
            };
            const { sandbox: launched } = await admitModalLaunch(scopedRuntimeSql(tx), key, input, runtimeMcp);
            await store.set(tx, current, "waking", launched.id);
          });
        if (!sandbox.allocation) return retry();
        if (sandbox.status === "failed") return stopFailed(sandbox, sandbox.allocation);
        if (actor.status === "waking") {
          const health = await call(`actor-health-${job.lease_epoch}`, { op: "health" }).catch(() => {
            context.signal.throwIfAborted();
            return undefined;
          });
          if (health?.ready === true && (health.durableActor as { actorId?: string } | undefined)?.actorId === actor.id)
            return commit(retry(), (tx, current) => store.set(tx, current, "running"));
          if (!sandbox.ready_at || sandbox.ready_at.getTime() + WAKE_HEALTH_DEADLINE_MS > now()) return retry();
          return commit(retry(), async (tx) => {
            await transitionSandbox(tx, {
              sandboxId: sandbox.id,
              expectedGeneration: sandbox.generation,
              fromStates: ["ready", "running"],
              toState: "failed",
              actor: "lifecycle_runner",
              code: UNHEALTHY,
              effects: [],
            });
          });
        }
        if (!sandbox.epoch) return retry();
        await store.transaction(async (tx) => {
          if (!(await context.canDispatch(tx)) || !isCurrent(await store.read(tx, actor, true))) throw unavailable();
          await store.eventStatus(tx, actor, event.id, "dispatched");
        });
        const receipt = await call(`actor-event-${event.id}`, {
          op: "deliverDurableEvent",
          event: {
            id: event.id,
            idempotencyKey: event.idempotency_key,
            type: event.event_type,
            payload: await store.unseal(event.payload_enc),
          },
        });
        if (receipt?.id !== event.id || !["acked", "failed"].includes(String(receipt.status))) return retry();
        return commit(settled, async (tx) => {
          await store.eventStatus(tx, actor, event.id, receipt.status === "acked" ? "acked" : "failed");
          const idleAt = new Date(now() + actor.idleTimeoutSeconds * 1000);
          await store.schedule(
            tx,
            DURABLE_WAKE,
            actor,
            `idle:${event.id}`,
            { idleGeneration: actor.generation },
            idleAt,
          );
        });
      } catch {
        context.signal.throwIfAborted();
        return retry();
      }
    },
  };
  const alarm: JobKind = {
    concurrency: 4,
    run: (job, context) =>
      store.transaction(async (tx) => {
        const scope = job.payload as Wake & { alarmId: string };
        const actor = await store.read(tx, scope, true);
        if (!actor || actor.status === "archived" || !(await context.canDispatch(tx))) return done;
        const fired = await first(
          tx.query<{ payload_enc: Uint8Array<ArrayBuffer>; alarm_key: string }>(
            `update public.durable_agent_alarms set status='fired',fired_at=now() where actor_id=$1 and org_id=$2
        and id=$3 and status='scheduled' and wake_at<=now() returning alarm_key,payload_enc`,
            [actor.id, actor.orgId, scope.alarmId],
          ),
        );
        if (fired)
          await store.event(tx, actor, scope.alarmId, "alarm.fired", {
            alarmKey: fired.alarm_key,
            payload: await store.unseal(fired.payload_enc),
          });
        return done;
      }),
  };
  const stop = (ordinary: JobKind) =>
    ({
      ...ordinary,
      async run(job, context) {
        const payload = job.payload as { durableActor?: Wake; allocation: string } | null;
        if (!payload?.durableActor) return ordinary.run(job, context);
        const actor = await store.read(sql, payload.durableActor);
        if (!actor || !job.generation || actor.activeSandboxId !== job.sandbox_id) return done;
        const sandbox = await sandboxRow(sql, actor);
        const failed = sandbox?.status === "failed";
        if (failed && sandbox.stopped_at) return done;
        if (!sandbox?.machine || (!failed && sandbox.status !== "stopping")) return retry();
        const source = await durableSource(sql, actor.orgId, actor.ownerId, actor, true);
        if ("host" in source) throw unavailable();
        const { golden } = source;
        const journal = jobs.modalDurableVolumeJournal(job, payload.allocation);
        const request = {
          sandboxId: sandbox.id,
          generation: Number(job.generation) - (failed ? 0 : 1),
          machineId: sandbox.machine,
          signal: context.signal,
        };
        await withMachine(golden, actor.ownerId, context.signal, journal, async (machine) => {
          if (await context.canDispatch()) await machine.stop({ ...request, retain: false });
          else {
            const observed = await machine.observe(request);
            if (observed.kind === "unknown" || observed.receipt?.operation !== "stop") throw unavailable();
          }
        });
        const status = failed ? "failed" : "stopping";
        return { ...done, commit: (tx) => settleModalStop(tx, sandbox.id, job.generation!, status, false) };
      },
    }) satisfies JobKind;
  return { [DURABLE_WAKE]: wake, [DURABLE_ALARM]: alarm, stop };
}

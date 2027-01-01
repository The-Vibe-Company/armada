import type { RunnerRequest } from "@armada/agent-runtime";
import {
  DOCKER_LAUNCH_FAILURE_MESSAGES,
  type GoldenRecord,
  LaunchError,
  ProviderError,
  resolveModelChoice,
} from "@armada/core";
import { GoldenError, resolveLaunchVariables, type Sql, VaultError } from "@armada/core/server";
import { createModalMachine, type ModalMachineJournal, modalDeploymentId } from "@armada/provider-modal";
import { ModalClient } from "modal";
import { admitDockerDurableLaunch } from "./docker-durable-admission.ts";
import { requestDurableDockerStop } from "./docker-durable-stop.ts";
import { createDockerHostStore } from "./docker-host-store.ts";
import { durableSource } from "./durable-agents-source.ts";
import {
  type Actor,
  durableStore,
  type EventFailure,
  first,
  token,
  unavailable,
  VOLUME_HOLD,
  volumeHold,
  type Wake,
} from "./durable-agents-store.ts";
import { admitModalLaunch, type ModalLaunchAdmission } from "./jobs/modal-launch.ts";
import { DURABLE_ALARM, DURABLE_WAKE, type Job, type JobContext, type JobKind, type JobResult } from "./jobs/runner.ts";
import type { BoundStopHandler } from "./jobs/stop.ts";
import {
  dockerStopPending,
  durableDockerDispatchBudget,
  durableManualStopAt,
  resetLaterWakeAttempts,
  wakeExitedArchive,
} from "./jobs/store.ts";
import { resolveStopBinding, sameStopTarget } from "./machine-binding.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { readRuntimeCommandSuccess } from "./runtime-commands.ts";
import { liveRuntime, scopedRuntimeSql } from "./runtime-enrolment.ts";
import { requireGenerationHeadroom } from "./sandbox-activity.ts";
import { failDockerStartup, requestFailedModalStop, settleModalStop, transitionSandbox } from "./sandbox-lifecycle.ts";
import type { ServerServices } from "./server-services.ts";
import { MODAL_LAUNCH_FAILURE } from "./turns.ts";

const done = { status: "done" } as const;
export const pending = `from public.durable_agent_events where actor_id=$1 and org_id=$2 and status in ('queued','dispatched')`;
export const WAKE_HEALTH_DEADLINE_MS = 5 * 60_000;
export const MAX_UNHEALTHY_WAKES = 3;
export const MAX_EVENT_DELIVERIES = 3;
const UNHEALTHY = "durable_actor_unhealthy";
const MAX_WAKE_ADMISSIONS = 3;
const MAX_GENERATION_BEFORE_ARCHIVE = 2_147_483_646;

// WARNING: HTTP error text is actor-controlled and can impersonate a driver code.
function deliveryFailure({ httpStatus, error }: Record<string, unknown>) {
  if (httpStatus !== undefined) {
    if (typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus < 600)
      return httpStatus < 500 ? "actor_http_4xx" : "actor_http_5xx";
    return "actor_event_failed";
  }
  switch (error) {
    case "actor_draining":
    case "actor_not_ready":
    case "actor_event_timeout":
    case "actor_event_aborted":
    case "actor_unreachable":
      return error;
    default:
      return "actor_event_failed";
  }
}
type Sandbox = {
  id: string;
  status: string;
  status_reason: string | null;
  machine: string | null;
  generation: string;
  stopped_at: Date | null;
  epoch: string | null;
  allocation: string | null;
  launch_generation: string | null;
  launch_failed: boolean;
  volume_held: boolean;
  ready_at: Date | null;
  unhealthy: boolean;
  expired: boolean;
  launching: boolean;
  pending_stop: boolean;
  manual_at: string | null;
  online: boolean;
  stop_exhausted: boolean;
};
function wakeFailure(sandbox: Sandbox | undefined, attempts: number) {
  if (!sandbox) return "actor_wake_unavailable";
  if (sandbox.launch_failed && !sandbox.machine) return "actor_launch_failed";
  if (attempts >= MAX_EVENT_DELIVERIES) return "actor_delivery_exhausted";
  if (sandbox.unhealthy) return "actor_unhealthy";
  return sandbox.stopped_at ? "actor_stopped" : "actor_wake_unavailable";
}
function hostReady(sandbox: Sandbox) {
  return (
    sandbox.allocation &&
    sandbox.launch_generation === sandbox.generation &&
    sandbox.epoch &&
    !sandbox.expired &&
    !sandbox.stopped_at &&
    !sandbox.pending_stop &&
    (sandbox.status === "ready" || sandbox.status === "running")
  );
}
async function sandboxRow(tx: Sql, actor: Actor, lock = false) {
  if (!actor.activeSandboxId) return;
  const host = usesHostLaunch(actor.provider);
  const enrolled = host
    ? `${liveRuntime("r", "s")} and r.docker_issuer_fence=j.outcome->>'docker_issuer_fence'
       and j.request_owner_id=s.owner_id and exists(select 1 from public.mcp_actor_epochs e
         where e.org_id=s.org_id and e.user_id=s.owner_id and e.epoch::text=j.outcome->>'docker_actor_epoch')
       and exists(select 1 from public.docker_host_jobs c where c.request_id=s.docker_generation
         and c.host_id=s.docker_host_id and c.bound_sandbox_id=s.id and c.bound_actor_id=s.owner_id
         and c.bound_operation='create' and c.bound_actor_epoch::text=j.outcome->>'docker_actor_epoch'
         and c.outcome='completed' and c.cancelled_at is null and c.result_machine_id ~ '^[0-9a-f]{64}$')`
    : "r.lifecycle_generation=s.lifecycle_generation and r.runtime_hash is not null";
  const binding = host
    ? `and s.docker_host_id=$5 and s.docker_installation_id=$6 and exists(
     select 1 from public.durable_agent_sandboxes d join public.docker_machine_bindings b on b.sandbox_id=d.sandbox_id
     where d.sandbox_id=s.id and d.org_id=s.org_id and d.actor_id=$7 and d.generation=$8
       and b.host_id=s.docker_host_id and b.installation_id=s.docker_installation_id and b.daemon_generation=s.docker_generation
       and not exists(select 1 from public.docker_machine_bindings newer where newer.sandbox_id=s.id
         and newer.machine_generation>b.machine_generation)
       and (j.id is null or b.machine_generation=j.generation)
       and (s.status not in ('starting','ready','running') or b.machine_generation=s.lifecycle_generation))`
    : "";
  const placement = host
    ? [actor.dockerHostId, actor.dockerInstallationId, actor.id, actor.generation - Number(actor.status === "archived")]
    : [];
  const observation = host
    ? `s.expires_at<=clock_timestamp() as expired,
      (${durableDockerDispatchBudget("j")} or (j.state in ('queued','leased') and r.epoch is not null
        and j.outcome ? 'docker_enrolment')) as launching,
      exists(select 1 from public.docker_hosts h where h.id=$5 and h.installation_id=$6 and h.org_id=s.org_id
        and h.revoked_at is null and h.last_seen_at>now()-interval '90 seconds') as online,
      ${dockerStopPending("s.id", "s.lifecycle_generation")} as pending_stop,
      not ${dockerStopPending("s.id", "s.lifecycle_generation", true)} as stop_exhausted,
      ${durableManualStopAt("s.id", "s.org_id", "$7", "$8")}::text as manual_at,`
    : "";
  if (lock)
    await tx.query("select id from public.docker_hosts where id=$1 and org_id=$2 and installation_id=$3 for update", [
      actor.dockerHostId,
      actor.orgId,
      actor.dockerInstallationId,
    ]);
  const { rows } = await tx.query<Sandbox>(
    `select s.id,s.status,s.status_reason,s.provider_sandbox_id as machine,s.lifecycle_generation::text as generation,s.stopped_at,
      case when s.status in ('starting','ready','running') and s.stop_requested_at is null and s.deleted_at is null
        and s.expires_at>now() then r.epoch::text end as epoch,case when j.state='done' then j.id end as allocation,j.state='failed' as launch_failed,
      j.generation::text as launch_generation,
      j.generation=s.lifecycle_generation and j.state='queued' and j.outcome->>'result'='${VOLUME_HOLD}'
        and j.outcome#>>'{modal_machine,entry,durableVolume}'='provisioning' as volume_held,
      ${observation}
      case when s.status in ('ready','running') then (select max(t.at) from public.sandbox_transitions t
        where t.sandbox_id=s.id and t.to_status='ready' and t.generation=s.lifecycle_generation) end as ready_at,
      exists(select 1 from public.sandbox_transitions t where t.sandbox_id=s.id and t.code=$4) as unhealthy
     from public.sandboxes s left join public.jobs j on j.org_id=s.org_id and j.sandbox_id=s.id and j.kind='launch'
     left join public.runtime_enrolments r on r.sandbox_id=s.id and ${enrolled}
     where s.id=$1 and s.org_id=$2 and s.owner_id=$3 ${binding} ${lock ? "for update of s" : ""}`,
    [actor.activeSandboxId, actor.orgId, actor.ownerId, UNHEALTHY, ...placement],
  );
  return rows[0];
}

async function launchExit(tx: Sql, actor: Actor, sandbox: Sandbox, lock = false) {
  const identity = [sandbox.id, actor.orgId, actor.ownerId];
  const generation = actor.generation - Number(actor.status === "archived");
  // WARNING: A lock wait can leave joined receipts on the snapshot before a late stop or exit.
  if (lock) {
    const locked = await tx.query(
      "select id from public.sandboxes where id=$1 and org_id=$2 and owner_id=$3 and ($5 or lifecycle_generation=$4) for update",
      [...identity, sandbox.generation, actor.status === "archived"],
    );
    if (!locked.rows.length) return null;
  }
  type Exit = { generation: string | null; wait: boolean; stopped: boolean; stop_at: string | null; eligible: boolean };
  return first(
    tx.query<Exit>(
      `select case when s.stopped_at is not null and (c.state='done' or c.id is null) then s.lifecycle_generation::text end as generation,
       c.state in ('queued','leased') and c.deadline_at>clock_timestamp() as wait,
       j.outcome->>'durable_intent'='stop' or s.stop_requested_at is not null as stopped,
       coalesce(s.stop_requested_at::text,j.outcome->>'durable_stop_at') as stop_at,
       s.status='failed' and s.lifecycle_generation=j.generation and j.generation=$7 and j.outcome->>'durable_intent'='launch'
         and exists(select 1 from public.jobs where id=c.id and state='done' for share)
         and s.stop_requested_at is null and s.expires_at>clock_timestamp() and s.activity_lease_id is null
         and not exists(select 1 from public.runtime_enrolments r where r.sandbox_id=s.id and r.runtime_hash is not null) as eligible
     from public.sandboxes s join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     join public.jobs j on j.sandbox_id=s.id and j.org_id=s.org_id and j.request_owner_id=s.owner_id
       and j.kind='launch' and j.state='failed' and j.outcome->>'reason'=$6 and s.lifecycle_generation>=j.generation
     join public.sandbox_transitions t on t.sandbox_id=s.id and t.generation=j.generation
       and t.from_status='starting' and t.to_status='failed' and t.actor='lifecycle_runner' and t.code=$6
     left join public.jobs c on c.sandbox_id=s.id and c.org_id=s.org_id and c.generation=j.generation
       and c.kind='delete' and c.idem_key::jsonb->>5='modal-launch-failure'
     where s.id=$1 and s.org_id=$2 and s.owner_id=$3 and d.actor_id=$4 and d.generation=$5 and (
       (s.status='failed' and s.status_reason=$6 and s.deleted_at is null) or
       (s.status='deleted' and s.deleted_at is not null
         and exists(select 1 from public.sandbox_transitions x where x.sandbox_id=s.id and x.generation=s.lifecycle_generation
           and x.from_status='failed' and x.to_status='deleted' and x.actor='delete_job' and x.code='sandbox_deleted')))`,
      [...identity, actor.id, generation, MODAL_LAUNCH_FAILURE, sandbox.generation],
    ),
  );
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
  isCurrent: (current: Actor | undefined) => boolean;
  commit: (result: JobResult, work: (tx: Sql, current: Actor) => Promise<void>, generation?: string) => JobResult;
  call: (
    requestId: string,
    request: { op: "health" | "drainDurableActor" },
  ) => Promise<Record<string, unknown> | undefined>;
  event: { id: string; attempts: number; after_stop: boolean } | undefined;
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

async function hostAdmissionExhausted(sql: Sql, actor: Actor, job: Job) {
  const remaining = MAX_WAKE_ADMISSIONS - job.attempts;
  if (remaining < 0) return true;
  // WARNING: A replacement can switch jobs while the oldest event is still pending. Its lost claims stay charged.
  const { rows } = await sql.query(
    `select 1 from public.jobs j
     where j.durable_actor_id=$1 and j.org_id=$2 and j.kind='durable_wake' and j.state='queued' and j.attempts>0
       and j.idem_key::jsonb->>5 in (select id::text ${pending})
     having sum(j.attempts)>$3`,
    [actor.id, actor.orgId, remaining],
  );
  return rows.length > 0;
}

// WARNING: Host admission time orders events at microsecond precision and can be ahead of the receipt clock.
async function currentHostIdleReceipt(sql: Sql, actor: Actor, eventId: string | undefined) {
  if (!eventId) return false;
  const { rows } = await sql.query(
    `select 1 from public.durable_agent_events e join public.durable_agents a on a.id=e.actor_id and a.org_id=e.org_id
     where e.id=$1 and e.actor_id=$2 and e.org_id=$3 and e.status in ('acked','failed') and e.created_at=a.last_event_at`,
    [eventId, actor.id, actor.orgId],
  );
  return rows.length > 0;
}

// WARNING: Schedule on the claim_next_job clock so a slower worker cannot continually requeue already due work.
async function hostWakeAfter(sql: Sql, seconds: number) {
  const { rows } = await sql.query<{ at: Date }>("select clock_timestamp() + make_interval(secs => $1) as at", [
    seconds,
  ]);
  return rows[0]!.at;
}

async function wakeEvent(sql: Sql, actor: Actor, scope: Wake, manualAt: string | null = null) {
  if (!scope.eventId || actor.status === "archived" || actor.status === "draining") return;
  return first(
    sql.query<{
      id: string;
      idempotency_key: string;
      event_type: string;
      payload_enc: Uint8Array<ArrayBuffer>;
      attempts: number;
      after_stop: boolean;
    }>(
      `select id,idempotency_key,event_type,payload_enc,attempts,(created_at > $4::timestamptz) is true as after_stop ${pending}
       and exists(select 1 ${pending} and id=$3) order by created_at,id limit 1`,
      [actor.id, actor.orgId, scope.eventId, manualAt],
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
  const hosts = createDockerHostStore(sql, key);
  async function settleEvent(tx: Sql, actor: Actor, eventId: string, outcome: "acked" | EventFailure) {
    await store.eventStatus(tx, actor, eventId, outcome === "acked" ? outcome : { failed: outcome });
    if (usesHostLaunch(actor.provider)) await resetLaterWakeAttempts(tx, actor.orgId, actor.id, eventId);
  }
  async function reconcileHost(tx: Sql, current: Actor, locked: Sandbox) {
    if (locked.pending_stop) return "pending";
    const stop = (generation: string) => requestDurableDockerStop(tx, jobs, current, generation, now);
    let generation = locked.generation;
    if (["starting", "ready", "running"].includes(locked.status)) {
      if (hostReady(locked) || (locked.allocation && locked.expired)) return stop(generation);
      const message = DOCKER_LAUNCH_FAILURE_MESSAGES.startup;
      if (!(await failDockerStartup(tx, locked.id, generation, "docker_startup_failed", message))) return;
      generation = (await sandboxRow(tx, current))!.generation;
    }
    // WARNING: A cancelled create can still have reached the host. A late machine ID must use non-retaining stop.
    const proof = await hosts.reconcileDurableCreate(tx, current, generation);
    if (typeof proof !== "string") return stop(generation);
    return proof;
  }
  async function releaseHost({ actor, sandbox, context, isCurrent }: HostWake) {
    if (!sandbox) return;
    return store.transaction(async (tx) => {
      const current = await store.read(tx, actor, true);
      if (!current || !isCurrent(current)) return;
      const locked = await sandboxRow(tx, current, true);
      if (
        !locked ||
        locked.generation !== sandbox.generation ||
        locked.status !== sandbox.status ||
        locked.online !== sandbox.online ||
        locked.launching !== sandbox.launching ||
        locked.pending_stop !== sandbox.pending_stop ||
        locked.epoch !== sandbox.epoch ||
        locked.allocation !== sandbox.allocation ||
        !(await context.canDispatch(tx))
      )
        return;
      const proof = await reconcileHost(tx, current, locked);
      const generation = (await sandboxRow(tx, current))?.generation;
      if (!generation || !(await context.canDispatch(tx))) throw unavailable();
      return { proof, generation };
    });
  }
  async function hostWake(input: HostWake) {
    const { actor, sandbox, scope, job, context, commit, call, event, settled } = input;
    const archived = actor.status === "archived";
    const draining = actor.status === "draining";
    const archive = async (generation?: string) => {
      const removed = await hosts.deleteDurableVolume(actor, context.canDispatch);
      if (!removed) return retry();
      return commit(done, (tx, current) => store.set(tx, current, "archived", null), generation);
    };
    if (actor.activeSandboxId) {
      const active = actor.status === "waking" || actor.status === "running";
      if (!event && active && (await first(sql.query(`select 1 ${pending} limit 1`, [actor.id, actor.orgId]))))
        return done;
      const exhausted = event && event.attempts >= MAX_EVENT_DELIVERIES;
      if (sandbox && active && !exhausted) {
        if (hostReady(sandbox)) return;
        if (
          sandbox.launching &&
          sandbox.online &&
          !sandbox.expired &&
          !sandbox.pending_stop &&
          ["starting", "ready", "running"].includes(sandbox.status)
        )
          return retry();
      }
      if (sandbox && (archived || draining) && hostReady(sandbox)) {
        await call(`actor-drain-${actor.generation}`, { op: "drainDurableActor" }).catch(() =>
          context.signal.throwIfAborted(),
        );
      }
      const release = await releaseHost(input);
      if (!release?.proof) return retry();
      const { proof, generation } = release;
      const removed = proof === "undispatched" || proof === "removed";
      if (archived) return removed ? archive(generation) : retry();
      const afterStop =
        sandbox?.manual_at &&
        (event ? event.after_stop : actor.status === "running" && scope.idleGeneration !== undefined);
      if (draining || actor.status === "error" || afterStop) {
        if (!removed) return retry();
        return commit(
          scope.eventId ? retry() : done,
          (tx, current) => store.set(tx, current, draining || afterStop ? "sleeping" : "error", null),
          generation,
        );
      }
      if (!sandbox?.manual_at && !exhausted && (sandbox?.unhealthy || actor.status === "running")) {
        if (removed && sandbox?.stopped_at && event) return;
        if (removed && !sandbox?.unhealthy)
          return commit(event ? retry() : done, (tx, current) => store.set(tx, current, "sleeping", null), generation);
        if (proof === "pending" && sandbox?.online && !(sandbox.pending_stop && sandbox.stop_exhausted)) return retry();
      }
      return commit(
        removed ? settled : retry(),
        async (tx, current) => {
          await store.set(tx, current, "error", removed ? null : current.activeSandboxId);
          if (event) await settleEvent(tx, current, event.id, wakeFailure(sandbox, event.attempts));
        },
        generation,
      );
    }
    if (archived) return archive();
    if (scope.idleGeneration !== undefined || !event) return;
    if (actor.status === "sleeping" || actor.status === "error") return;
    const refuse = async (tx: Sql, current: Actor) => {
      await store.set(tx, current, "error", null);
      await settleEvent(tx, current, event.id, "actor_wake_unavailable");
    };
    if (!dockerEnabled || (await hostAdmissionExhausted(sql, actor, job))) return commit(settled, refuse);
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
    assertTarget?: () => Promise<void>,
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
          await assertTarget?.();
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
  function withWakeActor(
    work: (input: Pick<HostWake, "actor" | "scope" | "job" | "context"> & { host: boolean }) => Promise<JobResult>,
  ) {
    return async (job: Job, context: JobContext) => {
      const scope = job.payload as Wake;
      const actor = await store.read(sql, scope);
      if (!actor || !(await context.canDispatch())) return done;
      if (actor.status === "archived" && scope.archiveGeneration !== actor.generation) return done;
      const host = usesHostLaunch(actor.provider);
      if (host) {
        const scheduledIdle = scope.idleGeneration !== undefined;
        if (scheduledIdle && scope.idleGeneration !== actor.generation) return done;
        const claim = await first(
          sql.query<{ deferred_until: Date | null }>(
            `select case when run_after>clock_timestamp() then run_after end as deferred_until
             from public.jobs where id=$1 and kind='durable_wake' and durable_actor_id=$2 and org_id=$3`,
            [job.id, actor.id, actor.orgId],
          ),
        );
        if (!claim) return done;
        if (scheduledIdle) {
          if (actor.status === "running" && !(await currentHostIdleReceipt(sql, actor, scope.idleEventId))) return done;
          if (claim.deferred_until) return { status: "retry", after: claim.deferred_until, unattempted: true } as const;
        }
      }
      const result = await work({ actor, scope, job, context, host });
      return host && result.status === "retry" ? { ...result, after: await hostWakeAfter(sql, 1) } : result;
    };
  }
  const wake: JobKind = {
    concurrency: 8,
    run: withWakeActor(async ({ actor, scope, job, context, host }) => {
      const ids = [actor.id, actor.orgId];
      const archiving = actor.status === "archived";
      const sandbox = await sandboxRow(sql, actor);
      const assertBacking = async (tx: Sql, lock = false, generation = sandbox?.generation) => {
        if (!host || !sandbox) return;
        const row = await sandboxRow(tx, actor, lock);
        if (!row || row.generation !== generation) throw unavailable();
        if (
          generation === sandbox.generation &&
          hostReady(sandbox) &&
          (!hostReady(row) || row.epoch !== sandbox.epoch || row.allocation !== sandbox.allocation)
        )
          throw unavailable();
      };
      const isCurrent = (current: Actor | undefined) =>
        current?.status === actor.status &&
        current.ownerId === actor.ownerId &&
        current.dockerHostId === actor.dockerHostId &&
        current.dockerInstallationId === actor.dockerInstallationId &&
        current.generation === actor.generation &&
        current.activeSandboxId === actor.activeSandboxId;
      const commit: HostWake["commit"] = (result, work, generation = sandbox?.generation) => ({
        ...result,
        async commit(tx: Sql) {
          const current = await store.read(tx, actor, true);
          if (!current || !isCurrent(current)) return;
          await assertBacking(tx, true, generation);
          await work(tx, current);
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
          await assertBacking(tx);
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
      const unhealthyStreak = async (tx = sql) =>
        (await first(
          tx.query<{ streak: number }>(
            `select count(*)::int as streak from (
               select d.sandbox_id from public.durable_agent_sandboxes d
               where d.actor_id=$1 and d.org_id=$2 order by d.generation desc,d.created_at desc limit $3
             ) d where exists(select 1 from public.sandbox_transitions t where t.sandbox_id=d.sandbox_id and t.code in ($4,$5))`,
            [...ids, MAX_UNHEALTHY_WAKES, UNHEALTHY, host ? UNHEALTHY : MODAL_LAUNCH_FAILURE],
          ),
        ))!.streak;
      const stopFailed = ({ id, generation }: Sandbox, allocation: string) =>
        commit(retry(), async (tx) => {
          const current = requireGenerationHeadroom(generation, 0);
          if (await requestFailedModalStop(tx, id, generation)) await stopJob(tx, id, current, allocation);
        });
      try {
        const event = await wakeEvent(sql, actor, scope, sandbox?.manual_at);
        const settled = event && event.id !== scope.eventId ? retry() : done;
        if (host) {
          const result = await hostWake({
            actor,
            sandbox,
            scope,
            job,
            context,
            isCurrent,
            commit,
            call,
            event,
            settled,
            unhealthyStreak,
          });
          if (result) return result;
        }
        if (!host && sandbox?.volume_held)
          return commit(volumeHold(), async (tx, current) => {
            const held = await sandboxRow(tx, current);
            if (!held?.volume_held || held.generation !== sandbox.generation) throw unavailable();
          });
        const failed = !host && sandbox && (sandbox.launch_failed || sandbox.status_reason === MODAL_LAUNCH_FAILURE);
        if (archiving || actor.status === "draining") {
          if (!host && actor.activeSandboxId && !sandbox) return done;
          if (failed) {
            const exit = await launchExit(sql, actor, sandbox);
            if (exit?.wait) return retry();
            if (exit?.generation !== sandbox.generation)
              return commit(done, async (tx, current) => {
                const confirmed = await launchExit(tx, current, sandbox, true);
                if (archiving && confirmed?.generation) await wakeExitedArchive(tx, sandbox.id, confirmed.generation);
              });
          }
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
          if (
            scope.idleGeneration !== actor.generation ||
            actor.status !== "running" ||
            (!host && new Date(actor.lastEventAt ?? 0).getTime() + actor.idleTimeoutSeconds * 1000 > now())
          )
            return done;
          const hasPending = (tx: Sql) => first(tx.query(`select 1 ${pending} limit 1`, ids));
          if (await hasPending(sql)) return done;
          return commit(retry(), async (tx, current) => {
            if (await hasPending(tx)) return;
            if (host && !(await currentHostIdleReceipt(tx, current, scope.idleEventId))) return;
            await store.set(tx, current, "draining");
          });
        }
        if (!event) return done;
        const headroom = host || actor.generation < MAX_GENERATION_BEFORE_ARCHIVE;
        if (headroom && !actor.activeSandboxId && (actor.status === "sleeping" || actor.status === "error"))
          return commit(retry(), (tx, current) => store.set(tx, current, "waking", null, current.generation + 1));
        if (!failed && sandbox?.stopped_at && actor.status === "running" && event.attempts < MAX_EVENT_DELIVERIES)
          return commit(retry(), (tx, current) => store.set(tx, current, "sleeping", null));
        if (!failed && sandbox?.stopped_at && sandbox.unhealthy) {
          const streak = await unhealthyStreak();
          const replace = streak < MAX_UNHEALTHY_WAKES;
          const cause = `The agent server did not become healthy on ${streak} ${streak === 1 ? "machine" : "machines in a row"}.`;
          return commit(replace ? retry() : settled, async (tx, current) => {
            await store.set(tx, current, replace ? "sleeping" : "error", null);
            await tx.query("update public.durable_agents set last_error=$3 where id=$1 and org_id=$2", [...ids, cause]);
            if (!replace) await settleEvent(tx, current, event.id, "actor_unhealthy");
          });
        }
        if (
          (!sandbox &&
            (actor.activeSandboxId ||
              (!headroom && actor.status !== "waking") ||
              job.attempts > MAX_WAKE_ADMISSIONS)) ||
          (!failed && sandbox?.stopped_at)
        )
          return commit(settled, async (tx, current) => {
            await store.set(tx, current, "error", sandbox ? null : current.activeSandboxId);
            await settleEvent(tx, current, event.id, wakeFailure(sandbox, event.attempts));
          });
        if (!sandbox || failed) {
          const admit = async (tx: Sql, current: Actor, generation = current.generation) => {
            const source = await durableSource(tx, current.orgId, current.ownerId, current);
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
                actorToken: token(key, current, generation),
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
            await store.set(tx, current, "waking", launched.id, generation, failed ? "actor_launch_failed" : undefined);
          };
          if (!sandbox) return commit(retry(), admit);
          return commit(retry(), async (tx, current) => {
            if ((await wakeEvent(tx, current, scope))?.id !== event.id) return;
            const exit = await launchExit(tx, current, sandbox, true);
            if (exit === null) return;
            if (exit?.generation && current.status === "error" && !exit.stop_at)
              return store.set(tx, current, "error", null);
            const cause = exit?.stopped ? "actor_stopped" : "actor_launch_failed";
            await tx.query(
              `update public.durable_agent_events set last_error=$4 where actor_id=$1 and org_id=$2 and id=$3
               and status='queued' and last_error is distinct from $4`,
              [...ids, event.id, cause],
            );
            if (exit?.wait) return store.set(tx, current, current.status, sandbox.id, current.generation, cause);
            if (
              exit?.generation &&
              exit.eligible &&
              headroom &&
              current.status === "waking" &&
              job.attempts <= MAX_WAKE_ADMISSIONS &&
              (await store.recoverableAlarm(tx, current, event.id)) &&
              (await unhealthyStreak(tx)) < MAX_UNHEALTHY_WAKES
            ) {
              await tx.query("savepoint alarm_admission");
              try {
                if (current.templateId)
                  await tx.query("select id from public.launch_templates where id=$1 and org_id=$2 for share", [
                    current.templateId,
                    current.orgId,
                  ]);
                return await admit(tx, current, current.generation + 1);
              } catch (error) {
                if (!admissionRefused(error) && !(error instanceof GoldenError)) throw error;
                await tx.query("rollback to savepoint alarm_admission");
              }
            }
            await store.set(tx, current, "error", exit?.generation ? null : sandbox.id, current.generation, cause);
            if (!exit?.stop_at || !exit.generation) await settleEvent(tx, current, event.id, cause);
            if (exit?.stop_at)
              await tx.query(
                `update public.durable_agent_events set status='failed',last_error='actor_stopped'
               where actor_id=$1 and org_id=$2 and status in ('queued','dispatched') and created_at<=$3`,
                [...ids, exit.stop_at],
              );
          });
        }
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
          if (!isCurrent(await store.read(tx, actor, true))) throw unavailable();
          await assertBacking(tx, true);
          if (!(await context.canDispatch(tx))) throw unavailable();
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
        if (receipt?.id !== event.id || (receipt.status !== "acked" && receipt.status !== "failed")) return retry();
        await assertBacking(sql);
        return commit(settled, async (tx, current) => {
          await settleEvent(tx, current, event.id, receipt.status === "acked" ? "acked" : deliveryFailure(receipt));
          const idleAt = host
            ? await hostWakeAfter(tx, current.idleTimeoutSeconds)
            : new Date(now() + actor.idleTimeoutSeconds * 1000);
          await store.schedule(
            tx,
            DURABLE_WAKE,
            actor,
            `idle:${event.id}`,
            { idleGeneration: actor.generation, ...(host && { idleEventId: event.id }) },
            idleAt,
          );
        });
      } catch {
        context.signal.throwIfAborted();
        return retry();
      }
    }),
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
        if (fired) {
          const payload = { alarmKey: fired.alarm_key, payload: await store.unseal(fired.payload_enc) };
          await store.event(tx, actor, scope.alarmId, "alarm.fired", payload, !usesHostLaunch(actor.provider));
        }
        return done;
      }),
  };
  const stop: BoundStopHandler = async (job, context, binding) => {
    const { actor: owner, allocation, sandboxId, generation, orgId, recordId } = binding;
    const payload = job.payload as { durableActor: Wake; allocation: string } | null;
    if (!owner || binding.host || payload?.durableActor?.id !== owner.id || payload.durableActor.orgId !== orgId)
      return { status: "fail", reason: "stop_authority_changed" };
    const actor = await store.read(sql, { id: owner.id, orgId });
    if (!actor || actor.activeSandboxId !== sandboxId || actor.generation !== owner.currentGeneration) return retry();
    const sandbox = await sandboxRow(sql, actor);
    const failed = sandbox?.status === "failed";
    if (failed && sandbox.stopped_at) return done;
    if (
      !allocation ||
      !allocation.key ||
      allocation.id !== payload.allocation ||
      sandbox?.allocation !== allocation.id ||
      sandbox.machine !== recordId ||
      (!failed && sandbox.status !== "stopping")
    )
      return retry();
    const source = await durableSource(sql, orgId, binding.ownerId, actor, true);
    if ("host" in source) throw unavailable();
    const { signal } = context;
    const assertCurrent = async (tx = sql) => {
      const current = await resolveStopBinding(tx, job, key);
      signal.throwIfAborted();
      if (!current || current.resuming || !sameStopTarget(binding, current)) throw unavailable();
    };
    const journal = jobs.modalDurableVolumeJournal(job, allocation.id, assertCurrent);
    const request = { sandboxId, generation: allocation.generation, machineId: recordId, signal };
    await withMachine(
      source.golden,
      binding.ownerId,
      signal,
      journal,
      async (machine) => {
        const dispatch = await context.canDispatch();
        await assertCurrent();
        if (dispatch) await machine.stop({ ...request, retain: false });
        else {
          const observed = await machine.observe(request);
          if (observed.kind === "unknown" || observed.receipt?.operation !== "stop") throw unavailable();
        }
      },
      assertCurrent,
    );
    signal.throwIfAborted();
    return {
      ...done,
      commit: (tx) => settleModalStop(tx, sandboxId, generation, failed ? "failed" : "stopping", false),
    };
  };
  return { [DURABLE_WAKE]: wake, [DURABLE_ALARM]: alarm, stop };
}

import { HARNESS_CAPABILITIES, type Harness, type Sql, VaultError } from "@armada/core/server";
import type { JobContext } from "./jobs/runner.ts";
import { carryTurnJobs } from "./jobs/store.ts";
import { unresolvedModalLaunch } from "./modal-launch-handoff.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import type { RuntimeCheckpoint } from "./runtime-checkpoint.ts";
import { unsettledRuntimeCommands } from "./runtime-idle-evidence.ts";
import { admitCheckpointedIdleStop } from "./sandbox-lifecycle.ts";

export const TEMPLATE_PAUSE_ID = `md5('template-account:'||q.request_id::text||':'||s.lifecycle_generation::text)::uuid`;

export const TEMPLATE_PAUSE_HEAD = `q.sandbox_id=s.id and q.owner_id=s.owner_id and q.org_id=s.org_id
    and q.state='queued' and q.native_prompt_id is null
    and not exists(select 1 from public.account_turn_queue other where other.sandbox_id=s.id and
      (other.state='dispatching' or (other.state='queued' and other.sequence<q.sequence)))
    and exists(select 1 from public.mcp_actor_epochs e where e.org_id=q.org_id and e.user_id=q.owner_id and e.epoch=q.actor_epoch)
    and exists(select 1 from public.template_launch_requests r where r.sandbox_id=s.id and r.actor_id=s.owner_id
      and r.org_id=s.org_id and r.state='succeeded' and r.manifest->'definition' ? 'accountSteps')`;

export async function hasTemplatePause(tx: Sql, id: string, requestId?: string) {
  const { rows } = await tx.query(
    `select 1 from public.runtime_checkpoints p join public.runtime_enrolments e using(sandbox_id,epoch)
        join public.sandboxes s on s.id=e.sandbox_id join public.account_turn_queue q on q.sandbox_id=s.id
        where s.id=$1 and ($2::uuid is null or q.request_id=$2) and p.request_id=${TEMPLATE_PAUSE_ID}
          and not p.merge_stop and ${TEMPLATE_PAUSE_HEAD}`,
    [id, requestId ?? null],
  );
  return rows.length > 0;
}

export async function carryPausedTurns(tx: Sql, id: string, generation: number | string) {
  const { rows } = await tx.query<{ request_id: string }>(
    `update public.account_turn_queue q set queued_generation=$2
      where q.sandbox_id=$1 and q.state='queued' and q.queued_generation<=$2 and q.native_prompt_id is null
      returning q.request_id`,
    [id, generation],
  );
  if (rows.length)
    await carryTurnJobs(
      tx,
      id,
      generation,
      rows.map((row) => row.request_id),
    );
}

export async function templatePauseTarget(tx: Sql, id: string, requestId: string, generation: string) {
  const {
    rows: [row],
  } = await tx.query<{
    owner_id: string;
    org_id: string;
    provider: string;
    harness: Harness;
    checkpoint: string;
    pending: boolean;
    busy: boolean;
    tainted: boolean;
    can_restore: boolean;
  }>(
    `select s.owner_id,s.org_id,s.provider,s.harness,${TEMPLATE_PAUSE_ID} as checkpoint,
       p.request_id is not null as pending,s.application_secret_tainted as tainted,
       (s.docker_host_id is null or exists(select 1 from public.docker_hosts h where h.id=s.docker_host_id
         and h.installation_id=s.docker_installation_id and h.revoked_at is null and h.draining_at is null
         and h.restore_recovery_supported)) as can_restore,
       (s.activity_lease_id is not null or coalesce(s.reconcile_lease_until>now(),false)
         or exists(select 1 from public.runtime_idle_turns t where t.sandbox_id=s.id and not t.settled)
         or (s.task_prompt_id is not null and not exists(select 1 from public.runtime_idle_turns t
           where t.sandbox_id=s.id and t.prompt_id=s.task_prompt_id and t.settled))
         or exists(select 1 from public.runtime_idle_evidence v where v.sandbox_id=s.id and v.unknown_turn)
         or (p.request_id is null and exists(${unsettledRuntimeCommands("s.id", "s.lifecycle_generation")}))) as busy
     from public.sandboxes s join public.account_turn_queue q on q.sandbox_id=s.id
     join public.runtime_enrolments e on e.sandbox_id=s.id and e.lifecycle_generation=s.lifecycle_generation
     left join public.runtime_checkpoints p on p.sandbox_id=s.id and p.epoch=e.epoch
     where s.id=$1 and q.request_id=$2 and s.lifecycle_generation=$3 and e.runtime_hash is not null
       and s.status in ('ready','running') and s.deleted_at is null and s.stop_requested_at is null
       and s.expires_at>clock_timestamp() and not ${unresolvedModalLaunch("s")}
       and (p.request_id is null or (p.request_id=${TEMPLATE_PAUSE_ID} and not p.merge_stop))
       and ${TEMPLATE_PAUSE_HEAD}`,
    [id, requestId, generation],
  );
  if (!row) return;
  if (row.tainted || !row.can_restore || !HARNESS_CAPABILITIES[row.harness].resume)
    throw new VaultError(
      "credential_binding_unsupported",
      "This workspace cannot safely resume with another template account.",
    );
  return { ...row, id, requestId, generation };
}

type PauseTarget = NonNullable<Awaited<ReturnType<typeof templatePauseTarget>>>;
type PauseClaim = Pick<JobContext, "canDispatch" | "signal">;
export type TemplatePause = (target: PauseTarget, claim: PauseClaim) => Promise<void>;

export function createTemplatePause(
  sql: Sql,
  checkpoint: RuntimeCheckpoint,
  options: {
    hasActiveRelay?: (id: string) => boolean;
    dockerStop?: (actor: { userId: string; orgId: string }, id: string, requestId: string) => Promise<unknown>;
  } = {},
) {
  const pause: TemplatePause = async (target, claim) => {
    const { id, generation, requestId, provider, owner_id: userId, org_id: orgId } = target;
    const host = usesHostLaunch(provider);
    if (host && !options.dockerStop) throw new VaultError("unavailable", "Docker pause is unavailable.");
    if (target.busy || (!target.pending && options.hasActiveRelay?.(id))) return;
    const guard = async (tx: Sql) => {
      const row = await templatePauseTarget(tx, id, requestId, generation);
      if (
        !row ||
        row.busy ||
        row.checkpoint !== target.checkpoint ||
        (!row.pending && options.hasActiveRelay?.(id)) ||
        !(await claim.canDispatch(tx))
      )
        throw new VaultError("conflict", "Account pause admission changed.");
      await carryPausedTurns(tx, id, generation);
    };
    await checkpoint(
      { userId, orgs: [{ orgId, role: "member" }], via: "service" },
      { id, request_id: target.checkpoint, runtimeVersion: 1 },
      guard,
      { admission: claim.signal, wait: claim.signal },
    );
    if (!(await claim.canDispatch())) return;
    if (host) {
      await options.dockerStop!({ userId, orgId }, id, target.checkpoint);
      return;
    }
    await sql.transaction!(async (tx) => {
      const locked = await tx.query(
        "select id from public.sandboxes where id=$1 and lifecycle_generation=$2 for update",
        [id, generation],
      );
      if (!locked.rows.length) return;
      await guard(tx);
      await admitCheckpointedIdleStop(tx, id, generation, target.checkpoint);
    });
  };
  return pause;
}

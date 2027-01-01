import { decryptSecret, type Sql } from "@armada/core/server";
import { activeBorrowGrantSql } from "../account-borrows.ts";

export function resumeDispatchAuthority(job: string, sandbox: string, pendingTicket = false) {
  return `(${job}.attempts<=${job}.max_attempts and ${job}.deadline_at>clock_timestamp()
    ${pendingTicket ? `and ${job}.state in ('queued','leased')` : `and ${job}.state='leased' and ${job}.lease_until>clock_timestamp()`}
    and ${resumeOwnerAuthority(job, sandbox)})`;
}

export function resumeOwnerAuthority(job: string, sandbox: string, phase?: "dispatch" | "done" | "failed") {
  const handoff = phase
    ? `q.org_id=${sandbox}.org_id and q.owner_id=${sandbox}.owner_id and q.account_id=${sandbox}.credential_id
        and q.credential_version=${sandbox}.credential_version and q.dispatch_generation=${sandbox}.lifecycle_generation-1
        and q.queued_generation=q.dispatch_generation and`
    : "";
  return `(${sandbox}.status in ('starting','ready') and ${sandbox}.stop_requested_at is null and ${sandbox}.deleted_at is null
    and not (${sandbox}.provider='docker' and (exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=${sandbox}.id)
      or exists(select 1 from public.jobs stop
      where stop.sandbox_id=${sandbox}.id and stop.generation=${sandbox}.lifecycle_generation
        and stop.kind='stop' and stop.state in ('queued','leased'))))
    and not ${sandbox}.application_secret_tainted and ${sandbox}.expires_at>clock_timestamp()
    and date_trunc('milliseconds',${sandbox}.expires_at)=(${job}.outcome->>'expiresAt')::timestamptz
    and exists(select 1 from public.mcp_actor_epochs e join public.members m
       on m.org_id=e.org_id and m.user_id=e.user_id
       where e.org_id=${sandbox}.org_id and e.user_id=${sandbox}.owner_id
         and e.epoch::text=${job}.outcome->>'actorEpoch')
    and exists(select 1 from public.credentials c where c.id=${sandbox}.credential_id
      and c.version=${sandbox}.credential_version and c.id::text=${job}.outcome->>'accountId'
      and c.version::text=${job}.outcome->>'accountVersion' and c.status='active'
      and (c.expires_at is null or c.expires_at>clock_timestamp())
      and ((c.scope='org' and c.owner_id=${sandbox}.org_id) or (c.scope='user' and c.owner_id=${sandbox}.owner_id)
        or ${activeBorrowGrantSql("c", `${sandbox}.owner_id`, `${sandbox}.org_id`, "clock_timestamp()")}) ${phase === "done" ? "for share of c nowait" : ""})
    and ((${sandbox}.provider='docker' and ${job}.outcome->>'withoutPrompt'='true') or exists(select 1 from public.account_turn_queue q where q.sandbox_id=${sandbox}.id
      and q.request_id::text=${job}.outcome->>'requestId' and
        ${handoff}
        q.state='dispatching' and q.actor_epoch::text=${job}.outcome->>'actorEpoch')))`;
}

export function resumeDispatchBlocked(sandboxId: string, pendingTicket = false) {
  return `exists(select 1 from public.jobs j join public.sandboxes s
    on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
    where s.id=${sandboxId} and j.kind='resume' and not coalesce(${resumeDispatchAuthority("j", "s", pendingTicket)},false))`;
}

export async function resumeTicketMatches(tx: Sql, id: string, key: string, token: string) {
  const { rows } = await tx.query<{ ticket: string | null; machine: string | null }>(
    `select j.outcome->>'bootstrap_ticket_enc' as ticket, case when
       j.org_id=s.org_id and j.idem_key::jsonb=jsonb_build_array('internal',s.org_id,'resume',s.id,j.generation,s.provider)
       and c.completed_at is not null and c.watermark::text=j.outcome#>>'{checkpoint,watermark}'
       and (e.epoch+1)::text=j.outcome#>>'{checkpoint,target}' then
       case when s.boat_runtime and s.provider_sandbox_id=j.outcome->>'boatMachineId'
         and j.outcome->>'boat_restore_observed'='true' then s.provider_sandbox_id
       when s.runtime_transport='dialout' and m.record->>'phase'='active'
         and m.record->>'runtimeResumeGeneration'=j.generation::text and m.record->>'imageId'=m.record->>'recoveryImageId'
         and (m.record->>'generation')::bigint=(m.record#>>'{runtimeCheckpoint,generation}')::bigint+1
         and m.record#>>'{runtimeCheckpoint,epoch}'=c.epoch::text and m.record#>>'{runtimeCheckpoint,watermark}'=c.watermark::text
         then m.record->>'physicalId' end end as machine
     from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
     join public.runtime_enrolments e on e.sandbox_id=s.id
     left join public.runtime_checkpoints c on c.sandbox_id=s.id and c.epoch::text=j.outcome#>>'{checkpoint,epoch}'
     left join public.modal_machines m on m.id=s.provider_sandbox_id and m.org_id=s.org_id and m.owner_id=s.owner_id
     where s.id=$1 and j.kind='resume'`,
    [id],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row?.ticket || !row.machine) return false;
  const saved = JSON.parse(await decryptSecret(Buffer.from(row.ticket, "hex"), key));
  return saved.machineId === row.machine && saved.enrolmentToken === token;
}

// WARNING: A revoked hash at the target epoch is settlement evidence only with the matching lifecycle transition.
export function resumeStartupFailure() {
  return `(select jsonb_build_object('id',t.id::text,'deferred',t.from_status='starting')
    from public.sandbox_transitions t
    join public.sandbox_transitions admission on admission.sandbox_id=t.sandbox_id
      and admission.generation=t.generation and admission.id<t.id
      and admission.actor='resume_admission' and admission.code='runtime_resume_job_admitted'
      and admission.from_status='stopped' and admission.to_status='starting'
    where t.sandbox_id=s.id and t.generation=j.generation and t.to_status='failed'
      and t.actor='lifecycle_runner' and t.code=any($15::text[])
      and not exists(select 1 from public.sandbox_transitions newer where newer.sandbox_id=s.id and newer.id>t.id)
      and ((t.from_status='starting' and s.docker_host_id is not null and not exists(
        select 1 from public.sandbox_transitions prior where prior.sandbox_id=s.id and prior.id>admission.id and prior.id<t.id))
        or (t.from_status in ('ready','running') and exists(
        select 1 from public.sandbox_transitions enrolled where enrolled.sandbox_id=s.id
          and enrolled.generation=j.generation and enrolled.id between admission.id and t.id
          and enrolled.actor='runtime_enrolment' and enrolled.code='runtime_enrolled'
          and enrolled.from_status='starting' and enrolled.to_status='ready')))
      and ${resumeReceiptMatches()})`;
}

export function resumeReceiptMatches() {
  return `(a.outcome->>'accountId'=s.credential_id::text and a.outcome->>'accountVersion'=s.credential_version::text
      and a.outcome->>'actorEpoch' is not null
      and ($13 or exists(select 1 from public.account_turn_queue q
        where q.sandbox_id=s.id and q.request_id::text=$10 and q.org_id=s.org_id and q.owner_id=s.owner_id
          and q.account_id=s.credential_id and q.credential_version=s.credential_version
          and q.actor_epoch::text=a.outcome->>'actorEpoch' and q.queued_generation=j.generation-1
          and q.dispatch_generation=q.queued_generation and q.state in ('dispatching','failed')
          and q.result_enc is null and q.native_prompt_id is null)))`;
}

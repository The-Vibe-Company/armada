begin;

create or replace function public.discard_stopped_output_transfers() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from public.sandbox_output_transfers t
  where t.sandbox_id=new.id
    and not exists(select 1 from public.sandbox_outputs o where o.sandbox_id=t.sandbox_id and o.transfer_id=t.id)
    and not exists(
      select 1 from public.jobs j
      where j.sandbox_id=new.id and j.org_id=new.org_id and j.kind='stop'
        and not new.application_secret_tainted and new.deleted_at is null
        and (new.status='stopped' or (new.status in ('stopping','failed') and new.stopped_at is not null))
        and j.outcome #> '{output,files}' @> jsonb_build_array(jsonb_build_object('transfer_id',t.id))
        and (
          -- Settlement runs before enqueueStopOutput. Expiry can advance the generation on exit.
          j.generation=old.lifecycle_generation
          -- A later stop can precede publication. Only the matching internal job still owns that capture.
          or exists(
            select 1 from public.jobs p
            where p.sandbox_id=j.sandbox_id and p.org_id=j.org_id and p.kind='outputs_capture'
              and p.generation is null and p.state in ('queued','leased')
              and p.idem_key=format('["internal","%s","outputs_capture","%s",null,"%s"]',j.org_id,j.sandbox_id,j.id)
          )
        )
    );
  update public.runtime_commands set result_enc=null
  where sandbox_id=new.id and starts_with(request_id,'outputs_') and result_enc is not null;
  return new;
end;
$$;

commit;

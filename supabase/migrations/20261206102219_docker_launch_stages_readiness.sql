begin;

-- Live workers write these tables in both orders. Acquire both trigger locks
-- without waiting so installation can retry without deadlocking with a worker.
lock table public.jobs, public.runtime_commands in share row exclusive mode nowait;

create or replace function public.record_sandbox_launch_activation() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'starting' and (tg_op = 'INSERT' or old.status is distinct from 'starting') then
    -- Only an inserted row is a launch (activation 1). Re-entering 'starting' is a resume: without history (a
    -- sandbox launched before this migration) it opens activation 2, so it stays a resume and no earlier
    -- activation's timestamps are invented.
    insert into public.sandbox_launch_stages (sandbox_id, activation, stage, at)
    select new.id,
           case when tg_op = 'INSERT' then 1 else greatest(coalesce(max(l.activation), 0), 1) + 1 end,
           'accepted', clock_timestamp()
      from public.sandbox_launch_stages l where l.sandbox_id = new.id;
  elsif tg_op = 'UPDATE' and old.status = 'starting' and new.status in ('ready', 'running')
    -- Native MCP setup can publish physical readiness while the admitted activity
    -- still owns the row. The launch or prompt adapter observes harness readiness.
    and not (new.status = 'ready' and new.activity_lease_id is not null
      and new.provider in ('boat', 'modal') and not new.boat_runtime and new.runtime_transport is null)
  then
    insert into public.sandbox_launch_stages (sandbox_id, activation, stage, at)
    select new.id, max(l.activation), 'harness_ready', clock_timestamp()
      from public.sandbox_launch_stages l where l.sandbox_id = new.id
      -- Docker's initial launch records this after post-enrolment setup. Docker resumes still finish here.
      having max(l.activation) is not null and (new.provider <> 'docker' or max(l.activation) > 1)
    on conflict (sandbox_id, activation, stage) do nothing;
  end if;
  return null;
end $$;

-- The worker queues the initial prompt or publishes the idle launch receipt after setup.
-- The command and stage become visible together, before a first turn can be exported.
create function public.record_docker_launch_setup_done() returns trigger
language plpgsql security definer set search_path = '' as $$
declare launch_generation bigint;
begin
  if tg_relid = 'public.runtime_commands'::regclass then
    select e.lifecycle_generation into launch_generation
      from public.runtime_enrolments e
     where e.sandbox_id = new.sandbox_id and e.epoch = new.epoch
       and exists (
         select 1 from public.jobs j
          where j.sandbox_id = e.sandbox_id and j.generation = e.lifecycle_generation
            and j.kind = 'launch' and j.state = 'leased'
            and j.outcome->>'docker_actor_epoch' is not null and j.outcome->>'docker_receipt' is null
       );
  else
    launch_generation := new.generation;
  end if;

  insert into public.sandbox_launch_stages (sandbox_id, activation, stage, at)
  select a.sandbox_id, a.activation, 'harness_ready', clock_timestamp()
    from public.sandbox_launch_stages a
    join public.sandboxes s on s.id = a.sandbox_id
   where a.sandbox_id = new.sandbox_id and a.activation = 1 and a.stage = 'accepted'
     and s.provider = 'docker' and s.lifecycle_generation = launch_generation
  on conflict (sandbox_id, activation, stage) do nothing;
  return null;
exception when others then
  raise warning 'armada: Docker launch readiness timing unavailable (%)', sqlstate;
  return null;
end $$;
revoke all on function public.record_docker_launch_setup_done() from public, anon, authenticated;

create trigger docker_launch_prompt_readiness after insert on public.runtime_commands
  for each row when (starts_with(new.request_id, 'docker_prompt_'))
  execute function public.record_docker_launch_setup_done();

create trigger docker_launch_receipt_readiness after update of outcome on public.jobs
  for each row when (
    new.kind = 'launch' and new.outcome->>'docker_actor_epoch' is not null
    and old.outcome->>'docker_receipt' is null and new.outcome->>'docker_receipt' is not null
  ) execute function public.record_docker_launch_setup_done();

commit;

begin;

alter table public.docker_hosts
  add column supports_durable_volume boolean not null default false;

alter table public.durable_agents
  add column docker_host_id uuid,
  add column docker_installation_id uuid,
  add column docker_volume_initialized boolean not null default false,
  add constraint durable_agents_docker_host_fk foreign key (docker_host_id, org_id)
    references public.docker_hosts(id, org_id),
  drop constraint durable_agents_provider_check,
  add constraint durable_agents_provider_check check (
    (provider = 'modal' and docker_host_id is null and docker_installation_id is null
      and not docker_volume_initialized)
    or (provider = 'docker' and docker_host_id is not null and docker_installation_id is not null
      and golden_id is null and template_id is not null and template_revision is not null and template_revision > 0)
  );

revoke all (supports_durable_volume) on public.docker_hosts from public, anon, authenticated;
revoke all (docker_host_id, docker_installation_id, docker_volume_initialized)
  on public.durable_agents from public, anon, authenticated;

-- A revision may change on the original installation. Once initialized, a missing
-- volume must remain an error even after a revision change or a failed wake.
create function public.guard_durable_docker_placement() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if old.provider is distinct from new.provider or (old.provider = 'docker' and
      (old.id, old.org_id, old.owner_id, old.template_id, old.docker_host_id, old.docker_installation_id, old.volume_name)
      is distinct from
      (new.id, new.org_id, new.owner_id, new.template_id, new.docker_host_id, new.docker_installation_id, new.volume_name))
    then
      raise exception 'Durable Docker placement is immutable' using errcode = '23514';
    end if;
    if old.docker_volume_initialized and not new.docker_volume_initialized then
      raise exception 'A durable Docker volume cannot be initialized again' using errcode = '23514';
    end if;
    if old.template_revision is not distinct from new.template_revision then return new; end if;
  end if;

  -- Check the immutable revision only when pinning it. Archive and cleanup must
  -- still be able to update the agent after the template or host is retired.
  if new.provider = 'docker' and not exists (
    select 1 from public.launch_templates t
    join public.launch_template_revisions r on r.template_id = t.id and r.revision = new.template_revision
    join public.docker_hosts h on h.org_id = t.org_id and h.id = new.docker_host_id
    where t.org_id = new.org_id and t.id = new.template_id
      and h.installation_id = new.docker_installation_id
      and r.definition->>'provider' = 'docker' and r.definition->>'goldenId' is null
      and lower(r.definition->>'hostId') = h.id::text
    for share of h
  ) then
    raise exception 'Durable Docker revision must match the pinned host and installation' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_durable_docker_placement() from public, anon, authenticated;
create trigger durable_agents_docker_placement
after insert or update of id, org_id, owner_id, provider, template_id, template_revision, volume_name,
  docker_host_id, docker_installation_id, docker_volume_initialized on public.durable_agents
for each row execute function public.guard_durable_docker_placement();

-- Volume deletion uses the same bound mailbox shape as sandbox deletion.
alter table public.docker_host_jobs
  drop constraint docker_host_jobs_bound_check,
  add constraint docker_host_jobs_bound_check check (
    (snapshot_id is null and bound_sandbox_id is null and bound_actor_id is null and bound_actor_epoch is null and bound_operation is null)
    or (snapshot_id is null and bound_sandbox_id is not null and bound_actor_id is not null and bound_actor_epoch is not null
      and bound_actor_epoch >= 0 and bound_operation in (
        'create', 'bootstrap', 'resume', 'stop', 'delete', 'deletePhysical', 'restore', 'deleteDurableVolume'
      ))
    or (snapshot_id is not null and bound_sandbox_id is null and bound_actor_id is not null and bound_actor_epoch is not null
      and bound_actor_epoch >= 0 and bound_operation = 'buildSnapshot')
  );

commit;

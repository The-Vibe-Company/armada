-- Every sandbox a durable agent ever ran on, so sandbox lists can leave them to the
-- Durable agents page. `durable_agents.active_sandbox_id` names only the current one and is
-- cleared when the agent sleeps; this table keeps the link for every generation.
begin;

create table public.durable_agent_sandboxes (
  sandbox_id uuid primary key references public.sandboxes(id) on delete cascade,
  actor_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  generation integer not null,
  created_at timestamptz not null default now(),
  foreign key (actor_id, org_id) references public.durable_agents(id, org_id) on delete cascade
);
create index durable_agent_sandboxes_actor_idx on public.durable_agent_sandboxes(actor_id, created_at desc);

alter table public.durable_agent_sandboxes enable row level security;
create policy durable_agent_sandboxes_select on public.durable_agent_sandboxes
for select to authenticated
using (public.is_org_member(org_id));
revoke all on public.durable_agent_sandboxes from public, anon, authenticated;
grant all on public.durable_agent_sandboxes to service_role;
grant select (sandbox_id, actor_id, org_id, generation, created_at) on public.durable_agent_sandboxes to authenticated;

-- Recorded by the database, so every path that binds a sandbox to an agent is covered.
create function public.record_durable_agent_sandbox() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
begin
  insert into public.durable_agent_sandboxes(sandbox_id, actor_id, org_id, generation)
  values (new.active_sandbox_id, new.id, new.org_id, new.generation)
  on conflict (sandbox_id) do nothing;
  return new;
end;
$$;
revoke all on function public.record_durable_agent_sandbox() from public, anon, authenticated;
create trigger durable_agents_record_sandbox
after insert or update of active_sandbox_id on public.durable_agents
for each row when (new.active_sandbox_id is not null)
execute function public.record_durable_agent_sandbox();

insert into public.durable_agent_sandboxes(sandbox_id, actor_id, org_id, generation)
select active_sandbox_id, id, org_id, generation from public.durable_agents
where active_sandbox_id is not null
on conflict (sandbox_id) do nothing;

create or replace function public.sandbox_list_metadata_scoped(
  target_org uuid,
  include_deleted boolean default false,
  target_statuses text[] default null,
  target_id uuid default null,
  row_limit integer default null
) returns table (
  "providerSandboxId" text, "boatId" text, id uuid, "orgId" uuid, "ownerId" uuid, provider text, harness text, model text,
  "reasoningEffort" text, status text, "createdAt" timestamptz, "stoppedAt" timestamptz,
  "expiresAt" timestamptz, "effectiveTtlSeconds" integer, "machineSize" text,
  "taskOutcome" jsonb, "preservationNote" text, "displayLabel" text, "canOpen" boolean, "canManage" boolean,
  "idlePaused" boolean, "pullRequests" jsonb
) language sql stable security definer set search_path=public,pg_temp as $$
  select nullif(s.provider_sandbox_id,''), case when s.provider='boat' then nullif(s.provider_sandbox_id,'') end,
    s.id, s.org_id, s.owner_id, s.provider::text, s.harness::text, s.model, s.reasoning_effort,
    projected.status, s.created_at, s.stopped_at, s.expires_at, s.effective_ttl_seconds,
    case when s.machine_size->>'effective' in ('small','medium','large','xlarge') then s.machine_size->>'effective' end,
    case when s.can_open then s.task_outcome end,
    s.preservation_note, 'Sandbox ' || s.id::text, s.can_open, s.can_open,
    coalesce(s.status='stopped' and s.status_reason='idle_paused',false),
    case when s.can_open then s.pull_requests end
  from (
    select s.*, (s.owner_id=m.user_id or m.role='admin') as can_open
    from public.sandboxes s
    join public.members m on m.org_id=s.org_id and m.user_id=(select auth.uid())
    where s.org_id=target_org
      and (include_deleted is true or s.status <> 'deleted')
      and (target_id is null or s.id=target_id)
      -- Only ready/running can project to a different state: starting or failed.
      and (target_statuses is null or s.status::text=any(target_statuses)
        or (s.status in ('ready','running') and target_statuses && array['starting','failed']))
      and not exists(select 1 from public.orchestrators o where o.sandbox_id=s.id)
      -- A durable agent's backing sandbox stays reachable by id, never in a list.
      and (target_id is not null or not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=s.id))
    -- Establish inventory order on eligible rows so LIMIT can stop the projection early.
    order by s.created_at desc, s.id
    offset 0
  ) s
  cross join lateral (
    select public.project_sandbox_status(s.id,s.org_id,s.lifecycle_generation,s.status)::text as status
    offset 0
  ) projected
  where target_statuses is null or projected.status=any(target_statuses)
  order by s.created_at desc, s.id
  limit row_limit
$$;

create or replace function public.sandbox_list_metadata_page(
  target_org uuid,
  include_deleted boolean default false,
  target_statuses text[] default null,
  target_providers text[] default null,
  target_harnesses text[] default null,
  target_models text[] default null,
  target_owners uuid[] default null,
  target_sizes text[] default null,
  search_query text default null,
  activity_tab text default 'all',
  working_ids uuid[] default null,
  waiting_ids uuid[] default null,
  sort_order text default 'newest',
  row_limit integer default 50,
  row_offset integer default 0
) returns table (
  "providerSandboxId" text, "boatId" text, id uuid, "orgId" uuid, "ownerId" uuid, provider text, harness text, model text,
  "reasoningEffort" text, status text, "createdAt" timestamptz, "stoppedAt" timestamptz,
  "expiresAt" timestamptz, "effectiveTtlSeconds" integer, "machineSize" text,
  "taskOutcome" jsonb, "preservationNote" text, "displayLabel" text, "canOpen" boolean, "canManage" boolean,
  "idlePaused" boolean, "pullRequests" jsonb
) language plpgsql stable security definer set search_path=public,pg_temp as $$
declare
  sp text := case when search_query is null or btrim(search_query) = '' then null
    else '%' || replace(replace(replace(btrim(search_query), '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  lim integer := least(greatest(coalesce(row_limit, 50), 1), 500);
  off integer := greatest(coalesce(row_offset, 0), 0);
  tab text := coalesce(activity_tab, 'all');
  dir text := case when sort_order = 'oldest' then 'asc' else 'desc' end;
begin
  return query execute format($q$
    select nullif(s.provider_sandbox_id,''), case when s.provider='boat' then nullif(s.provider_sandbox_id,'') end,
      s.id, s.org_id, s.owner_id, s.provider::text, s.harness::text, s.model, s.reasoning_effort,
      projected.status, s.created_at, s.stopped_at, s.expires_at, s.effective_ttl_seconds, s.eff_size,
      case when s.can_open then s.task_outcome end, s.preservation_note, 'Sandbox ' || s.id::text,
      s.can_open, s.can_open, coalesce(s.status='stopped' and s.status_reason='idle_paused',false),
      case when s.can_open then s.pull_requests end
    from (
      select s.*, (s.owner_id=m.user_id or m.role='admin') as can_open,
        case when s.machine_size->>'effective' in ('small','medium','large','xlarge')
          then s.machine_size->>'effective' end as eff_size
      from public.sandboxes s
      join public.members m on m.org_id=s.org_id and m.user_id=(select auth.uid())
      where s.org_id=$1
        and ($2 is true or s.status <> 'deleted')
        and ($3 is null or s.status::text=any($3) or (s.status in ('ready','running') and $3 && array['starting','failed']))
        and ($4 is null or s.provider::text=any($4))
        and ($5 is null or s.harness::text=any($5))
        and ($6 is null or coalesce(s.model,'unknown')=any($6))
        and ($7 is null or s.owner_id=any($7))
        and ($8 is null or coalesce(case when s.machine_size->>'effective' in ('small','medium','large','xlarge')
          then s.machine_size->>'effective' end,'unknown')=any($8))
        and ($9 is null or s.id::text ilike $9 escape '\' or coalesce(s.provider_sandbox_id,'') ilike $9 escape '\'
          or ('Sandbox ' || s.id::text) ilike $9 escape '\')
        and ($10 <> 'active' or s.status in ('starting','ready','running','stopping') or ($11 is not null and s.id=any($11)))
        and ($10 <> 'need' or ($12 is not null and s.id=any($12)))
        and ($10 <> 'stopped' or (s.status='stopped' and ($11 is null or not (s.id=any($11)))))
        and ($10 <> 'failed' or s.status in ('failed','ready','running'))
        and not exists(select 1 from public.orchestrators o where o.sandbox_id=s.id)
        and not exists(select 1 from public.durable_agent_sandboxes d where d.sandbox_id=s.id)
      order by s.created_at %1$s, s.id asc
      offset 0
    ) s
    cross join lateral (
      select case when s.status in ('ready','running')
        then public.project_sandbox_status(s.id,s.org_id,s.lifecycle_generation,s.status)::text
        else s.status::text end as status offset 0
    ) projected
    where ($3 is null or projected.status=any($3))
      and ($10 <> 'active' or projected.status in ('starting','ready','running','stopping') or ($11 is not null and s.id=any($11)))
      and ($10 <> 'failed' or projected.status='failed')
    order by s.created_at %1$s, s.id asc
    limit $13 offset $14
  $q$, dir)
  using target_org, include_deleted, target_statuses, target_providers, target_harnesses,
    target_models, target_owners, target_sizes, sp, tab, working_ids, waiting_ids, lim, off;
end;
$$;

create or replace function public.sandbox_list_summary(
  target_org uuid,
  include_deleted boolean default false,
  target_statuses text[] default null,
  target_providers text[] default null,
  target_harnesses text[] default null,
  target_models text[] default null,
  target_owners uuid[] default null,
  target_sizes text[] default null,
  search_query text default null,
  working_ids uuid[] default null,
  waiting_ids uuid[] default null
) returns jsonb
language sql stable security definer set search_path=public,pg_temp as $$
  with viewer_member as (
    select 1 from public.members m where m.org_id = target_org and m.user_id = (select auth.uid())
  ),
  search_cfg as (
    select case when search_query is null or btrim(search_query) = '' then null
      else '%' || replace(replace(replace(btrim(search_query), '\', '\\'), '%', '\%'), '_', '\_') || '%' end as pattern
  ),
  matched as (
    select b.*, (b.proj_status <> 'deleted') as is_live_inventory,
      (include_deleted is true or b.proj_status <> 'deleted') as in_universe,
      case when target_statuses is null then b.proj_status <> 'deleted' else b.proj_status = any(target_statuses) end as m_status,
      (target_providers is null or b.provider = any(target_providers)) as m_provider,
      (target_harnesses is null or b.harness = any(target_harnesses)) as m_harness,
      (target_models is null or b.model = any(target_models)) as m_model,
      (target_owners is null or b.owner_id::uuid = any(target_owners)) as m_owner,
      (target_sizes is null or b.eff_size = any(target_sizes)) as m_size
    from (
      select s.id,
        case when s.status in ('ready','running')
          then public.project_sandbox_status(s.id,s.org_id,s.lifecycle_generation,s.status)::text
          else s.status::text end as proj_status,
        s.provider::text as provider, s.harness::text as harness,
        coalesce(s.model,'unknown') as model, s.owner_id::text as owner_id,
        coalesce(case when s.machine_size->>'effective' in ('small','medium','large','xlarge')
          then s.machine_size->>'effective' end, 'unknown') as eff_size,
        (sc.pattern is null or s.id::text ilike sc.pattern escape '\'
          or coalesce(s.provider_sandbox_id,'') ilike sc.pattern escape '\'
          or ('Sandbox ' || s.id::text) ilike sc.pattern escape '\') as m_search
      from public.sandboxes s
      cross join search_cfg sc
      where exists (select 1 from viewer_member)
        and s.org_id = target_org
        and not exists (select 1 from public.orchestrators o where o.sandbox_id = s.id)
        and not exists (select 1 from public.durable_agent_sandboxes d where d.sandbox_id = s.id)
    ) b
  ),
  filtered as (
    select m.* from matched m
    where m.in_universe and m.m_search and m.m_status and m.m_provider and m.m_harness and m.m_model and m.m_owner and m.m_size
  )
  select jsonb_build_object(
    'inventoryTotal', (select count(*)::int from matched where is_live_inventory),
    'total', (select count(*)::int from filtered),
    'counts', jsonb_build_object(
      'all', (select count(*)::int from filtered),
      'active', (select count(*)::int from filtered f where f.proj_status in ('starting','ready','running','stopping') or (working_ids is not null and f.id = any(working_ids))),
      'need', (select count(*)::int from filtered f where waiting_ids is not null and f.id = any(waiting_ids)),
      'stopped', (select count(*)::int from filtered f where f.proj_status = 'stopped' and (working_ids is null or not (f.id = any(working_ids)))),
      'failed', (select count(*)::int from filtered f where f.proj_status = 'failed')
    ),
    'facets', jsonb_build_object(
      'status', coalesce((select jsonb_object_agg(val, cnt) from (select proj_status as val, count(*) filter (where m_search and m_provider and m_harness and m_model and m_owner and m_size)::int as cnt from matched where in_universe or proj_status = 'deleted' group by proj_status) t), '{}'::jsonb),
      'provider', coalesce((select jsonb_object_agg(val, cnt) from (select provider as val, count(*) filter (where m_search and m_status and m_harness and m_model and m_owner and m_size)::int as cnt from matched where in_universe group by provider) t), '{}'::jsonb),
      'harness', coalesce((select jsonb_object_agg(val, cnt) from (select harness as val, count(*) filter (where m_search and m_status and m_provider and m_model and m_owner and m_size)::int as cnt from matched where in_universe group by harness) t), '{}'::jsonb),
      'model', coalesce((select jsonb_object_agg(val, cnt) from (select model as val, count(*) filter (where m_search and m_status and m_provider and m_harness and m_owner and m_size)::int as cnt from matched where in_universe group by model) t), '{}'::jsonb),
      'owner', coalesce((select jsonb_object_agg(val, cnt) from (select owner_id as val, count(*) filter (where m_search and m_status and m_provider and m_harness and m_model and m_size)::int as cnt from matched where in_universe group by owner_id) t), '{}'::jsonb),
      'size', coalesce((select jsonb_object_agg(val, cnt) from (select eff_size as val, count(*) filter (where m_search and m_status and m_provider and m_harness and m_model and m_owner)::int as cnt from matched where in_universe group by eff_size) t), '{}'::jsonb)
    )
  );
$$;

commit;

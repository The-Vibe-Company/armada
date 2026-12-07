begin;

create index jobs_docker_launch_pending_sandbox_idx on public.jobs (sandbox_id)
  where kind = 'launch' and outcome ? 'docker_actor_epoch' and outcome->>'docker_receipt' is null;

create index sandboxes_org_created_id_idx on public.sandboxes (org_id, created_at desc, id);
create index sandboxes_org_created_id_live_idx on public.sandboxes (org_id, created_at desc, id)
  where status <> 'deleted';
create index sandboxes_active_credential_model_idx on public.sandboxes (credential_id, model)
  where deleted_at is null and credential_id is not null;
create index sandboxes_org_docker_host_live_idx on public.sandboxes (org_id, docker_host_id)
  where provider = 'docker' and status <> 'deleted';
create index runtime_commands_open_or_accepted_idx on public.runtime_commands (sandbox_id, epoch, sequence desc)
  where result_enc is null or accepted_prompt_id is not null;
create index account_turn_queue_active_sandbox_idx on public.account_turn_queue (sandbox_id)
  where state in ('queued', 'dispatching');
create index docker_hosts_org_id_idx on public.docker_hosts (org_id);
create index docker_snapshots_org_created_idx on public.docker_snapshots (org_id, created_at desc);
create index mcp_connections_org_id_idx on public.mcp_connections (org_id);
create index account_credit_requests_org_borrower_status_idx on public.account_credit_requests (org_id, borrower_id, status);
create index account_agent_reservations_account_id_idx on public.account_agent_reservations (account_id);
create index sandbox_launch_stages_stage_at_idx on public.sandbox_launch_stages (stage, at);

create or replace function public.project_sandbox_status(
  sandbox_id uuid, org_id uuid, generation bigint, stored_status public.sandbox_status
) returns public.sandbox_status
language sql stable set search_path=public,pg_temp as $$
  select case when stored_status in ('ready','running') then coalesce(
    (select case setup.state
       when 'queued' then 'starting'::public.sandbox_status
       when 'leased' then 'starting'::public.sandbox_status
       when 'failed' then 'failed'::public.sandbox_status
     end
     from public.jobs setup
     where setup.idem_key=format('["internal","%s","launch_initial_turn","%s",%s,"%s"]',
       $2,$1,$3,$1)),
    (case when exists(
      select 1 from public.jobs j
      where j.sandbox_id = $1 and j.kind = 'launch'
        and j.outcome ? 'docker_actor_epoch' and j.outcome->>'docker_receipt' is null
    ) then 'starting'::public.sandbox_status end),
    stored_status)
  else stored_status end
$$;

-- The inventory exposes safe metadata to current members, including for legacy
-- private sandboxes. Only the current owner or admin gets interior fields.
create function public.sandbox_list_metadata_scoped(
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
revoke all on function public.sandbox_list_metadata_scoped(uuid,boolean,text[],uuid,integer) from public,anon;
grant execute on function public.sandbox_list_metadata_scoped(uuid,boolean,text[],uuid,integer) to authenticated;

-- A self-query in members_select would recurse. This helper can only read
-- memberships for the current authenticated subject.
create function public.viewer_org_ids()
returns setof uuid
language sql stable security definer set search_path=public,pg_temp as $$
  select m.org_id from public.members m where m.user_id=(select auth.uid())
$$;
revoke all on function public.viewer_org_ids() from public,anon;
grant execute on function public.viewer_org_ids() to authenticated;

alter policy members_select on public.members using (
  user_id = (select auth.uid()) or org_id in (select public.viewer_org_ids())
);

alter policy sandboxes_select on public.sandboxes using (
  (owner_id = (select auth.uid()) and org_id in (select public.viewer_org_ids()))
  or org_id in (
    select m.org_id from public.members m where m.user_id = (select auth.uid()) and m.role = 'admin'
  )
);

alter policy github_connections_select on public.github_connections using (user_id = (select auth.uid()));

alter policy docker_snapshots_read on public.docker_snapshots using (
  org_id in (select public.viewer_org_ids()) and (visibility = 'org' or owner_id = (select auth.uid()))
);

alter policy readable_variables_read on public.readable_variables using (
  org_id in (select public.viewer_org_ids()) and (scope = 'org' or owner_id = (select auth.uid()))
);

alter policy application_secrets_read on public.application_secrets using (
  org_id in (select public.viewer_org_ids()) and (scope = 'org' or owner_id = (select auth.uid()))
);

alter policy launch_templates_read on public.launch_templates using (
  org_id in (select public.viewer_org_ids()) and (scope = 'org' or owner_id = (select auth.uid()))
);

alter policy routines_read on public.routines using (
  org_id in (select public.viewer_org_ids()) and (scope = 'org' or owner_id = (select auth.uid()))
);

alter policy mcp_connections_select on public.mcp_connections using (
  org_id in (select public.viewer_org_ids()) and (scope = 'org' or owner_id = (select auth.uid()))
);

commit;

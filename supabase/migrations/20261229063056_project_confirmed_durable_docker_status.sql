begin;

-- Project confirmed current durable Docker launches as ready/running while keeping
-- ordinary pending launches, unconfirmed or stale durable launches, and competing
-- launch candidates blocked on the sparse partial jobs index.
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
        and not coalesce(
          j.org_id = $2 and j.generation = $3 and j.state = 'done'
          and jsonb_typeof(j.outcome) = 'object'
          and jsonb_typeof(j.outcome->'docker_actor_epoch') = 'string'
          and jsonb_typeof(j.outcome->'docker_issuer_fence') = 'string'
          and exists (
            select 1
            from public.sandboxes s
            join public.durable_agent_sandboxes d on d.sandbox_id = s.id and d.org_id = s.org_id
            join public.durable_agents a on a.id = d.actor_id and a.org_id = d.org_id and a.owner_id = s.owner_id
            where s.id = $1 and s.org_id = $2 and s.lifecycle_generation = $3 and s.status = stored_status
              and s.stopped_at is null and s.stop_requested_at is null and s.deleted_at is null
              and s.expires_at > now() and s.visibility = 'private' and s.access_owner_id = s.owner_id
              and s.credential_id is null and s.credential_version is null
              and s.application_secret_tainted and s.repository_dir is null
              and j.request_owner_id = s.owner_id
              and j.idem_key = format(
                '["request","%s","launch","%s",%s]',
                s.org_id, s.owner_id, to_json(format('["docker-durable","%s",%s]', a.id, d.generation))
              )
              and d.generation > 0 and a.provider = s.provider::text
              and a.docker_host_id = s.docker_host_id and a.docker_installation_id = s.docker_installation_id
              and a.active_sandbox_id = s.id and a.generation = d.generation
              and a.status in ('waking', 'running', 'draining')
              and exists (
                select 1 from public.members om
                join public.mcp_actor_epochs oe on oe.org_id = om.org_id and oe.user_id = om.user_id
                where om.org_id = s.org_id and om.user_id = s.owner_id
                  and oe.epoch::text = j.outcome->>'docker_actor_epoch'
                offset 0
              )
              and exists (
                select 1 from public.docker_hosts h
                join public.members hm on hm.org_id = h.org_id and hm.user_id = h.owner_id
                join public.mcp_actor_epochs ie on ie.org_id = h.org_id and ie.user_id = h.owner_id
                where h.id = s.docker_host_id and h.org_id = s.org_id and h.installation_id = s.docker_installation_id
                  and h.hash is not null and h.registration_hash is null and h.revoked_at is null
                  and h.supports_durable_volume
                  and j.outcome->>'docker_issuer_fence' = h.owner_id::text || ':' || ie.epoch::text
                offset 0
              )
              and exists (
                select 1 from public.docker_machine_bindings b
                join public.docker_host_jobs c on c.request_id = b.daemon_generation and c.host_id = b.host_id
                  and c.bound_sandbox_id = b.sandbox_id and c.bound_actor_id = s.owner_id
                  and c.bound_operation = 'create'
                join public.runtime_enrolments r on r.sandbox_id = b.sandbox_id
                  and r.lifecycle_generation = b.machine_generation
                where b.sandbox_id = s.id and b.machine_generation = s.lifecycle_generation
                  and b.host_id = s.docker_host_id and b.installation_id = s.docker_installation_id
                  and b.daemon_generation = s.docker_generation
                  and not exists (
                    select 1 from public.docker_machine_bindings newer
                    where newer.sandbox_id = b.sandbox_id and newer.machine_generation > b.machine_generation
                  )
                  and c.bound_actor_epoch::text = j.outcome->>'docker_actor_epoch'
                  and c.outcome = 'completed' and c.cancelled_at is null
                  and c.result_machine_id ~ '^[0-9a-f]{64}$'
                  and r.runtime_hash is not null and r.enrolment_hash is null
                  and r.epoch > 0 and r.runtime_protocol_version > 0
                  and r.docker_issuer_fence = j.outcome->>'docker_issuer_fence'
                offset 0
              )
              and exists (
                select 1 from public.sandbox_transitions t
                where t.sandbox_id = s.id and t.generation = s.lifecycle_generation
                  and t.from_status = 'starting' and t.to_status = 'ready'
                  and t.actor = 'runtime_enrolment' and t.code = 'runtime_enrolled'
                offset 0
              )
              and not exists (
                select 1 from public.jobs st
                where st.sandbox_id = s.id and st.generation = s.lifecycle_generation
                  and st.kind = 'stop' and st.state in ('queued', 'leased')
                offset 0
              )
            offset 0
          ),
          false
        )
    ) then 'starting'::public.sandbox_status end),
    stored_status)
  else stored_status end
$$;

commit;

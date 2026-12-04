begin;
alter type public.credential_kind add value if not exists 'zai';
commit;

begin;
alter table public.account_quota drop constraint account_quota_source_check,
  add constraint account_quota_source_check
  check (source in ('claude_rate_limit', 'claude_usage_report', 'codex_rate_limits', 'antigravity_quota', 'zai_quota'));

alter table public.credentials drop constraint credentials_nonmodel_default_chk,
  add constraint credentials_nonmodel_default_chk
  check (not is_default or kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity','zai'));

drop index public.credentials_harness_default;
create unique index credentials_harness_default on public.credentials(scope, owner_id,
  (case when kind in ('claude_oauth','anthropic') then 'claude' when kind = 'opencode' then 'opencode'
    when kind = 'morph' then 'morph' when kind = 'antigravity' then 'antigravity'
    when kind = 'zai' then 'zai' else 'codex' end))
where is_default and kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity','zai');

create or replace function public.guard_credential_scope_move()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.scope is distinct from old.scope or new.owner_id is distinct from old.owner_id)
    and not (old.kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity','zai')
      and ((old.scope = 'user' and new.scope = 'org'
          and coalesce(current_setting('armada.share_model_account', true), '') = 'on'
          and current_user is not distinct from (select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
            where oid = 'public.share_model_account(uuid,uuid,uuid)'::pg_catalog.regprocedure))
        or (old.scope = 'org' and new.scope = 'user'
          and coalesce(current_setting('armada.make_model_account_private', true), '') = 'on'
          and current_user is not distinct from (select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
            where oid = 'public.make_model_account_private(uuid,uuid,uuid)'::pg_catalog.regprocedure)))) then
    raise exception 'credential scope may change only through the protected transaction' using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.share_model_account(p_actor uuid, p_account uuid, p_org uuid)
returns uuid language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(least(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform pg_advisory_xact_lock(greatest(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform 1 from public.members where org_id = p_org and user_id = p_actor and role = 'admin' for share;
  if not found then raise exception 'Only an organization admin can share an account there.' using errcode = '42501'; end if;
  perform 1 from public.credentials
  where id = p_account and scope = 'user' and owner_id = p_actor and status <> 'deleted'
    and kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity','zai') for update;
  if not found then raise exception 'No such personal model account.' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.sandboxes s
    where s.credential_id = p_account and s.deleted_at is null and s.stopped_at is null and s.org_id <> p_org
      and (s.status in ('starting', 'running') or s.activity_lease_id is not null
        or (s.task_prompt_id is not null and not exists (
          select 1 from public.runtime_idle_turns t where t.sandbox_id = s.id and t.prompt_id = s.task_prompt_id and t.settled)))
  ) or exists (
    select 1 from public.account_turn_queue q join public.sandboxes s on s.id = q.sandbox_id
    where q.account_id = p_account and s.org_id <> p_org and s.deleted_at is null and s.stopped_at is null
      and (q.state in ('queued', 'admitted', 'dispatching') or (q.state = 'failed' and q.dispatch_generation is not null))
  ) or exists (
    select 1 from public.account_agent_reservations r
    where r.account_id = p_account and not exists (select 1 from public.sandboxes s where s.id = r.sandbox_id and s.org_id = p_org)
  ) then
    raise exception 'A running agent outside the destination organization or a pending launch still uses this account.' using errcode = '55000';
  end if;
  perform pg_catalog.set_config('armada.share_model_account', 'on', true);
  update public.credentials set scope = 'org', owner_id = p_org, is_default = false where id = p_account;
  perform pg_catalog.set_config('armada.share_model_account', '', true);
  update public.agent_defaults
  set credential_id = case when credential_id = p_account then null else credential_id end,
      credential_ids = array_remove(credential_ids, p_account)
  where credential_id = p_account or p_account = any(credential_ids);
  return p_account;
end;
$$;
revoke all on function public.share_model_account(uuid, uuid, uuid) from public, anon, authenticated, service_role;

create or replace function public.make_model_account_private(p_actor uuid, p_account uuid, p_org uuid)
returns uuid language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(least(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform pg_advisory_xact_lock(greatest(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform 1 from public.members where org_id = p_org and user_id = p_actor and role = 'admin' for share;
  if not found then raise exception 'Only an organization admin can make an organization account private.' using errcode = '42501'; end if;
  perform 1 from public.credentials
  where id = p_account and scope = 'org' and owner_id = p_org and status <> 'deleted'
    and (created_by = p_actor or created_by is null)
    and kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity','zai') for update;
  if not found then raise exception 'No organization model account with you as its verified creator.' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.sandboxes s
    where s.credential_id = p_account and s.deleted_at is null and s.stopped_at is null and s.owner_id is distinct from p_actor
      and (s.status in ('starting', 'running') or s.activity_lease_id is not null
        or (s.task_prompt_id is not null and not exists (
          select 1 from public.runtime_idle_turns t where t.sandbox_id = s.id and t.prompt_id = s.task_prompt_id and t.settled)))
  ) or exists (
    select 1 from public.account_turn_queue q join public.sandboxes s on s.id = q.sandbox_id
    where q.account_id = p_account and s.owner_id is distinct from p_actor and s.deleted_at is null and s.stopped_at is null
      and (q.state in ('queued', 'admitted', 'dispatching') or (q.state = 'failed' and q.dispatch_generation is not null))
  ) or exists (
    select 1 from public.account_agent_reservations where account_id = p_account
  ) then
    raise exception 'Another member has a running agent or pending launch using this account.' using errcode = '55000';
  end if;
  perform pg_catalog.set_config('armada.make_model_account_private', 'on', true);
  update public.credentials
  set scope = 'user', owner_id = p_actor, is_default = false, created_by = coalesce(created_by, p_actor)
  where id = p_account;
  perform pg_catalog.set_config('armada.make_model_account_private', '', true);
  update public.agent_defaults
  set credential_id = case when credential_id = p_account then null else credential_id end,
      credential_ids = array_remove(credential_ids, p_account)
  where credential_id = p_account or p_account = any(credential_ids);
  return p_account;
end;
$$;
revoke all on function public.make_model_account_private(uuid, uuid, uuid) from public, anon, authenticated, service_role;
commit;

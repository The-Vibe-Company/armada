begin;

-- Allow multiple model accounts of the same kind at the destination and allow
-- org admins to privatize legacy org accounts whose creator is unknown.
create or replace function public.share_model_account(p_actor uuid, p_account uuid, p_org uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  -- Match both existing vault owner locks and order the two keys consistently.
  perform pg_advisory_xact_lock(least(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform pg_advisory_xact_lock(greatest(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));

  perform 1 from public.members
  where org_id = p_org and user_id = p_actor and role = 'admin' for share;
  if not found then
    raise exception 'Only an organization admin can share an account there.' using errcode = '42501';
  end if;

  perform 1 from public.credentials
  where id = p_account and scope = 'user' and owner_id = p_actor and status <> 'deleted'
    and kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity')
  for update;
  if not found then
    raise exception 'No such personal model account.' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from public.sandboxes
    where credential_id = p_account and deleted_at is null and org_id <> p_org
  ) or exists (
    select 1 from public.account_agent_reservations r
    where r.account_id = p_account and not exists (
      select 1 from public.sandboxes s where s.id = r.sandbox_id and s.org_id = p_org
    )
  ) then
    raise exception 'An agent outside the destination organization or a pending launch still uses this account.'
      using errcode = '55000';
  end if;

  perform pg_catalog.set_config('armada.share_model_account', 'on', true);
  update public.credentials
  set scope = 'org', owner_id = p_org, is_default = false
  where id = p_account;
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
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  -- Use the same lock order as sharing and the existing vault writes.
  perform pg_advisory_xact_lock(least(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));
  perform pg_advisory_xact_lock(greatest(hashtextextended(p_actor::text, 0), hashtextextended(p_org::text, 0)));

  perform 1 from public.members
  where org_id = p_org and user_id = p_actor and role = 'admin' for share;
  if not found then
    raise exception 'Only an organization admin can make an organization account private.' using errcode = '42501';
  end if;

  perform 1 from public.credentials
  where id = p_account and scope = 'org' and owner_id = p_org and status <> 'deleted'
    and (created_by = p_actor or created_by is null)
    and kind in ('claude_oauth','anthropic','openai','codex_auth','opencode','morph','antigravity')
  for update;
  if not found then
    raise exception 'No organization model account with you as its verified creator.' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from public.sandboxes
    where credential_id = p_account and deleted_at is null and owner_id is distinct from p_actor
  ) or exists (
    select 1 from public.account_agent_reservations where account_id = p_account
  ) then
    raise exception 'Another sandbox owner or a pending launch still uses this account.' using errcode = '55000';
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

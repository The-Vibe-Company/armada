-- One shared limit per billing account or template, independent of credential and template revisions.
create table public.account_api_budgets (
  id uuid primary key default gen_random_uuid(),
  account_id uuid unique references public.credentials(id) on delete cascade,
  template_id uuid unique references public.launch_templates(id) on delete cascade,
  cap_usd numeric not null check (cap_usd >= 0 and cap_usd < 1e15 and scale(cap_usd) <= 18),
  frequency text not null check (frequency in ('never','once','daily','weekly','monthly')),
  reset_anchor timestamptz(3),
  check (num_nonnulls(account_id, template_id) = 1),
  check ((frequency = 'never') = (reset_anchor is null)),
  check (reset_anchor is null or isfinite(reset_anchor))
);
alter table public.account_api_budgets enable row level security;
revoke all on public.account_api_budgets from public, anon, authenticated, service_role;

-- The existing monthly totals remain available during rollout. The original turn key
-- already deduplicates all model shares, replays and price corrections.
alter table public.account_spend_turns
  add column completed_at timestamptz,
  add column recorded_at timestamptz not null default now();
create index account_spend_turns_period on public.account_spend_turns(account_id, completed_at);
create index template_launch_requests_spend on public.template_launch_requests(template_id, sandbox_id);

create function public.api_budget_usage(
  p_account_id uuid, p_template_id uuid, p_start timestamptz, p_end timestamptz
) returns table (spent_usd numeric, unpriced_turns bigint, approximate_turns bigint)
language sql stable set search_path = '' as $$
  with scoped as (
    select s.* from public.account_spend_turns s
    where p_template_id is null and s.account_id = p_account_id
    union all
    select s.* from public.template_launch_requests r
      join public.account_spend_turns s on s.sandbox_id = r.sandbox_id
    where p_account_id is null and r.template_id = p_template_id and s.account_id is not null
  )
  select coalesce(sum(s.usd), 0), count(*) filter (where s.unpriced),
         count(*) filter (where s.completed_at is null)
  from scoped s
  where (s.completed_at >= coalesce(p_start, '-infinity'::timestamptz)
     and s.completed_at < coalesce(p_end, 'infinity'::timestamptz))
  -- For pre-migration turns we only know the UTC month and that they had already
  -- completed at migration. Count the full possible amount until the first reset.
     or (s.completed_at is null
         and (p_end is null or (s.period_start::timestamp at time zone 'UTC') < p_end)
         and (p_start is null or (s.recorded_at >= p_start
           and ((s.period_start + interval '1 month') at time zone 'UTC') > p_start)));
$$;
revoke all on function public.api_budget_usage(uuid,uuid,timestamptz,timestamptz)
  from public, anon, authenticated, service_role;

-- Called by the quote publisher while it holds the sandbox row lock, inside
-- the transaction that saves the quotes. Only changed prompts are supplied.
create or replace function public.publish_account_spend(p_sandbox_id uuid, p_turns jsonb)
returns void
language sql
set search_path = ''
as $$
  -- Admission takes the same locks in ID order, then reads spend in a fresh statement.
  select b.id from public.account_api_budgets b
  where b.account_id in (select t.account_id from jsonb_to_recordset(p_turns) as t(account_id uuid))
     or b.template_id = (select r.template_id from public.template_launch_requests r where r.sandbox_id = p_sandbox_id)
  order by b.id for update;

  with incoming as (
    select t.prompt_id, t.completed_at,
      date_trunc('month', t.completed_at at time zone 'UTC')::date as period_start,
      t.account_id, t.usd, t.unpriced
    from jsonb_to_recordset(p_turns)
      as t(prompt_id text, completed_at timestamptz, account_id uuid, usd numeric, unpriced boolean)
  ), changes as (
    select i.prompt_id, coalesce(old.period_start, i.period_start) as period_start,
      case when old.period_start is null or
        (old.period_start = i.period_start and (old.account_id is null or old.account_id = i.account_id))
        then i.completed_at end as completed_at,
      coalesce(old.account_id, i.account_id) as account_id,
      case when i.account_id is not null and (old.account_id is null or old.account_id = i.account_id)
        then i.usd else coalesce(old.usd, 0) end as usd,
      case when i.account_id is not null and (old.account_id is null or old.account_id = i.account_id)
        then i.unpriced else coalesce(old.unpriced, false) end as unpriced,
      coalesce(old.usd, 0) as old_usd,
      coalesce(old.unpriced, false) as old_unpriced
    from incoming i left join public.account_spend_turns old
      on old.sandbox_id = p_sandbox_id and old.prompt_id = i.prompt_id
    where coalesce(old.period_start, i.period_start) is not null
  ), recorded as (
    insert into public.account_spend_turns(sandbox_id, prompt_id, period_start, completed_at, account_id, usd, unpriced)
    select p_sandbox_id, prompt_id, period_start, completed_at, account_id, usd, unpriced from changes
    on conflict (sandbox_id, prompt_id) do update
      set account_id = excluded.account_id, usd = excluded.usd, unpriced = excluded.unpriced,
          completed_at = coalesce(account_spend_turns.completed_at, excluded.completed_at)
    where (account_spend_turns.account_id, account_spend_turns.usd, account_spend_turns.unpriced)
      is distinct from (excluded.account_id, excluded.usd, excluded.unpriced)
       or (account_spend_turns.completed_at is null and excluded.completed_at is not null)
    returning prompt_id
  ), deltas as (
    select c.account_id, c.period_start, sum(c.usd - c.old_usd) as usd,
      sum(c.unpriced::int - c.old_unpriced::int)::int as unpriced_turns
    from changes c join recorded r using (prompt_id)
    where c.account_id is not null
    group by c.account_id, c.period_start
  )
  -- Delta rows can be negative after a correction, so insert zero rows first
  -- within the upsert and look up the delta for existing rows in the update.
  insert into public.account_spend(account_id, period_start, usd, unpriced_turns)
    select account_id, period_start, greatest(usd, 0), greatest(unpriced_turns, 0)
    from deltas order by account_id, period_start
  on conflict (account_id, period_start) do update set
    usd = account_spend.usd + (
      select d.usd from deltas d where d.account_id = excluded.account_id and d.period_start = excluded.period_start),
    unpriced_turns = account_spend.unpriced_turns + (
      select d.unpriced_turns from deltas d where d.account_id = excluded.account_id and d.period_start = excluded.period_start);
$$;

revoke all on function public.publish_account_spend(uuid, jsonb) from public, anon, authenticated, service_role;

alter table public.durable_agents
  add column org_subscription_access boolean not null default false,
  add column model_account_ids uuid[] not null default '{}';

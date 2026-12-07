create table public.durable_agents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  owner_id uuid not null references auth.users(id),
  external_ref text not null,
  golden_id uuid references public.goldens(id),
  template_id uuid references public.launch_templates(id),
  template_revision integer,
  provider text not null check (provider = 'modal'),
  entrypoint jsonb not null check (
    jsonb_typeof(entrypoint) = 'array'
    and not jsonb_path_exists(entrypoint, 'strict $[*] ? (@.type() != "string")')
  ),
  state_dir text not null default '/var/lib/armada-state',
  volume_name text not null unique,
  allowed_child_templates uuid[] not null default '{}',
  status text not null default 'sleeping'
    check (status in ('sleeping', 'waking', 'running', 'draining', 'error', 'archived')),
  active_sandbox_id uuid references public.sandboxes(id) on delete set null,
  generation integer not null default 0,
  idle_timeout_seconds integer not null default 45,
  actor_token_hash text not null,
  last_event_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint durable_agents_actor_token_hash_chk check (actor_token_hash ~ '^[0-9a-f]{64}$'),
  unique (org_id, external_ref),
  unique (id, org_id)
);

create table public.durable_agent_events (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  idempotency_key text not null,
  event_type text not null,
  payload_enc bytea not null,
  status text not null default 'queued' check (status in ('queued', 'dispatched', 'acked', 'failed')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  dispatched_at timestamptz,
  acked_at timestamptz,
  unique (actor_id, idempotency_key),
  foreign key (actor_id, org_id) references public.durable_agents(id, org_id) on delete cascade
);

create table public.durable_agent_alarms (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  alarm_key text not null,
  wake_at timestamptz not null,
  payload_enc bytea,
  status text not null default 'scheduled' check (status in ('scheduled', 'fired', 'canceled')),
  created_at timestamptz not null default now(),
  fired_at timestamptz,
  unique (actor_id, alarm_key),
  foreign key (actor_id, org_id) references public.durable_agents(id, org_id) on delete cascade
);

alter table public.durable_agents enable row level security;
alter table public.durable_agent_events enable row level security;
alter table public.durable_agent_alarms enable row level security;

create policy durable_agents_select on public.durable_agents
for select to authenticated
using (public.is_org_member(org_id));

create policy durable_agents_update on public.durable_agents
for update to authenticated
using (
  (owner_id = auth.uid() and public.is_org_member(org_id))
  or public.is_org_admin(org_id)
)
with check (
  (owner_id = auth.uid() and public.is_org_member(org_id))
  or public.is_org_admin(org_id)
);

revoke all on public.durable_agents, public.durable_agent_events, public.durable_agent_alarms
  from public, anon, authenticated;
grant all on public.durable_agents, public.durable_agent_events, public.durable_agent_alarms to service_role;

-- The service provisions agents, manages lifecycle state, and handles encrypted queue data.
grant select (
  id, org_id, owner_id, external_ref, golden_id, template_id, template_revision, provider,
  entrypoint, state_dir, volume_name, allowed_child_templates, status, active_sandbox_id,
  generation, idle_timeout_seconds, last_event_at, last_error, created_at, updated_at
) on public.durable_agents to authenticated;
grant update (external_ref, idle_timeout_seconds) on public.durable_agents to authenticated;

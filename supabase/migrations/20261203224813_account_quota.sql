create table if not exists public.account_quota (
  account_id uuid primary key,
  account_version integer not null check (account_version > 0),
  source text not null check (source in ('claude_rate_limit', 'claude_usage_report', 'codex_rate_limits', 'antigravity_quota')),
  observed_at timestamptz not null,
  event_at bigint not null,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.account_quota enable row level security;

revoke all on public.account_quota from public, anon, authenticated, service_role;

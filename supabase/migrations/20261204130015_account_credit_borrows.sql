alter table public.credentials add column if not exists share_quota_with_org boolean not null default true;

create table if not exists public.account_credit_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  account_id uuid not null references public.credentials(id) on delete cascade,
  account_version integer not null check (account_version > 0),
  lender_id uuid not null references auth.users(id) on delete cascade,
  borrower_id uuid not null references auth.users(id) on delete cascade,
  window_id text not null default 'seven_day' check (window_id in ('five_hour', 'seven_day', 'primary', 'secondary')),
  requested_percent numeric(5,2) not null check (requested_percent > 0 and requested_percent <= 100),
  granted_percent numeric(5,2) check (granted_percent is null or (granted_percent > 0 and granted_percent <= 100)),
  baseline_used_percent numeric(5,2),
  used_percent numeric(5,2) not null default 0 check (used_percent >= 0),
  last_observed_used_percent numeric(5,2),
  last_attributed_at timestamptz,
  note text check (note is null or char_length(note) <= 300),
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'exhausted', 'revoked', 'expired')),
  mail_delivery text not null default 'not_configured' check (mail_delivery in ('not_configured', 'pending', 'sent', 'failed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  revoked_at timestamptz,
  updated_at timestamptz not null default now(),
  check (lender_id <> borrower_id)
);

create unique index if not exists account_credit_requests_one_pending_idx on public.account_credit_requests(org_id, account_id, borrower_id) where status = 'pending';
create unique index if not exists account_credit_requests_one_approved_idx on public.account_credit_requests(org_id, account_id, borrower_id) where status = 'approved';
create index if not exists account_credit_requests_account_status_idx on public.account_credit_requests(account_id, status);
create index if not exists account_credit_requests_org_lender_idx on public.account_credit_requests(org_id, lender_id, status);

alter table public.account_credit_requests enable row level security;
revoke all on public.account_credit_requests from public, anon, authenticated, service_role;

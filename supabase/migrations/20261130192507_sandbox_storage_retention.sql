alter table public.sandboxes
  add column if not exists events_pruned_at timestamptz;

create index if not exists sandboxes_events_retention_idx
  on public.sandboxes (stopped_at, deleted_at)
  where events_pruned_at is null and status in ('stopped', 'failed', 'deleted');

create index if not exists jobs_completed_created_at_idx
  on public.jobs (created_at)
  where state in ('done', 'failed');

grant delete on public.event_log to service_role;

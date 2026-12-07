alter table public.sandboxes
  add column idle_stop_seconds integer
  check (idle_stop_seconds is null or (idle_stop_seconds >= 0 and idle_stop_seconds <= 86400));

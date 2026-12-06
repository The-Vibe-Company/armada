-- Lifecycle lookups also read completed and failed jobs across operations.
create index docker_host_jobs_bound_sandbox
  on public.docker_host_jobs (bound_sandbox_id)
  where bound_sandbox_id is not null;

-- Host-scoped history lookups can seek by sandbox and scan positions in order.
create index docker_host_jobs_host_bound_sandbox_position
  on public.docker_host_jobs (host_id, bound_sandbox_id, position)
  where bound_sandbox_id is not null;

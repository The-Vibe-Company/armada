-- Keep Docker startup evidence with the generation that actually failed.
alter table public.sandbox_transitions add column docker_startup_diagnostic jsonb;
grant update (docker_startup_diagnostic) on public.sandbox_transitions to service_role;

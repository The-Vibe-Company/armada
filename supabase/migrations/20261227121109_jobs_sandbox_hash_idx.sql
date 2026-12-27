begin;

set local lock_timeout = '150ms';
set local statement_timeout = '500ms';

create index jobs_sandbox_hash_idx
  on public.jobs using hash (sandbox_id)
  where sandbox_id is not null;

commit;

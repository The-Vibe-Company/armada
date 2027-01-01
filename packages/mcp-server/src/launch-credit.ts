import type { Sql } from "@armada/core/server";

const ownedAccount = `c.id=s.credential_id and c.version=s.credential_version
    and c.status='active' and (c.expires_at is null or c.expires_at>clock_timestamp())
    and ((c.scope='org' and c.owner_id=s.org_id) or (c.scope='user' and c.owner_id=s.owner_id))`;
const selectedAccount = `select 1 from public.credentials c where ${ownedAccount}`;
export const ownedLaunchAccount = `exists(${selectedAccount})`;
export const lockOwnedLaunchAccount = `exists(${selectedAccount} for share of c nowait)`;

// Sharing can change scope and principal during planning. Check current ownership
// with ownedAccount under lock and at consumption, independently of the launch identity.
export const launchAccountBinding = `(select jsonb_build_object(
    'job',j.id,'generation',j.generation::text,'machine',s.provider_sandbox_id,'allocation',s.docker_generation,
    'owner',s.owner_id,'org',s.org_id,'kind',a.kind,
    'account',s.credential_id,'version',s.credential_version,'model',s.model,'harness',s.harness)
  from public.jobs j left join public.credentials a on a.id=s.credential_id
  where j.sandbox_id=s.id and j.generation=s.lifecycle_generation
    and j.kind='launch' and s.credential_id is not null)`;

// WARNING: Keep the account lock in WHERE so the host or sandbox LockRows node cannot run before it.
export function launchAccountGuard(sandbox: string, account: string, binding: string) {
  return `and (with budget as materialized (
    select setting, set_config('lock_timeout',case when setting='0' or setting::int>750 then '750ms' else setting end,true)
    from pg_settings where name='lock_timeout'
  ), locked_account as materialized (
    select budget.setting from budget cross join public.sandboxes s join public.credentials c on ${ownedAccount}
    where s.id=${sandbox} and c.id=${account} and ${launchAccountBinding}=${binding}::jsonb
    for share of c
  ) select set_config('lock_timeout',setting,true) from locked_account) is not null`;
}

export async function dockerPickupAllowed(tx: Sql, sandboxId: string) {
  const { rows } = await tx.query(
    `select 1 from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation
      where s.id=$1 and j.kind='launch' and j.outcome ? 'docker_actor_epoch' and not ${ownedLaunchAccount}`,
    [sandboxId],
  );
  return !rows.length;
}

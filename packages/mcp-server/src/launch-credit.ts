import type { Sql } from "@armada/core/server";

const ownedAccount = `
  select 1 from public.credentials c where c.id=s.credential_id and c.version=s.credential_version
    and c.status='active' and (c.expires_at is null or c.expires_at>clock_timestamp())
    and ((c.scope='org' and c.owner_id=s.org_id) or (c.scope='user' and c.owner_id=s.owner_id))`;
export const ownedLaunchAccount = `exists(${ownedAccount})`;
export const lockOwnedLaunchAccount = `exists(${ownedAccount} for share of c nowait)`;

export async function dockerPickupAllowed(tx: Sql, sandboxId: string) {
  const { rows } = await tx.query(
    `select 1 from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation
      where s.id=$1 and j.kind='launch' and j.outcome ? 'docker_actor_epoch' and not ${ownedLaunchAccount}`,
    [sandboxId],
  );
  return !rows.length;
}

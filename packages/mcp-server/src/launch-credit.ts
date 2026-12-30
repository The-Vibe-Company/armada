import { type CredentialKind, HARNESS_KINDS, type Harness, type Sql, VaultError } from "@armada/core/server";
import { activeBorrowGrantSql, assertActiveBorrowAllowance } from "./account-borrows.ts";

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
  return !rows.length || borrowedLaunchAllowed(tx, sandboxId);
}

// WARNING: A later approval must not revive a launch after revocation.
export async function borrowedLaunchAllowed(tx: Sql, sandboxId: string, reserveTurn = false) {
  const {
    rows: [account],
  } = await tx.query<{
    id: string;
    version: number;
    org_id: string;
    owner_id: string;
    name: string;
    harness: Harness;
    kind: CredentialKind;
    payload: unknown;
  }>(
    `select c.id,c.version,c.name,c.kind,s.harness,s.owner_id,s.org_id,q.payload
     from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.kind='launch'
       and j.generation=s.lifecycle_generation and j.org_id=s.org_id and j.request_owner_id=s.owner_id
     join public.credentials c on c.id=s.credential_id and c.version=s.credential_version
     join public.members borrower on borrower.org_id=s.org_id and borrower.user_id=s.owner_id
     join public.members lender on lender.org_id=s.org_id and lender.user_id=c.owner_id
     join public.account_credit_requests g on g.account_id=c.id and g.account_version=c.version
       and g.org_id=s.org_id and g.borrower_id=s.owner_id and g.lender_id=c.owner_id
       and g.status='approved' and g.id::text=j.outcome->>'credit_request_id'
     left join public.account_quota q on q.account_id=c.id and q.account_version=c.version
     where s.id=$1 and j.state in ('queued','leased') and j.attempts<=j.max_attempts
       and not exists(select 1 from public.jobs other where other.sandbox_id=s.id and other.kind='launch'
         and other.generation=j.generation and other.id<>j.id)
       and (j.state='queued' or j.lease_until>clock_timestamp()) and j.deadline_at>clock_timestamp()
       and s.expires_at>clock_timestamp() and s.stop_requested_at is null and s.deleted_at is null
       and c.status='active' and c.kind<>'codex_auth' and (c.expires_at is null or c.expires_at>clock_timestamp())
       and not exists(select 1 from public.account_exhaustion e where e.account_id=c.id and e.account_version=c.version
         and e.resets_at>clock_timestamp())
       and ${activeBorrowGrantSql("c", "s.owner_id", "s.org_id", "clock_timestamp()")}
     for ${reserveTurn ? "update" : "share"} of c nowait for share of borrower,lender,g nowait`,
    [sandboxId],
  );
  if (!account || !HARNESS_KINDS[account.harness].includes(account.kind)) return false;
  try {
    const { id, version, owner_id, org_id, name, payload } = account;
    await assertActiveBorrowAllowance(tx, id, version, owner_id, org_id, name, payload, Date.now());
    return true;
  } catch (error) {
    if (error instanceof VaultError) return false;
    throw error;
  }
}

import { type CredentialKind, HARNESS_CATALOG, type Sql, VaultError } from "@armada/core/server";
import { activeBorrowGrantSql, assertActiveBorrowAllowance } from "./account-borrows.ts";
import { admitAccountCapacity } from "./account-capacity.ts";
import type { Caller } from "./caller.ts";
import type { SandboxView } from "./data.ts";

/** Caller owns the transaction. Keep membership -> credential before sandbox/epoch locks; no runtime I/O here. */
export async function lockRuntimeAccount(
  tx: Sql,
  caller: Pick<Caller, "userId">,
  sandbox: Pick<SandboxView, "id" | "orgId" | "credentialId" | "credentialVersion" | "harness"> & {
    model?: string | null | undefined;
  },
  accountError: string,
  now: () => number = Date.now,
  allowBorrow = true,
) {
  const member = (
    await tx.query("select user_id from public.members where user_id=$1 and org_id=$2 for update", [
      caller.userId,
      sandbox.orgId,
    ])
  ).rows[0];
  if (!member) throw new VaultError("not_found", "Runtime membership was revoked.");
  const currentNow = now();
  const nowIso = new Date(currentNow).toISOString();
  const account = (
    await tx.query<{
      id: string;
      kind: CredentialKind;
      name: string;
      scope: string;
      owner_id: string;
      quota_payload: unknown;
    }>(
      `select c.id, c.kind, c.name, c.scope::text as scope, c.owner_id, q.payload as quota_payload
       from public.credentials c
       left join public.account_quota q on q.account_id=c.id and q.account_version=c.version
       where c.id=$1 and c.version=$2
         and c.status='active' and c.kind = any($5::public.credential_kind[])
         and (c.expires_at is null or c.expires_at>$6::timestamptz)
         and ((c.scope='user' and c.owner_id=$3) or (c.scope='org' and c.owner_id=$4)
           or ($7::boolean and ${activeBorrowGrantSql("c", "$3::uuid", "$4::uuid", "$6::timestamptz")}))
       for update of c`,
      [
        sandbox.credentialId,
        sandbox.credentialVersion,
        caller.userId,
        sandbox.orgId,
        [...HARNESS_CATALOG[sandbox.harness].credentialKinds],
        nowIso,
        allowBorrow,
      ],
    )
  ).rows[0];
  if (!account) throw new VaultError("not_found", accountError);
  if (account.scope === "user" && account.owner_id !== caller.userId) {
    await assertActiveBorrowAllowance(
      tx,
      account.id,
      sandbox.credentialVersion!,
      caller.userId,
      sandbox.orgId,
      account.name,
      account.quota_payload,
      currentNow,
    );
  }
  if (sandbox.credentialId)
    await admitAccountCapacity(tx, sandbox.credentialId, sandbox.id, sandbox.model ?? undefined);
  return account.kind;
}

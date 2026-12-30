import { createSqlVaultStore, type Sql } from "@armada/core/server";
import { createAccountBorrows } from "../src/account-borrows.ts";
import { recordAccountQuotaSnapshot } from "../src/account-quota.ts";

export async function approveLaunchCredit(
  sql: Sql,
  orgId: string,
  lender: string,
  borrower: string,
  id: string,
  version: number,
) {
  const api = createAccountBorrows({ sql, store: createSqlVaultStore(sql) });
  const observed = Date.now() - 60000;
  const resetsAt = new Date(observed + 86400000).toISOString();
  await recordAccountQuotaSnapshot(sql, {
    id,
    version,
    source: "claude_rate_limit",
    observedAt: new Date(observed).toISOString(),
    eventAt: observed,
    payload: { windows: [{ id: "seven_day", label: "7d", kind: "seven_day", usedPercent: 20, resetsAt }] },
  });
  const { request } = await api.createCreditRequest(
    { userId: borrower },
    {
      orgId,
      accountId: id,
      requestedPercent: 15,
      windowId: "seven_day",
    },
  );
  await api.decideCreditRequest({ userId: lender }, { requestId: request.id, decision: "approve" });
  return {
    grant: request.id,
    revoke: () => api.revokeCreditGrant({ userId: lender }, request.id),
    cap: () =>
      sql.query(
        "update public.account_quota set payload=jsonb_set(payload,'{windows,0,usedPercent}','35') where account_id=$1",
        [id],
      ),
  };
}

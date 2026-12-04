import { controlRouteKey as k, accountBorrowOperations as o } from "@armada/core/contract";
import { resolveOrg, VaultError } from "@armada/core/server";
import type { z } from "zod";
import { scopedOrg } from "./control-caller.ts";
import { type ControlRouteContext as Ctx, defineRoutes } from "./routes.ts";

type Svc = NonNullable<Ctx["options"]["accountBorrows"]>;
type Actor = { userId: string; allowedOrgId?: string };
function m<I extends z.ZodType, O extends z.ZodType>(
  op: { readonly input: { readonly body: I }; readonly output: O },
  fn: (s: Svc, a: Actor, i: z.output<I>, org: (r?: string) => Promise<string>) => Promise<unknown>,
) {
  return async ({ caller, body, options }: Ctx) => {
    if (!options.accountBorrows) throw new VaultError("unavailable", "Credit borrowing is unavailable.");
    const p = op.input.body.safeParse(body);
    if (!p.success) throw new VaultError("invalid", p.error.issues[0]?.message ?? "Invalid request.");
    const allowedOrgId = caller.via === "supabase" ? undefined : scopedOrg(caller, undefined);
    const actor = { userId: caller.userId, ...(allowedOrgId ? { allowedOrgId } : {}) };
    const org = async (r?: string) => (await resolveOrg(options.store, caller.userId, scopedOrg(caller, r))).id;
    return op.output.parse(await fn(options.accountBorrows, actor, p.data, org));
  };
}

export const accountBorrowRoutes = defineRoutes("account-borrows-control", {
  [k(o.listTeamSubscriptions.route)]: m(o.listTeamSubscriptions, async (s, a, i, g) =>
    s.listTeamSubscriptions(a, await g(i.org)),
  ),
  [k(o.setTeamVisibility.route)]: m(o.setTeamVisibility, (s, a, i) =>
    s.setTeamVisibility(a, i.accountId, i.shareQuotaWithOrg),
  ),
  [k(o.requestCreditBorrow.route)]: m(o.requestCreditBorrow, async (s, a, i, g) =>
    s.createCreditRequest(a, { ...i, orgId: await g(i.org) }),
  ),
  [k(o.listCreditBorrows.route)]: m(o.listCreditBorrows, async (s, a, i, g) =>
    s.listCreditRequests(a, await g(i.org), i),
  ),
  [k(o.decideCreditBorrow.route)]: m(o.decideCreditBorrow, (s, a, i) => s.decideCreditRequest(a, i)),
  [k(o.revokeCreditBorrow.route)]: m(o.revokeCreditBorrow, (s, a, i) => s.revokeCreditGrant(a, i.requestId)),
});

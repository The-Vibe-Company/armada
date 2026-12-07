import type { CreditBorrowStatus } from "@armada/core/account-borrows";
import { accountBorrowOperations } from "@armada/core/contract";
import { cache } from "react";
import {
  type BorrowLoadState,
  creditBorrowFailure,
  isUnsupportedBorrowRoute,
  parseCreditBorrows,
  parseTeamSubscriptions,
} from "@/lib/account-borrows";
import { type ArmadaApiOptions, ControlError, controlPost } from "@/lib/control";
import { mcpUrl } from "@/lib/env";
import { selectedOrganization } from "./selected-org";
import { requireViewer } from "./viewer";

export async function viewerBorrowControlOptions() {
  const [viewer, serverUrl] = [await requireViewer(), mcpUrl()];
  return serverUrl && viewer.token ? ({ serverUrl, token: viewer.token } satisfies ArmadaApiOptions) : null;
}

async function readBorrow<T>(
  path: string,
  feature: string,
  body: Record<string, unknown>,
  parse: (payload: unknown, orgId: string) => T | null,
) {
  const selected = await selectedOrganization();
  if (!selected) return { state: "no-org" } satisfies BorrowLoadState<T>;
  const options = await viewerBorrowControlOptions();
  if (!options) return { state: "not-configured" } satisfies BorrowLoadState<T>;
  try {
    const parsed = parse(await controlPost(options, path, { org: selected.org.id, ...body }, feature), selected.org.id);
    return (
      parsed
        ? { state: "ready", orgId: selected.org.id, ...parsed }
        : { state: "error", message: `The Armada server sent an unexpected ${feature} response.` }
    ) satisfies BorrowLoadState<T>;
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return (
      isUnsupportedBorrowRoute(error)
        ? { state: "unsupported" }
        : { state: "error", message: creditBorrowFailure(error) }
    ) satisfies BorrowLoadState<T>;
  }
}

const { listTeamSubscriptions, listCreditBorrows } = accountBorrowOperations;
export const loadTeamSubscriptions = cache(() =>
  readBorrow(listTeamSubscriptions.route.path, "team subscriptions", {}, parseTeamSubscriptions),
);
const readCreditBorrows = cache((role?: "incoming" | "outgoing" | "all", status?: CreditBorrowStatus) =>
  readBorrow(listCreditBorrows.route.path, "credit borrowing", { role, status }, parseCreditBorrows),
);
export const loadCreditBorrows = (options?: { role?: "incoming" | "outgoing" | "all"; status?: CreditBorrowStatus }) =>
  readCreditBorrows(options?.role, options?.status);

import { isHarness, isSandboxProvider } from "@armada/core";
import type { BudgetScope } from "@armada/core/accounts";
import { cache } from "react";
import { type AccountControl, createAccountControl } from "@/lib/account-control";
import { ControlError } from "@/lib/control";
import { mcpUrl } from "@/lib/env";
import { type AccountList, type AccountUsage, KIND_INFO, type ModelAccount } from "@/lib/model-accounts";
import { type ConnectionTestChoices, matchesConnectionTestSandbox } from "@/lib/model-connection-check";
import { createClient } from "@/lib/supabase/server";
import { selectedOrganization } from "./selected-org";
import { requireViewer } from "./viewer";

/** The account control client acting as the signed-in viewer, or null when no Armada server is configured. */
export async function viewerAccountControl(): Promise<AccountControl | null> {
  const viewer = await requireViewer();
  const url = mcpUrl();
  if (!url || !viewer.token) return null;
  return createAccountControl({ serverUrl: url, token: viewer.token });
}

export async function readApiBudgets(org: string, scope: BudgetScope) {
  const control = await viewerAccountControl();
  if (!control) return null;
  try {
    return await control.listApiBudgets(org, scope);
  } catch (error) {
    if (error instanceof ControlError) return null;
    throw error;
  }
}

export type { AccountList } from "@/lib/model-accounts";
export { launchAccounts } from "@/lib/model-accounts";

export const listSelectedAccounts = cache(async (): Promise<AccountList> => {
  const selected = await selectedOrganization();
  if (!selected) return { state: "no-org" };
  const control = await viewerAccountControl();
  if (!control) return { state: "not-configured" };
  try {
    const listedRead = control.list(selected.org.id);
    const modelsRead = Promise.allSettled([control.connectionModels(selected.org.id)]);
    const { accounts: listed, legacy, defaults } = await listedRead;
    if (legacy && listed.length === 0) return { state: "legacy" };
    const [modelResult] = await modelsRead;
    if (modelResult.status === "rejected") throw modelResult.reason;
    const models = modelResult.value;
    const accounts = listed.map((account) => {
      const declared = models.get(account.id);
      return declared ? { ...account, models: declared } : account;
    });
    return {
      state: "ready",
      orgId: selected.org.id,
      orgName: selected.org.name,
      accounts,
      ...(defaults ? { defaults } : {}),
    };
  } catch (error) {
    if (error instanceof ControlError) return { state: "error", message: error.message };
    throw error;
  }
});

/** A usage read is metadata: the page does not wait on it for long. */
const USAGE_TIMEOUT_MS = 5_000;

/**
 * The usage of each subscription account, read in parallel and bounded in time. API-key accounts are not asked:
 * they bill per token and have no allowance. A failed or slow read is an `error` report for that account only.
 */
export async function readAccountUsage(
  accounts: readonly ModelAccount[],
  getControl: () => Promise<Pick<AccountControl, "usage"> | null> = viewerAccountControl,
): Promise<Record<string, AccountUsage | null>> {
  const result: Record<string, AccountUsage | null> = {};
  for (const account of accounts) {
    if (account.status === "active" && account.quota !== undefined) {
      result[account.id] = account.quota;
    }
  }
  // #624 answers 404 for a revoked account: only active subscriptions are asked.
  const asked = accounts.filter(
    (account) =>
      KIND_INFO[account.kind].billing === "subscription" && account.status === "active" && account.quota === undefined,
  );
  if (asked.length === 0) return result;
  const control = await getControl();
  if (!control) return result;
  const failed = (account: ModelAccount): AccountUsage => ({
    accountId: account.id,
    version: account.version,
    status: "error",
    observedAt: null,
    windows: [],
    extraUsage: null,
    credits: [],
    hiddenWindows: 0,
    hiddenCredits: 0,
  });
  const entries = await Promise.all(
    asked.map(async (account) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<AccountUsage>((resolve) => {
        timer = setTimeout(() => resolve(failed(account)), USAGE_TIMEOUT_MS);
      });
      try {
        return [account.id, await Promise.race([control.usage(account.id), timeout])] as const;
      } catch (error) {
        if (error instanceof ControlError) return [account.id, failed(account)] as const;
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { ...result, ...Object.fromEntries(entries) };
}

/** Read recent eligible candidates per account/version under the viewer JWT. Submit rechecks binding. */
export async function readConnectionTestChoices(accounts: readonly ModelAccount[]): Promise<ConnectionTestChoices> {
  const [viewer, selected, supabase] = await Promise.all([requireViewer(), selectedOrganization(), createClient()]);
  if (!selected) return { state: "unavailable" };
  const eligible = accounts.filter(
    (account) =>
      account.status === "active" &&
      KIND_INFO[account.kind].billing === "api" &&
      (account.kind !== "opencode" || !!account.models?.length),
  );
  type Choice = Extract<ConnectionTestChoices, { state: "ready" }>["sandboxes"][number];
  const candidates = new Map(eligible.map(({ id, version }) => [id, { version, count: 0, choices: [] as Choice[] }]));
  const ids = [...candidates.keys()];
  const pageSize = 500;
  for (let start = 0; start < ids.length; start += 25) {
    let pending = ids.slice(start, start + 25);
    let cursor: { id: string; created_at: string } | undefined;
    while (pending.length > 0) {
      const versions = pending.map(
        (id) => `and(credential_id.eq.${id},credential_version.eq.${candidates.get(id)!.version})`,
      );
      let query = supabase
        .from("sandboxes")
        .select(
          "id,owner_id,org_id,provider,boat_runtime,status,stop_requested_at,credential_id,credential_version,harness,created_at",
        )
        .eq("owner_id", viewer.id)
        .eq("org_id", selected.org.id)
        .in("provider", ["modal", "boat"])
        .or("provider.eq.modal,boat_runtime.eq.true")
        .is("stop_requested_at", null)
        .in("credential_id", pending)
        .or(versions.join(","))
        .in("status", ["ready", "running"]);
      if (cursor) {
        query = query.or(
          `created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.gt.${cursor.id})`,
        );
      }
      const { data, error } = await query.order("created_at", { ascending: false }).order("id").limit(pageSize);
      if (error) return { state: "unavailable" };
      for (const row of data ?? []) {
        const accountId = row.credential_id;
        if (!accountId) continue;
        const account = candidates.get(accountId);
        if (!account || account.count >= 50 || row.credential_version !== account.version) continue;
        account.count++;
        if (
          isHarness(row.harness) &&
          isSandboxProvider(row.provider) &&
          matchesConnectionTestSandbox(row, {
            id: row.id,
            ownerId: viewer.id,
            orgId: selected.org.id,
            accountId,
            version: account.version,
          })
        ) {
          account.choices.push({
            id: row.id,
            accountId,
            version: account.version,
            provider: row.provider,
            harness: row.harness,
            createdAt: row.created_at,
          });
        }
      }
      if (!data || data.length < pageSize) break;
      cursor = data.at(-1);
      pending = pending.filter((id) => candidates.get(id)!.count < 50);
    }
  }
  return { state: "ready", sandboxes: [...candidates.values()].flatMap(({ choices }) => choices) };
}

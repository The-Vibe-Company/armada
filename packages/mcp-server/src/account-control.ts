import { VERSION } from "@armada/core";
import { accountOperations, controlRouteKey } from "@armada/core/contract";
import { VaultError } from "@armada/core/server";
import type { z } from "zod";
import { type ControlRouteContext, defineRoutes } from "./routes.ts";

const { readAccountStatus: status, logoutAccount: logout } = accountOperations;

function budgets({ caller, options }: ControlRouteContext) {
  if (caller.via !== "supabase")
    throw new VaultError("forbidden", "Use a personal login session to manage API budgets.");
  if (!options.accountBudgets) throw new VaultError("unavailable", "API budgets are unavailable.");
  return options.accountBudgets;
}

const { listApiBudgets, setApiBudget } = accountOperations;

export const accountRoutes = defineRoutes("account-control", {
  [controlRouteKey(listApiBudgets.route)]: async (ctx) => {
    const input = listApiBudgets.input.body.safeParse(ctx.body);
    if (!input.success) throw new VaultError("invalid", "Choose a budget scope and organization.");
    return listApiBudgets.output.parse(await budgets(ctx).list(ctx.caller.userId, input.data));
  },
  [controlRouteKey(setApiBudget.route)]: async (ctx) => {
    const input = setApiBudget.input.body.safeParse(ctx.body);
    if (!input.success) throw new VaultError("invalid", "Choose a valid budget target, USD limit and reset schedule.");
    return setApiBudget.output.parse(await budgets(ctx).set(ctx.caller.userId, input.data));
  },
  [controlRouteKey(status.route)]: {
    methods: [status.route.method],
    handler: ({ caller }) =>
      ({
        userId: caller.userId,
        orgs: caller.orgs,
        authentication: caller.via,
        version: VERSION,
      }) satisfies z.output<typeof status.output>,
  },
  [controlRouteKey(logout.route)]: {
    methods: [logout.route.method],
    handler: async ({ caller, options, request }) => {
      if (!request) return undefined;
      if (caller.via !== "supabase")
        throw new VaultError("forbidden", "Use a personal login session to sign out remotely.");
      const response = await (options.supabase.fetch ?? fetch)(
        new URL("/auth/v1/logout?scope=local", options.supabase.supabaseUrl),
        {
          method: "POST",
          headers: { apikey: options.supabase.anonKey, authorization: request.headers.get("authorization") ?? "" },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) throw new VaultError("unavailable", "The account session could not be signed out.");
      return { ok: true } satisfies z.output<typeof logout.output>;
    },
  },
});

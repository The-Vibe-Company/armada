import { type AgentDefault, isModelConnectionTestResult, MODEL_ACCOUNT_WRITE_TIMEOUT_MS } from "@armada/core";
import type { BudgetScope } from "@armada/core/accounts";
import { accountOperations, antigravityLoginOperations, antigravityLoginPath } from "@armada/core/contract";
import { formString } from "./action.ts";
import { utcAnchor } from "./api-budgets.ts";
import { safeAuthorizationUrl } from "./connections.ts";
import { type ArmadaApiOptions, ControlError, controlJson, controlPost } from "./control.ts";
import {
  type AccountScope,
  type AccountUsage,
  accountsFromList,
  connectionModelsFrom,
  type ModelAccount,
  parseAccount,
  parseUsage,
  unreadableUsage,
} from "./model-accounts.ts";

/**
 * The control API for named model accounts (#603), as the signed-in viewer: `creds/list` lists them, and
 * `creds/accounts/{set,rename,default,remove}` change them by id under the server's own owner/admin checks. A
 * secret pasted for an account travels once in a request body; every answer is the safe account DTO.
 */
const ACCOUNT_ROUTES = {
  list: "creds/list",
  set: "creds/accounts/set",
  rename: "creds/accounts/rename",
  limits: "creds/accounts/limits",
  default: "creds/accounts/default",
  remove: "creds/accounts/remove",
  visibility: "creds/accounts/visibility",
  /** #604's proposed read, relayed by root and not yet final: `{id, sandboxId?}` to `{accountId, version, ...}`. */
  usage: "creds/accounts/usage",
  /** #1483: the models each visible custom connection declares; never a key or an address. */
  models: "creds/accounts/models",
  /** #604: how accounts can be connected on this deployment. Its absence means paste only. */
} as const;

/** One account, as the routes address it: its scope, the org for an org account, and its id. */
export type AccountTarget = { scope: AccountScope; org?: string; id: string };

/** Creates an account, or with `id` rotates its secret; `expectedVersion` refuses a stale rotation. */
type SetAccountRequest = Omit<AccountTarget, "id"> & {
  id?: string;
  kind: string;
  name: string;
  value: string;
  expectedVersion?: number;
  maxAgents?: number | null;
};

const FEATURE = "named model accounts";
const GOOGLE_SIGN_IN_TIMEOUT_MS = 310_000;
/** What `controlPost` says for a route this server does not know. */
const NOT_OFFERED = "This Armada server does not offer account usage yet.";

const budgetInput = accountOperations.setApiBudget.input.body;
type BudgetChange = ReturnType<typeof budgetInput.parse>;

function schedule(frequency: string, value: string) {
  return frequency === "never" ? { frequency } : { frequency, anchor: utcAnchor(value) };
}

export function budgetChange(data: FormData) {
  const action = formString(data, "intent");
  const resource = { org: formString(data, "org"), scope: formString(data, "scope"), id: formString(data, "id") };
  const budget =
    action === "remove"
      ? null
      : action === "save"
        ? {
            capUsd: formString(data, "cap").trim(),
            reset: schedule(formString(data, "frequency"), formString(data, "anchor")),
          }
        : undefined;
  return budgetInput.safeParse({ ...resource, budget });
}

export function createAccountControl(options: ArmadaApiOptions) {
  const post = (route: string, body: object) =>
    controlPost(
      route === ACCOUNT_ROUTES.set
        ? { ...options, timeoutMs: options.timeoutMs ?? MODEL_ACCOUNT_WRITE_TIMEOUT_MS }
        : options,
      `/api/v1/${route}`,
      body,
      FEATURE,
    );

  async function account(route: string, body: object): Promise<ModelAccount> {
    const payload = await post(route, body);
    const scope = (body as { scope?: unknown }).scope;
    const parsed = parseAccount(typeof payload.account === "object" ? { scope, ...payload.account } : null);
    if (!parsed) throw new ControlError("The Armada server sent an unexpected account.");
    return parsed;
  }

  return {
    async listApiBudgets(org: string, scope: BudgetScope) {
      const op = accountOperations.listApiBudgets;
      const result = op.output.safeParse(
        await controlPost(options, op.route.path, { org, scope }, "API spending limits"),
      );
      if (!result.success) throw new ControlError("API spending limits could not be read.");
      return Object.fromEntries(result.data.budgets.map((b) => [b.id, b]));
    },
    async setApiBudget(body: BudgetChange) {
      const op = accountOperations.setApiBudget;
      const result = op.output.safeParse(await controlPost(options, op.route.path, body, "API spending limits"));
      if (!result.success || (body.budget === null ? result.data.budget !== null : result.data.budget?.id !== body.id))
        throw new ControlError("The change could not be confirmed. Refresh to check the limit.");
    },
    async startGoogleSignIn(body: { name: string; org?: string }) {
      const operation = antigravityLoginOperations.startAntigravityLogin;
      const payload = await controlPost(
        { ...options, timeoutMs: GOOGLE_SIGN_IN_TIMEOUT_MS },
        operation.route.path,
        body,
        "Antigravity sign-in",
      );
      const result = operation.output.safeParse(payload);
      const url = result.success ? safeAuthorizationUrl(result.data.authorizationUrl) : null;
      if (!result.success || !url || new URL(url).origin !== "https://accounts.google.com")
        throw new ControlError("The Armada server sent an unexpected Google sign-in response.");
      return result.data;
    },
    async completeGoogleSignIn(id: string, code: string) {
      const payload = await controlPost(
        { ...options, timeoutMs: GOOGLE_SIGN_IN_TIMEOUT_MS },
        antigravityLoginPath(id),
        { code },
        "Antigravity sign-in",
      );
      const result = antigravityLoginOperations.completeAntigravityLogin.output.safeParse(payload);
      if (!result.success) throw new ControlError("The Armada server sent an unexpected account.");
      return result.data.account;
    },
    cancelGoogleSignIn: (id: string) =>
      controlJson(options, antigravityLoginPath(id), "DELETE", undefined, "Antigravity sign-in"),
    setAgentDefault: (body: AgentDefault & { org: string }) => post("creds/defaults/set", body),
    async testConnection(body: { id: string; model: string; org: string }) {
      const payload = await controlPost(
        { ...options, timeoutMs: 45000 },
        "/api/v1/sandbox/test-model-connection",
        body,
        "model connection checks",
      );
      if (!isModelConnectionTestResult(payload.test))
        throw new ControlError("The server returned an invalid connection-test receipt.");
      return payload.test;
    },
    async list(org: string): Promise<{ accounts: ModelAccount[]; legacy: boolean; defaults?: AgentDefault[] }> {
      const payload = await post(ACCOUNT_ROUTES.list, { org });
      if (!Array.isArray(payload.user)) throw new ControlError("The Armada server sent no credential list.");
      return accountsFromList(payload, org);
    },
    /** Declared connection models by account id; empty from a server without the route or on a failed read. */
    async connectionModels(org: string) {
      try {
        return connectionModelsFrom(await post(ACCOUNT_ROUTES.models, { org }));
      } catch (error) {
        if (error instanceof ControlError) return new Map<string, never>();
        throw error;
      }
    },
    /** Creates an account, or with `id` rotates its secret; `expectedVersion` refuses a stale rotation. */
    set: (body: SetAccountRequest) => account(ACCOUNT_ROUTES.set, body),
    /** Only the name changes; #603 does not version names, so no `expectedVersion`. */
    rename: (target: AccountTarget & { name: string }) => account(ACCOUNT_ROUTES.rename, target),
    limits: (target: AccountTarget & { maxAgents: number | null; model?: string }) =>
      account(ACCOUNT_ROUTES.limits, target),
    makeDefault: (target: AccountTarget) => account(ACCOUNT_ROUTES.default, target),
    remove: (target: AccountTarget) => post(ACCOUNT_ROUTES.remove, target).then(() => undefined),
    /**
     * One account's usage. `null` is a server that does not report usage (the route is unknown to it); any other
     * failure is thrown, and the caller shows it as a failed read rather than as an empty allowance.
     */
    async usage(id: string): Promise<AccountUsage | null> {
      let payload: Record<string, unknown>;
      try {
        payload = await controlPost(options, `/api/v1/${ACCOUNT_ROUTES.usage}`, { id }, "account usage");
      } catch (error) {
        // Only the unknown-route answer means "not offered"; a 404 for the account itself is a real failure.
        if (error instanceof ControlError && error.message === NOT_OFFERED) return null;
        throw error;
      }
      const report = payload.usage ?? payload;
      const parsed = parseUsage(report);
      if (parsed?.accountId === id) return parsed;
      // A report for this account that the dashboard cannot read: the server's read worked, so it is not a failure.
      const named = typeof report === "object" && report !== null && (report as { accountId?: unknown }).accountId;
      if (!parsed && named === id) return unreadableUsage(id);
      throw new ControlError("The Armada server sent unexpected usage.");
    },
    async setVisibility(input: { id: string; visibility: "org" | "personal"; org: string }) {
      const payload = await post(ACCOUNT_ROUTES.visibility, input);
      const rawAccount =
        typeof payload.account === "object" && payload.account !== null && !Array.isArray(payload.account)
          ? { ...payload.account, scope: payload.scope }
          : null;
      const parsed = parseAccount(rawAccount);
      if (!parsed) throw new ControlError("The Armada server sent an unexpected account.");
      return parsed;
    },
  };
}

export type AccountControl = ReturnType<typeof createAccountControl>;

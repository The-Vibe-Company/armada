import { createSqlAuthStore } from "@armada/auth";
import { HOST_CAPABILITIES } from "@armada/core";
import {
  createApplicationVault,
  createGoldenAdoption,
  createRoutineService,
  createSkillDefaultsService,
  createSqlMcpLaunchPort,
  createSqlMcpRegistry,
  createSqlVaultStore,
  createTemplateService,
  ENCRYPTION_KEY_ENV,
  GoldenBuildJobs,
  githubAppFromEnv,
  githubInstallationAppFromEnv,
} from "@armada/core/server";
import { createAccountBorrows } from "./account-borrows.ts";
import { createAccountBudgets } from "./account-budgets.ts";
import { boatDeploymentId, dashboardOrigin, databasePoolMax } from "./config.ts";
import type { ConfiguredControlOptions } from "./control.ts";
import { createSqlCredentialList } from "./credential-list-sql.ts";
import { createScopedSandboxData, createSqlData } from "./data.ts";
import { deviceLoginFromConfig } from "./device-login-control.ts";
import { createSqlGoldenList } from "./golden-list.ts";
import { providerRegistry } from "./http.ts";
import { Invitations, invitationMailFromEnv } from "./invitations.ts";
import { launchCredentials } from "./launch-credentials.ts";
import { catalogAuthenticationFromEnv } from "./mcp-catalog-client.ts";
import { createModalIntegration } from "./modal-integration.ts";
import { createModelAuthOwnership } from "./model-auth.ts";
import { createModelUsageApi } from "./model-usage.ts";
import { createObservedBoatProvider } from "./observed-boat.ts";
import { createProviderMetadata } from "./provider-metadata.ts";
import { resendMailFromEnv } from "./resend-mail.ts";
import { createSandboxAccountChange } from "./sandbox-account-change.ts";
import { createSandboxBillingAccount } from "./sandbox-billing-account.ts";
import { createSandboxDockerDetail } from "./sandbox-docker-detail.ts";
import { createSandboxListTurns } from "./sandbox-list-turns.ts";
import { bunSql } from "./sql.ts";

/**
 * Wires the control API from the environment: `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
 * `ARMADA_DATABASE_URL` (a privileged Postgres connection string, the Supabase `postgres` role)
 * and `ARMADA_ENCRYPTION_KEY`.
 */
export function controlOptionsFromEnv(env: Record<string, string | undefined>): ConfiguredControlOptions {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Set ${name}.`);
    return value;
  };
  // Share the server adapter and its validated pool budget, including transaction support.
  const sql = bunSql(need("ARMADA_DATABASE_URL"), databasePoolMax(env.ARMADA_DATABASE_POOL_MAX));
  const encryptionKey = need(ENCRYPTION_KEY_ENV);
  const githubApp = githubAppFromEnv(env);
  const store = createSqlVaultStore(sql);
  const authStore = createSqlAuthStore(sql);
  const supabaseUrl = need("SUPABASE_URL");
  const anonKey = need("SUPABASE_ANON_KEY");
  const registry = createSqlMcpRegistry(sql, encryptionKey, {
    catalogAuthentication: catalogAuthenticationFromEnv(
      env,
      encryptionKey,
      env.ARMADA_DASHBOARD_URL,
      env.NODE_ENV === "development",
    ),
  });
  const templates = createTemplateService(sql, encryptionKey);
  const deploymentId = env.ARMADA_PUBLIC_URL
    ? boatDeploymentId(env.ARMADA_BOAT_DEPLOYMENT_ID, env.ARMADA_PUBLIC_URL)
    : env.ARMADA_BOAT_DEPLOYMENT_ID?.trim();
  const providerFor = (apiKey: string) =>
    createObservedBoatProvider({
      apiKey,
      ...(deploymentId ? { deploymentId } : {}),
    });
  let modal: ReturnType<typeof createModalIntegration> | undefined;
  const modalIntegration = () =>
    (modal ??= createModalIntegration({
      sql,
      vault: store,
      encryptionKey,
      publicUrl: need("ARMADA_PUBLIC_URL"),
    }));
  const providers = providerRegistry({
    vault: store,
    encryptionKey,
    providerFor,
    modalTokensFor: async (target, caller) => modalIntegration().modalTokensFor(target, caller),
    modalProviderFor: async (tokens, binding, context) => modalIntegration().modalProviderFor(tokens, binding, context),
  });
  const modelAuth = createModelAuthOwnership(
    sql,
    encryptionKey,
    undefined,
    env.ARMADA_PUBLIC_URL
      ? {
          origin: env.ARMADA_PUBLIC_URL,
        }
      : undefined,
  );
  const deviceLogin = deviceLoginFromConfig(
    sql,
    dashboardOrigin(env.ARMADA_DASHBOARD_URL, env.NODE_ENV === "development"),
    env,
  );
  return {
    ...(deviceLogin ? { deviceLogin } : {}),
    ...(env.ARMADA_PUBLIC_URL ? { publicUrl: env.ARMADA_PUBLIC_URL } : {}),
    sandboxListTurns: createSandboxListTurns(sql, encryptionKey),
    sandboxDockerDetail: createSandboxDockerDetail(sql, encryptionKey),
    sandboxBillingAccount: createSandboxBillingAccount(sql),
    credentialBindingRecovery: createSandboxAccountChange(
      sql,
      launchCredentials(store, encryptionKey, undefined, modelAuth),
    ),
    invitations: new Invitations(sql, env.ARMADA_ENCRYPTION_KEY, invitationMailFromEnv(env)),
    accountBudgets: createAccountBudgets(sql),
    accountBorrows: createAccountBorrows({ sql, store, mail: resendMailFromEnv(env) }),
    templates,
    skillDefaults: createSkillDefaultsService(sql),
    routines: createRoutineService(sql),
    applicationVault: createApplicationVault(sql, encryptionKey),
    mcp: { registry },
    connections: createSqlMcpLaunchPort(sql, registry),
    authStore,
    supabase: { supabaseUrl, anonKey, cliOAuthClientId: env.ARMADA_CLI_OAUTH_CLIENT_ID },
    encryptionKey,
    github: { app: githubApp },
    store,
    listGoldenRecords: createSqlGoldenList(sql, store),
    listCredentialMetadata: createSqlCredentialList(sql, store),
    scopedSandboxData: createScopedSandboxData(sql, store),
    modelAuth,
    providerFor,
    modelUsage: createModelUsageApi(sql),
    goldenAdoption: createGoldenAdoption(sql),
    providers,
    storedProviderFor: async (target, caller) => modalIntegration().storedProviderFor(target, caller),
    data: createSqlData(sql),
    providerMetadata: createProviderMetadata({ sql, vault: store, encryptionKey, providerFor }),
    goldenTarget: async (target, caller) =>
      HOST_CAPABILITIES[target.provider].requiresPinnedGoldenBinding
        ? modalIntegration().goldenTarget(target, caller)
        : { ...target, modal: null },
    goldenBuilds: new GoldenBuildJobs({
      sql,
      encryptionKey,
      service: {
        github: { store, encryptionKey, app: githubApp },
        installationApp: githubInstallationAppFromEnv(env),
      },
      provider: (actor, _visibility, target) => providers.resolve(target, { userId: actor.userId }),
    }),
  };
}

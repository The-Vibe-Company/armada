import { type DurableActorConfiguration, parseDurableActorConfiguration } from "@armada/agent-runtime";
import {
  type ApplicationSecretBinding,
  type Harness,
  isSandboxPlacementProvider,
  validateReadableVariables,
} from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { resolveLaunchSecrets, type Sql, VaultError } from "@armada/core/server";
import { resolveDurableActorAccounts } from "./durable-agents-accounts.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { runtimeArtifactSet } from "./runtime-artifacts.ts";
import { createRuntimeCommands } from "./runtime-commands.ts";
import type { RuntimeConfigurationTarget } from "./runtime-configuration.ts";
import { createRuntimeEnrolments, scopedRuntimeSql } from "./runtime-enrolment.ts";

type RuntimeClock = Parameters<typeof createRuntimeCommands>[2];

interface RuntimeEnvironmentSource {
  orgId: string;
  harness: Harness;
  variables: Record<string, string>;
  bindings: ApplicationSecretBinding[];
}

export function createRuntimeEnvironmentDelivery(sql: Sql, key: string, clock?: RuntimeClock) {
  const commands = createRuntimeCommands(createRuntimeEnrolments(sql, key), key, clock);
  return async (input: {
    provider: "boat" | "docker" | "modal";
    ownerId: string;
    id: string;
    load(tx: Sql): Promise<RuntimeEnvironmentSource>;
    epoch?: string | undefined;
    signal?: AbortSignal | undefined;
    assertClaim?: ((tx: Sql) => Promise<void>) | undefined;
  }) => {
    const { id, provider, ownerId, signal } = input;
    if (!sql.transaction) throw new VaultError("unavailable", "Runtime environment delivery is unavailable.");
    const transaction = sql.transaction.bind(sql);
    let requestId: string | undefined;
    const accepts = (body: Record<string, unknown>) =>
      body.version === 1 &&
      body.requestId === requestId &&
      body.error === undefined &&
      (body.result as { acknowledged?: boolean } | undefined)?.acknowledged === true;
    const reply = await commands.callPrepared(
      ownerId,
      "configureReadableVariables",
      async () => {
        const prepared = await transaction(async (tx) => {
          const local = scopedRuntimeSql(tx);
          const locked = createRuntimeEnrolments(local, key);
          signal?.throwIfAborted();
          await locked.lockSourceMembers(tx, id, ownerId);
          const source = await input.load(tx);
          const secrets = await resolveLaunchSecrets(
            local,
            { userId: ownerId, orgId: source.orgId },
            source.bindings,
            key,
          );
          const variables = validateReadableVariables({ ...source.variables, ...secrets });
          return locked.withOwner(id, ownerId, async (lockedTx, scope) => {
            if (scope.provider !== provider || (input.epoch !== undefined && scope.epoch !== input.epoch))
              throw new VaultError("conflict", "Runtime environment admission changed.");
            signal?.throwIfAborted();
            await input.assertClaim?.(lockedTx);
            const request = {
              version: 1 as const,
              requestId: `${provider}_variables_${id}_${scope.epoch}`,
              sandboxId: id,
              op: "configureReadableVariables" as const,
              harness: source.harness,
              variables,
              ...(!usesHostLaunch(provider) ? { secretKeys: source.bindings.map(({ key }) => key).sort() } : {}),
            };
            await createRuntimeCommands(locked, key, clock).enqueue(ownerId, request, scope.epoch);
            await input.assertClaim?.(lockedTx);
            return { request, epoch: scope.epoch };
          });
        });
        requestId = prepared.request.requestId;
        return {
          request: prepared.request,
          options: {
            expectedEpoch: prepared.epoch,
            timeoutMs: 60000,
            ...(signal ? { signal } : {}),
            accept: (candidate) => accepts(candidate.body),
          },
        };
      },
      provider,
      id,
    );
    if (reply.status !== 200 || !accepts(reply.body))
      throw new VaultError("unavailable", "Runtime variable delivery is unavailable.");
    return reply.epoch;
  };
}

export async function prepareDurableActorRuntime(
  sql: Sql,
  key: string,
  sandbox: RuntimeConfigurationTarget,
  manifest: unknown,
  actor: DurableActorConfiguration,
  bindings: readonly ApplicationSecretBinding[],
  subscriptions?: { enabled: boolean; accountIds: readonly string[] },
) {
  const set = runtimeArtifactSet(manifest);
  const expiresAt = new Date(sandbox.expiresAt ?? "").getTime();
  const repo = sandbox.repositoryDir;
  if (
    !isSandboxPlacementProvider(sandbox.provider) ||
    !capabilities(sandbox.provider).durableVolume ||
    sandbox.credentialId != null ||
    sandbox.credentialVersion != null ||
    !set ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() ||
    (repo !== null && (!repo || repo === "." || repo === ".." || /[/\\\0]/.test(repo)))
  )
    throw new VaultError("unavailable", "Durable actor runtime configuration is unavailable.");
  const variables = validateReadableVariables(actor.env ?? {});
  const secrets = await resolveLaunchSecrets(sql, { userId: sandbox.ownerId, orgId: sandbox.orgId }, bindings, key);
  const accounts =
    subscriptions && (subscriptions.enabled || subscriptions.accountIds.length)
      ? await resolveDurableActorAccounts(sql, key, sandbox.orgId, subscriptions)
      : undefined;
  return {
    artifact: set.runtime,
    cacheDir: "/home/user/.armada-runtime-bootstrap",
    configuration: {
      root: `/home/user/.armada-runtime/${sandbox.id}`,
      cwd: repo === null ? "/home/user" : `/home/user/${repo}`,
      grant: { expiresAt },
      artifactManifest: manifest,
      durableActor: parseDurableActorConfiguration({ ...actor, env: { ...variables, ...accounts?.env, ...secrets } }),
      nativeAuthSecrets: [...Object.values(secrets), ...(accounts?.secrets ?? [])],
      ...(accounts?.pins.length ? { durableActorAccountPins: accounts.pins } : {}),
    },
  };
}

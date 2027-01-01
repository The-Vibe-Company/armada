import {
  CLAUDE_ENDPOINT_ENV,
  CODEX_ENDPOINT_ENV,
  type CredentialKind,
  type CredentialReader,
  decryptSecret,
  type GitHubApp,
  type GitHubConnectionStore,
  type GoldenActor,
  type Harness,
  type HarnessCredentials,
  type LaunchCredentialResolver,
  LaunchError,
  MODEL_CREDENTIAL_KINDS,
  normalizeGitHubGoldenConfig,
  OPENCODE_ENDPOINT_ENV,
  parseCredentialValue,
  resolveCredentials,
  resolveGitHubAccess,
  resolveSkillpackCredential,
  toHarnessCredentials,
} from "@armada/core";
import { antigravitySecrets, parseAntigravityValue } from "@armada/core/antigravity-credential";

import { createUsagePricingContext, PrivateSkillError, VaultError } from "@armada/core/server";
import { refuseBorrowedLaunch } from "./account-capacity.ts";
import type { ModelAuthOwnership } from "./model-auth.ts";
import { currentRequestId } from "./request-observability.ts";

/** The stored kinds whose value must never reach a command's output. */
const SECRET_KINDS: readonly CredentialKind[] = MODEL_CREDENTIAL_KINDS;

/** The GitHub App and the connections it refreshes. Without it a launch reports GitHub as not connected. */
export interface GitHubLaunchOptions {
  store: GitHubConnectionStore;
  /** Null when the server has no GitHub App configured. */
  app: GitHubApp | null;
  fetch?: typeof fetch;
  now?: () => Date;
}

type RepositoryDenial =
  | "metadata_denied"
  | "metadata_unverified"
  | "private_without_connection"
  | "branch_denied"
  | "repository_access_token_rejected";

type RepositoryCheckOutcome =
  | { ok: true; visibility?: "public" | "private" }
  | { ok: false; kind: "denied"; reason: RepositoryDenial }
  | { ok: false; kind: "unknown" };

interface RepositoryAccessCache {
  entries: Map<string, number>;
  inFlight: Map<string, Promise<RepositoryCheckOutcome>>;
}

const REPOSITORY_ACCESS_TTL_MS = 10 * 60 * 1000;
const REPOSITORY_ACCESS_MAX_ENTRIES = 500;
const repositoryAccessCaches = new WeakMap<GitHubConnectionStore, RepositoryAccessCache>();

function repositoryAccessCacheFor(store: GitHubConnectionStore) {
  let cache = repositoryAccessCaches.get(store);
  if (!cache) {
    cache = { entries: new Map(), inFlight: new Map() };
    repositoryAccessCaches.set(store, cache);
  }
  return cache;
}

function repositoryAccessKey(
  userId: string,
  connected: { identity: { id: number }; connectionEpoch?: string } | undefined,
  identity: { owner: string; repo: string },
  branch: string,
) {
  return JSON.stringify([
    userId,
    connected ? connected.identity.id : null,
    connected?.connectionEpoch ?? null,
    identity.owner.toLowerCase(),
    identity.repo.toLowerCase(),
    branch,
  ]);
}

function isRateLimitedResponse(response: Response) {
  return (
    response.status === 429 ||
    response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.has("retry-after")
  );
}

function hasFreshPrivateRepository(cache: RepositoryAccessCache, key: string, now: number) {
  const until = cache.entries.get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  cache.entries.delete(key);
  return false;
}

function rememberPrivateRepository(cache: RepositoryAccessCache, key: string, now: number) {
  // WARNING: Snapshots hold the checkout, so a private repository still proves the caller's access via git/ref.
  for (const [entry, until] of cache.entries) {
    if (until <= now) cache.entries.delete(entry);
  }
  cache.entries.delete(key);
  while (cache.entries.size >= REPOSITORY_ACCESS_MAX_ENTRIES) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
  cache.entries.set(key, now + REPOSITORY_ACCESS_TTL_MS);
}

/**
 * What a launch hands to the sandbox, resolved in this process with the same rules as `armada launch`:
 * the caller's own credential for the harness, else the org's of the golden. The org is the actor's.
 * GitHub is the caller's own connection only: it is who the commits are by.
 */
export function launchCredentials(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  github?: GitHubLaunchOptions,
  ownership?: ModelAuthOwnership,
  /** Runtime preflight only: never add this GitHub token to harness credentials/env. */
  repositoryGithub?: GitHubLaunchOptions,
): LaunchCredentialResolver & {
  launchAccountDefault?: ModelAuthOwnership["launchAccountDefault"];
  admitExistingSandbox: NonNullable<LaunchCredentialResolver["admit"]>;
  resolveModel: (...args: Parameters<LaunchCredentialResolver["resolve"]>) => ReturnType<typeof resolveCredentials>;
} {
  async function resolveModel(
    actor: GoldenActor,
    harness: Harness,
    credentialId?: string,
    credentialVersion?: number,
    options?: { force?: boolean; model?: string },
  ) {
    if (ownership && credentialId === undefined && credentialVersion === undefined) {
      const preference = await ownership.launchAccountDefault(actor.userId, harness);
      if (preference?.credentialIds.length) {
        const selected = await ownership.chooseLaunchPoolAccount(actor.userId, harness, preference, options?.force);
        credentialId = selected.credentialId;
        credentialVersion = selected.credentialVersion;
      } else {
        const orgPool = await ownership.orgFailoverPool(actor.userId, actor.orgId, harness, preference?.credentialId);
        if (orgPool?.length) {
          const selected = await ownership.chooseLaunchPoolAccount(
            actor.userId,
            harness,
            {
              credentialId: orgPool[0]!,
              credentialIds: orgPool,
              model: options?.model ?? preference?.model ?? null,
            },
            options?.force,
            actor.orgId,
          );
          credentialId = selected.credentialId;
          credentialVersion = selected.credentialVersion;
        } else {
          credentialId = preference?.credentialId ?? undefined;
        }
      }
    }
    return resolveCredentials(reader, encryptionKey, {
      userId: actor.userId,
      orgId: actor.orgId,
      harness,
      ...(credentialId !== undefined ? { credentialId } : {}),
      ...(credentialVersion !== undefined ? { credentialVersion } : {}),
    });
  }
  const enrollAccount: NonNullable<LaunchCredentialResolver["enrollAccount"]> = async (actor, credentials) => {
    if (credentials.codexAuthJson && ownership?.broker && credentials.binding)
      await ownership.broker.enroll(actor, credentials.binding.credentialId, credentials.binding.credentialVersion);
  };
  const repositoryAccess = github ?? repositoryGithub;
  return {
    resolveModel,
    ...(ownership ? { launchAccountDefault: ownership.launchAccountDefault } : {}),
    ...(repositoryAccess
      ? ({
          async authorizeRepositories(actor, credentials, repositories) {
            // Only a visible, resolved account can preempt repository metadata errors.
            // The reservation transaction still checks the final account under lock.
            const binding = credentials.binding;
            if (binding && repositories.length) {
              const borrowed = await reader.borrowedCredential?.(actor.userId, actor.orgId, binding.credentialId);
              if (borrowed?.version === binding.credentialVersion) refuseBorrowedLaunch();
            }
            const cache = repositoryAccessCacheFor(repositoryAccess.store);
            const nowMs = () => (repositoryAccess.now ?? (() => new Date()))().getTime();
            const resolveAccess = (revalidate = false) =>
              resolveGitHubAccess(
                { ...repositoryAccess, encryptionKey, caller: "launch", minimumLifetimeMs: 3_600_000, revalidate },
                actor.userId,
              );
            const access = credentials.github ?? (await resolveAccess());
            let connected = access.status === "connected" ? access : undefined;
            let rechecked = false;
            const reportDenial = (reason: RepositoryDenial) => {
              try {
                const event = "launch_repository_github_denied";
                console.warn(
                  JSON.stringify({
                    level: "warn",
                    event,
                    message: event,
                    requestId: currentRequestId(),
                    reason,
                    connectionStatus: access.status,
                  }),
                );
              } catch {}
            };
            for (const repository of repositories) {
              let identity: { owner: string; repo: string };
              try {
                identity = normalizeGitHubGoldenConfig({ repos: [repository], init: [] }).repos[0]!;
              } catch {
                continue;
              } // Legacy non-GitHub sources retain their existing refresh path.
              const key = repositoryAccessKey(actor.userId, connected, identity, repository.branch);
              const denied = (reason: RepositoryDenial) => {
                reportDenial(reason);
                return new LaunchError(
                  "no_credentials",
                  `Repository ${repository.dir} needs a GitHub connection with read access. Run armada account login github, grant your account and the Armada GitHub App access, then launch again.`,
                );
              };
              const unknown = () => {
                reportDenial("metadata_unverified");
                return new LaunchError(
                  "no_credentials",
                  `Repository ${repository.dir} could not be verified as public before launch. Run armada account login github or retry when GitHub is available.`,
                );
              };
              const fetchRepository = async (suffix: string) => {
                try {
                  return await (repositoryAccess.fetch ?? fetch)(
                    `https://api.github.com/repos/${identity.owner}/${identity.repo}${suffix}`,
                    {
                      redirect: "error",
                      signal: AbortSignal.timeout(2000),
                      headers: {
                        accept: "application/vnd.github+json",
                        ...(connected ? { authorization: `Bearer ${connected.token}` } : {}),
                      },
                    },
                  );
                } catch {
                  return undefined;
                } // No cheap evidence: refresh still classifies its own outcome.
              };
              const request = async (suffix = "") => {
                const response = await fetchRepository(suffix);
                if (!repositoryGithub || github || rechecked || !connected || response?.status !== 401) return response;
                rechecked = true;
                const previous = connected;
                const latest = await resolveAccess(true);
                if (
                  latest.status !== "connected" ||
                  latest.identity.id !== previous.identity.id ||
                  latest.connectionEpoch !== previous.connectionEpoch ||
                  latest.token === previous.token
                )
                  return response;
                connected = latest;
                const retried = await fetchRepository(suffix);
                return retried?.ok ? retried : response;
              };
              const verify = async (knownPrivate: boolean) => {
                if (!knownPrivate) {
                  const response = await request();
                  if (!response || response.status >= 500 || isRateLimitedResponse(response)) {
                    if (!connected) return { ok: false as const, kind: "unknown" as const };
                    return { ok: true as const };
                  }
                  if (response.status === 401)
                    return {
                      ok: false as const,
                      kind: "denied" as const,
                      reason: "repository_access_token_rejected" as const,
                    };
                  if ([403, 404].includes(response.status))
                    return { ok: false as const, kind: "denied" as const, reason: "metadata_denied" as const };
                  if (!response.ok) {
                    if (!connected) return { ok: false as const, kind: "unknown" as const };
                    return { ok: true as const };
                  }
                  const metadata: unknown = await response.json().catch(() => null);
                  if (
                    !metadata ||
                    typeof metadata !== "object" ||
                    !("private" in metadata) ||
                    typeof metadata.private !== "boolean"
                  ) {
                    if (!connected) return { ok: false as const, kind: "unknown" as const };
                    return { ok: true as const };
                  }
                  if (!metadata.private) return { ok: true as const, visibility: "public" as const };
                  if (!connected)
                    return {
                      ok: false as const,
                      kind: "denied" as const,
                      reason: "private_without_connection" as const,
                    };
                }
                const contents = await request(`/git/ref/heads/${encodeURIComponent(repository.branch)}`);
                if (
                  contents &&
                  [401, 403, 404].includes(contents.status) &&
                  contents.headers.get("x-ratelimit-remaining") !== "0" &&
                  !contents.headers.has("retry-after")
                ) {
                  return {
                    ok: false as const,
                    kind: "denied" as const,
                    reason:
                      contents.status === 401
                        ? ("repository_access_token_rejected" as const)
                        : ("branch_denied" as const),
                  };
                }
                if (!contents || !contents.ok || isRateLimitedResponse(contents)) return { ok: true as const };
                const refBody: unknown = await contents.json().catch(() => null);
                if (
                  !refBody ||
                  typeof refBody !== "object" ||
                  Array.isArray(refBody) ||
                  !("ref" in refBody) ||
                  refBody.ref !== `refs/heads/${repository.branch}`
                )
                  return { ok: true as const };
                return { ok: true as const, visibility: "private" as const };
              };
              const run = async () => {
                const knownPrivate = hasFreshPrivateRepository(cache, key, nowMs());
                const checked = await verify(knownPrivate);
                if (checked.ok && checked.visibility === "private" && !knownPrivate)
                  rememberPrivateRepository(cache, key, nowMs());
                else if (!checked.ok && checked.kind === "denied") cache.entries.delete(key);
                return checked;
              };
              let outcome: RepositoryCheckOutcome | undefined;
              const pending = cache.inFlight.get(key);
              if (pending) {
                try {
                  const shared = await pending;
                  if (
                    shared.ok
                      ? Boolean(shared.visibility)
                      : shared.kind === "denied" && shared.reason !== "repository_access_token_rejected"
                  ) {
                    outcome = shared;
                  }
                } catch {}
              }
              if (!outcome) {
                const flight = run().finally(() => {
                  if (cache.inFlight.get(key) === flight) cache.inFlight.delete(key);
                });
                cache.inFlight.set(key, flight);
                outcome = await flight;
              }
              if (!outcome.ok) throw outcome.kind === "denied" ? denied(outcome.reason) : unknown();
            }
          },
        } satisfies Pick<LaunchCredentialResolver, "authorizeRepositories">)
      : {}),
    async skillpackKey(actor) {
      try {
        return (await resolveSkillpackCredential(reader, encryptionKey, actor))?.key ?? null;
      } catch (error) {
        throw new PrivateSkillError(
          error instanceof VaultError && error.code === "credential_refused"
            ? "skillpack_credential_refused"
            : "skillpack_credential_unreadable",
        );
      }
    },
    enrollAccount,
    async admit(actor, credentials, sandboxId, model) {
      if (credentials.binding)
        await ownership?.admitLaunch(
          credentials.binding,
          sandboxId,
          model,
          { ownerId: actor.userId, orgId: actor.orgId },
          false,
          credentials.usagePricing,
        );
      await enrollAccount(actor, credentials);
    },
    async admitExistingSandbox(actor, credentials, sandboxId, model) {
      if (credentials.binding) await ownership?.admitCapacity(credentials.binding.credentialId, sandboxId, model);
      await enrollAccount(actor, credentials);
    },
    async releaseAdmission(sandboxId) {
      await ownership?.releaseCapacity(sandboxId);
    },
    async assertTurn(actor, sandboxId, resuming) {
      if (ownership) {
        await ownership.assertSandbox(actor, sandboxId, resuming);
        await ownership.admitSandboxCapacity(sandboxId);
      }
    },
    async defaults(actor, harness) {
      if (ownership) {
        const preference = await ownership.launchAccountDefault(actor.userId, harness);
        if (!preference) return undefined;
        return {
          harness,
          credentialId: preference.credentialIds.length ? null : preference.credentialId,
          model: preference.model,
        };
      }
      return (await reader.agentDefaults?.(actor.userId))?.find((row) => row.harness === harness);
    },
    async resolve(
      actor: GoldenActor,
      harness: Harness,
      credentialId?: string,
      credentialVersion?: number,
      options?: { force?: boolean; model?: string },
    ): Promise<HarnessCredentials> {
      const resolved = await resolveModel(actor, harness, credentialId, credentialVersion, options);
      const access = github
        ? await resolveGitHubAccess(
            { ...github, caller: "launch", encryptionKey, minimumLifetimeMs: 60 * 60 * 1000 },
            actor.userId,
          )
        : undefined;
      const result = toHarnessCredentials(resolved, access);
      result.usagePricing = createUsagePricingContext({
        harness,
        credentialKind: resolved.sources[0]?.kind ?? null,
        ...(result.antigravityCredential ? { antigravityMethod: result.antigravityCredential.method } : {}),
        ...(result.binding ?? {}),
        ...(result.modelPrices ? { modelPrices: result.modelPrices } : {}),
        customEndpoint: Boolean(
          result.env[CODEX_ENDPOINT_ENV] || result.env[CLAUDE_ENDPOINT_ENV] || result.env[OPENCODE_ENDPOINT_ENV],
        ),
      });
      if (ownership?.broker && result.codexAuthJson) {
        delete result.env.ARMADA_CODEX_AUTH_JSON;
        result.env.ARMADA_SERVER_CODEX = "1";
      }
      return result;
    },
  };
}

/**
 * Every model credential the caller and one org can use, decrypted, with the leaves of any auth.json:
 * what exec output is redacted of. A value that cannot be decrypted is an error, never skipped.
 */
export async function exposedSecrets(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  scopes: { userId: string; orgId: string },
): Promise<string[]> {
  const values: string[] = [];
  for (const [scope, owner] of [
    ["user", scopes.userId],
    ["org", scopes.orgId],
  ] as const) {
    for (const row of await reader.credentials(scope, owner)) {
      if (!SECRET_KINDS.includes(row.kind)) continue;
      const value = await decryptSecret(new Uint8Array(row.valueEnc), encryptionKey);
      if (row.kind === "antigravity") {
        values.push(value, ...antigravitySecrets(parseAntigravityValue(value)));
      } else if ((row.kind === "morph" || row.kind === "zai") && value.trimStart().startsWith("{")) {
        try {
          const { apiKey } = JSON.parse(parseCredentialValue(row.kind, value));
          values.push(value, apiKey);
        } catch {
          values.push(value, ...jsonLeaves(value));
        }
      } else if (
        (row.kind === "openai" || row.kind === "anthropic" || row.kind === "opencode") &&
        value.startsWith("{")
      ) {
        const connection = JSON.parse(parseCredentialValue(row.kind, value));
        // Keep full-secret and endpoint/key redaction, not unrelated non-secret numeric prices.
        values.push(
          value,
          ...jsonLeaves(JSON.stringify({ endpoint: connection.endpoint, apiKey: connection.apiKey })),
          connection.apiKey,
        );
      } else values.push(value, ...jsonLeaves(value));
    }
  }
  return values;
}

function jsonLeaves(value: string): string[] {
  if (!value.startsWith("{")) return [];
  const leaves: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string" && node.length >= 8) leaves.push(node);
    else if (Array.isArray(node)) for (const item of node) walk(item);
    else if (typeof node === "object" && node !== null) for (const item of Object.values(node)) walk(item);
  };
  try {
    walk(JSON.parse(value));
  } catch {}
  return leaves;
}

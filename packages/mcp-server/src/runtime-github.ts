import { createHash, createHmac } from "node:crypto";
import { readBoundedText } from "@armada/auth";
import { GITHUB_CALLER_NOT_CONNECTED, HARNESSES } from "@armada/core";
import {
  decryptSecret,
  encryptSecret,
  type GitHubResolveDeps,
  gitIdentity,
  isGitHubRateLimited,
  resolveGitHubAccess,
  type SandboxProviderId,
  type Sql,
  VaultError,
} from "@armada/core/server";
import type { Caller } from "./caller.ts";
import { createSqlData } from "./data.ts";
import { matchesDockerLaunchRequestHash } from "./docker-launch-identity.ts";
import { createDockerSandboxService } from "./docker-sandbox-service.ts";
import type { Route } from "./http.ts";
import { parseModalLaunchWorkspace } from "./jobs/modal-launch-setup.ts";
import { runtimeBridgeTarget, runtimeHarnessSupported, usesHostLaunch } from "./provider-runtime-admission.ts";
import { currentRequestId } from "./request-observability.ts";
import { runtimeAgentFor } from "./runtime-agent.ts";
import type { createRuntimeCommands } from "./runtime-commands.ts";
import { createRuntimeEnrolments } from "./runtime-enrolment.ts";

const path = "/api/runtime/github/credentials";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const denied = (): never => {
  throw new VaultError("forbidden", "Runtime GitHub access is unavailable.");
};
type AcquisitionDenial =
  | "request_method"
  | "request_origin"
  | "capability_malformed"
  | "request_body_invalid"
  | "capability_lookup_failed"
  | "capability_unknown"
  | "capability_expired"
  | "enrolment_unavailable"
  | "sandbox_binding_unavailable"
  | "runtime_epoch_changed"
  | "binding_changed"
  | "repository_outside_binding"
  | "github_connection_check_failed"
  | `github_connection_${Exclude<Awaited<ReturnType<typeof resolveGitHubAccess>>["status"], "connected">}`
  | "github_identity_changed"
  | "token_delivery_failed";

interface Binding {
  sandboxId: string;
  ownerId: string;
  orgId: string;
  epoch: string;
  githubId: number;
  repositories: { url: string }[];
}
const boatHarnessesSql = HARNESSES.filter((id) => runtimeHarnessSupported("boat", id))
  .map((id) => `'${id}'`)
  .join(",");
const launchSetupKeySql = `format('["internal","%s","launch_initial_turn","%s",1,"%s"]',s.org_id,s.id,s.id)`;
const snapshot = `select jsonb_build_object('sandboxId',s.id,'ownerId',s.owner_id,'orgId',s.org_id,
 'epoch',r.epoch::text,'providerSandboxId',s.provider_sandbox_id,'goldenId',s.golden_id,
 'membershipEpoch',e.epoch,'mcpGeneration',s.mcp_generation,'connectionEpoch',c.connection_epoch,
 'githubId',c.github_id,'repositories',g.config->'repos') as binding,s.expires_at,s.provider::text as provider,
 modal_setup.id as modal_setup_id,modal_setup.payload_enc as modal_setup_enc
 from public.sandboxes s join public.runtime_enrolments r on r.sandbox_id=s.id
 left join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id
 left join public.jobs modal_setup on s.provider<>'docker' and modal_setup.idem_key=${launchSetupKeySql}
   and modal_setup.sandbox_id=s.id and modal_setup.org_id=s.org_id
   and modal_setup.kind='launch_initial_turn' and modal_setup.generation=1
 join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
 join public.mcp_actor_epochs e on e.org_id=m.org_id and e.user_id=m.user_id
 join public.github_connections c on c.user_id=s.owner_id and c.revoked_at is null
 where s.id=$1 and (s.provider='docker' or (
   ((s.provider='boat' and s.boat_runtime) or (s.provider='modal' and s.runtime_transport='dialout'))
   and g.provider=s.provider and (s.provider='modal' or s.harness in (${boatHarnessesSql}))))
 and (s.status in ('ready','running') or (s.provider='docker' and s.status='starting') or (((s.provider='boat' and s.boat_runtime) or (s.provider='modal' and s.runtime_transport='dialout')) and s.status='starting' and s.activity_lease_id is not null and s.activity_until>now())) and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>now()
 and not exists(select 1 from public.runtime_checkpoints p where p.sandbox_id=s.id and p.epoch=r.epoch)`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function bindingChangedFields(currentBinding: unknown, expectedBinding: unknown) {
  const currentRecord =
    currentBinding && typeof currentBinding === "object" && !Array.isArray(currentBinding)
      ? (currentBinding as Record<string, unknown>)
      : {};
  const expectedRecord =
    expectedBinding && typeof expectedBinding === "object" && !Array.isArray(expectedBinding)
      ? (expectedBinding as Record<string, unknown>)
      : {};
  const keys = new Set([...Object.keys(currentRecord), ...Object.keys(expectedRecord)]);
  return [...keys].filter((field) => !same(currentRecord[field], expectedRecord[field])).sort();
}
function canonicalJsonb(value: unknown) {
  if (value === null || typeof value !== "object") return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) items.push(item === undefined ? null : canonicalJsonb(item));
    return items;
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => {
      const lengthDiff = Buffer.byteLength(a) - Buffer.byteLength(b);
      return lengthDiff !== 0 ? lengthDiff : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
  const sorted: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of entries) sorted[entryKey] = canonicalJsonb(entryValue);
  return sorted;
}
function allowed(binding: Pick<Binding, "repositories">, repo: string) {
  return (
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) &&
    binding.repositories?.some(({ url }) => {
      const m =
        /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
          url,
        );
      return m?.[1]?.toLowerCase() === repo.toLowerCase();
    })
  );
}
/** A service bearer may use its owner's connection; absence is not a runtime delivery failure. */
export class RuntimeGitHubConnectionError extends VaultError {
  constructor() {
    super("forbidden", GITHUB_CALLER_NOT_CONNECTED);
  }
}
/** Delivery/ACK failure is not evidence that the owner must reconnect GitHub. */
export class RuntimeGitHubDeliveryError extends Error {
  constructor() {
    super("Runtime GitHub configuration was not acknowledged.");
  }
}
export type RuntimeGitHub = ReturnType<typeof createRuntimeGitHub>;
/** Separate from the legacy/native broker: no boot-id exec, provider lookup, SSH
 * or changes to host authority. Tokens leave only the reviewed private response. */
export function createRuntimeGitHub(options: {
  sql: Sql;
  key: string;
  origin: string;
  github: GitHubResolveDeps;
  commands: ReturnType<typeof createRuntimeCommands>;
}) {
  const { sql, key } = options,
    authority = createRuntimeEnrolments(sql, key);
  const owner = async (caller: Caller, id: string) => {
    const native = await createSqlData(sql)(caller).sandboxes.get(id);
    const s =
      native ??
      (await createDockerSandboxService(sql).get(
        {
          userId: caller.userId,
          orgId:
            (
              await sql.query<{ org_id: string }>(
                "select org_id from public.sandboxes where id=$1 and owner_id=$2 and provider='docker' and org_id=any($3::uuid[])",
                [id, caller.userId, caller.orgs.map((org) => org.orgId)],
              )
            ).rows[0]?.org_id ?? denied(),
        },
        id,
      ));
    if (
      !s ||
      s.ownerId !== caller.userId ||
      !(usesHostLaunch(s.provider) || (native && runtimeBridgeTarget(native))) ||
      s.deletedAt
    )
      return denied();
    return s;
  };
  const readDockerLaunchManifest = async (tx: Sql, id: string) =>
    (
      await tx.query<{ request_enc: Uint8Array<ArrayBuffer>; request_hash: string; actor_epoch: string }>(
        `select d.request_enc,d.request_hash,d.actor_epoch::text from public.docker_launch_manifests d
       join public.sandboxes s on s.id=d.sandbox_id join public.mcp_actor_epochs e on e.org_id=s.org_id and e.user_id=s.owner_id
       where s.id=$1 and s.provider='docker' and d.actor_epoch=e.epoch`,
        [id],
      )
    ).rows[0];
  const current = async (tx: Sql, id: string) => {
    const {
      rows: [row = denied()],
    } = await tx.query<{
      binding: Binding;
      expires_at: string | Date;
      provider?: string;
      modal_setup_id: string | null;
      modal_setup_enc: Uint8Array<ArrayBuffer> | null;
    }>(snapshot, [id]);
    if (row.modal_setup_id !== null) {
      if (!row.modal_setup_enc) return denied();
      row.binding.repositories = parseModalLaunchWorkspace(
        JSON.parse(await decryptSecret(row.modal_setup_enc, key)),
      ).repos;
    }
    const docker = usesHostLaunch(row.provider) ? await readDockerLaunchManifest(tx, id) : undefined;
    if (docker) {
      const manifest = JSON.parse(await decryptSecret(docker.request_enc, key));
      if (
        !matchesDockerLaunchRequestHash(manifest.request, docker.request_hash) ||
        !Array.isArray(manifest.request.repos ?? manifest.snapshotConfig?.repos)
      )
        return denied();
      row.binding.repositories = manifest.request.repos ?? manifest.snapshotConfig.repos;
      Object.assign(row.binding, { launchHash: docker.request_hash, launchActorEpoch: docker.actor_epoch });
    }
    if (docker || row.modal_setup_id !== null) {
      // Match the JSONB representation persisted with the capability, including nested key order.
      row.binding = canonicalJsonb(row.binding) as Binding;
    }
    if (!Array.isArray(row.binding.repositories)) return denied();
    return row;
  };
  const lookupCapability = async (tx: Sql, capHash: string) =>
    (
      await tx.query<{
        sandbox_id: string;
        active: boolean;
        epoch: string;
        revision: string;
        binding: Binding;
        acquisition_count: string;
        delivered_at: string | null;
        last_accessed_at: string | null;
      }>(
        "select sandbox_id,expires_at>now() as active,epoch::text,revision::text,binding,acquisition_count::text,delivered_at::text,last_accessed_at::text from public.runtime_github_capabilities where hash=$1",
        [capHash],
      )
    ).rows[0];
  const read = async (tx: Sql, capHash: string) => {
    const cap = await lookupCapability(tx, capHash);
    if (!cap?.active) return denied();
    return cap;
  };
  const issued = async (tx: Sql, binding: Binding, value: string) =>
    tx.query(
      `insert into public.github_runtime_issued(sandbox_id,owner_id,physical_generation,hash,token_enc) values($1,$2,$3,$4,$5) on conflict do nothing`,
      [binding.sandboxId, binding.ownerId, `runtime:${binding.epoch}`, hash(value), await encryptSecret(value, key)],
    );
  const quotaSpent = (response: Response, check: string) => {
    if (!isGitHubRateLimited(response)) return false;
    try {
      const event = "runtime_github_repository_check_rate_limited";
      console.warn(
        JSON.stringify({
          level: "warn",
          message: event,
          event,
          requestId: currentRequestId(),
          check,
          status: response.status,
        }),
      );
    } catch {}
    return true;
  };
  async function preflightRepositories(caller: Caller, org: string, repositories: { url: string }[]) {
    if (!caller.orgs.some((m) => m.orgId === org) || !options.github.app) return denied();
    const access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, caller.userId);
    if (access.status === "not_connected") throw new RuntimeGitHubConnectionError();
    if (access.status !== "connected") return denied();
    for (const { url } of repositories) {
      const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
      if (!match) return denied();
      const response = await (options.github.fetch ?? fetch)(`https://api.github.com/repos/${match[1]}`, {
        redirect: "error",
        headers: { authorization: `Bearer ${access.token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15000),
      }).catch(() => denied());
      if (quotaSpent(response, "repositories")) continue;
      const repository = (await response.json().catch(() => null)) as { full_name?: unknown } | null;
      if (
        !response.ok ||
        typeof repository?.full_name !== "string" ||
        repository.full_name.toLowerCase() !== match[1]?.toLowerCase()
      )
        return denied();
    }
  }
  async function preflight(caller: Caller, input: { org: string; golden: string; repository: string }) {
    if (!caller.orgs.some((m) => m.orgId === input.org) || !options.github.app) return denied();
    const golden = (
      await sql.query<{ provider: SandboxProviderId; snapshot_id: string | null; repositories: { url: string }[] }>(
        `select g.provider::text as provider,g.provider_snapshot_id as snapshot_id,g.config->'repos' as repositories from public.goldens g
      join public.members m on m.org_id=g.org_id and m.user_id=$1 where g.org_id=$2 and g.name=$3 and g.provider in ('boat','modal')
      and (g.visibility='org' or g.owner_id=$1) and g.removed_at is null`,
        [caller.userId, input.org, input.golden],
      )
    ).rows;
    if (golden.length !== 1 || !golden[0]?.snapshot_id || !allowed(golden[0], input.repository)) return denied();
    const access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, caller.userId);
    if (access.status === "not_connected") throw new RuntimeGitHubConnectionError();
    if (access.status !== "connected") return denied();
    const response = await (options.github.fetch ?? fetch)(`https://api.github.com/repos/${input.repository}`, {
      method: "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${access.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15000),
    }).catch(() => denied());
    const repository: unknown = await response.json().catch(() => null);
    if (
      !quotaSpent(response, "preflight") &&
      (!response.ok ||
        !repository ||
        typeof repository !== "object" ||
        !("full_name" in repository) ||
        typeof repository.full_name !== "string" ||
        repository.full_name.toLowerCase() !== input.repository.toLowerCase())
    )
      return denied();
    return {
      githubReady: true,
      provider: golden[0].provider,
      repository: input.repository,
      login: access.identity.login,
    };
  }
  async function status(caller: Caller, id: string) {
    const s = await owner(caller, id);
    const empty = {
      id,
      configured: false,
      revision: null as string | null,
      credentialRequests: 0,
      lastAccessedAt: null as string | null,
    };
    try {
      return await authority.withOwner(id, s.ownerId, async (tx, scope) => {
        const now = await current(tx, id);
        const row = (
          await tx.query<{ hash: string }>(
            "select hash from runtime_github_capabilities where sandbox_id=$1 and epoch=$2 and delivered_at is not null and expires_at>now()",
            [id, scope.epoch],
          )
        ).rows[0];
        if (!row) return { ...empty, runtime: { kind: "armada" as const, epoch: scope.epoch } };
        const cap = await read(tx, row.hash);
        if (!same(cap.binding, now.binding))
          return { ...empty, runtime: { kind: "armada" as const, epoch: scope.epoch } };
        return {
          id,
          configured: true,
          runtime: { kind: "armada" as const, epoch: scope.epoch },
          revision: cap.revision,
          credentialRequests: Number(cap.acquisition_count),
          lastAccessedAt: cap.last_accessed_at,
        };
      });
    } catch {
      return empty;
    }
  }
  async function prepareOwned(
    id: string,
    s: Awaited<ReturnType<typeof owner>>,
    resolved?: Awaited<ReturnType<typeof resolveGitHubAccess>>,
    assertClaim?: (tx: Sql) => Promise<void>,
  ) {
    if (!options.github.app) return denied();
    let before: Awaited<ReturnType<typeof current>> | undefined;
    let access = resolved;
    if (!access) {
      if (!(await options.github.store.getGitHubConnection(s.ownerId))) throw new RuntimeGitHubConnectionError();
      before = await authority.withOwner(id, s.ownerId, (tx) => current(tx, id));
      access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, s.ownerId);
    }
    if (access.status === "not_connected") throw new RuntimeGitHubConnectionError();
    if (access.status !== "connected" || (before && access.identity.id !== before.binding.githubId)) return denied();
    const identity = gitIdentity(access.identity);
    const issuedCap = await authority.withOwner(id, s.ownerId, async (tx, scope) => {
      const now = await current(tx, id);
      if (
        (before ? !same(now.binding, before.binding) : access.identity.id !== now.binding.githubId) ||
        now.binding.epoch !== scope.epoch
      )
        return denied();
      await assertClaim?.(tx);
      const revision =
        (await tx.query<{ revision: string }>("select nextval('public.runtime_github_revision_seq')::text as revision"))
          .rows[0]?.revision ?? denied();
      const capability = `armada_gh_${createHmac("sha256", Buffer.from(key, "base64"))
        .update(JSON.stringify(["armada/runtime/github/v1", now.binding, revision]))
        .digest("hex")}`;
      const expiresAt = new Date(scope.commandGrantExpiresAt ?? now.expires_at);
      await tx.query(
        `insert into runtime_github_capabilities(sandbox_id,epoch,revision,hash,binding,expires_at) values($1,$2,$3,$4,$5::jsonb,$6)
    on conflict(sandbox_id,epoch) do update set revision=excluded.revision,hash=excluded.hash,binding=excluded.binding,expires_at=excluded.expires_at,delivered_at=null,acquisition_count=0,last_accessed_at=null`,
        [id, scope.epoch, revision, hash(capability), JSON.stringify(now.binding), expiresAt],
      );
      await issued(tx, now.binding, capability);
      await assertClaim?.(tx);
      return {
        revision,
        capability,
        epoch: scope.epoch,
        expiresAt: expiresAt.getTime(),
        repositories: now.binding.repositories,
      };
    });
    const history = (
      await sql.query<{ token_enc: Uint8Array<ArrayBuffer> }>(
        "select token_enc from github_runtime_issued where sandbox_id=$1 and owner_id=$2 and physical_generation=$3",
        [id, s.ownerId, `runtime:${issuedCap.epoch}`],
      )
    ).rows;
    const retired = await Promise.all(history.map((row) => decryptSecret(row.token_enc, key)));
    if (!s.model || !s.reasoningEffort) return denied();
    // Preserve the caller's logical request id, rather than replacing it with a normalized row id.
    const boundSandbox = { ...s, id };
    const agent = runtimeAgentFor(options.commands, s.ownerId, boundSandbox, {
      model: s.model,
      reasoningEffort: s.reasoningEffort,
    });
    try {
      await agent.configureGitHub(
        {
          version: 1,
          revision: issuedCap.revision,
          generation: issuedCap.epoch,
          expiresAt: issuedCap.expiresAt,
          capability: issuedCap.capability,
          url: new URL(path, options.origin).href,
          retired,
          repositories: issuedCap.repositories.map(({ url }) =>
            url
              .replace(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/, "")
              .replace(/\.git$/, ""),
          ),
          identity: { name: identity.name, email: identity.email },
        },
        `github_${issuedCap.epoch}_${issuedCap.revision}`,
        assertClaim,
      );
    } catch {
      // Never attach the underlying runtime reply or any credential-bearing configuration.
      throw new RuntimeGitHubDeliveryError();
    }
    await authority.withOwner(id, s.ownerId, async (tx, scope) => {
      const now = await current(tx, id),
        cap = await read(tx, hash(issuedCap.capability));
      if (scope.epoch !== issuedCap.epoch || !same(now.binding, cap.binding)) return denied();
      await assertClaim?.(tx);
      await tx.query("update runtime_github_capabilities set delivered_at=now() where hash=$1", [
        hash(issuedCap.capability),
      ]);
      await assertClaim?.(tx);
    });
    return {
      id,
      status: "connected" as const,
      login: access.identity.login,
      runtime: { kind: "armada" as const, epoch: issuedCap.epoch },
      revision: issuedCap.revision,
    };
  }
  async function prepare(
    caller: Caller,
    id: string,
    resolved?: Awaited<ReturnType<typeof resolveGitHubAccess>>,
    assertClaim?: (tx: Sql) => Promise<void>,
  ) {
    return prepareOwned(id, await owner(caller, id), resolved, assertClaim);
  }
  async function prepareTurn(caller: Caller, id: string, assertClaim?: (tx: Sql) => Promise<void>) {
    const launch = (
      await sql.query<{ request_enc: Uint8Array<ArrayBuffer> }>(
        `select d.request_enc from public.docker_launch_manifests d join public.sandboxes s on s.id=d.sandbox_id
       where s.id=$1 and s.provider='docker' and s.owner_id=$2 and s.org_id=any($3::uuid[])`,
        [id, caller.userId, caller.orgs.map((org) => org.orgId)],
      )
    ).rows[0];
    if (!launch) return;
    const manifest = JSON.parse(await decryptSecret(launch.request_enc, key));
    if (manifest.request?.repos) await prepare(caller, id, undefined, assertClaim);
  }
  const route: Route = async (request) => {
    if (new URL(request.url).pathname !== path) return null;
    const headers = { "cache-control": "no-store" };
    let sandboxId: string | undefined;
    let reason: AcquisitionDenial = "request_method";
    let changedFields: string[] | undefined;
    const refuse = (code: AcquisitionDenial): never => {
      reason = code;
      return denied();
    };
    try {
      if (request.method !== "POST") return refuse("request_method");
      if (request.headers.has("origin")) return refuse("request_origin");
      const token = request.headers.get("authorization")?.match(/^Bearer (armada_gh_[a-f0-9]{64})$/)?.[1];
      if (!token) return refuse("capability_malformed");
      const capHash = hash(token);
      async function readGrant(tx: Sql) {
        reason = "capability_lookup_failed";
        const cap = await lookupCapability(tx, capHash);
        if (!cap) return refuse("capability_unknown");
        sandboxId = cap.sandbox_id;
        if (!cap.active) return refuse("capability_expired");
        return cap;
      }
      const grant = await readGrant(sql);
      reason = "request_body_invalid";
      const body = JSON.parse(await readBoundedText(request, 1024)) as {
        version: number;
        repository: string;
        operation: string;
      };
      if (
        !body ||
        Object.keys(body).some((k) => !["version", "repository", "operation"].includes(k)) ||
        body.version !== 1 ||
        typeof body.repository !== "string" ||
        !["gh", "git"].includes(body.operation)
      )
        return refuse("request_body_invalid");

      async function checkBinding(tx: Sql, epoch: string, expected?: Binding) {
        reason = "sandbox_binding_unavailable";
        const now = await current(tx, grant.sandbox_id);
        const cap = await readGrant(tx);
        if (epoch !== cap.epoch) return refuse("runtime_epoch_changed");
        if (!same(now.binding, cap.binding)) {
          changedFields = bindingChangedFields(now.binding, cap.binding);
          return refuse("binding_changed");
        }
        if (expected && !same(now.binding, expected)) {
          changedFields = bindingChangedFields(now.binding, expected);
          return refuse("binding_changed");
        }
        if (!allowed(cap.binding, body.repository)) return refuse("repository_outside_binding");
        return now;
      }

      reason = "enrolment_unavailable";
      const before = await authority.withOwner(grant.sandbox_id, grant.binding.ownerId, (tx, scope) =>
        checkBinding(tx, scope.epoch),
      );
      reason = "github_connection_check_failed";
      const access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, grant.binding.ownerId);
      if (access.status !== "connected") return refuse(`github_connection_${access.status}`);
      if (access.identity.id !== before.binding.githubId) return refuse("github_identity_changed");

      reason = "enrolment_unavailable";
      const response = await authority.withOwner(grant.sandbox_id, grant.binding.ownerId, async (tx, scope) => {
        const now = await checkBinding(tx, scope.epoch, before.binding);
        reason = "token_delivery_failed";
        await issued(tx, now.binding, access.token);
        await tx.query(
          "update runtime_github_capabilities set acquisition_count=acquisition_count+1,last_accessed_at=now() where hash=$1",
          [capHash],
        );
        return Response.json({ token: access.token }, { headers });
      });
      try {
        const event = "runtime_github_credentials_issued";
        const tokenFingerprint = createHmac("sha256", Buffer.from(key, "base64"))
          .update(JSON.stringify(["armada/runtime/github/token-log/v1", grant.binding.ownerId, access.token]))
          .digest("hex")
          .slice(0, 32);
        console.info(
          JSON.stringify({
            level: "info",
            message: event,
            event,
            requestId: currentRequestId(),
            sandboxId,
            tokenFingerprint,
          }),
        );
      } catch {
        return response;
      }
      return response;
    } catch (error) {
      const denial = reason as AcquisitionDenial;
      const refused =
        error instanceof VaultError && error.code === "forbidden" && denial !== "github_connection_unavailable";
      const response = new Response(null, { status: refused ? 403 : 503, headers });
      try {
        const event = "runtime_github_credentials_denied";
        console.warn(
          JSON.stringify({
            level: "warn",
            message: event,
            event,
            requestId: currentRequestId(),
            sandboxId: sandboxId ?? null,
            reason,
            ...(changedFields?.length ? { changedFields } : {}),
          }),
        );
      } catch {
        return response;
      }
      return response;
    }
  };
  async function prepareLaunch(caller: Caller, id: string, assertClaim?: (tx: Sql) => Promise<void>) {
    const s = await owner(caller, id);
    if (usesHostLaunch(s.provider)) {
      const hasRepositories = await authority.withOwner(id, s.ownerId, async (tx) => {
        await assertClaim?.(tx);
        const docker = await readDockerLaunchManifest(tx, id);
        if (!docker) return denied();
        const manifest = JSON.parse(await decryptSecret(docker.request_enc, key));
        if (!matchesDockerLaunchRequestHash(manifest.request, docker.request_hash)) return denied();
        return Array.isArray(manifest.request?.repos ?? manifest.snapshotConfig?.repos);
      });
      if (!hasRepositories)
        return {
          status: "not_connected" as const,
          message: "This sandbox has no repository authorization.",
        };
    }
    const access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, s.ownerId);
    if (access.status !== "connected")
      return {
        status: access.status,
        message: access.status === "not_connected" ? GITHUB_CALLER_NOT_CONNECTED : access.message,
      };
    const result = await prepareOwned(id, s, access, assertClaim);
    return {
      status: result.status,
      login: result.login,
      ...(access.expiresAt ? { tokenExpiresAt: access.expiresAt.toISOString() } : {}),
    };
  }
  /** A resumed launch replays its recorded repository refresh and must not prepare GitHub again. A capability
   * delivered for this epoch proves the refresh ran with managed credentials. Otherwise only a definite
   * missing or revoked connection counts; any other state stays unavailable, never a proven refusal. */
  async function launchAccess(caller: Caller, id: string, assertClaim?: (tx: Sql) => Promise<void>) {
    const s = await owner(caller, id);
    const delivered = await authority.withOwner(id, s.ownerId, async (tx, scope) => {
      await assertClaim?.(tx);
      const { rows } = await tx.query(
        "select 1 from runtime_github_capabilities where sandbox_id=$1 and epoch=$2 and delivered_at is not null",
        [id, scope.epoch],
      );
      return rows.length > 0;
    });
    if (delivered)
      return {
        status: "connected" as const,
        login: (await options.github.store.getGitHubConnection(s.ownerId))?.login ?? "",
      };
    const access = await resolveGitHubAccess({ ...options.github, caller: "managed_runtime" }, s.ownerId);
    if (access.status === "not_connected") return { status: access.status, message: GITHUB_CALLER_NOT_CONNECTED };
    if (access.status === "revoked") return { status: access.status, message: access.message };
    return {
      status: "unavailable" as const,
      message: "GitHub access for this launch could not be confirmed. Launch again shortly.",
    };
  }
  return { prepare, prepareTurn, prepareLaunch, launchAccess, status, preflight, preflightRepositories, route };
}

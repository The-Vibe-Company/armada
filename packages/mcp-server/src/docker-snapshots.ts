import { createHash, randomUUID } from "node:crypto";
import {
  DOCKER_SNAPSHOT_FAILURE_MESSAGES,
  normalizeGitHubGoldenConfig,
  officialSandboxImage,
  parseSnapshotConfig,
  VERSION,
} from "@armada/core";
import { deleteDockerSnapshot } from "@armada/core/contract";
import {
  DOCKER_SNAPSHOT_BUILD_PHASES,
  type DockerSnapshotBuildProgress,
  MAX_DOCKER_SNAPSHOT_BUILD_MS,
} from "@armada/core/docker";
import {
  encodeDockerSnapshotTokens,
  GitHubAuthError,
  type GitHubInstallationApp,
  type GitHubResolveDeps,
  goldenGitHubAdapter,
  resolveGitHubAccess,
  SNAPSHOT_BASELINE_VERSION,
  type Sql,
  VaultError,
} from "@armada/core/server";
import { parseDockerSnapshotBuildProgress } from "../../core/src/docker-snapshot.ts";
import { isRecord } from "../../core/src/record.ts";
import type { Caller } from "./caller.ts";
import { admitDockerDisk, DockerHostDraining } from "./docker-capacity.ts";
import { hostDrainingSql } from "./docker-host-drain.ts";
import { createDockerHostStore } from "./docker-host-store.ts";
import { DockerHostUpgradeRequired, supportsDockerHostProtocol } from "./docker-host-version.ts";
import { SNAPSHOT_COLUMNS, type SnapshotRow, snapshotRecord } from "./docker-snapshot-data.ts";
import { observeProviderCall } from "./request-observability.ts";
import { scopedRuntimeSql as scopedSql } from "./runtime-enrolment.ts";
import { EVENT_NOTIFY_CHANNEL, SNAPSHOT_PROGRESS_NOTIFY_PREFIX } from "./wake-bus.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const invalid = () => new VaultError("invalid", "Invalid snapshot request.");
const progressById = new Map<
  string,
  {
    generation: string;
    expiresAt: number;
    receivedAt: number;
    progress: DockerSnapshotBuildProgress;
  }
>();

export function receiveDockerSnapshotProgress(payload: string) {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return;
  }
  if (!isRecord(value)) return;
  const { id, generation, expiresAt } = value;
  const progress = parseDockerSnapshotBuildProgress(value.progress);
  const now = Date.now();
  if (
    typeof id !== "string" ||
    !uuid.test(id) ||
    typeof generation !== "string" ||
    !uuid.test(generation) ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    !progress
  )
    return;
  const previous = progressById.get(id);
  if (
    previous?.generation === generation &&
    DOCKER_SNAPSHOT_BUILD_PHASES.indexOf(previous.progress.phase) >=
      DOCKER_SNAPSHOT_BUILD_PHASES.indexOf(progress.phase)
  )
    return;
  for (const [id, report] of progressById) if (report.expiresAt <= now) progressById.delete(id);
  if (!previous && progressById.size >= 4096) progressById.delete(progressById.keys().next().value!);
  progressById.set(id, { generation, expiresAt, progress, receivedAt: performance.now() });
}

export function createDockerSnapshots(
  sql: Sql,
  key: string,
  options: { enabled: boolean; github: GitHubResolveDeps; installationApp: GitHubInstallationApp | null },
) {
  async function reportProgress(
    token: string,
    installationId: string,
    id: string,
    generation: string,
    progress: DockerSnapshotBuildProgress,
  ) {
    const row = (
      await sql.query<Pick<SnapshotRow, "build_expires_at">>(
        `select s.build_expires_at from public.docker_snapshots s
       join public.docker_hosts h on h.id=s.host_id and h.org_id=s.org_id
       join public.docker_host_jobs j on j.snapshot_id=s.id and j.host_id=h.id and j.request_id=$1
       join public.members m on m.org_id=h.org_id and m.user_id=h.owner_id
       where s.id=$1 and s.generation=$2 and s.installation_id=$3 and h.installation_id=$3
         and h.hash=$4 and h.revoked_at is null and j.bound_operation='buildSnapshot' and j.outcome is null
         and s.status='building' and s.build_expires_at>now()`,
        [id, generation, installationId, createHash("sha256").update(token).digest("hex")],
      )
    ).rows[0];
    if (!row) return false;

    const payload = JSON.stringify({ id, generation, progress, expiresAt: new Date(row.build_expires_at).getTime() });
    receiveDockerSnapshotProgress(payload);
    await sql.query("select pg_catalog.pg_notify($1,$2)", [
      EVENT_NOTIFY_CHANNEL,
      SNAPSHOT_PROGRESS_NOTIFY_PREFIX + payload,
    ]);
    return true;
  }

  function snapshotWithProgress(row: SnapshotRow) {
    const snapshot = snapshotRecord(row);
    if (snapshot.status !== "building") {
      progressById.delete(row.id);
      return snapshot;
    }
    const latest = progressById.get(row.id);
    if (!latest || latest.generation !== row.generation) return snapshot;
    const elapsedMs = Math.min(
      MAX_DOCKER_SNAPSHOT_BUILD_MS,
      latest.progress.elapsedMs + Math.floor(performance.now() - latest.receivedAt),
    );
    return { ...snapshot, progress: { phase: latest.progress.phase, elapsedMs } };
  }

  async function command(caller: Caller, operation: string, body: Record<string, unknown>) {
    if (operation === "delete") {
      const parsed = deleteDockerSnapshot.input.body.safeParse(body);
      if (!parsed.success) throw invalid();
      return retireSnapshot(sql, caller, parsed.data);
    }
    let rebuildOf: string | undefined;
    const org = body.org;
    if (typeof org !== "string" || !uuid.test(org) || !caller.orgs.some((m) => m.orgId === org)) throw invalid();
    const membership = (
      await sql.query<{ role: "admin" | "member" }>("select role from public.members where org_id=$1 and user_id=$2", [
        org,
        caller.userId,
      ])
    ).rows[0];
    if (!membership) throw new VaultError("forbidden", "Snapshot access denied.");
    const actor = { orgId: org, userId: caller.userId };
    const read = async (id?: string, includeRetired = false) =>
      (
        await sql.query<SnapshotRow>(
          `select ${SNAPSHOT_COLUMNS} from public.docker_snapshots s join public.docker_hosts h on h.id=s.host_id and h.org_id=s.org_id
      where s.org_id=$1 and ($4 or not (s.config ? '_retiredImage')) and (s.visibility='org' or s.owner_id=$2) and ($3::uuid is null or s.id=$3) order by s.created_at desc`,
          [org, caller.userId, id ?? null, includeRetired],
        )
      ).rows;
    if (operation === "list") {
      if (Object.keys(body).some((k) => !["org"].includes(k))) throw invalid();
      return { snapshots: (await read()).map(snapshotWithProgress), currentVersion: VERSION };
    }
    if (operation === "get") {
      if (
        Object.keys(body).some((k) => !["org", "id"].includes(k)) ||
        typeof body.id !== "string" ||
        !uuid.test(body.id)
      )
        throw invalid();
      const row = (await read(body.id))[0];
      if (!row) throw new VaultError("not_found", "Snapshot not found.");
      return { snapshot: snapshotWithProgress(row), currentVersion: VERSION };
    }
    if (operation === "rebuild") {
      if (
        Object.keys(body).some((k) => !["org", "id", "requestId"].includes(k)) ||
        typeof body.id !== "string" ||
        !uuid.test(body.id) ||
        typeof body.requestId !== "string" ||
        !uuid.test(body.requestId) ||
        body.id === body.requestId
      )
        throw invalid();
      const source = (await read(body.id))[0];
      if (!source) throw new VaultError("not_found", "Snapshot not found.");
      // A retried request already exists and is replayed; a new rebuild on a draining host names the uninstall.
      if (source.host_draining && !(await read(body.requestId)).length) throw new DockerHostDraining();
      if (source.status !== "ready" || (!snapshotRecord(source).hostAvailable && !(await read(body.requestId)).length))
        throw new VaultError("conflict", "Rebuild needs a ready snapshot on its original available host.");
      // Reuse all authorization, current GitHub access, secret scan and publication fences.
      // A new immutable snapshot is published; the original remains usable throughout.
      rebuildOf = source.id;
      body = {
        org,
        hostId: source.host_id,
        requestId: body.requestId,
        name: source.name,
        visibility: source.visibility,
        config: source.config,
      };
      operation = "create";
    }
    if (operation === "create" && options.enabled !== true)
      throw new VaultError("unavailable", "Docker snapshot building is disabled.");
    if (
      operation !== "create" ||
      Object.keys(body).some((k) => !["org", "hostId", "requestId", "name", "visibility", "config"].includes(k))
    )
      throw invalid();
    if (
      typeof body.hostId !== "string" ||
      !uuid.test(body.hostId) ||
      typeof body.requestId !== "string" ||
      !uuid.test(body.requestId) ||
      typeof body.name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(body.name) ||
      (body.visibility !== undefined && body.visibility !== "private" && body.visibility !== "org")
    )
      throw invalid();
    const visibility = body.visibility ?? "private";
    if (visibility === "org" && membership.role !== "admin")
      throw new VaultError("forbidden", "Only an administrator can publish an organization snapshot.");
    const requestedConfig = parseSnapshotConfig(body.config),
      id = body.requestId,
      hostId = body.hostId,
      name = body.name;
    const request = { org, hostId, name, visibility, config: requestedConfig, ...(rebuildOf ? { rebuildOf } : {}) };
    const hashRequest = (payload: object) => createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const digest = hashRequest({ ...request, resolveDefaultBranch: true });
    // The old parser inserted main for a missing branch before it hashed the request.
    const legacyDigest = hashRequest({
      ...request,
      config: {
        ...requestedConfig,
        repos: requestedConfig.repos.map((repo) => ({ ...repo, branch: repo.branch ?? "main" })),
      },
    });
    const known = (await read(id, true))[0];
    if (known) {
      if (known.owner_id !== caller.userId || (known.request_hash !== digest && known.request_hash !== legacyDigest))
        throw new VaultError("conflict", "Snapshot request changed.");
      if (Object.hasOwn(known.config, "_retiredImage"))
        throw new VaultError("conflict", "This snapshot request was retired. Use a new request ID.");
      return { snapshot: snapshotRecord(known) };
    }
    const baseImage = officialSandboxImage();
    const target = (
      await sql.query<{ id: string; draining: boolean; daemon_protocol: number | null }>(
        `select h.id,h.daemon_protocol,${hostDrainingSql("h")} as draining from public.docker_hosts h join public.members m on m.org_id=h.org_id and m.user_id=h.owner_id where h.id=$1 and h.org_id=$2 and h.hash is not null and h.registration_hash is null and h.revoked_at is null`,
        [hostId, org],
      )
    ).rows[0];
    if (!target) throw new VaultError("not_found", "Host unavailable.");
    if (target.draining) throw new DockerHostDraining();
    if (!supportsDockerHostProtocol(target.daemon_protocol)) throw new DockerHostUpgradeRequired();
    const authorizer = goldenGitHubAdapter({
      app: options.installationApp,
      ...(options.github.fetch ? { fetch: options.github.fetch } : {}),
      accessToken: async () => {
        const access = await resolveGitHubAccess(
          { ...options.github, caller: "golden_create", minimumLifetimeMs: 3600000 },
          caller.userId,
        );
        if (access.status !== "connected")
          throw new VaultError("forbidden", "Connect GitHub before building a snapshot.");
        return access.token;
      },
    });
    const normalized = normalizeGitHubGoldenConfig(requestedConfig);
    const authorized = await authorizer.authorize(
      { ...actor, role: membership.role },
      visibility,
      normalized.repos.map((r) => `${r.owner}/${r.repo}`),
    );
    if (authorized.repos.length !== normalized.repos.length || !authorized.repos.length) {
      throw new VaultError("invalid", "Authorized repositories did not match the snapshot request.");
    }
    const config = {
      ...requestedConfig,
      repos: requestedConfig.repos.map((repo, index) => ({
        ...repo,
        branch: repo.branch ?? authorized.repos[index]!.branch,
      })),
    };
    if (!sql.transaction) throw new VaultError("unavailable", "Snapshot admission unavailable.");
    const issued: { token: string; revoke(): Promise<void> }[] = [];
    const revokeIssued = () =>
      Promise.allSettled(issued.map((credential) => Promise.resolve().then(() => credential.revoke())));
    let token: string;
    try {
      token = await resolveSnapshotBuildToken(authorizer, normalized.repos, authorized, issued);
    } catch (error) {
      await revokeIssued();
      throw error;
    }
    let newlyEnqueued = false;
    // Host work is admitted only here: list, get and replays of a known request read the database.
    const admission = observeProviderCall(
      "docker",
      `snapshot.${rebuildOf ? "rebuild" : "create"}`,
      () =>
        sql.transaction!(async (tx) => {
          newlyEnqueued = false;
          await tx.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`docker-snapshot:${id}`]);
          const hint = (
            await tx.query<{ owner_id: string }>("select owner_id from public.docker_hosts where id=$1 and org_id=$2", [
              hostId,
              org,
            ])
          ).rows[0];
          if (!hint) throw new VaultError("not_found", "Host not found.");
          const members = await tx.query<{ user_id: string; role: string }>(
            "select user_id,role from public.members where org_id=$1 and user_id in ($2,$3) order by user_id for update",
            [org, caller.userId, hint.owner_id],
          );
          if (
            !members.rows.some((m) => m.user_id === hint.owner_id) ||
            !members.rows.some((m) => m.user_id === caller.userId && (visibility === "private" || m.role === "admin"))
          )
            throw new VaultError("forbidden", "Snapshot admission denied.");
          const host = (
            await tx.query<{
              installation_id: string;
              draining: boolean;
              daemon_protocol: number | null;
            }>(
              `select installation_id,daemon_protocol,${hostDrainingSql("docker_hosts")} as draining from public.docker_hosts where id=$1 and org_id=$2 and owner_id=$3 and hash is not null and revoked_at is null for update`,
              [hostId, org, hint.owner_id],
            )
          ).rows[0];
          if (!host) throw new VaultError("not_found", "Host unavailable.");
          if (host.draining) throw new DockerHostDraining();
          const previous = (await tx.query<SnapshotRow>("select * from public.docker_snapshots where id=$1", [id]))
            .rows[0];
          if (previous) {
            if (
              previous.owner_id !== caller.userId ||
              previous.org_id !== org ||
              Object.hasOwn(previous.config, "_retiredImage") ||
              (previous.request_hash !== digest && previous.request_hash !== legacyDigest)
            )
              throw new VaultError("conflict", "Snapshot request changed.");
            return;
          }
          if (!supportsDockerHostProtocol(host.daemon_protocol)) throw new DockerHostUpgradeRequired();
          await admitDockerDisk(tx, hostId);
          await tx.query(
            "update public.docker_snapshots set status='failed',image_id=null,failure_reason=$2 where host_id=$1 and status='building' and build_expires_at<=now()",
            [hostId, DOCKER_SNAPSHOT_FAILURE_MESSAGES.expired],
          );
          await tx.query(
            "update public.docker_host_jobs j set outcome='failed',completed_at=now() from public.docker_snapshots s where j.snapshot_id=s.id and j.host_id=$1 and j.outcome is null and s.status='failed'",
            [hostId],
          );
          if (
            (
              await tx.query(
                "select id from public.docker_snapshots where host_id=$1 and status='building' and build_expires_at>now() limit 1",
                [hostId],
              )
            ).rows.length
          )
            throw new VaultError(
              "conflict",
              "This host is already building a snapshot. Retry after that build finishes.",
            );
          const epochs = (
            await tx.query<{ actor: string; issuer: string }>(
              "select a.epoch::text as actor,i.epoch::text as issuer from public.mcp_actor_epochs a join public.mcp_actor_epochs i on i.org_id=a.org_id and i.user_id=$3 where a.org_id=$1 and a.user_id=$2",
              [org, caller.userId, hint.owner_id],
            )
          ).rows[0];
          if (!epochs) throw new VaultError("forbidden", "Snapshot authority unavailable.");
          const generation = randomUUID(),
            end = Date.now() + 3600000;
          await tx.query(
            `insert into public.docker_snapshots(id,org_id,owner_id,host_id,installation_id,name,visibility,config,request_hash,actor_epoch,issuer_epoch,generation,base_image,build_expires_at,built_on_version,required_baseline_version)
        values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [
              id,
              org,
              caller.userId,
              hostId,
              host.installation_id,
              name,
              visibility,
              JSON.stringify(config),
              digest,
              epochs.actor,
              epochs.issuer,
              generation,
              baseImage,
              new Date(end),
              VERSION,
              SNAPSHOT_BASELINE_VERSION,
            ],
          );
          await createDockerHostStore(scopedSql(tx), key).enqueueSnapshot(actor, hostId, {
            requestId: id,
            operation: "buildSnapshot",
            request: { sandboxId: id, generation, image: baseImage, ttlSeconds: 3600, expiresAt: end },
            build: { id, ownerId: caller.userId, visibility, config, token, armadaVersion: VERSION },
          });
          newlyEnqueued = true;
        }),
      undefined,
      // A replay found in the database queues nothing, so it is not a provider call.
      { replayable: true },
    );
    let enqueued = false;
    try {
      await admission;
      enqueued = newlyEnqueued;
    } finally {
      // WARNING: Queued Docker snapshot jobs run asynchronously on the remote host; only revoke tokens when no job was enqueued.
      if (!enqueued) await revokeIssued();
    }
    const row = (await read(id))[0];
    if (!row) throw new VaultError("unavailable", "Snapshot outcome unknown; retry the same request ID.");
    return { snapshot: snapshotRecord(row), currentVersion: VERSION };
  }
  return { command, reportProgress };
}
export type DockerSnapshots = ReturnType<typeof createDockerSnapshots>;

async function retireSnapshot(sql: Sql, caller: Caller, { org, id }: { org: string; id: string }) {
  if (!caller.orgs.some((m) => m.orgId === org)) throw new VaultError("not_found", "Snapshot not found.");
  if (!sql.transaction) throw new VaultError("unavailable", "Snapshot retirement unavailable.");
  return sql.transaction(async (tx) => {
    const member = (
      await tx.query<{ role: string }>("select role from public.members where org_id=$1 and user_id=$2 for share", [
        org,
        caller.userId,
      ])
    ).rows[0];
    if (!member) throw new VaultError("forbidden", "Snapshot access denied.");
    const row = (
      await tx.query<Pick<SnapshotRow, "host_id" | "owner_id">>(
        "select host_id,owner_id from public.docker_snapshots where id=$1 and org_id=$2 and (owner_id=$3 or visibility='org')",
        [id, org, caller.userId],
      )
    ).rows[0];
    if (!row) throw new VaultError("not_found", "Snapshot not found.");
    if (row.owner_id !== caller.userId && member.role !== "admin")
      throw new VaultError("forbidden", "Only the snapshot owner or an organization administrator can remove it.");
    // WARNING: Launch reservation, mailbox publication and image collection must share this host lock.
    await tx.query("select id from public.docker_hosts where id=$1 and org_id=$2 for update", [row.host_id, org]);
    const snapshot = (
      await tx.query<{ building: boolean; retired: boolean; used: boolean }>(
        `select s.status='building' and s.build_expires_at>now() as building, s.config ? '_retiredImage' as retired, exists(
        select 1 from public.sandboxes b where b.deleted_at is null
        and (b.docker_snapshot_id=s.id or (b.docker_host_id=s.host_id and b.docker_installation_id=s.installation_id and b.docker_image=s.image_id))
      ) as used from public.docker_snapshots s where s.id=$1`,
        [id],
      )
    ).rows[0];
    if (!snapshot) throw new VaultError("not_found", "Snapshot not found.");
    if (snapshot.retired) return { deleted: true as const };
    if (snapshot.building || snapshot.used)
      throw new VaultError(
        "conflict",
        snapshot.used ? "A sandbox still uses this snapshot." : "This snapshot is still building.",
      );
    await tx.query(
      `update public.docker_snapshots set status='failed', config=config || jsonb_build_object('_retiredImage',image_id),
           image_id=null, baseline_version=null
       where id=$1`,
      [id],
    );
    return { deleted: true as const };
  });
}

async function resolveSnapshotBuildToken(
  authorizer: ReturnType<typeof goldenGitHubAdapter>,
  requestedRepos: readonly { owner: string; repo: string }[],
  authorized: Awaited<ReturnType<ReturnType<typeof goldenGitHubAdapter>["authorize"]>>,
  issued: { token: string; revoke(): Promise<void> }[],
) {
  const installationTokens = new Map<number, string>();
  if (authorizer.mint) {
    for (const installationId of new Set(
      authorized.repos.map((r) => r.installationId).filter((installationId) => installationId > 0),
    )) {
      const repoIds = [
        ...new Set(authorized.repos.filter((r) => r.installationId === installationId).map((r) => r.id)),
      ];
      let credential: { token: string; revoke(): Promise<void> };
      try {
        credential = await authorizer.mint(installationId, repoIds);
      } catch (error) {
        if (error instanceof GitHubAuthError && error.code === "unavailable") {
          throw new VaultError(
            "unavailable",
            "GitHub could not issue repository checkout credentials. Retry when GitHub is available.",
          );
        }
        throw new VaultError(
          "forbidden",
          "GitHub could not issue repository checkout credentials. Ask an administrator to verify the configured App signing key and repository installation access, then rebuild.",
        );
      }
      issued.push(credential);
      installationTokens.set(installationId, credential.token);
    }
  }
  const tokenEntries = authorized.repos.map((repo, index) => {
    const scope = `${requestedRepos[index]!.owner}/${requestedRepos[index]!.repo}`;
    if (authorizer.mint && repo.installationId > 0) {
      const scopedToken = installationTokens.get(repo.installationId);
      if (!scopedToken) {
        throw new VaultError(
          "forbidden",
          "The authorized GitHub installation has no checkout credential. Reconnect GitHub and retry.",
        );
      }
      return { scope, token: scopedToken };
    }
    return { scope, token: authorized.token };
  });
  const distinctTokens = new Set(tokenEntries.map((entry) => entry.token));
  if (distinctTokens.size === 1 && installationTokens.size <= 1) {
    return tokenEntries[0]!.token;
  }
  try {
    return encodeDockerSnapshotTokens(tokenEntries);
  } catch {
    throw new VaultError("invalid", "Snapshot repository credentials could not be encoded for the Docker host.");
  }
}

import { randomUUID } from "node:crypto";
import { decodeGitWork, decryptSecret, encryptSecret, parseGoldenConfig, type Sql } from "@armada/core/server";
import type { Caller } from "./caller.ts";
import { matchesDockerLaunchRequestHash } from "./docker-launch-identity.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { resourceSql } from "./resource-sql.ts";
import { createRuntimeCommands, RuntimeCommandRefused, readRuntimeCommandSuccess } from "./runtime-commands.ts";
import { createRuntimeEnrolments, RuntimeEnrolmentDenied, type RuntimeOwnerScope } from "./runtime-enrolment.ts";
import { consumeRuntimeRead } from "./runtime-reads.ts";
import { SANDBOX_VISIBLE } from "./sandbox-visibility.ts";
import { ToolApiError } from "./tool-api.ts";
import { replaceHostWorkRecovery } from "./work-preservation.ts";

type Capture = {
  request_enc: Uint8Array<ArrayBuffer> | null;
  sealed_digest: string;
  request_hash: string;
  actor_epoch: string;
  previous: string | null;
};

function refused(): never {
  throw new ToolApiError("conflict", "Work cannot be saved for this sandbox in its current state.");
}

async function repositories(row: Capture, key: string) {
  if (!row.request_enc) refused();
  try {
    const manifest = JSON.parse(await decryptSecret(row.request_enc, key));
    const request = manifest?.request;
    if (
      !matchesDockerLaunchRequestHash(request, row.request_hash) ||
      (request.secrets !== undefined && (!Array.isArray(request.secrets) || request.secrets.length))
    )
      refused();
    const repos = request.repos ?? manifest.snapshotConfig?.repos;
    if (!Array.isArray(repos) || repos.some((r) => typeof r?.dir !== "string")) refused();
    return parseGoldenConfig({ repos, init: [] }).repos.map((r) => r.dir);
  } catch {
    return refused();
  }
}

export function createGitWorkSaver(sql: Sql, key: string, clock?: Parameters<typeof createRuntimeCommands>[2]) {
  return async (caller: Caller, id: string, request?: AbortSignal) => {
    const now = clock ? () => clock.now() : Date.now;
    const deadline = now() + 20_000;
    const timeout = AbortSignal.timeout(20_000);
    const signal = request ? AbortSignal.any([request, timeout]) : timeout;
    const expired = () => now() >= deadline;
    const limited = resourceSql(sql, { signal, expired });
    const authority = createRuntimeEnrolments(limited, key);
    const commands = createRuntimeCommands(authority, key, clock);
    const current = async (tx: Sql, scope: RuntimeOwnerScope, includeRequest = false) => {
      if (expired() || signal.aborted || !usesHostLaunch(scope.provider)) refused();
      const { rows } = await tx.query<Capture>(
        `select d.request_hash,case when $6::boolean then d.request_enc end as request_enc,
           encode(sha256(d.request_enc),'hex') as sealed_digest,d.actor_epoch::text,
           (select id::text from public.sandbox_work_recovery w where w.sandbox_id=s.id
              order by created_at desc,id desc limit 1) as previous
         from public.sandboxes s join public.docker_launch_manifests d on d.sandbox_id=s.id
         join public.mcp_actor_epochs e on e.org_id=s.org_id and e.user_id=s.owner_id and e.epoch=d.actor_epoch
         where ${SANDBOX_VISIBLE} and s.owner_id=$2 and s.id=$3 and s.lifecycle_generation=$4
           and s.status in ('ready','running') and not s.application_secret_tainted
           and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>clock_timestamp()
           and d.result_enc is not null and d.request_enc is not null
           and not exists(select 1 from public.runtime_checkpoints c where c.sandbox_id=s.id and c.epoch=$5)
           and not exists(select 1 from public.template_launch_requests r where r.sandbox_id=s.id
             and coalesce(r.manifest->'definition'->'secrets','[]'::jsonb) not in ('[]'::jsonb,'null'::jsonb))`,
        [caller.orgs.map((o) => o.orgId), caller.userId, id, scope.lifecycleGeneration, scope.epoch, includeRequest],
      );
      if (rows.length !== 1 || !rows[0]) refused();
      return rows[0];
    };
    let admitted = false;
    try {
      const { scope, initial } = await authority.withOwner(id, caller.userId, async (tx, scope) => ({
        scope,
        initial: await current(tx, scope, true),
      }));
      admitted = true;
      const directories = await repositories(initial, key);
      const assertClaim = async (tx: Sql) => {
        const row = await current(tx, scope);
        if (
          row.previous !== initial.previous ||
          row.actor_epoch !== initial.actor_epoch ||
          row.request_hash !== initial.request_hash ||
          row.sealed_digest !== initial.sealed_digest
        )
          refused();
      };
      const requestId = `outputs_${deadline}_git_${randomUUID().replaceAll("-", "")}`;
      const reply = await commands.call(
        caller.userId,
        { version: 1, op: "readGitWork", sandboxId: id, requestId, directories },
        {
          expectedEpoch: scope.epoch,
          signal,
          timeoutMs: deadline - now(),
          strictDeadline: true,
          assertClaim,
        },
      );
      const result = readRuntimeCommandSuccess(reply, scope.epoch, requestId);
      await consumeRuntimeRead(limited, key, id, reply, "output_consumed");
      if (!result || expired() || signal.aborted) refused();
      const clean = result.status === "clean" && Object.keys(result).length === 1;
      if (result.status === "failed" && result.reason === "size_limit")
        throw new ToolApiError("conflict", "Git work exceeds the 2 MiB archive or 720 KiB compressed limit.");
      const work = clean ? null : await decodeGitWork(result, directories);
      if (!clean && !work) refused();
      const encrypted = work ? await encryptSecret(work.storage, key) : null;
      return await authority.withOwner(
        id,
        caller.userId,
        async (tx, active) => {
          if (active.epoch !== scope.epoch) refused();
          await assertClaim(tx);
          const generation = scope.lifecycleGeneration;
          if (!work || !encrypted)
            return { status: "clean" as const, generation, previous_recovery_id: initial.previous };
          const saved = await replaceHostWorkRecovery(tx, id, encrypted);
          return { status: "saved" as const, generation, bytes: work.bytes, sha256: work.sha256, ...saved };
        },
        scope.lifecycleGeneration,
      );
    } catch (error) {
      if (error instanceof ToolApiError) throw error;
      if (!admitted && error instanceof RuntimeEnrolmentDenied)
        throw new ToolApiError("not_found", "No such accessible sandbox.");
      if (error instanceof RuntimeCommandRefused || error instanceof RuntimeEnrolmentDenied) return refused();
      throw new ToolApiError(
        "unavailable",
        "Work save unconfirmed. Check the latest private archive before trying again.",
      );
    }
  };
}

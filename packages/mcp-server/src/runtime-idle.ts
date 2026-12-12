import { HARNESS_CAPABILITIES, type Harness } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { isSandboxPlacementProvider, type Sql } from "@armada/core/server";
import { hostDrainingSql } from "./docker-host-drain.ts";
import { supportsDockerHostProtocol } from "./docker-host-version.ts";
import { mergedWorkProof } from "./merged-work.ts";
import { unresolvedModalLaunch } from "./modal-launch-handoff.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import { dispatchableRuntimeCommand } from "./runtime-authority-extension.ts";
import type { RuntimeCheckpoint } from "./runtime-checkpoint.ts";
import { expiredOutputRead } from "./runtime-commands.ts";
import { projectRuntimeIdle } from "./runtime-idle-evidence.ts";
import { admitCheckpointedIdleStop, admitDirectIdleStop, settleRuntimeTurn } from "./sandbox-lifecycle.ts";

const BATCH_LIMIT = 20;
const IDLE_CONCURRENCY = 2;

type IdleCheck =
  | { idle: true; mergeStop: boolean }
  | { idle: false; reason: "target_changed" | "unsupported" | "command_pending" | "not_idle" | "active_relay" };

class RuntimeNotIdleError extends Error {
  constructor(readonly reason: Exclude<IdleCheck, { idle: true }>["reason"]) {
    super(`Runtime is not idle (${reason}).`);
  }
}

/** The checkpoint transaction owns the sandbox row before rechecking idle. Its durable
 * intent fences sends before any RPC; uncertainty never dispatches a compute stop. */
export function createRuntimeIdle(
  sql: Sql,
  key: string,
  checkpoint: RuntimeCheckpoint,
  options: {
    delayMs?: number;
    now?: () => number;
    hasActiveRelay?: (sandboxId: string) => boolean;
    dockerStop?: (actor: { userId: string; orgId: string }, id: string, checkpointRequest: string) => Promise<unknown>;
    dockerDirectStop?: (tx: Sql, actor: { userId: string; orgId: string }, id: string) => Promise<unknown>;
  } = {},
) {
  const delay = options.delayMs ?? 600_000;
  if (!Number.isSafeInteger(delay) || delay < 1) throw Error("Invalid runtime idle delay.");
  const now = options.now ?? Date.now;
  let next = 0;
  let cursor: string | null = null;
  const pending = new Set<Promise<unknown>>();
  const supportsIdleStop = (provider: string, harness: Harness) =>
    HARNESS_CAPABILITIES[harness].resume && isSandboxPlacementProvider(provider) && capabilities(provider).idleStop;
  async function checkIdle(tx: Sql, id: string, generation: string, requestId: string | null) {
    const target = (
      await tx.query<{
        provider: string;
        harness: Harness;
        task_prompt_id: string | null;
        idle_stop_seconds: number | null;
        merge_proof: boolean;
        request_id: string | null;
        merge_stop: boolean | null;
        busy: boolean;
        last_activity: number | null;
        eligible: boolean | null;
      }>(
        `select s.provider,s.harness,s.task_prompt_id,s.idle_stop_seconds,${mergedWorkProof("s")} as merge_proof,p.request_id::text,p.merge_stop,
         exists(select 1 from public.runtime_commands cmd
           where cmd.sandbox_id=s.id and cmd.epoch=r.epoch and cmd.result_enc is null
             and not ${expiredOutputRead("cmd.request_id", "$3")}
             and ${dispatchableRuntimeCommand("cmd.sandbox_id", "cmd.epoch", "cmd.request_id")}) as busy,
         e.last_activity,
         (not e.unknown_turn
          and e.sequence=(select coalesce(max(sequence),0) from public.runtime_events where sandbox_id=s.id)
          and exists(select 1 from public.runtime_idle_turns where sandbox_id=s.id and prompt_id=s.task_prompt_id and settled)
          and not exists(select 1 from public.runtime_idle_turns where sandbox_id=s.id and not settled)) as eligible
         from public.sandboxes s
         join public.runtime_enrolments r on r.sandbox_id=s.id
         left join public.runtime_checkpoints p on p.sandbox_id=s.id and p.epoch=r.epoch
         left join public.runtime_idle_evidence e on e.sandbox_id=s.id
         where s.id=$1 and s.lifecycle_generation=$2 and r.lifecycle_generation=s.lifecycle_generation`,
        [id, generation, String(now())],
      )
    ).rows[0];
    if (!target?.task_prompt_id || target.request_id !== requestId)
      return { idle: false, reason: "target_changed" } satisfies IdleCheck;
    const effectiveDelay = target.idle_stop_seconds !== null ? target.idle_stop_seconds * 1000 : delay;
    // A committed checkpoint can leave the guest quiesced and mutations fenced.
    // The machine default controls fresh admission; the exact intent can still settle.
    const mergeStop = requestId === null ? target.merge_proof : target.merge_stop === true;
    const explicitIdleStop = target.idle_stop_seconds !== null && HARNESS_CAPABILITIES[target.harness].resume;
    if (requestId === null && !mergeStop && !explicitIdleStop && !supportsIdleStop(target.provider, target.harness))
      return { idle: false, reason: "unsupported" } satisfies IdleCheck;
    if (target.busy) return { idle: false, reason: "command_pending" } satisfies IdleCheck;
    if (
      !target.eligible ||
      target.last_activity === null ||
      target.last_activity <= 0 ||
      (!mergeStop && now() - target.last_activity < effectiveDelay)
    )
      return { idle: false, reason: "not_idle" } satisfies IdleCheck;
    if (!mergeStop && options.hasActiveRelay?.(id)) return { idle: false, reason: "active_relay" } satisfies IdleCheck;
    return { idle: true, mergeStop } satisfies IdleCheck;
  }
  async function guard(tx: Sql, id: string, generation: string, requestId: string | null) {
    const result = await checkIdle(tx, id, generation, requestId);
    if (!result.idle) throw new RuntimeNotIdleError(result.reason);
    return result.mergeStop;
  }
  return {
    async drain() {
      await Promise.allSettled([...pending]);
    },
    async reconcileOne(signal: AbortSignal) {
      signal.throwIfAborted();
      if (now() < next || pending.size) return false;
      next = now() + 60_000;
      let more = false;
      const work = (async () => {
        const rows = (
          await sql.query<{
            id: string;
            generation: string;
            owner_id: string;
            org_id: string;
            provider: string;
            status: string;
            harness: Harness;
            task_prompt_id: string | null;
            application_secret_tainted: boolean;
            idle_stop_seconds: number | null;
            merge_proof: boolean;
            has_merge_proof: boolean;
            merge_stop: boolean | null;
            daemon_protocol: number | null;
            request_id: string | null;
            last_activity: number | null;
            has_evidence: boolean;
            has_events: boolean;
          }>(
            `select s.id,s.lifecycle_generation::text as generation,s.owner_id,s.org_id,s.provider::text,s.status::text as status,s.harness::text as harness,
             s.task_prompt_id,s.application_secret_tainted,s.idle_stop_seconds,${mergedWorkProof("s")} as merge_proof,
             (s.stop_when_work_merged and s.pull_request_merge_proof is not null) as has_merge_proof,
             p.merge_stop,h.daemon_protocol,p.request_id::text,
             e.last_activity,e.sandbox_id is not null as has_evidence,
             exists(select 1 from public.runtime_events ev where ev.sandbox_id=s.id) as has_events
             from public.sandboxes s
           join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
           join public.runtime_enrolments r on r.sandbox_id=s.id
           left join public.runtime_checkpoints p on p.sandbox_id=s.id and p.epoch=r.epoch
           left join public.runtime_idle_evidence e on e.sandbox_id=s.id
           left join public.docker_hosts h on h.id=s.docker_host_id and h.installation_id=s.docker_installation_id
             and h.hash is not null and h.revoked_at is null and h.registration_hash is null and not ${hostDrainingSql("h")}
             and exists(select 1 from public.members hm where hm.org_id=h.org_id and hm.user_id=h.owner_id)
           where (s.boat_runtime or (s.provider='modal' and s.runtime_transport='dialout') or (s.provider='docker' and $2::boolean))
           and s.status in ('ready','running') and s.stop_requested_at is null
           and not ${unresolvedModalLaunch("s")}
           and not exists(select 1 from public.jobs j where j.sandbox_id=s.id
             and j.generation=s.lifecycle_generation and j.kind='stop' and j.state in ('queued','leased'))
           and s.expires_at>now() and (not s.application_secret_tainted or s.idle_stop_seconds is not null)
           and s.activity_lease_id is null and (s.reconcile_lease_until is null or s.reconcile_lease_until<now())
           and ($1::uuid is null or s.id>$1::uuid)
           order by s.id limit ${BATCH_LIMIT}`,
            [cursor, options.dockerStop !== undefined || options.dockerDirectStop !== undefined],
          )
        ).rows;
        const remaining = rows.values();
        const consume = async () => {
          for (const row of remaining) {
            if (signal.aborted) return;
            cursor = row.id;
            if (usesHostLaunch(row.provider) && !supportsDockerHostProtocol(row.daemon_protocol)) continue;
            const rowDelay = row.idle_stop_seconds !== null ? row.idle_stop_seconds * 1000 : delay;
            const directStop =
              row.idle_stop_seconds !== null &&
              (row.application_secret_tainted || !HARNESS_CAPABILITIES[row.harness].resume);
            const mergeStop =
              !row.application_secret_tainted && (row.request_id === null ? row.merge_proof : row.merge_stop === true);
            const needsLegacyUpgrade = !row.has_evidence && row.has_events;
            const canStop = directStop
              ? !usesHostLaunch(row.provider) || options.dockerDirectStop !== undefined
              : row.request_id !== null ||
                mergeStop ||
                (needsLegacyUpgrade && row.has_merge_proof) ||
                (row.idle_stop_seconds !== null &&
                  HARNESS_CAPABILITIES[row.harness].resume &&
                  (!usesHostLaunch(row.provider) || options.dockerStop !== undefined)) ||
                supportsIdleStop(row.provider, row.harness);
            const needsSettle = row.status === "running";
            if (!canStop && !needsSettle) continue;
            if (
              !needsSettle &&
              !needsLegacyUpgrade &&
              (!row.task_prompt_id ||
                (!mergeStop &&
                  (row.last_activity === null ||
                    row.last_activity <= 0 ||
                    now() - row.last_activity < rowDelay ||
                    options.hasActiveRelay?.(row.id))))
            )
              continue;
            try {
              // Avoid creating an intent unless idle; the authoritative check repeats
              // under checkpoint's admission lock, closing the send/exec race.
              // Upgrade pre-projection archives once, outside checkpoint admission.
              // Lock in the same order as ingestion so no committed events are lost.
              const { generation } = row;
              if (needsLegacyUpgrade || needsSettle) {
                const current = await sql.transaction!(async (tx) => {
                  const locked = await tx.query(
                    "select 1 from public.sandboxes where id=$1 and lifecycle_generation=$2 for update",
                    [row.id, generation],
                  );
                  if (!locked.rows.length) return false;
                  signal.throwIfAborted();
                  if (needsLegacyUpgrade) {
                    const legacy = (
                      await tx.query<{ sequence: string }>(
                        `select coalesce(max(sequence),0)::text as sequence from public.runtime_events
                       where sandbox_id=$1 and not exists
                         (select 1 from public.runtime_idle_evidence where sandbox_id=$1)`,
                        [row.id],
                      )
                    ).rows[0];
                    if (Number(legacy?.sequence) > 0)
                      await projectRuntimeIdle(tx, row.id, key, Number(legacy!.sequence), [], Number(legacy!.sequence));
                  }
                  if (needsSettle) await settleRuntimeTurn(tx, row.id, generation, key);
                  signal.throwIfAborted();
                  return true;
                });
                if (!current || !canStop) continue;
              }
              signal.throwIfAborted();
              if (directStop) {
                if (options.hasActiveRelay?.(row.id)) continue;
                await sql.transaction!(async (tx) => {
                  signal.throwIfAborted();
                  await admitDirectIdleStop(
                    tx,
                    row.id,
                    generation,
                    now(),
                    options.dockerDirectStop ? (t, actor) => options.dockerDirectStop!(t, actor, row.id) : undefined,
                  );
                  signal.throwIfAborted();
                });
                continue;
              }
              // A legacy/manual checkpoint has no merge-stop intent. It still
              // must pass the ordinary idle timer before this worker can stop it.
              const check = await checkIdle(sql, row.id, generation, row.request_id);
              if (!check.idle) continue;
              signal.throwIfAborted();
              const requestId = row.request_id ?? crypto.randomUUID();
              await checkpoint(
                { userId: row.owner_id, orgs: [{ orgId: row.org_id, role: "member" }], via: "service" },
                { id: row.id, request_id: requestId, runtimeVersion: 1 },
                (tx) => guard(tx, row.id, generation, row.request_id),
                { admission: signal, wait: signal },
              );
              signal.throwIfAborted();
              if (usesHostLaunch(row.provider)) {
                // Host store rechecks checkpoint identity under its own ordered locks
                // before recording the durable intent.
                await options.dockerStop?.({ userId: row.owner_id, orgId: row.org_id }, row.id, requestId);
                continue;
              }
              await sql.transaction!(async (tx) => {
                signal.throwIfAborted();
                await admitCheckpointedIdleStop(tx, row.id, generation, requestId);
                signal.throwIfAborted();
              });
            } catch {
              // Pending checkpoints retain their request ID and retry next sweep.
            }
          }
        };
        const finished = await Promise.allSettled(
          Array.from({ length: Math.min(IDLE_CONCURRENCY, rows.length) }, consume),
        );
        const failed = finished.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        if (signal.aborted || rows.length === BATCH_LIMIT) {
          more = true;
          next = 0;
        } else {
          cursor = null;
        }
      })();
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      let abort = () => {};
      try {
        await Promise.race([
          work,
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          }),
        ]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
      return more;
    },
  };
}

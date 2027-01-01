import type { Sql } from "@armada/core";
import { discardRejectedAliases, FOLLOWUP_COMMAND, UNPUBLISHED_FOLLOWUP } from "./account-turn-recovery.ts";
import { LATE_PROOF, type PromptMapping, validatedNativeId } from "./queued-prompt-ids.ts";

export async function pruneRuntimeEventsBatch(sql: Sql, sandboxIds: readonly string[], limit = 5000) {
  if (!sandboxIds.length) return 0;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive safe integer");
  const { rows } = await sql.query<{ deleted: number }>(
    `with doomed as (
       select ctid from public.runtime_events
       where sandbox_id = any($1::uuid[])
       limit $2
     ),
     deleted as (
       delete from public.runtime_events
       where ctid in (select ctid from doomed)
       returning 1
     )
     select count(*)::int as deleted from deleted`,
    [sandboxIds, limit],
  );
  return Number(rows[0]?.deleted ?? 0);
}

export async function pruneRuntimeCommandsBatch(sql: Sql, sandboxIds: readonly string[], limit = 5000, key?: string) {
  if (!sandboxIds.length) return 0;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive safe integer");
  const prune = async (tx: Sql) => {
    // The SELECT sees the pre-delete snapshot, including competing commands outside
    // this batch. Commit the mapping decision and the command deletion together.
    const { rows } = await tx.query<PromptMapping & { deleted: number }>(
      `with doomed as (
         select ctid from public.runtime_commands
         where sandbox_id = any($1::uuid[])
         limit $2
       ), deleted as (
         delete from public.runtime_commands
         where ctid in (select ctid from doomed)
         returning sandbox_id,request_id
       ), mappings as (
         select q.sandbox_id,q.request_id,q.native_prompt_id,proof.*
         from deleted c join public.account_turn_queue q on ${FOLLOWUP_COMMAND}
         join public.sandboxes s on s.id=q.sandbox_id
         ${LATE_PROOF}
         where ${UNPUBLISHED_FOLLOWUP}
       )
       select totals.deleted,m.* from (select count(*)::int as deleted from deleted) totals
       left join mappings m on true`,
      [sandboxIds, limit],
    );
    const rejected = [];
    for (const row of rows) {
      const { sandbox_id, request_id, native_prompt_id } = row;
      if (native_prompt_id && !(await validatedNativeId(row, key)))
        rejected.push({ sandbox_id, request_id, native_prompt_id });
    }
    await discardRejectedAliases(tx, rejected);
    return Number(rows[0]?.deleted ?? 0);
  };
  return sql.transaction ? sql.transaction(prune) : prune(sql);
}

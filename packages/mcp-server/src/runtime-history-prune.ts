import type { Sql } from "@armada/core";
import { discardRejectedAliases, FOLLOWUP_COMMAND, UNPUBLISHED_FOLLOWUP } from "./account-turn-recovery.ts";
import { preserveWebhookAliases } from "./jobs/store.ts";
import { DELIVERY_PROOF, type PromptMapping, validatedNativeId } from "./queued-prompt-ids.ts";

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
    const { rows } = await tx.query<
      PromptMapping & { deleted: number; removed: string; org_id: string; owner_id: string; queued_generation: string }
    >(
      `with batch as (
         select ctid as tid,sandbox_id,request_id,epoch from public.runtime_commands
         where sandbox_id = any($1::uuid[])
         limit $2
       ), doomed as (
         select coalesce(stale.ctid,c.tid) as ctid from batch c
         left join public.runtime_commands stale on stale.sandbox_id=c.sandbox_id and stale.epoch<>c.epoch
           and stale.request_id=case
             when starts_with(c.request_id,'follow_') then 'docker_prompt_'||substr(c.request_id,8)
             when starts_with(c.request_id,'docker_prompt_') then 'follow_'||substr(c.request_id,15)
           end and stale.ctid not in (select tid from batch)
           and exists(
             select 1 from public.account_turn_queue q join public.sandboxes s on s.id=q.sandbox_id
             ${DELIVERY_PROOF}
             where ${FOLLOWUP_COMMAND} and proof.unambiguous and proof.command_id=c.request_id
           )
       ), deleted as (
         delete from public.runtime_commands
         where ctid in (select ctid from doomed)
         returning sandbox_id,request_id
       ), mappings as (
         select q.sandbox_id,q.request_id,q.native_prompt_id,q.org_id,q.owner_id,q.queued_generation::text,
           c.request_id as removed,proof.*
         from deleted c join public.account_turn_queue q on ${FOLLOWUP_COMMAND}
         join public.sandboxes s on s.id=q.sandbox_id
         ${DELIVERY_PROOF}
         where ${UNPUBLISHED_FOLLOWUP}
       )
       select totals.deleted,m.* from (select count(*)::int as deleted from deleted) totals
       left join mappings m on true`,
      [sandboxIds, limit],
    );
    const rejected = [];
    const accepted = [];
    for (const row of rows) {
      const { sandbox_id, request_id, native_prompt_id } = row;
      if (!native_prompt_id) continue;
      const alias = { sandbox_id, request_id, native_prompt_id };
      if (!(await validatedNativeId(row, key, "prune"))) rejected.push(alias);
      else if (row.removed === row.command_id) {
        const { org_id, owner_id, queued_generation } = row;
        accepted.push({ ...alias, org_id, owner_id, queued_generation });
      }
    }
    if (accepted.length && key) await preserveWebhookAliases(tx, accepted, key);
    await discardRejectedAliases(tx, rejected);
    return Number(rows[0]?.deleted ?? 0);
  };
  return sql.transaction ? sql.transaction(prune) : prune(sql);
}

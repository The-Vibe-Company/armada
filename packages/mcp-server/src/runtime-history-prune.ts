import type { Sql } from "@armada/core";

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

export async function pruneRuntimeCommandsBatch(sql: Sql, sandboxIds: readonly string[], limit = 5000) {
  if (!sandboxIds.length) return 0;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive safe integer");
  const { rows } = await sql.query<{ deleted: number }>(
    `with doomed as (
       select ctid from public.runtime_commands
       where sandbox_id = any($1::uuid[])
       limit $2
     ),
     deleted as (
       delete from public.runtime_commands
       where ctid in (select ctid from doomed)
       returning 1
     )
     select count(*)::int as deleted from deleted`,
    [sandboxIds, limit],
  );
  return Number(rows[0]?.deleted ?? 0);
}

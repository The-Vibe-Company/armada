import { encryptSecret, type Sql } from "@armada/core/server";

export function runtimeRead(column: string) {
  return `(starts_with(${column},'outputs_') or starts_with(${column},'resources_'))`;
}

export function expiredRuntimeRead(column: string, now: string) {
  return `(case when ${column} ~ '^(outputs|resources)_[0-9]{1,16}_' then split_part(${column},'_',2)::bigint<=${now}::bigint else false end)`;
}

export function runtimeReadDeadline(id: string) {
  const value = /^(?:outputs|resources)_(\d{1,16})_/.exec(id)?.[1];
  return value === undefined ? undefined : Number(value);
}

export async function runtimeReadQueueBusy(sql: Sql, id: string, now: number, allowance: 0 | 1) {
  const queue = (
    await sql.query<{ busy: boolean }>(
      `with current as (select epoch from public.runtime_enrolments where sandbox_id=$1),
          removed as (delete from public.runtime_commands c where c.sandbox_id=$1 and ${runtimeRead("c.request_id")}
            and (c.epoch is distinct from (select epoch from current)
              or (${expiredRuntimeRead("c.request_id", "$2")}
                and exists(select 1 from public.runtime_commands later where later.sandbox_id=c.sandbox_id
                  and later.epoch=c.epoch and later.sequence>c.sequence and later.result_enc is not null)))),
          pending as (select ${runtimeRead("c.request_id")} as read from public.runtime_commands c
            where c.sandbox_id=$1 and c.epoch=(select epoch from current) and c.result_enc is null
            and not ${expiredRuntimeRead("c.request_id", "$2")})
          select exists(select 1 from pending where not read) or (select count(*) from pending where read)>$3::integer as busy`,
      [id, String(now), allowance],
    )
  ).rows[0];
  return queue?.busy !== false;
}

export async function consumeRuntimeRead(
  sql: Sql,
  key: string,
  sandboxId: string,
  { epoch, requestId }: { epoch: string; requestId: string },
  error: "output_consumed" | "resource_consumed",
) {
  const receipt = await encryptSecret(
    JSON.stringify({ epoch, requestId, status: 410, body: { requestId, error } }),
    key,
  );
  await sql
    .query(
      `update public.runtime_commands set result_enc=$3
     where sandbox_id=$1 and request_id=$2 and epoch=$4 and result_enc is not null and ${runtimeRead("request_id")}`,
      [sandboxId, requestId, receipt, epoch],
    )
    .catch(() => {});
}

import { createHash, createHmac } from "node:crypto";
import type { DurableAgent } from "@armada/core/contract";
import { decryptSecret, encryptSecret, type Sql, toBytea, VaultError } from "@armada/core/server";
import { type DURABLE_ALARM, DURABLE_WAKE } from "./jobs/runner.ts";
import { createJobsStore } from "./jobs/store.ts";

export type Actor = DurableAgent & { volumeName: string; tokenHash: string };
export type Scope = Pick<Actor, "id" | "orgId">;
export type Wake = Scope & { eventId?: string; idleGeneration?: number };
export const actorColumns = `id,org_id as "orgId",owner_id as "ownerId",external_ref as "externalRef",provider,
 golden_id as "goldenId",template_id as "templateId",template_revision as "templateRevision",entrypoint,
 state_dir as "stateDir",allowed_child_templates as "allowedChildTemplates",idle_timeout_seconds as "idleTimeoutSeconds",
 status,active_sandbox_id as "activeSandboxId",generation,last_event_at as "lastEventAt",
 created_at as "createdAt",updated_at as "updatedAt",volume_name as "volumeName",actor_token_hash as "tokenHash"`;

export const first = async <T>(result: Promise<{ rows: T[] }>) => (await result).rows[0];
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function token(key: string, { id, orgId }: Scope, generation: number) {
  const mac = createHmac("sha256", Buffer.from(key, "base64"));
  const signature = mac.update(JSON.stringify(["actor-token", orgId, id, generation])).digest("hex");
  return `${orgId}.${id}.${signature}`;
}
export const unavailable = () => new VaultError("unavailable", "Durable agent operation is unavailable.");

export function durableStore(sql: Sql, key: string, jobs = createJobsStore(sql, key)) {
  const transaction = sql.transaction?.bind(sql);
  if (!transaction) throw unavailable();
  async function read(tx: Sql, { id, orgId }: Scope, lock = false) {
    const selector = `select ${actorColumns} from public.durable_agents where id=$1 and org_id=$2`;
    return first(tx.query<Actor>(lock ? `${selector} for update` : selector, [id, orgId]));
  }
  const set = async (
    tx: Sql,
    actor: Actor,
    status: Actor["status"],
    sandbox = actor.activeSandboxId,
    generation = actor.generation,
  ) => {
    const digest = hash(token(key, actor, generation));
    const { rows } = await tx.query(
      `update public.durable_agents set status=$4,active_sandbox_id=$5,
      generation=$6,actor_token_hash=$7,updated_at=now() where id=$1 and org_id=$2 and generation=$3 and status=$8 returning id`,
      [actor.id, actor.orgId, actor.generation, status, sandbox, generation, digest, actor.status],
    );
    if (!rows.length) throw new VaultError("conflict", "Durable agent state changed.");
  };
  type Kind = typeof DURABLE_WAKE | typeof DURABLE_ALARM;
  function schedule(tx: Sql, kind: Kind, scope: Scope, receipt: string, fields = {}, runAfter?: Date) {
    const options = { orgId: scope.orgId, maxAttempts: 2147483647, ...(runAfter && { runAfter }) };
    return jobs.enqueue(kind, null, null, receipt, { id: scope.id, orgId: scope.orgId, ...fields }, options, tx);
  }
  async function event(tx: Sql, actor: Actor, idempotencyKey: string, type: string, payload: unknown) {
    const ids = [actor.id, actor.orgId];
    const params = [...ids, idempotencyKey];
    const {
      rows: [replay],
    } = await tx.query<{ id: string; status: string }>(
      "select id,status from public.durable_agent_events where actor_id=$1 and org_id=$2 and idempotency_key=$3",
      params,
    );
    if (replay) return replay;
    if (actor.status === "archived") throw new VaultError("conflict", "Durable agent is archived.");
    const {
      rows: [saved],
    } = await tx.query<{ id: string; status: string }>(
      `insert into public.durable_agent_events(actor_id,org_id,idempotency_key,event_type,payload_enc)
       values($1,$2,$3,$4,$5::text::bytea) returning id,status`,
      [...params, type, await seal(payload)],
    );
    await tx.query("update public.durable_agents set last_event_at=now() where id=$1 and org_id=$2", ids);
    await schedule(tx, DURABLE_WAKE, actor, saved!.id, { eventId: saved!.id });
    return saved!;
  }
  const seal = async (value: unknown) => toBytea(await encryptSecret(JSON.stringify(value), key));
  const unseal = async (bytes: Uint8Array<ArrayBuffer>) => JSON.parse(await decryptSecret(bytes, key));
  return {
    transaction,
    read,
    set,
    schedule,
    event,
    seal,
    unseal,
    eventStatus: (tx: Sql, actor: Actor, id: string, status: "dispatched" | "acked" | "failed") =>
      tx.query(
        `update public.durable_agent_events set status=$4,attempts=attempts+($4='dispatched')::int,
       dispatched_at=case when $4='dispatched' then now() else dispatched_at end,
       acked_at=case when $4='acked' then now() else acked_at end where actor_id=$1 and org_id=$2 and id=$3`,
        [actor.id, actor.orgId, id, status],
      ),
  };
}

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  createDurableAgentRequest,
  DurableAgent,
  DurableAgentImageSource,
  SelfAlarmRequest,
  UpdateDurableAgentAccountsRequest,
} from "@armada/core/contract";
import { decryptSecret, encryptSecret, type Sql, toBytea, VaultError } from "@armada/core/server";
import type { output } from "zod";
import { assertDurableAgentModelAccountIds } from "./durable-agents-accounts.ts";
import { durableSource } from "./durable-agents-source.ts";
import { DURABLE_ALARM, DURABLE_WAKE } from "./jobs/runner.ts";
import { createJobsStore, durableManualStopAt } from "./jobs/store.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";

export type Actor = DurableAgent & {
  volumeName: string;
  tokenHash: string;
  dockerHostId: string | null;
  dockerInstallationId: string | null;
  dockerVolumeInitialized: boolean;
};
export type Scope = Pick<Actor, "id" | "orgId">;
export type EventFailure =
  | "actor_unhealthy"
  | "actor_wake_unavailable"
  | "actor_launch_failed"
  | "actor_stopped"
  | "actor_delivery_exhausted"
  | "actor_draining"
  | "actor_not_ready"
  | "actor_event_timeout"
  | "actor_event_aborted"
  | "actor_unreachable"
  | "actor_http_4xx"
  | "actor_http_5xx"
  | "actor_event_failed";
export type Wake = Scope & {
  eventId?: string;
  idleGeneration?: number;
  idleEventId?: string;
  archiveGeneration?: number;
};
export const actorColumns = `id,org_id as "orgId",owner_id as "ownerId",external_ref as "externalRef",provider,
 docker_host_id as "dockerHostId",docker_installation_id as "dockerInstallationId",docker_volume_initialized as "dockerVolumeInitialized",
 golden_id as "goldenId",template_id as "templateId",template_revision as "templateRevision",entrypoint,
 state_dir as "stateDir",coalesce(to_json(allowed_child_templates), '[]'::json) as "allowedChildTemplates",
 idle_timeout_seconds as "idleTimeoutSeconds",org_subscription_access as "orgSubscriptionAccess",
 to_json(model_account_ids) as "modelAccountIds",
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
      `update public.durable_agents set status=$4,active_sandbox_id=$5,generation=$6,actor_token_hash=$7,
      last_error=case when $4='running' then null else last_error end,updated_at=now() where id=$1 and org_id=$2 and generation=$3 and status=$8 returning id`,
      [actor.id, actor.orgId, actor.generation, status, sandbox, generation, digest, actor.status],
    );
    if (!rows.length) throw new VaultError("conflict", "Durable agent state changed.");
  };
  type Kind = typeof DURABLE_WAKE | typeof DURABLE_ALARM;
  function schedule(tx: Sql, kind: Kind, scope: Scope, receipt: string, fields = {}, runAfter?: Date) {
    const options = {
      orgId: scope.orgId,
      maxAttempts: 2147483647,
      ...(runAfter && { runAfter }),
      ...(kind === DURABLE_WAKE && { durableActorId: scope.id }),
    };
    return jobs.enqueue(kind, null, null, receipt, { id: scope.id, orgId: scope.orgId, ...fields }, options, tx);
  }
  async function event(tx: Sql, actor: Actor, idempotencyKey: string, type: string, payload: unknown) {
    const params = [actor.id, actor.orgId, idempotencyKey];
    const {
      rows: [replay],
    } = await tx.query<{ id: string; status: string }>(
      "select id,status from public.durable_agent_events where actor_id=$1 and org_id=$2 and idempotency_key=$3",
      params,
    );
    if (replay) return replay;
    if (actor.status === "archived") throw new VaultError("conflict", "Durable agent is archived.");
    // WARNING: Lock the actor in an earlier statement so this snapshot includes every preceding admission.
    const admittedAt = usesHostLaunch(actor.provider)
      ? `(select greatest(t.at, greatest(a.last_event_at,
           case when a.active_sandbox_id is not null then
             ${durableManualStopAt("a.active_sandbox_id", "a.org_id", "a.id", "a.generation", "t.at")}
           end) + interval '1 microsecond')
         from (select clock_timestamp() as at) t)`
      : "now()";
    const {
      rows: [saved],
    } = await tx.query<{ id: string; status: string }>(
      `with admitted as (
         update public.durable_agents a set last_event_at=${admittedAt}
         where a.id=$1 and a.org_id=$2 returning id,org_id,last_event_at
       )
       insert into public.durable_agent_events(actor_id,org_id,idempotency_key,event_type,payload_enc,created_at)
       select id,org_id,$3,$4,$5::text::bytea,last_event_at from admitted returning id,status`,
      [...params, type, await seal(payload)],
    );
    await schedule(tx, DURABLE_WAKE, actor, saved!.id, { eventId: saved!.id });
    return saved!;
  }
  async function create(tx: Sql, scope: Scope, ownerId: string, input: output<typeof createDurableAgentRequest>) {
    const { id, orgId } = scope;
    const source = await durableSource(tx, orgId, ownerId, input);
    const host = "host" in source ? source.host : null;
    await assertDurableAgentModelAccountIds(tx, orgId, input.modelAccountIds);
    const actor = await first(
      tx.query<Actor>(
        `insert into public.durable_agents(id,org_id,owner_id,external_ref,provider,golden_id,template_id,template_revision,
        entrypoint,state_dir,volume_name,allowed_child_templates,idle_timeout_seconds,actor_token_hash,
        org_subscription_access,model_account_ids,docker_host_id,docker_installation_id)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16::uuid[],$17,$18)
       on conflict(org_id,external_ref) do nothing returning ${actorColumns}`,
        [
          id,
          orgId,
          ownerId,
          input.externalRef,
          input.provider,
          "goldenId" in input ? input.goldenId : null,
          "templateId" in input ? input.templateId : null,
          source.revision,
          JSON.stringify(input.entrypoint),
          input.stateDir,
          `armada-actor-${id}`,
          input.allowedChildTemplates,
          input.idleTimeoutSeconds,
          hash(token(key, scope, 0)),
          input.orgSubscriptionAccess,
          input.modelAccountIds,
          host?.hostId ?? null,
          host?.installationId ?? null,
        ],
      ),
    );
    if (!actor) throw new VaultError("conflict", "Durable agent external reference already exists.");
    return actor;
  }
  async function updateAccounts(tx: Sql, actor: Actor, input: UpdateDurableAgentAccountsRequest) {
    await assertDurableAgentModelAccountIds(tx, actor.orgId, input.modelAccountIds ?? []);
    return (await first(
      tx.query<Actor>(
        `update public.durable_agents
         set org_subscription_access=coalesce($3,org_subscription_access),
             model_account_ids=coalesce($4::uuid[],model_account_ids),updated_at=now()
         where id=$1 and org_id=$2 returning ${actorColumns}`,
        [actor.id, actor.orgId, input.orgSubscriptionAccess ?? null, input.modelAccountIds ?? null],
      ),
    ))!;
  }
  async function updateImage(
    tx: Sql,
    actor: Actor,
    expectedGeneration: number,
    expected: DurableAgentImageSource,
    target: DurableAgentImageSource,
  ) {
    const golden = (source: DurableAgentImageSource) => ("goldenId" in source ? source.goldenId : null);
    const revision = (source: DurableAgentImageSource) =>
      "templateRevision" in source ? source.templateRevision : null;
    const template = "templateId" in expected ? expected.templateId : null;
    const updated = await first(
      tx.query<Actor>(
        `update public.durable_agents set golden_id=$4::uuid,template_revision=$5::int,updated_at=now()
         where id=$1 and org_id=$2 and generation=$3 and status=$9 and status in ('sleeping','error')
           and active_sandbox_id is null
           and golden_id is not distinct from $6::uuid and template_id is not distinct from $7::uuid
           and template_revision is not distinct from $8::int
         returning ${actorColumns}`,
        [
          actor.id,
          actor.orgId,
          expectedGeneration,
          golden(target),
          revision(target),
          golden(expected),
          template,
          revision(expected),
          actor.status,
        ],
      ),
    );
    if (!updated) throw new VaultError("conflict", "Durable agent changed.");
    return updated;
  }
  async function authenticate(tx: Sql, bearer: string, scope: Scope) {
    const actor = await read(tx, scope, true);
    if (
      actor &&
      ["waking", "running"].includes(actor.status) &&
      timingSafeEqual(Buffer.from(actor.tokenHash, "hex"), Buffer.from(hash(bearer), "hex"))
    )
      return actor;
  }
  async function alarm(tx: Sql, actor: Actor, { alarmKey, wakeAt, payload }: SelfAlarmRequest) {
    const scheduled = await first(
      tx.query<{ id: string }>(
        `insert into public.durable_agent_alarms(actor_id,org_id,alarm_key,wake_at,payload_enc)
       values($1,$2,$3,$4,$5::text::bytea) on conflict(actor_id,alarm_key) do update
       set id=gen_random_uuid(),wake_at=excluded.wake_at,payload_enc=excluded.payload_enc,status='scheduled',fired_at=null
       where durable_agent_alarms.org_id=$2 returning id`,
        [actor.id, actor.orgId, alarmKey, wakeAt, await seal(payload ?? null)],
      ),
    );
    await schedule(tx, DURABLE_ALARM, actor, scheduled!.id, { alarmId: scheduled!.id }, new Date(wakeAt));
    return { id: scheduled!.id, status: "scheduled" as const };
  }
  async function archive(tx: Sql, actor: Actor) {
    if (actor.status !== "archived") {
      const archiveGeneration = actor.generation + 1;
      await set(tx, actor, "archived", actor.activeSandboxId, archiveGeneration);
      const ids = [actor.id, actor.orgId];
      await tx.query(
        `update public.durable_agent_events set status='failed',last_error='actor_archived'
        where actor_id=$1 and org_id=$2 and status in ('queued','dispatched')`,
        ids,
      );
      await tx.query(
        `update public.durable_agent_alarms set status='canceled'
        where actor_id=$1 and org_id=$2 and status='scheduled'`,
        ids,
      );
      await schedule(tx, DURABLE_WAKE, actor, `archive:${actor.id}`, { archiveGeneration });
    }
    return { id: actor.id, status: "archived" as const };
  }
  const list = (orgId: string) =>
    sql.query<Actor>(`select ${actorColumns} from public.durable_agents where org_id=$1 order by created_at,id`, [
      orgId,
    ]);
  const seal = async (value: unknown) => toBytea(await encryptSecret(JSON.stringify(value), key));
  const unseal = async (bytes: Uint8Array<ArrayBuffer>) => JSON.parse(await decryptSecret(bytes, key));
  return {
    transaction,
    authenticate,
    create,
    updateAccounts,
    updateImage,
    list,
    alarm,
    archive,
    read,
    set,
    schedule,
    event,
    seal,
    unseal,
    eventStatus: (tx: Sql, actor: Scope, id: string, result: "dispatched" | "acked" | { failed: EventFailure }) =>
      tx.query(
        `update public.durable_agent_events set status=$4,last_error=$5,attempts=attempts+($4='dispatched')::int,
       dispatched_at=case when $4='dispatched' then now() else dispatched_at end,
       acked_at=case when $4='acked' then now() else acked_at end where actor_id=$1 and org_id=$2 and id=$3`,
        [
          actor.id,
          actor.orgId,
          id,
          typeof result === "string" ? result : "failed",
          typeof result === "string" ? null : result.failed,
        ],
      ),
  };
}

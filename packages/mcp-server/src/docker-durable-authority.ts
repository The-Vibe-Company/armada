import { isDeepStrictEqual } from "node:util";
import { parseApplicationSecretBindings, parseReadableVariableBindings } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { assertLaunchSecretBindings, decryptSecret, resolveLaunchVariables, type Sql } from "@armada/core/server";
import { dockerDurableRequest, type DockerDurableLaunchPayload as Payload } from "./docker-durable-admission.ts";
import { assertDurableAgentModelAccountIds, lockEnrolmentAccounts } from "./durable-agents-accounts.ts";
import { currentDockerBacking } from "./durable-agents-docker-volume.ts";
import { durableSource } from "./durable-agents-source.ts";
import { type Actor, actorColumns, first, hash, unavailable } from "./durable-agents-store.ts";
import type { Job } from "./jobs/runner.ts";
import { jobRequestKey } from "./jobs/store.ts";
import { runtimeHarnessSupported, usesHostLaunch } from "./provider-runtime-admission.ts";
import type { RuntimeConfigurationTarget } from "./runtime-configuration.ts";

type Launch = Pick<Job, "id" | "sandbox_id" | "generation">;
type Target = RuntimeConfigurationTarget & {
  shared: boolean;
  ttl: number;
  deadline: Date;
  allocation: "new" | "pending" | "allocated" | null;
  machineId: string | null;
};

export function dockerEnrolmentReceipt(
  job: Launch,
  machineId: string,
  bindingRef: string,
  epoch: string,
  runtimeHash: string,
) {
  return hash(JSON.stringify([job.id, job.sandbox_id, job.generation, machineId, bindingRef, epoch, runtimeHash]));
}

// WARNING: Take the actor lock before members, host, sandbox and job on dispatch and ticket exchange.
export async function lockDockerDurableLaunch(
  tx: Sql,
  job: Job | (DockerDurableTicket & { pinIds: string[] }),
  payload: Payload,
) {
  const { orgId, ownerId, host, durableActor: program, durableActorOrgSubscriptions: subscriptions } = payload;
  const actor = await first(
    tx.query<Actor>(
      `select ${actorColumns} from public.durable_agents where id=$1 and org_id=$2 and owner_id=$3
       and generation=$4 and active_sandbox_id=$5 and status='waking' for update`,
      [program.actorId, orgId, ownerId, payload.actorGeneration, job.sandbox_id],
    ),
  );
  if (
    !actor ||
    !usesHostLaunch(actor.provider) ||
    !capabilities(actor.provider).durableVolume ||
    actor.tokenHash !== hash(program.actorToken) ||
    actor.stateDir !== program.stateDir ||
    !isDeepStrictEqual(actor.entrypoint, program.entrypoint) ||
    actor.orgSubscriptionAccess !== subscriptions.enabled ||
    !isDeepStrictEqual(actor.modelAccountIds, subscriptions.accountIds)
  )
    throw unavailable();

  // WARNING: Machine dispatch needs FOR UPDATE before the host. Enrolment already holds FOR SHARE and must not upgrade.
  const worker = "lease_epoch" in job;
  if (worker) {
    await tx.query(
      `select m.user_id from public.members m join public.docker_hosts h on h.org_id=m.org_id
       where h.id=$1 and h.org_id=$2 and m.user_id in ($3,h.owner_id) order by m.user_id for update of m`,
      [host.hostId, orgId, ownerId],
    );
    await assertDurableAgentModelAccountIds(tx, orgId, subscriptions.accountIds);
  } else {
    // WARNING: Lock explicit and automatic accounts in one ordered query to avoid inversions with reservations.
    await lockEnrolmentAccounts(tx, orgId, [...subscriptions.accountIds, ...job.pinIds]);
  }
  const source = await durableSource(tx, orgId, ownerId, actor, false, host);
  if (!("host" in source) || !isDeepStrictEqual(source.host, host)) throw unavailable();
  const { hostId, installationId, image, snapshotId } = host;
  const identity = [job.sandbox_id, job.generation, job.id, orgId, ownerId];
  const { key, digest } = dockerDurableRequest(actor, source);
  const placement = [actor.templateId, payload.issuerFence, hostId, installationId, image, snapshotId ?? null];
  const sandbox = await first(
    tx.query<Target>(
      `select s.id,s.org_id as "orgId",s.owner_id as "ownerId",s.provider,s.harness,s.status,s.visibility,
       s.deleted_at as "deletedAt",s.stop_requested_at as "stopRequestedAt",s.expires_at as "expiresAt",
       s.credential_id as "credentialId",s.credential_version as "credentialVersion",s.repository_dir as "repositoryDir",
       s.effective_ttl_seconds as ttl,t.scope='org' as shared,j.deadline_at as deadline,c.result_machine_id as "machineId",
       case when c.request_id is null and s.status='starting' and not exists(
         select 1 from public.runtime_enrolments r where r.sandbox_id=s.id) then 'new'
       when c.request_id is not null and c.outcome is null then 'pending'
       when c.outcome='completed' and c.result_machine_id ~ '^[0-9a-f]{64}$' then 'allocated' end as allocation
     from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation
       and j.kind='launch' and j.org_id=s.org_id and j.request_owner_id=s.owner_id
     join public.launch_templates t on t.id=$6 and t.org_id=s.org_id
     left join public.docker_host_jobs c on c.bound_sandbox_id=s.id and c.host_id=s.docker_host_id
       and c.request_id=s.docker_generation and c.bound_operation='create'
     where s.id=$1 and s.lifecycle_generation=$2 and j.id=$3 and s.org_id=$4 and s.owner_id=$5
       and j.outcome->>'docker_issuer_fence'=$7 and s.docker_host_id=$8 and s.docker_installation_id=$9
       and s.docker_image=$10 and s.docker_snapshot_id is not distinct from $11::uuid
       and j.idem_key=$12 and j.request_digest=$13
       and s.status in ('starting','ready','running') and s.stopped_at is null and s.repository_dir is null
       and c.cancelled_at is null and (c.request_id is null or
         (c.bound_actor_id=s.owner_id and c.bound_actor_epoch::text=j.outcome->>'docker_actor_epoch'))
     for update of s`,
      [...identity, ...placement, jobRequestKey(orgId, "launch", ownerId, key), digest],
    ),
  );
  if (
    !sandbox ||
    !sandbox.allocation ||
    sandbox.provider !== actor.provider ||
    sandbox.harness !== source.definition.harness ||
    !runtimeHarnessSupported(actor.provider, sandbox.harness) ||
    (await currentDockerBacking(tx, sandbox.id, job.id, worker && sandbox.status !== "starting" ? job : undefined)) !==
      actor.id
  )
    throw unavailable();

  const owner = { orgId, userId: ownerId };
  const bindings = parseApplicationSecretBindings(source.definition.secrets ?? []);
  const variables = parseReadableVariableBindings(source.definition.variables ?? []);
  if (
    !isDeepStrictEqual(bindings, payload.durableActorSecretBindings) ||
    !isDeepStrictEqual(await resolveLaunchVariables(tx, owner, variables, sandbox.shared), program.env)
  )
    throw unavailable();
  await assertLaunchSecretBindings(tx, owner, bindings, sandbox.shared);
  return sandbox;
}

// WARNING: Materialize the actor lock before the shared membership lookup, including on an enrolment replay.
export const enrolmentTicket = `with ticket as materialized (
  select r.sandbox_id,case when $3::boolean and exists (
    select 1 from public.durable_agent_sandboxes d where d.sandbox_id=r.sandbox_id
  ) then r.configuration_enc end as hint,(select json_build_object('id',j.id,'sandbox_id',j.sandbox_id,
      'generation',j.generation::text,'encoded',encode(j.payload_enc,'hex'))
    from public.jobs j join public.durable_agent_sandboxes d on d.sandbox_id=j.sandbox_id
    join public.durable_agents a on a.id=d.actor_id
    where r.docker_issuer_fence is not null and j.sandbox_id=r.sandbox_id and j.generation=r.lifecycle_generation
      and j.kind='launch' and j.outcome ? 'docker_issuer_fence' for update of a) as durable
  from public.runtime_enrolments r where r.enrolment_hash=$1)`;

export type DockerDurableTicket = Launch & { encoded: string };
export async function lockDockerDurableTicket(tx: Sql, job: DockerDurableTicket, key: string, pinIds: string[]) {
  const bytes = Uint8Array.from(Buffer.from(job.encoded, "hex"));
  const payload: Payload = JSON.parse(await decryptSecret(bytes, key));
  const target = await lockDockerDurableLaunch(tx, { ...job, pinIds }, payload);
  if (target.allocation !== "allocated" || !target.machineId || target.status !== "starting") throw unavailable();
  return {
    actorId: payload.durableActor.actorId,
    machineId: target.machineId,
    job,
    explicit: payload.durableActorOrgSubscriptions.accountIds,
  };
}

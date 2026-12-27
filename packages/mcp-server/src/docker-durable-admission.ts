import { type DurableActorConfiguration, parseDurableActorConfiguration } from "@armada/agent-runtime";
import {
  type ApplicationSecretBinding,
  parseApplicationSecretBindings,
  parseReadableVariableBindings,
  resolveModelChoice,
} from "@armada/core";
import { assertLaunchSecretBindings, isLaunchTtlSeconds, resolveLaunchVariables, type Sql } from "@armada/core/server";
import { parseDockerDurableVolume } from "../../core/src/docker-durable-volume.ts";
import { admitDockerCapacity, admitDockerDisk } from "./docker-capacity.ts";
import { createDockerMachineGenerationBindings } from "./docker-machine-bindings.ts";
import { assertDurableAgentModelAccountIds } from "./durable-agents-accounts.ts";
import { dockerDurableLaunchKey } from "./durable-agents-docker-volume.ts";
import { type DurableHostSource, durableSource } from "./durable-agents-source.ts";
import { type Actor, first, hash, token, unavailable } from "./durable-agents-store.ts";
import { enqueueLaunch } from "./jobs/launch.ts";
import { createJobsStore, JOBS_WAKE, recordDockerLaunchEvidence } from "./jobs/store.ts";
import { ordinaryLaunchFingerprint } from "./ordinary-launch-receipts.ts";
import { runtimeHarnessSupported, usesHostLaunch } from "./provider-runtime-admission.ts";
import { insertStartingDockerDurableSandbox } from "./sandbox-lifecycle.ts";
import type { ServerServices } from "./server-services.ts";
import { broadcastTransactionWake } from "./wake-bus.ts";

export type DockerDurableLaunchPayload = {
  orgId: string;
  ownerId: string;
  actorGeneration: number;
  issuerFence: string;
  host: DurableHostSource["host"];
  durableActor: DurableActorConfiguration;
  durableActorSecretBindings: ApplicationSecretBinding[];
  durableActorOrgSubscriptions: { enabled: boolean; accountIds: string[] };
};

const ttlSeconds = 3600;

export function dockerDurableRequest(actor: Actor, { host, revision }: DurableHostSource) {
  const { id, generation: actorGeneration, templateId } = actor;
  const subscriptions = { enabled: actor.orgSubscriptionAccess, accountIds: actor.modelAccountIds };
  return {
    subscriptions,
    key: dockerDurableLaunchKey(id, actorGeneration),
    digest: ordinaryLaunchFingerprint({ id, actorGeneration, templateId, revision, host, subscriptions, ttlSeconds }),
  };
}

export async function admitDockerDurableLaunch(
  tx: Sql,
  config: Pick<ServerServices["config"], "encryptionKey" | "publicUrl">,
  actor: Actor,
  now: () => number = Date.now,
) {
  // WARNING: The wake commit must hold the actor FOR UPDATE and attach this sandbox on the same transaction.
  const { id, orgId, ownerId, generation: actorGeneration } = actor;
  const actorToken = token(config.encryptionKey, actor, actorGeneration);
  if (
    actor.status !== "waking" ||
    actor.activeSandboxId !== null ||
    actorGeneration < 1 ||
    !usesHostLaunch(actor.provider) ||
    !isLaunchTtlSeconds(actor.provider, ttlSeconds) ||
    hash(actorToken) !== actor.tokenHash ||
    !parseDockerDurableVolume({ actorId: id, mountPath: actor.stateDir, initialize: !actor.dockerVolumeInitialized })
  )
    throw unavailable();

  const sandboxId = crypto.randomUUID();
  const lock = (key: string) => tx.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
  await lock(`docker-normal-launch:${sandboxId}`);
  const source = await durableSource(tx, actor.orgId, actor.ownerId, actor);
  if (!("host" in source)) throw unavailable();
  const { definition, host } = source;
  await lock(`docker-reserve:${sandboxId}`);
  const authority = await first(
    tx.query<{ epoch: string; issuer: string; shared: boolean }>(
      `select e.epoch::text,h.owner_id::text||':'||i.epoch::text as issuer,t.scope='org' as shared
     from public.docker_hosts h join public.launch_templates t on t.org_id=h.org_id and t.id=$5
     join public.mcp_actor_epochs e on e.org_id=h.org_id and e.user_id=$3
     join public.mcp_actor_epochs i on i.org_id=h.org_id and i.user_id=h.owner_id
     where h.id=$1 and h.org_id=$2 and h.installation_id=$4 for share of e,i`,
      [host.hostId, orgId, ownerId, host.installationId, actor.templateId],
    ),
  );
  if (!authority || !runtimeHarnessSupported(actor.provider, definition.harness)) throw unavailable();
  const owner = { orgId, userId: ownerId };
  const variables = parseReadableVariableBindings(definition.variables ?? []);
  const bindings = parseApplicationSecretBindings(definition.secrets ?? []);
  const env = await resolveLaunchVariables(tx, owner, variables, authority.shared);
  await assertLaunchSecretBindings(tx, owner, bindings, authority.shared);
  await assertDurableAgentModelAccountIds(tx, orgId, actor.modelAccountIds);
  const { subscriptions, key, digest } = dockerDurableRequest(actor, source);
  const payload: DockerDurableLaunchPayload = {
    orgId,
    ownerId,
    actorGeneration,
    host,
    issuerFence: authority.issuer,
    durableActor: parseDurableActorConfiguration({
      actorId: id,
      actorToken,
      stateDir: actor.stateDir,
      entrypoint: actor.entrypoint,
      port: 8080,
      controlUrl: config.publicUrl,
      env,
    }),
    durableActorSecretBindings: bindings,
    durableActorOrgSubscriptions: subscriptions,
  };
  const model = resolveModelChoice(definition.harness, definition);
  await admitDockerDisk(tx, host.hostId);
  await admitDockerCapacity(tx, host.hostId, sandboxId);
  const incarnation = { sandboxId, generation: 1 };
  const daemonGeneration = await createDockerMachineGenerationBindings(tx, host).bind(incarnation);
  const sandbox = await insertStartingDockerDurableSandbox(tx, actor, host, {
    ...incarnation,
    daemonGeneration,
    ttlSeconds,
    harness: definition.harness,
    ...model,
  });
  const job = await enqueueLaunch(
    createJobsStore(tx, config.encryptionKey),
    sandbox.id,
    incarnation.generation,
    key,
    payload,
    { orgId, request: { ownerId, digest }, deadline: new Date(now() + 900_000), maxAttempts: 3 },
    tx,
  );
  if (!job.inserted) throw unavailable();
  await recordDockerLaunchEvidence(tx, job.id, {
    docker_actor_epoch: authority.epoch,
    docker_issuer_fence: authority.issuer,
  });
  await broadcastTransactionWake(tx, JOBS_WAKE);
  return { sandbox };
}

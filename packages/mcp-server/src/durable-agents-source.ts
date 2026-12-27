import {
  GOLDEN_SELECT,
  type GoldenRow,
  isDockerImageReference,
  mapGoldenRow,
  officialSandboxImage,
  type TemplateDefinition,
} from "@armada/core";
import { isOfficialSandboxImageReference } from "@armada/core/docker";
import { capabilities } from "@armada/core/machine-capabilities";
import { type Sql, VaultError } from "@armada/core/server";
import { UUID } from "./control-input.ts";
import { DockerHostDraining } from "./docker-capacity.ts";
import { hostDrainingSql } from "./docker-host-drain.ts";
import { resolveDockerSnapshot } from "./docker-snapshot-data.ts";
import type { Actor } from "./durable-agents-store.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";

type Source = Pick<Actor, "provider"> &
  Partial<Pick<Actor, "orgId" | "ownerId" | "goldenId" | "templateId" | "dockerHostId" | "dockerInstallationId">> & {
    templateRevision?: number | null | undefined;
  };

export type DurableHostSource = {
  definition: Extract<TemplateDefinition, { hostId: string }>;
  revision: number;
  host: { hostId: string; installationId: string; snapshotId?: string; image: string };
};

const absent = () => new VaultError("not_found", "Durable launch source not found.");
const invalid = (message: string) => new VaultError("invalid", message);
const wrongHost = () => invalid("The durable agent must stay on its original host installation.");
const wrongSnapshot = () => invalid("The snapshot must be a local image on the agent's host installation.");

async function goldenSource(tx: Sql, orgId: string, userId: string, source: Source, archived = false) {
  if (!capabilities(source.provider)?.durableVolume)
    throw new VaultError("invalid", "Provider does not support durable volumes.");
  const { rows } = await tx.query<GoldenRow & { revision: number | null; definition: TemplateDefinition | null }>(
    `with template as (
       select r.revision,r.definition from public.launch_templates t join public.launch_template_revisions r
       on r.template_id=t.id and r.revision=coalesce($5,t.current_revision)
       where t.id=$4 and t.org_id=$2 and (t.scope='org' or t.owner_id=$3) and (t.status='active' or $6)
     ), golden as (
       select ${GOLDEN_SELECT} from public.goldens
       where id=coalesce($1::uuid,(select (definition->>'goldenId')::uuid from template))
         and org_id=$2 and (visibility='org' or owner_id=$3) and (removed_at is null or $6)
     ) select golden.*,template.revision,template.definition from golden left join template on true`,
    [source.goldenId ?? null, orgId, userId, source.templateId ?? null, source.templateRevision ?? null, archived],
  );
  const row = rows[0];
  if (!row || (source.templateId && !row.revision)) throw absent();
  const { definition, revision } = row;
  const golden = mapGoldenRow(row);
  const binding = definition?.goldenBinding;
  const sameEnvironment =
    !definition || (binding?.appId === golden.modal?.appId && binding?.environment === golden.modal?.environment);
  if (
    (definition && (definition.provider !== source.provider || "hostId" in definition || "snapshotId" in definition)) ||
    golden.provider !== source.provider ||
    !golden.modal ||
    !sameEnvironment ||
    (!archived && !golden.providerSnapshotId)
  )
    throw new VaultError("invalid", "Durable launch requires a compatible provider and snapshot binding.");
  return { golden, definition, revision };
}

async function hostRevision(tx: Sql, orgId: string, userId: string, source: Source, archived: boolean) {
  if (!source.templateId || !UUID.test(source.templateId) || source.goldenId != null)
    throw invalid("A durable host agent requires a launch template without a golden.");
  const { rows } = await tx.query<{ definition: TemplateDefinition; revision: number; scope: string }>(
    `select r.definition,r.revision,t.scope from public.launch_templates t
     join public.launch_template_revisions r on r.template_id=t.id and r.revision=coalesce($4,t.current_revision)
     join public.members m on m.org_id=t.org_id and m.user_id=$3
     where t.id=$1 and t.org_id=$2 and (t.scope='org' or t.owner_id=$3)
       and (t.status='active' or $5) and r.revision<=t.current_revision for share of t`,
    [source.templateId, orgId, userId, source.templateRevision ?? null, archived],
  );
  if (!rows[0]) throw absent();
  const { definition, revision, scope } = rows[0];
  if (
    definition.provider !== source.provider ||
    !("hostId" in definition) ||
    definition.goldenId != null ||
    definition.goldenBinding != null ||
    "image" in definition ||
    typeof definition.hostId !== "string" ||
    !UUID.test(definition.hostId) ||
    (definition.snapshotId !== undefined &&
      (typeof definition.snapshotId !== "string" || !UUID.test(definition.snapshotId)))
  )
    throw invalid("The template must specify a compatible host and optional snapshot.");
  const hostId = definition.hostId.toLowerCase();
  if (
    (source.dockerHostId !== undefined || source.dockerInstallationId !== undefined) &&
    (source.dockerHostId !== hostId || !source.dockerInstallationId || !source.templateRevision)
  )
    throw wrongHost();
  return { definition: { ...definition, hostId }, revision, scope };
}

export async function durableImageBase(tx: Sql, actor: Actor) {
  return usesHostLaunch(actor.provider)
    ? hostRevision(tx, actor.orgId, actor.ownerId, actor, true)
    : goldenSource(tx, actor.orgId, actor.ownerId, actor, true);
}

async function hostSource(
  tx: Sql,
  orgId: string,
  userId: string,
  source: Source,
  archived: boolean,
  admittedHost?: DurableHostSource["host"],
) {
  const { definition, revision, scope } = await hostRevision(tx, orgId, userId, source, archived);
  const { hostId } = definition;
  // WARNING: Lock members in UUID order before the host, which also serializes snapshot retirement.
  const members = await tx.query<{ user_id: string; owner_id: string }>(
    `select m.user_id,h.owner_id from public.docker_hosts h
     join public.members m on m.org_id=h.org_id and m.user_id in ($3,h.owner_id)
     where h.id=$1 and h.org_id=$2 order by m.user_id for share of m`,
    [hostId, orgId, userId],
  );
  const issuer = members.rows[0]?.owner_id;
  const locked = new Set(members.rows.map((row) => row.user_id));
  if (!issuer || !locked.has(userId) || !locked.has(issuer)) throw absent();
  const { rows } = await tx.query<{
    installation_id: string;
    draining: boolean;
    online: boolean;
    supports_durable_volume: boolean;
  }>(
    `select h.installation_id,${hostDrainingSql("h")} as draining,h.supports_durable_volume,
       (h.last_seen_at>now()-interval '90 seconds') is true as online
     from public.docker_hosts h where h.id=$1 and h.org_id=$2 and h.owner_id=$3
       and h.revoked_at is null and h.hash is not null and h.registration_hash is null
       and h.installation_id is not null for update of h`,
    [hostId, orgId, issuer],
  );
  const row = rows[0];
  if (!row) throw absent();
  if (source.dockerInstallationId !== undefined && source.dockerInstallationId !== row.installation_id)
    throw wrongHost();
  if (row.draining) throw new VaultError("conflict", "The host is draining.");
  if (!row.online) throw absent();
  if (!row.supports_durable_volume) throw invalid("The host does not support durable volumes.");
  const installationId = row.installation_id;
  let host: DurableHostSource["host"];
  if (definition.snapshotId === undefined) {
    // WARNING: Re-resolving a sealed wake against a newer release would revoke its original admission.
    if (admittedHost && !isOfficialSandboxImageReference(admittedHost.image))
      throw invalid("The admitted image must be an official sandbox digest.");
    host = { hostId, installationId, image: admittedHost?.image ?? officialSandboxImage() };
  } else {
    const snapshot = await resolveDockerSnapshot(tx, { userId, orgId }, definition.snapshotId).catch(
      (error: unknown) => {
        if (error instanceof DockerHostDraining) throw wrongSnapshot();
        throw error;
      },
    );
    if (scope === "org" && snapshot.visibility !== "org") throw absent();
    if (
      snapshot.host_id !== hostId ||
      snapshot.installation_id !== installationId ||
      !isDockerImageReference(snapshot.image_id) ||
      snapshot.image_id.includes("@")
    )
      throw wrongSnapshot();
    host = { hostId, installationId, snapshotId: snapshot.id, image: snapshot.image_id };
  }
  return { definition, revision, host } satisfies DurableHostSource;
}

export async function durableSource(
  tx: Sql,
  orgId: string,
  userId: string,
  source: Source,
  archived = false,
  admittedHost?: DurableHostSource["host"],
) {
  if ((source.orgId && source.orgId !== orgId) || (source.ownerId && source.ownerId !== userId)) throw absent();
  if (usesHostLaunch(source.provider)) return hostSource(tx, orgId, userId, source, archived, admittedHost);
  if (
    source.dockerHostId ||
    source.dockerInstallationId ||
    (source.goldenId && (source.templateId || source.templateRevision))
  )
    throw invalid("Choose one compatible durable launch source.");
  return goldenSource(tx, orgId, userId, source, archived);
}

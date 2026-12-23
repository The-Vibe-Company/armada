import { isDeepStrictEqual } from "node:util";
import type { TemplateDefinition } from "@armada/core";
import type { DurableAgentImageSource, updateDurableAgentImageRequest } from "@armada/core/contract";
import { assertLaunchSecretBindings, resolveLaunchVariables, type Sql, VaultError } from "@armada/core/server";
import type { output } from "zod";
import { durableSource, pending } from "./durable-agents-jobs.ts";
import { type Actor, type durableStore, first } from "./durable-agents-store.ts";

const invalid = (message: string) => new VaultError("invalid", message);
const changed = () => new VaultError("conflict", "Durable agent changed.");

function normalized(source: DurableAgentImageSource) {
  return (
    "goldenId" in source
      ? { goldenId: source.goldenId.toLowerCase() }
      : { templateId: source.templateId.toLowerCase(), templateRevision: source.templateRevision }
  ) satisfies DurableAgentImageSource;
}
function sourceOf({ goldenId, templateId, templateRevision }: Actor) {
  const source: DurableAgentImageSource =
    templateId && templateRevision ? { templateId, templateRevision } : { goldenId: goldenId! };
  return source;
}
function launchShapeWithoutGolden(definition: TemplateDefinition) {
  const { goldenId: _, goldenBinding: __, ...shape } = definition;
  return shape;
}
const wakeApplied = new Set(["goldenId", "goldenBinding", "secrets", "variables", "model", "reasoningEffort"]);
function definitionChanged(from: TemplateDefinition, to: TemplateDefinition | null, allowed: boolean) {
  if (to && isDeepStrictEqual(launchShapeWithoutGolden(from), launchShapeWithoutGolden(to))) return false;
  if (!to || !allowed) throw invalid("The target revision may differ from the current revision only in its golden.");
  const fields = (Object.keys({ ...from, ...to }) as (keyof TemplateDefinition)[])
    .filter((field) => !wakeApplied.has(field) && !isDeepStrictEqual(from[field], to[field]))
    .sort();
  if (fields.length)
    throw invalid(`The target revision cannot change ${fields.join(", ")}: a durable agent keeps these fields.`);
  return true;
}

const settled = ["sleeping", "error"] as const;
const liveSandboxJob = `select 1 from public.jobs j join public.durable_agent_sandboxes d on d.sandbox_id=j.sandbox_id
  where d.actor_id=$1 and d.org_id=$2 and j.state in ('queued','leased') limit 1`;

export async function changeDurableImage(
  tx: Sql,
  store: ReturnType<typeof durableStore>,
  actor: Actor,
  input: output<typeof updateDurableAgentImageRequest>,
) {
  const source = sourceOf(actor);
  const expected = normalized(input.expected);
  const target = normalized(input.target);
  if (actor.generation === input.expectedGeneration && isDeepStrictEqual(source, target)) return actor;
  if (
    "templateId" in source
      ? !("templateId" in target) || target.templateId !== source.templateId
      : !("goldenId" in target)
  )
    throw invalid("Choose another revision of the agent's template, or another golden for a golden-backed agent.");
  const ids = [actor.id, actor.orgId];
  if (
    !settled.some((status) => status === actor.status) ||
    actor.activeSandboxId ||
    (await first(tx.query(`select 1 ${pending} limit 1`, ids))) ||
    (await first(tx.query(liveSandboxJob, ids)))
  )
    throw new VaultError("conflict", "Durable agent must be asleep or failed, detached and idle.");
  if (actor.generation !== input.expectedGeneration || !isDeepStrictEqual(source, expected)) throw changed();
  const from = await durableSource(tx, actor.orgId, actor.ownerId, actor, true);
  const to = await durableSource(tx, actor.orgId, actor.ownerId, { provider: actor.provider, ...target });
  const volumeBinding = ({ golden }: typeof from) => {
    const { workspace, appId, environment } = golden.modal ?? {};
    return { provider: golden.provider, workspace, appId, environment };
  };
  if (!isDeepStrictEqual(volumeBinding(to), volumeBinding(from)))
    throw invalid("The target golden must use the agent's provider, Modal workspace, app and environment.");
  if (from.definition && definitionChanged(from.definition, to.definition, input.allowDefinitionChange === true)) {
    const owner = { orgId: actor.orgId, userId: actor.ownerId };
    await assertLaunchSecretBindings(tx, owner, to.definition!.secrets ?? []);
    await resolveLaunchVariables(tx, owner, to.definition!.variables);
  }
  return store.updateImage(tx, actor, input.expectedGeneration, source, target);
}

import { isDeepStrictEqual } from "node:util";
import type { TemplateDefinition } from "@armada/core";
import type { DurableAgentImageSource, updateDurableAgentImageRequest } from "@armada/core/contract";
import { type Sql, VaultError } from "@armada/core/server";
import type { output } from "zod";
import { durableSource, pending } from "./durable-agents-jobs.ts";
import { type Actor, type durableStore, first } from "./durable-agents-store.ts";

const invalid = (message: string) => new VaultError("invalid", message);
const changed = () => new VaultError("conflict", "Durable agent changed.");

function normalized(source: DurableAgentImageSource): DurableAgentImageSource {
  return "goldenId" in source
    ? { goldenId: source.goldenId.toLowerCase() }
    : { templateId: source.templateId.toLowerCase(), templateRevision: source.templateRevision };
}
function sourceOf({ goldenId, templateId, templateRevision }: Actor): DurableAgentImageSource {
  return templateId && templateRevision ? { templateId, templateRevision } : { goldenId: goldenId! };
}
/** Everything a template revision launches with except the golden snapshot it is pinned to. */
function launchShape(definition: TemplateDefinition) {
  const { goldenId: _, goldenBinding: __, ...shape } = definition;
  return shape;
}

const settled = ["sleeping", "error"] as const;
/** A queued or leased job on any sandbox the actor ever ran on (launch, stop, delete, ...). */
const sandboxWork = `select 1 from public.jobs j join public.durable_agent_sandboxes d on d.sandbox_id=j.sandbox_id
  where d.actor_id=$1 and d.org_id=$2 and j.state in ('queued','leased') limit 1`;

/**
 * Moves a detached actor that is asleep, or in error after a failed start, to another golden or another revision of
 * its template; status, volume, identity, generation, token, accounts, events and alarms stay. Callers hold the actor
 * row lock (`store.read(tx, scope, true)`) in `tx`. A failed start commits `error`, clears the sandbox and fails its
 * event in one wake commit, and the next event wakes `error` like `sleeping`, so no transition is needed here.
 * Event-less wake jobs (idle, drain, archive) are no-ops for a sleeping or failed actor, and alarms only become
 * events under this row lock, so pending events and sandbox jobs are the only work that could race the next launch.
 */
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
    (await first(tx.query(sandboxWork, ids)))
  )
    throw new VaultError("conflict", "Durable agent must be asleep or failed, detached and idle.");
  if (actor.generation !== input.expectedGeneration || !isDeepStrictEqual(source, expected)) throw changed();
  const from = await durableSource(tx, actor.orgId, actor.ownerId, actor, true);
  const to = await durableSource(tx, actor.orgId, actor.ownerId, { provider: actor.provider, ...target });
  const binding = ({ golden }: typeof from) => {
    const { workspace, appId, environment } = golden.modal ?? {};
    return { provider: golden.provider, workspace, appId, environment };
  };
  // The volume lives in the pinned Modal workspace, environment and App; compare the persisted binding exactly.
  if (!isDeepStrictEqual(binding(to), binding(from)))
    throw invalid("The target golden must use the agent's provider, Modal workspace, app and environment.");
  if (
    from.definition &&
    (!to.definition || !isDeepStrictEqual(launchShape(from.definition), launchShape(to.definition)))
  )
    throw invalid("The target revision may differ from the current revision only in its golden.");
  return store.updateImage(tx, actor, input.expectedGeneration, source, target);
}

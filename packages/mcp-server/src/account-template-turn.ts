import type { Harness, LaunchTemplate, TemplateDefinition } from "@armada/core";
import { templateAccountSteps } from "@armada/core/contract";
import { createSqlVaultStore, type Sql, VaultError } from "@armada/core/server";
import { releaseAccountCapacity } from "./account-capacity.ts";
import { launchCredentials } from "./launch-credentials.ts";
import { type RecoverTemplateCapacity, selectTemplateAccount } from "./template-account-selection.ts";
import { recordSandboxAccountUsagePricing } from "./turn-pricing.ts";

type Binding = {
  credential_id: string | null;
  credential_version: number | null;
  model: string | null;
};
type FrozenDefinition = { accountSteps?: unknown; model?: string };

export function matchesTemplateStep(definition: FrozenDefinition, binding: Binding) {
  const steps = templateAccountSteps.safeParse(definition.accountSteps);
  return (
    steps.success &&
    steps.data.some(
      (step) =>
        step.credentialId === binding.credential_id &&
        step.credentialVersion === binding.credential_version &&
        (step.model ?? definition.model) === binding.model,
    )
  );
}

export function hasTemplateSteps(parent: string) {
  return `exists(select 1 from public.template_launch_requests r where r.sandbox_id=${parent}
    and r.manifest->'definition' ? 'accountSteps')`;
}

export async function readTemplateTurn(tx: Sql, sandboxId: string, userId: string, orgId: string) {
  const {
    rows: [row],
  } = await tx.query<
    Binding & {
      id: string;
      scope: LaunchTemplate["scope"];
      role: "member" | "admin";
      harness: Harness;
      provider: string;
      reasoning_effort: string;
      authorized: boolean;
      definition: TemplateDefinition;
    }
  >(
    `select t.id,t.scope,m.role,s.harness,s.provider,s.credential_id,s.credential_version,s.model,s.reasoning_effort,
       r.manifest->'definition' as definition,
       (r.org_id=s.org_id and r.actor_id=s.owner_id and t.org_id=s.org_id
         and (t.scope='org' or t.owner_id=s.owner_id) and r.state='succeeded'
         and r.manifest->>'actorId'=s.owner_id::text and r.manifest->>'actorEpoch'=e.epoch::text
         and r.manifest->>'templateId'=t.id::text and r.manifest->>'revisionId'=r.revision_id::text
         and not exists(select 1 from public.orchestrator_children c where c.sandbox_id=s.id)
         and not exists(select 1 from public.orchestrators o where o.sandbox_id=s.id)) as authorized
     from public.template_launch_requests r join public.launch_templates t on t.id=r.template_id
     join public.sandboxes s on s.id=r.sandbox_id
     join public.members m on m.user_id=s.owner_id and m.org_id=s.org_id
     join public.mcp_actor_epochs e on e.user_id=m.user_id and e.org_id=m.org_id
     where s.id=$1 and s.owner_id=$2 and s.org_id=$3 and r.manifest->'definition' ? 'accountSteps'
     for update of m`,
    [sandboxId, userId, orgId],
  );
  if (!row) return;
  const { definition } = row;
  if (
    !row.authorized ||
    definition.provider !== row.provider ||
    definition.harness !== row.harness ||
    definition.reasoningEffort !== row.reasoning_effort ||
    !matchesTemplateStep(definition, row)
  )
    return null;
  return {
    actor: { userId, orgId, role: row.role },
    templateId: row.id,
    scope: row.scope,
    definition,
    current: { credentialId: row.credential_id, credentialVersion: row.credential_version, model: row.model },
  };
}

export async function templateTurnChange(
  tx: Sql,
  policy: NonNullable<Awaited<ReturnType<typeof readTemplateTurn>>>,
  id: string,
  key: string | undefined,
  clock = Date.now,
  recover?: RecoverTemplateCapacity,
) {
  const { actor, templateId, scope, definition } = policy;
  const { credentialId, credentialVersion, model } = await selectTemplateAccount(
    tx,
    actor,
    templateId,
    scope,
    definition,
    key,
    id,
    clock,
    recover,
  );
  if (
    credentialId === policy.current.credentialId &&
    credentialVersion === policy.current.credentialVersion &&
    model === policy.current.model
  )
    return;
  return { credentialId, credentialVersion, model };
}

export async function lockTemplateResume(tx: Sql, id: string, userId: string, orgId: string, key: string) {
  const policy = await readTemplateTurn(tx, id, userId, orgId);
  if (policy === null)
    throw new VaultError("credential_refused", "The template account policy is no longer authorized.");
  if (!policy) return;
  const replacement = await templateTurnChange(tx, policy, id, key);
  if (!replacement) return;
  const { actor, definition } = policy;
  const { credentialId, credentialVersion, model } = replacement;
  const credentials = await launchCredentials(createSqlVaultStore(tx), key).resolve(
    actor,
    definition.harness,
    credentialId,
    credentialVersion,
  );
  if (credentials.binding?.credentialId !== credentialId || credentials.binding.credentialVersion !== credentialVersion)
    throw new VaultError("credential_refused", "The selected account version changed.");
  await releaseAccountCapacity(tx, id);
  return { credentialId, credentialVersion, model, pricing: credentials.usagePricing ?? null };
}

export async function recordTemplateResume(
  tx: Sql,
  id: string,
  requestId: string,
  step: NonNullable<Awaited<ReturnType<typeof lockTemplateResume>>>,
) {
  await recordSandboxAccountUsagePricing(tx, id, step.credentialId, step.credentialVersion, step.pricing);
  await tx.query(
    `update public.account_turn_queue set account_id=$3,credential_version=$4,model=$5
     where sandbox_id=$1 and (state='queued' or (request_id=$2 and state='dispatching'))`,
    [id, requestId, step.credentialId, step.credentialVersion, step.model],
  );
}

"use server";

import { isSandboxProvider, type SandboxProviderId } from "@armada/core";
import { isUuid } from "@/lib/action";
import { selectedOrganization } from "@/lib/data/selected-org";
import { listSelectedTemplates } from "@/lib/data/templates";
import { requireViewer } from "@/lib/data/viewer";
import type { TemplateDefinition } from "@/lib/templates";

export type TemplateUsageFilter =
  | { kind: "skills" }
  | { kind: "snapshot"; id: string; provider: SandboxProviderId }
  | { kind: "connection" | "variable" | "secret"; id: string };

function usageFilter(kind: TemplateUsageFilter["kind"], id?: string, provider?: SandboxProviderId) {
  switch (kind) {
    case "skills":
      return { kind } as const;
    case "snapshot":
      return isUuid(id) && isSandboxProvider(provider) ? { kind, id, provider } : null;
    case "connection":
    case "variable":
    case "secret":
      return isUuid(id) ? { kind, id } : null;
    default:
      return null;
  }
}

function uses(definition: TemplateDefinition, filter: TemplateUsageFilter) {
  switch (filter.kind) {
    case "snapshot":
      return definition.goldenId === filter.id && definition.provider === filter.provider;
    case "connection":
      return definition.connections.includes(filter.id);
    case "variable":
      return definition.variables.some((binding) => binding.variableId === filter.id);
    case "secret":
      return definition.secrets?.some((binding) => binding.secretId === filter.id) ?? false;
    case "skills":
      return definition.skills.length > 0;
  }
}

export async function readTemplateUsage(
  orgId: string,
  kind: TemplateUsageFilter["kind"],
  id?: string,
  provider?: SandboxProviderId,
) {
  const filter = usageFilter(kind, id, provider);
  const [viewer, selected] = await Promise.all([requireViewer(), selectedOrganization()]);
  if (!viewer.token || !selected || selected.org.id !== orgId || !filter) return null;
  const list = await listSelectedTemplates();
  if (list.state !== "ready") return null;
  return {
    partial: list.items.some(({ revision }) => revision === null),
    matches: list.items.flatMap(({ id, name, revision }) =>
      revision && uses(revision.definition, filter) ? [{ id, name }] : [],
    ),
  };
}

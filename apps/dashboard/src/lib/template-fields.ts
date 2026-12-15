import { type Harness, MODEL_CATALOG, PROVIDER_LIMITS, type SandboxPlacementProviderId } from "@armada/core";
import type { TemplateDefinition, TemplateLookups } from "./templates.ts";

export const MAX_TEMPLATE_NAME = 200;

export function modelLabel(harness: Harness, model: string) {
  return MODEL_CATALOG[harness].models.find((option) => option.id === model)?.label ?? model;
}

export function unreadableSelections(
  previous: Pick<TemplateDefinition, "connections" | "variables" | "secrets">,
  lookups: Pick<TemplateLookups, "connections" | "variables" | "secrets">,
) {
  if (previous.connections.length > 0 && !lookups.connections)
    return "Tools could not be read, so this version's tools would be lost. Refresh and try again.";
  if (previous.secrets?.length && !lookups.secrets) return "Secrets could not be read. Refresh before publishing.";
  if (previous.variables.length > 0 && !lookups.variables)
    return "Variables could not be read, so this version's variables would be lost. Refresh and try again.";
  return null;
}

export const newRequestKey = () => `dashboard:${crypto.randomUUID()}`;

export function ttlOptions(provider: SandboxPlacementProviderId) {
  return [
    { value: "", label: "Default (4 hours)" },
    { value: "3600", label: "1 hour" },
    { value: "28800", label: "8 hours" },
    { value: "86400", label: "24 hours" },
    { value: "604800", label: "7 days" },
  ].filter((option) => !option.value || Number(option.value) <= PROVIDER_LIMITS[provider].maxTtlSeconds);
}

export function templatePlacementId(definition: TemplateDefinition) {
  return "hostId" in definition ? (definition.snapshotId ?? definition.hostId) : definition.goldenId;
}

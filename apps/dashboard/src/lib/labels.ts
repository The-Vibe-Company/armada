import { type Harness, mapHarnesses, SANDBOX_PLACEMENT_LABELS, type SandboxPlacementProviderId } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";

/** The agent a harness runs, as people know it. */
export const HARNESS_LABELS: Record<Harness, string> = mapHarnesses((descriptor) => descriptor.label);

/** A reasoning effort as the model pickers name it. */
export const EFFORT_LABEL: Record<string, string> = {
  default: "Default",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export const CLOUD_PROVIDERS_LABEL = "Cloud providers";
export const DOCKER_HOST_LABEL = "Docker host";
export const DOCKER_HOSTS_LABEL = "Docker hosts";

/** A Docker host's launch-picker group: its name (when set), the shared term and details such as its state. */
export function dockerHostGroup(name: string | null | undefined, ...details: string[]): string {
  return [name, DOCKER_HOST_LABEL, ...details].filter(Boolean).join(" · ");
}

export function sandboxProviderLabel(provider: SandboxPlacementProviderId) {
  return capabilities(provider).launchSource === "host"
    ? DOCKER_HOST_LABEL
    : `${SANDBOX_PLACEMENT_LABELS[provider]} cloud`;
}

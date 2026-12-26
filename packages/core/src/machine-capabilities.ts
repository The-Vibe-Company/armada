import {
  isSandboxPlacementProvider,
  PROVIDER_LIMITS,
  SANDBOX_PLACEMENT_PROVIDERS,
  type SandboxPlacementProviderId,
} from "./sandbox-provider.ts";

export const MACHINE_SIZES = ["small", "medium", "large", "xlarge"] as const;
export type MachineSize = (typeof MACHINE_SIZES)[number];

export interface MachineCapabilities {
  readonly launchSource: "golden" | "host";
  readonly maxTtlSeconds: number;
  readonly stopRetention: "disk" | "image" | "container";
  readonly snapshots: "required" | "optional";
  readonly extendLifetime: boolean;
  readonly humanSsh: boolean;
  readonly resourceSampler: boolean;
  readonly sizeResources: "instance-type" | "explicit-limits" | "none";
  readonly idleStop: boolean;
  readonly resumeAfterStop: boolean;
  readonly durableVolume: boolean;
  readonly sizes: readonly MachineSize[];
}

const catalogSizes = Object.freeze([...MACHINE_SIZES]);
const machineCapabilities = {
  boat: Object.freeze({
    launchSource: "golden",
    maxTtlSeconds: PROVIDER_LIMITS.boat.maxTtlSeconds,
    stopRetention: "disk",
    snapshots: "required",
    extendLifetime: true,
    humanSsh: true,
    resourceSampler: true,
    sizeResources: "instance-type",
    idleStop: true,
    resumeAfterStop: true,
    durableVolume: false,
    sizes: catalogSizes,
  }),
  modal: Object.freeze({
    launchSource: "golden",
    maxTtlSeconds: PROVIDER_LIMITS.modal.maxTtlSeconds,
    stopRetention: "image",
    snapshots: "optional",
    extendLifetime: true,
    humanSsh: true,
    resourceSampler: true,
    sizeResources: "explicit-limits",
    idleStop: true,
    resumeAfterStop: true,
    durableVolume: true,
    sizes: catalogSizes,
  }),
  docker: Object.freeze({
    launchSource: "host",
    maxTtlSeconds: PROVIDER_LIMITS.docker.maxTtlSeconds,
    stopRetention: "container",
    snapshots: "optional",
    extendLifetime: false,
    humanSsh: false,
    resourceSampler: false,
    sizeResources: "none",
    idleStop: false,
    resumeAfterStop: true,
    durableVolume: true,
    sizes: Object.freeze([]),
  }),
} as const satisfies Record<SandboxPlacementProviderId, MachineCapabilities>;

const runtimePolicies = {
  boat: { openCodeRequiresDiscovery: true, connectionTest: "runtime-enrollment" },
  modal: { openCodeRequiresDiscovery: false, connectionTest: "supported" },
  docker: { openCodeRequiresDiscovery: false, connectionTest: "unsupported" },
} as const satisfies Record<
  SandboxPlacementProviderId,
  {
    openCodeRequiresDiscovery: boolean;
    connectionTest: "runtime-enrollment" | "supported" | "unsupported";
  }
>;

export function openCodeRequiresRuntimeDiscovery(provider: unknown) {
  return isSandboxPlacementProvider(provider) && runtimePolicies[provider].openCodeRequiresDiscovery;
}

export function modelConnectionTestSupport(provider: unknown) {
  return isSandboxPlacementProvider(provider) ? runtimePolicies[provider].connectionTest : "unsupported";
}

export function capabilities(providerId: SandboxPlacementProviderId) {
  const machine: MachineCapabilities = machineCapabilities[providerId];
  return machine;
}

export function durableProviders<Source extends MachineCapabilities["launchSource"]>(source: Source) {
  type Match = { durableVolume: true; launchSource: Source };
  type Eligible = {
    [Id in SandboxPlacementProviderId]: (typeof machineCapabilities)[Id] extends Match ? Id : never;
  }[SandboxPlacementProviderId];
  return SANDBOX_PLACEMENT_PROVIDERS.filter((id): id is Eligible => {
    const machine = capabilities(id);
    return machine.durableVolume && machine.launchSource === source;
  });
}

export function assertDurableVolumeSupported(provider: SandboxPlacementProviderId) {
  if (!capabilities(provider).durableVolume) {
    throw new Error(`Provider '${provider}' does not support durable volumes.`);
  }
}

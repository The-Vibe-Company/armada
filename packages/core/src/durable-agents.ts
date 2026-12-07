export type * from "./contract/durable-agents.ts";
export { assertDurableVolumeSupported } from "./machine-capabilities.ts";

export const DURABLE_ACTOR_PROTOCOL = "armada-actor-http@1";
export const DEFAULT_DURABLE_STATE_DIR = "/var/lib/armada-state";
export const DEFAULT_DURABLE_IDLE_TIMEOUT_SECONDS = 45;

export const durableActorHttpRoutes = {
  health: { method: "GET", path: "/health" },
  events: { method: "POST", path: "/events" },
  drain: { method: "POST", path: "/drain" },
} as const;

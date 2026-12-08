import { type DurableAgent, durableAgent } from "@armada/core/contract/durable-agents";
import type { Tone } from "./status-tone.ts";

export type { DurableAgent };
export type DurableAgentStatus = DurableAgent["status"];
export type DurableAgentBucket = "active" | "sleeping" | "archived" | "error";

type Look = { tone: Tone; pulse: boolean; label: string; bucket: DurableAgentBucket };

const LOOKS: Record<DurableAgentStatus, Look> = {
  waking: { tone: "warning", pulse: true, label: "Waking", bucket: "active" },
  running: { tone: "success", pulse: true, label: "Running", bucket: "active" },
  draining: { tone: "warning", pulse: true, label: "Going to sleep", bucket: "active" },
  sleeping: { tone: "neutral", pulse: false, label: "Sleeping", bucket: "sleeping" },
  error: { tone: "destructive", pulse: false, label: "Error", bucket: "error" },
  archived: { tone: "neutral", pulse: false, label: "Archived", bucket: "archived" },
};

export function durableAgentLook(status: DurableAgentStatus) {
  return LOOKS[status];
}

export function countDurableAgents(agents: readonly DurableAgent[]) {
  const counts = { all: agents.length, active: 0, sleeping: 0, archived: 0, error: 0 };
  for (const agent of agents) counts[LOOKS[agent.status].bucket] += 1;
  return counts;
}

export function canArchiveDurableAgent(agent: DurableAgent, viewer: { userId: string; admin: boolean }) {
  return agent.status !== "archived" && (viewer.admin || agent.ownerId === viewer.userId);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseOne(value: unknown, orgId: string) {
  const parsed = durableAgent.safeParse(value);
  return parsed.success && parsed.data.orgId === orgId ? parsed.data : null;
}

export function parseDurableAgents(payload: unknown, orgId: string) {
  if (!isRecord(payload) || !Array.isArray(payload.agents)) return null;
  return payload.agents.map((value) => parseOne(value, orgId)).filter((agent) => agent !== null);
}

export function parseDurableAgent(payload: unknown, orgId: string) {
  return parseOne(payload, orgId);
}

export function durableAgentFailure(error: { status?: number | undefined; message: string }) {
  if (error.status === 403) return "Only the agent's owner or an organization admin can archive it.";
  if (error.status === 404) return "This durable agent no longer exists in this organization.";
  if (error.status === 409) return "The agent changed while archiving. Reload and try again.";
  return error.message;
}

export function isUnsupportedDurableRoute(error: { status?: number | undefined; code?: string | undefined }) {
  return error.status === 404 && (error.code === "unknown_route" || error.code === undefined);
}

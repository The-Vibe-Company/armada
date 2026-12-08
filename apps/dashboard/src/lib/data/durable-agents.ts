import { cache } from "react";
import { ControlError, createDurableAgentControl } from "@/lib/control";
import { isUnsupportedDurableRoute } from "@/lib/durable-agents";
import { mcpUrl } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import { selectedOrganization } from "./selected-org";
import { requireViewer } from "./viewer";

export async function viewerDurableAgents() {
  const viewer = await requireViewer(),
    url = mcpUrl();
  return url && viewer.token ? createDurableAgentControl({ serverUrl: url, token: viewer.token }) : null;
}

type Viewer = { orgId: string; userId: string; admin: boolean };
type Load<T> =
  | ({ state: "ready" } & Viewer & T)
  | { state: "no-org" | "not-configured" | "not-found" }
  | { state: "error" | "unsupported"; message: string };

async function load<T>(
  read: (control: NonNullable<Awaited<ReturnType<typeof viewerDurableAgents>>>, orgId: string) => Promise<T>,
) {
  const [viewer, selected] = await Promise.all([requireViewer(), selectedOrganization()]);
  if (!selected) return { state: "no-org" } satisfies Load<T>;
  const control = await viewerDurableAgents();
  if (!control) return { state: "not-configured" } satisfies Load<T>;
  const scope = { orgId: selected.org.id, userId: viewer.id, admin: selected.role === "admin" };
  try {
    const ready: Load<T> = { state: "ready", ...scope, ...(await read(control, scope.orgId)) };
    return ready;
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    if (isUnsupportedDurableRoute(error))
      return {
        state: "unsupported",
        message: "This Armada server does not offer durable agents yet.",
      } satisfies Load<T>;
    if (error.status === 404) return { state: "not-found" } satisfies Load<T>;
    return { state: "error", message: error.message } satisfies Load<T>;
  }
}

export const listSelectedDurableAgents = cache(() =>
  load(async (control, orgId) => ({ agents: await control.list(orgId) })),
);

export const getSelectedDurableAgent = cache((id: string) =>
  load(async (control, orgId) => ({ agent: await control.get(orgId, id) })),
);

export async function durableAgentSandboxes(orgId: string, actorId?: string) {
  const supabase = await createClient();
  let query = supabase
    .from("durable_agent_sandboxes")
    .select("sandbox_id,actor_id,generation,created_at")
    .eq("org_id", orgId);
  if (actorId) query = query.eq("actor_id", actorId);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(actorId ? 50 : 500);
  if (error) return null;
  const byAgent = new Map<string, typeof data>();
  for (const row of data) byAgent.set(row.actor_id, [...(byAgent.get(row.actor_id) ?? []), row]);
  return byAgent;
}

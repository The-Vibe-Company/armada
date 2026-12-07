import { isSandboxProvider } from "@armada/core";
import { cache } from "react";
import { ControlError, controlPost, createTemplateControl } from "@/lib/control";
import { mcpUrl } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import { parseListedTemplate, type TemplateItem, type TemplateLookups } from "@/lib/templates";
import { type ConnectionList, listSelectedConnections } from "./connections";
import { readSelectedDockerHosts } from "./docker-hosts";
import { readSelectedDockerSnapshots } from "./docker-snapshots";
import { type GoldenRow, listGoldens } from "./goldens";
import { selectedOrganization } from "./selected-org";
import { listSelectedVault, type VaultList } from "./variables";
import { requireViewer } from "./viewer";

/** The template client acting as the signed-in viewer, or null when no Armada server is configured. */
export async function viewerTemplates() {
  const viewer = await requireViewer();
  const url = mcpUrl();
  if (!url || !viewer.token) return null;
  return createTemplateControl({ serverUrl: url, token: viewer.token });
}

export type TemplateList =
  | { state: "ready"; userId: string; items: TemplateItem[] }
  | { state: "no-org" }
  | { state: "not-configured" }
  /** An older server without the template routes: not a failure of this page. */
  | { state: "unsupported"; message: string }
  | { state: "error"; message: string };

/** The selected org's visible templates and the current definitions embedded in the list response. */
export const listSelectedTemplates = cache(async (): Promise<TemplateList> => {
  const [viewer, selected] = await Promise.all([requireViewer(), selectedOrganization()]);
  if (!selected) return { state: "no-org" };
  const serverUrl = mcpUrl();
  if (!serverUrl || !viewer.token) return { state: "not-configured" };
  const org = selected.org.id;
  try {
    const { items: raw } = await controlPost(
      { serverUrl, token: viewer.token },
      "/api/v1/templates/list",
      { org },
      "templates",
    );
    if (!Array.isArray(raw)) throw new ControlError("The Armada server sent no template list.");
    const items = raw.flatMap((value): TemplateItem[] => {
      const item = parseListedTemplate(value);
      return item?.orgId === org ? [item] : [];
    });
    return { state: "ready", userId: viewer.id, items };
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    if (error.status === 404 && (error.code === "unknown_route" || error.code === undefined))
      return { state: "unsupported", message: error.message };
    return { state: "error", message: error.message };
  }
});

/**
 * What templates refer to, as the viewer sees it now: the org's environments, tools and readable variables. A list
 * the server could not give is null, so nothing is judged from it.
 */
export async function templateLookups(): Promise<TemplateLookups> {
  const [goldens, connections, vault, hosts, snapshots] = await Promise.all([
    createClient().then(listGoldens),
    listSelectedConnections(),
    listSelectedVault(),
    readSelectedDockerHosts(),
    readSelectedDockerSnapshots(),
  ]);
  return {
    ...lookupsFrom(goldens, connections, vault),
    hosts: hosts.state === "ready" ? hosts.list.hosts : [],
    snapshots: snapshots.state === "ready" ? snapshots.snapshots : [],
  };
}

export function lookupsFrom(
  goldens: readonly GoldenRow[],
  connections: ConnectionList,
  vault: VaultList,
): TemplateLookups {
  return {
    // A golden on a provider goldens do not support is left out, never a failed page (#1398).
    goldens: goldens.flatMap((golden) =>
      isSandboxProvider(golden.provider)
        ? [
            {
              id: golden.id,
              name: golden.name,
              provider: golden.provider,
              visibility: golden.visibility,
              ready: Boolean(golden.provider_snapshot_id),
            },
          ]
        : [],
    ),
    connections:
      connections.state === "ready"
        ? connections.connections.map(({ id, name, scope, status }) => ({ id, name, scope, status }))
        : null,
    secrets:
      vault.state === "ready"
        ? vault.items
            .filter((item) => item.kind === "secret")
            .map(({ id, name, scope, version, status, expiresAt }) => ({ id, name, scope, version, status, expiresAt }))
        : null,
    variables:
      vault.state === "ready"
        ? vault.items
            .filter((item) => item.kind === "variable")
            .map(({ id, name, scope, version, status }) => ({ id, name, scope, version, status }))
        : null,
  };
}

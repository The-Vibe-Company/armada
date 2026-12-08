import { BotIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import {
  DurableAgentBadge,
  DurableAgentDetail,
  DurableAgentSandboxLink,
  DurableAgentsUnavailable,
  durableAgentTemplateLabel,
} from "@/components/durable-agents";
import { Empty, PageHeader } from "@/components/page-header";
import { ResourceBrowser, type ResourceRow } from "@/components/resource-browser";
import { durableAgentSandboxes, listSelectedDurableAgents } from "@/lib/data/durable-agents";
import { viewerTemplates } from "@/lib/data/templates";
import { canArchiveDurableAgent, countDurableAgents, durableAgentLook } from "@/lib/durable-agents";
import { ITEM_PARAM } from "@/lib/resource-list";

export const metadata: Metadata = { title: "Durable agents" };
export const dynamic = "force-dynamic";
const DESCRIPTION =
  "Long-lived agents that keep their state, sleep with no compute between events, and wake on a sandbox of their own.";

export default async function DurableAgentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [list, query] = await Promise.all([listSelectedDurableAgents(), searchParams]);
  const header = <PageHeader title="Durable agents" description={DESCRIPTION} />;
  if (list.state !== "ready")
    return (
      <>
        {header}
        <DurableAgentsUnavailable read={list} reload="/durable-agents" />
      </>
    );
  const [templates, sandboxes] = await Promise.all([
    viewerTemplates()
      .then((control) => control?.list(list.orgId) ?? [])
      .catch(() => []),
    durableAgentSandboxes(list.orgId),
  ]);
  const now = Date.now();
  const counts = countDurableAgents(list.agents);
  const agents = list.agents.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rows: ResourceRow[] = agents.map((agent) => {
    const look = durableAgentLook(agent.status);
    const template = durableAgentTemplateLabel(agent, templates.find((x) => x.id === agent.templateId)?.name);
    return {
      key: agent.id,
      name: agent.externalRef,
      search: `${agent.externalRef} ${agent.id} ${template} ${look.label} ${agent.activeSandboxId ?? ""}`,
      filters: [look.bucket],
      meta: null,
      state: null,
      columns: [
        { key: "status", content: <DurableAgentBadge status={agent.status} /> },
        { key: "generation", content: <span className="tabular-nums">Gen {agent.generation}</span> },
        { key: "template", content: <span className="text-muted-foreground">{template}</span> },
        { key: "sandbox", content: <DurableAgentSandboxLink agent={agent} /> },
        {
          key: "updated",
          content: (
            <Link href={`/durable-agents/${agent.id}`} className="whitespace-nowrap underline underline-offset-4">
              Open
            </Link>
          ),
        },
      ],
      attrs: { "data-durable-agent": agent.externalRef },
      subtitle: `${look.label} · ${agent.provider} · Gen ${agent.generation}`,
      detail: (
        <DurableAgentDetail
          agent={agent}
          templateName={templates.find((x) => x.id === agent.templateId)?.name}
          sandboxes={sandboxes ? (sandboxes.get(agent.id) ?? []) : null}
          canArchive={canArchiveDurableAgent(agent, list)}
          now={now}
        />
      ),
    };
  });
  return (
    <ResourceBrowser
      variant="table"
      columns={["Agent", "Status", "Generation", "Launches from", "Sandbox", "Page"]}
      title="Durable agents"
      description={DESCRIPTION}
      meta={`${counts.all} · ${counts.active} awake`}
      label="Durable agents"
      rows={rows}
      blockers={[]}
      filters={[
        { key: "active", label: "Active" },
        { key: "sleeping", label: "Sleeping" },
        { key: "archived", label: "Archived" },
        ...(counts.error ? [{ key: "error", label: "Error" }] : []),
      ]}
      searchPlaceholder="Search by external ref, ID or template"
      initial={typeof query[ITEM_PARAM] === "string" ? query[ITEM_PARAM] : null}
      empty={
        <Empty title="No durable agents yet" icon={<BotIcon />}>
          Create one from a template or snapshot with the Armada API, SDK or CLI. It appears here, sleeping until its
          first event.
        </Empty>
      }
    />
  );
}

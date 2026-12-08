import { ArrowLeftIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DurableAgentBadge, DurableAgentDetail, DurableAgentsUnavailable } from "@/components/durable-agents";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { isUuid } from "@/lib/action";
import { durableAgentSandboxes, getSelectedDurableAgent } from "@/lib/data/durable-agents";
import { viewerTemplates } from "@/lib/data/templates";
import { canArchiveDurableAgent } from "@/lib/durable-agents";

export const metadata: Metadata = { title: "Durable agent" };
export const dynamic = "force-dynamic";

export default async function DurableAgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const read = await getSelectedDurableAgent(id);
  if (read.state === "not-found") notFound();
  const back = (
    <Button asChild variant="ghost" size="sm" className="-ml-2 w-fit text-muted-foreground">
      <Link href="/durable-agents">
        <ArrowLeftIcon />
        Durable agents
      </Link>
    </Button>
  );
  if (read.state !== "ready")
    return (
      <div className="space-y-4">
        {back}
        <DurableAgentsUnavailable read={read} reload={`/durable-agents/${id}`} />
      </div>
    );
  const { agent } = read;
  const [templates, sandboxes] = await Promise.all([
    agent.templateId
      ? viewerTemplates()
          .then((control) => control?.list(read.orgId) ?? [])
          .catch(() => [])
      : [],
    durableAgentSandboxes(read.orgId, agent.id),
  ]);
  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      {back}
      <PageHeader
        title={agent.externalRef}
        description="A long-lived agent: its state survives sleep, and each wake runs on a new sandbox."
        meta={<DurableAgentBadge status={agent.status} />}
      />
      <div className="rounded-xl border bg-card p-5 shadow-xs">
        <DurableAgentDetail
          agent={agent}
          templateName={templates.find((x) => x.id === agent.templateId)?.name}
          sandboxes={sandboxes ? (sandboxes.get(agent.id) ?? []) : null}
          canArchive={canArchiveDurableAgent(agent, read)}
          now={Date.now()}
        />
      </div>
    </div>
  );
}

import Link from "next/link";
import type { ReactNode } from "react";
import { archiveDurableAgent } from "@/app/actions/durable-agents";
import { ConfirmedAction } from "@/components/confirmed-action";
import { CopyButton } from "@/components/copy-button";
import { CreatedAt } from "@/components/created-at";
import { Empty } from "@/components/page-header";
import { PanelSection } from "@/components/state-cell";
import { ToneBadge } from "@/components/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { type DurableAgent, durableAgentLook } from "@/lib/durable-agents";

export function DurableAgentBadge({ status }: { status: DurableAgent["status"] }) {
  const look = durableAgentLook(status);
  return (
    <ToneBadge tone={look.tone} pulse={look.pulse} data-durable-status={status}>
      {look.label}
    </ToneBadge>
  );
}

export function DurableAgentSandboxLink({ agent }: { agent: DurableAgent }) {
  if (agent.activeSandboxId)
    return (
      <Link href={`/sandboxes/${agent.activeSandboxId}`} className="font-mono text-xs underline underline-offset-4">
        {agent.activeSandboxId.slice(0, 8)}
      </Link>
    );
  return (
    <span className="text-muted-foreground">
      {agent.status === "archived" ? "None" : "Hibernated, no compute running"}
    </span>
  );
}

export function durableAgentTemplateLabel(agent: DurableAgent, templateName?: string) {
  if (!agent.templateId) return agent.goldenId ? `Snapshot ${agent.goldenId.slice(0, 8)}` : "None";
  const name = templateName ?? `Template ${agent.templateId.slice(0, 8)}`;
  return agent.templateRevision ? `${name}, revision ${agent.templateRevision}` : name;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Id({ value, label }: { value: string; label: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="truncate font-mono text-xs">{value}</span>
      <CopyButton value={value} label={label} />
    </span>
  );
}

export function DurableAgentDetail({
  agent,
  templateName,
  sandboxes,
  canArchive,
  now,
}: {
  agent: DurableAgent;
  templateName?: string | undefined;
  sandboxes: { sandbox_id: string; generation: number; created_at: string }[] | null;
  canArchive: boolean;
  now: number;
}) {
  return (
    <div className="space-y-5">
      <PanelSection title="Agent">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Status</dt>
          <dd id={`durable-agent-${agent.id}-status`} tabIndex={-1} className="outline-none">
            <DurableAgentBadge status={agent.status} />
          </dd>
          <Fact label="ID">
            <Id value={agent.id} label="Copy durable agent ID" />
          </Fact>
          <Fact label="External ref">
            <Id value={agent.externalRef} label="Copy external ref" />
          </Fact>
          <Fact label="Generation">Gen {agent.generation}</Fact>
          <Fact label="Provider">{agent.provider}</Fact>
          <Fact label="Launches from">
            {agent.templateId ? (
              <Link href={`/templates?item=${agent.templateId}`} className="underline underline-offset-4">
                {durableAgentTemplateLabel(agent, templateName)}
              </Link>
            ) : (
              durableAgentTemplateLabel(agent)
            )}
          </Fact>
          <Fact label="Sandbox">
            <DurableAgentSandboxLink agent={agent} />
          </Fact>
          <Fact label="State directory">
            <span className="font-mono text-xs">{agent.stateDir}</span>
          </Fact>
          <Fact label="Sleeps after">{agent.idleTimeoutSeconds} s without events</Fact>
          <Fact label="Child templates">
            {agent.allowedChildTemplates.length ? (
              <span className="font-mono text-xs">
                {agent.allowedChildTemplates.map((id) => id.slice(0, 8)).join(", ")}
              </span>
            ) : (
              "None allowed"
            )}
          </Fact>
          <Fact label="Last event">
            {agent.lastEventAt ? <CreatedAt iso={agent.lastEventAt} now={now} /> : "None yet"}
          </Fact>
          <Fact label="Created">
            <CreatedAt iso={agent.createdAt} now={now} />
          </Fact>
          <Fact label="Updated">
            <CreatedAt iso={agent.updatedAt} now={now} />
          </Fact>
        </dl>
      </PanelSection>
      <PanelSection title="Sandboxes it ran on">
        {sandboxes === null ? (
          <p className="text-sm text-muted-foreground">Its sandboxes could not be loaded. Reload to try again.</p>
        ) : sandboxes.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet. It wakes on its first event.</p>
        ) : (
          <ul className="divide-y rounded-xl border text-sm">
            {sandboxes.map((row) => (
              <li key={row.sandbox_id} className="flex items-center justify-between gap-3 px-3 py-2">
                <Link href={`/sandboxes/${row.sandbox_id}`} className="font-mono text-xs underline underline-offset-4">
                  {row.sandbox_id.slice(0, 8)}
                </Link>
                <span className="text-xs text-muted-foreground">
                  Gen {row.generation} · <CreatedAt iso={row.created_at} now={now} />
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">These sandboxes are left out of the Sandboxes list.</p>
      </PanelSection>
      {canArchive && (
        <ConfirmedAction
          action={archiveDurableAgent}
          trigger="Archive"
          triggerLabel={`Archive ${agent.externalRef}`}
          title={`Archive ${agent.externalRef}?`}
          description="Queued events fail and alarms are canceled. Armada stops the sandbox and permanently deletes its state volume in the background. For Docker agents, cleanup waits until the host reconnects if it is offline. This cannot be undone."
          confirm="Archive agent"
          pendingLabel="Archiving…"
          successFocusId={`durable-agent-${agent.id}-status`}
        >
          <input type="hidden" name="org" value={agent.orgId} />
          <input type="hidden" name="id" value={agent.id} />
        </ConfirmedAction>
      )}
    </div>
  );
}

export function DurableAgentsUnavailable({
  read,
  reload,
}: {
  read: { state: string; message?: string };
  reload: string;
}) {
  if (read.state === "no-org")
    return (
      <Empty
        title="No organization yet"
        action={
          <Button asChild>
            <Link href="/orgs">Choose an organization</Link>
          </Button>
        }
      >
        Create or join an organization to see its durable agents.
      </Empty>
    );
  return (
    <Alert variant={read.state === "error" ? "destructive" : "default"} role="alert">
      <AlertTitle>Durable agents could not be loaded</AlertTitle>
      <AlertDescription>
        <p>{read.message ?? "Ask an Armada administrator to finish setup, then reload."}</p>
        <Button asChild variant="outline" size="sm" className="mt-2">
          <a href={reload}>Reload</a>
        </Button>
      </AlertDescription>
    </Alert>
  );
}

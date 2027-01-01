import { describeSandboxFailure, dockerWorkspaceReclaimedMessage } from "@armada/core";
import { type DockerStartupDiagnostic, MAX_LOG_PAGES, readLogsOperation } from "@armada/core/contract";
import { capabilities } from "@armada/core/machine-capabilities";
import Link from "next/link";
import {
  AddSandboxTime,
  CopyRecoveryCommand,
  PushSandboxWork,
  SandboxAttentionActions,
  SandboxAttentionUpdates,
} from "@/components/sandbox-attention-actions";
import { OutcomeBadge, OutcomeDetail } from "@/components/task-outcome";
import { Button } from "@/components/ui/button";
import { viewerGateway } from "@/lib/data/gateway";
import type { SandboxDetail } from "@/lib/data/sandboxes";
import { listMemberships, type Viewer } from "@/lib/data/viewer";
import { hostDrivingRefusal } from "@/lib/durable-backing";
import { GatewayError } from "@/lib/gateway";
import { parseTaskOutcome, preservationView } from "@/lib/outcome";
import { createAttentionReader, sandboxAttention, type TurnSummary } from "@/lib/sandbox-attention";
import { createClient } from "@/lib/supabase/server";

const readAttentionTurn = createAttentionReader({ MAX_LOG_PAGES, readLogsOperation });

/** The highest-priority recovery owns the single banner. */
export async function SandboxAttention({
  sandbox,
  viewer,
  startupFailure,
}: {
  sandbox: SandboxDetail;
  viewer: Viewer;
  startupFailure?: Promise<DockerStartupDiagnostic | null> | undefined;
}) {
  const gateway = viewerGateway(viewer);
  let turn: TurnSummary | null = null;
  const preserved = preservationView(sandbox.preservation_note, sandbox.status, sandbox.id, true);
  const host = sandbox.status === "failed" && capabilities(sandbox.provider).launchSource === "host";
  if (gateway) {
    try {
      turn = await readAttentionTurn(gateway.logs, sandbox);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
    }
  }
  const diagnostic = sandbox.status === "failed" ? await startupFailure : null;
  const dockerReason = diagnostic?.reason ?? (diagnostic?.oomKilled ? "oom_killed" : undefined);
  // WARNING: Admission clears the outcome and public receipt IDs cannot identify its native owner.
  let outcome = sandbox.task_outcome;
  if (gateway && turn && turn.status !== "running" && turn.status !== "failed" && parseTaskOutcome(outcome)) {
    const client = await createClient();
    const { data } = await client
      .from("sandboxes")
      .select("status,conversation_ids,task_prompt_id,task_outcome")
      .eq("id", sandbox.id)
      .eq("org_id", sandbox.org_id)
      .maybeSingle();
    if (
      !data ||
      data.status !== sandbox.status ||
      !Array.isArray(data.conversation_ids) ||
      data.conversation_ids.at(-1) !== sandbox.conversation_ids.at(-1) ||
      (data.task_prompt_id !== sandbox.task_prompt_id && data.status === "running") ||
      (data.task_outcome === null && !data.task_prompt_id) ||
      (data.task_outcome !== null && !parseTaskOutcome(data.task_outcome))
    )
      turn = null;
    outcome = data?.task_outcome ?? null;
  }
  const view = sandboxAttention({ ...sandbox, task_outcome: gateway && !turn ? null : outcome }, turn, new Date());
  let title: string | null = null;
  let detail: string | null = null;
  let action: React.ReactNode = null;
  const reclaimed = sandbox.status === "deleted" ? dockerWorkspaceReclaimedMessage(sandbox.status_reason) : null;
  if (reclaimed) {
    title = "Workspace reclaimed";
    detail = reclaimed;
  } else if (sandbox.status === "failed") {
    const hostFailure = host
      ? describeSandboxFailure(dockerReason ?? sandbox.status_reason ?? sandbox.lifecycle_error)
      : null;
    const repositoryAccess =
      hostFailure &&
      /^Repository [\w.-]+ (?:needs a GitHub connection with read access|could not be verified as public before launch)\./.test(
        sandbox.status_reason ?? "",
      );
    title = repositoryAccess
      ? "Repository access needs attention"
      : (hostFailure?.title ?? view.state.failure?.title ?? "This sandbox failed.");
    detail =
      sandbox.status_reason?.includes("before launching again") ||
      sandbox.status_reason?.startsWith("Runtime credential projection failed.")
        ? sandbox.status_reason
        : (hostFailure?.hint ?? "It takes no new messages. Launch a new sandbox to continue.");
    if (repositoryAccess)
      detail = "Connect GitHub in Settings and grant the Armada GitHub App read access, then launch again.";
    action =
      detail === sandbox.status_reason ? null : (
        <Button asChild size="sm">
          <Link href="/sandboxes">Launch a new one</Link>
        </Button>
      );
  } else if (view.state.failure) {
    title = view.state.failure.title;
    detail = view.state.failure.hint;
    if (view.state.failure.fix)
      action = (
        <Button asChild size="sm">
          <Link href={view.state.failure.fix.href}>
            {view.state.failure.fix.label === "Reconnect the account"
              ? "Reconnect in Models"
              : view.state.failure.fix.label}
          </Link>
        </Button>
      );
  } else if (preserved?.kind === "preserved") {
    title = "Work that was not pushed has been saved.";
    detail = "Get it back with one command in your terminal.";
    if (preserved.command) action = <CopyRecoveryCommand command={preserved.command} />;
  } else if (view.attention === "interrupted" || view.attention === "unconcluded") {
    title =
      view.attention === "interrupted"
        ? "Your message was interrupted before the agent answered."
        : "The agent stopped without saying what it did.";
    action = (
      <SandboxAttentionActions
        sandboxId={sandbox.id}
        name="this sandbox"
        status={sandbox.status}
        configured={gateway !== null}
        busy={false}
        attention={view.attention}
        resend={view.resend}
        ackKey={view.ackKey}
        dismissed={false}
      />
    );
    if (hostDrivingRefusal(sandbox)) action = null;
  } else if (view.attention === "expiring") {
    title = `${view.expiry?.text ?? "Little time left"} and the agent is still working.`;
    const { extendLifetime } = capabilities(sandbox.provider);
    detail = extendLifetime
      ? "When time is up Armada tries to save work that was not pushed."
      : "The time limit cannot be extended on a Docker host.";
    const memberships = await listMemberships(await createClient(), viewer.id);
    if (
      extendLifetime &&
      (sandbox.owner_id === viewer.id ||
        memberships.some((item) => item.org.id === sandbox.org_id && item.role === "admin"))
    )
      action = (
        <div className="flex flex-wrap items-start gap-2">
          <AddSandboxTime sandboxId={sandbox.id} />
          <PushSandboxWork sandboxId={sandbox.id} restarts={sandbox.harness !== "claude"} />
        </div>
      );
  } else if (view.state.outcome?.kind === "ready" && !view.state.outcome.merged && view.state.outcome.pr?.href) {
    title = "Ready to merge.";
    action = (
      <Button asChild size="sm">
        <Link href={view.state.outcome.pr.href} target="_blank" rel="noopener noreferrer">
          Open the pull request
        </Link>
      </Button>
    );
  } else if (view.state.outcome?.kind === "blocked") {
    title = "The agent needs your help.";
    detail = view.state.outcome.reason;
  }
  return (
    <>
      <SandboxAttentionUpdates initialStatus={sandbox.status} />
      {title && (
        <section
          data-sandbox-attention={view.attention ?? "failed"}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${sandbox.status === "failed" ? "border-destructive/30 bg-destructive/5" : "border-border bg-muted/40"}`}
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">{title}</p>
            {detail && <p className="mt-1 text-xs text-muted-foreground">{detail}</p>}
            {diagnostic?.exitCode !== undefined && (
              <p className="mt-1 text-xs text-muted-foreground">Container exit code {diagnostic.exitCode}</p>
            )}
            {diagnostic?.oomKilled === true && dockerReason !== "oom_killed" && (
              <p className="mt-1 text-xs text-muted-foreground">Docker reported an out-of-memory kill.</p>
            )}
            {sandbox.status === "failed" && view.state.outcome && (
              <div className="mt-2 space-y-1">
                <OutcomeBadge outcome={view.state.outcome} />
                <OutcomeDetail outcome={view.state.outcome} />
              </div>
            )}
          </div>
          {action}
        </section>
      )}
    </>
  );
}

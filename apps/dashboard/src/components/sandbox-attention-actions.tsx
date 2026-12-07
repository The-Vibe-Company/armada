"use client";

import type { SandboxStatus } from "@armada/core";
import { ClockPlusIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { extendSandbox, sendToSandbox, steerSandbox } from "@/app/actions/sandboxes";
import { useThreadSandboxStatus } from "@/components/sandbox-thread-state";
import { Button } from "@/components/ui/button";
import { useMutationState } from "@/components/use-mutation-state";
import { isActiveStatus } from "@/lib/events";
import { type Attention, CONTINUE_PROMPT } from "@/lib/sandbox-attention";

/** The existing shortcuts; reply/steer, stop, PR/recovery links already live in this sandbox's conversation/header. */
type AttentionActionProps = {
  sandboxId: string;
  name: string;
  status: SandboxStatus;
  configured: boolean;
  busy: boolean;
  attention: Attention;
  resend: string | null;
  ackKey: string;
  dismissed: boolean;
};

export function SandboxAttentionActions(props: AttentionActionProps) {
  // Reset both the request identity and its result when the recovery instruction changes.
  // Keep them stable across refreshes and uncertain retries of that same instruction.
  const identity = JSON.stringify([
    props.sandboxId,
    props.ackKey,
    props.attention,
    props.attention === "interrupted" ? props.resend : CONTINUE_PROMPT,
  ]);
  return <RecoverySend key={identity} {...props} />;
}

function RecoverySend({ sandboxId, name, status, configured, busy, attention, resend }: AttentionActionProps) {
  const [state, action, pending] = useMutationState(sendToSandbox);
  const [requestId] = useState(() => crypto.randomUUID());
  const canSend = configured && !busy && ["ready", "running", "stopped"].includes(status);
  const prompt = attention === "interrupted" ? resend : attention === "unconcluded" ? CONTINUE_PROMPT : null;
  return (
    <div className="space-y-2">
      {state && (
        <p
          role={state.ok ? "status" : "alert"}
          className={state.ok ? "text-xs text-success" : "text-xs text-destructive"}
        >
          {state.ok ? state.message : state.error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canSend && prompt && (
          <form action={action}>
            <input type="hidden" name="send_key" value={requestId} />
            <input type="hidden" name="sandbox" value={sandboxId} />
            <input type="hidden" name="prompt" value={prompt} />
            <Button
              type="submit"
              size="sm"
              disabled={pending}
              aria-label={attention === "interrupted" ? `Resend the interrupted prompt to ${name}` : `Continue ${name}`}
            >
              {attention === "interrupted" ? (
                <>
                  <RotateCcwIcon /> Send it again
                </>
              ) : (
                <>
                  <PlayIcon /> Ask it to continue
                </>
              )}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

export function CopyRecoveryCommand({ command }: { command: string }) {
  const [result, setResult] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <Button
        size="sm"
        variant="outline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            setResult("Copied");
          } catch {
            setResult("Copy failed. Allow clipboard access and try again.");
          }
        }}
      >
        Copy the command
      </Button>
      {result && (
        <p role="status" className="text-xs">
          {result}
        </p>
      )}
    </div>
  );
}

export function PushSandboxWork({ sandboxId, restarts }: { sandboxId: string; restarts: boolean }) {
  const [state, action, pending] = useMutationState(steerSandbox);
  return (
    <form action={action} className="space-y-1">
      <input type="hidden" name="sandbox" value={sandboxId} />
      <input
        type="hidden"
        name="prompt"
        value="Push your current work now so it is safely preserved before the sandbox deadline."
      />
      <Button size="sm" variant="outline" disabled={pending}>
        Tell it to push now
      </Button>
      {restarts && <p className="text-xs text-muted-foreground">This restarts the current turn.</p>}
      {state && (
        <p role={state.ok ? "status" : "alert"} className="text-xs">
          {state.ok ? state.message : state.error}
        </p>
      )}
    </form>
  );
}

export function AddSandboxTime({
  sandboxId,
  label = "Add time",
  compact = false,
}: {
  sandboxId: string;
  label?: string;
  compact?: boolean;
}) {
  const [state, action, pending] = useMutationState(extendSandbox);
  return (
    <form action={action} className={compact ? "relative shrink-0" : "space-y-2"}>
      <input type="hidden" name="sandbox" value={sandboxId} />
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        aria-busy={pending}
        title={compact ? label : undefined}
        className={compact ? "max-sm:px-2.5" : undefined}
      >
        {compact && <ClockPlusIcon className="sm:hidden" aria-hidden />}
        <span className={compact ? "max-sm:sr-only" : undefined}>{pending && !compact ? "Adding time…" : label}</span>
      </Button>
      {state && (
        <p
          role={state.ok ? "status" : "alert"}
          className={
            compact
              ? "absolute top-full right-0 z-10 mt-1 w-44 rounded-md border bg-background p-2 text-xs shadow"
              : "text-xs"
          }
        >
          {state.ok ? state.message : state.error}
        </p>
      )}
    </form>
  );
}

export function SandboxAttentionUpdates({ initialStatus }: { initialStatus: SandboxStatus }) {
  const router = useRouter();
  const status = useThreadSandboxStatus(initialStatus);
  const active = isActiveStatus(status);
  useEffect(() => {
    if (status !== initialStatus && (!active || !isActiveStatus(initialStatus))) router.refresh();
  }, [active, initialStatus, router, status]);
  return active ? <SandboxAttentionRefresh /> : null;
}

/** Keep the old visible-page minute refresh: deadlines/attention can change without a machine-status transition. */
export function SandboxAttentionRefresh() {
  const router = useRouter();
  const [, startTransition] = useTransition();
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") startTransition(() => router.refresh());
    }, 60_000);
    return () => clearInterval(timer);
  }, [router]);
  return null;
}

import { idlePauseMessage, isHarness, isRecord } from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { isUuid } from "@/lib/action";
import { viewerGateway } from "@/lib/data/gateway";
import { selectedOrganization } from "@/lib/data/selected-org";
import { readViewer } from "@/lib/data/viewer";
import { conversationReadDirection, parseEventPage, readLogPages } from "@/lib/events";
import { GatewayError } from "@/lib/gateway";
import { createClient, type Supabase } from "@/lib/supabase/server";
import { usageRevision } from "@/lib/usage-revision";

const CONVERSATION_PAGE_LIMIT = 200;

async function getSandboxForConversation(supabase: Supabase, id: string) {
  const selected = await selectedOrganization();
  if (!selected) return null;
  const orgId = selected.org.id;
  const [{ data, error }, readiness] = await Promise.all([
    supabase
      .from("sandboxes")
      .select("harness,status,status_reason,expires_at,provider,runtime_transport,boat_runtime")
      .eq("id", id)
      .eq("org_id", orgId)
      .maybeSingle(),
    supabase.rpc("sandbox_detail_status", { target_id: id, target_org: orgId }),
  ]);
  if (error) throw new Error(error.message);
  if (readiness.error) throw new Error(readiness.error.message);
  if (!data || !isHarness(data.harness) || readiness.data === null) return null;
  return { ...data, publicStatus: readiness.data };
}

export async function readSandboxConversation(
  id: string,
  cursor: string | null,
  source: "history" | "follow",
  pending: string | null = null,
) {
  if (!isUuid(id)) return { body: { error: "Not found." }, status: 404 };

  const [viewer, supabase] = await Promise.all([readViewer(), createClient()]);
  if (!viewer) return { body: { error: "Sign in again." }, status: 401 };
  const sandbox = await getSandboxForConversation(supabase, id);
  if (!sandbox) return { body: { error: "Not found." }, status: 404 };

  const persistedMessage = idlePauseMessage(
    { status: sandbox.status, statusReason: sandbox.status_reason, expiresAt: sandbox.expires_at },
    new Date(),
  );
  const gateway = viewerGateway(viewer);
  if (!gateway) {
    return {
      body: {
        status: sandbox.publicStatus,
        statusMessage: persistedMessage,
        configured: false,
        events: [],
        cursor: null,
        hasMore: false,
      },
      status: 200,
    };
  }

  const backward = conversationReadDirection(sandbox, source) === "backward";
  let observedStatus: unknown;
  const queuedPrompt = isUuid(pending) ? pending : undefined;
  const expectThreadStatus = capabilities(sandbox.provider).launchSource === "host";
  const eagerStatus =
    queuedPrompt !== undefined || !expectThreadStatus ? gateway.status(id, queuedPrompt).catch(() => undefined) : null;

  const metadata = async () => {
    const detail = (
      eagerStatus
        ? ((await eagerStatus) ?? observedStatus ?? {})
        : (observedStatus ?? (await gateway.status(id).catch(() => ({}))))
    ) as {
      status?: string;
      statusMessage?: string | null;
      prompt?: unknown;
      usage?: unknown;
    };
    const threadStatus =
      queuedPrompt && isRecord(observedStatus)
        ? {
            status: observedStatus.status,
            statusMessage: observedStatus.statusMessage,
            prompt: observedStatus.prompt,
          }
        : undefined;
    return {
      ...(threadStatus ? { threadStatus } : {}),
      status: detail.status ?? sandbox.publicStatus,
      statusMessage:
        detail.statusMessage !== undefined
          ? detail.statusMessage
          : detail.status === undefined || detail.status === sandbox.publicStatus
            ? persistedMessage
            : null,
      prompt: detail.prompt ?? null,
      ...(detail.usage === undefined ? {} : { usageRevision: usageRevision(detail.usage) }),
    };
  };
  try {
    const raw = await gateway.logs(id, cursor, {
      limit: CONVERSATION_PAGE_LIMIT,
      coalesce: true,
      ...(backward ? { direction: "backward" as const } : {}),
    });
    if (isRecord(raw) && isRecord(raw.threadStatus)) observedStatus = raw.threadStatus;
    const page = backward
      ? { ...parseEventPage(raw), backward: true }
      : await readLogPages(async () => raw, id, cursor);
    return { body: { ...(await metadata()), configured: true, ...page }, status: 200 };
  } catch (error) {
    const message = error instanceof GatewayError ? error.message : "The logs could not be read.";
    return { body: { ...(await metadata()), configured: true, error: message }, status: 502 };
  }
}

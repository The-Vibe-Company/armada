"use client";

import { type Harness, idlePauseMessage, type SandboxStatus } from "@armada/core";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleSlashIcon,
  CircleStopIcon,
  Loader2Icon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  type KeyboardEvent,
  memo,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { interruptSandbox, sendToSandbox, steerSandbox } from "@/app/actions/sandboxes";
import { Markdown } from "@/components/markdown";
import { SubmitShortcut } from "@/components/mod-key";
import { type ModelCatalog, ModelFields } from "@/components/model-fields";
import { SandboxInspectorEvents, SandboxInspectorPhoneSlot } from "@/components/sandbox-details-panel";
import { SandboxState } from "@/components/sandbox-state";
import {
  SandboxThreadStateProvider,
  ThreadStateContext,
  ThreadStateSetterContext,
} from "@/components/sandbox-thread-state";
import { StatusDot } from "@/components/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { ActionResult } from "@/lib/action";
import {
  type ChatItem,
  chatTurnRunning,
  formatElapsedSeconds,
  projectChat,
  STEER_RESTARTS_TURN,
  type ToolActivity,
  toolSummary,
  toolText,
  transcriptSignature,
} from "@/lib/chat";
import {
  type ChatTurnModel,
  deleteChatCache,
  getChatCache,
  getChatDraft,
  responseClockOffset,
  setChatCache,
  setChatDraft,
  trackChatDraftSubmission,
} from "@/lib/chat-cache";
import { type ChatStreamFrame, chatEventStream } from "@/lib/chat-event-stream";
import {
  failPendingMessage,
  hasActivePendingMessages,
  type PendingMessage,
  unconfirmedMessages,
} from "@/lib/chat-outbox";
import {
  composerAdmission,
  composerKeyAction,
  INCOMPLETE_MODEL,
  isDefiniteComposerRefusal,
  messageKeyFor,
  modelChange,
  PINNED_MODEL,
  SEND_KEY_FIELD,
  type SendResolution,
  sendResolution,
  UNCONFIRMED_ACTION,
} from "@/lib/composer";
import { mergeRuntimeFrames, runtimeEventBuffer } from "@/lib/event-buffer";
import {
  applyChatPage,
  type ChatEvent,
  type ChatHistory,
  initialChatHistory,
  isActiveStatus,
  isSandboxStatus,
  isSuccessfulPage,
  parseEventPage,
} from "@/lib/events";
import { describeFailure } from "@/lib/failure";
import type { LaunchKey } from "@/lib/launch-key";
import { LIVE_FLEET_REFRESH_EVENT } from "@/lib/live-sandbox-view";
import { refreshTurnWait, retainTurnDiagnostics, turnModelDisplay } from "@/lib/sandbox-model";
import { cn } from "@/lib/utils";

const WORKING_POLL_MS = 1_000;
const IDLE_POLL_MS = 3_000;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 8000;
const MAX_RETRIES = 5;
/** Within this distance of the bottom the view follows new messages; further up it stays where the person is. */
const PINNED_PX = 48;
/** A stopped sandbox takes a message too: the server's `send` restores the same machine, disk and conversation. */
const LIVE: readonly SandboxStatus[] = ["starting", "ready", "running"];
const CAN_SEND = ["ready", "running", "stopped"] as const satisfies readonly SandboxStatus[];
/** Why the composer is closed, for every status that takes no message. */
const CLOSED_COMPOSER: Record<Exclude<SandboxStatus, (typeof CAN_SEND)[number]>, string> = {
  starting: "The sandbox is starting.",
  stopping: "The sandbox is stopping.",
  failed: "The sandbox failed: it takes no new messages.",
  deleted: "The sandbox was deleted: it takes no new messages.",
};

type Props = {
  orgId: string;
  sandboxId: string;
  initialStatus: SandboxStatus;
  provider?: string;
  preservationNote?: string | null;
  applicationSecretTainted?: boolean;
  initialIdlePaused?: boolean;
  /** The persisted stop reason of `initialStatus`; ignored once a conversation read reports another status. */
  statusReason?: string | null;
  expiresAt?: string | null;
  live: boolean;
  harness: Harness;
  catalog: ModelCatalog;
  launchedModel: string | null;
  currentConversation?: string | undefined;
  /** The Armada server is configured: messages can be sent. */
  configured: boolean;
  /** Why this sandbox takes no messages from here whatever its status (a Docker sandbox, for now): shown instead. */
  composerUnavailable?: string | undefined;
  /**
   * A Docker sandbox: the model and effort stay as launched, and each message carries a request key that a retry of
   * the same message reuses, so the server never runs it twice (#1526).
   */
  pinnedModel?: boolean;
};

type Poll = {
  error: string | null;
  configured: boolean;
  retryAvailable: boolean;
  accessEnded: boolean;
};

type PollSession = {
  active: boolean;
  reading: boolean;
  synced: boolean;
  pendingCatchUp: boolean;
  bufferedFrames: ChatStreamFrame[];
  runtimeEvents: ReturnType<typeof runtimeEventBuffer>;
  stream: ReturnType<typeof chatEventStream>;
  paused: boolean;
  retries: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  controller: AbortController | null;
  activeSandbox: boolean;
  working: boolean;
};

type ReadResult =
  | { kind: "success"; more: boolean; active: boolean; working: boolean }
  | { kind: "retryable"; message: string }
  | { kind: "access-ended"; message: string }
  | { kind: "aborted" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function accessEndedMessage(status: number): string {
  if (status === 401) return "Your session expired or is no longer valid. Sign in again, then retry.";
  if (status === 403) return "You no longer have access to this sandbox. Check your organization, then retry.";
  return "This sandbox is no longer available. Reload the page, then retry.";
}

export { SandboxThreadStateProvider };

export function ThreadSandboxState(props: Parameters<typeof SandboxState>[0]) {
  const live = useContext(ThreadStateContext);
  const status = live ? live.status : props.status;
  const statusMessage = live?.hasLiveStatus ? live.statusMessage : props.statusMessage;
  return (
    <span
      title={statusMessage ?? undefined}
      className="shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 [&>span]:gap-1 [&>span]:text-[11px]"
    >
      <SandboxState
        {...props}
        status={status}
        statusMessage={statusMessage}
        activityLabel={live?.turnRunning ? "Working" : undefined}
        idlePaused={live ? live.idlePaused : props.idlePaused}
      />
    </span>
  );
}

/**
 * The sandbox as a conversation: the prompts, the agent's answers and its tool calls, hydrated from the client LRU
 * cache and updated inline from SSE frames (with HTTP fallback polling only while SSE is disconnected).
 */
export function SandboxChat(props: Props) {
  const { orgId, sandboxId, initialStatus } = props;
  const router = useRouter();
  const setThreadState = useContext(ThreadStateSetterContext);
  /** Compare submitted fields, since retyping an unconfirmed message can be an explicit retry. */
  const sendKey = useRef<(LaunchKey & { resolve: (resolution: SendResolution) => void }) | null>(null);
  const [retry, setRetry] = useState<{ key: string; text: string } | null>(null);
  const retryKey = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    retryKey.current = props.pinnedModel ? retry?.key : undefined;
  }, [props.pinnedModel, retry]);
  const beginSend = useCallback((data: FormData, resolve: (resolution: SendResolution) => void) => {
    const submitted = messageKeyFor(sendKey.current, data);
    if (sendKey.current?.key !== submitted.key) setRetry(null);
    sendKey.current = { ...submitted, resolve };
    return submitted.key;
  }, []);
  const resolveSend = useCallback((id: unknown, resolution: SendResolution) => {
    const submitted = sendKey.current;
    if (!submitted || id !== submitted.key) return;
    sendKey.current = null;
    setRetry(null);
    submitted.resolve(resolution);
  }, []);
  const observeStatus = useCallback(
    (body: Record<string, unknown>) => {
      const key = sendKey.current?.key;
      if (!key) return;
      let resolution: SendResolution | undefined;
      for (const source of [body, body.threadStatus]) {
        if (!isRecord(source) || !isRecord(source.prompt) || source.prompt.promptId !== key) continue;
        const evidence = sendResolution(source.prompt, source.statusMessage);
        if (resolution && evidence && resolution !== evidence) return;
        resolution ??= evidence;
      }
      if (resolution) resolveSend(key, resolution);
    },
    [resolveSend],
  );
  const observePrompt = useCallback(
    (event: ChatEvent) => {
      if (event.kind === "prompt") resolveSend(event.promptId, "delivered");
    },
    [resolveSend],
  );
  const pendingRuntimePrompt = useRef<string | undefined>(undefined);
  const [initialCache] = useState(() => getChatCache(orgId, sandboxId));
  const [outbox, setOutbox] = useState<PendingMessage[]>([]);
  const [history, setHistory] = useState<ChatHistory>(() => initialCache?.history ?? initialChatHistory);
  const currentHistory = useRef<ChatHistory>(initialCache?.history ?? initialChatHistory);
  const { events, loaded, olderCursor } = history;
  const cachedStatus =
    !isActiveStatus(initialStatus) && initialCache && isActiveStatus(initialCache.status) ? undefined : initialCache;
  const [status, setStatus] = useState<SandboxStatus>(() => cachedStatus?.status ?? initialStatus);
  const [statusMessage, setStatusMessage] = useState<string | null>(() => cachedStatus?.statusMessage ?? null);
  const [hasLiveStatus, setHasLiveStatus] = useState(() => cachedStatus?.hasLiveStatus ?? false);
  const [idlePaused, setIdlePaused] = useState(() => cachedStatus?.idlePaused ?? props.initialIdlePaused === true);
  const [poll, setPoll] = useState<Poll>({
    error: null,
    configured: true,
    retryAvailable: false,
    accessEnded: false,
  });
  const [queueNotice, setQueueNotice] = useState<{ id: string; message: string } | null>(null);
  const serverOffsetMs = useRef(initialCache?.serverOffsetMs ?? null);
  const [turnModel, setTurnModel] = useState<ChatTurnModel | null>(() =>
    refreshTurnWait(initialCache?.turnModel ?? null, status, events, Date.now() + (initialCache?.serverOffsetMs ?? 0)),
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const known = useRef(status);
  const hasActiveOutboxRef = useRef(false);
  const sessionRef = useRef<PollSession | null>(null);
  const isCurrent = useCallback((session: PollSession) => session.active && sessionRef.current === session, []);

  const recheckWait = useCallback((nextStatus: SandboxStatus) => {
    const now = Date.now() + (serverOffsetMs.current ?? 0);
    setTurnModel((current) => refreshTurnWait(current, nextStatus, [], now));
  }, []);

  const applyMetadata = useCallback(
    (
      session: PollSession,
      body: Record<string, unknown>,
      checkingRetry: boolean,
      target: string | undefined,
      historyEvents = currentHistory.current.events,
    ) => {
      if (!isCurrent(session)) return null;
      const prompt = isRecord(body.prompt) ? body.prompt : null;
      observeStatus(body);
      const live = isRecord(body.threadStatus)
        ? body.threadStatus
        : checkingRetry
          ? { status: body.status, statusMessage: null, prompt: body.error ? undefined : null }
          : body;
      const current = isRecord(live.prompt) ? live.prompt : null;
      const turn: ChatTurnModel | null =
        current?.state && typeof prompt?.promptId === "string" && prompt.promptId === current.promptId
          ? { ...prompt, ...current }
          : current;
      setQueueNotice(
        prompt?.state === "running" &&
          typeof prompt.promptId === "string" &&
          typeof prompt.reason === "string" &&
          prompt.promptId !== current?.promptId &&
          prompt.reason === body.statusMessage &&
          prompt.reason !== live.statusMessage
          ? { id: prompt.promptId, message: prompt.reason }
          : null,
      );
      const next = isSandboxStatus(live.status) ? live.status : known.current;
      const now = Date.now() + (serverOffsetMs.current ?? 0);
      setTurnModel((previous) =>
        refreshTurnWait(
          live.prompt === undefined ? previous : retainTurnDiagnostics(previous, turn, target),
          next,
          historyEvents,
          now,
        ),
      );
      if (prompt?.state === "failed" && typeof prompt.promptId === "string") {
        const id = prompt.promptId;
        const reason = typeof prompt.reason === "string" ? prompt.reason : "The turn failed.";
        setOutbox((current) => failPendingMessage(current, id, reason));
      }
      setStatusMessage(typeof live.statusMessage === "string" ? live.statusMessage : null);
      setHasLiveStatus(true);
      setIdlePaused(live.statusMessage === "Paused — wakes on your next message");
      if (next !== known.current) {
        known.current = next;
        setStatus(next);
      }
      const error = typeof body.error === "string" ? body.error : null;
      const configured = typeof body.configured === "boolean" ? body.configured : true;
      setPoll((current) =>
        current.error === error && current.configured === configured && !current.retryAvailable && !current.accessEnded
          ? current
          : { error, configured, retryAvailable: false, accessEnded: false },
      );
      return { next, turn };
    },
    [isCurrent, observeStatus],
  );

  const applyRuntimeEvents = useCallback(
    (session: PollSession, frames: Parameters<typeof mergeRuntimeFrames>[2]) => {
      if (!isCurrent(session)) return;
      const next = mergeRuntimeFrames(currentHistory.current, sandboxId, frames, (promptEvent) => {
        if (promptEvent.kind !== "prompt") return;
        const ended = promptEvent.status !== "queued" && promptEvent.status !== "running";
        setTurnModel((current) => ({
          ...current,
          state: promptEvent.status,
          ...(promptEvent.conversationId ? { conversationId: promptEvent.conversationId } : {}),
          ...(ended ? { rateLimit: null } : {}),
        }));
        session.working = session.activeSandbox && !ended;
        if (promptEvent.status === "failed" && promptEvent.promptId) {
          const id = promptEvent.promptId;
          const reason = promptEvent.reason ?? "The turn failed.";
          setOutbox((current) => failPendingMessage(current, id, reason));
        }
      });
      recheckWait(known.current);
      if (next !== currentHistory.current) {
        currentHistory.current = next;
        setHistory(next);
      }
    },
    [isCurrent, recheckWait, sandboxId],
  );

  const applyStreamFrame = useCallback(
    (session: PollSession, frame: ChatStreamFrame, schedule = true) => {
      if (!isCurrent(session)) return;
      if (frame.kind === "runtime_event") {
        session.runtimeEvents.push(frame, schedule);
        return;
      }
      session.runtimeEvents.flush();
      if (frame.kind === "transition" && frame.status) {
        const nextStatus = frame.status;
        const nextIdlePaused = nextStatus === "stopped" && frame.statusReason === "idle_paused";
        const nextStatusMessage = idlePauseMessage(
          { status: nextStatus, statusReason: frame.statusReason ?? null, expiresAt: props.expiresAt ?? null },
          new Date(),
        );
        recheckWait(nextStatus);
        known.current = nextStatus;
        setStatus(nextStatus);
        setIdlePaused(nextIdlePaused);
        setStatusMessage(nextStatusMessage);
        setHasLiveStatus(true);
        session.activeSandbox = isActiveStatus(nextStatus);
        if (!session.activeSandbox) {
          session.working = false;
          if (nextStatus === "failed" || nextStatus === "deleted") {
            setTurnModel((current) => (current ? { ...current, state: nextStatus, rateLimit: null } : current));
          }
          if (!hasActiveOutboxRef.current) {
            session.stream.close();
            clearTimeout(session.timer);
            session.timer = undefined;
          }
        } else if (nextStatus === "running") {
          session.working = true;
        }
      }
    },
    [isCurrent, props.expiresAt, recheckWait],
  );

  const read = useCallback(
    async (session: PollSession): Promise<ReadResult> => {
      const { cursor: cursorBefore, loaded } = currentHistory.current;
      const wasStopped = known.current === "stopped";
      const path = loaded && cursorBefore ? "events" : "history";
      const url = new URL(`/api/sandboxes/${sandboxId}/${path}`, window.location.origin);
      if (cursorBefore) url.searchParams.set("cursor", cursorBefore);
      const checkingRetry = !pendingRuntimePrompt.current && !!retryKey.current;
      const oldestPending = pendingRuntimePrompt.current ?? retryKey.current;
      if (oldestPending) url.searchParams.set("pending", oldestPending);
      const controller = new AbortController();
      session.controller = controller;
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!isCurrent(session) || controller.signal.aborted || document.hidden) return { kind: "aborted" };

        serverOffsetMs.current = responseClockOffset(response, Date.now(), serverOffsetMs.current);
        let body: unknown;
        try {
          body = await response.json();
        } catch (error) {
          if (isAbortError(error) || !isCurrent(session)) return { kind: "aborted" };
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            return { kind: "access-ended", message: accessEndedMessage(response.status) };
          }
          return { kind: "retryable", message: "The server returned an unreadable conversation response." };
        }
        if (!isCurrent(session) || controller.signal.aborted || document.hidden) return { kind: "aborted" };

        if (!response.ok) {
          // The log lane can fail after the independent status read succeeded. Keep
          // any valid metadata from that response, but never consume its page/cursor.
          if (isRecord(body)) applyMetadata(session, body, checkingRetry, oldestPending);
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            return { kind: "access-ended", message: accessEndedMessage(response.status) };
          }
          const message =
            isRecord(body) && typeof body.error === "string"
              ? body.error
              : `The server returned HTTP ${response.status}.`;
          return { kind: "retryable", message };
        }
        if (!isSuccessfulPage(body)) {
          return { kind: "retryable", message: "The server returned an invalid conversation response." };
        }
        const page = parseEventPage(body);
        const backward = body.backward === true;
        const next = applyChatPage(currentHistory.current, page, backward ? "latest" : "forward");
        const metadata = applyMetadata(session, body, checkingRetry, oldestPending, next?.events);
        if (!metadata || !isCurrent(session)) return { kind: "aborted" };
        page.events.forEach(observePrompt);
        if (!next) {
          return { kind: "retryable", message: "The server returned a conversation page without a new cursor." };
        }
        const advancedWhileStopped = wasStopped && metadata.next === "stopped" && cursorBefore !== next.cursor;
        if (
          loaded &&
          advancedWhileStopped &&
          page.events.some(
            (event) => event.kind === "prompt" && !currentHistory.current.events.some(({ id }) => id === event.id),
          )
        )
          router.refresh();
        currentHistory.current = next;
        setHistory(next);
        return {
          kind: "success",
          more: !backward && page.hasMore,
          active: isActiveStatus(metadata.next),
          working:
            metadata.next === "running" || metadata.turn?.state === "queued" || metadata.turn?.state === "running",
        };
      } catch (error) {
        if (isAbortError(error) || !isCurrent(session)) return { kind: "aborted" };
        return { kind: "retryable", message: "The dashboard lost contact with the server." };
      } finally {
        if (session.controller === controller) session.controller = null;
      }
    },
    [applyMetadata, isCurrent, observePrompt, router, sandboxId],
  );

  const loadOlder = useCallback(async () => {
    const boundary = currentHistory.current.olderCursor;
    const session = sessionRef.current;
    if (!boundary || loadingOlder || !session || !isCurrent(session)) return;
    setLoadingOlder(true);
    try {
      const url = new URL(`/api/sandboxes/${sandboxId}/history`, window.location.origin);
      url.searchParams.set("cursor", boundary);
      const pending = retryKey.current;
      if (pending) url.searchParams.set("pending", pending);
      const response = await fetch(url, { cache: "no-store" });
      const body: unknown = await response.json();
      if (!isCurrent(session)) return;
      if (isRecord(body)) observeStatus(body);
      if (!response.ok || !isSuccessfulPage(body)) throw Error("Older messages could not be read.");
      const page = parseEventPage(body);
      page.events.forEach(observePrompt);
      const next = applyChatPage(currentHistory.current, page, "older");
      if (!next) throw Error("Older messages did not advance.");
      currentHistory.current = next;
      setHistory(next);
    } catch {
      if (isCurrent(session))
        setPoll((current) => ({ ...current, error: "Older messages could not be read. Try again." }));
    } finally {
      setLoadingOlder(false);
    }
  }, [isCurrent, loadingOlder, observePrompt, observeStatus, sandboxId]);

  const drainBufferedFrames = useCallback(
    (session: PollSession) => {
      for (const frame of session.bufferedFrames.splice(0)) applyStreamFrame(session, frame, false);
      session.runtimeEvents.flush();
    },
    [applyStreamFrame],
  );

  /** Serialize HTTP reads (initial sync + fallback polling only while SSE is disconnected). */
  const tick = useCallback(
    async function readUpdate() {
      const session = sessionRef.current;
      if (!session || !isCurrent(session) || session.paused || document.hidden) return;
      if (session.reading) return;
      session.runtimeEvents.flush();
      session.reading = true;
      session.pendingCatchUp = false;
      clearTimeout(session.timer);
      session.timer = undefined;
      try {
        const result = await read(session);
        if (!isCurrent(session) || document.hidden) return;
        if (result.kind === "aborted") {
          if (session.synced && session.bufferedFrames.length > 0) {
            drainBufferedFrames(session);
          }
          if (session.pendingCatchUp) session.timer = setTimeout(() => void readUpdate(), 0);
          return;
        }
        if (result.kind === "success") {
          session.retries = 0;
          session.activeSandbox = result.active;
          session.working = result.working;
          if (!result.more) {
            session.synced = true;
            drainBufferedFrames(session);
          }
          const keepAlive = session.activeSandbox || session.working || hasActiveOutboxRef.current;
          if (!keepAlive) session.stream.close();
          else if (props.configured) session.stream.connect();
          if (result.more || session.pendingCatchUp) {
            session.timer = setTimeout(() => void readUpdate(), 0);
          } else if (pendingRuntimePrompt.current || (!session.stream.connected && keepAlive)) {
            session.timer = setTimeout(
              () => void readUpdate(),
              session.working || hasActiveOutboxRef.current ? WORKING_POLL_MS : IDLE_POLL_MS,
            );
          }
          return;
        }
        if (session.synced && session.bufferedFrames.length > 0) {
          drainBufferedFrames(session);
        }
        if (result.kind === "access-ended") {
          session.paused = true;
          session.stream.close();
          deleteChatCache(orgId, sandboxId);
          setPoll((current) => ({
            ...current,
            error: result.message,
            retryAvailable: true,
            accessEnded: true,
          }));
          return;
        }
        if (session.retries >= MAX_RETRIES) {
          session.paused = true;
          session.stream.close();
          setPoll((current) => ({
            ...current,
            error: `${result.message} Retry when the server is available.`,
            retryAvailable: true,
            accessEnded: false,
          }));
          return;
        }
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** session.retries);
        session.retries += 1;
        setPoll((current) => ({
          ...current,
          error: `${result.message} Retrying…`,
          retryAvailable: false,
          accessEnded: false,
        }));
        session.timer = setTimeout(() => void readUpdate(), delay);
      } finally {
        session.reading = false;
      }
    },
    [drainBufferedFrames, isCurrent, orgId, props.configured, read, sandboxId],
  );

  const checkingStop =
    props.configured && status === "stopped" && initialStatus !== "stopped" && !props.applicationSecretTainted;
  useEffect(() => {
    if (checkingStop) router.refresh();
  }, [checkingStop, router]);
  const composerUnavailable =
    props.composerUnavailable ??
    (checkingStop ? "Checking whether this sandbox can resume. Refresh the page if this persists." : undefined);
  const watchForWake =
    !checkingStop &&
    props.configured &&
    status === "stopped" &&
    composerAdmission(
      {
        provider: props.provider ?? "",
        status,
        renderedStatus: initialStatus,
        renderedStatusReason: props.statusReason ?? null,
        idlePaused,
        preservationNote: props.preservationNote ?? null,
        applicationSecretTainted: !!props.applicationSecretTainted,
        expiresAt: props.expiresAt ?? null,
      },
      new Date(),
    ).wakes;
  useEffect(() => {
    if (!watchForWake) return;
    const timer = setInterval(() => void tick(), 60_000);
    return () => clearInterval(timer);
  }, [tick, watchForWake]);

  const retryPolling = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !isCurrent(session)) return;
    session.paused = false;
    session.retries = 0;
    setPoll((current) => ({ ...current, error: null, retryAvailable: false, accessEnded: false }));
    if (props.configured && (isActiveStatus(known.current) || hasActiveOutboxRef.current)) {
      session.stream.connect();
    }
    void tick();
  }, [isCurrent, props.configured, tick]);

  const resumePolling = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !isCurrent(session)) return;
    session.paused = false;
    session.retries = 0;
    if (props.configured) session.stream.connect();
    if (!session.stream.connected) void tick();
  }, [isCurrent, props.configured, tick]);

  // A server action such as Stop re-renders the page with the new status: show it in the same paint as the header,
  // close the stream when the sandbox becomes inactive, and read the latest conversation.
  const previousProps = useRef({ status: initialStatus, idlePaused: props.initialIdlePaused === true });
  useLayoutEffect(() => {
    const nextPropIdlePaused = props.initialIdlePaused === true;
    if (previousProps.current.status === initialStatus && previousProps.current.idlePaused === nextPropIdlePaused) {
      return;
    }
    previousProps.current = { status: initialStatus, idlePaused: nextPropIdlePaused };
    setIdlePaused(nextPropIdlePaused);
    recheckWait(initialStatus);
    if (initialStatus === known.current) return;
    known.current = initialStatus;
    setStatus(initialStatus);
    if (!isActiveStatus(initialStatus)) sessionRef.current?.stream.close();
    void tick();
  }, [initialStatus, tick, props.initialIdlePaused, recheckWait]);

  useEffect(() => {
    const session: PollSession = {
      active: true,
      reading: false,
      synced: false,
      pendingCatchUp: false,
      bufferedFrames: [],
      runtimeEvents: runtimeEventBuffer((frames) => applyRuntimeEvents(session, frames)),
      stream: chatEventStream(sandboxId, {
        onOpen: ({ fromTail }) => {
          if (!isCurrent(session) || session.paused || document.hidden) return;
          if (!pendingRuntimePrompt.current) {
            clearTimeout(session.timer);
            session.timer = undefined;
          }
          if (fromTail && session.synced) {
            if (session.reading) session.pendingCatchUp = true;
            else void tick();
          }
        },
        onFrame: (frame) => {
          if (!isCurrent(session) || session.paused || document.hidden) return;
          // WARNING: Stream IDs are native. Only HTTP history projects them to public request IDs.
          if (!session.synced || session.reading) {
            session.bufferedFrames.push(frame);
            return;
          }
          applyStreamFrame(session, frame);
        },
        onDisconnect: () => {
          session.runtimeEvents.flush();
          if (!isCurrent(session) || session.paused || document.hidden || session.reading || session.timer) return;
          if (session.activeSandbox || session.working || pendingRuntimePrompt.current || hasActiveOutboxRef.current) {
            session.timer = setTimeout(
              () => void tick(),
              session.working || hasActiveOutboxRef.current ? WORKING_POLL_MS : IDLE_POLL_MS,
            );
          }
        },
      }),
      paused: false,
      retries: 0,
      timer: undefined,
      controller: null,
      activeSandbox: isActiveStatus(known.current),
      working: known.current === "running",
    };
    sessionRef.current = session;
    function visibilityChanged() {
      if (document.hidden) {
        session.runtimeEvents.flush();
        clearTimeout(session.timer);
        session.timer = undefined;
        session.controller?.abort();
        session.stream.close();
      } else {
        session.synced = false;
        session.bufferedFrames = [];
        if (props.configured && (isActiveStatus(known.current) || hasActiveOutboxRef.current)) {
          session.stream.connect();
        }
        void tick();
      }
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    if (props.configured && (isActiveStatus(known.current) || hasActiveOutboxRef.current)) {
      session.stream.connect();
    }
    void tick();
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      session.active = false;
      session.runtimeEvents.clear();
      session.paused = true;
      clearTimeout(session.timer);
      session.stream.close();
      session.controller?.abort();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, [applyRuntimeEvents, applyStreamFrame, isCurrent, props.configured, sandboxId, tick]);

  useEffect(() => {
    if (!history.loaded || poll.accessEnded) return;
    setChatCache(orgId, sandboxId, {
      history,
      status,
      statusMessage,
      hasLiveStatus,
      idlePaused,
      turnModel,
      serverOffsetMs: serverOffsetMs.current,
      updatedAt: Date.now(),
    });
  }, [hasLiveStatus, history, idlePaused, orgId, poll.accessEnded, sandboxId, status, statusMessage, turnModel]);

  const { currentConversation } = props;
  const chat = useMemo(() => projectChat(events, currentConversation), [events, currentConversation]);
  const composerConversation = useMemo(
    () =>
      currentConversation ??
      turnModel?.conversationId ??
      (chat.running
        ? chat.items.findLast((item) => item.kind === "user" && (item.status === "running" || item.status === "queued"))
            ?.conversationId
        : undefined),
    [chat, currentConversation, turnModel?.conversationId],
  );
  const chatItemsRef = useRef(chat.items);
  chatItemsRef.current = chat.items;
  const unconfirmed = useMemo(() => unconfirmedMessages(outbox, chat.items), [outbox, chat.items]);
  const hasActiveOutbox = useMemo(() => hasActivePendingMessages(unconfirmed), [unconfirmed]);
  hasActiveOutboxRef.current = hasActiveOutbox;
  useLayoutEffect(() => {
    const oldest = props.pinnedModel
      ? unconfirmed.find((message) => message.kind !== "steer" && message.accepted && !message.failure)?.requestId
      : undefined;
    const previous = pendingRuntimePrompt.current;
    pendingRuntimePrompt.current = oldest;
    if (oldest && oldest !== previous) void tick();
  }, [props.pinnedModel, tick, unconfirmed]);
  useEffect(() => {
    if (unconfirmed.length === outbox.length) return;
    const retained = outbox.filter((message) => !message.accepted || unconfirmed.includes(message));
    if (retained.length !== outbox.length) setOutbox((current) => (current === outbox ? retained : current));
  }, [outbox, unconfirmed]);

  // A stopped or failed machine runs no live steer/interrupt turn; queued wake or active outbox marks Working immediately.
  const turnRunning = LIVE.includes(status) && chatTurnRunning(turnModel, currentConversation, chat.running);
  const working = turnRunning || hasActiveOutbox || (status === "stopped" && turnModel?.state === "queued");
  const previousWorking = useRef<boolean | null>(null);
  useEffect(() => {
    if (setThreadState) {
      setThreadState((current) =>
        current &&
        current.status === status &&
        current.idlePaused === idlePaused &&
        current.statusMessage === statusMessage &&
        current.hasLiveStatus === hasLiveStatus &&
        current.turnRunning === working
          ? current
          : { status, idlePaused, statusMessage, hasLiveStatus, turnRunning: working },
      );
    }
    if (previousWorking.current !== null && previousWorking.current !== working && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(LIVE_FLEET_REFRESH_EVENT));
    }
    if (loaded || working) previousWorking.current = working;
  }, [hasLiveStatus, loaded, setThreadState, status, idlePaused, statusMessage, working]);
  useEffect(() => () => setThreadState?.(null), [setThreadState]);
  const pauseMessage = idlePauseMessage({ status, idlePaused, expiresAt: props.expiresAt ?? null }, new Date());
  const failure = useMemo(
    () => chat.items.findLast((item) => item.kind === "outcome" && item.status === "failed"),
    [chat.items],
  );
  const reason = failure?.kind === "outcome" ? failure.reason : undefined;
  const modelNotice = turnModelDisplay(turnModel);

  const mergedItems = useMemo(() => {
    if (!unconfirmed.length) return chat.items;
    const items = [...chat.items];
    for (const message of unconfirmed) {
      if (message.kind === "steer") {
        items.push({
          kind: "steer",
          key: `steer:${message.requestId}`,
          at: message.at,
          text: message.text,
          ...(message.mode ? { mode: message.mode } : {}),
        });
        continue;
      }
      items.push({
        kind: "user",
        key: `prompt:${message.promptId}`,
        at: message.at,
        text: message.text,
        status: message.failure ? "failed" : "queued",
      });
      if (message.failure)
        items.push({
          kind: "outcome",
          key: `outcome:prompt:${message.promptId}`,
          at: message.at,
          status: "failed",
          reason: message.failure,
        });
    }
    return items;
  }, [chat.items, unconfirmed]);
  const onSending = useCallback((message: PendingMessage) => {
    setOutbox((current) => {
      if (message.kind !== "steer") return [...current, message];
      const confirmedBefore =
        chatItemsRef.current.filter((item) => item.kind === "steer" && item.text === message.text).length +
        current.filter((item) => item.kind === "steer" && !item.failure && item.text === message.text).length;
      return [...current, { ...message, confirmedBefore }];
    });
  }, []);
  const onSendSettled = useCallback(
    (requestId: string, outcome: ActionResult & { promptId?: string | undefined }, text: string) => {
      const promptId = outcome.ok ? (outcome.promptId ?? requestId) : undefined;
      if (promptId) resolveSend(requestId, "delivered");
      else if (sendKey.current?.key === requestId && !isDefiniteComposerRefusal(outcome))
        setRetry({ key: requestId, text });
      setOutbox((current) =>
        current.flatMap((message) => {
          if (message.requestId !== requestId) return [message];
          return promptId ? [{ ...message, promptId, accepted: true }] : [];
        }),
      );
    },
    [resolveSend],
  );
  const technical = useDeferredValue(chat.technical);

  return (
    <div data-fit="chat" className="space-y-2 sm:space-y-4">
      <Card data-fit="card" className="gap-0 overflow-hidden rounded-none border-0 bg-transparent py-0 shadow-none">
        {status === "running" && statusMessage && (
          <p className="px-4 py-2 text-xs text-muted-foreground sm:px-6">{statusMessage}</p>
        )}
        {queueNotice &&
          (retry?.key === queueNotice.id ||
            unconfirmed.some((item) => item.requestId === queueNotice.id && !item.failure)) && (
            <p className="px-4 py-2 text-xs text-muted-foreground sm:px-6" role="status">
              {queueNotice.message}
            </p>
          )}
        {pauseMessage && (
          <p className="border-b px-4 py-2 text-xs text-muted-foreground sm:px-6" role="status">
            {pauseMessage}
          </p>
        )}

        {turnModel?.rateLimit && (
          <Alert role="status">
            <AlertTitle>{turnModel.rateLimit.message}</AlertTitle>
            <AlertDescription>
              Retry {turnModel.rateLimit.retryCount} · Total wait {Math.ceil(turnModel.rateLimit.totalWaitMs / 1000)} s
            </AlertDescription>
          </Alert>
        )}
        {modelNotice?.kind === "model" && (
          <p className="border-b px-4 py-2 text-xs text-muted-foreground sm:px-6">Model: {modelNotice.model}</p>
        )}
        {modelNotice?.kind === "reported" && (
          <p className="text-xs text-muted-foreground">Reported model: {modelNotice.model}</p>
        )}
        {modelNotice?.kind === "notice" && (
          <details className="border-b px-4 py-2 text-sm sm:px-6">
            <summary className="cursor-pointer text-muted-foreground">{modelNotice.summary}</summary>
            <div className="space-y-1 pt-2 text-muted-foreground">
              {modelNotice.requestedModel && <p>Requested model: {modelNotice.requestedModel}</p>}
              {modelNotice.observedModel && <p>Reported model: {modelNotice.observedModel}</p>}
              {modelNotice.message && <p>{modelNotice.message}</p>}
            </div>
          </details>
        )}
        <Notices status={status} reason={reason} poll={poll} onRetry={retryPolling} />

        <Transcript
          items={mergedItems}
          running={working}
          loaded={loaded}
          poll={poll}
          hasMore={olderCursor !== null}
          onMore={loadOlder}
        />

        <SandboxInspectorPhoneSlot />
        {props.configured &&
          (composerUnavailable ? (
            <p className="border-t px-4 py-3 text-sm text-muted-foreground sm:px-6" data-composer-unavailable>
              {composerUnavailable}
            </p>
          ) : (
            <Composer
              key={`${orgId}:${sandboxId}`}
              {...props}
              currentConversation={composerConversation}
              status={status}
              idlePaused={idlePaused}
              running={turnRunning}
              retryText={props.pinnedModel ? retry?.text : undefined}
              beginSend={beginSend}
              onSending={onSending}
              onSendSettled={onSendSettled}
              onDone={resumePolling}
            />
          ))}
      </Card>

      <SandboxInspectorEvents>
        <TechnicalEvents events={technical} />
      </SandboxInspectorEvents>
    </div>
  );
}

/** The sandbox-wide notices. A failed turn explains itself where it ended, in the conversation. */
function Notices({
  status,
  reason,
  poll,
  onRetry,
}: {
  status: SandboxStatus;
  reason: string | undefined;
  poll: Poll;
  onRetry: () => void;
}) {
  const notices = [
    status === "failed" && !reason && (
      <Alert key="failed" variant="destructive">
        <AlertTriangleIcon />
        <AlertTitle>The sandbox failed</AlertTitle>
        <AlertDescription>The last messages below may say why.</AlertDescription>
      </Alert>
    ),
    poll.error && (
      <Alert key="poll" variant="destructive" role="alert">
        <AlertDescription>
          <span>{poll.error}</span>
          {poll.retryAvailable && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </AlertDescription>
      </Alert>
    ),
    !poll.configured && (
      <Alert key="configured">
        <AlertDescription>Live messages need the Armada server, which is not configured here.</AlertDescription>
      </Alert>
    ),
  ].filter(Boolean);
  if (notices.length === 0) return null;
  return <div className="space-y-3 border-b px-4 py-3 sm:px-6">{notices}</div>;
}

/**
 * The messages, oldest first. The view follows new messages only while it is at the bottom; scrolled up into the
 * history it stays put and offers a way back to the latest.
 */
const Transcript = memo(TranscriptView);

function TranscriptView({
  items,
  running,
  loaded,
  poll,
  hasMore,
  onMore,
}: {
  items: ChatItem[];
  running: boolean;
  loaded: boolean;
  poll: Poll;
  hasMore: boolean;
  onMore: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const last = items.at(-1);
  const hasItems = items.length > 0;
  const signature = useMemo(() => transcriptSignature(items, running), [items, running]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the content changes, as told by its signature.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (pinned.current) element.scrollTop = element.scrollHeight;
    else setUnseen(true);
  }, [signature]);

  // The history's own height changes too (details, the model panel, the keyboard, the window): a pinned view stays on
  // the latest message, and an unpinned one updates whether it is at the bottom.
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) {
        element.scrollTop = element.scrollHeight;
        return;
      }
      // Grown back within reach of the bottom without a scroll: it follows new messages again, as a scroll would.
      const bottom = isAtBottom(element);
      pinned.current = bottom;
      setAtBottom(bottom);
      if (bottom) setUnseen(false);
    });
    observer.observe(element);
    if (hasItems && content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [hasItems]);

  function onScroll() {
    const element = scroller.current;
    if (!element) return;
    const bottom = isAtBottom(element);
    pinned.current = bottom;
    setAtBottom(bottom);
    if (bottom) setUnseen(false);
  }

  function jump() {
    const element = scroller.current;
    if (!element) return;
    pinned.current = true;
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({ top: element.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setAtBottom(true);
    setUnseen(false);
  }

  const groups = useMemo(() => groupTools(items), [items]);
  const streaming = last?.kind === "assistant" && last.streaming;
  // The log itself stays quiet (expanding a tool must not read its output aloud); finished messages are announced here.
  const announcement =
    last?.kind === "assistant" && !last.streaming
      ? `Agent: ${last.text.slice(0, 200)}`
      : last?.kind === "outcome"
        ? last.status === "failed"
          ? "The turn failed."
          : "The turn was interrupted."
        : "";

  return (
    <div data-fit="history" className="relative">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div
        ref={scroller}
        onScroll={onScroll}
        role="log"
        aria-label="Messages"
        aria-live="off"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the history scrolls on its own; the keyboard must reach it.
        tabIndex={0}
        data-fit="history-scroll"
        className="max-h-[min(68vh,46rem)] min-h-40 overflow-y-auto overscroll-contain px-4 py-5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset sm:px-7"
      >
        {hasMore && (
          <div className="mb-4 flex justify-center">
            <Button variant="outline" size="sm" onClick={onMore}>
              Load older messages
            </Button>
          </div>
        )}
        {items.length === 0 ? (
          loaded || !poll.configured || poll.error ? (
            <p className="text-sm text-muted-foreground">
              {loaded && poll.configured && !poll.error ? "No messages yet." : ""}
            </p>
          ) : (
            // The shape of a conversation while it loads: nothing jumps when the messages arrive.
            <div className="mx-auto flex max-w-[740px] flex-col gap-6" data-testid="history-loading">
              <span className="sr-only">Loading…</span>
              <Skeleton className="h-10 w-2/5 self-end rounded-2xl" />
              <div className="space-y-2">
                <Skeleton className="h-3.5 w-11/12" />
                <Skeleton className="h-3.5 w-4/5" />
                <Skeleton className="h-3.5 w-3/5" />
              </div>
              <Skeleton className="h-9 w-full rounded-lg" />
            </div>
          )
        ) : (
          <ol ref={content} className="mx-auto flex max-w-[740px] flex-col gap-6">
            {groups.map((group) =>
              group.kind === "tools" ? (
                <li key={group.key}>
                  <ToolGroup tools={group.tools} running={running} />
                </li>
              ) : (
                <li
                  key={group.item.key}
                  data-chat-item={group.item.kind}
                  className={group.item.kind === "assistant" && group.item.streaming ? undefined : SETTLED_ROW}
                >
                  <ChatEntry item={group.item} />
                </li>
              ),
            )}
            {running && !streaming && (
              <li className="flex items-center gap-2.5 text-sm text-muted-foreground" data-testid="agent-working">
                <StatusDot tone="success" pulse className="mx-1" />
                Working
              </li>
            )}
          </ol>
        )}
      </div>
      {!atBottom && (
        <Button
          size="sm"
          variant="secondary"
          onClick={jump}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border shadow-lg animate-in fade-in-0 slide-in-from-bottom-1"
        >
          <ArrowDownIcon />
          {unseen ? "New messages" : "Jump to latest"}
        </Button>
      )}
    </div>
  );
}

function isAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= PINNED_PX;
}

type Group = { kind: "item"; item: ChatItem } | { kind: "tools"; key: string; tools: ToolActivity[] };

/** Tool calls that follow each other read as one block of activity. */
function groupTools(items: ChatItem[]): Group[] {
  const groups: Group[] = [];
  for (const item of items) {
    const previous = groups.at(-1);
    if (item.kind === "tool") {
      if (previous?.kind === "tools") previous.tools.push(item.tool);
      else groups.push({ kind: "tools", key: item.key, tools: [item.tool] });
    } else groups.push({ kind: "item", item });
  }
  return groups;
}

const SETTLED_ROW = "[content-visibility:auto] [contain-intrinsic-size:auto_96px]";

function sameTool(a: ToolActivity, b: ToolActivity) {
  return a.id === b.id && a.name === b.name && a.at === b.at && a.input === b.input && a.result === b.result;
}

const ChatEntry = memo(ChatEntryView, (previous, next) => {
  const a = previous.item;
  const b = next.item;
  if (a.kind === "tool" && b.kind === "tool") return sameTool(a.tool, b.tool);
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.is(value, b[key as keyof ChatItem]))
  );
});

function ChatEntryView({ item }: { item: ChatItem }) {
  const time = new Date(item.at);
  const title = Number.isFinite(item.at) ? `${time.toISOString().slice(0, 19).replace("T", " ")} UTC` : undefined;
  switch (item.kind) {
    case "user":
      return (
        <div className="flex flex-col items-end gap-1">
          <div
            className="max-w-[min(85%,36rem)] rounded-2xl border bg-[var(--raised)] px-3.5 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap"
            title={title}
          >
            {item.text || <span className="opacity-75">(empty prompt)</span>}
          </div>
          {item.status === "queued" && <span className="text-xs text-muted-foreground">Queued</span>}
        </div>
      );
    case "steer":
      return (
        <div className="flex flex-col items-end gap-1">
          <div
            className="max-w-[min(85%,36rem)] rounded-2xl border bg-[var(--raised)] px-3.5 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap"
            title={title}
          >
            {item.text}
          </div>
          <span className="text-xs text-muted-foreground">Steer{item.mode ? ` (${item.mode})` : ""}</span>
        </div>
      );
    case "assistant":
      return (
        <div title={title} data-streaming={item.streaming || undefined}>
          <Markdown text={item.text} className="text-[15px] leading-7" />
          {item.streaming && (
            <span
              className="mt-1 inline-block h-4 w-1.5 rounded-sm bg-foreground/60 motion-safe:animate-pulse"
              aria-hidden="true"
            />
          )}
          {item.model && <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">{item.model}</p>}
        </div>
      );
    case "outcome":
      return <Outcome status={item.status} reason={item.reason} />;
    case "tool":
      return <ToolGroup tools={[item.tool]} running={false} />;
  }
}

function Outcome({ status, reason }: { status: "failed" | "interrupted"; reason: string | undefined }) {
  const help = describeFailure(reason);
  if (status === "interrupted") {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <CircleSlashIcon className="size-3.5" aria-hidden="true" /> {help?.hint ?? "Interrupted"}
      </p>
    );
  }
  return (
    <Alert role="note" variant="destructive" className="border-destructive/30 bg-destructive/5 px-3 py-2">
      <AlertTriangleIcon aria-hidden="true" />
      <AlertTitle className="line-clamp-none">{help?.title ?? "The turn failed"}</AlertTitle>
      <AlertDescription className="break-words">
        {(help?.hint ?? reason) && <p>{help?.hint ?? reason}</p>}
        {help?.fix && (
          <Link href={help.fix.href} className="font-medium underline underline-offset-4">
            {help.fix.label}
          </Link>
        )}
      </AlertDescription>
    </Alert>
  );
}

const ToolGroup = memo(
  ToolGroupView,
  (a, b) =>
    a.running === b.running &&
    a.tools.length === b.tools.length &&
    a.tools.every((tool, i) => sameTool(tool, b.tools[i]!)),
);

function ToolGroupView({ tools, running }: { tools: ToolActivity[]; running: boolean }) {
  const complete = tools.every((tool) => tool.result);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const expanded = userOpen ?? !complete;
  return (
    <Collapsible
      open={expanded}
      onOpenChange={(next) => setUserOpen(next)}
      className="overflow-hidden rounded-xl border border-border/80 bg-[var(--surface)]"
    >
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-auto w-full justify-start gap-2 rounded-none px-3 py-1.5 text-xs text-muted-foreground"
        >
          <ChevronRightIcon aria-hidden className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
          <span className="font-medium text-foreground">{complete ? "Worked" : running ? "Working" : "Activity"}</span>
          <span>
            · {tools.length} {tools.length === 1 ? "step" : "steps"}
          </span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div
          data-tool-group-body={expanded ? "open" : "closed"}
          aria-hidden={!expanded || undefined}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-(--ease-out) motion-reduce:transition-none",
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="min-h-0 overflow-hidden" inert={!expanded}>
            {expanded && (
              <ul className="border-t" aria-label="Tool calls">
                {tools.map((tool) => (
                  <ToolRow key={tool.id} tool={tool} running={running} />
                ))}
              </ul>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ElapsedTimer({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span data-tool-elapsed className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
      {formatElapsedSeconds(at, now)}
    </span>
  );
}

const OUTPUT_LIMIT = 8000;

const ToolRow = memo(ToolRowView, (a, b) => a.running === b.running && sameTool(a.tool, b.tool));

function ToolRowView({ tool, running }: { tool: ToolActivity; running: boolean }) {
  const [open, setOpen] = useState(false);
  const summary = toolSummary(tool.input);
  const failed = tool.result?.isError === true;
  const edit =
    isRecord(tool.input) &&
    typeof tool.input.file_path === "string" &&
    typeof tool.input.old_string === "string" &&
    typeof tool.input.new_string === "string" &&
    tool.result &&
    !failed
      ? tool.input
      : null;
  const state = tool.result ? (failed ? "error" : "done") : running ? "running" : "unknown";
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <li data-tool={tool.name} data-tool-state={state}>
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="h-auto w-full min-w-0 justify-start gap-2 rounded-none px-3 py-2 text-left text-xs motion-safe:active:not-disabled:scale-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-inset"
          >
            <ChevronRightIcon
              className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
              aria-hidden="true"
            />
            <ToolState state={state} />
            <span className="shrink-0 font-mono font-medium">{edit ? "Edited" : tool.name}</span>
            {summary && <span className="min-w-0 truncate font-mono text-muted-foreground">{summary}</span>}
            {state === "running" && <ElapsedTimer at={tool.at} />}
            {edit && <span className="ml-auto shrink-0 text-muted-foreground">{open ? "Hide diff" : "View diff"}</span>}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 border-t bg-background/60 px-3 py-2">
          {open && (
            <>
              {edit && (
                <section
                  className="overflow-x-auto rounded-md border bg-muted/30 font-mono text-xs leading-relaxed"
                  aria-label={`Changes to ${edit.file_path}`}
                >
                  <p className="border-b px-3 py-2 font-medium">{String(edit.file_path)}</p>
                  <pre className="bg-destructive/10 px-3 text-destructive">
                    {String(edit.old_string)
                      .split("\n")
                      .map((line) => `− ${line}`)
                      .join("\n")}
                  </pre>
                  <pre className="bg-success/10 px-3 text-success">
                    {String(edit.new_string)
                      .split("\n")
                      .map((line) => `+ ${line}`)
                      .join("\n")}
                  </pre>
                </section>
              )}
              <ToolBlock label="Input" text={toolText(tool.input)} empty="No input recorded." />
              {tool.result ? (
                <ToolBlock
                  label={failed ? "Error" : "Result"}
                  text={toolText(tool.result.output)}
                  empty="No output."
                  danger={failed}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {running ? "Waiting for the result." : "No result recorded."}
                </p>
              )}
            </>
          )}
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}

function ToolState({ state }: { state: "done" | "error" | "running" | "unknown" }) {
  switch (state) {
    case "done":
      return <CheckIcon className="size-3.5 shrink-0 text-success" aria-label="Done" />;
    case "error":
      return <XIcon className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />;
    case "running":
      return (
        <Loader2Icon
          className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
          aria-label="Running"
        />
      );
    case "unknown":
      return <span className="size-3.5 shrink-0" aria-hidden="true" />;
  }
}

function ToolBlock({ label, text, empty, danger }: { label: string; text: string; empty: string; danger?: boolean }) {
  const [full, setFull] = useState(false);
  const long = text.length > OUTPUT_LIMIT;
  const shown = long && !full ? `${text.slice(0, OUTPUT_LIMIT)}\n…` : text;
  return (
    <div className="space-y-1">
      <p className={cn("text-[11px] font-medium text-muted-foreground", danger && "text-destructive")}>{label}</p>
      {text ? (
        <pre
          className={cn(
            "max-h-80 overflow-auto rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words",
            danger && "border-destructive/30 bg-destructive/5",
          )}
        >
          {shown}
        </pre>
      ) : (
        <p className="text-xs text-muted-foreground">{empty}</p>
      )}
      {long && (
        <Button variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => setFull((value) => !value)}>
          {full ? "Show less" : `Show all ${text.length.toLocaleString("en")} characters`}
        </Button>
      )}
    </div>
  );
}

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
const OVERLAY_SELECTOR = `${DIALOG_SELECTOR}, [role="menu"], [role="listbox"]`;

function hasOpenOverlay(selector: string) {
  return (
    typeof document !== "undefined" &&
    typeof document.querySelector === "function" &&
    Boolean(document.querySelector(selector))
  );
}

function composerModelChange(data: FormData) {
  const field = (name: string) => String(data.get(name) ?? "");
  return modelChange({
    model: field("model"),
    otherModel: field("other_model"),
    reasoningEffort: field("reasoning_effort"),
  });
}

type Intent = "send" | "steer" | "interrupt";

/**
 * The next message. Send opens a new turn (with an optional model or effort for that turn); while a turn runs,
 * Steer redirects it and Interrupt stops it. The draft clears immediately and restores only on definite refusal.
 */
const Composer = memo(ComposerView);

function ComposerView({
  orgId,
  sandboxId,
  currentConversation,
  harness,
  catalog,
  launchedModel,
  pinnedModel,
  status,
  running,
  retryText,
  onDone,
  beginSend,
  onSending,
  onSendSettled,
  idlePaused,
  provider,
  preservationNote,
  applicationSecretTainted,
  expiresAt,
  initialStatus,
  statusReason,
}: Props & {
  status: SandboxStatus;
  running: boolean;
  retryText: string | undefined;
  idlePaused: boolean;
  onDone: () => void;
  beginSend: (data: FormData, resolve: (resolution: SendResolution) => void) => string;
  onSending: (message: PendingMessage) => void;
  onSendSettled: (requestId: string, outcome: ActionResult & { promptId?: string | undefined }, text: string) => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingDraft = useRef<(() => boolean) | null>(null);
  const lastConversation = useRef(currentConversation);
  useLayoutEffect(() => {
    if (!currentConversation) return;
    if (lastConversation.current && lastConversation.current !== currentConversation) {
      pendingDraft.current?.();
      pendingDraft.current = null;
    }
    lastConversation.current = currentConversation;
  }, [currentConversation]);
  useLayoutEffect(() => {
    return () => {
      pendingDraft.current?.();
      pendingDraft.current = null;
    };
  }, []);
  const [draft, setDraftState] = useState(() => getChatDraft(orgId, sandboxId));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const setDraft = useCallback(
    (value: string) => {
      draftRef.current = value;
      setDraftState(value);
      setChatDraft(orgId, sandboxId, value);
    },
    [orgId, sandboxId],
  );
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, setPending] = useState<Intent | null>(null);
  const [waking, setWaking] = useState(false);
  const [, startTransition] = useTransition();
  const [override, setOverride] = useState(false);
  const fieldId = useId();
  const { refusal, wakes } = composerAdmission(
    {
      provider: provider ?? "boat",
      status,
      renderedStatus: initialStatus,
      renderedStatusReason: statusReason ?? null,
      idlePaused,
      preservationNote: preservationNote ?? null,
      applicationSecretTainted: !!applicationSecretTainted,
      expiresAt: expiresAt ?? null,
    },
    new Date(),
  );
  const enabled = !refusal && (CAN_SEND as readonly SandboxStatus[]).includes(status);
  const restarts = STEER_RESTARTS_TURN[harness];
  /** An unchanged retry needs its original send key even when a different turn can be steered. */
  const primary: Intent = running && !override && draft !== retryText ? "steer" : "send";
  /** Steer is unavailable because of a model change: say so, unless an error needs the space. */
  const steerHint = running && override && result?.ok !== false;

  useEffect(() => {
    if (!enabled || !sandboxId) return;
    const el = textareaRef.current;
    if (!el || typeof el.focus !== "function") return;
    if (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches) return;
    if (hasOpenOverlay(DIALOG_SELECTOR)) return;
    el.focus({ preventScroll: true });
  }, [sandboxId, enabled]);

  const readOverride = useCallback(() => {
    if (form.current && pending === null) setOverride(composerModelChange(new FormData(form.current)) !== "none");
  }, [pending]);

  function run(intent: Intent) {
    if (!form.current || pending) return;
    const data = new FormData(form.current);
    const submittedDraft = draft;
    const trimmed = submittedDraft.trim();
    if (intent !== "interrupt" && !trimmed) {
      setResult({ ok: false, error: "Write the message to send." });
      return;
    }
    if (intent === "send" && composerModelChange(data) === "incomplete") {
      setResult({ ok: false, error: INCOMPLETE_MODEL });
      return;
    }
    data.set("prompt", submittedDraft);
    let resolution: SendResolution | undefined;
    let failure: ActionResult | undefined;
    let retryDraft: (() => boolean) | undefined;
    const rejected = {
      ok: false as const,
      error: "Your message was not delivered. Check the sandbox status, then try again.",
    };
    function resolveDelivery(next: SendResolution) {
      resolution = next;
      if (!failure) return;
      setResult((current) => (current === failure ? (next === "rejected" ? rejected : null) : current));
      if (retryDraft?.()) setDraft(next === "rejected" ? submittedDraft : "");
    }
    const requestId =
      intent === "send"
        ? beginSend(data, resolveDelivery)
        : intent === "steer"
          ? typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `steer-${Date.now()}-${Math.random().toString(36).slice(2)}`
          : undefined;
    if (requestId) {
      if (intent === "send") data.set(SEND_KEY_FIELD, requestId);
      onSending({
        requestId,
        promptId: requestId,
        text: trimmed,
        at: Date.now(),
        kind: intent === "steer" ? "steer" : "user",
      });
    }
    const hadOverride = override;
    if (intent !== "interrupt") setDraft("");
    const submission = intent === "interrupt" ? null : trackChatDraftSubmission(orgId, sandboxId);
    pendingDraft.current = submission;
    const action = intent === "send" ? sendToSandbox : intent === "steer" ? steerSandbox : interruptSandbox;
    setWaking(intent === "send" && wakes);
    setPending(intent);
    setResult(null);
    startTransition(async () => {
      let outcome: ActionResult & { promptId?: string | undefined };
      try {
        outcome = await action(null, data);
      } catch {
        outcome = { ok: false, error: UNCONFIRMED_ACTION };
      }
      if (resolution === "rejected") outcome = rejected;
      if (requestId) onSendSettled(requestId, outcome, submittedDraft);
      const untouched = submission?.();
      setPending(null);
      setWaking(false);
      if (pendingDraft.current === submission) {
        pendingDraft.current = null;
        if (!outcome.ok && resolution === "delivered") return;
        setResult(outcome);
      }
      if (!outcome.ok) {
        failure = outcome;
        if (untouched) {
          if (isDefiniteComposerRefusal(outcome)) setDraft(submittedDraft);
          if (intent === "send" && !resolution) {
            retryDraft = trackChatDraftSubmission(orgId, sandboxId);
            pendingDraft.current = retryDraft;
          }
        }
        return;
      }
      if (intent !== "interrupt" && hadOverride) {
        const promptField = form.current?.elements.namedItem("prompt");
        const typedFollowUp = promptField instanceof HTMLTextAreaElement ? promptField.value : null;
        form.current?.reset();
        if (promptField instanceof HTMLTextAreaElement && typedFollowUp !== null) {
          promptField.value = typedFollowUp;
        }
        setOverride(false);
      }
      onDone();
    });
  }

  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!enabled || !running || pending !== null || typeof window === "undefined") return;
    function onWindowKeyDown(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || composerKeyAction(event, { running: true, pending: false }) !== "interrupt") return;
      const target = event.target;
      if (target === textareaRef.current || hasOpenOverlay(OVERLAY_SELECTOR)) return;
      if (
        typeof HTMLElement !== "undefined" &&
        target instanceof HTMLElement &&
        (target.tagName === "SELECT" ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest(OVERLAY_SELECTOR))
      ) {
        return;
      }
      event.preventDefault();
      runRef.current("interrupt");
    }
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [enabled, pending, running]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    run(primary);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const action = composerKeyAction(event, { running, pending: pending !== null });
    if (action === "submit") {
      event.preventDefault();
      if (draftRef.current.trim()) run(primary);
      return;
    }
    if (action === "interrupt") {
      event.preventDefault();
      run("interrupt");
    }
  }

  if (!enabled) {
    return (
      <p className="border-t bg-muted/30 px-4 py-3 text-sm text-muted-foreground sm:px-6">
        {refusal ?? CLOSED_COMPOSER[status as Exclude<SandboxStatus, (typeof CAN_SEND)[number]>]}
      </p>
    );
  }

  return (
    <form
      ref={form}
      noValidate
      onSubmit={onSubmit}
      className="mx-1 mb-[max(0.75rem,env(safe-area-inset-bottom))] w-[calc(100%-0.5rem)] max-w-[740px] self-center space-y-2 rounded-2xl border border-border bg-[var(--surface)] p-2.5 shadow-md"
      aria-label="Message the agent"
    >
      <input type="hidden" name="sandbox" value={sandboxId} />
      <Label htmlFor={`${fieldId}-message`} className="sr-only">
        Message
      </Label>
      <Textarea
        ref={textareaRef}
        data-chat-composer=""
        id={`${fieldId}-message`}
        name="prompt"
        rows={1}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={
          running
            ? "Steer the running turn…"
            : status === "stopped"
              ? "Send a prompt to resume this sandbox…"
              : "Send the next prompt…"
        }
        className="max-h-60 min-h-11 resize-none rounded-none border-0 bg-transparent px-1.5 py-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
      />
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <span className="px-1 text-xs font-medium">
            {harness === "claude" ? "Claude Code" : harness === "codex" ? "Codex" : "OpenCode"}
          </span>
          {pinnedModel ? (
            <p className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground" title={PINNED_MODEL}>
              <SlidersHorizontalIcon className="size-3.5" aria-hidden />
              <span>Model as launched</span>
              <span className="sr-only">: {PINNED_MODEL}</span>
            </p>
          ) : (
            <fieldset disabled={pending !== null} onChange={readOverride} className="min-w-0">
              <ModelFields
                compact
                idPrefix={`send-${sandboxId}`}
                harness={harness}
                catalog={catalog}
                keepLabel="As launched"
                onChoice={readOverride}
                launchedModel={launchedModel}
              />
            </fieldset>
          )}
          {steerHint ? (
            // Why Steer is unavailable, visible on a touch screen too (a title never shows there); one line, never a row.
            // It takes the place of an earlier success message, never of an error.
            <p
              id={`${fieldId}-steer-hint`}
              className="basis-full text-[11px] text-muted-foreground sm:min-w-0 sm:basis-auto sm:flex-1 sm:truncate sm:text-xs"
            >
              <span className="sr-only">Model change: </span>
              New turn only
            </p>
          ) : pending === "interrupt" ? (
            <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
              Interrupting…
            </p>
          ) : (
            result && (
              <p
                role={result.ok ? "status" : "alert"}
                className={cn(
                  "min-w-0 flex-1 text-xs",
                  result.ok ? "text-muted-foreground" : "order-first basis-full text-destructive",
                )}
              >
                {result.ok ? result.message : result.error}
              </p>
            )
          )}
          <div className="ml-auto flex flex-wrap items-center gap-1.5 sm:gap-2">
            {running && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                title="Interrupt · Esc"
                className="max-sm:px-2"
                disabled={pending !== null}
                onClick={() => run("interrupt")}
              >
                {pending === "interrupt" ? <Loader2Icon className="animate-spin" /> : <CircleStopIcon />}
                <span className="max-sm:sr-only">{pending === "interrupt" ? "Interrupting…" : "Interrupt"}</span>
              </Button>
            )}
            {running && (
              <Button
                aria-label={restarts ? "Steer (restarts turn)" : "Steer"}
                aria-describedby={steerHint ? `${fieldId}-steer-hint` : undefined}
                type="button"
                variant={primary === "steer" ? "default" : "outline"}
                size="sm"
                className="max-sm:px-2.5"
                disabled={pending !== null || override}
                title={
                  override
                    ? "A model or effort change needs a new turn."
                    : restarts
                      ? "Codex restarts the turn with your message."
                      : "Joins the turn in progress."
                }
                onClick={() => run("steer")}
              >
                {pending === "steer" && <Loader2Icon className="animate-spin" />}
                {restarts ? (
                  <>
                    <span className="max-sm:hidden">Steer (restarts turn)</span>
                    <span className="sm:hidden">Steer</span>
                  </>
                ) : (
                  "Steer"
                )}
                {primary === "steer" && <SubmitShortcut />}
              </Button>
            )}
            <Button
              aria-label={running ? "Send as new turn" : undefined}
              title={primary === "send" ? "Send · Enter (Shift+Enter for newline)" : undefined}
              type="button"
              size="sm"
              className="max-sm:px-2.5"
              variant={primary === "send" ? "default" : "outline"}
              disabled={pending !== null}
              onClick={() => run("send")}
            >
              {pending === "send" && <Loader2Icon className="animate-spin" />}
              {waking ? "Waking the sandbox…" : null}
              {waking ? null : running ? (
                <>
                  <span className="max-sm:hidden">Send as new turn</span>
                  <span className="sm:hidden">New turn</span>
                </>
              ) : (
                "Send"
              )}
              {primary === "send" && <ArrowUpIcon className="size-3.5" aria-hidden />}
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}

const TechnicalEvents = memo(TechnicalEventsView);

function TechnicalEventsView({ events }: { events: ChatEvent[] }) {
  if (events.length === 0) return <p className="text-xs text-muted-foreground">No technical events yet.</p>;
  return (
    <ol data-fit="technical-list" className="space-y-2" aria-label="Technical events">
      {events.map((event) => (
        <TechnicalEvent key={event.id} event={event} />
      ))}
    </ol>
  );
}

const TechnicalEvent = memo(function TechnicalEvent({ event }: { event: ChatEvent }) {
  const time = new Date(event.at).toISOString();
  return (
    <li className={cn("rounded-md border bg-muted/30 px-3 py-2", SETTLED_ROW)}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-mono font-medium">{event.kind === "other" ? event.type : event.kind}</span>
        <time className="text-muted-foreground" dateTime={time}>
          {time.slice(11, 19)} UTC
        </time>
      </div>
      <pre className="mt-1 max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words text-muted-foreground">
        {toolText(event.kind === "other" ? event.data : event)}
      </pre>
    </li>
  );
});

import type { ChatStreamFrame } from "./chat-event-stream";
import { type ChatEvent, type ChatHistory, mergeEvents } from "./events";

type RuntimeFrame = Extract<ChatStreamFrame, { kind: "runtime_event" }>;

function parseSequence(sequence: string | null) {
  return sequence !== null && /^(0|[1-9][0-9]*)$/.test(sequence) ? BigInt(sequence) : null;
}

export function mergeRuntimeFrames(
  history: ChatHistory,
  sandboxId: string,
  frames: readonly RuntimeFrame[],
  onEvent: (event: ChatEvent) => void,
) {
  const prefix = `ar1_${sandboxId}_`;
  let cursor = history.cursor;
  let lastSequence = parseSequence(cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : null);
  const incoming: ChatEvent[] = [];
  for (const { event, sequence } of frames) {
    const nextSequence = parseSequence(sequence);
    if (lastSequence !== null && nextSequence !== null) {
      if (nextSequence <= lastSequence) continue;
      if (nextSequence === lastSequence + 1n) {
        lastSequence = nextSequence;
        cursor = prefix + sequence;
      }
    }
    if (!event) continue;
    incoming.push(event);
    onEvent(event);
  }
  if (incoming.length === 0 && cursor === history.cursor) return history;
  return {
    ...history,
    cursor,
    events: incoming.length ? mergeEvents(history.events, incoming) : history.events,
  } satisfies ChatHistory;
}

const BATCH_MS = 32;

export function runtimeEventBuffer(apply: (frames: readonly RuntimeFrame[]) => void) {
  let frames: RuntimeFrame[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    timer = undefined;
    frames = [];
  }
  function flush() {
    const batch = frames;
    clear();
    if (batch.length) apply(batch);
  }
  return {
    push(frame: RuntimeFrame, schedule: boolean) {
      frames.push(frame);
      const event = frame.event;
      if (event?.kind === "prompt" && event.status !== "queued" && event.status !== "running") flush();
      else if (schedule) timer ??= setTimeout(flush, BATCH_MS);
    },
    flush,
    clear,
  };
}

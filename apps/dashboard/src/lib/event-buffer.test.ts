import { expect, test } from "bun:test";
import { mergeRuntimeFrames, runtimeEventBuffer } from "./event-buffer";
import { applyInlineEvent, type ChatEvent, type ChatHistory, initialChatHistory } from "./events";

test("one runtime batch preserves sequential replay, gap, cursor and deduplication semantics", () => {
  const sandbox = "abc";
  const first: ChatEvent = { id: "a", kind: "message", at: 1, text: "first", partial: true, tools: [] };
  const replacement: ChatEvent = { ...first, text: "replacement" };
  const terminal: ChatEvent = { id: "done", kind: "prompt", at: 2, text: "", status: "finished" };
  const history: ChatHistory = { ...initialChatHistory, events: [first], cursor: "ar1_abc_4", loaded: true };
  const frames = [
    { kind: "runtime_event", id: "1", sequence: "4", event: terminal },
    { kind: "runtime_event", id: "2", sequence: "6", event: replacement },
    { kind: "runtime_event", id: "3", sequence: "5" },
    { kind: "runtime_event", id: "4", sequence: "6", event: terminal },
  ] as const;
  const events: ChatEvent[] = [];
  const next = mergeRuntimeFrames(history, sandbox, frames, (event) => events.push(event));
  expect(next).toEqual(
    frames.reduce(
      (current, frame) =>
        applyInlineEvent(current, sandbox, "event" in frame ? frame.event : undefined, frame.sequence),
      history,
    ),
  );
  expect(events).toEqual([replacement, terminal]);
});

test("a terminal frame flushes pending events as one batch", () => {
  const received: string[][] = [];
  const buffer = runtimeEventBuffer((frames) => received.push(frames.map(({ id }) => id)));
  buffer.push({ kind: "runtime_event", id: "1", sequence: "1" }, true);
  buffer.push({ kind: "runtime_event", id: "2", sequence: "2" }, true);
  expect(received).toEqual([]);
  buffer.push(
    {
      kind: "runtime_event",
      id: "3",
      sequence: "3",
      event: { id: "p", kind: "prompt", status: "finished", at: 0, text: "" },
    },
    true,
  );
  expect(received).toEqual([["1", "2", "3"]]);
});

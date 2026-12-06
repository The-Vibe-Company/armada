import { expect, test } from "bun:test";
import { ClaudeBackgroundTasks, isMainThreadTurnActivity, isNonHumanResultOrigin } from "../src/claude-background.ts";

test("background_tasks_changed replaces live hold-back tasks and ignores non-holding/ambient entries", () => {
  const tracker = new ClaudeBackgroundTasks();
  expect(tracker.hasActive).toBe(false);

  expect(
    tracker.observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "a1", task_type: "local_agent", description: "worker 1" },
        { task_id: "a2", task_type: "local_workflow", description: "workflow" },
        { task_id: "s1", task_type: "local_bash", description: "dev server" },
        { task_id: "m1", task_type: "monitor_ws", description: "watcher" },
        { task_id: "d1", task_type: "dream", description: "memory" },
        { task_id: "a3", task_type: "local_agent", ambient: true, description: "ambient helper" },
      ],
    }),
  ).toBe(true);
  expect(tracker.hasActive).toBe(true);
  expect(tracker.activeCount).toBe(2);

  expect(tracker.observe({ type: "system", subtype: "task_notification", task_id: "a1", status: "completed" })).toBe(
    false,
  );
  expect(tracker.activeCount).toBe(2);

  expect(
    tracker.observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "a2", task_type: "local_workflow", description: "workflow" }],
    }),
  ).toBe(true);
  expect(tracker.activeCount).toBe(1);

  expect(tracker.observe({ type: "system", subtype: "background_tasks_changed", tasks: [] })).toBe(true);
  expect(tracker.hasActive).toBe(false);
});

test("falls back to task_started / task_updated / task_notification edges when level payloads are absent", () => {
  const tracker = new ClaudeBackgroundTasks();
  tracker.observe({
    type: "system",
    subtype: "task_started",
    task_id: "fg1",
    task_type: "local_agent",
    is_backgrounded: false,
  });
  expect(tracker.hasActive).toBe(false);

  tracker.observe({
    type: "system",
    subtype: "task_started",
    task_id: "bg1",
    task_type: "local_agent",
    is_backgrounded: true,
  });
  expect(tracker.activeCount).toBe(1);

  tracker.observe({
    type: "system",
    subtype: "task_updated",
    task_id: "fg1",
    task_type: "local_agent",
    patch: { is_backgrounded: true },
  });
  expect(tracker.activeCount).toBe(2);

  tracker.observe({ type: "system", subtype: "task_notification", task_id: "bg1", status: "completed" });
  expect(tracker.activeCount).toBe(1);

  tracker.observe({ type: "system", subtype: "task_updated", task_id: "fg1", patch: { status: "killed" } });
  expect(tracker.hasActive).toBe(false);
});

test("isMainThreadTurnActivity separates main-thread wakeup frames from subagent frames", () => {
  expect(isMainThreadTurnActivity({ type: "assistant", parent_tool_use_id: null })).toBe(true);
  expect(isMainThreadTurnActivity({ type: "stream_event", parent_tool_use_id: null })).toBe(true);
  expect(isMainThreadTurnActivity({ type: "user", parent_tool_use_id: null })).toBe(true);
  expect(isMainThreadTurnActivity({ type: "system", subtype: "session_state_changed", state: "running" })).toBe(true);

  expect(isMainThreadTurnActivity({ type: "assistant", parent_tool_use_id: "toolu_subagent" })).toBe(false);
  expect(isMainThreadTurnActivity({ type: "stream_event", parent_tool_use_id: "toolu_subagent" })).toBe(false);
  expect(isMainThreadTurnActivity({ type: "user", parent_tool_use_id: "toolu_subagent" })).toBe(false);
  expect(isMainThreadTurnActivity({ type: "system", subtype: "task_progress", task_id: "a1" })).toBe(false);
  expect(isMainThreadTurnActivity({ type: "system", subtype: "session_state_changed", state: "idle" })).toBe(false);
});

test("isNonHumanResultOrigin identifies system/notification turns without flagging human results", () => {
  expect(isNonHumanResultOrigin({ kind: "task-notification" })).toBe(true);
  expect(isNonHumanResultOrigin({ kind: "auto-continuation" })).toBe(true);
  expect(isNonHumanResultOrigin({ kind: "human" })).toBe(false);
  expect(isNonHumanResultOrigin({ kind: "unclassified" })).toBe(false);
  expect(isNonHumanResultOrigin(undefined)).toBe(false);
});

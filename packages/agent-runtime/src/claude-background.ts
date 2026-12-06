const NON_HOLDING_TASK_TYPES = new Set(["local_bash", "dream", "post_turn_memory", "monitor_ws", "monitor_mcp"]);

type BackgroundTaskLike = {
  task_id?: unknown;
  task_type?: unknown;
  ambient?: unknown;
  skip_transcript?: unknown;
};

function holdsTurn(task: BackgroundTaskLike) {
  if (typeof task.task_id !== "string" || !task.task_id) return false;
  if (task.ambient === true || task.skip_transcript === true) return false;
  if (typeof task.task_type === "string" && NON_HOLDING_TASK_TYPES.has(task.task_type)) return false;
  return true;
}

export class ClaudeBackgroundTasks {
  private seenLevel = false;
  private readonly active = new Set<string>();

  get hasActive() {
    return this.active.size > 0;
  }

  get activeCount() {
    return this.active.size;
  }

  observe(event: unknown) {
    if (!event || typeof event !== "object") return false;
    const record = event as Record<string, unknown>;
    if (record.type !== "system") return false;
    const previous = this.active.size;
    if (record.subtype === "background_tasks_changed") {
      this.seenLevel = true;
      this.active.clear();
      if (Array.isArray(record.tasks)) {
        for (const entry of record.tasks) {
          if (entry && typeof entry === "object" && holdsTurn(entry as BackgroundTaskLike)) {
            this.active.add((entry as { task_id: string }).task_id);
          }
        }
      }
      return this.active.size !== previous;
    }
    if (this.seenLevel) return false;
    if (record.subtype === "task_started") {
      if (record.is_backgrounded === true && holdsTurn(record as BackgroundTaskLike)) {
        this.active.add(record.task_id as string);
      }
      return this.active.size !== previous;
    }
    if (record.subtype === "task_updated" && typeof record.task_id === "string") {
      const patch = record.patch && typeof record.patch === "object" ? (record.patch as Record<string, unknown>) : null;
      if (patch?.is_backgrounded === true && holdsTurn(record as BackgroundTaskLike)) {
        this.active.add(record.task_id);
      }
      if (typeof patch?.status === "string" && ["completed", "failed", "killed"].includes(patch.status)) {
        this.active.delete(record.task_id);
      }
      return this.active.size !== previous;
    }
    if (record.subtype === "task_notification" && typeof record.task_id === "string") {
      this.active.delete(record.task_id);
      return this.active.size !== previous;
    }
    return false;
  }
}

export function isMainThreadTurnActivity(event: unknown) {
  if (!event || typeof event !== "object") return false;
  const record = event as Record<string, unknown>;
  if (record.type === "stream_event" || record.type === "assistant" || record.type === "user") {
    return !record.parent_tool_use_id;
  }
  return record.type === "system" && record.subtype === "session_state_changed" && record.state === "running";
}

export function isNonHumanResultOrigin(origin: unknown) {
  if (!origin || typeof origin !== "object") return false;
  const kind = (origin as { kind?: unknown }).kind;
  return typeof kind === "string" && kind !== "human" && kind !== "unclassified";
}

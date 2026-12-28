import { spawn } from "node:child_process";
import { captureCommandOutput } from "./command-output.ts";
import { validateHarnessCwd } from "./cwd.ts";
import { RequestRefused } from "./errors.ts";
import type { Journal } from "./journal.ts";
import { groupState, processIdentity } from "./processes.ts";
export interface WorkspaceExecutionHost {
  spawn: typeof spawn;
  processIdentity: typeof processIdentity;
  groupState: typeof groupState;
  kill: typeof process.kill;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  now?: () => number;
}
export interface RepositoryTiming {
  prepareMs: number;
  startMs: number;
  runMs: number;
  drainMs: number;
  finalizeMs: number;
}
type RepositoryTimingMark = "running" | "prepared" | "send" | "exit" | "close";
const MAX_REPOSITORY_TIMING_MS = 3_600_000;
const REPOSITORY_TIMING_MARKS: readonly RepositoryTimingMark[] = ["running", "prepared", "send", "exit", "close"];
const defaultHost: WorkspaceExecutionHost = {
  spawn,
  processIdentity,
  groupState,
  kill: process.kill,
  setTimeout,
  clearTimeout,
  now: () => performance.now(),
};
export function createRepositoryTiming(host: WorkspaceExecutionHost = defaultHost) {
  let next = 0,
    invalid = false,
    finished = false,
    previousRaw: number | undefined,
    clock: (() => number) | undefined;
  const rounded: number[] = [];
  try {
    const candidate = host?.now;
    if (candidate === undefined) clock = () => performance.now();
    else if (typeof candidate === "function") clock = () => candidate.call(host);
    else invalid = true;
  } catch {
    invalid = true;
  }
  const capture = () => {
    if (!clock) return false;
    let raw: unknown;
    try {
      raw = clock();
    } catch {
      invalid = true;
      return false;
    }
    const instant =
      typeof raw === "number" &&
      Number.isFinite(raw) &&
      raw >= 0 &&
      raw <= Number.MAX_SAFE_INTEGER &&
      (previousRaw === undefined || raw >= previousRaw)
        ? Math.round(raw)
        : -1;
    if (!Number.isSafeInteger(instant) || instant < 0) {
      invalid = true;
      return false;
    }
    previousRaw = raw as number;
    rounded.push(instant === 0 ? 0 : instant);
    return true;
  };
  return {
    mark(stage: RepositoryTimingMark) {
      if (invalid || finished) return;
      if (REPOSITORY_TIMING_MARKS[next] !== stage) {
        invalid = true;
        return;
      }
      next++;
      capture();
    },
    finish() {
      if (finished) return undefined;
      finished = true;
      if (invalid || next !== REPOSITORY_TIMING_MARKS.length || !capture()) return undefined;
      const durations = rounded.slice(1).map((value, index) => value - rounded[index]!);
      if (durations.some((value) => !Number.isSafeInteger(value) || value < 0 || value > MAX_REPOSITORY_TIMING_MS))
        return undefined;
      const [prepareMs, startMs, runMs, drainMs, finalizeMs] = durations as [number, number, number, number, number];
      if (prepareMs + startMs + runMs + drainMs + finalizeMs > MAX_REPOSITORY_TIMING_MS) return undefined;
      return { prepareMs, startMs, runMs, drainMs, finalizeMs } satisfies RepositoryTiming;
    },
  };
}
export interface WorkspaceExec {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  phase: "repository" | "init";
  index: number;
  attempt: number;
}
export function validateWorkspaceExec(input: WorkspaceExec): WorkspaceExec {
  if (
    !input ||
    Object.keys(input).some((k) => !["command", "cwd", "timeoutSeconds", "phase", "index", "attempt"].includes(k)) ||
    typeof input.command !== "string" ||
    !input.command.trim() ||
    input.command.length > 65536 ||
    input.command.includes("\0") ||
    !Number.isInteger(input.timeoutSeconds) ||
    input.timeoutSeconds < 1 ||
    input.timeoutSeconds > 600 ||
    !["repository", "init"].includes(input.phase) ||
    !Number.isInteger(input.index) ||
    input.index < 0 ||
    input.index > 100 ||
    ![0, 1].includes(input.attempt)
  )
    throw new RequestRefused("workspace_request_invalid");
  return { ...input, cwd: validateHarnessCwd(input.cwd) };
}
/** Launch-only foreground work. No model environment, argv command, detached
 * receipt, unverified PID signaling, or owned group left behind on cancellation. */
export async function executeWorkspace(
  input: WorkspaceExec,
  journal: Journal,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
  host: WorkspaceExecutionHost = defaultHost,
  timing?: ReturnType<typeof createRepositoryTiming>,
) {
  const { cwd } = validateWorkspaceExec(input);
  signal.throwIfAborted();
  const child = host.spawn("/bin/bash", ["-s"], {
    cwd,
    detached: true,
    env: { ...env, PATH: `/usr/local/bin:${env.PATH ?? "/usr/bin:/bin"}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  const stdout = captureCommandOutput(child.stdout);
  const stderr = captureCommandOutput(child.stderr);
  let timedOut = false;
  if (timing) child.once("exit", () => timing.mark("exit"));
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => {
      timing?.mark("close");
      resolve(code);
    });
    child.once("error", () => resolve(null));
  });
  let identity: ReturnType<typeof processIdentity>, timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    timedOut = true;
    child.stdin.destroy();
    try {
      if (child.pid && identity && host.groupState(child.pid, identity) === "live") host.kill(-child.pid, "SIGKILL");
      else if (!identity) child.kill("SIGKILL");
    } catch {}
  };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    identity = host.processIdentity(child.pid!);
    // Shell still waits on stdin, so no descendants can escape before ownership.
    if (!identity) {
      stop();
      await closed;
      throw Error("workspace_process_identity_unavailable");
    }
    journal.db
      .query("INSERT OR REPLACE INTO processes VALUES(?,?)")
      .run(child.pid!, JSON.stringify({ pid: child.pid, status: "running", identity }));
    signal.addEventListener("abort", stop, { once: true });
    timer = host.setTimeout(stop, input.timeoutSeconds * 1000);
    if (signal.aborted) stop();
    else {
      timing?.mark("send");
      child.stdin.end(`set +x\n${input.command}\n`);
    }
    const exitCode = await closed;
    if (host.groupState(child.pid!, identity) !== "gone") {
      stop();
      throw Error("workspace_writers_remain");
    }
    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
    };
  } catch (error) {
    stop();
    await closed;
    if (error instanceof Error && error.message.startsWith("workspace_")) throw error;
    throw Error("workspace_process_failed");
  } finally {
    if (timer) host.clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    if (child.pid)
      journal.db
        .query("INSERT OR REPLACE INTO processes VALUES(?,?)")
        .run(child.pid, JSON.stringify({ pid: child.pid, status: "exited", identity }));
  }
}

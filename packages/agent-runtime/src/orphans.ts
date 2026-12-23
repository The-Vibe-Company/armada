import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";
import { processStart } from "./processes.ts";

const SWEEP_INTERVAL_MS = 2_000;
const PR_SET_CHILD_SUBREAPER = 36;
const P_PID = 1;
const WNOHANG = 1;
const WEXITED = 4;
const WNOWAIT = 0x0100_0000;
const SIGINFO_INTS = 32;
const SIGINFO_PID_INDEX = 4;

export interface ChildTable {
  children(): number[];
  uncollectedExitStart(pid: number): string | undefined;
  collect(pid: number): void;
}

export function orphanSweep(table: ChildTable) {
  let waiting = new Map<number, string>();
  return () => {
    const seen = new Map<number, string>();
    for (const pid of table.children()) {
      const start = table.uncollectedExitStart(pid);
      if (start === undefined) continue;
      // WARNING: Collecting a child Bun spawned fails it with ECHILD. Bun collects its own before the next sweep.
      if (waiting.get(pid) === start) table.collect(pid);
      else seen.set(pid, start);
    }
    waiting = seen;
  };
}

export function adoptOrphans() {
  const { symbols } = dlopen("libc.so.6", {
    prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    waitid: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  const path = `/proc/self/task/${process.pid}/children`;
  const children = () => readFileSync(path, "utf8").split(" ").filter(Boolean).map(Number);
  const info = new Int32Array(SIGINFO_INTS);
  const wait = (pid: number, options: number) => {
    info.fill(0);
    return symbols.waitid(P_PID, pid, ptr(info), WEXITED | WNOHANG | options) === 0 && info[SIGINFO_PID_INDEX] === pid;
  };
  // WARNING: Without this list, adopting would leave zombies even where PID 1 collects them.
  children();
  if (symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) throw Error("subreaper_unavailable");
  const table: ChildTable = {
    children,
    uncollectedExitStart: (pid) => (wait(pid, WNOWAIT) ? processStart(pid) : undefined),
    collect: (pid) => void wait(pid, 0),
  };
  return table;
}

export function reapOrphans() {
  if (process.platform !== "linux") return;
  try {
    const sweep = orphanSweep(adoptOrphans());
    setInterval(() => {
      try {
        sweep();
      } catch {
        process.stderr.write("orphan_sweep_failed\n");
      }
    }, SWEEP_INTERVAL_MS).unref();
  } catch {
    process.stderr.write("orphan_reaper_unavailable\n");
  }
}

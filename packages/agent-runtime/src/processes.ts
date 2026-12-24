import { readdirSync, readFileSync } from "node:fs";
export interface ProcessIdentity {
  boot: string;
  start: string;
  group: number;
}
function stat(pid: number) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], group: Number(fields[2]), start: fields[19] ?? "" };
  } catch {
    return undefined;
  }
}
const procfs = {
  linux: process.platform === "linux",
  probe: (pid: number, signal: 0) => {
    process.kill(pid, signal);
  },
  boot: () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  names: () => readdirSync("/proc"),
  stat,
};
export function processStart(pid: number) {
  return stat(pid)?.start;
}
export function processIdentity(pid: number): ProcessIdentity | undefined {
  const value = stat(pid);
  if (!value) return undefined;
  return {
    boot: procfs.boot(),
    start: value.start,
    group: value.group,
  };
}
/** Signal zero only queries existence. Never reuse absence across journal rows. */
export function journalGroupState(pid: number, identity?: ProcessIdentity, source = procfs) {
  const group = identity?.group ?? pid;
  if (source.linux && Number.isInteger(group) && group > 1 && group <= 0x7fffffff) {
    try {
      source.probe(-group, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
    }
  }
  return groupState(pid, identity, source);
}
/** Never signal a persisted numeric PID. Descendants can survive their group leader. */
export function groupState(pid: number, identity?: ProcessIdentity, source = procfs): "live" | "gone" | "unverifiable" {
  if (identity && source.boot() !== identity.boot) return "gone";
  const group = identity?.group ?? pid;
  let present = false;
  for (const name of source.names()) {
    if (!/^\d+$/.test(name)) continue;
    const member = source.stat(Number(name));
    if (member && member.group === group && member.state !== "Z" && member.state !== "X") {
      present = true;
      break;
    }
  }
  if (!present) return "gone";
  if (!identity) return "unverifiable";
  const leader = source.stat(pid);
  if (leader && leader.start !== identity.start) return "unverifiable";
  return "live";
}

import { readFile } from "node:fs/promises";
import { freemem, loadavg } from "node:os";
import {
  type DockerEngineClient,
  DockerEngineError,
  dockerContainerPath,
} from "../../core/src/docker-engine-client.ts";
import { type DockerHostResources, dockerHostResources } from "../../core/src/docker-resources.ts";
import type { State } from "./daemon.ts";

export type Headroom = { availableCpus: number; availableMemoryBytes: number };

export const noHeadroom = { availableCpus: 0, availableMemoryBytes: 0 };
export const unverifiedVmResources = { cpus: 0.01, memoryBytes: 6 * 1024 ** 2, ...noHeadroom };

export function availableForArmada(
  machine: DockerHostResources,
  memAvailable: number,
  load: number,
  own: { cpus: number; memoryBytes: number },
): Headroom {
  for (const value of [memAvailable, load, own.cpus, own.memoryBytes])
    if (!Number.isFinite(value) || value < 0) throw Error("Invalid resource observation");
  return {
    availableCpus: Math.max(0, machine.cpus - Math.max(0, load - own.cpus)),
    availableMemoryBytes: Math.floor(Math.min(machine.memoryBytes, memAvailable + own.memoryBytes)),
  };
}
export function smoothHeadroom(previous: Headroom | undefined, current: Headroom): Headroom {
  if (!previous) return current;
  return {
    availableCpus: Math.min(
      current.availableCpus,
      current.availableCpus - previous.availableCpus < 0.05
        ? current.availableCpus
        : previous.availableCpus * 0.75 + current.availableCpus * 0.25,
    ),
    availableMemoryBytes: Math.floor(
      Math.min(
        current.availableMemoryBytes,
        current.availableMemoryBytes - previous.availableMemoryBytes < 16 * 1024 ** 2
          ? current.availableMemoryBytes
          : previous.availableMemoryBytes * 0.75 + current.availableMemoryBytes * 0.25,
      ),
    ),
  };
}
type Owner = Pick<State, "installationId" | "hostId">;
const ownerLabels = (state: Owner) => ({
  "dev.armada.machine.installation": state.installationId,
  "dev.armada.machine.host": state.hostId,
});

export function ownsContainer(state: Owner, labels: Record<string, string> | null) {
  return Object.entries(ownerLabels(state)).every(([key, value]) => labels?.[key] === value);
}

export function machineLabelQuery(state: Owner, status?: string[]) {
  const label = Object.entries(ownerLabels(state)).map(([key, value]) => `${key}=${value}`);
  return `filters=${encodeURIComponent(JSON.stringify({ label, status }))}`;
}

type Stats = {
  cpu_stats: {
    cpu_usage: { total_usage: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  memory_stats: { usage?: number; stats?: Record<string, number> };
};

/**
 * CPUs in use on a Linux host. The load average also counts uninterruptible tasks, so blocked
 * processes can report a full machine whose CPUs are idle; CPU time measured between two samples
 * bounds it. The first sample has no interval to measure and keeps the load average.
 */
export function createLinuxObserver(
  read = (path: string) => readFile(path, "utf8"),
  loadAverage = () => loadavg()[0] ?? 0,
) {
  let prior: { busy: number; total: number } | undefined;
  return async () => {
    const [meminfo, stat] = await Promise.all([read("/proc/meminfo"), read("/proc/stat")]);
    const memory = /\bMemAvailable:\s+(\d+) kB/.exec(meminfo);
    if (!memory) throw Error("Memory observation unavailable");
    const times = /^cpu +(.+)$/m.exec(stat)?.[1]?.split(" ").map(Number) ?? [];
    const [user, nice, system, idle, iowait, irq, softirq, steal] = times;
    const busy = user! + nice! + system! + irq! + softirq! + steal!;
    const current = { busy, total: busy + idle! + iowait! };
    if (!Number.isFinite(current.total)) throw Error("CPU observation unavailable");
    const elapsed = prior ? current.total - prior.total : 0;
    const cores = stat.match(/^cpu\d+ /gm)?.length ?? 0;
    const used = prior && elapsed > 0 ? (Math.max(0, current.busy - prior.busy) / elapsed) * cores : Infinity;
    prior = current;
    return { memAvailable: Number(memory[1]) * 1024, load: Math.min(loadAverage(), used) };
  };
}

async function dockerVmResources(engine: DockerEngineClient, host: DockerHostResources) {
  const { NCPU, MemTotal } = await engine.json<{ NCPU: number; MemTotal: number }>("/info", {
    signal: AbortSignal.timeout(3000),
  });
  if (!Number.isSafeInteger(NCPU) || NCPU < 1 || !Number.isSafeInteger(MemTotal) || MemTotal < 6 * 1024 ** 2)
    throw Error("Invalid Docker VM resources");
  return { cpus: Math.min(host.cpus, NCPU), memoryBytes: Math.min(host.memoryBytes, MemTotal) };
}

function capHeadroom(headroom: Headroom, machine: DockerHostResources) {
  return {
    availableCpus: Math.min(machine.cpus, headroom.availableCpus),
    availableMemoryBytes: Math.min(machine.memoryBytes, headroom.availableMemoryBytes),
  };
}

export function createAvailabilitySampler(
  engine: DockerEngineClient,
  failed?: (error: unknown) => void,
  {
    platform = process.platform,
    observeLinux = createLinuxObserver(),
    darwinOs = { freemem, loadavg },
    resources = dockerHostResources,
  } = {},
) {
  let counters = new Map<string, { cpu: number; system: number }>();
  let previous: Headroom | undefined;
  let lastVmCapacity: DockerHostResources | undefined;
  return async (state: State): Promise<DockerHostResources> => {
    const host = resources();
    let capacity = host;
    if (platform === "darwin") {
      try {
        capacity = await dockerVmResources(engine, host);
        lastVmCapacity = capacity;
      } catch (error) {
        failed?.(error);
        return { ...(lastVmCapacity ?? unverifiedVmResources), ...noHeadroom };
      }
    }
    let fallback: Headroom | undefined;
    try {
      const { memAvailable, load } =
        platform === "darwin"
          ? { memAvailable: darwinOs.freemem(), load: darwinOs.loadavg()[0] ?? 0 }
          : await observeLinux();
      const cappedHostHeadroom = (own: { cpus: number; memoryBytes: number }) =>
        capHeadroom(availableForArmada(host, memAvailable, load, own), capacity);
      fallback = cappedHostHeadroom({ cpus: 0, memoryBytes: 0 });
      const rows = await engine.json<{ Id: string; Labels: Record<string, string> }[]>(
        `/containers/json?${machineLabelQuery(state)}`,
        { signal: AbortSignal.timeout(3000) },
      );
      const ids = rows.filter(({ Labels }) => ownsContainer(state, Labels)).map(({ Id }) => Id);
      if (ids.some((id) => !/^[0-9a-f]{64}$/.test(id)) || new Set(ids).size !== ids.length)
        throw Error("Invalid resource inventory");
      const next = new Map<string, { cpu: number; system: number }>();
      const own = { cpus: 0, memoryBytes: 0 };
      const sampleStats = async (id: string) => {
        try {
          const { cpu_stats, memory_stats } = await engine.json<Stats>(
            `${dockerContainerPath(id)}/stats?stream=false&one-shot=true`,
            { signal: AbortSignal.timeout(3000) },
          );
          const cpu = cpu_stats.cpu_usage.total_usage;
          const system = cpu_stats.system_cpu_usage ?? 0;
          const cores = cpu_stats.online_cpus || cpu_stats.cpu_usage.percpu_usage?.length || capacity.cpus;
          const prior = counters.get(id);
          if (prior && cpu > prior.cpu && system > prior.system)
            own.cpus += ((cpu - prior.cpu) / (system - prior.system)) * cores;
          next.set(id, { cpu, system });
          const usage = memory_stats.usage ?? 0;
          const cache = [memory_stats.stats?.total_inactive_file, memory_stats.stats?.inactive_file].find(
            (value): value is number => value !== undefined && value >= 0 && value < usage,
          );
          own.memoryBytes += usage - (cache ?? 0);
        } catch (error) {
          if (!(error instanceof DockerEngineError && error.status === 404)) throw error;
        }
      };
      const remaining = ids.values();
      const worker = async () => {
        for (const id of remaining) await sampleStats(id);
      };
      const results = await Promise.allSettled(Array.from({ length: Math.min(ids.length, 32) }, worker));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      previous = smoothHeadroom(previous, cappedHostHeadroom(own));
      counters = next;
    } catch (error) {
      failed?.(error);
      previous = {
        availableCpus: Math.min(previous?.availableCpus ?? 0, fallback?.availableCpus ?? 0),
        availableMemoryBytes: Math.min(previous?.availableMemoryBytes ?? 0, fallback?.availableMemoryBytes ?? 0),
      };
      counters.clear();
    }
    return { ...capacity, ...previous };
  };
}

import { stat, statfs } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { requireDockerDiskSpace } from "../../core/src/docker-disk-policy.ts";
import type { DockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { machineLabelQuery, ownsContainer } from "./availability.ts";
import type { Executor } from "./daemon.ts";

const dockerRoots = new WeakMap<DockerEngineClient, { revision: string; root: Promise<string> }>();
const statFilesystem = (path: string) => statfs(path, { bigint: true });

async function socketRevision(socket: string) {
  const info = await stat(socket, { bigint: true });
  return `${info.dev}:${info.ino}:${info.ctimeNs}`;
}

export async function dockerDiskFreeBytes(
  engine: DockerEngineClient,
  socket: string,
  stateDir: string,
  failed?: (error: unknown) => void,
  {
    platform = process.platform,
    readDisk = statFilesystem,
  }: {
    platform?: NodeJS.Platform;
    readDisk?: (path: string) => Promise<{ bavail: bigint; bsize: bigint }>;
  } = {},
): Promise<number | null> {
  let entry: ReturnType<typeof dockerRoots.get>;
  try {
    const revision = await socketRevision(socket);
    entry = dockerRoots.get(engine);
    if (entry?.revision !== revision) {
      const root = engine
        .json<{ DockerRootDir: unknown }>("/info", { signal: AbortSignal.timeout(3000) })
        .then(({ DockerRootDir }) => {
          if (typeof DockerRootDir !== "string" || !isAbsolute(DockerRootDir)) throw Error("Invalid Docker root");
          return DockerRootDir;
        });
      entry = { revision, root };
      dockerRoots.set(engine, entry);
    }
    const root = await entry.root;
    let disk: Awaited<ReturnType<typeof readDisk>>;
    try {
      disk = await readDisk(root);
    } catch (error) {
      if (
        platform !== "darwin" ||
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ENOENT"
      )
        throw error;
      // WARNING: Fixed-cap VM disk images can still hit ENOSPC inside the VM.
      disk = await readDisk(stateDir);
    }
    if ((await socketRevision(socket)) !== revision) throw Error("Docker endpoint changed during disk sampling");
    const bytes = disk.bavail * disk.bsize;
    return bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
  } catch (error) {
    if (dockerRoots.get(engine) === entry) dockerRoots.delete(engine);
    failed?.(error);
    return null;
  }
}

export function withDiskFloor(executor: Executor, sample: () => Promise<number | null>): Executor {
  return {
    ...executor,
    ...(executor.resume
      ? {
          async resume(request: Parameters<NonNullable<Executor["resume"]>>[0]) {
            requireDockerDiskSpace(await sample());
            return executor.resume!(request);
          },
        }
      : {}),
    async create(request) {
      requireDockerDiskSpace(await sample());
      return executor.create(request);
    },
    ...(executor.buildSnapshot
      ? {
          async buildSnapshot(job, recoverOnly, report) {
            if (!recoverOnly) requireDockerDiskSpace(await sample());
            return executor.buildSnapshot!(job, recoverOnly, report);
          },
        }
      : {}),
  };
}

const stoppedStatuses = ["exited", "dead", "created"];

export async function stoppedSandboxBytes(
  engine: DockerEngineClient,
  state: { installationId: string; hostId: string },
): Promise<number | null> {
  try {
    const rows = await engine.json<
      {
        Id: string;
        Labels: Record<string, string>;
        State: string;
        SizeRw?: number;
        Mounts: { Type: string; Name?: string }[] | null;
      }[]
    >(`/containers/json?all=1&size=1&${machineLabelQuery(state, stoppedStatuses)}`, {
      signal: AbortSignal.timeout(3000),
    });
    const ids = rows.map(({ Id }) => Id);
    if (ids.length > 1000 || ids.some((id) => !/^[a-f0-9]{64}$/.test(id)) || new Set(ids).size !== ids.length)
      return null;
    let total = 0;
    const volumes = new Set<string>();
    for (const row of rows) {
      const size = row.SizeRw ?? 0;
      if (
        !ownsContainer(state, row.Labels) ||
        !stoppedStatuses.includes(row.State) ||
        !Number.isSafeInteger(size) ||
        size < 0
      )
        return null;
      total += size;
      for (const mount of row.Mounts ?? []) {
        if (mount.Type !== "volume") continue;
        if (!mount.Name) return null;
        volumes.add(mount.Name);
      }
    }
    if (volumes.size) {
      type Volume = { Name: string; UsageData?: { Size: number } };
      const usage = await engine.json<{ Volumes?: Volume[]; VolumeUsage?: { Items?: Volume[] } }>(
        "/system/df?type=volume",
        { signal: AbortSignal.timeout(5000) },
      );
      for (const { Name, UsageData } of usage.VolumeUsage?.Items ?? usage.Volumes ?? []) {
        if (!volumes.delete(Name)) continue;
        const size = UsageData?.Size ?? -1;
        if (!Number.isSafeInteger(size) || size < 0) return null;
        total += size;
      }
    }
    return !volumes.size && Number.isSafeInteger(total) && total >= 0 ? total : null;
  } catch {
    return null;
  }
}

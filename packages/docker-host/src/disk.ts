import { stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { requireDockerDiskSpace } from "../../core/src/docker-disk-policy.ts";
import type { DockerMachineCli } from "../../core/src/docker-machine.ts";
import type { Executor } from "./daemon.ts";

type DockerRoot = { directory: string | null; watchedPaths: string[]; revision: string };
const dockerRoots = new WeakMap<DockerMachineCli, { context: string; root: Promise<DockerRoot> }>();

async function pathRevision(paths: string[]) {
  return (
    await Promise.all(
      paths.map(async (path) => {
        try {
          const info = await stat(path, { bigint: true });
          return `${info.dev}:${info.ino}:${info.ctimeNs}`;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw error;
        }
      }),
    )
  ).join("|");
}

async function dockerRoot(cli: DockerMachineCli, host?: string, contextName?: string) {
  let endpoint: unknown = host;
  const watchedPaths: string[] = [];
  if (!host || contextName) {
    const context = await cli.run([
      "context",
      "inspect",
      "--format",
      "{{json .Endpoints.docker.Host}}\t{{json .Storage.MetadataPath}}",
    ]);
    if (context.exitCode !== 0) throw Error("Docker context unavailable");
    const [rawEndpoint, rawMetadata] = context.stdout.trim().split("\t");
    endpoint = JSON.parse(rawEndpoint ?? "");
    const metadata: unknown = JSON.parse(rawMetadata ?? "");
    if (typeof metadata === "string" && isAbsolute(metadata)) watchedPaths.push(join(metadata, "meta.json"));
  }
  const socket = typeof endpoint === "string" && endpoint.startsWith("unix://") ? endpoint.slice(7) : "";
  if (!isAbsolute(socket)) return { directory: null, watchedPaths, revision: await pathRevision(watchedPaths) };
  watchedPaths.push(socket);
  const revision = await pathRevision(watchedPaths);
  const info = await cli.run(["info", "--format", "{{json .DockerRootDir}}"]);
  if (info.exitCode !== 0) throw Error("Docker root unavailable");
  const directory: unknown = JSON.parse(info.stdout);
  if (typeof directory !== "string" || !isAbsolute(directory)) throw Error("Invalid Docker root");
  return { directory, watchedPaths, revision };
}

export async function dockerDiskFreeBytes(
  cli: DockerMachineCli,
  failed?: (error: unknown) => void,
  env = process.env,
): Promise<number | null> {
  let entry: ReturnType<typeof dockerRoots.get>;
  try {
    const config = env.DOCKER_CONFIG || join(env.HOME || homedir(), ".docker");
    const selection = !env.DOCKER_HOST && !env.DOCKER_CONTEXT ? [join(config, "config.json")] : [];
    const selectionRevision = await pathRevision(selection);
    const context = JSON.stringify([env.DOCKER_HOST, env.DOCKER_CONTEXT, config, selectionRevision]);
    entry = dockerRoots.get(cli);
    if (entry?.context !== context) {
      entry = { context, root: dockerRoot(cli, env.DOCKER_HOST, env.DOCKER_CONTEXT) };
      dockerRoots.set(cli, entry);
    }
    const { directory, watchedPaths, revision } = await entry.root;
    if ((await pathRevision(watchedPaths)) !== revision || (await pathRevision(selection)) !== selectionRevision)
      throw Error("Docker endpoint changed during disk sampling");
    if (directory === null) return null;
    const disk = await statfs(directory, { bigint: true });
    const bytes = disk.bavail * disk.bsize;
    return bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
  } catch (error) {
    if (dockerRoots.get(cli) === entry) dockerRoots.delete(cli);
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
          async buildSnapshot(job, recoverOnly) {
            if (!recoverOnly) requireDockerDiskSpace(await sample());
            return executor.buildSnapshot!(job, recoverOnly);
          },
        }
      : {}),
  };
}

const STOPPED_INSPECT_CHUNK = 50;
const VOLUME_USAGE_FORMAT = "{{range .Volumes}}{{.Name}}|{{.Size}}{{println}}{{end}}";
const STOPPED_INSPECT_FORMAT =
  '{{json .Config.Labels}}\t{{json .State.Status}}\t{{.SizeRw}}\t{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}},{{end}}{{end}}';

const DOCKER_SIZE_UNITS = ["B", "kB", "MB", "GB", "TB", "PB"] as const;

export function dockerHumanSizeBytes(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(B|kB|MB|GB|TB|PB)$/.exec(value.trim());
  if (!match) return null;
  const exponent = DOCKER_SIZE_UNITS.indexOf(match[2] as (typeof DOCKER_SIZE_UNITS)[number]);
  const bytes = Math.round(Number(match[1]) * 1000 ** exponent);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export async function stoppedSandboxBytes(
  cli: DockerMachineCli,
  state: { installationId: string; hostId: string },
): Promise<number | null> {
  try {
    const listing = await cli.run(
      [
        "container",
        "ls",
        "--all",
        "--filter",
        "status=exited",
        "--filter",
        "status=dead",
        "--filter",
        "status=created",
        "--filter",
        `label=dev.armada.machine.installation=${state.installationId}`,
        "--filter",
        `label=dev.armada.machine.host=${state.hostId}`,
        "--format",
        "{{.ID}}",
      ],
      undefined,
      { timeoutMs: 3000 },
    );
    if (listing.exitCode !== 0) return null;
    const ids = listing.stdout.trim().split(/\s+/).filter(Boolean);
    if (!ids.length) return 0;
    if (ids.length > 1000 || ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) return null;
    let total = 0;
    const volumes = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += STOPPED_INSPECT_CHUNK) {
      const chunk = ids.slice(offset, offset + STOPPED_INSPECT_CHUNK);
      const inspection = await cli.run(
        ["container", "inspect", "--size", "--format", STOPPED_INSPECT_FORMAT, ...chunk],
        undefined,
        { timeoutMs: 3000 },
      );
      if (inspection.exitCode !== 0) return null;
      const lines = inspection.stdout.trim().split("\n").filter(Boolean);
      if (lines.length !== chunk.length) return null;
      for (const line of lines) {
        const [rawLabels, rawStatus, rawSize, rawVolumes = ""] = line.split("\t");
        let labels: unknown;
        let status: unknown;
        try {
          labels = JSON.parse(rawLabels ?? "");
          status = JSON.parse(rawStatus ?? "");
        } catch {
          return null;
        }
        const size = Number(rawSize);
        if (
          !labels ||
          typeof labels !== "object" ||
          Array.isArray(labels) ||
          (labels as Record<string, unknown>)["dev.armada.machine.installation"] !== state.installationId ||
          (labels as Record<string, unknown>)["dev.armada.machine.host"] !== state.hostId ||
          !["exited", "dead", "created"].includes(String(status)) ||
          !Number.isSafeInteger(size) ||
          size < 0
        )
          return null;
        total += size;
        for (const name of rawVolumes.split(",").filter(Boolean)) volumes.add(name);
      }
    }
    const names = [...volumes];
    if (names.length) {
      const usage = await cli.run(["system", "df", "--verbose", "--format", VOLUME_USAGE_FORMAT], undefined, {
        timeoutMs: 5000,
      });
      if (usage.exitCode !== 0) return null;
      for (const line of usage.stdout.split("\n").filter(Boolean)) {
        const separator = line.lastIndexOf("|");
        if (separator < 0) return null;
        const name = line.slice(0, separator);
        if (!volumes.has(name)) continue;
        const size = dockerHumanSizeBytes(line.slice(separator + 1));
        if (size === null || !volumes.delete(name)) return null;
        total += size;
      }
    }
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  } catch {
    return null;
  }
}

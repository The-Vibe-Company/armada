import type { DockerEngineClient } from "../../core/src/docker-engine-client.ts";
import { DOCKER_LOCAL_IMAGE_LABELS as labels } from "../../core/src/docker-image.ts";
import { type DockerMachineCli, DockerMachineError } from "../../core/src/docker-machine.ts";
import { validId } from "./daemon.ts";

const repository = "ghcr.io/the-vibe-company/armada-sandbox";
const imageId = /^sha256:[a-f0-9]{64}$/;
type Image = {
  Id: string;
  Created: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Parent?: string;
  Config?: { Labels?: Record<string, string> };
};
type ImageSummary = {
  Id?: unknown;
  Created?: unknown;
  ParentId?: unknown;
  RepoTags?: unknown;
  RepoDigests?: unknown;
  Labels?: Record<string, string> | null;
};

export function supersededOfficialImages(images: Image[], containerImages: string[]): string[] {
  const official = images
    .filter(
      (image) =>
        imageId.test(image.Id) &&
        Number.isFinite(Date.parse(image.Created)) &&
        image.RepoDigests?.some((ref) => ref.startsWith(`${repository}@sha256:`)) &&
        image.RepoDigests.every((ref) => ref.startsWith(`${repository}@sha256:`)) &&
        (image.RepoTags ?? []).every((ref) => ref.startsWith(`${repository}:`)) &&
        !Object.keys(image.Config?.Labels ?? {}).some((key) => key.startsWith("dev.armada.environment.")),
    )
    .sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created) || a.Id.localeCompare(b.Id));
  const protectedIds = new Set([...containerImages, ...official.slice(0, 2).map((image) => image.Id)]);
  for (const image of images) if (image.Parent) protectedIds.add(image.Parent);
  return official
    .slice(2)
    .filter((image) => !protectedIds.has(image.Id))
    .map((image) => image.Id);
}

export async function cleanupOfficialImages(engine: DockerEngineClient): Promise<void> {
  const summaries = await engine.json<ImageSummary[]>("/images/json?all=1");
  if (!Array.isArray(summaries)) throw Error("Invalid image inventory");
  if (!summaries.length) return;
  const references = (refs: unknown, placeholder: string) => {
    if (refs === null || refs === undefined) return [];
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) throw Error("Invalid image references");
    return (refs as string[]).filter((ref) => ref !== placeholder);
  };
  const images = summaries.map((summary) => {
    const { Id, Created, ParentId, Labels, RepoTags, RepoDigests } = summary ?? {};
    if (typeof Id !== "string" || !imageId.test(Id) || typeof Created !== "number" || !Number.isFinite(Created))
      throw Error("Invalid image inventory");
    if (typeof ParentId !== "string" || (ParentId && !imageId.test(ParentId))) throw Error("Invalid image parent");
    if (Labels !== null && Labels !== undefined && typeof Labels !== "object") throw Error("Invalid image labels");
    return {
      Id,
      Created: new Date(Created * 1000).toISOString(),
      RepoTags: references(RepoTags, "<none>:<none>"),
      RepoDigests: references(RepoDigests, "<none>@<none>"),
      Parent: ParentId,
      Config: { Labels: Labels ?? {} },
    } satisfies Image;
  });
  const candidate = supersededOfficialImages(images, await containerImages(engine))[0];
  if (candidate) await engine.remove(`/images/${encodeURIComponent(candidate)}`);
}

export async function cleanupSnapshotBuilders(cli: DockerMachineCli, installationId: string) {
  if (!validId(installationId)) throw Error("Invalid builder installation");
  const prefix = `buildx_buildkit_armada-builder-${installationId}-`;
  const result = await cli.run([
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--filter",
    `name=${prefix}`,
    "--format",
    "{{.ID}} {{.Names}}",
  ]);
  if (result.exitCode !== 0) throw Error("Snapshot builder inventory unavailable");
  for (const line of result.stdout.trim().split("\n").filter(Boolean)) {
    const [id, name] = line.split(" ");
    if (
      !id ||
      !/^[a-f0-9]{64}$/.test(id) ||
      !name?.startsWith(prefix) ||
      !/^[a-f0-9]{12}0$/.test(name.slice(prefix.length))
    )
      continue;
    const proof = await cli.run([
      "container",
      "inspect",
      "--format",
      '{{.HostConfig.Privileged}} {{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/var/lib/buildkit")}}{{.Name}}{{end}}{{end}}',
      id,
    ]);
    if (proof.exitCode !== 0) throw Error("Snapshot builder ownership check failed");
    if (proof.stdout.trim() !== `true ${name}_state`) continue;
    if ((await cli.run(["container", "rm", "--force", id])).exitCode !== 0)
      throw Error("Snapshot builder removal failed");
  }
}

type SnapshotImage = { id: string; generation: string; image_id: string };
type ImageInspect = {
  Id?: unknown;
  RepoTags?: unknown;
  RepoDigests?: unknown;
  Config?: { Labels?: Record<string, unknown> | null } | null;
};

async function containerImages(engine: DockerEngineClient) {
  const containers = await engine.json<{ ImageID?: unknown }[]>("/containers/json?all=1");
  if (!Array.isArray(containers)) throw Error("Invalid container inventory");
  const used = containers.map((container) => container?.ImageID);
  if (used.some((id) => typeof id !== "string" || !imageId.test(id))) throw Error("Invalid container image inventory");
  return used as string[];
}

const filters = (value: Record<string, string[]>) => encodeURIComponent(JSON.stringify(value));

export async function cleanupSnapshotImages(
  engine: DockerEngineClient,
  installationId: string,
  hostId: string,
  authorize: (candidates: SnapshotImage[]) => Promise<ReadonlySet<string>>,
  stopping = () => false,
) {
  if (!validId(installationId) || !validId(hostId)) throw Error("Invalid snapshot installation");
  const prefix = `armada-snapshot-${installationId}-`;
  const inventory = await engine.json<{ RepoTags?: unknown }[]>(
    `/images/json?filters=${filters({ reference: [`${prefix}*`] })}`,
  );
  if (!Array.isArray(inventory)) throw Error("Snapshot image inventory unavailable");
  const tags = inventory.flatMap((image) => (Array.isArray(image?.RepoTags) ? image.RepoTags : []));
  const repositories = [
    ...new Set(tags.filter((tag) => typeof tag === "string").map((tag) => tag.slice(0, tag.lastIndexOf(":")))),
  ].filter((repo) => repo.startsWith(prefix) && validId(repo.slice(prefix.length)));
  async function inspectSnapshot(repo: string) {
    const tag = `${repo}:latest`;
    const inspected = await engine.inspect<ImageInspect>(`/images/${encodeURIComponent(tag)}/json`);
    if (!inspected) return;
    const { Id: digest, RepoTags: tags, RepoDigests: digests } = inspected;
    const label = (key: string) => inspected.Config?.Labels?.[key];
    const [installation, host, id, generation] = [
      labels.installation,
      labels.host,
      labels.snapshot,
      labels.generation,
    ].map(label);
    if (
      typeof digest === "string" &&
      imageId.test(digest) &&
      installation === installationId &&
      host === hostId &&
      typeof id === "string" &&
      id === repo.slice(prefix.length) &&
      typeof generation === "string" &&
      validId(generation) &&
      Array.isArray(tags) &&
      tags.length === 1 &&
      tags[0] === tag &&
      (digests === null || (Array.isArray(digests) && digests.every((ref) => ref === `${repo}@${digest}`)))
    )
      return { id, generation, image_id: digest };
  }
  async function retainedByDocker({ id, image_id }: SnapshotImage) {
    try {
      const users = await engine.json<unknown[]>(`/containers/json?all=1&filters=${filters({ ancestor: [image_id] })}`);
      const image = await engine.inspect<ImageInspect>(`/images/${encodeURIComponent(image_id)}/json`);
      if (!Array.isArray(users)) return false;
      if (users.length > 0 || !image) return true;
      const own = image.RepoTags;
      return Array.isArray(own) && (own.length !== 1 || own[0] !== `${prefix}${id}:latest`);
    } catch {
      return false;
    }
  }
  let failed = false;
  sweep: for (let offset = 0; offset < repositories.length; offset += 50) {
    const candidates: SnapshotImage[] = [];
    for (const repo of repositories.slice(offset, offset + 50)) {
      if (stopping()) break sweep;
      const candidate = await inspectSnapshot(repo);
      if (candidate) candidates.push(candidate);
    }
    if (!candidates.length) continue;
    const approved = await authorize(candidates);
    const used = await containerImages(engine);
    for (const candidate of candidates) {
      if (stopping()) break sweep;
      if (!approved.has(candidate.id) || used.includes(candidate.image_id)) continue;
      const current = await inspectSnapshot(prefix + candidate.id);
      // WARNING: Removing by tag, with force or without noprune bypasses Docker's in-use, tag and parent protections.
      if (stopping() || current?.image_id !== candidate.image_id) continue;
      try {
        await engine.remove(`/images/${encodeURIComponent(candidate.image_id)}?noprune=1`);
      } catch {
        if (!(await retainedByDocker(candidate))) failed = true;
      }
    }
  }
  if (failed) throw new DockerMachineError("docker_failed");
}

import { DOCKER_LOCAL_IMAGE_LABELS as labels } from "../../core/src/docker-image.ts";
import type { DockerMachineCli } from "../../core/src/docker-machine.ts";
import { validId } from "./daemon.ts";

const repository = "ghcr.io/the-vibe-company/armada-sandbox";
const imageId = /^sha256:[a-f0-9]{64}$/;
type Image = {
  Id: string;
  Created: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Parent?: string;
  environment?: boolean;
  Config?: { Labels?: Record<string, string> };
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
        !image.environment &&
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

export async function cleanupOfficialImages(cli: DockerMachineCli): Promise<void> {
  const run = async (args: string[]) => {
    const result = await cli.run(args);
    if (result.exitCode !== 0) throw Error("Image retention inventory unavailable");
    return result.stdout.trim();
  };
  const ids = (await run(["image", "ls", "--all", "--quiet", "--no-trunc"])).split("\n").filter(Boolean);
  if (!ids.length) return;
  if (ids.some((id) => !imageId.test(id))) throw Error("Invalid image inventory");
  async function inspect(kind: "image" | "container", format: string, ids: string[]) {
    const rows: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      const lines = (await run([kind, "inspect", "--format", format, ...chunk])).split("\n");
      if (lines.length !== chunk.length) throw Error("Incomplete image retention inventory");
      rows.push(...lines);
    }
    return rows;
  }
  const format =
    '{{json (index . "Id")}}\t{{json (index . "Created")}}\t{{json (index . "RepoTags")}}\t{{json (index . "RepoDigests")}}\t{{json (index . "Parent")}}\t' +
    '{{$protected := false}}{{with index . "Config"}}{{range $key, $_ := index . "Labels"}}{{if eq (printf "%.23s" $key) "dev.armada.environment."}}{{$protected = true}}{{end}}{{end}}{{end}}{{$protected}}';
  const images = (await inspect("image", format, [...new Set(ids)])).map((line) => {
    const [id, created, tags, digests, parent, labels] = line.split("\t");
    if (labels !== "true" && labels !== "false") throw Error("Invalid image labels");
    const [Id, Created, RepoTags, RepoDigests, Parent] = [id, created, tags, digests, parent].map((part) =>
      JSON.parse(part ?? ""),
    );
    return { Id, Created, RepoTags, RepoDigests, Parent, environment: labels === "true" } satisfies Image;
  });
  const containers = (await run(["container", "ls", "--all", "--quiet", "--no-trunc"])).split("\n").filter(Boolean);
  if (containers.some((id) => !/^[a-f0-9]{64}$/.test(id))) throw Error("Invalid container inventory");
  const used = await inspect("container", "{{.Image}}", containers);
  if (used.some((id) => !imageId.test(id))) throw Error("Invalid container image inventory");
  const candidate = supersededOfficialImages(images, used)[0];
  if (candidate) await run(["image", "rm", candidate]);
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

export async function cleanupSnapshotImages(
  cli: DockerMachineCli,
  installationId: string,
  hostId: string,
  authorize: (candidates: SnapshotImage[]) => Promise<ReadonlySet<string>>,
  stopping = () => false,
) {
  if (!validId(installationId) || !validId(hostId)) throw Error("Invalid snapshot installation");
  const prefix = `armada-snapshot-${installationId}-`;
  const inventory = await cli.run(["image", "ls", "--filter", `reference=${prefix}*`, "--format", "{{.Repository}}"]);
  if (inventory.exitCode !== 0) throw Error("Snapshot image inventory unavailable");
  const repositories = [...new Set(inventory.stdout.trim().split("\n"))].filter(
    (repo) => repo.startsWith(prefix) && validId(repo.slice(prefix.length)),
  );
  const format = [
    "{{json .Id}}",
    "{{json .RepoTags}}",
    "{{json .RepoDigests}}",
    ...[labels.installation, labels.host, labels.snapshot, labels.generation].map(
      (label) => `{{json (index .Config.Labels "${label}")}}`,
    ),
  ].join(",");
  async function inspectSnapshot(repo: string) {
    const tag = `${repo}:latest`;
    const inspected = await cli.run(["image", "inspect", "--format", format, tag]);
    if (inspected.exitCode !== 0) return;
    const [digest, tags, digests, installation, host, id, generation]: unknown[] = JSON.parse(`[${inspected.stdout}]`);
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
  for (let offset = 0; offset < repositories.length; offset += 50) {
    const candidates: SnapshotImage[] = [];
    for (const repo of repositories.slice(offset, offset + 50)) {
      if (stopping()) return;
      const candidate = await inspectSnapshot(repo);
      if (candidate) candidates.push(candidate);
    }
    if (!candidates.length) continue;
    const approved = await authorize(candidates);
    for (const candidate of candidates) {
      if (stopping()) return;
      if (!approved.has(candidate.id)) continue;
      const current = await inspectSnapshot(prefix + candidate.id);
      // WARNING: Removing by tag or with force bypasses Docker's in-use and additional tag protections.
      if (!stopping() && current?.image_id === candidate.image_id)
        await cli.run(["image", "rm", "--no-prune", candidate.image_id]);
    }
  }
}

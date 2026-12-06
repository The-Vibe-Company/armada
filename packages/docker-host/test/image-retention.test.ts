import { expect, test } from "bun:test";
import {
  cleanupOfficialImages,
  cleanupSnapshotBuilders,
  cleanupSnapshotImages,
  supersededOfficialImages,
} from "../src/image-retention.ts";

const id = (n: number) => `sha256:${String(n).padStart(64, "0")}`;
const image = (n: number) => ({
  Id: id(n),
  Created: `2026-11-${String(n).padStart(2, "0")}T00:00:00Z`,
  RepoDigests: [`ghcr.io/the-vibe-company/armada-sandbox@${id(n)}`],
});
test("keeps two newest official generations and all container, snapshot and foreign references", () => {
  const images = [
    image(1),
    image(2),
    image(3),
    image(4),
    image(5),
    image(6),
    { ...image(7), RepoDigests: ["foreign@digest"] },
    { ...image(8), Config: { Labels: { "dev.armada.environment.snapshot": "snapshot" } }, Parent: id(2) },
  ];
  expect(supersededOfficialImages(images, [id(1)])).toEqual([id(4), id(3)]);
  expect(supersededOfficialImages([image(1), image(2)], [])).toEqual([]);
});

test("foreign tags and missing registry provenance never authorize image deletion", () => {
  expect(
    supersededOfficialImages(
      [{ ...image(1), RepoTags: ["someone/important:latest"] }, { ...image(2), RepoDigests: [] }, image(3), image(4)],
      [],
    ),
  ).toEqual([]);
});

test("large image and container inventories use compact inspections in batches of 50", async () => {
  const images = Array.from({ length: 501 }, (_, index) => ({
    ...image(index + 1),
    Created: new Date(index * 1000).toISOString(),
  }));
  const removed: string[] = [];
  const batches: Record<string, number[]> = { image: [], container: [] };
  await cleanupOfficialImages({
    async run(args) {
      const [kind, operation, flag, format, ...ids] = args;
      let stdout = "";
      if (operation === "ls") stdout = images.map(({ Id }) => (kind === "image" ? Id : Id.slice(7))).join("\n");
      if (operation === "inspect") {
        expect(flag).toBe("--format");
        expect(format).not.toContain("{{json .}}");
        if (kind === "image") expect(format).toContain('index . "Parent"');
        batches[kind!]!.push(ids.length);
        stdout = ids
          .map((key) => {
            if (kind === "container") return key.endsWith("001") ? id(2) : id(1);
            const row = images.find(({ Id }) => Id === key)!;
            return (
              [row.Id, row.Created, [], row.RepoDigests, ""].map((value) => JSON.stringify(value)).join("\t") +
              "\tfalse"
            );
          })
          .join("\n");
        expect(Buffer.byteLength(stdout)).toBeLessThan(1024 * 1024);
      }
      if (operation === "rm") removed.push(flag!);
      return { exitCode: 0, stdout };
    },
  });
  expect(batches.image).toEqual([...Array(10).fill(50), 1]);
  expect(batches.container).toEqual(batches.image);
  expect(removed).toEqual([id(499)]);
});

test("startup reaps only the installation's precisely named builder container", async () => {
  const installation = "11111111-1111-1111-1111-111111111111";
  const name = `buildx_buildkit_armada-builder-${installation}-0123456789ab0`;
  const owned = "a".repeat(64);
  const lookalike = "d".repeat(64);
  const otherContext = `buildx_buildkit_armada-builder-${installation}-0123456789ac0`;
  const removed: string[][] = [];
  await cleanupSnapshotBuilders(
    {
      async run(args) {
        if (args[1] === "rm") removed.push([...args]);
        if (args[1] === "inspect")
          return { exitCode: 0, stdout: args.at(-1) === owned ? `true ${name}_state` : "false other" };
        return {
          exitCode: 0,
          stdout: `${owned} ${name}\n${"b".repeat(64)} foreign-${name}\n${"c".repeat(64)} ${name}-other\n${lookalike} ${otherContext}`,
        };
      },
    },
    installation,
  );
  expect(removed).toEqual([["container", "rm", "--force", owned]]);
});

test("snapshot collection removes only authorized installation images by ID without force", async () => {
  const uuid = (n: number) => `11111111-1111-1111-1111-${String(n).padStart(12, "0")}`;
  const repos = [3, 4, 5, 6, 7].map((n) => `armada-snapshot-${uuid(1)}-${uuid(n)}`);
  const removed: string[][] = [];
  let authorized = false;
  await cleanupSnapshotImages(
    {
      async run(args) {
        if (args[1] === "ls") return { exitCode: 0, stdout: repos.join("\n") };
        if (args[1] === "rm") {
          removed.push([...args]);
          return { exitCode: 1, stdout: "" };
        }
        const tag = args.at(-1)!;
        const n = repos.indexOf(tag.replace(":latest", "")) + 3;
        return {
          exitCode: 0,
          stdout: [
            id(n),
            n === 5 || (n === 7 && authorized) ? [tag, "keep:latest"] : [tag],
            n === 4 ? [`${repos[n - 3]}@${id(n)}`] : [],
            uuid(1),
            n === 6 ? uuid(9) : uuid(2),
            uuid(n),
            uuid(7),
          ]
            .map((value) => JSON.stringify(value))
            .join(","),
        };
      },
    },
    uuid(1),
    uuid(2),
    async (candidates) => {
      expect(candidates.map(({ id }) => id)).toEqual([uuid(3), uuid(4), uuid(7)]);
      authorized = true;
      return new Set([uuid(3), uuid(4), uuid(5), uuid(6), uuid(7)]);
    },
  );
  expect(removed).toEqual([3, 4].map((n) => ["image", "rm", "--no-prune", id(n)]));
});

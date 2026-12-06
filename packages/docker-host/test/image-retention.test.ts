import { expect, test } from "bun:test";
import { cleanupOfficialImages, cleanupSnapshotBuilders, supersededOfficialImages } from "../src/image-retention.ts";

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

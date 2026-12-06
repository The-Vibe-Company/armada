import { expect, test } from "bun:test";
import { createDockerEngineClient, DockerEngineError } from "../../core/src/docker-engine-client.ts";
import { DockerMachineError } from "../../core/src/docker-machine.ts";
import {
  cleanupOfficialImages,
  cleanupSnapshotBuilders,
  cleanupSnapshotImages,
  supersededOfficialImages,
} from "../src/image-retention.ts";

const id = (n: number) => `sha256:${String(n).padStart(64, "0")}`;
const uuid = (n: number) => `11111111-1111-1111-1111-${String(n).padStart(12, "0")}`;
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

test("official image GC reads the Engine inventory in one request and removes one superseded image", async () => {
  const images = Array.from({ length: 501 }, (_, index) => ({
    Id: id(index + 1),
    Created: index,
    ParentId: "",
    RepoTags: ["<none>:<none>"],
    RepoDigests: [`ghcr.io/the-vibe-company/armada-sandbox@${id(index + 1)}`],
    Labels: null,
  }));
  images[499]!.Labels = { "dev.armada.environment.snapshot": "snapshot" } as never;
  images[10]!.ParentId = id(497);
  images[495]!.RepoDigests.push("<none>@<none>");
  const requests: string[] = [];
  const engine = createDockerEngineClient("unix:///test.sock", {
    async fetch(url, init) {
      expect(init.unix).toBe("/test.sock");
      const path = new URL(url).pathname + new URL(url).search;
      requests.push(`${init.method ?? "GET"} ${path}`);
      if (path === "/images/json?all=1") return Response.json(images);
      if (path === "/containers/json?all=1")
        return Response.json([{ ImageID: id(1) }, { ImageID: id(498) }, { ImageID: id(2) }]);
      return new Response(null, { status: 200 });
    },
  });
  await cleanupOfficialImages(engine);
  expect(requests).toEqual([
    "GET /images/json?all=1",
    "GET /containers/json?all=1",
    `DELETE /images/${encodeURIComponent(id(496))}`,
  ]);
});

test("official image GC fails closed on malformed Engine inventory", async () => {
  const respond = (images: unknown, containers: unknown) => {
    const removed: string[] = [];
    const engine = createDockerEngineClient("unix:///test.sock", {
      async fetch(url, init) {
        if (init.method === "DELETE") removed.push(url);
        if (url.endsWith("/images/json?all=1")) return Response.json(images);
        if (url.endsWith("/containers/json?all=1")) return Response.json(containers);
        return new Response(null, { status: 500 });
      },
    });
    return { removed, run: () => cleanupOfficialImages(engine) };
  };
  const row = (n: number) => ({
    Id: id(n),
    Created: n,
    ParentId: "",
    RepoTags: [],
    RepoDigests: [`ghcr.io/the-vibe-company/armada-sandbox@${id(n)}`],
  });
  const rows = [row(1), row(2), row(3)];
  for (const [images, containers, message] of [
    [[{ ...row(1), Id: "bad" }, ...rows], [], "Invalid image inventory"],
    [[{ ...row(1), ParentId: "bad" }, ...rows], [], "Invalid image parent"],
    [[{ ...row(1), RepoTags: "tag" }, ...rows], [], "Invalid image references"],
    [rows, [{ ImageID: "" }], "Invalid container image inventory"],
    [rows, { message: "nope" }, "Invalid container inventory"],
  ] as const) {
    const gc = respond(images, containers);
    await expect(gc.run()).rejects.toThrow(message);
    expect(gc.removed).toEqual([]);
  }
  const engine = createDockerEngineClient("unix:///test.sock", {
    fetch: async () => new Response(null, { status: 500 }),
  });
  await expect(cleanupOfficialImages(engine)).rejects.toBeInstanceOf(DockerEngineError);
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
  const repos = [3, 4, 5, 6, 7].map((n) => `armada-snapshot-${uuid(1)}-${uuid(n)}`);
  const removed: string[][] = [];
  let authorized = false;
  await cleanupSnapshotImages(
    {
      async run(args) {
        if (args[1] === "ls") return { exitCode: 0, stdout: repos.join("\n") };
        if (args[1] === "rm") {
          removed.push([...args]);
          return { exitCode: 0, stdout: "" };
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

function fakeSnapshotDocker(numbers: number[]) {
  const repo = (n: number) => `armada-snapshot-${uuid(1)}-${uuid(n)}`;
  const images = new Map(numbers.map((n) => [id(n), `${repo(n)}:latest`]));
  const containers = new Map<string, string>();
  const failing = new Set<string>();
  const calls: string[][] = [];
  let beforeRemove = (_image: string) => {};
  const ok = (lines: string[]) => ({ exitCode: 0, stdout: lines.map((line) => `${line}\n`).join("") });
  const cli = {
    async run(args: readonly string[]) {
      calls.push([...args]);
      const target = args.at(-1)!;
      if (failing.has(args.slice(0, 2).join(" "))) return { exitCode: 1, stdout: "" };
      if (args[0] === "container") {
        if (target.startsWith("ancestor=")) {
          const image = target.slice("ancestor=".length);
          return ok([...containers].filter(([, used]) => used === image).map(([container]) => container));
        }
        return ok([...containers.values()]);
      }
      if (args[1] === "ls" && target === "{{.Repository}}")
        return ok([...images.values()].map((t) => t.split(":")[0]!));
      if (args[1] === "ls") return ok([...images].map(([image, tag]) => `${image} ${tag}`));
      if (args[1] === "rm") {
        beforeRemove(target);
        if (failing.has(target) || [...containers.values()].includes(target)) return { exitCode: 1, stdout: "" };
        images.delete(target);
        return ok([]);
      }
      const image = [...images].find(([, tag]) => tag === target)?.[0];
      if (!image) return { exitCode: 1, stdout: "" };
      const fields = [image, [target], null, uuid(1), uuid(2), uuid(Number(image.slice(-2))), uuid(7)];
      return { exitCode: 0, stdout: fields.map((field) => JSON.stringify(field)).join(",") };
    },
  };
  return {
    images,
    containers,
    failing,
    calls,
    onRemove: (hook: (image: string) => void) => {
      beforeRemove = hook;
    },
    removals: () => calls.filter(([, verb]) => verb === "rm").map((args) => args.at(-1)),
    sweep: () => cleanupSnapshotImages(cli, uuid(1), uuid(2), async (c) => new Set(c.map((image) => image.id))),
  };
}

test("snapshot collection reports persistent removal errors and reclaims in-use images once released", async () => {
  const docker = fakeSnapshotDocker([3, 4, 5, 6]);
  docker.containers.set("c".repeat(64), id(4));
  docker.failing.add(id(5));
  docker.onRemove((image) => {
    if (image === id(6)) docker.containers.set("d".repeat(64), id(6));
  });
  await expect(docker.sweep()).rejects.toThrow(new DockerMachineError("docker_failed"));
  expect(docker.removals()).toEqual([id(3), id(5), id(6)]);
  expect([...docker.images.keys()]).toEqual([id(4), id(5), id(6)]);
  expect(docker.calls.filter((args) => args.includes("--force") || (args[1] === "rm" && args[0] !== "image"))).toEqual(
    [],
  );

  docker.failing.delete(id(5));
  docker.containers.clear();
  docker.onRemove(() => {});
  docker.calls.length = 0;
  await docker.sweep();
  expect(docker.removals()).toEqual([id(4), id(5), id(6)]);
  expect(docker.images.size).toBe(0);
});

test("snapshot collection reports a failed removal whose retention cannot be proven", async () => {
  for (const query of ["container ls", "image ls"]) {
    const docker = fakeSnapshotDocker([3]);
    docker.failing.add(id(3));
    docker.onRemove(() => docker.failing.add(query));
    await expect(docker.sweep()).rejects.toBeInstanceOf(DockerMachineError);
  }
  const docker = fakeSnapshotDocker([3]);
  docker.failing.add("container ls");
  await expect(docker.sweep()).rejects.toThrow("Snapshot container inventory unavailable");
  expect(docker.removals()).toEqual([]);
});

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

type FakeImage = { tags: string[]; digests?: string[] | null; host?: string; snapshot?: string };

function fakeSnapshotEngine(numbers: number[]) {
  const repo = (n: number) => `armada-snapshot-${uuid(1)}-${uuid(n)}`;
  const images = new Map<string, FakeImage>(numbers.map((n) => [id(n), { tags: [`${repo(n)}:latest`] }]));
  const containers = new Map<string, string>([["e".repeat(64), id(99)]]);
  const stopped = new Set<string>(["e".repeat(64)]);
  const failing = new Set<string>();
  const requests: string[] = [];
  let beforeRemove = (_image: string) => {};
  const engine = createDockerEngineClient("unix:///test.sock", {
    async fetch(url, init) {
      const { pathname, searchParams } = new URL(url);
      const method = init.method ?? "GET";
      requests.push(`${method} ${decodeURIComponent(pathname)}${new URL(url).search}`);
      const [, kind, ref, action] = decodeURIComponent(pathname).split("/");
      const filters = JSON.parse(searchParams.get("filters") ?? "{}") as Record<string, string[]>;
      if (failing.has(`${method} ${kind}`)) return new Response(null, { status: 500 });
      if (kind === "containers")
        return Response.json(
          [...containers]
            .filter(([container]) => searchParams.get("all") === "1" || !stopped.has(container))
            .filter(([, image]) => !filters.ancestor || filters.ancestor.includes(image))
            .map(([Id, ImageID]) => ({ Id, ImageID })),
        );
      if (ref === "json") return Response.json([...images].map(([Id, image]) => ({ Id, RepoTags: image.tags })));
      const found = [...images].find(([image, { tags }]) => image === ref || tags.includes(ref!));
      if (method === "DELETE") {
        expect(searchParams.get("noprune")).toBe("1");
        expect(searchParams.has("force")).toBe(false);
        beforeRemove(ref!);
        if (failing.has(ref!) || [...containers.values()].includes(ref!)) return new Response(null, { status: 409 });
        if (!images.delete(ref!)) return new Response(null, { status: 404 });
        return Response.json([{ Deleted: ref }]);
      }
      if (!found || action !== "json") return new Response(null, { status: 404 });
      const [image, { tags, digests = null, host = uuid(2), snapshot }] = found;
      return Response.json({
        Id: image,
        RepoTags: tags,
        RepoDigests: digests,
        Config: {
          Labels: {
            "dev.armada.environment.installation": uuid(1),
            "dev.armada.environment.host": host,
            "dev.armada.environment.snapshot": snapshot ?? uuid(Number(image.slice(-2))),
            "dev.armada.environment.generation": uuid(7),
          },
        },
      });
    },
  });
  return {
    repo,
    images,
    containers,
    stopped,
    failing,
    requests,
    onRemove: (hook: (image: string) => void) => {
      beforeRemove = hook;
    },
    removals: () => requests.filter((r) => r.startsWith("DELETE ")).map((r) => r.slice(15, -10)),
    sweep: (authorize = async (c: { id: string }[]) => new Set(c.map((image) => image.id))) =>
      cleanupSnapshotImages(engine, uuid(1), uuid(2), authorize),
  };
}

test("snapshot collection removes only authorized installation images by ID on a populated host", async () => {
  const docker = fakeSnapshotEngine([3, 4, 5, 6, 7, 8]);
  docker.images.get(id(4))!.digests = [`${docker.repo(4)}@${id(4)}`];
  docker.images.get(id(5))!.tags.push("keep:latest");
  docker.images.get(id(6))!.host = uuid(9);
  docker.images.get(id(8))!.digests = ["foreign@sha256:x"];
  docker.images.set(id(9), { tags: [`${docker.repo(10)}:latest`] });
  docker.images.set(id(11), { tags: ["armada-snapshot-other:latest"] });
  let authorized = false;
  docker.onRemove((image) => {
    if (image === id(3)) docker.images.get(id(7))!.tags.push("keep:latest");
  });
  await docker.sweep(async (candidates) => {
    expect(candidates.map(({ id }) => id)).toEqual([uuid(3), uuid(4), uuid(7)]);
    authorized = true;
    return new Set([uuid(3), uuid(4), uuid(5), uuid(6), uuid(7)]);
  });
  expect(authorized).toBe(true);
  expect(docker.removals()).toEqual([id(3), id(4)]);
  expect(docker.requests[0]).toBe(
    `GET /images/json?filters=${encodeURIComponent(JSON.stringify({ reference: [`armada-snapshot-${uuid(1)}-*`] }))}`,
  );
  expect(docker.requests).toContain("GET /containers/json?all=1");
});

test("snapshot collection protects images of running or stopped containers until released", async () => {
  const docker = fakeSnapshotEngine([3, 4, 5]);
  docker.containers.set("c".repeat(64), id(4));
  docker.onRemove((image) => {
    if (image === id(5)) {
      docker.containers.set("d".repeat(64), id(5));
      docker.stopped.add("d".repeat(64));
    }
  });
  await docker.sweep();
  expect(docker.removals()).toEqual([id(3), id(5)]);
  expect([...docker.images.keys()]).toEqual([id(4), id(5)]);

  docker.containers.clear();
  docker.onRemove(() => {});
  docker.requests.length = 0;
  await docker.sweep();
  expect(docker.removals()).toEqual([id(4), id(5)]);
  expect(docker.images.size).toBe(0);
});

test("snapshot collection reports persistent Engine removal errors", async () => {
  const docker = fakeSnapshotEngine([3, 4]);
  docker.failing.add(id(3));
  await expect(docker.sweep()).rejects.toThrow(new DockerMachineError("docker_failed"));
  expect(docker.removals()).toEqual([id(3), id(4)]);
  expect([...docker.images.keys()]).toEqual([id(3)]);

  for (const query of ["GET containers", "GET images"]) {
    const unproven = fakeSnapshotEngine([3]);
    unproven.failing.add(id(3));
    unproven.onRemove(() => unproven.failing.add(query));
    await expect(unproven.sweep()).rejects.toBeInstanceOf(DockerMachineError);
  }
  const blind = fakeSnapshotEngine([3]);
  blind.failing.add("GET containers");
  await expect(blind.sweep()).rejects.toBeInstanceOf(DockerEngineError);
  expect(blind.removals()).toEqual([]);
});

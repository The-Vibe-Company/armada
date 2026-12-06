import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_ARTIFACT } from "../../agent-runtime/src/antigravity-artifact.ts";
import { readSharedArtifact } from "../../agent-runtime/src/artifact-cache.ts";
import { prepareOpenCode } from "../../agent-runtime/src/opencode-install.ts";
import {
  createRuntimeArtifactRoute,
  createRuntimeArtifactSetRoute,
  runtimeArtifactSet,
} from "../../mcp-server/src/runtime-artifacts.ts";
import {
  publishSharedArtifact,
  sharedArtifactDirectory,
  sharedArtifactWarmer,
  warmCachedRuntimeArtifacts,
} from "../src/artifact-cache.ts";
import { dockerRuntimeStarter } from "../src/runtime-install.ts";

const sha = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const codex = new TextEncoder().encode("codex archive fixture");
const claude = new TextEncoder().encode("claude archive fixture");
const claudeNext = new TextEncoder().encode("claude archive fixture, next build");
const runtime = "a".repeat(64);
const pin = (bytes: Uint8Array) => ({ sha256: sha(bytes), bytes: bytes.byteLength });

async function fixture(
  initial: unknown,
  status = 200,
  antigravityPins: NonNullable<Parameters<typeof sharedArtifactWarmer>[0]["antigravityPins"]> = [],
) {
  let set = initial;
  const root = await mkdtemp(join(tmpdir(), "armada-host-shared-"));
  const shared = (await sharedArtifactDirectory(root))!;
  const sharedDir = shared.dir;
  const privateDir = join(root, "private");
  await mkdir(privateDir, { mode: 0o700 });
  const urls: string[] = [];
  const bodies = new Map([
    [sha(codex), codex],
    [sha(claude), claude],
    [sha(claudeNext), claudeNext],
  ]);
  const request = (async (url: string | URL | Request, options?: RequestInit) => {
    urls.push(String(url));
    expect(options?.redirect).toBe("error");
    expect(options?.credentials).toBe("omit");
    const path = new URL(String(url)).pathname;
    if (path.startsWith("/api/runtime/artifact-sets/")) return Response.json(set, { status });
    const body = bodies.get(path.slice("/api/runtime/artifacts/".length));
    return body ? new Response(body) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const serverUrl = "https://armada.example";
  const mounts = { rows: new Map<string, string>(), exitCode: 0 };
  const restartWarmer = (pins = antigravityPins) =>
    sharedArtifactWarmer({ serverUrl, privateDir, sharedDir, antigravityPins: pins }, request, {
      async run(argv) {
        if (argv[1] === "inspect") {
          expect(argv[3]).toBe("{{.Id}} {{.State.StartedAt}}");
          return {
            exitCode: mounts.exitCode,
            stdout: argv
              .slice(4)
              .map((id) => mounts.rows.get(id))
              .join("\n"),
          };
        }
        expect(argv).toContain("--all");
        expect(argv).toContain(`volume=${sharedDir}`);
        return { exitCode: mounts.exitCode, stdout: [...mounts.rows.keys()].join("\n") };
      },
    });
  return {
    root,
    shared,
    sharedDir,
    privateDir,
    urls,
    warm: restartWarmer(),
    restartWarmer,
    mounts,
    request,
    serverUrl,
    bodies,
    serve: (next: unknown) => {
      set = next;
    },
  };
}

test("the host publishes the deployment's verified artifacts read-only by digest and prunes stale ones", async () => {
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [pin(codex), pin(claude)] });
  try {
    expect((await lstat(f.sharedDir)).mode & 0o777).toBe(0o755);
    await writeFile(join(f.sharedDir, "f".repeat(64)), "previous deployment");
    await Promise.all([f.warm(runtime), f.warm(runtime)]);
    expect((await readdir(f.sharedDir)).sort()).toEqual([sha(codex), sha(claude)].sort());
    for (const bytes of [codex, claude]) {
      const target = join(f.sharedDir, sha(bytes));
      expect(new Uint8Array(await readFile(target))).toEqual(bytes);
      expect((await lstat(target)).mode & 0o777).toBe(0o444);
      expect((await lstat(target)).ino).toBe((await lstat(join(f.privateDir, sha(bytes)))).ino);
    }
    expect(f.urls.filter((url) => url.includes("/artifacts/"))).toHaveLength(2);
    await rm(f.sharedDir, { recursive: true });
    expect(await f.shared.ensure()).toBe(true);
    await f.warm(runtime);
    expect((await readdir(f.sharedDir)).sort()).toEqual([sha(codex), sha(claude)].sort());
    f.serve({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [pin(codex), pin(claudeNext)] });
    await f.warm(runtime);
    expect((await readdir(f.sharedDir)).sort()).toEqual([sha(codex), sha(claude), sha(claudeNext)].sort());
    f.serve({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [pin(claudeNext)] });
    await f.warm(runtime);
    expect((await readdir(f.sharedDir)).sort()).toEqual([sha(codex), sha(claudeNext)].sort());
    expect(f.urls.filter((url) => url.includes("/artifacts/"))).toHaveLength(3);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("three deployments reclaim shared executable bytes after Docker releases the last old mount", async () => {
  const releases = await Promise.all(
    [codex, claude, claudeNext].map(async (bytes, index) => {
      const runtime = new TextEncoder().encode(`compiled runtime ${index}`);
      const archive = await new Bun.Archive({ antigravity: bytes }).bytes();
      const tool = { url: "https://public.example/antigravity.tar.gz", archive: pin(archive), executable: pin(bytes) };
      return { runtime, archive, tool };
    }),
  );
  const f = await fixture(
    {},
    200,
    releases.map(({ tool }) => tool),
  );
  const sandbox = {
    sandboxId: "11111111-1111-1111-1111-111111111111",
    generation: "22222222-2222-2222-2222-222222222222",
    image: `debian@sha256:${"a".repeat(64)}`,
    ttlSeconds: 3600,
  };
  const cacheDir = join(f.root, "runtime-cache");
  let warm = f.warm;
  const start = dockerRuntimeStarter(
    {
      async prepareSharedRuntime(_target, publish) {
        await publish(f.sharedDir);
        return true;
      },
      async bootstrap() {},
      async installRuntime() {
        throw Error("unexpected runtime copy");
      },
    },
    {
      serverUrl: f.serverUrl,
      cacheDir,
      warmSharedArtifacts: f.warm,
    },
    f.request,
  );
  async function expectExecutables(index: number, present: boolean) {
    const { runtime, tool } = releases[index]!;
    for (const root of [f.sharedDir, cacheDir]) expect(await Bun.file(join(root, sha(runtime))).exists()).toBe(present);
    expect(await Bun.file(join(f.sharedDir, tool.executable.sha256)).exists()).toBe(present);
  }
  try {
    const container = "1".repeat(64);
    f.mounts.rows.set(container, `${container} 2026-12-01T01:00:00.000000001Z`);
    for (const [index, release] of releases.entries()) {
      const artifact = pin(release.runtime);
      f.serve({ runtime: artifact, artifacts: [release.tool.archive] });
      f.bodies.set(artifact.sha256, release.runtime);
      f.bodies.set(release.tool.archive.sha256, release.archive);
      if (index === 0) {
        await start(sandbox, { artifact, serverUrl: f.serverUrl, enrolmentToken: "armada_enrol_" + "b".repeat(64) });
        expect(await warm(artifact.sha256)).toBe(true);
      } else {
        const file = join(cacheDir, artifact.sha256);
        await writeFile(file, release.runtime, { mode: 0o555 });
        await publishSharedArtifact(file, f.sharedDir, artifact.sha256);
        expect(await warm(artifact.sha256)).toBe(true);
      }
      warm = f.restartWarmer();
    }
    await expectExecutables(0, true);
    await expectExecutables(1, true);
    await expectExecutables(2, true);
    const current = sha(releases[2]!.runtime);
    warm = f.restartWarmer([releases[0]!.tool]);
    expect(await warm(current)).toBe(true);
    await expectExecutables(1, true);
    await expectExecutables(2, true);
    f.mounts.rows.clear();
    f.mounts.exitCode = 1;
    expect(await warm(current)).toBe(true);
    await expectExecutables(0, true);
    f.mounts.exitCode = 0;
    f.mounts.rows.set(container, `${container} 2026-12-01T02:00:00.000000001Z`);
    expect(await warm(current)).toBe(true);
    await expectExecutables(0, true);
    f.mounts.rows.clear();
    expect(await warm(current)).toBe(true);
    await expectExecutables(0, false);
    await expectExecutables(1, true);
    await expectExecutables(2, true);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("the first warm on an upgraded host retains legacy executables until the next deployment", async () => {
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [] });
  const cacheDir = join(f.root, "runtime-cache");
  const sharedTool = join(f.sharedDir, sha(codex));
  const sharedRuntime = join(f.sharedDir, sha(claude));
  const privateRuntime = join(cacheDir, sha(claude));
  try {
    await mkdir(cacheDir, { mode: 0o700 });
    await writeFile(sharedTool, codex, { mode: 0o555 });
    await writeFile(privateRuntime, claude, { mode: 0o555 });
    await publishSharedArtifact(privateRuntime, f.sharedDir, sha(claude));
    expect(await f.warm(runtime)).toBe(true);
    expect(await f.restartWarmer()(runtime)).toBe(true);
    for (const path of [sharedTool, sharedRuntime, privateRuntime]) expect(await Bun.file(path).exists()).toBe(true);
    const next = "b".repeat(64);
    f.serve({ runtime: { sha256: next, bytes: 1 }, artifacts: [] });
    expect(await f.warm(next)).toBe(true);
    for (const path of [sharedTool, sharedRuntime, privateRuntime]) expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a prune preserves private and shared runtime paths during a concurrent bootstrap", async () => {
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [] });
  const old = "b".repeat(64);
  const cacheDir = join(f.root, "runtime-cache");
  const sharedPath = join(f.sharedDir, old);
  const privatePath = join(cacheDir, old);
  const bootstrapEntered = Promise.withResolvers<void>();
  const finishBootstrap = Promise.withResolvers<void>();
  try {
    expect(await f.warm(runtime)).toBe(true);
    await mkdir(cacheDir, { mode: 0o700 });
    await writeFile(privatePath, codex, { mode: 0o555 });
    await publishSharedArtifact(privatePath, f.sharedDir, old);
    const bootstrap = f.warm.usingRuntime(old, async () => {
      bootstrapEntered.resolve();
      await finishBootstrap.promise;
    });
    await bootstrapEntered.promise;
    try {
      expect(await f.warm(runtime)).toBe(true);
      expect(await Bun.file(sharedPath).exists()).toBe(true);
      expect(await Bun.file(privatePath).exists()).toBe(true);
    } finally {
      finishBootstrap.resolve();
      await bootstrap;
    }
    expect(await f.warm(runtime)).toBe(true);
    expect(await Bun.file(sharedPath).exists()).toBe(false);
    expect(await Bun.file(privatePath).exists()).toBe(false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("warming across host pin changes preserves an existing verified executable's mode", async () => {
  const artifact = pin(codex);
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [artifact] });
  try {
    const privatePath = join(f.privateDir, artifact.sha256);
    const sharedPath = join(f.sharedDir, artifact.sha256);
    await writeFile(privatePath, codex, { mode: 0o555 });
    await publishSharedArtifact(privatePath, f.sharedDir, artifact.sha256);
    expect(await f.warm(runtime)).toBe(true);
    expect((await lstat(sharedPath)).mode & 0o777).toBe(0o555);
    expect(await readFile(sharedPath)).toEqual(Buffer.from(codex));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("shared artifact lookup uses a verified image hit after a corrupt host entry", async () => {
  const f = await fixture({});
  try {
    const artifact = pin(codex);
    await writeFile(join(f.sharedDir, artifact.sha256), codex);
    expect(await readSharedArtifact(f.sharedDir, artifact, f.root)).toEqual(Buffer.from(codex));
    await writeFile(join(f.sharedDir, artifact.sha256), new Uint8Array(codex.length));
    await writeFile(join(f.root, artifact.sha256), codex);
    expect(await readSharedArtifact(f.sharedDir, artifact, f.root)).toEqual(Buffer.from(codex));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each(["exec", "noexec", "0444", "writable mount"] as const)(
  "OpenCode selects the correct verified executable from a %s cache",
  async (mode) => {
    const f = await fixture({});
    const artifact = pin(codex);
    const shared = join(f.sharedDir, artifact.sha256);
    const mountOptions = mode === "writable mount" ? "rw" : mode === "noexec" ? "ro,noexec" : "ro";
    const mountInfo = join(f.root, "mountinfo");
    try {
      await writeFile(mountInfo, `44 23 8:1 / ${f.sharedDir} ${mountOptions} - ext4 /dev/example rw\n`);
      await writeFile(shared, codex, { mode: mode === "0444" ? 0o444 : 0o555 });
      const cacheDir = join(f.root, "opencode");
      const path = await prepareOpenCode({
        serverUrl: "https://armada.example",
        candidate: join(f.root, "candidate"),
        sharedDir: f.sharedDir,
        cacheDir,
        fetcher: async () => {
          throw Error("unexpected download");
        },
        pin: artifact,
        mountInfo,
      });
      expect(path).toBe(mode === "exec" ? shared : join(cacheDir, artifact.sha256));
      expect(new Uint8Array(await readFile(path))).toEqual(codex);
      expect(await Bun.file(join(cacheDir, artifact.sha256)).exists()).toBe(mode !== "exec");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test.each(["x64", "arm64"] as const)(
  "the deployed %s set exposes Antigravity through the existing route",
  async (architecture) => {
    const f = await fixture({});
    try {
      const pin = ANTIGRAVITY_ARTIFACT[architecture];
      const manifest = { architecture, runtime: { sha256: runtime, bytes: 1 }, harnesses: {} };
      const set = await createRuntimeArtifactSetRoute(manifest)(
        new Request(`https://armada.example/api/runtime/artifact-sets/${runtime}`),
      );
      expect(await set?.json()).toEqual({ runtime: manifest.runtime, artifacts: [pin.archive] });
      expect(runtimeArtifactSet(manifest)?.artifacts).toEqual([]);
      const fetcher = (async (url: string, options: RequestInit) => {
        expect(url).toBe(pin.url);
        expect(options.redirect).toBe("error");
        expect(options.credentials).toBe("omit");
        return new Response("stream fixture", { headers: { "content-length": String(pin.archive.bytes) } });
      }) as typeof fetch;
      const download = createRuntimeArtifactRoute(f.root, undefined, fetcher);
      const url = `https://armada.example/api/runtime/artifacts/${pin.archive.sha256}`;
      const head = await download(new Request(url, { method: "HEAD" }));
      expect(head?.headers.get("content-length")).toBe(String(pin.archive.bytes));
      expect(await (await download(new Request(url)))?.text()).toBe("stream fixture");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test.each([true, false])("Antigravity warming verifies the extracted digest (valid: %s)", async (valid) => {
  const archive = await new Bun.Archive({ antigravity: codex }).bytes();
  const artifact = {
    url: "https://public.example/antigravity.tar.gz",
    archive: pin(archive),
    executable: { ...pin(codex), sha256: sha(valid ? codex : claude) },
  };
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [artifact.archive] }, 200, [artifact]);
  try {
    f.bodies.set(artifact.archive.sha256, archive);
    await mkdir(join(f.privateDir, ".antigravity"));
    const target = join(f.sharedDir, artifact.executable.sha256);
    await writeFile(target, new Uint8Array(artifact.executable.bytes), { mode: 0o555 });
    expect(await f.warm(runtime)).toBe(valid);
    expect(new Uint8Array(await readFile(target))).toEqual(valid ? codex : new Uint8Array(artifact.executable.bytes));
    expect((await lstat(target)).mode & 0o777).toBe(0o555);
    if (valid) expect((await readdir(f.privateDir)).sort()).toEqual([".retention.json", artifact.archive.sha256]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an old server, a foreign set or wrong bytes publish nothing and never reject", async () => {
  for (const [set, status] of [
    [{}, 404],
    [{ runtime: { sha256: "b".repeat(64), bytes: 1 }, artifacts: [pin(codex)] }, 200],
    [{ runtime: { sha256: runtime, bytes: 1 }, artifacts: [pin(codex)], extra: true }, 200],
    [{ runtime: { sha256: runtime, bytes: 1 }, artifacts: [{ ...pin(codex), bytes: codex.byteLength + 1 }] }, 200],
  ] as const) {
    const f = await fixture(set, status);
    try {
      await f.warm(runtime);
      expect(await readdir(f.sharedDir)).toEqual([]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("startup warming checks newest cached runtime first, ignores links and stops once warmed", async () => {
  const f = await fixture({ runtime: { sha256: runtime, bytes: 1 }, artifacts: [pin(codex)] });
  try {
    const runtimeCacheDir = join(f.root, "runtime-cache");
    await warmCachedRuntimeArtifacts(runtimeCacheDir, f.warm);
    expect(f.urls).toEqual([]);
    await mkdir(runtimeCacheDir, { mode: 0o700 });
    const older = "c".repeat(64);
    const linked = "d".repeat(64);
    await writeFile(join(runtimeCacheDir, older), "old runtime");
    await writeFile(join(runtimeCacheDir, runtime), "active runtime");
    await writeFile(join(runtimeCacheDir, `.${runtime}.tmp`), "partial");
    await symlink(join(runtimeCacheDir, runtime), join(runtimeCacheDir, linked));
    await utimes(join(runtimeCacheDir, older), 1000, 1000);
    await utimes(join(runtimeCacheDir, runtime), 2000, 2000);
    await warmCachedRuntimeArtifacts(runtimeCacheDir, f.warm);
    expect(f.urls).toEqual([
      `https://armada.example/api/runtime/artifact-sets/${runtime}`,
      `https://armada.example/api/runtime/artifacts/${sha(codex)}`,
    ]);
    expect(await readdir(f.sharedDir)).toEqual([sha(codex)]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

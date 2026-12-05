import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DockerHostJob } from "../src/docker-host-job.ts";
import { createDockerMachineExecutor } from "../src/docker-machine.ts";
import { encodeDockerSnapshotTokens, parseDockerSnapshotTokens } from "../src/docker-snapshot-build.ts";
import { SNAPSHOT_BASELINE_VERSION } from "../src/snapshot-baseline.ts";

test("snapshot builds mount credentials privately, publish automatic ownership labels and recover without rebuilding", async () => {
  const installationId = "11111111-1111-1111-1111-111111111111",
    hostId = "22222222-2222-4222-8222-222222222222",
    id = "33333333-3333-4333-8333-333333333333";
  const token = `ghs_${"a".repeat(40)}`;
  const job: Extract<DockerHostJob, { operation: "buildSnapshot" }> = {
    requestId: id,
    operation: "buildSnapshot",
    request: {
      sandboxId: id,
      generation: id,
      image: `ghcr.io/the-vibe-company/armada-sandbox@sha256:${"a".repeat(64)}`,
      ttlSeconds: 3600,
      expiresAt: 61000,
    },
    build: {
      armadaVersion: "2.28.0",
      id,
      ownerId: id,
      visibility: "private",
      token,
      config: {
        repos: [{ url: "https://github.com/example/project.git", branch: "main", dir: "project" }],
        init: ["exit 0", "printf built > /home/user/proof"],
      },
    },
  };
  const images = new Map<string, { Id: string; Config: { Labels: Record<string, string> } }>();
  let proofFailure: unknown;
  let failureOutput: string | undefined;
  const commands: (readonly string[])[] = [];
  let builds = 0,
    directory = "";
  const executor = createDockerMachineExecutor({
    installationId,
    hostId,
    now: () => 1000,
    limits: () => ({ cpus: 1, memoryBytes: 1024 ** 3, pids: 4096 }),
    cli: {
      async run(argv, stdin, timeout) {
        commands.push(argv);
        if (argv[0] === "image" && argv[1] === "ls")
          return { exitCode: 0, stdout: [...images.values()].map((image) => image.Id).join("\n") };
        if (argv[0] === "image" && argv[1] === "inspect")
          return { exitCode: images.has(argv[2]!) ? 0 : 1, stdout: JSON.stringify([images.get(argv[2]!)]) };
        if (argv[0] === "buildx" || (argv[0] === "container" && argv[1] === "update"))
          return { exitCode: 0, stdout: "" };
        if (argv[0] !== "build") throw Error("Unexpected Docker operation");
        builds++;
        if (failureOutput) return { exitCode: 1, stdout: "", stderr: failureOutput };
        try {
          directory = argv.at(-1)!;
          expect(stdin).toBeUndefined();
          expect(argv.join(" ")).not.toContain(token);
          expect(timeout).toEqual({ timeoutMs: 60000, githubBuildToken: token });
          expect(argv).toContain("--load");
          expect(argv).toContain("--builder");
          expect(argv).toContain("id=github,type=env,env=ARMADA_SNAPSHOT_GITHUB_TOKEN");
          expect((await lstat(directory)).mode & 0o777).toBe(0o700);
          for (const path of [
            "Dockerfile",
            "public/checkout.sh",
            "public/init-0.sh",
            "public/init-1.sh",
            "public/scan.sh",
            "public/receipt.json",
          ]) {
            expect((await lstat(join(directory, path))).mode & 0o777).toBe(0o600);
            expect(await readFile(join(directory, path), "utf8")).not.toContain(token);
          }
          const dockerfile = await readFile(join(directory, "Dockerfile"), "utf8");
          expect(dockerfile).toContain(`FROM ghcr.io/the-vibe-company/armada-sandbox@sha256:${"a".repeat(64)}\n`);
          expect(dockerfile).toContain("uid=0,gid=0,mode=0400");
          const lines = dockerfile.trimEnd().split("\n");
          expect(lines.find((line) => line.startsWith("RUN set -eu"))).toContain("python3-pip");
          expect(lines.at(-2)).toBe("USER 1000:1000");
          const verification = lines.at(-1)!;
          expect(verification).toStartWith("RUN ");
          const result = Bun.spawnSync(["/bin/sh", "-c", verification.slice(4)], { env: { PATH: "" } });
          expect(result.exitCode).toBe(1);
          expect(result.stderr.toString().trim()).toBe(`ARMADA_BASELINE_${SNAPSHOT_BASELINE_VERSION}_FAILED python3`);
          // A snapshot materializes only the selected head; the unchanged scan still checks every fetched object.
          expect(await readFile(join(directory, "public/checkout.sh"), "utf8")).toContain(
            "git clone --depth=1 --branch 'main' --single-branch https://github.com/example/project.git /home/user/project",
          );
          expect(dockerfile).toContain("python3 /opt/armada-build/supervise.py /opt/armada-build/init-0.sh");
          expect(dockerfile).not.toContain("exit 0");
          expect(dockerfile.indexOf("/opt/armada-build/init-0.sh")).toBeLessThan(
            dockerfile.indexOf("/opt/armada-build/init-1.sh"),
          );
          expect(JSON.parse(await readFile(join(directory, "public/receipt.json"), "utf8"))).toMatchObject({
            id,
            hostId,
            initSteps: 2,
            armadaVersion: "2.28.0",
            baseImage: job.request.image,
          });
          expect(dockerfile.indexOf("/opt/armada-build/init-1.sh")).toBeLessThan(
            dockerfile.indexOf("&& bash /opt/armada-build/scan.sh"),
          );
          for (const name of ["checkout.sh", "init-0.sh", "init-1.sh", "scan.sh"])
            expect(Bun.spawnSync(["bash", "-n", join(directory, "public", name)]).exitCode).toBe(0);
          const labels: Record<string, string> = {};
          for (let i = 0; i < argv.length; i++)
            if (argv[i] === "--label") {
              const pair = argv[i + 1]!;
              const at = pair.indexOf("=");
              labels[pair.slice(0, at)] = pair.slice(at + 1);
            }
          const tag = argv[argv.indexOf("--tag") + 1]!;
          images.set(tag, { Id: `sha256:${"b".repeat(64)}`, Config: { Labels: labels } });
          expect((await readdir(directory)).sort()).toEqual(["Dockerfile", "public"]);
        } catch (error) {
          proofFailure = error;
        }

        return { exitCode: 0, stdout: "" };
      },
    },
  });
  const built = await executor.buildSnapshot(job);
  if (proofFailure) throw proofFailure;
  expect(built).toEqual({ imageId: `sha256:${"b".repeat(64)}`, baselineVersion: SNAPSHOT_BASELINE_VERSION });
  await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await executor.buildSnapshot(job, true)).toEqual(built);
  expect(builds).toBe(1);
  const setup = commands.find((args) => args[0] === "buildx" && args[1] === "create")!;
  expect(setup).toContain("docker-container");
  expect(setup).toContain("memory=1073741824");
  expect(setup).toContain("cpu-quota=100000");
  const memory = setup.find((arg) => arg.startsWith("memory="))!.slice(7);
  expect(setup).toContain(`memory-swap=${memory}`);
  expect(setup).toContain("cpu-period=100000");
  expect(Number(setup.find((arg) => arg.startsWith("cpu-quota="))!.slice(10))).toBeGreaterThan(0);
  const processLimit = commands.findIndex((args) => args[0] === "container" && args[1] === "update");
  expect(commands[processLimit]).toEqual([
    "container",
    "update",
    "--pids-limit",
    "4096",
    `buildx_buildkit_armada-builder-${id}0`,
  ]);
  expect(processLimit).toBeLessThan(commands.findIndex((args) => args[0] === "build"));
  expect(commands).toContainEqual(["buildx", "rm", "--force", `armada-builder-${id}`]);
  const image = [...images.values()][0]!;
  delete image.Config.Labels["dev.armada.environment.baseline-version"];
  expect(await executor.buildSnapshot(job, true)).toEqual({ imageId: built.imageId, baselineVersion: null });
  image.Config.Labels["dev.armada.environment.armada-version"] = "2.27.0";
  await expect(executor.buildSnapshot(job, true)).rejects.toThrow("Docker snapshot build failed or outcome unknown.");
  image.Config.Labels["dev.armada.environment.armada-version"] = "2.28.0";
  image.Config.Labels["dev.armada.environment.owner"] = "44444444-4444-4444-8444-444444444444";
  await expect(executor.buildSnapshot(job, true)).rejects.toThrow("Docker snapshot build failed or outcome unknown.");
  expect(builds).toBe(1);
  images.clear();
  failureOutput = `#22 0.05 ARMADA_BASELINE_${SNAPSHOT_BASELINE_VERSION}_FAILED jq\nproject output`;
  await expect(executor.buildSnapshot(job)).rejects.toThrow(
    `Snapshot baseline ${SNAPSHOT_BASELINE_VERSION} requires a working jq`,
  );
  failureOutput = "#21 0.02 ARMADA_GIT_FAILURE 1 branch_missing\nraw checkout output";
  await expect(executor.buildSnapshot(job)).rejects.toMatchObject({
    message: "Snapshot checkout ref was not found.",
    index: 1,
  });
});

test("multi-org snapshot builds isolate per-installation BuildKit secrets without leaking tokens", async () => {
  const id = "55555555-5555-4555-8555-555555555555";
  const tA = `ghs_${"a".repeat(40)}`;
  const tB = `ghs_${"b".repeat(40)}`;
  const encode = encodeDockerSnapshotTokens;
  const parse = parseDockerSnapshotTokens;
  const enc = encode([
    { scope: "acme_emu/r1", token: tA },
    { scope: "beta-org", token: tB },
  ]);
  expect(parse(enc)).toEqual({ mode: "scoped", tokens: [tA, tB], scopes: { "acme_emu/r1": 0, "beta-org": 1 } });
  const conflict = [
    { scope: "b", token: tA },
    { scope: "B", token: tB },
  ];
  expect(() => encode(conflict)).toThrow(/Conflicting/);
  for (const bad of ["armada-tokens-v1:a", "armada-tokens-v1:bad", `armada-tokens-v1:${"A".repeat(8192)}`])
    expect(() => parse(bad)).toThrow(/Invalid/);

  const repos = [
    { url: "https://github.com/acme_emu/r1.git", branch: "main", dir: "r1" },
    { url: "https://github.com/beta-org/r2.git", branch: "dev", dir: "r2" },
  ];
  const img = `ghcr.io/the-vibe-company/armada-sandbox@sha256:${"a".repeat(64)}`;
  const job: Extract<DockerHostJob, { operation: "buildSnapshot" }> = {
    requestId: id,
    operation: "buildSnapshot",
    request: { sandboxId: id, generation: id, image: img, ttlSeconds: 3600, expiresAt: 61000 },
    build: { armadaVersion: "2.28.0", id, ownerId: id, visibility: "private", token: enc, config: { repos, init: [] } },
  };
  let checkout = "";
  let errOut: string | undefined;
  const images = new Map<string, { Id: string; Config: { Labels: Record<string, string> } }>();
  const exec = createDockerMachineExecutor({
    installationId: "11111111-1111-1111-1111-111111111111",
    hostId: "22222222-2222-4222-8222-222222222222",
    now: () => 1000,
    cli: {
      async run(argv, _stdin, opts) {
        if (argv[0] === "image" && argv[1] === "inspect")
          return { exitCode: images.has(argv[2]!) ? 0 : 1, stdout: JSON.stringify([images.get(argv[2]!)]) };
        if (argv[0] !== "build") return { exitCode: 0, stdout: "" };
        if (errOut) return { exitCode: 1, stdout: "", stderr: errOut };
        expect(opts).toEqual({ timeoutMs: 60000, githubBuildToken: enc });
        const script = join(argv.at(-1)!, "public/checkout.sh");
        checkout = await readFile(script, "utf8");
        expect(`${argv.join(" ")}\n${checkout}`).not.toMatch(new RegExp(`${tA}|${tB}`));
        for (const s of ["python3 -I -S -c", "armada_read_secret 0", "armada_read_secret 1", "armada_clone 2 "])
          expect(checkout).toContain(s);
        expect(Bun.spawnSync(["bash", "-n", script]).exitCode).toBe(0);
        const labels = Object.fromEntries(
          argv.flatMap((a, i) => (a === "--label" ? [argv[i + 1]!.split(/=(.*)/s).slice(0, 2)] : [])),
        );
        images.set(argv[argv.indexOf("--tag") + 1]!, { Id: `sha256:${"c".repeat(64)}`, Config: { Labels: labels } });
        return { exitCode: 0, stdout: "" };
      },
    },
  });
  expect(await exec.buildSnapshot(job)).toEqual({
    imageId: `sha256:${"c".repeat(64)}`,
    baselineVersion: SNAPSHOT_BASELINE_VERSION,
  });
  const dir = await mkdtemp(join(tmpdir(), "armada-sec-"));
  try {
    const file = join(dir, "github");
    await writeFile(file, enc, { mode: 0o600 });
    await mkdir(join(dir, "json"));
    await writeFile(join(dir, "json/__init__.py"), "raise SystemExit(9)\n");
    const rd = checkout.split("\n").slice(0, 3).join("\n").replaceAll("/run/secrets/github", file);
    const read = (i: number) =>
      Bun.spawnSync(["bash", "-c", `${rd}\narmada_read_secret ${i}`], { cwd: dir }).stdout.toString();
    expect([read(0), read(1)]).toEqual([tA, tB]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  errOut = "#21 0.02 ARMADA_GIT_FAILURE 2 branch_missing\n";
  await expect(exec.buildSnapshot(job)).rejects.toMatchObject({ index: 2 });
  errOut = undefined;
  const badJob = { ...job, build: { ...job.build, token: encode([{ scope: "acme_emu", token: tA }]) } };
  await expect(exec.buildSnapshot(badJob)).rejects.toThrow("Docker snapshot build failed or outcome unknown.");
});

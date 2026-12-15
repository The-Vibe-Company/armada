import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DockerHostJob } from "../src/docker-host-job.ts";
import { createDockerMachineExecutor } from "../src/docker-machine.ts";
import {
  encodeDockerSnapshotTokens,
  parseDockerSnapshotTokens,
  snapshotBuildProgressParser,
} from "../src/docker-snapshot-build.ts";
import { goldenScanScript } from "../src/golden-scan.ts";
import { shellQuote } from "../src/shell-quote.ts";
import {
  SNAPSHOT_BASELINE_VERSION,
  snapshotBaselineCachedInstall,
  snapshotBaselineVerify,
} from "../src/snapshot-baseline.ts";

test("BuildKit progress accepts only complete, build-scoped phase markers", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const phases: string[] = [];
  const parse = snapshotBuildProgressParser(id, (phase) => phases.push(phase));
  parse(`#9 0.001 ARMADA_SNAPSHOT_PHASE ${id} checking_`);
  parse(`out\n#9 1.1 ARMADA_SNAPSHOT_PHASE ${id} running_init private-output\n`);
  parse(`#9 2.0 ARMADA_SNAPSHOT_PHASE ${id} private_output\n`);
  parse("#9 3.0 ARMADA_SNAPSHOT_PHASE 11111111-1111-1111-1111-111111111111 running_init\n");
  parse("x".repeat(512));
  parse(`#9 4.0 ARMADA_SNAPSHOT_PHASE ${id} running_init\n#9 5.0 ARMADA_SNAPSHOT_PHASE ${id} scanning_secrets\r\n`);
  expect(phases).toEqual(["checking_out", "scanning_secrets"]);
});

function builderCommands(installationId: string) {
  const endpoint = "unix:///var/run/docker.sock";
  const endpointHash = createHash("sha256").update(endpoint).digest("hex").slice(0, 12);
  const name = `armada-builder-${installationId}-${endpointHash}`;
  let registered = false;
  const config = { Memory: 0, MemorySwap: 0, CpuPeriod: 0, CpuQuota: 0, PidsLimit: 0 };
  return {
    name,
    config,
    endpoint,
    run(argv: readonly string[]) {
      if (argv[0] === "context") return { exitCode: 0, stdout: endpoint };
      if (argv[0] === "buildx" && argv[1] === "create") {
        registered = true;
        return { exitCode: 0, stdout: name };
      }
      if (argv[0] === "buildx" && argv[1] === "inspect") {
        expect(argv[2]).toBe(name);
        return {
          exitCode: registered ? 0 : 1,
          stdout: registered
            ? `Name: ${name}\nDriver: docker-container\nNodes:\nName: ${name}0\nEndpoint: ${this.endpoint}\n`
            : "",
        };
      }
      if (argv[0] === "container" && argv[1] === "inspect") return { exitCode: 0, stdout: JSON.stringify(config) };
      if (argv[0] === "container" && argv[1] === "update") {
        const value = (flag: string) => Number(argv[argv.indexOf(flag) + 1]);
        Object.assign(config, {
          Memory: value("--memory"),
          MemorySwap: value("--memory-swap"),
          CpuPeriod: value("--cpu-period"),
          CpuQuota: value("--cpu-quota"),
          PidsLimit: value("--pids-limit"),
        });
        return { exitCode: 0, stdout: "" };
      }
    },
  };
}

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
  const builder = builderCommands(installationId);
  let builds = 0,
    directory = "";
  const progress: unknown[] = [];
  let monotonicNow = 0;
  const executor = createDockerMachineExecutor({
    monotonicNow: () => monotonicNow,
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
        const setup = builder.run(argv);
        if (setup) return setup;
        if (argv[0] !== "build") throw Error("Unexpected Docker operation");
        builds++;
        if (failureOutput) return { exitCode: 1, stdout: "", stderr: failureOutput };
        try {
          directory = argv.at(-1)!;
          expect(stdin).toBeUndefined();
          expect(argv.join(" ")).not.toContain(token);
          expect(timeout).toMatchObject({ timeoutMs: 60000, githubBuildToken: token });
          for (const phase of ["checking_out", "running_init", "scanning_secrets", "finalizing", "checking_out"]) {
            monotonicNow += 1000;
            timeout?.onBuildStderr?.(`#9 1.0 ARMADA_SNAPSHOT_PHASE ${id} ${phase}\n`);
          }
          expect(argv).toContain("--load");
          expect(argv[argv.indexOf("--builder") + 1]).toBe(builder.name);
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
          const baseline = lines.find((line) => line.startsWith("RUN --mount=type=cache"))!;
          for (const cache of ["apt", "npm", "uv"])
            expect(baseline).toContain(`target=/var/cache/armada-${cache},sharing=locked`);
          const probe = baseline
            .replace(/^RUN (?:--mount=type=cache,\S+ )+/, "")
            .replaceAll(snapshotBaselineVerify, 'test -f "$1"')
            .replace(
              shellQuote(snapshotBaselineCachedInstall()),
              shellQuote(`printf fallback && touch ${shellQuote(join(directory, "verified"))}`),
            );
          const verified = join(directory, "verified");
          const runBaseline = () => Bun.spawnSync(["/bin/sh", "-c", probe, "_", verified]);
          const fallback = runBaseline();
          expect(fallback.exitCode).toBe(0);
          expect(fallback.stdout.toString()).toBe("fallback");
          const preinstalled = runBaseline();
          expect(preinstalled.exitCode).toBe(0);
          expect(preinstalled.stdout.toString()).toBe("");
          await rm(verified);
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
          const step = "python3 -I /opt/armada-build/supervise.py /opt/armada-build/init-0.sh";
          const init = dockerfile.match(/\{ python3 -I [^\n]+?armada_init_step=1' >&2; exit 1; \}; \}/)?.[0];
          expect(init).toBeDefined();
          const failedInit = Bun.spawnSync([
            "/bin/sh",
            "-c",
            init!.replace(step, "sh -c 'echo private-output >&2; exit 3'"),
          ]);
          expect(failedInit.exitCode).toBe(1);
          expect(failedInit.stdout.toString()).toBe("");
          expect(failedInit.stderr.toString().trim()).toBe("armada_phase=init armada_init_step=1");
          const supervisor = await readFile(join(directory, "public/supervise.py"), "utf8");
          for (const bin of [".local/bin", ".bun/bin", ".cargo/bin"]) expect(supervisor).toContain(`home+'/${bin}'`);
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
  const built = await executor
    .buildSnapshot(job, false, (sample) => progress.push(sample))
    .catch((error: unknown) => {
      throw proofFailure ?? error;
    });
  expect(progress).toEqual([
    { phase: "pulling_base", elapsedMs: 0 },
    { phase: "checking_out", elapsedMs: 1000 },
    { phase: "running_init", elapsedMs: 2000 },
    { phase: "scanning_secrets", elapsedMs: 3000 },
    { phase: "finalizing", elapsedMs: 4000 },
  ]);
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
  const limitUpdate = commands.findIndex((args) => args[0] === "container" && args[1] === "update");
  expect(commands[limitUpdate]).toEqual([
    "container",
    "update",
    "--memory",
    "1073741824",
    "--memory-swap",
    "1073741824",
    "--cpu-period",
    "100000",
    "--cpu-quota",
    "100000",
    "--pids-limit",
    "4096",
    `buildx_buildkit_${builder.name}0`,
  ]);
  expect(limitUpdate).toBeLessThan(commands.findIndex((args) => args[0] === "build"));
  expect(commands.some((args) => args[0] === "buildx" && args[1] === "rm")).toBe(false);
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
  await executor.buildSnapshot(job);
  expect(commands.filter((args) => args[0] === "buildx" && args[1] === "create")).toHaveLength(1);
  expect(commands.filter((args) => args[0] === "container" && args[1] === "update")).toHaveLength(1);
  images.clear();
  builder.config.PidsLimit = 0;
  builder.config.CpuQuota = 200000;
  failureOutput = `#22 0.05 ARMADA_BASELINE_${SNAPSHOT_BASELINE_VERSION}_FAILED jq\nproject output`;
  await expect(executor.buildSnapshot(job)).rejects.toThrow(
    `Snapshot baseline ${SNAPSHOT_BASELINE_VERSION} requires a working jq`,
  );
  failureOutput = "#21 0.02 ARMADA_GIT_FAILURE 1 branch_missing\nraw checkout output";
  await expect(executor.buildSnapshot(job)).rejects.toMatchObject({
    message: "Snapshot checkout ref was not found.",
    index: 1,
  });
  expect(builder.config).toMatchObject({ PidsLimit: 4096, CpuQuota: 100000 });
  expect(commands.filter((args) => args[0] === "container" && args[1] === "update")).toHaveLength(2);
  const log = spyOn(console, "error");
  try {
    failureOutput =
      "#21 0.02 armada_phase=init armada_init_step=9\n#21 0.03 private-output\n#21 0.04 armada_phase=init armada_init_step=2\n";
    await expect(executor.buildSnapshot(job)).rejects.toThrow("Docker snapshot build failed or outcome unknown.");
    expect(log.mock.calls).toEqual([[`Docker snapshot build ${id}: armada_phase=init armada_init_step=2`]]);
  } finally {
    log.mockRestore();
  }
  const builtBeforeDrift = builds;
  builder.endpoint = "unix:///different/docker.sock";
  await expect(executor.buildSnapshot(job)).rejects.toThrow("Docker snapshot build failed or outcome unknown.");
  expect(builds).toBe(builtBeforeDrift);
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
  const installationId = "11111111-1111-1111-1111-111111111111";
  const builder = builderCommands(installationId);
  const exec = createDockerMachineExecutor({
    installationId,
    hostId: "22222222-2222-4222-8222-222222222222",
    now: () => 1000,
    cli: {
      async run(argv, _stdin, opts) {
        if (argv[0] === "image" && argv[1] === "inspect")
          return { exitCode: images.has(argv[2]!) ? 0 : 1, stdout: JSON.stringify([images.get(argv[2]!)]) };
        if (argv[0] !== "build") return builder.run(argv) ?? { exitCode: 0, stdout: "" };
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

function scanTestDirectory(directory: string) {
  let script = goldenScanScript()
    .replace("roots='/home/user /root /tmp'", `roots=${shellQuote(directory)}`)
    .replace("/proc/[0-9]*/comm", `${shellQuote(directory)}/proc/[0-9]*/comm`);
  if (process.platform !== "linux") {
    const filesystemPass = script.indexOf("\nscan_roots=()");
    const historyPass = script.search(/\nfor root in "\$\{scan_roots\[@\]\}"; do/);
    expect(filesystemPass).toBeGreaterThan(0);
    expect(historyPass).toBeGreaterThan(filesystemPass);
    script = `${script.slice(0, filesystemPass)}\nscan_roots=("$roots")${script.slice(historyPass)}`;
  }
  const result = Bun.spawnSync(["bash", "-c", script]);
  const output = result.stdout.toString();
  expect(output + result.stderr.toString()).not.toContain("B".repeat(36));
  return { status: result.exitCode, output };
}

test.each(["blob", "tree"])("streaming secret scan rejects a token in a packed Git %s", async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), "armada-scan-"));
  const repo = join(directory, "test repo");
  const token = kind === "tree" ? "ghp_" + "B".repeat(36) : "github_pat_" + "A".repeat(131_050) + "_" + "B".repeat(36);
  const filename = kind === "tree" ? token : "dev/fixture.txt";
  const fixture = join(repo, filename);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([
      "git",
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      "-C",
      repo,
      ...args,
    ]);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    await mkdir(repo);
    git("init", "-q");
    if (kind === "blob") await mkdir(join(repo, "dev"));
    await writeFile(fixture, kind === "tree" ? "clean" : Buffer.from("\0ghp_" + "B".repeat(36)));
    if (process.platform === "linux")
      expect(scanTestDirectory(directory)).toMatchObject({
        status: 97,
        output: expect.stringContaining(kind === "tree" ? "path_name" : "file_content"),
      });
    if (kind === "blob") await writeFile(fixture, Buffer.from("\0" + token));
    git("add", "--all");
    git("commit", "-qm", "add fixture");
    const commit = git("rev-parse", "HEAD");
    const object = git("rev-parse", kind === "tree" ? "HEAD^{tree}" : `HEAD:${filename}`);
    await rm(fixture);
    git("add", "--all");
    git("commit", "-qm", "remove fixture");
    git("gc", "--quiet");
    const packDir = join(repo, ".git/objects/pack");
    const pack = (await readdir(packDir)).find((file) => file.endsWith(".pack"));
    expect(pack).toBeDefined();
    if (kind === "tree") {
      const bare = join(directory, "bare");
      expect(Bun.spawnSync(["git", "clone", "--bare", "--quiet", repo, bare]).exitCode).toBe(0);
      await rm(repo, { recursive: true });
    }
    const result = scanTestDirectory(directory);
    expect(result.status).toBe(97);
    const introducing = kind === "blob" && process.platform === "linux" ? ` ${commit}` : "";
    expect(result.output).toContain(`git_object ${object}${introducing}`);
    if (kind === "blob") {
      const index = join(packDir, pack!.replace(/\.pack$/, ".idx"));
      await rm(index);
      await writeFile(index, "invalid index");
      expect(scanTestDirectory(directory).status).toBe(95);
      if (process.platform === "linux") {
        await writeFile(join(packDir, "unexpected.keep"), "ghp_" + "A".repeat(36));
        expect(scanTestDirectory(directory)).toMatchObject({
          status: 97,
          output: expect.stringContaining("file_content git_storage"),
        });
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an invalid nested Git directory fails closed even under a valid repository", async () => {
  const directory = await mkdtemp(join(tmpdir(), "armada-scan-"));
  try {
    expect(Bun.spawnSync(["git", "init", "-q", directory]).exitCode).toBe(0);
    await mkdir(join(directory, "nested/.git"), { recursive: true });
    expect(scanTestDirectory(directory).status).toBe(95);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the release image builds the verified baseline independently of the runtime artifacts", async () => {
  const dockerfile = await Bun.file(new URL("../../../images/sandbox/Dockerfile", import.meta.url)).text();
  const stages = dockerfile.split(/^FROM /m);
  const baseline = stages.find((stage) => stage.startsWith("tools AS baseline\n"));
  const runtime = stages.find((stage) => stage.startsWith("tools AS build\n"));
  const image = stages.at(-1);
  expect(baseline).toContain('Bun.write("/snapshot-baseline.sh", snapshotBaselineInstall())');
  expect(baseline).toContain('Bun.write("/verify.sh", snapshotBaselineVerify)');
  expect(baseline).not.toContain("from=build");
  expect(runtime).toContain("bun scripts/publish-runtime-artifacts.ts --runtime-only");
  expect(runtime).toContain("&& bun scripts/release/sandbox-layers.ts");
  expect(image).toContain("from=baseline,source=/snapshot-baseline.sh,target=/snapshot-baseline.sh");
  expect(image).toContain("/bin/sh /snapshot-baseline.sh");
  expect(image).toContain("COPY --link --from=build /src/dist/sandbox-harnesses/ /");
  expect(image).toContain("COPY --from=build /src/dist/runtime-artifacts");
  expect(image).toContain("COPY --from=build /src/dist/runtime-manifests");
  expect(image).toMatch(/ARG BASELINE_UTC_DAY\nRUN .*source=\/snapshot-baseline.sh/);
  expect(image).toMatch(/COPY .*runtime-manifests\nRUN .*source=\/verify.sh.*\/bin\/sh \/verify.sh/);
});

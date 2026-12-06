import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOCKER_SNAPSHOT_BUILD_PHASES,
  type DockerSnapshotBuildProgress,
  MAX_DOCKER_SNAPSHOT_BUILD_MS,
} from "./docker-api.ts";
import { type DockerHostJob, parseDockerHostJob } from "./docker-host-job.ts";
import { DOCKER_LOCAL_IMAGE_LABELS } from "./docker-image.ts";
import type { DockerMachineCli } from "./docker-machine.ts";
import { type DockerSandboxLimits, dockerHostResources, dockerResourceLimits } from "./docker-resources.ts";
import { SNAPSHOT_INIT_SUPERVISOR } from "./docker-snapshot-init.ts";
import { isGitHubSlug } from "./github.ts";
import { type GitHubGoldenConfig, normalizeGitHubGoldenConfig } from "./golden-config.ts";
import { goldenCheckoutScript } from "./golden-create-service.ts";
import { goldenScanScript } from "./golden-scan.ts";
import { isRecord } from "./record.ts";
import { shellQuote } from "./shell-quote.ts";
import {
  SNAPSHOT_BASELINE_VERSION,
  type SnapshotBaselineTool,
  snapshotBaselineCachedInstall,
  snapshotBaselineCacheMounts,
  snapshotBaselineFailure,
  snapshotBaselineFailureMessage,
  snapshotBaselineVerify,
} from "./snapshot-baseline.ts";

export interface DockerSnapshotBuildReceipt {
  imageId: string;
  baselineVersion: number | null;
}

export type ReportSnapshotBuildProgress = (progress: DockerSnapshotBuildProgress) => void;
type BuildPhase = DockerSnapshotBuildProgress["phase"];

export function snapshotBuildProgressParser(buildId: string, report: (phase: BuildPhase) => void) {
  let pending: string | null = "";
  return (chunk: string) => {
    const lines = chunk.split("\n");
    for (const line of lines.slice(0, -1)) {
      if (pending !== null) {
        const marker = /^#\d+ \d+(?:\.\d+)? ARMADA_SNAPSHOT_PHASE ([0-9a-f-]{36}) ([a-z_]+)\r?$/.exec(pending + line);
        const phase = DOCKER_SNAPSHOT_BUILD_PHASES.find((phase) => phase === marker?.[2]);
        if (phase && marker?.[1] === buildId) report(phase);
      }
      pending = "";
    }
    const tail = lines.at(-1)!;
    pending = pending !== null && pending.length + tail.length <= 160 ? pending + tail : null;
  };
}

export class DockerSnapshotBaselineError extends Error {
  constructor(readonly tool: SnapshotBaselineTool) {
    super(snapshotBaselineFailureMessage(tool));
  }
}

export class DockerSnapshotMissingRefError extends Error {
  constructor(readonly index: number) {
    super("Snapshot checkout ref was not found.");
  }
}

const baselineLabel = "dev.armada.environment.baseline-version";

async function prepareSnapshotBuilder(
  cli: DockerMachineCli,
  installationId: string,
  limits: DockerSandboxLimits,
  remaining: () => number,
) {
  const run = (args: string[], maxTimeout = 30_000) => {
    const timeoutMs = Math.min(maxTimeout, remaining());
    if (timeoutMs <= 0) throw Error("Snapshot build expired.");
    return cli.run(args, undefined, { timeoutMs });
  };
  const context = await run([
    "context",
    "inspect",
    "--format",
    '{{if eq .Name "default"}}{{(index .Endpoints "docker").Host}}{{else}}{{.Name}}{{end}}',
  ]);
  const endpoint = context.stdout.trim();
  if (context.exitCode !== 0 || !endpoint) throw Error("Docker build context unavailable.");
  const endpointHash = createHash("sha256").update(endpoint).digest("hex").slice(0, 12);
  const builder = `armada-builder-${installationId}-${endpointHash}`;
  const cpuPeriod = 100_000;
  const cpuQuota = Math.floor(limits.cpus * cpuPeriod);
  let info = await run(["buildx", "inspect", builder]);
  if (info.exitCode !== 0) {
    await run([
      "buildx",
      "create",
      "--name",
      builder,
      "--driver",
      "docker-container",
      "--driver-opt",
      `memory=${limits.memoryBytes}`,
      "--driver-opt",
      `memory-swap=${limits.memoryBytes}`,
      "--driver-opt",
      `cpu-period=${cpuPeriod}`,
      "--driver-opt",
      `cpu-quota=${cpuQuota}`,
    ]);
    info = await run(["buildx", "inspect", builder]);
  }
  const nodes = Array.from(info.stdout.matchAll(/^Name:[ \t]+(\S+)[ \t]*$/gm), (match) => match[1]);
  if (
    info.exitCode !== 0 ||
    !/^Driver:[ \t]+docker-container[ \t]*$/m.test(info.stdout) ||
    /^Endpoint:[ \t]+(.+)$/m.exec(info.stdout)?.[1]?.trim() !== endpoint ||
    nodes.length !== 2 ||
    nodes[0] !== builder ||
    nodes[1] !== `${builder}0`
  )
    throw Error("Snapshot builder registration denied.");
  // Bootstrap also starts a stopped builder or recreates a missing container using its retained cache volume.
  const boot = await run(["buildx", "inspect", builder, "--bootstrap"], 300_000);
  if (boot.exitCode !== 0) throw Error("Snapshot builder unavailable.");

  const expected = {
    Memory: limits.memoryBytes,
    MemorySwap: limits.memoryBytes,
    CpuPeriod: cpuPeriod,
    CpuQuota: cpuQuota,
    PidsLimit: limits.pids,
  };
  const container = `buildx_buildkit_${builder}0`;
  const matchesLimits = async () => {
    const result = await run(["container", "inspect", "--format", "{{json .HostConfig}}", container]);
    if (result.exitCode !== 0) throw Error("Snapshot builder unavailable.");
    const config = JSON.parse(result.stdout);
    return isRecord(config) && Object.entries(expected).every(([key, value]) => config[key] === value);
  };
  if (await matchesLimits()) return builder;
  const update = await run([
    "container",
    "update",
    "--memory",
    String(expected.Memory),
    "--memory-swap",
    String(expected.MemorySwap),
    "--cpu-period",
    String(expected.CpuPeriod),
    "--cpu-quota",
    String(expected.CpuQuota),
    "--pids-limit",
    String(expected.PidsLimit),
    container,
  ]);
  if (update.exitCode !== 0 || !(await matchesLimits())) throw Error("Snapshot builder limits could not be applied.");
  return builder;
}

/** BuildKit secret mount and shared golden checkout/init/scan. No credential file or model account. */
export async function buildDockerSnapshot(
  options: {
    installationId: string;
    hostId: string;
    cli: DockerMachineCli;
    now(): number;
    monotonicNow?: () => number;
    limits?: () => DockerSandboxLimits;
  },
  input: Extract<DockerHostJob, { operation: "buildSnapshot" }>,
  recoverOnly = false,
  report?: ReportSnapshotBuildProgress,
): Promise<DockerSnapshotBuildReceipt> {
  const job = parseDockerHostJob(input);
  if (job.operation !== "buildSnapshot") throw Error("Snapshot build denied.");
  const tag = `armada-snapshot-${options.installationId}-${job.build.id}`;
  const labels = {
    [DOCKER_LOCAL_IMAGE_LABELS.installation]: options.installationId,
    [DOCKER_LOCAL_IMAGE_LABELS.host]: options.hostId,
    [DOCKER_LOCAL_IMAGE_LABELS.scope]: job.build.visibility,
    [DOCKER_LOCAL_IMAGE_LABELS.owner]: job.build.ownerId,
    [DOCKER_LOCAL_IMAGE_LABELS.snapshot]: job.build.id,
    [DOCKER_LOCAL_IMAGE_LABELS.generation]: job.request.generation,
    [DOCKER_LOCAL_IMAGE_LABELS.version]: job.build.armadaVersion,
    [DOCKER_LOCAL_IMAGE_LABELS.definition]: createHash("sha256")
      .update(
        JSON.stringify({ image: job.request.image, config: job.build.config, armadaVersion: job.build.armadaVersion }),
      )
      .digest("hex"),
  };
  let directory: string | undefined;
  const clock = options.monotonicNow ?? (() => performance.now());
  const startedAt = clock();
  let reportedIndex = -1;
  const emit = (phase: BuildPhase) => {
    const index = DOCKER_SNAPSHOT_BUILD_PHASES.indexOf(phase);
    if (index <= reportedIndex) return;
    reportedIndex = index;
    const elapsedMs = Math.floor(Math.min(MAX_DOCKER_SNAPSHOT_BUILD_MS, Math.max(0, clock() - startedAt)));
    report?.({ phase, elapsedMs });
  };
  const onBuildStderr = report && snapshotBuildProgressParser(job.requestId, emit);
  const remaining = () => (job.request.expiresAt ?? 0) - options.now();
  const checked = async (args: string[], stdin?: string, timeoutMs?: number, githubBuildToken?: string) => {
    const result = await options.cli.run(
      args,
      stdin,
      timeoutMs === undefined
        ? undefined
        : {
            timeoutMs,
            ...(githubBuildToken === undefined
              ? {}
              : { githubBuildToken, ...(onBuildStderr ? { onBuildStderr } : {}) }),
          },
    );
    if (result.exitCode !== 0) {
      const diagnostic = githubBuildToken === undefined ? undefined : snapshotBaselineFailure(result.stderr ?? "");
      if (diagnostic) throw new DockerSnapshotBaselineError(diagnostic);
      if (githubBuildToken !== undefined) {
        for (const line of (result.stderr ?? "").split("\n")) {
          const marker = /^#\d+ \d+(?:\.\d+)? ARMADA_GIT_FAILURE ([1-9]|1[0-6]) branch_missing$/.exec(line.trim());
          if (!marker) continue;
          const index = Number(marker[1]);
          if (index <= job.build.config.repos.length) throw new DockerSnapshotMissingRefError(index);
        }
        for (const line of (result.stderr ?? "").split("\n")) {
          const marker = /^#\d+ \d+(?:\.\d+)? (armada_phase=init armada_init_step=([1-9]\d?))$/.exec(line.trim());
          if (marker && Number(marker[2]) <= job.build.config.init.length) {
            console.error(`Docker snapshot build ${job.build.id}: ${marker[1]}`);
            break;
          }
        }
      }
      throw Error("Snapshot build failed.");
    }
    return result.stdout;
  };
  const verify = async (newBuild: boolean): Promise<DockerSnapshotBuildReceipt> => {
    const rows = JSON.parse(await checked(["image", "inspect", tag]));
    const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    if (
      !row ||
      !/^sha256:[0-9a-f]{64}$/.test(row.Id) ||
      Object.entries(labels).some(([key, value]) => row.Config?.Labels?.[key] !== value)
    )
      throw Error("Snapshot build denied.");
    const baseline = row.Config?.Labels?.[baselineLabel];
    const version = baseline === undefined ? null : Number(baseline);
    if (
      (version !== null && (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)) ||
      (newBuild && version !== SNAPSHOT_BASELINE_VERSION)
    )
      throw Error("Snapshot build denied.");
    return { imageId: row.Id as string, baselineVersion: version };
  };
  try {
    const existing = await checked([
      "image",
      "ls",
      "--no-trunc",
      "--filter",
      `reference=${tag}`,
      "--format",
      "{{.ID}}",
    ]);
    if (existing.trim()) return await verify(false);
    if (recoverOnly) throw Error("Snapshot build outcome unknown.");
    if (remaining() <= 0) throw Error("Snapshot build expired.");
    emit("pulling_base");
    directory = await mkdtemp(join(tmpdir(), "armada-snapshot-"));
    await mkdir(join(directory, "public"), { mode: 0o700 });
    const config = normalizeGitHubGoldenConfig(job.build.config);
    await writeFile(
      join(directory, "public", "checkout.sh"),
      buildCheckoutScript(config.repos, parseDockerSnapshotTokens(job.build.token)),
      { mode: 0o600, flag: "wx" },
    );
    for (const [index, command] of config.init.entries())
      await writeFile(join(directory, "public", `init-${index}.sh`), `set +x\nset -euo pipefail\n${command}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    await writeFile(join(directory, "public", "scan.sh"), goldenScanScript(["/opt/armada-build"]), {
      mode: 0o600,
      flag: "wx",
    });
    await writeFile(
      join(directory, "public", "receipt.json"),
      JSON.stringify({
        armadaVersion: job.build.armadaVersion,
        baseImage: job.request.image,
        id: job.build.id,
        hostId: options.hostId,
        installationId: options.installationId,
        ownerId: job.build.ownerId,
        visibility: job.build.visibility,
        definitionHash: labels[DOCKER_LOCAL_IMAGE_LABELS.definition],
        initSteps: config.init.length,
      }),
      { mode: 0o600, flag: "wx" },
    );
    await writeFile(join(directory, "public", "supervise.py"), SNAPSHOT_INIT_SUPERVISOR, { mode: 0o600, flag: "wx" });
    const initCommands = config.init
      .map(
        (_, index) =>
          `{ python3 -I /opt/armada-build/supervise.py /opt/armada-build/init-${index}.sh >/dev/null 2>&1 || { echo 'armada_phase=init armada_init_step=${index + 1}' >&2; exit 1; }; }`,
      )
      .join(" && ");
    const marker = (phase: BuildPhase) =>
      `printf 'ARMADA_SNAPSHOT_PHASE %s %s\\n' "$ARMADA_SNAPSHOT_BUILD_ID" ${phase}`;
    const directories = config.repos.map((repo) => `'/home/user/${repo.dir}'`).join(" ");
    const dockerfile = `# syntax=docker/dockerfile:1
FROM ${job.request.image}
USER root
RUN ${snapshotBaselineCacheMounts} (${snapshotBaselineVerify}) 2>/dev/null || (sh -c ${shellQuote(snapshotBaselineCachedInstall())} && (${snapshotBaselineVerify}))
RUN (id user >/dev/null 2>&1 || useradd --create-home --uid 1000 user) && mkdir -p /home/user && chown 1000:1000 /home/user
ENV HOME=/home/user
WORKDIR /home/user
COPY public/ /opt/armada-build/
RUN chmod 0755 /opt/armada-build && chmod 0444 /opt/armada-build/*
ARG ARMADA_SNAPSHOT_BUILD_ID
RUN --mount=type=secret,id=github,uid=0,gid=0,mode=0400,required=true test -n "$ARMADA_SNAPSHOT_BUILD_ID" && ${marker("checking_out")} && bash /opt/armada-build/checkout.sh && chown -h -R -P -- user:user ${directories} ${initCommands ? `&& ${marker("running_init")} && ${initCommands}` : ""} && test ! -e /home/user/armada-runtime && test ! -L /home/user/armada-runtime && ${marker("scanning_secrets")} && bash /opt/armada-build/scan.sh && ${marker("finalizing")}
USER 1000:1000
RUN ${snapshotBaselineVerify}
`;
    await writeFile(join(directory, "Dockerfile"), dockerfile, { mode: 0o600, flag: "wx" });
    const limits = dockerResourceLimits(dockerHostResources(), options.limits?.());
    const builder = await prepareSnapshotBuilder(options.cli, options.installationId, limits, remaining);
    const buildRemaining = remaining();
    if (buildRemaining <= 0) throw Error("Snapshot build expired.");
    await checked(
      [
        "build",
        "--builder",
        builder,
        "--load",
        "--progress=plain",
        "--tag",
        tag,
        "--secret",
        "id=github,type=env,env=ARMADA_SNAPSHOT_GITHUB_TOKEN",
        "--build-arg",
        `ARMADA_SNAPSHOT_BUILD_ID=${job.requestId}`,
        "--label",
        `${baselineLabel}=${SNAPSHOT_BASELINE_VERSION}`,
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        directory,
      ],
      undefined,
      Math.min(3600000, buildRemaining),
      job.build.token,
    );
    emit("finalizing");
    return await verify(true);
  } catch (error) {
    if (error instanceof DockerSnapshotBaselineError || error instanceof DockerSnapshotMissingRefError) throw error;
    throw Error("Docker snapshot build failed or outcome unknown.");
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

const MULTI_TOKEN_PREFIX = "armada-tokens-v1:";
const ASCII_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;

export type DockerSnapshotTokenEntry = { scope: string; token: string };
export type ParsedDockerSnapshotTokens =
  | { mode: "single"; token: string }
  | { mode: "scoped"; tokens: string[]; scopes: Record<string, number> };

function normalizeTokenScope(scope: string) {
  const [owner, repo, extra] = scope.trim().split("/");
  if (extra === undefined && owner && isGitHubSlug(owner)) {
    if (repo === undefined) return owner.toLowerCase();
    if (REPO_SEGMENT.test(repo)) return `${owner}/${repo}`.toLowerCase();
  }
  throw new Error("Invalid Docker snapshot token scope.");
}

export function encodeDockerSnapshotTokens(entries: readonly DockerSnapshotTokenEntry[]) {
  if (!entries.length) throw new Error("At least one Docker snapshot token is required.");
  const tokens: string[] = [];
  const tokenSlot = new Map<string, number>();
  const scopes: Record<string, number> = Object.create(null);
  for (const { scope: rawScope, token } of entries) {
    const scope = normalizeTokenScope(rawScope);
    if (!ASCII_TOKEN.test(token)) throw new Error("Invalid Docker snapshot token.");
    const slot = tokenSlot.get(token) ?? tokens.push(token) - 1;
    tokenSlot.set(token, slot);
    if (scopes[scope] !== undefined && scopes[scope] !== slot)
      throw new Error(`Conflicting Docker snapshot tokens for scope '${scope}'.`);
    scopes[scope] = slot;
  }
  const encoded = `${MULTI_TOKEN_PREFIX}${Buffer.from(JSON.stringify({ tokens, scopes }), "utf8").toString("base64url")}`;
  if (encoded.length > 8192) throw new Error("Encoded Docker snapshot tokens exceed wire limit.");
  return encoded;
}

export function parseDockerSnapshotTokens(raw: string) {
  if (!raw.startsWith(MULTI_TOKEN_PREFIX)) {
    if (!/^[\x21-\x7e]{1,8192}$/.test(raw)) throw new Error("Invalid Docker snapshot token.");
    return { mode: "single", token: raw } satisfies ParsedDockerSnapshotTokens;
  }
  const payload = raw.slice(MULTI_TOKEN_PREFIX.length);
  let parsed: unknown;
  if (raw.length <= 8192 && payload.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(payload)) {
    try {
      parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {}
  }
  const bad = () => new Error("Invalid Docker snapshot token bundle.");
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 2 ||
    !Array.isArray(parsed.tokens) ||
    !isRecord(parsed.scopes)
  )
    throw bad();
  if (!parsed.tokens.length || parsed.tokens.some((t) => typeof t !== "string" || !ASCII_TOKEN.test(t))) throw bad();
  const tokens = parsed.tokens as string[];
  const scopes: Record<string, number> = Object.create(null);
  const entries = Object.entries(parsed.scopes);
  if (!entries.length) throw bad();
  for (const [s, slot] of entries) {
    const valid = typeof slot === "number" && Number.isInteger(slot) && slot >= 0 && slot < tokens.length;
    if (!valid || normalizeTokenScope(s) !== s) throw bad();
    scopes[s] = slot;
  }
  return { mode: "scoped", tokens, scopes } satisfies ParsedDockerSnapshotTokens;
}

function buildCheckoutScript(repos: GitHubGoldenConfig["repos"], parsed: ParsedDockerSnapshotTokens) {
  if (parsed.mode === "single")
    return `set +x\nset -euo pipefail\nARMADA_GIT_TOKEN="$(cat /run/secrets/github)"\nexport ARMADA_GIT_TOKEN\n${goldenCheckoutScript(repos, { shallow: true })}\n`;
  const slots = repos.map((r) => {
    const slot = parsed.scopes[`${r.owner}/${r.repo}`.toLowerCase()] ?? parsed.scopes[r.owner.toLowerCase()];
    if (slot === undefined) throw Error("Snapshot build denied.");
    return slot;
  });
  return [
    "set +x",
    "set -euo pipefail",
    `armada_read_secret() { python3 -I -S -c 'import base64,json,sys; raw=open("/run/secrets/github","r",encoding="utf-8").read().strip(); p="${MULTI_TOKEN_PREFIX}"; assert raw.startswith(p); payload=raw[len(p):]; data=json.loads(base64.urlsafe_b64decode(payload+"="*((-len(payload))%4))); token=data["tokens"][int(sys.argv[1])]; assert isinstance(token,str) and token; sys.stdout.write(token)' "$1"; }`,
    ...repos.flatMap((repo, i) => [
      `ARMADA_GIT_TOKEN="$(armada_read_secret ${slots[i]})"`,
      "export ARMADA_GIT_TOKEN",
      goldenCheckoutScript([repo], { shallow: true }).replace(/^armada_clone 1 /m, `armada_clone ${i + 1} `),
    ]),
    "",
  ].join("\n");
}

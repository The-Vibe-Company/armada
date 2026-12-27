import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const repo = "The-Vibe-Company/armada";
const sha = /^[a-f0-9]{40}$/;

export function releaseCandidate(log: string) {
  const found = [...log.matchAll(/Release candidate SHA: ([a-f0-9]{40})[ \t\r]*$/gm)];
  if (found.length !== 1 || !found[0]?.[1]) throw new Error("Expected one validated release SHA.");
  return found[0][1];
}

interface FixtureReport {
  run: {
    id: string;
    status: string;
    exitCode: number;
    errors: unknown[];
    vcs: { commit: string; dirty: boolean };
    summary: Record<string, number>;
    targets: { id: string }[];
    results: {
      testId: string;
      targetId: string;
      selected: boolean;
      status: string;
      attempts: { status: string }[];
    }[];
  };
}

export function fixtureEvidence(candidate: string, contents: string) {
  const { run }: FixtureReport = JSON.parse(contents);
  if (!sha.test(candidate) || run.vcs.commit !== candidate || run.vcs.dirty !== false)
    throw new Error("Run the fixture journeys on a clean checkout of the validated candidate.");
  const size = run.results.length;
  if (
    !/^[a-f0-9-]{36}$/.test(run.id) ||
    run.status !== "passed" ||
    run.exitCode !== 0 ||
    run.errors.length !== 0 ||
    !size ||
    !["discovered", "selected", "executed", "passed"].every((key) => run.summary[key] === size) ||
    !["failed", "interrupted", "flaky", "skipped"].every((key) => run.summary[key] === 0)
  )
    throw new Error("A complete, passing fixture report is required.");
  if (
    run.targets
      .map((target) => target.id)
      .sort()
      .join(",") !== "desktop,phone"
  )
    throw new Error("Both desktop and phone journeys are required.");
  const pairs = new Map<string, Set<string>>();
  for (const result of run.results) {
    if (
      !result.testId ||
      !["desktop", "phone"].includes(result.targetId) ||
      result.selected !== true ||
      result.status !== "passed" ||
      result.attempts.length !== 1 ||
      result.attempts[0]?.status !== "passed"
    )
      throw new Error("A journey was missing, retried or unsuccessful.");
    const targets = pairs.get(result.testId) ?? new Set<string>();
    targets.add(result.targetId);
    pairs.set(result.testId, targets);
  }
  if (pairs.size * 2 !== size || [...pairs.values()].some((targets) => targets.size !== 2))
    throw new Error("Each fixture journey must pass once on each target.");
  const hash = createHash("sha256").update(contents).digest("hex");
  return `E2E passed for ${candidate}. ${pairs.size} desktop and ${pairs.size} phone journeys. Report ${run.id}, SHA-256 ${hash}.`;
}

export function github(path: string, ...args: string[]) {
  const result = Bun.spawnSync(["gh", "api", "--allow-escape-sequences", `repos/${repo}/${path}`, ...args], {
    stdin: "ignore",
  });
  if (result.exitCode !== 0) throw new Error("Could not read release evidence from GitHub.");
  return result.stdout.toString().trim();
}

interface ReleaseJob {
  id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string;
  runner_id: number;
  runner_name: string;
  steps: { name: string; status: string; conclusion: string | null }[];
}

function positiveId(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function executionTime(value: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace("Z", ".000Z") ? time : NaN;
}

function sameExecution(a: ReleaseJob, b: ReleaseJob) {
  return (
    a.started_at === b.started_at &&
    a.completed_at === b.completed_at &&
    a.runner_id === b.runner_id &&
    a.runner_name === b.runner_name
  );
}

function resolveExecution(attempts: Map<number, ReleaseJob>, current: number, message: string) {
  const latest = attempts.get(current);
  if (
    !latest ||
    !positiveId(latest.runner_id) ||
    typeof latest.runner_name !== "string" ||
    !latest.runner_name.trim() ||
    !(executionTime(latest.started_at) <= executionTime(latest.completed_at))
  )
    throw new Error(message);

  const chain = [...attempts.values()]
    .filter((job) => sameExecution(latest, job))
    .sort((a, b) => b.run_attempt - a.run_attempt);
  const original = chain.at(-1);
  if (
    !original ||
    !Array.isArray(original.steps) ||
    !original.steps.every(
      (step) =>
        typeof step?.name === "string" &&
        step.name.trim() &&
        step.status === "completed" &&
        (step.conclusion === "success" || step.conclusion === "skipped"),
    ) ||
    !original.steps.some((step) => step.conclusion === "success")
  )
    throw new Error(message);

  for (const [offset, job] of chain.entries()) {
    if (
      job.run_attempt !== current - offset ||
      job.status !== "completed" ||
      job.conclusion !== "success" ||
      !Array.isArray(job.steps) ||
      (job.steps.length > 0 && !isDeepStrictEqual(job.steps, original.steps))
    )
      throw new Error(message);
  }
  return original;
}

function releaseJobs(id: string, read: typeof github) {
  const path = `actions/runs/${id}`;
  const run = JSON.parse(read(path));
  if (
    !positiveId(run?.id) ||
    String(run.id) !== id ||
    !positiveId(run.run_attempt) ||
    typeof run.head_sha !== "string" ||
    !sha.test(run.head_sha) ||
    run.head_repository?.full_name !== repo ||
    run.head_branch !== "main" ||
    !["push", "workflow_dispatch"].includes(run.event) ||
    run.path !== ".github/workflows/release.yml"
  )
    throw new Error("Expected a Release run on main.");

  const pages: { jobs: ReleaseJob[] }[] = JSON.parse(
    read(`${path}/jobs?filter=all&per_page=100`, "--paginate", "--slurp"),
  );
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page?.jobs)))
    throw new Error("Invalid release jobs.");
  const jobs = pages.flatMap((page) => page.jobs);
  return (name: string, message: string) => {
    const history = jobs.filter((job) => job.name === name);
    const attempts = new Map<number, ReleaseJob>();
    const ids = new Set<number>();
    for (const job of history) {
      if (
        job.run_id !== run.id ||
        job.head_sha !== run.head_sha ||
        !positiveId(job.id) ||
        ids.has(job.id) ||
        !positiveId(job.run_attempt) ||
        job.run_attempt > run.run_attempt ||
        attempts.has(job.run_attempt)
      )
        throw new Error(message);
      ids.add(job.id);
      attempts.set(job.run_attempt, job);
    }

    return resolveExecution(attempts, run.run_attempt, message);
  };
}

function stagingImage(candidate: string, resolve: ReturnType<typeof releaseJobs>) {
  resolve(
    "Release pipeline / Build candidate sandbox image (linux/amd64)",
    "Wait for a successful candidate image build.",
  );
  const staging = resolve(
    "Release pipeline / Smoke exact release commit on staging / staging",
    "Expected one pinned staging job.",
  );
  const pins = staging.steps.filter(({ name }) => name.startsWith("Record release/staging-smoke success ("));
  const pin = pins[0]?.name.match(/^Record release\/staging-smoke success \(([a-f0-9]{40}), (sha256:[a-f0-9]{64})\)$/);
  if (
    pins.length !== 1 ||
    pins[0]?.status !== "completed" ||
    pins[0].conclusion !== "success" ||
    pin?.[1] !== candidate
  )
    throw new Error("Missing or ambiguous candidate image digest.");
  return `ghcr.io/the-vibe-company/armada-sandbox@${pin[2]}`;
}

export function coordinator(args: string[], read = github, report = () => readFileSync(".e2e/report.json", "utf8")) {
  const [command, id] = args;
  const requireClearStaging = () => {
    const open = read(
      "issues?state=open&per_page=100",
      "--paginate",
      "--jq",
      '.[] | select(.title=="staging red" and .pull_request==null) | .number',
    );
    if (open) throw new Error(`Wait for ordinary staging to resolve #${open}.`);
  };
  if (command === "train" && !id) {
    const main = read("commits/main", "--jq", ".sha");
    if (!sha.test(main)) throw new Error("Missing main commit.");
    const green = read(
      `commits/${main}/status`,
      "--paginate",
      "--jq",
      'select(any(.statuses[]; .context=="staging/smoke" and .state=="success")) | .sha',
    );
    requireClearStaging();
    if (main !== green || main !== read("commits/main", "--jq", ".sha"))
      throw new Error("Wait for staging/smoke to pass on current main.");
    return main;
  }
  if (args.length !== 2 || !id || !/^[1-9]\d*$/.test(id) || !["candidate", "image", "approval"].includes(command ?? ""))
    throw new Error(
      "Usage: bun scripts/release/readiness.ts train | candidate RUN_ID | image RUN_ID | approval RUN_ID",
    );
  const run = `actions/runs/${id}`;
  const resolve = releaseJobs(id, read);
  const job = resolve(
    "Release pipeline / Validate the release version and source SHA",
    "Release metadata is unavailable or ambiguous.",
  );
  const candidate = releaseCandidate(read(`actions/jobs/${job.id}/logs`));
  if (command === "candidate") return candidate;
  if (command === "image") return stagingImage(candidate, resolve);
  const comment = fixtureEvidence(candidate, report());
  requireClearStaging();
  const environment = read(
    `${run}/pending_deployments`,
    "--jq",
    '.[] | select(.environment.name == "production-deploy" and .current_user_can_approve) | .environment.id',
  );
  if (!/^[1-9]\d*$/.test(environment) || !Number.isSafeInteger(Number(environment)))
    throw new Error("Expected a single pending production-deploy approval for the coordinator.");
  return JSON.stringify({ environment_ids: [Number(environment)], state: "approved", comment });
}

if (import.meta.main) {
  try {
    console.log(coordinator(process.argv.slice(2)));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "Invalid fixture report."
        : error instanceof Error
          ? error.message
          : "Release evidence unavailable.",
    );
    process.exitCode = 1;
  }
}

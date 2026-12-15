import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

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

function github(path: string, ...args: string[]) {
  const result = Bun.spawnSync(["gh", "api", "--allow-escape-sequences", `repos/${repo}/${path}`, ...args], {
    stdin: "ignore",
  });
  if (result.exitCode !== 0) throw new Error("Could not read release evidence from GitHub.");
  return result.stdout.toString().trim();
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
  if (args.length !== 2 || !id || !/^[1-9]\d*$/.test(id) || (command !== "candidate" && command !== "approval"))
    throw new Error("Usage: bun scripts/release/readiness.ts train | candidate RUN_ID | approval RUN_ID");
  const run = `actions/runs/${id}`;
  const path = read(
    run,
    "--jq",
    `select(.head_repository.full_name=="${repo}" and .head_branch=="main" and (.event=="push" or .event=="workflow_dispatch")) | .path`,
  );
  if (path !== ".github/workflows/release.yml") throw new Error("Expected a Release run on main.");
  const job = read(
    `${run}/jobs`,
    "--paginate",
    "--jq",
    '.jobs[] | select((.name | split(" / ") | last) == "Validate the release version and source SHA" and .conclusion == "success") | .id',
  );
  if (!/^[1-9]\d*$/.test(job)) throw new Error("Release metadata is unavailable or ambiguous.");
  const candidate = releaseCandidate(read(`actions/jobs/${job}/logs`));
  if (command === "candidate") return candidate;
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

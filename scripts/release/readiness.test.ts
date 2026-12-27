import { expect, test } from "bun:test";
import { coordinator, fixtureEvidence, releaseCandidate } from "./readiness.ts";

const source = "a".repeat(40);
const other = "b".repeat(40);
const log = `2026-12-15T07:05:53Z Release candidate SHA: ${source}\r\n`;
const run = {
  id: 12,
  head_repository: { full_name: "The-Vibe-Company/armada" },
  head_branch: "main",
  head_sha: other,
  event: "push",
  path: ".github/workflows/release.yml",
  run_attempt: 1,
};
const metadata = {
  id: 34,
  run_id: run.id,
  run_attempt: 1,
  head_sha: other,
  name: "Release pipeline / Validate the release version and source SHA",
  status: "completed",
  conclusion: "success",
  started_at: "2026-12-15T07:05:25Z",
  completed_at: "2026-12-15T07:06:02Z",
  runner_id: 77,
  runner_name: "runner",
  steps: [{ name: "Validate", status: "completed", conclusion: "success" }],
};
const digest = `sha256:${"f".repeat(64)}`;
const step = `Record release/staging-smoke success (${source}, ${digest})`;
const image = { ...metadata, id: 35, name: "Release pipeline / Build candidate sandbox image (linux/amd64)" };
const staging = {
  ...metadata,
  id: 36,
  name: "Release pipeline / Smoke exact release commit on staging / staging",
  steps: [{ name: step, status: "completed", conclusion: "success" }],
};
function copy(job: typeof metadata, attempt: number) {
  return { ...job, id: job.id + 100 * attempt, run_attempt: attempt, steps: [] };
}

function populatedCopy(job: typeof metadata, attempt: number) {
  return { ...copy(job, attempt), steps: job.steps };
}

const historyPath = "actions/runs/12/jobs?filter=all&per_page=100";
const jobs = {
  "commits/main": source,
  [`commits/${source}/status`]: source,
  "issues?state=open&per_page=100": "",
  "actions/runs/12": JSON.stringify(run),
  [historyPath]: JSON.stringify([{ jobs: [metadata] }]),
  "actions/jobs/34/logs": log,
  "actions/runs/12/pending_deployments": "56",
};

function read(changes: Record<string, string> = {}) {
  const responses: Record<string, string> = { ...jobs, ...changes };
  return (path: string, ...args: string[]) => {
    if (
      !(path in responses) ||
      (path === historyPath && args.join(" ") !== "--paginate --slurp") ||
      args.some((arg) => !["--jq", "--paginate", "--slurp"].includes(arg) && arg.startsWith("-"))
    )
      throw new Error(path.endsWith("/logs") ? "Missing job log" : "Unexpected GitHub request");
    return responses[path]!;
  };
}

function fixture() {
  const targets = [{ id: "desktop" }, { id: "phone" }];
  const results = targets.map(({ id }) => ({
    targetId: id,
    testId: "ordered accounts",
    status: "passed",
    selected: true,
    attempts: [{ status: "passed" }],
  }));
  return {
    id: "00000000-0000-0000-0000-000000000001",
    vcs: { commit: source, dirty: false },
    status: "passed",
    exitCode: 0,
    errors: [],
    summary: { discovered: 2, selected: 2, executed: 2, passed: 2, failed: 0, interrupted: 0, flaky: 0, skipped: 0 },
    targets,
    results,
  };
}

test("a train needs green ordinary smoke for current main even if main advances during the check", () => {
  expect(coordinator(["train"], read())).toBe(source);
  expect(() => coordinator(["train"], read({ [`commits/${source}/status`]: "" }))).toThrow("current main");
  let first = true;
  expect(() =>
    coordinator(["train"], (path) => {
      if (path === "commits/main") {
        if (!first) return other;
        first = false;
      }
      return read()(path);
    }),
  ).toThrow("current main");
});

test("open staging incidents block both train and production evidence", () => {
  const open = read({ "issues?state=open&per_page=100": "123" });
  for (const args of [["train"], ["approval", "12"]])
    expect(() => coordinator(args, open, () => JSON.stringify({ run: fixture() }))).toThrow("#123");
});

function rerun(attempt: number, ...history: unknown[]) {
  return read({
    "actions/runs/12": JSON.stringify({ ...run, run_attempt: attempt }),
    [historyPath]: JSON.stringify(history.map((job) => ({ jobs: [job] }))),
  });
}

test("a failed-jobs rerun uses the original metadata log even when the trigger SHA differs", () => {
  expect(coordinator(["candidate", "12"], rerun(2, copy(metadata, 2), metadata))).toBe(source);
});

test("carried staging uses the original pinned step after fresh metadata", () => {
  const history = [{ ...metadata, run_attempt: 2 }, image, copy(image, 2), staging, copy(staging, 2)];
  expect(coordinator(["image", "12"], rerun(2, ...history))).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
});

test("multiple carried copies preserve staging pins and the original candidate", () => {
  const history = [staging, metadata, image].flatMap((job) => [copy(job, 2), job, copy(job, 3)]);
  expect(coordinator(["image", "12"], rerun(3, ...history))).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
});

test("a copied build can retain all eleven steps while metadata loses its steps", () => {
  const build = {
    ...image,
    steps: Array.from({ length: 11 }, (_, index) => ({
      number: index + 1,
      name: `Build step ${index + 1}`,
      status: "completed",
      conclusion: index === 1 ? "skipped" : "success",
    })),
  };
  const history = [metadata, copy(metadata, 2), build, populatedCopy(build, 2), staging, copy(staging, 2)];
  expect(coordinator(["image", "12"], rerun(2, ...history))).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
});

test("populated metadata copies still use the original log across empty and populated copies", () => {
  const history = [copy(metadata, 3), populatedCopy(metadata, 2), metadata, populatedCopy(metadata, 4)];
  expect(coordinator(["candidate", "12"], rerun(4, ...history))).toBe(source);
});

test("populated staging copies preserve the original pin", () => {
  const history = [metadata, copy(metadata, 2), image, copy(image, 2), staging, populatedCopy(staging, 2)];
  expect(coordinator(["image", "12"], rerun(2, ...history))).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
});

test("a successful setup cannot mask an invalid validation step", () => {
  const setup = { name: "Setup", status: "completed", conclusion: "success" };
  for (const change of [
    { status: "in_progress" },
    { status: undefined },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: null },
    { conclusion: undefined },
    { name: "" },
  ]) {
    const steps = [setup, { ...metadata.steps[0], ...change }];
    expect(() => coordinator(["candidate", "12"], rerun(1, { ...metadata, steps }))).toThrow("metadata");
  }
  const skipped = [{ ...setup, conclusion: "skipped" }];
  expect(() => coordinator(["candidate", "12"], rerun(1, { ...metadata, steps: skipped }))).toThrow("metadata");
});

test("a populated execution needs a valid runner and ordered timestamps", () => {
  for (const change of [
    { runner_id: 0 },
    { runner_id: undefined },
    { runner_name: " " },
    { runner_name: null },
    { started_at: "invalid" },
    { completed_at: undefined },
    { completed_at: "2026-12-15T07:00:00Z" },
  ]) {
    expect(() => coordinator(["candidate", "12"], rerun(1, { ...metadata, ...change }))).toThrow("metadata");
  }
});

test("empty copies cannot hide a different populated step sequence", () => {
  const setup = { name: "Setup", number: 1, status: "completed", conclusion: "success" };
  const validate = { ...setup, name: "Validate", number: 2, started_at: metadata.started_at };
  const original = { ...metadata, steps: [setup, validate] };
  for (const steps of [
    [setup],
    [validate, setup],
    [setup, { ...validate, number: 3 }],
    [setup, { ...validate, name: "Other" }],
    [setup, { ...validate, conclusion: "skipped" }],
    [setup, { ...validate, started_at: metadata.completed_at }],
  ]) {
    const middle = { ...copy(metadata, 2), steps };
    expect(() => coordinator(["candidate", "12"], rerun(3, original, middle, copy(metadata, 3)))).toThrow("metadata");
  }
});

test("a populated staging copy cannot substitute another valid digest", () => {
  const changed = {
    ...copy(staging, 2),
    steps: [{ ...staging.steps[0], name: step.replace("f".repeat(64), "e".repeat(64)) }],
  };
  const history = [metadata, copy(metadata, 2), image, copy(image, 2), staging, changed];
  expect(() => coordinator(["image", "12"], rerun(2, ...history))).toThrow("pinned staging");
});

test("a populated copy cannot supply missing original steps or bridge a break in identity", () => {
  for (const history of [
    [{ ...metadata, steps: [] }, populatedCopy(metadata, 2)],
    [metadata, populatedCopy(metadata, 3)],
    [metadata, { ...populatedCopy(metadata, 2), runner_id: 88 }, populatedCopy(metadata, 3)],
  ]) {
    expect(() => coordinator(["candidate", "12"], rerun(history.at(-1)!.run_attempt, ...history))).toThrow("metadata");
  }
});

test("a genuine rerun must supply its own log and steps", () => {
  const fresh = { ...metadata, id: 44, run_attempt: 2, runner_id: 78 };
  expect(() => coordinator(["candidate", "12"], rerun(2, metadata, fresh))).toThrow("Missing job log");
  for (const steps of [[], undefined, [{}]]) {
    expect(() => coordinator(["candidate", "12"], rerun(2, metadata, { ...fresh, steps }))).toThrow("metadata");
  }
});

test("a copy after a genuine rerun uses only the newer execution", () => {
  const original = { ...metadata, id: 44, runner_id: 78 };
  const reran = { ...metadata, run_attempt: 2 };
  const lookup = rerun(3, original, reran, copy(reran, 3));
  const report = () => JSON.stringify({ run: fixture() });
  expect(JSON.parse(coordinator(["approval", "12"], lookup, report)).comment).toContain(source);
});

test("missing staging steps on a new execution cannot reuse an older pin", () => {
  const fresh = { ...copy(staging, 2), runner_name: "new runner" };
  const history = [{ ...metadata, run_attempt: 2 }, { ...image, run_attempt: 2 }, staging, fresh];
  expect(() => coordinator(["image", "12"], rerun(2, ...history))).toThrow("pinned staging");
});

test("a copy needs a unique successful original with the same execution identity", () => {
  const carried = copy(metadata, 2);
  for (const change of [
    { run_id: 13 },
    { head_sha: source },
    { name: "Other / Validate the release version and source SHA" },
    { started_at: "2026-12-15T07:05:26Z" },
    { completed_at: "2026-12-15T07:06:03Z" },
    { runner_id: 78 },
    { runner_name: "different" },
    { conclusion: "failure" },
    { status: "in_progress" },
    { id: 0 },
    { run_attempt: 0 },
    { steps: undefined },
  ]) {
    for (const history of [
      [metadata, { ...carried, ...change }],
      [{ ...metadata, ...change }, carried],
    ]) {
      expect(() => coordinator(["candidate", "12"], rerun(2, ...history))).toThrow("metadata");
    }
  }
});

test("missing or malformed identity fields cannot match by equality", () => {
  for (const change of [
    { runner_id: null },
    { runner_name: "" },
    { started_at: "invalid" },
    { started_at: "1" },
    { completed_at: "2026-12-15T07:00:00Z" },
    { completed_at: null },
  ]) {
    const history = [
      { ...metadata, ...change },
      { ...copy(metadata, 2), ...change },
    ];
    expect(() => coordinator(["candidate", "12"], rerun(2, ...history))).toThrow("metadata");
  }
});

test("copies cannot skip missing, conflicting or ambiguous attempts", () => {
  const last = copy(metadata, 3);
  for (const middle of [
    [],
    [{ ...copy(metadata, 2), id: metadata.id }],
    [copy(metadata, 2), copy(metadata, 2)],
    [{ ...copy(metadata, 2), runner_id: 88 }],
    [populatedCopy(metadata, 2), { ...metadata, id: 44, run_attempt: 2 }],
    [{ ...copy(metadata, 2), conclusion: "failure" }],
  ]) {
    expect(() => coordinator(["candidate", "12"], rerun(3, last, ...middle, metadata))).toThrow("metadata");
  }
});

test("run evidence must identify a trusted main release", () => {
  for (const change of [
    { id: 13 },
    { head_repository: { full_name: "fork/armada" } },
    { head_branch: "other" },
    { event: "pull_request" },
    { head_sha: "invalid" },
    { run_attempt: 0 },
    { path: "other" },
  ]) {
    expect(() =>
      coordinator(["candidate", "12"], read({ "actions/runs/12": JSON.stringify({ ...run, ...change }) })),
    ).toThrow("Release run");
  }
});

test("candidate evidence requires a single successful metadata job and one exact SHA", () => {
  expect(coordinator(["candidate", "12"], read())).toBe(source);
  expect(() => coordinator(["candidate", "12"], rerun(1, metadata, { ...metadata, id: 37 }))).toThrow("ambiguous");
  for (const input of ["", log + log, log.replace(source, source + "c")])
    expect(() => releaseCandidate(input)).toThrow("one validated");
});

test("the staging host only receives the exact official image of the validated candidate", () => {
  const resolve = (...jobs: unknown[]) => coordinator(["image", "12"], rerun(1, metadata, ...jobs));
  expect(resolve(image, staging)).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
  expect(() => resolve({ ...image, conclusion: "failure" }, staging)).toThrow("image build");
  expect(() => resolve(image, staging, staging)).toThrow("pinned staging");
  expect(() => resolve(image, { ...staging, name: "staging" })).toThrow("pinned staging");
  expect(() => resolve(image, { ...staging, conclusion: "failure" })).toThrow("pinned staging");
  expect(() =>
    resolve(image, { ...staging, steps: [...metadata.steps, { ...staging.steps[0], conclusion: "failure" }] }),
  ).toThrow("pinned staging");
  expect(() =>
    resolve(image, { ...staging, steps: [...metadata.steps, { ...staging.steps[0], conclusion: "skipped" }] }),
  ).toThrow("image digest");
  for (const name of [step.replace(source, other), step.replace(digest, "none"), step + "latest"]) {
    expect(() => resolve(image, { ...staging, steps: [{ ...staging.steps[0], name }] })).toThrow("image digest");
  }
});

test("approval evidence binds the report digest and counts to the candidate and only one pending environment", () => {
  const report = () => JSON.stringify({ run: fixture() });
  const body = JSON.parse(coordinator(["approval", "12"], read(), report));
  expect(body).toEqual({ environment_ids: [56], state: "approved", comment: expect.stringContaining(source) });
  expect(body.comment).toContain("1 desktop and 1 phone");
  expect(body.comment).toContain(new Bun.CryptoHasher("sha256").update(report()).digest("hex"));
  for (const id of ["", "56\n57", "0"])
    expect(() => coordinator(["approval", "12"], read({ "actions/runs/12/pending_deployments": id }), report)).toThrow(
      "production-deploy",
    );
});

test("a dirty checkout or a report for the trigger commit cannot stand in for the candidate", () => {
  for (const vcs of [
    { commit: source, dirty: true },
    { commit: other, dirty: false },
  ])
    expect(() => fixtureEvidence(source, JSON.stringify({ run: { ...fixture(), vcs } }))).toThrow("clean checkout");
});

test("filtered, skipped and retried journeys cannot authorize deployment", () => {
  const run = fixture();
  for (const counts of [{ discovered: 88 }, { skipped: 1 }, { flaky: 1 }, { failed: 1 }])
    expect(() =>
      fixtureEvidence(source, JSON.stringify({ run: { ...run, summary: { ...run.summary, ...counts } } })),
    ).toThrow();
  run.results[0]!.attempts.unshift({ status: "failed" });
  expect(() => fixtureEvidence(source, JSON.stringify({ run }))).toThrow("retried");
});

test("different journey sets or duplicate target results fail even with correct counts", () => {
  for (const change of [{ testId: "another journey" }, { targetId: "desktop" }]) {
    const run = fixture();
    Object.assign(run.results[1]!, change);
    expect(() => fixtureEvidence(source, JSON.stringify({ run }))).toThrow("once on each");
  }
});

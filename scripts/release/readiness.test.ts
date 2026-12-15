import { expect, test } from "bun:test";
import { coordinator, fixtureEvidence, releaseCandidate } from "./readiness.ts";

const source = "a".repeat(40);
const other = "b".repeat(40);
const log = `2026-12-15T07:05:53Z Release candidate SHA: ${source}\r\n`;
const jobs = {
  "commits/main": source,
  [`commits/${source}/status`]: source,
  "issues?state=open&per_page=100": "",
  "actions/runs/12": ".github/workflows/release.yml",
  "actions/runs/12/jobs": "34",
  "actions/jobs/34/logs": log,
  "actions/runs/12/pending_deployments": "56",
};

function read(changes: Record<string, string> = {}) {
  const responses: Record<string, string> = { ...jobs, ...changes };
  return (path: string, ...args: string[]) => {
    if (
      !(path in responses) ||
      args.some((arg) => !["--jq", "--paginate", "--slurp"].includes(arg) && arg.startsWith("-"))
    )
      throw new Error("Unexpected GitHub request");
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

test("candidate evidence requires a single successful metadata job and one exact SHA", () => {
  expect(coordinator(["candidate", "12"], read())).toBe(source);
  expect(() => coordinator(["candidate", "12"], read({ "actions/runs/12/jobs": "34\n35" }))).toThrow("ambiguous");
  expect(() => coordinator(["candidate", "12"], read({ "actions/runs/12": "other" }))).toThrow("Release run");
  for (const input of ["", log + log, log.replace(source, source + "c")])
    expect(() => releaseCandidate(input)).toThrow("one validated");
});

test("the staging host only receives the exact official image of the validated candidate", () => {
  const digest = `sha256:${"f".repeat(64)}`;
  const step = `Record release/staging-smoke success (${source}, ${digest})`;
  const image = { name: "Release pipeline / Build candidate sandbox image (linux/amd64)", conclusion: "success" };
  const staging = {
    name: "Release pipeline / Smoke exact release commit on staging / staging",
    steps: [{ name: step }],
  };
  const resolve = (...jobs: unknown[]) =>
    coordinator(["image", "12"], read({ "actions/runs/12/jobs?per_page=100": JSON.stringify([{ jobs }]) }));
  expect(resolve(image, staging)).toBe(`ghcr.io/the-vibe-company/armada-sandbox@${digest}`);
  expect(() => resolve({ ...image, conclusion: "failure" }, staging)).toThrow("image build");
  expect(() => resolve(image, staging, staging)).toThrow("pinned staging");
  expect(() => resolve(image, { ...staging, name: "staging" })).toThrow("pinned staging");
  for (const name of [step.replace(source, other), step.replace(digest, "none"), step + "latest"]) {
    expect(() => resolve(image, { ...staging, steps: [{ name }] })).toThrow("image digest");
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

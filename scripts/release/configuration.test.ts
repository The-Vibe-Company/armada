import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Step = {
  id?: string;
  name?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "continue-on-error"?: boolean;
};
type Job = {
  steps: Step[];
  needs?: string | string[];
  if?: string;
  environment?: string | { name: string; url: string };
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
};
const workflow = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, "../../.github/workflows/release-pipeline.yml"), "utf8"),
) as { jobs: Record<string, Job> };

function script(step: Step | undefined) {
  if (!step?.run) throw new Error("The selected workflow step must execute its preflight");
  return step.run;
}
const configurationScript = script(workflow.jobs["release-configuration"]?.steps[0]);
const productionScript = script(workflow.jobs.production?.steps[0]);

// Execute the workflow preflight without inheriting real credentials.
function execute(command: string, overrides: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "release-configuration-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const calls = join(directory, "calls");
    const output = join(directory, "outputs");
    writeFileSync(calls, "");
    writeFileSync(output, "");
    const result = Bun.spawnSync(["bash", "-eu", "-c", command], {
      cwd: directory,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: directory,
        CALLS: calls,
        RUNNER_TEMP: directory,
        GITHUB_OUTPUT: output,
        ...overrides,
      },
    });
    return {
      code: result.exitCode,
      output: readFileSync(output, "utf8"),
      calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
      message: result.stdout.toString() + result.stderr.toString(),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const commonNames = [
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_DB_PASSWORD",
  "SUPABASE_PROJECT_ID",
  "RAILWAY_TOKEN",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SERVICE_ID",
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
  "ARMADA_SERVER_URL",
];
const stagingNames = ["ARMADA_SMOKE_TOKEN", "ARMADA_SMOKE_CASES", "ARMADA_ORIGIN"];
const commonValues = Object.fromEntries(commonNames.map((key) => [key, "private-configuration-canary"]));
const stagingValues = Object.fromEntries(stagingNames.map((key) => [key, "private-staging-canary"]));

test("release preflight lists all missing names once without disclosing any configuration values", () => {
  for (const role of ["staging", "production"]) {
    const result = execute(configurationScript, { RELEASE_ENVIRONMENT: role });
    const names = role === "staging" ? [...commonNames, ...stagingNames] : commonNames;
    expect(result.code).toBe(1);
    expect(result.message).toBe(`::error::Missing release configuration (${role}): ${names.join(" ")}\n`);
    expect(result.output).toBe("");
    expect(result.calls).toEqual([]);
  }
});

test("staging requires its smoke token, cases and origin in addition to common deployment configuration", () => {
  const result = execute(configurationScript, { RELEASE_ENVIRONMENT: "staging", ...commonValues });
  expect(result.code).toBe(1);
  expect(result.message).toBe(`::error::Missing release configuration (staging): ${stagingNames.join(" ")}\n`);
  expect(result.message).not.toContain("private-configuration-canary");
});

test("complete release configuration succeeds silently for each environment", () => {
  for (const role of ["staging", "production"]) {
    const result = execute(configurationScript, {
      RELEASE_ENVIRONMENT: role,
      ...commonValues,
      ...(role === "staging" ? stagingValues : {}),
    });
    expect(result.code).toBe(0);
    expect(result.message).toBe("");
    expect(result.output).toBe("");
    expect(result.calls).toEqual([]);
  }
});

test("release preflight rejects an unsupported environment before credentials or external commands", () => {
  const result = execute(configurationScript, {
    RELEASE_ENVIRONMENT: "preview",
    ...commonValues,
    ...stagingValues,
  });
  expect(result.code).toBe(1);
  expect(result.message).toBe("::error::Unsupported release configuration environment.\n");
  expect(result.calls).toEqual([]);
});

test("the production consumer rechecks its configuration in its actual first step", () => {
  for (const missing of [false, true]) {
    const result = execute(productionScript, {
      RELEASE_ENVIRONMENT: "production",
      ...commonValues,
      ...(missing ? { SUPABASE_DB_PASSWORD: "", VERCEL_TOKEN: "" } : {}),
    });
    expect(result.code).toBe(missing ? 1 : 0);
    expect(result.message).toBe(
      missing ? "::error::Missing release configuration (production): SUPABASE_DB_PASSWORD VERCEL_TOKEN\n" : "",
    );
    expect(result.output).toBe("");
    expect(result.calls).toEqual([]);
  }
});

test("production approval gates deployment after finalization accepts work or receipts", () => {
  const approval = workflow.jobs["production-approval"];
  expect(approval?.environment).toBe("production-deploy");
  expect(approval?.needs).toEqual(["release-metadata", "finalize-release"]);
  expect(workflow.jobs.production?.needs).toContain("production-approval");
});

const monitor = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, "../../.github/workflows/production-health.yml"), "utf8"),
) as {
  jobs: { health: Job };
};

test("the public health monitor recognizes the deployment target of release and rollback without marking preflight", () => {
  const rollback = Bun.YAML.parse(
    readFileSync(resolve(import.meta.dir, "../../.github/workflows/rollback.yml"), "utf8"),
  ) as { jobs: { restore: Job } };
  const prefix = `\${{ github.server_url }}/\${{ github.repository }}/commit/`;
  expect(workflow.jobs.production?.environment).toEqual({
    name: "production",
    url: `${prefix}\${{ needs.release-metadata.outputs.sha }}`,
  });
  expect(workflow.jobs["release-configuration"]?.environment).toBe(`\${{ matrix.environment }}`);
  expect(rollback.jobs.restore.environment).toEqual({
    name: "production",
    url: `${prefix}\${{ steps.hosts.outputs.sha }}`,
  });
  const restore = readFileSync(resolve(import.meta.dir, "restore-hosts.sh"), "utf8");
  expect(restore).toContain(`printf 'sha=%s\\n' "$target_sha" >> "$GITHUB_OUTPUT"`);
  const condition = monitor.jobs.health.if;
  expect(condition).toContain("github.event.deployment.environment == 'production'");
  expect(condition).toContain("startsWith(github.event.deployment_status.environment_url");
  expect(condition).toContain("ARMADA_PRODUCTION_DEPLOYMENT_ENVIRONMENT");
  expect(condition).toContain("github.event_name != 'deployment_status'");
});

test("recovery and rollback probe the delivered commit even if the workflow ran from another SHA", () => {
  const expected = monitor.jobs.health.steps.find((step) => step.name?.startsWith("Read expected version"));
  const command = `
    GITHUB_ENV="$GITHUB_OUTPUT"
    gh() {
      echo "$2" >> "$CALLS"
      printf '{"version":"1.0.0"}' | base64
    }
    ${script(expected)}`;
  const trigger = "a".repeat(40);
  const target = "b".repeat(40);
  const probe = (url: string) =>
    execute(command, {
      DEPLOYMENT_SHA: trigger,
      PRODUCTION_TARGET_URL: url,
      GITHUB_SERVER_URL: "https://github.com",
      GH_REPO: "org/repo",
    });
  const prefix = "https://github.com/org/repo/commit/";
  expect(expected?.env?.PRODUCTION_TARGET_URL).toContain("github.event.deployment_status.environment_url");
  for (const [url, commit] of [
    [prefix + target, target],
    ["", trigger],
    ["https://service.example", trigger],
  ] as const) {
    const result = probe(url);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([`repos/org/repo/contents/packages/core/package.json?ref=${commit}`]);
    expect(result.output).toContain(`ARMADA_EXPECTED_COMMIT=${commit}`);
  }
  for (const invalid of ["main", target + "?ref=main", target + "\nextra"]) {
    const result = probe(prefix + invalid);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual([]);
  }
});

test("a recovery that reuses check, binary and smoke receipts still reaches production", () => {
  const approval = workflow.jobs["production-approval"]?.if ?? "";
  const production = workflow.jobs.production?.if ?? "";
  expect(approval).toContain("!cancelled()");
  expect(approval).toContain("needs.finalize-release.result == 'success'");
  expect(production).toContain("!cancelled()");
  expect(production).toContain("needs.production-approval.result == 'success'");
});

const caller = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, "../../.github/workflows/release.yml"), "utf8"),
) as { jobs: Record<string, Job> };

test("synchronizing a version PR keeps native PR checks without dispatching a second CI run", () => {
  const ci = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8"));
  const prepare = caller.jobs["release-please"];
  expect(ci).toHaveProperty("on.pull_request");
  expect(ci).toHaveProperty("on.merge_group");
  expect(prepare?.permissions?.actions).not.toBe("write");
  const sync = prepare?.steps.find((step) => step.run?.includes("bun install --lockfile-only"));
  expect(sync?.run).toContain('git push origin "HEAD:$RELEASE_BRANCH"');
  expect(prepare?.steps.map((step) => step.run).join("\n")).not.toMatch(/workflow run|\/dispatches/);
});

test("the publishing token can write version PR labels through the reusable workflow", () => {
  expect(caller.jobs["release-pipeline"]?.permissions?.["pull-requests"]).toBe("write");
  expect(workflow.jobs["finalize-release"]?.permissions?.["pull-requests"]).toBe("write");
});

test("production approval requires publication verification even if PR labelling fails", () => {
  const steps = workflow.jobs["finalize-release"]?.steps ?? [];
  const verify = steps.findIndex((step) => step.name === "Verify the published release and tag");
  const reconcile = steps.findIndex((step) => step.id === "reconcile");
  expect(verify).toBeGreaterThanOrEqual(0);
  expect(reconcile).toBeGreaterThan(verify);
  expect(steps[verify]?.["continue-on-error"]).not.toBe(true);
  expect(steps[reconcile]?.["continue-on-error"]).toBe(true);
});

test("binary and publish jobs use the validated release version for npm artifacts", () => {
  const binary = workflow.jobs.binary;
  const publish = workflow.jobs.publish;
  if (!binary || !publish) throw new Error("Missing binary or publish job");

  const collection = binary.steps.find((step) => step.name === "Collect smoke-tested npm tarballs");
  const artifact = binary.steps.find((step) => step.with?.path === "dist/npm-artifact");
  const download = publish.steps.find((step) => step.with?.path === "dist/tarballs");
  const version = `\${{ needs.release-metadata.outputs.version }}`;

  expect(workflow.jobs["release-metadata"]?.outputs?.version).toBeTruthy();
  expect(binary.needs).toContain("release-metadata");
  expect(publish.needs).toContain("release-metadata");
  expect(collection?.env?.VERSION).toBe(version);
  expect(publish.env?.VERSION).toBe(version);
  const sha = `\${{ needs.release-metadata.outputs.sha }}`;
  expect(artifact?.with?.name).toBe(`npm-tarballs-${version}-${sha}-\${{ matrix.target }}`);
  expect(download?.with?.pattern).toBe(`npm-tarballs-${version}-${sha}-*`);
});

const verifiedPublish = workflow.jobs.publish?.steps.find((step) => step.id === "verified-npm-publish");

test.each(["intact", "tampered", "incomplete artifact"])("npm verifies tarballs before publish (%s)", (scenario) => {
  const directory = mkdtempSync(join(tmpdir(), "release-tarballs-"));
  try {
    const tarballDir = join(directory, "dist/tarballs");
    mkdirSync(tarballDir, { recursive: true });
    const toolsDir = join(directory, ".release-tools/scripts");
    mkdirSync(toolsDir, { recursive: true });
    writeFileSync(join(toolsDir, "publish-npm.sh"), 'printf "publish %s\\n" "$@"\n');

    const version = "1.2.3";
    const prefix = "the-vibe-company-armada";
    for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const packages =
        target === "linux-x64" ? [`${prefix}-${target}`, prefix, `${prefix}-sdk`] : [`${prefix}-${target}`];
      const entries = packages.flatMap((name) => {
        const filename = `${name}-${version}.tgz`;
        if (name === prefix && scenario === "incomplete artifact") return [];
        writeFileSync(join(tarballDir, filename), name === prefix && scenario === "tampered" ? "changed" : name);
        return [`${new Bun.CryptoHasher("sha256").update(name).digest("hex")}  ${filename}\n`];
      });
      writeFileSync(join(tarballDir, `SHA256SUMS-${target}`), entries.join(""));
    }

    const shasum = Bun.which("shasum");
    if (!shasum) throw new Error("The release tarball check requires shasum.");
    const result = Bun.spawnSync(["bash", "-c", script(verifiedPublish)], {
      cwd: directory,
      env: { PATH: `/usr/bin:/bin:${dirname(shasum)}`, VERSION: version },
    });
    if (scenario === "intact") {
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim().split("\n")).toHaveLength(6);
    } else {
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).not.toContain("publish ");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("candidate configuration failure blocks production migrations", () => {
  const steps = workflow.jobs.production?.steps ?? [];
  const validate = steps.findIndex((step) => step.run?.includes("armada-server --check-config"));
  const deploy = steps.findIndex((step) => step.run?.includes("/deploy-production.sh"));
  expect(validate).toBeGreaterThanOrEqual(0);
  expect(deploy).toBeGreaterThan(validate);
  expect(steps[validate]?.["continue-on-error"]).not.toBe(true);
});

const validation = script(
  workflow.jobs.production?.steps.find((step) => step.run?.includes("armada-server --check-config")),
);

test.each(["none", "source", "archive", "build", "install", "config", "device"])(
  "production joins client installation and image build before reading configuration (%s)",
  (failure) => {
    const result = execute(
      `git() {
         if [[ "$1" == rev-parse ]]; then echo pinned; return; fi
         [[ "$1" == archive && "$2" == pinned && "$FAILURE" != archive ]]
       }
       npm() {
         echo install >> "$CALLS"
         [[ "$1" == install && "$BASHPID" != "$$" && "$FAILURE" != install ]]
       }
       docker() {
         if [[ "$1" == build ]]; then
           echo build >> "$CALLS"
           [[ "$FAILURE" != build ]]
         else
           echo validate >> "$CALLS"
           [[ "$FAILURE" != config ]]
         fi
       }
       railway() { echo read >> "$CALLS"; }
       timeout() { shift; "$@"; }
       bun() { echo device >> "$CALLS"; [[ "$FAILURE" != device ]]; }
       ${validation}`,
      { ...commonValues, RELEASE_SHA: failure === "source" ? "wrong" : "pinned", FAILURE: failure },
    );
    expect(result.code === 0).toBe(failure === "none");
    if (failure === "source") expect(result.calls).toEqual([]);
    else {
      expect(result.calls.slice(0, 2).sort()).toEqual(["build", "install"]);
      if (["install", "archive", "build"].includes(failure)) expect(result.calls).toHaveLength(2);
      else {
        expect(result.calls).toContain("validate");
        expect(result.calls.includes("device")).toBe(failure !== "config");
      }
    }
  },
);

test("device login configuration is checked before staging and production deployment", () => {
  const stagingWorkflow = Bun.YAML.parse(
    readFileSync(resolve(import.meta.dir, "../../.github/workflows/staging-gated-production.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };

  for (const steps of [workflow.jobs.production?.steps ?? [], stagingWorkflow.jobs.staging?.steps ?? []]) {
    const check = steps.findIndex((step) => step.run?.includes("/device-login-configuration.ts"));
    const deploy = steps.findIndex((step) => step.run?.includes("/deploy-production.sh"));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(deploy).toBeGreaterThan(check);
    expect(steps[check]?.["continue-on-error"]).not.toBe(true);
  }
});

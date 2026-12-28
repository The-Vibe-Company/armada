import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "deploy-production.sh");
const repoMigrationsDir = resolve(import.meta.dir, "../../supabase/migrations");
const recoveryVersion = "14.29.2";
const recoverySha = "0ed94aa59e399a506ac2f69430fb96f5f2278232";
const targetMigrationFile = "20261227121109_jobs_sandbox_hash_idx.sql";
const targetMigrationVersion = "20261227121109";

// Exercise the real shell entrypoint; fake only external provider executables.
function deploy(failure = "", missing = "", pinVersion?: string, source = "", production = false) {
  const dir = mkdtempSync(join(tmpdir(), "release-deploy-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const run = (args: string[]) => {
      const result = Bun.spawnSync(args, { cwd: dir });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    run(["git", "init", "--quiet"]);
    writeFileSync(join(dir, "package.json"), '{"version":"1.2.3"}');
    mkdirSync(join(dir, "packages/core/src"), { recursive: true });
    writeFileSync(join(dir, "packages/core/src/official-sandbox-image.json"), "null");
    mkdirSync(join(dir, "packages/mcp-server/src"), { recursive: true });
    writeFileSync(join(dir, "packages/mcp-server/src/source-identity.json"), '{"commit":null}');
    run(["git", "add", "package.json", "packages"]);
    run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]);
    const sha = run(["git", "rev-parse", "HEAD"]);
    if (pinVersion)
      writeFileSync(
        join(dir, "packages/core/src/official-sandbox-image.json"),
        JSON.stringify({
          version: pinVersion,
          image: `ghcr.io/the-vibe-company/armada-sandbox@sha256:${"a".repeat(64)}`,
        }),
      );
    const log = join(dir, "calls");
    writeFileSync(join(dir, "outputs"), "");
    const executable = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    const actualGit = Bun.which("git");
    if (!actualGit) throw new Error("git is required for the fixture");
    executable(
      "git",
      `if [[ "$1" == ls-remote ]]; then printf '%s\\trefs/heads/main\\n' "$REMOTE_HEAD"; else exec ${JSON.stringify(actualGit)} "$@"; fi`,
    );
    const handshake = !failure || failure === "wrong-commit";
    if (handshake) run(["mkfifo", join(dir, "build-ready")]);
    executable("supabase", 'echo "supabase $*" >> "$CALLS"; [[ "$FAILURE" != migrations ]]');
    executable(
      "railway",
      `echo "railway $*" >> "$CALLS"
if [[ "$1" == up ]]; then
  jq -e --arg sha "$RELEASE_SHA" ' .commit == $sha' packages/mcp-server/src/source-identity.json >/dev/null
  if [[ -n "$PIN_VERSION" ]]; then
    jq -e '.version == "1.2.3" and (.image | endswith("${"a".repeat(64)}"))' packages/core/src/official-sandbox-image.json >/dev/null
  fi
  echo '{"deploymentId":"selected"}'
else
  if [[ -p "$HOME/build-ready" && ! -e "$HOME/build-seen" ]]; then
    read -r -u 3
    : > "$HOME/build-seen"
  fi
  # A transient provider or decode failure on the first poll only.
  if [[ "$FAILURE" == list-* && ! -e "$HOME/list-failed" ]]; then
    : > "$HOME/list-failed"
    echo 'Failed to fetch: error decoding response body' >&2
    if [[ "$FAILURE" == list-failed ]]; then exit 1; fi
    echo 'not json'
    exit 0
  fi
  # Another deployment being healthy must not let this release continue.
  if [[ "$FAILURE" == server ]]; then status=FAILED; else status=SUCCESS; fi
  printf '[{"id":"other","status":"SUCCESS"},{"id":"selected","status":"%s"}]' "$status"
fi`,
    );
    executable(
      "curl",
      `echo curl >> "$CALLS"
if [[ "$FAILURE" == wrong-commit ]]; then printf '{"ok":true,"version":"1.2.3","commit":"%s"}' "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; elif [[ "$FAILURE" == health ]]; then echo '{"ok":true,"version":"0.0.0"}'; else printf '{"ok":true,"version":"1.2.3","commit":"%s"}' "$RELEASE_SHA"; fi`,
    );
    executable(
      "vercel",
      `echo "vercel $*" >> "$CALLS"
if [[ -p "$HOME/build-ready" && "$1" == build ]]; then
  echo ready >&3
fi
[[ "$FAILURE" != "dashboard-$1" ]]`,
    );
    executable("sleep", ":");
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: log,
      FAILURE: failure,
      PIN_VERSION: pinVersion ?? "",
      // A legacy environment flag must not restore the retired missing-token path.
      DEPLOYMENT_ENVIRONMENT: "staging",
      RELEASE_ENVIRONMENT: production ? "production" : "staging",
      HOME: dir,
      RELEASE_SHA: sha,
      REMOTE_HEAD: source === "current" ? sha : source === "unresolved" ? "invalid" : "b".repeat(40),
      STAGING_LATEST_ONLY: source && source !== "pinned" ? "true" : "false",
      GITHUB_OUTPUT: join(dir, "outputs"),
      RELEASE_VERSION: "1.2.3",
      ARMADA_SERVER_URL: "https://server.example.invalid",
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
    };
    for (const key of [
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
    ])
      env[key] = "fixture";
    delete env[missing];
    const args = handshake
      ? ["bash", "-c", 'exec 3<> "$HOME/build-ready"; exec bash "$1"', "fixture", script]
      : ["bash", script];
    // The FIFO establishes order. The timeout only guards a regression deadlock.
    const result = Bun.spawnSync(args, { cwd: dir, env, ...(handshake ? { timeout: 30_000 } : {}) });
    let calls = "";
    try {
      calls = readFileSync(log, "utf8");
    } catch {
      /* No provider invoked. */
    }
    return {
      code: result.exitCode,
      calls,
      output: readFileSync(join(dir, "outputs"), "utf8"),
      error: result.stderr.toString(),
      stdout: result.stdout.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each(["staging", "production"])(
  "%s builds locally while Railway is pending and publishes after exact health",
  (environment) => {
    const result = deploy("", "", undefined, "", environment === "production");
    expect(result.code).toBe(0);
    expect(result.calls).toMatch(/^(supabase [^\n]+\n){5}railway up /);
    expect(result.calls).toContain("railway deployment list");
    expect(result.calls).toContain("vercel pull --yes --environment=production");
    expect(result.calls).toMatch(/vercel build --prod\n(?:[^\n]*\n)*curl\nvercel deploy --prebuilt --prod --yes/);
    expect(result.calls).not.toContain("--token");
    expect(result.stdout.match(/completed in \d+s/g)).toHaveLength(4);
    const failed = deploy("wrong-commit", "", undefined, "", environment === "production");
    expect(failed.code).not.toBe(0);
    expect(failed.calls).toContain("vercel build --prod");
    expect(failed.calls).not.toContain("vercel deploy");
    expect(failed.stdout).not.toContain("Railway upload through exact public health completed");
  },
);

test.each([
  ["staging", "list-failed"],
  ["production", "list-failed"],
  ["staging", "list-unparseable"],
] as const)("%s retries a transient %s Railway deployment list and completes", (environment, failure) => {
  const result = deploy(failure, "", undefined, "", environment === "production");
  expect(result.code).toBe(0);
  expect(result.calls.match(/railway deployment list/g)).toHaveLength(2);
  expect(result.calls).toContain("vercel deploy --prebuilt");
  expect(result.stdout).toContain("Railway deployment list failed or was unparseable; retrying until the deadline.");
});

test.each(["migrations", "server", "health", "dashboard-pull", "dashboard-build", "dashboard-deploy"])(
  "%s failure stops later release stages",
  (failure) => {
    const result = deploy(failure);
    expect(result.code).not.toBe(0);
    if (failure === "migrations") {
      expect(result.calls).not.toMatch(/railway|vercel/);
    } else if (failure === "server" || failure === "health") {
      expect(result.calls).toContain("vercel build --prod");
      expect(result.calls).not.toContain("vercel deploy");
    }
    if (failure === "dashboard-pull") expect(result.calls).not.toContain("vercel build");
    if (failure === "dashboard-pull" || failure === "dashboard-build")
      expect(result.calls).not.toContain("vercel deploy");
  },
);

test.each(["VERCEL_TOKEN", "RAILWAY_TOKEN", "RAILWAY_SERVICE_ID"])(
  "missing %s fails before any deployment mutation",
  (key) => {
    const result = deploy("", key);
    expect(result.code).not.toBe(0);
    expect(result.calls).toBe("");
    expect(result.error).toContain(`Missing deployment environment secret/configuration: ${key}`);
  },
);

test.each(["current", "stale", "pinned", "unresolved"])(
  "%s source only supersedes ordinary queued main deployments",
  (source) => {
    const result = deploy("", "", undefined, source);
    expect(result.code).toBe(source === "unresolved" ? 1 : 0);
    if (source === "stale" || source === "unresolved") expect(result.calls).toBe("");
    else expect(result.calls).toContain("vercel deploy --prebuilt");
    if (source === "stale") expect(result.output).toContain("superseded=true");
  },
);

// The generated pin must survive git archive, and a foreign release must never reach a provider.
test("deployment carries only a matching generated official-image pin into the source archive", () => {
  expect(deploy("", "", "1.2.3").code).toBe(0);
  const wrong = deploy("", "", "0.0.1");
  expect(wrong.code).not.toBe(0);
  expect(wrong.calls).toBe("");
  expect(wrong.error).toContain("Official sandbox image pin does not match");
});

function deployRecovery(
  options: {
    envOverrides?: Record<string, string | undefined>;
    psqlExit?: number;
    psqlStdout?: string;
    psqlStderr?: string;
    poolerUrl?: string;
    projectRefFile?: string;
    remoteVersions?: string[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "release-deploy-recovery-"));
  try {
    const bin = join(dir, "bin");
    const receiptDir = join(dir, "receipts");
    mkdirSync(bin);
    mkdirSync(receiptDir);
    const run = (args: string[]) => {
      const result = Bun.spawnSync(args, { cwd: dir });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    run(["git", "init", "--quiet"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: recoveryVersion }));
    mkdirSync(join(dir, "packages/core/src"), { recursive: true });
    writeFileSync(join(dir, "packages/core/src/official-sandbox-image.json"), "null");
    mkdirSync(join(dir, "packages/mcp-server/src"), { recursive: true });
    writeFileSync(join(dir, "packages/mcp-server/src/source-identity.json"), '{"commit":null}');
    const migrationsDir = join(dir, "supabase/migrations");
    mkdirSync(migrationsDir, { recursive: true });
    const migrationFiles = readdirSync(repoMigrationsDir)
      .filter((name) => name.endsWith(".sql") && name <= targetMigrationFile)
      .sort();
    for (const file of migrationFiles) {
      if (file === targetMigrationFile) {
        writeFileSync(join(migrationsDir, file), readFileSync(join(repoMigrationsDir, file)));
      } else {
        writeFileSync(join(migrationsDir, file), "");
      }
    }
    const allVersions = migrationFiles.map((file) => file.slice(0, 14));
    const predecessors = allVersions.filter((version) => version !== targetMigrationVersion);
    const remoteSet = new Set(options.remoteVersions ?? predecessors);
    const historyLines = [
      "Local          | Remote         | Time (UTC)",
      "---------------+----------------+---------------------",
      ...allVersions.map(
        (version) => `${version} | ${remoteSet.has(version) ? version : "              "} | ${version}`,
      ),
    ];
    const historyFile = join(dir, "history-table");
    writeFileSync(historyFile, `${historyLines.join("\n")}\n`);
    run(["git", "add", "package.json", "packages", "supabase"]);
    run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]);
    const log = join(dir, "calls");
    const psqlEnvFile = join(dir, "psql-env");
    const psqlArgsFile = join(dir, "psql-args");
    const psqlRanFile = join(dir, "psql-ran");
    writeFileSync(join(dir, "outputs"), "");
    const executable = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    const actualGit = Bun.which("git");
    const actualBun = Bun.which("bun");
    if (!actualGit || !actualBun) throw new Error("git and bun are required for the fixture");
    const projectRef = "prodref0123456789012";
    const poolerUrl =
      options.poolerUrl ?? `postgresql://postgres.${projectRef}@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
    const projectRefFile = options.projectRefFile ?? projectRef;
    executable(
      "bun",
      `if [[ "\${1:-}" == */stage-skip.ts && ("\${2:-}" == dashboard || "\${2:-}" == dashboard-id) ]]; then
  echo dpl_fixture123
  exit 0
fi
exec ${JSON.stringify(actualBun)} "$@"`,
    );
    executable(
      "git",
      `if [[ "$1" == rev-parse && "\${2:-}" == HEAD ]]; then
  printf '%s\\n' "$RELEASE_SHA"
elif [[ "$1" == archive ]]; then
  exec ${JSON.stringify(actualGit)} archive HEAD
else
  exec ${JSON.stringify(actualGit)} "$@"
fi`,
    );
    executable(
      "supabase",
      `echo "supabase $*" >> ${JSON.stringify(log)}
if [[ "$1" == link ]]; then
  mkdir -p supabase/.temp
  printf '%s\\n' ${JSON.stringify(projectRefFile)} > supabase/.temp/project-ref
  printf '%s\\n' ${JSON.stringify(poolerUrl)} > supabase/.temp/pooler-url
elif [[ "$1" == migration && "$2" == list ]]; then
  cat ${JSON.stringify(historyFile)}
elif [[ "$1" == db && "$2" == push && "\${4:-}" == --yes ]]; then
  if [[ ! -f ${JSON.stringify(psqlRanFile)} ]]; then
    echo "ERROR: canceling statement due to statement timeout (SQLSTATE 57014)" >&2
    exit 1
  fi
fi`,
    );
    executable(
      "psql",
      `echo "psql $*" >> ${JSON.stringify(log)}
printf '%s\\n' "$*" > ${JSON.stringify(psqlArgsFile)}
env | sort > ${JSON.stringify(psqlEnvFile)}
cat >/dev/null
: > ${JSON.stringify(psqlRanFile)}
${options.psqlStdout !== undefined ? `printf '%s\\n' ${JSON.stringify(options.psqlStdout)}` : "printf 'ARMADA_ONLINE_INDEX_OK:CREATED_AND_RECORDED\\n'"}
${options.psqlStderr !== undefined ? `printf '%s\\n' ${JSON.stringify(options.psqlStderr)} >&2` : ""}
exit ${options.psqlExit ?? 0}`,
    );
    executable(
      "railway",
      `echo "railway $*" >> ${JSON.stringify(log)}
if [[ "$1" == up ]]; then
  echo '{"deploymentId":"selected"}'
else
  printf '[{"id":"selected","status":"SUCCESS"}]'
fi`,
    );
    executable(
      "curl",
      `echo curl >> ${JSON.stringify(log)}
printf '{"ok":true,"version":"%s","commit":"%s"}' "$RELEASE_VERSION" "$RELEASE_SHA"`,
    );
    executable(
      "vercel",
      `echo "vercel $*" >> ${JSON.stringify(log)}\nif [[ "$1" == deploy ]]; then echo "https://dash.example.invalid"; fi`,
    );
    executable("sleep", ":");
    const baseEnv: Record<string, string | undefined> = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      RELEASE_ENVIRONMENT: "production",
      RELEASE_RESUME: "true",
      RELEASE_RECEIPT_DIR: receiptDir,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "The-Vibe-Company/armada",
      RELEASE_VERSION: recoveryVersion,
      RELEASE_SHA: recoverySha,
      ARMADA_SERVER_URL: "https://server.example.invalid",
      GITHUB_OUTPUT: join(dir, "outputs"),
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      SUPABASE_ACCESS_TOKEN: "fixture-sb-access",
      SUPABASE_DB_PASSWORD: "fixture-db-password-canary",
      SUPABASE_PROJECT_ID: projectRef,
      RAILWAY_TOKEN: "fixture-railway-secret",
      RAILWAY_PROJECT_ID: "fixture-rp",
      RAILWAY_ENVIRONMENT_ID: "fixture-re",
      RAILWAY_SERVICE_ID: "fixture-rs",
      VERCEL_TOKEN: "fixture-vercel-secret",
      VERCEL_ORG_ID: "fixture-vo",
      VERCEL_PROJECT_ID: "fixture-vp",
      PGOPTIONS: "-c default_transaction_read_only=on",
      ...options.envOverrides,
    };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) env[key] = value;
    }
    const result = Bun.spawnSync(["bash", script], { cwd: dir, env });
    const safeRead = (path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    };
    return {
      code: result.exitCode,
      calls: safeRead(log),
      psqlEnv: safeRead(psqlEnvFile),
      psqlArgs: safeRead(psqlArgsFile),
      stdout: result.stdout.toString(),
      error: result.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("authorized 14.29.2 production recovery runs online jobs index step via psql between dry-run and db push", () => {
  const result = deployRecovery();
  expect(result.code).toBe(0);
  expect(result.calls).toMatch(
    /supabase db push --linked --dry-run\npsql -X -w -v ON_ERROR_STOP=1[^\n]*\nsupabase db push --linked --yes\n/,
  );
  expect(result.psqlArgs).not.toContain("pooler.supabase.com");
  expect(result.psqlArgs).not.toContain("fixture-db-password-canary");
  expect(result.psqlEnv).toContain("PGSSLMODE=require");
  expect(result.psqlEnv).toContain("PGHOST=aws-0-us-east-1.pooler.supabase.com");
  expect(result.psqlEnv).toContain("PGPORT=5432");
  expect(result.psqlEnv).toContain("PGDATABASE=postgres");
  expect(result.psqlEnv).toContain("PGUSER=postgres.prodref0123456789012");
  expect(result.psqlEnv).toContain("PGPASSWORD=fixture-db-password-canary");
  expect(result.psqlEnv).not.toContain("RAILWAY_TOKEN");
  expect(result.psqlEnv).not.toContain("VERCEL_TOKEN");
  expect(result.psqlEnv).not.toContain("SUPABASE_ACCESS_TOKEN");
  expect(result.psqlEnv).not.toContain("PGOPTIONS");
  expect(result.stdout + result.error).not.toContain("fixture-db-password-canary");
  expect(result.stdout + result.error).not.toContain("pooler.supabase.com");
});

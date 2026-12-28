import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ONLINE_INDEX_PIN } from "./online-jobs-index";

const script = resolve(import.meta.dir, "deploy-production.sh");
const repoMigrationsDir = resolve(import.meta.dir, "../../supabase/migrations");

// Exercise the real shell entrypoint; fake only external provider executables.
function deploy(
  failure = "",
  missing = "",
  pinVersion?: string,
  source = "",
  production = false,
  recovery?: {
    envOverrides?: Record<string, string | undefined>;
    psqlExit?: number;
    psqlStderr?: string;
    failPush?: boolean;
  },
) {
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
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ version: recovery ? ONLINE_INDEX_PIN.version : "1.2.3" }),
    );
    mkdirSync(join(dir, "packages/core/src"), { recursive: true });
    writeFileSync(join(dir, "packages/core/src/official-sandbox-image.json"), "null");
    mkdirSync(join(dir, "packages/mcp-server/src"), { recursive: true });
    writeFileSync(join(dir, "packages/mcp-server/src/source-identity.json"), '{"commit":null}');
    if (recovery) {
      const mDir = join(dir, "supabase/migrations");
      mkdirSync(mDir, { recursive: true });
      const files = readdirSync(repoMigrationsDir)
        .filter((n) => n.endsWith(".sql") && n <= ONLINE_INDEX_PIN.migrationFile)
        .sort();
      const target = readFileSync(join(repoMigrationsDir, ONLINE_INDEX_PIN.migrationFile));
      for (const f of files) writeFileSync(join(mDir, f), f === ONLINE_INDEX_PIN.migrationFile ? target : "");
      const rows = files.map((f) => {
        const v = f.slice(0, 14);
        return `${v} | ${v === ONLINE_INDEX_PIN.migrationVersion ? "" : v} | 0`;
      });
      writeFileSync(
        join(dir, "history-table"),
        `Local | Remote | Time (UTC)\n------+--------+-----------\n${rows.join("\n")}`,
      );
      run(["git", "add", "supabase"]);
    }
    run(["git", "add", "package.json", "packages"]);
    run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]);
    const sha = recovery ? ONLINE_INDEX_PIN.sha : run(["git", "rev-parse", "HEAD"]);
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
      recovery
        ? `if [[ "$1" == rev-parse && "\${2:-}" == HEAD ]]; then printf '%s\\n' "$RELEASE_SHA"; elif [[ "$1" == archive ]]; then exec ${JSON.stringify(actualGit)} archive HEAD; else exec ${JSON.stringify(actualGit)} "$@"; fi`
        : `if [[ "$1" == ls-remote ]]; then printf '%s\\trefs/heads/main\\n' "$REMOTE_HEAD"; else exec ${JSON.stringify(actualGit)} "$@"; fi`,
    );
    const handshake = !recovery && (!failure || failure === "wrong-commit");
    if (handshake) run(["mkfifo", join(dir, "build-ready")]);
    const ref = "prodref0123456789012";
    const poolerUrl = `postgresql://postgres.${ref}@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
    if (recovery) {
      const actualBun = Bun.which("bun")!;
      mkdirSync(join(dir, "receipts"));
      executable(
        "bun",
        `if [[ "\${1:-}" == */stage-skip.ts && "\${2:-}" == dashboard* ]]; then echo dpl_fixture123; exit 0; fi; exec ${JSON.stringify(actualBun)} "$@"`,
      );
      executable(
        "psql",
        `echo "psql $*" >> ${JSON.stringify(log)}; printf '%s\\n' "$*" > ${JSON.stringify(join(dir, "psql-args"))}; env | sort > ${JSON.stringify(join(dir, "psql-env"))}; cat >/dev/null; : > ${JSON.stringify(join(dir, "psql-ran"))}\n${recovery.psqlStderr ? `printf '%s\\n' ${JSON.stringify(recovery.psqlStderr)} >&2` : "printf 'ARMADA_ONLINE_INDEX_OK:CREATED_AND_RECORDED\\n'"}; exit ${recovery.psqlExit ?? 0}`,
      );
    }
    executable(
      "supabase",
      recovery
        ? `echo "supabase $*" >> ${JSON.stringify(log)}\nif [[ "$1" == link ]]; then mkdir -p supabase/.temp; printf '%s\\n' ${JSON.stringify(ref)} > supabase/.temp/project-ref; printf '%s\\n' ${JSON.stringify(poolerUrl)} > supabase/.temp/pooler-url\nelif [[ "$1" == migration && "$2" == list ]]; then cat ${JSON.stringify(join(dir, "history-table"))}\nelif [[ "$1" == db && "$2" == push && "\${4:-}" == --yes && ${(recovery.failPush ?? true) ? "true" : "false"} == true && ! -f ${JSON.stringify(join(dir, "psql-ran"))} ]]; then echo "SQLSTATE 57014" >&2; exit 1; fi`
        : 'echo "supabase $*" >> "$CALLS"; [[ "$FAILURE" != migrations ]]',
    );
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
if [[ "$FAILURE" == wrong-commit ]]; then printf '{"ok":true,"version":"1.2.3","commit":"%s"}' "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; elif [[ "$FAILURE" == health ]]; then echo '{"ok":true,"version":"0.0.0"}'; else printf '{"ok":true,"version":"%s","commit":"%s"}' "$RELEASE_VERSION" "$RELEASE_SHA"; fi`,
    );
    executable(
      "vercel",
      `echo "vercel $*" >> "$CALLS"
if [[ -p "$HOME/build-ready" && "$1" == build ]]; then
  echo ready >&3
fi
if [[ "$1" == deploy && -n "\${RELEASE_RECEIPT_DIR:-}" ]]; then echo "https://dash.example.invalid"; fi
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
      RELEASE_ENVIRONMENT: production || recovery ? "production" : "staging",
      HOME: dir,
      RELEASE_SHA: sha,
      REMOTE_HEAD: source === "current" ? sha : source === "unresolved" ? "invalid" : "b".repeat(40),
      STAGING_LATEST_ONLY: source && source !== "pinned" ? "true" : "false",
      GITHUB_OUTPUT: join(dir, "outputs"),
      RELEASE_VERSION: recovery ? ONLINE_INDEX_PIN.version : "1.2.3",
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
    if (recovery) {
      const rec = `RELEASE_RESUME=true GITHUB_ACTIONS=true GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=The-Vibe-Company/armada SUPABASE_PROJECT_ID=${ref} SUPABASE_DB_PASSWORD=fixture-db-password-canary PGOPTIONS=-c`;
      for (const pair of rec.split(" ")) {
        const [k, v] = pair.split("=");
        env[k!] = v!;
      }
      env.RELEASE_RECEIPT_DIR = join(dir, "receipts");
      for (const [k, v] of Object.entries(recovery.envOverrides ?? {})) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    delete env[missing];
    const args = handshake
      ? ["bash", "-c", 'exec 3<> "$HOME/build-ready"; exec bash "$1"', "fixture", script]
      : ["bash", script];
    // The FIFO establishes order. The timeout only guards a regression deadlock.
    const result = Bun.spawnSync(args, { cwd: dir, env, ...(handshake ? { timeout: 30_000 } : {}) });
    const safeRead = (path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        /* No provider invoked. */
        return "";
      }
    };
    return {
      code: result.exitCode,
      calls: safeRead(log),
      psqlEnv: safeRead(join(dir, "psql-env")),
      psqlArgs: safeRead(join(dir, "psql-args")),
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

test("authorized 14.29.2 production recovery runs online jobs index step via psql between dry-run and db push", () => {
  const r = deploy("", "", undefined, "", true, {});
  expect(r.code).toBe(0);
  expect(r.calls).toMatch(
    /supabase db push --linked --dry-run\npsql -X -w -v ON_ERROR_STOP=1[^\n]*\nsupabase db push --linked --yes\n/,
  );
  expect(r.psqlArgs).not.toMatch(/pooler\.supabase\.com|fixture-db-password-canary/);
  const expectEnv =
    "PGSSLMODE=require PGHOST=aws-0-us-east-1.pooler.supabase.com PGPORT=5432 PGDATABASE=postgres PGUSER=postgres.prodref0123456789012 PGPASSWORD=fixture-db-password-canary";
  for (const line of expectEnv.split(" ")) expect(r.psqlEnv).toContain(line);
  expect(r.psqlEnv).not.toMatch(/RAILWAY_TOKEN|VERCEL_TOKEN|SUPABASE_ACCESS_TOKEN|PGOPTIONS/);
  expect(r.stdout + r.error).not.toMatch(/fixture-db-password-canary|pooler\.supabase\.com/);
});

test("online jobs index recovery is unreachable outside exact 14.29.2 production dispatch and fails closed on psql error", () => {
  for (const pair of "RELEASE_ENVIRONMENT=staging GITHUB_EVENT_NAME=push RELEASE_VERSION=14.29.3 RELEASE_RESUME=false".split(
    " ",
  )) {
    const [k, v] = pair.split("=");
    const skipped = deploy("", "", undefined, "", true, { envOverrides: { [k!]: v }, failPush: false });
    expect(skipped.code).toBe(0);
    expect(skipped.calls).not.toContain("psql ");
  }
  const failed = deploy("", "", undefined, "", true, {
    psqlExit: 3,
    psqlStderr: "ERROR: ARMADA_ONLINE_INDEX_ERR:INVALID_OR_UNREADY_INDEX raw-secret-stderr",
  });
  expect(failed.code).not.toBe(0);
  expect(failed.calls).not.toMatch(/supabase db push --linked --yes|railway|vercel/);
  expect(failed.error).toContain("INVALID_OR_UNREADY_INDEX");
  expect(failed.error).not.toContain("raw-secret-stderr");
});

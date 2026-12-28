import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseMigrationHistory } from "./staging-migration-history";

export const ONLINE_INDEX_PIN = {
  version: "14.29.2",
  sha: "0ed94aa59e399a506ac2f69430fb96f5f2278232",
  repository: "The-Vibe-Company/armada",
  ref: "refs/heads/main",
  migrationVersion: "20261227121109",
  migrationName: "jobs_sandbox_hash_idx",
  migrationFile: "20261227121109_jobs_sandbox_hash_idx.sql",
  migrationSha256: "6d27aca0e39c438cd6c4954786fa58ec9e647af7615c2e550b3cbf1c3d2a2cf8",
  predecessorCount: 325,
  predecessorMax: "20261226174111",
  predecessorSha256: "af679c1219720ee9aff1c2e481e8c4f766e92d4c1bd4bb51b1278aa5c6c1dc2b",
  statements: [
    "begin",
    "set local lock_timeout = '150ms'",
    "set local statement_timeout = '500ms'",
    "create index jobs_sandbox_hash_idx\n  on public.jobs using hash (sandbox_id)\n  where sandbox_id is not null",
    "commit",
  ],
} as const;

const p = ONLINE_INDEX_PIN;
const refRe = /^[a-z0-9]{6,32}$/;
const migRe = /^(\d{14})_[^/]+\.sql$/;
const uriRe =
  /^(?:postgresql|postgres):\/\/(postgres\.[a-z0-9]{6,32})@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.pooler\.supabase\.com):5432\/postgres$/;
const knownErrors = new Set(
  "NOT_PRIMARY ADVISORY_LOCK_BUSY HISTORY_TABLE_INVALID HISTORY_DRIFT TARGET_HISTORY_MISMATCH JOBS_TABLE_INVALID UNEXPECTED_OWNERSHIP INVALID_OR_UNREADY_INDEX INDEX_DEFINITION_MISMATCH OBJECT_CONFLICT MISSING_INDEX_WITH_HISTORY BUILD_VERIFICATION_FAILED HISTORY_WRITE_CONFLICT".split(
    " ",
  ),
);
const okStatuses = new Set(["CREATED_AND_RECORDED", "ADOPTED_AND_RECORDED", "ALREADY_VERIFIED"]);
const pgErrors: readonly [RegExp, string][] = [
  [/55P03|could not obtain lock/i, "LOCK_NOT_AVAILABLE"],
  [/lock timeout/i, "LOCK_TIMEOUT"],
  [/57014|statement timeout|canceling statement/i, "STATEMENT_TIMEOUT"],
  [/23505|duplicate key value/i, "HISTORY_WRITE_CONFLICT"],
  [/42P07|already exists/i, "OBJECT_CONFLICT"],
];
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function readRegular(path: string, label: string, load = true) {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error(`Missing required ${label}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Invalid ${label}: expected regular file`);
  return load ? readFileSync(path, "utf8") : "";
}

export function isOnlineJobsIndexEligible(env: Record<string, string | undefined>) {
  const req = `RELEASE_ENVIRONMENT=production RELEASE_RESUME=true GITHUB_ACTIONS=true GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=${p.ref} GITHUB_REPOSITORY=${p.repository} RELEASE_VERSION=${p.version} RELEASE_SHA=${p.sha}`;
  for (const pair of req.split(" ")) {
    const [k, v] = pair.split("=");
    if (env[k!] !== v) return { eligible: false as const, reason: `${k} mismatch` };
  }
  if (!env.RELEASE_RECEIPT_DIR?.trim()) return { eligible: false as const, reason: "RELEASE_RECEIPT_DIR required" };
  for (const k of ["STAGING_FORWARD_HISTORY", "STAGING_LATEST_ONLY", "STAGING_EXACT_HISTORY"]) {
    if (env[k] === "true") return { eligible: false as const, reason: `${k} forbidden` };
  }
  return { eligible: true as const };
}

export const splitMigrationStatements = (sql: string) =>
  sql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

function assertPredecessors(versions: readonly string[], label: string) {
  const ok =
    versions.length === p.predecessorCount &&
    versions.at(-1) === p.predecessorMax &&
    versions.every((v) => v < p.migrationVersion) &&
    sha256(versions.join(",")) === p.predecessorSha256;
  if (!ok) throw new Error(`${label} does not match exact 325 predecessors`);
}

export function validateSourceInventory(sourceDir: string) {
  const pkg = JSON.parse(readRegular(join(sourceDir, "package.json"), "package.json")) as { version?: unknown };
  const id = JSON.parse(readRegular(join(sourceDir, "packages/mcp-server/src/source-identity.json"), "identity")) as {
    commit?: unknown;
  };
  if (pkg.version !== p.version || id.commit !== p.sha) throw new Error("Archived release identity mismatch");
  const dir = join(sourceDir, "supabase/migrations");
  const versions: string[] = [];
  let sawTarget = false;
  for (const name of readdirSync(dir).sort()) {
    const ver = name.match(migRe)?.[1];
    if (!ver) throw new Error("Unexpected file in supabase/migrations");
    const file = join(dir, name);
    readRegular(file, "migration file", false);
    if (name === p.migrationFile) {
      const raw = readFileSync(file);
      const stmts = splitMigrationStatements(raw.toString("utf8"));
      if (sha256(raw) !== p.migrationSha256 || stmts.join("\0") !== p.statements.join("\0"))
        throw new Error("Target migration content mismatch");
      sawTarget = true;
    }
    versions.push(ver);
  }
  if (!sawTarget || new Set(versions).size !== versions.length || versions.length !== p.predecessorCount + 1)
    throw new Error("Local inventory mismatch");
  const predecessors = versions.filter((v) => v !== p.migrationVersion).sort();
  assertPredecessors(predecessors, "Local predecessors");
  return { predecessors, targetVersion: p.migrationVersion };
}

export function validateHistoryBefore(tableText: string, expectedPredecessors: readonly string[]) {
  const { local, remote } = parseMigrationHistory(tableText);
  if (new Set(local).size !== local.length || new Set(remote).size !== remote.length)
    throw new Error("Duplicate version");
  if ([...local].sort().join(",") !== [...expectedPredecessors, p.migrationVersion].sort().join(","))
    throw new Error("CLI local list mismatch");
  assertPredecessors(remote.filter((v) => v !== p.migrationVersion).sort(), "Remote history");
  return { targetRecordedInList: remote.includes(p.migrationVersion) };
}

export function parseLinkedPoolerUrl(rawUrl: string, rawRef: string, expectedId: string) {
  if (!refRe.test(expectedId)) throw new Error("Invalid SUPABASE_PROJECT_ID format");
  if (!/^[a-z0-9]{6,32}\r?\n?$/.test(rawRef) || rawRef.trim() !== expectedId) throw new Error("Project-ref mismatch");
  if (!/^[^\r\n]+\r?\n?$/.test(rawUrl)) throw new Error("Invalid pooler-url format");
  const trimmed = rawUrl.replace(/\r?\n$/, "");
  const m = trimmed.match(uriRe);
  if (!m?.[1] || !m[2] || m[1] !== `postgres.${expectedId}`) throw new Error("Linked pooler URI validation failed");
  const u = new URL(trimmed);
  const ok = (u.protocol === "postgresql:" || u.protocol === "postgres:") && u.username === m[1] && !u.password;
  if (!ok || u.hostname !== m[2] || u.port !== "5432" || u.pathname !== "/postgres" || u.search || u.hash)
    throw new Error("Linked pooler URI component validation failed");
  return { host: u.hostname, port: "5432", database: "postgres", user: u.username };
}

export function buildPsqlEnv(
  t: { host: string; port: string; database: string; user: string },
  pw: string,
  PATH: string,
) {
  if (!pw || pw.includes("\0") || !PATH) throw new Error("Missing or invalid psql credentials or PATH");
  const kv = `LC_ALL=C PGHOST=${t.host} PGPORT=${t.port} PGDATABASE=${t.database} PGUSER=${t.user} PGSSLMODE=require PGCONNECT_TIMEOUT=15 PGAPPNAME=armada-release-14.29.2-jobs-index PGPASSFILE=/dev/null PGSERVICEFILE=/dev/null`;
  return { PATH, PGPASSWORD: pw, ...Object.fromEntries(kv.split(" ").map((pair) => pair.split("="))) };
}

export const onlineJobsIndexSql = () => readFileSync(resolve(import.meta.dir, "online-jobs-index.sql"), "utf8");

export function classifyPsqlResult(exitCode: number, stdout: string, stderr: string) {
  const fail = (code: string) => ({ ok: false as const, code, message: `Online jobs index recovery failed (${code})` });
  if (exitCode === 0) {
    const status = stdout.match(/^ARMADA_ONLINE_INDEX_OK:([A-Z0-9_]+)$/m)?.[1];
    return status && okStatuses.has(status)
      ? { ok: true as const, status, message: `Online jobs index recovery (20261227121109): ${status}.` }
      : fail("INCOMPLETE_SESSION");
  }
  const code = stderr.match(/ARMADA_ONLINE_INDEX_ERR:([A-Z0-9_]+)/)?.[1];
  if (code && knownErrors.has(code)) return fail(code);
  const pg = pgErrors.find(([pattern]) => pattern.test(stderr));
  return fail(pg ? pg[1] : exitCode === 2 ? "CONNECTION_FAILED" : `SQL_SESSION_FAILED_${exitCode}`);
}

if (import.meta.main) {
  try {
    const check = isOnlineJobsIndexEligible(process.env);
    if (!check.eligible) throw new Error(`Online jobs index recovery refused: ${check.reason}`);
    const historyPath = process.argv[2];
    if (!historyPath) throw new Error("Missing history-before path argument");
    const inv = validateSourceInventory(process.cwd());
    validateHistoryBefore(readRegular(historyPath, "history-before"), inv.predecessors);
    const target = parseLinkedPoolerUrl(
      readRegular("supabase/.temp/pooler-url", "pooler-url"),
      readRegular("supabase/.temp/project-ref", "project-ref"),
      process.env.SUPABASE_PROJECT_ID ?? "",
    );
    const res = Bun.spawnSync(["psql", "-X", "-w", "-v", "ON_ERROR_STOP=1", "-q", "-t", "-A"], {
      env: buildPsqlEnv(target, process.env.SUPABASE_DB_PASSWORD ?? "", process.env.PATH ?? ""),
      stdin: new TextEncoder().encode(onlineJobsIndexSql()),
      stdout: "pipe",
      stderr: "pipe",
    });
    const outcome = classifyPsqlResult(res.exitCode, res.stdout.toString(), res.stderr.toString());
    if (!outcome.ok) throw new Error(outcome.message);
    console.log(`::notice::${outcome.message}`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : "Online jobs index recovery failed"}`);
    process.exit(1);
  }
}

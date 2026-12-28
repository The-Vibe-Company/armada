import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  buildPsqlEnv,
  classifyPsqlResult,
  isOnlineJobsIndexEligible,
  onlineJobsIndexSql,
  ONLINE_INDEX_PIN as PIN,
  parseLinkedPoolerUrl,
  validateHistoryBefore,
  validateSourceInventory,
} from "./online-jobs-index";

const repoMigs = resolve(import.meta.dir, "../../supabase/migrations");
const migFiles = readdirSync(repoMigs)
  .filter((n) => n.endsWith(".sql") && n <= PIN.migrationFile)
  .sort();
const allVersions = migFiles.map((f) => f.slice(0, 14));
const predecessors = allVersions.filter((v) => v !== PIN.migrationVersion);
const okEnv = Object.fromEntries(
  `RELEASE_ENVIRONMENT=production RELEASE_RESUME=true RELEASE_RECEIPT_DIR=/tmp/r GITHUB_ACTIONS=true GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=${PIN.ref} GITHUB_REPOSITORY=${PIN.repository} RELEASE_VERSION=${PIN.version} RELEASE_SHA=${PIN.sha}`
    .split(" ")
    .map((e) => e.split("=")),
);

test("eligibility, linked pooler URI, and minimal psql env enforce exact scope without leaking secrets", () => {
  expect(isOnlineJobsIndexEligible(okEnv)).toEqual({ eligible: true });
  const badPins =
    `RELEASE_ENVIRONMENT=staging RELEASE_RESUME=false RELEASE_RECEIPT_DIR= STAGING_FORWARD_HISTORY=true STAGING_LATEST_ONLY=true STAGING_EXACT_HISTORY=true GITHUB_ACTIONS=false GITHUB_EVENT_NAME=push GITHUB_EVENT_NAME=pull_request GITHUB_REF=refs/heads/other GITHUB_REPOSITORY=Other-Org/armada RELEASE_VERSION=14.29.3 RELEASE_SHA=${"b".repeat(40)}`.split(
      " ",
    );
  for (const e of badPins) {
    const [k, v] = e.split("=");
    expect(isOnlineJobsIndexEligible({ ...okEnv, [k!]: v }).eligible).toBe(false);
  }
  const ref = "prodref0123456789012";
  const host = "aws-0-us-east-1.pooler.supabase.com";
  const valid = `postgresql://postgres.${ref}@${host}:5432/postgres\n`;
  const target = parseLinkedPoolerUrl(valid, `${ref}\n`, ref);
  expect(target).toEqual({ host, port: "5432", database: "postgres", user: `postgres.${ref}` });
  const alt = `postgres://postgres.${ref}@aws-1-eu-west-1.pooler.supabase.com:5432/postgres`;
  expect(parseLinkedPoolerUrl(alt, ref, ref).port).toBe("5432");
  const p = `postgresql://postgres.${ref}`;
  const badUris =
    `${p}:pw@${host}:5432/postgres ${p}:@${host}:5432/postgres ${p}@${host}:6543/postgres ${p}@${host}:5432/other ${p}@db.${ref}.supabase.co:5432/postgres ${p}@${host},x.pooler.supabase.com:5432/postgres ${p}@${host}:5432/postgres?sslmode=disable ${p}@${host}:5432/postgres#frag http://postgres.${ref}@${host}:5432/postgres postgresql://postgres.otherref1234567890@${host}:5432/postgres`.split(
      " ",
    );
  for (const [uri, r] of [...badUris.map((u) => [u, ref] as const), [valid, "otherref123456789012"] as const]) {
    let msg = "";
    try {
      parseLinkedPoolerUrl(uri, r, ref);
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    expect(msg).not.toBe("");
    expect(msg).not.toMatch(/prodref0123456789012|pooler\.supabase\.com|:pw/);
  }
  const env = buildPsqlEnv(target, "pw-canary", "/usr/bin");
  expect(env).toMatchObject({ PGSSLMODE: "require", PGPASSWORD: "pw-canary", PGPASSFILE: "/dev/null" });
  expect(() => buildPsqlEnv(target, "", "/usr/bin")).toThrow();
});

test("source inventory, history-before validation, and psql classification fail closed without leaking stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "online-idx-src-"));
  try {
    mkdirSync(join(dir, "packages/mcp-server/src"), { recursive: true });
    mkdirSync(join(dir, "supabase/migrations"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: PIN.version }));
    writeFileSync(join(dir, "packages/mcp-server/src/source-identity.json"), JSON.stringify({ commit: PIN.sha }));
    const targetSql = readFileSync(join(repoMigs, PIN.migrationFile));
    for (const f of migFiles)
      writeFileSync(join(dir, "supabase/migrations", f), f === PIN.migrationFile ? targetSql : "");
    const inv = validateSourceInventory(dir);
    expect(inv.predecessors).toEqual(predecessors);
    expect(targetSql.toString("utf8").split(/;\s*/).filter(Boolean)).toEqual([...PIN.statements]);
    const render = (rem: readonly string[]) =>
      `Local | Remote | Time (UTC)\n------+--------+-----------\n${allVersions.map((v) => `${v} | ${rem.includes(v) ? v : ""} | 0`).join("\n")}`;
    expect(validateHistoryBefore(render(predecessors), inv.predecessors)).toEqual({ targetRecordedInList: false });
    expect(validateHistoryBefore(render(allVersions), inv.predecessors)).toEqual({ targetRecordedInList: true });
    expect(() => validateHistoryBefore(render(predecessors.slice(1)), inv.predecessors)).toThrow();
    expect(() => validateHistoryBefore(`${render(predecessors)}\n | 20261228010101 | 0`, inv.predecessors)).toThrow();
    writeFileSync(join(dir, "supabase/migrations/20261228010101_extra.sql"), "");
    expect(() => validateSourceInventory(dir)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(classifyPsqlResult(0, "ARMADA_ONLINE_INDEX_OK:CREATED_AND_RECORDED\n", "").ok).toBe(true);
  expect(classifyPsqlResult(0, "", "").ok).toBe(false);
  const drift = classifyPsqlResult(3, "", "ERROR: ARMADA_ONLINE_INDEX_ERR:HISTORY_DRIFT secret-detail-xyz");
  expect(drift).toMatchObject({ ok: false, code: "HISTORY_DRIFT" });
  expect(drift.message).not.toContain("secret-detail-xyz");
  expect(classifyPsqlResult(3, "", "FATAL: auth failed raw-host-canary").message).not.toContain("raw-host-canary");
});

test("SQL script and PostgreSQL 17.5 verification blocks enforce catalog, ownership, and history invariants", async () => {
  const sql = onlineJobsIndexSql();
  expect(sql).toContain(
    "CREATE INDEX CONCURRENTLY jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE sandbox_id IS NOT NULL;",
  );
  expect(sql.match(/LOCK TABLE public\.jobs IN SHARE UPDATE EXCLUSIVE MODE;/g)).toHaveLength(2);
  expect(sql).toContain("LOCK TABLE supabase_migrations.schema_migrations IN EXCLUSIVE MODE NOWAIT;");
  expect(sql).not.toMatch(/CREATE\s+INDEX[^\n;]*IF\s+NOT\s+EXISTS|ON\s+CONFLICT|DROP\s+INDEX/i);
  const block = (tag: string) => sql.match(new RegExp(`DO \\$${tag}\\$[\\s\\S]*?\\$${tag}\\$;`))![0];
  const [lockSql, preSql, recordSql] = [block("lock"), block("pre"), block("record")];
  const db = new PGlite();
  try {
    const sm = "supabase_migrations.schema_migrations";
    await db.exec(
      `CREATE SCHEMA supabase_migrations; CREATE TABLE ${sm} (version text PRIMARY KEY, name text, statements text[], created_by text); CREATE TABLE public.jobs (id uuid PRIMARY KEY, sandbox_id uuid, other_id uuid); CREATE TABLE public.other_t (sandbox_id uuid);`,
    );
    await db.exec(
      `INSERT INTO ${sm} (version, name, statements) VALUES ${predecessors.map((v) => `('${v}','m',ARRAY['select 1']::text[])`).join(",")};`,
    );
    const q =
      "SELECT current_setting('armada_online_index.need_build') nb, current_setting('armada_online_index.need_record') nr, current_setting('armada_online_index.ok_status') st";
    const state = async () => (await db.query(q)).rows[0];
    await db.exec(`${lockSql} ${preSql}`);
    expect(await state()).toEqual({ nb: "on", nr: "on", st: "CREATED_AND_RECORDED" });
    await db.exec(
      `CREATE INDEX jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE sandbox_id IS NOT NULL; ${preSql}`,
    );
    expect(await state()).toEqual({ nb: "off", nr: "on", st: "ADOPTED_AND_RECORDED" });
    const drifts = `ALTER TABLE ${sm} ALTER name TYPE char(60)|ALTER TABLE ${sm} ALTER name TYPE text|HISTORY_TABLE_INVALID
CREATE RULE r AS ON INSERT TO ${sm} DO INSTEAD NOTHING|DROP RULE r ON ${sm}|HISTORY_TABLE_INVALID
CREATE TRIGGER t BEFORE UPDATE ON ${sm} FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()|DROP TRIGGER t ON ${sm}|HISTORY_TABLE_INVALID
ALTER INDEX jobs_sandbox_hash_idx RENAME TO x|ALTER INDEX x RENAME TO jobs_sandbox_hash_idx|BUILD_VERIFICATION_FAILED
COMMENT ON INDEX jobs_sandbox_hash_idx IS 'x'|COMMENT ON INDEX jobs_sandbox_hash_idx IS NULL|INDEX_DEFINITION_MISMATCH`;
    for (const [drift, undo, code] of drifts.split("\n").map((line) => line.split("|"))) {
      await db.exec(drift!);
      await expect(db.exec(recordSql)).rejects.toThrow(code!);
      await db.exec(undo!);
    }
    const locks = "SELECT string_agg(mode, ',' ORDER BY mode) AS held FROM pg_locks WHERE relation = to_regclass($1)";
    await db.exec(`BEGIN; ${preSql}`);
    expect((await db.query(locks, [sm])).rows).toEqual([{ held: "AccessShareLock,ShareLock" }]);
    await db.exec(`COMMIT; BEGIN; ${recordSql}`);
    const index = await db.query<{ held: string }>(locks, ["public.jobs_sandbox_hash_idx"]);
    expect(index.rows[0]?.held).toContain("ShareUpdateExclusiveLock");
    await db.exec("COMMIT;");
    const sel = `SELECT version, name, statements, created_by FROM ${sm} WHERE version = '20261227121109'`;
    expect((await db.query(sel)).rows).toEqual([
      { version: PIN.migrationVersion, name: PIN.migrationName, statements: [...PIN.statements], created_by: null },
    ]);
    await db.exec(preSql);
    expect(await state()).toEqual({ nb: "off", nr: "off", st: "ALREADY_VERIFIED" });
    await expect(db.exec(recordSql)).rejects.toThrow("HISTORY_WRITE_CONFLICT");
    await db.exec("DROP INDEX public.jobs_sandbox_hash_idx;");
    await expect(db.exec(preSql)).rejects.toThrow("MISSING_INDEX_WITH_HISTORY");
    await db.exec(`UPDATE ${sm} SET name = NULL WHERE version = '20261227121109';`);
    await expect(db.exec(preSql)).rejects.toThrow("TARGET_HISTORY_MISMATCH");
    await db.exec(`DELETE FROM ${sm} WHERE version = '20261227121109';`);
    const pre = "CREATE INDEX jobs_sandbox_hash_idx ON public.jobs";
    const bads =
      `${pre} USING btree (sandbox_id) WHERE sandbox_id IS NOT NULL|${pre} USING hash (sandbox_id)|${pre} USING hash (sandbox_id) WHERE other_id IS NOT NULL|${pre} USING hash (other_id) WHERE sandbox_id IS NOT NULL|${pre} USING hash ((sandbox_id::text)) WHERE sandbox_id IS NOT NULL|CREATE UNIQUE INDEX jobs_sandbox_hash_idx ON public.jobs (sandbox_id) WHERE sandbox_id IS NOT NULL|${pre} USING hash (sandbox_id) WITH (fillfactor = 50) WHERE sandbox_id IS NOT NULL`.split(
        "|",
      );
    for (const ddl of bads) {
      await db.exec(`${ddl};`);
      await expect(db.exec(preSql)).rejects.toThrow("INDEX_DEFINITION_MISMATCH");
      await db.exec("DROP INDEX public.jobs_sandbox_hash_idx;");
    }
    await db.exec("CREATE INDEX jobs_sandbox_hash_idx ON public.other_t USING hash (sandbox_id);");
    await expect(db.exec(preSql)).rejects.toThrow("OBJECT_CONFLICT");
    await db.exec("DROP INDEX public.jobs_sandbox_hash_idx; CREATE VIEW public.jobs_sandbox_hash_idx AS SELECT 1;");
    await expect(db.exec(preSql)).rejects.toThrow("OBJECT_CONFLICT");
    await db.exec(
      "DROP VIEW public.jobs_sandbox_hash_idx; CREATE ROLE other_owner; ALTER TABLE public.jobs OWNER TO other_owner;",
    );
    await expect(db.exec(preSql)).rejects.toThrow("UNEXPECTED_OWNERSHIP");
    await db.exec(
      `ALTER TABLE public.jobs OWNER TO postgres; INSERT INTO ${sm} VALUES ('20261228010101','x','{}',null);`,
    );
    await expect(db.exec(preSql)).rejects.toThrow("HISTORY_DRIFT");
  } finally {
    await db.close();
  }
});

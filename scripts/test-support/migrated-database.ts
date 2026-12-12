import { PGlite } from "@electric-sql/pglite";
import { applyMigrations, openDatabase } from "../db/apply.ts";

export const MIGRATED_DATABASE_TEMPLATE_ENV = "ARMADA_TEST_MIGRATED_DATABASE_TEMPLATE";

let template: Promise<Blob> | undefined;

export async function migratedTemplate(): Promise<Blob> {
  const db = await openDatabase();
  try {
    await applyMigrations(db);
    // Match PGlite.clone(): in-process templates need no gzip/stream decompression.
    return await db.dumpDataDir("none");
  } finally {
    await db.close();
  }
}

/** Share only immutable schema bytes within this worker, never a live connection or test data. */
export async function openMigratedDatabase(): Promise<PGlite> {
  const sharedPath = process.env[MIGRATED_DATABASE_TEMPLATE_ENV];
  template ??= sharedPath ? Promise.resolve(Bun.file(sharedPath)) : migratedTemplate();
  const db = new PGlite({ loadDataDir: await template });
  try {
    await db.waitReady;
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Reset disposable fixture rows atomically. */
export async function resetMigratedDatabaseRows(db: PGlite, reset: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec(reset);
  });
}

export async function rowResetCommand(db: PGlite) {
  const targets = await db.query<{ statement: string }>(`
    with recursive tables(oid) as (
      select t.oid from pg_class t join pg_namespace n on n.oid=t.relnamespace
      where n.nspname in ('public', 'auth') and t.relkind in ('r', 'p')
      union
      select fk.conrelid from pg_constraint fk join tables t on fk.confrelid=t.oid
      where fk.contype='f'
    )
    select format('delete from %I.%I', n.nspname, t.relname) as statement
    from tables join pg_class t on t.oid=tables.oid join pg_namespace n on n.oid=t.relnamespace
    union all
    select distinct format('alter sequence %I.%I restart', sn.nspname, s.relname)
    from pg_class s
    join pg_namespace sn on sn.oid=s.relnamespace
    join pg_depend d on d.classid='pg_class'::regclass and d.objid=s.oid
      and d.refclassid='pg_class'::regclass and d.deptype in ('a','i')
    join tables t on t.oid=d.refobjid
    where s.relkind='S'
  `);
  const statements = ["set local session_replication_role=replica", ...targets.rows.map((row) => row.statement)];
  return (
    await db.query<{ command: string }>("select format('do %L', $1::text) as command", [
      `begin\n${statements.join(";\n")};\nend;`,
    ])
  ).rows[0]!.command;
}

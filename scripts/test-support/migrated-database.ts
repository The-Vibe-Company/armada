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
  const tables = await db.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name
     from pg_tables where schemaname in ('public', 'auth')`,
  );
  const sequences = await db.query<{ name: string }>(`
    select distinct format('%I.%I', sn.nspname, s.relname) as name
    from pg_class s
    join pg_namespace sn on sn.oid=s.relnamespace
    join pg_depend d on d.classid='pg_class'::regclass and d.objid=s.oid
      and d.refclassid='pg_class'::regclass and d.deptype in ('a','i')
    join pg_class t on t.oid=d.refobjid
    join pg_namespace tn on tn.oid=t.relnamespace
    where s.relkind='S' and tn.nspname in ('public','auth')
  `);
  const statements = [
    "set local session_replication_role=replica",
    ...tables.rows.map((row) => `delete from ${row.name}`),
    ...sequences.rows.map((row) => `alter sequence ${row.name} restart`),
  ];
  return (
    await db.query<{ command: string }>("select format('do %L', $1::text) as command", [
      `begin\n${statements.join(";\n")};\nend;`,
    ])
  ).rows[0]!.command;
}

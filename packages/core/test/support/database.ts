import { afterAll, beforeAll, beforeEach } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import {
  openMigratedDatabase,
  resetMigratedDatabaseRows,
  rowResetCommand,
} from "../../../../scripts/test-support/migrated-database.ts";
import { closeableFixture } from "../../../mcp-server/test/closeable.fixture.ts";

/**
 * One real migrated database per serial test file, with empty application rows
 * before each case. Schema bytes are shared, never live connections between files.
 * Temporary schema changes must be restored by their case; migration tests
 * need their own database. Session identity is reset between cases. Native transactions stay real.
 */
export function migratedDatabase(): () => PGlite {
  const fixture = closeableFixture(async () => {
    const db = await openMigratedDatabase();
    try {
      const reset = await rowResetCommand(db);
      return { db, reset, close: () => db.close() };
    } catch (error) {
      await db.close();
      throw error;
    }
  });
  beforeAll(fixture.setup);
  beforeEach(async () => {
    const { db, reset } = fixture.get();
    await db.exec("reset role; reset all; set search_path=public");
    await resetMigratedDatabaseRows(db, reset);
  });
  // Release the WASM heap even when Bun retains the hook closures.
  afterAll(fixture.close);
  return () => fixture.get().db;
}

import { expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { rowOnlyConnection } from "./row-only-database.ts";
import { harness } from "./support.ts";

test("harness closes its database when handler setup fails", async () => {
  let opened: PGlite | undefined;
  const setupError = new Error("handler setup failed");
  try {
    await expect(
      harness({
        authStore(db) {
          opened = db;
          throw setupError;
        },
      }),
    ).rejects.toBe(setupError);
    expect(opened?.closed).toBe(true);
  } finally {
    if (opened && !opened.closed) await opened.close();
  }
});

const connection = rowOnlyConnection();

test("row-only reset preserves relation storage and restores empty rows, identities and trigger checks", async () => {
  const snapshot = async (db: PGlite) => {
    return (
      await db.query(`
      select pg_relation_filenode('auth.users') as storage,
             (select count(*) from auth.users) as users,
             (select count(*) from armada_auth.oauth_device_requests) as devices,
             nextval(pg_get_serial_sequence('public.runtime_commands', 'sequence')) as first_id,
             current_setting('session_replication_role') as trigger_mode
    `)
    ).rows[0];
  };
  const db = await connection();
  const initial = await snapshot(db);
  const user = crypto.randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [user]);
  await db.query(
    `insert into armada_auth.oauth_device_requests
       (id, device_hash, user_code, hostname, created_at, expires_at, next_poll_at, state, user_id)
     values ($1, repeat('a',64), 'test', 'test', now(), now(), now(), 'approved', $2)`,
    [crypto.randomUUID(), user],
  );
  await db.query("select nextval(pg_get_serial_sequence('public.runtime_commands', 'sequence'))");
  expect(await snapshot(await connection())).toEqual(initial);
});

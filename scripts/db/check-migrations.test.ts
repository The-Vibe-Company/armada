import { expect, test } from "bun:test";
import {
  destructiveStatements,
  dropSafety,
  planMigrations,
  routineSettingErrors,
  transactionErrors,
} from "./check-migrations";
import { parseMigrationPaths } from "./migration-versions.ts";

const now = Date.parse("2026-11-12T12:00:00Z");
const baseFile = "20261112000000_base.sql";
const path = (file: string) => `supabase/migrations/${file}`;

function inventory(...files: string[]) {
  return parseMigrationPaths(files.map(path).join("\0") + "\0");
}

const renumber = "Renumber each rejected new migration: use distinct valid UTC versions with seconds other than 00";
const cases: { files: string[]; ok: boolean; message?: string; baseFile?: string; also?: string }[] = [
  // Main may already hold a version ahead of the clock: the instruction names
  // the base maximum, and a version above it inside the window passes.
  {
    baseFile: "20261112130000_ahead.sql",
    files: ["20261112120001_now.sql"],
    ok: false,
    message: "greater than 20261112130000 (the latest version on",
    also: "and no later than 20261113120000",
  },
  { baseFile: "20261112130000_ahead.sql", files: ["20261112130001_after_base.sql"], ok: true },
  { files: [], ok: true },
  { files: ["20261113115959_window_edge.sql"], ok: true },
  { files: ["20261112120100_rounded.sql"], ok: false, message: "minute-rounded version" },
  { files: ["99999999999999_placeholder.sql"], ok: false, message: "valid UTC timestamp" },
  {
    files: ["99991231235959_placeholder.sql"],
    ok: false,
    message: "more than 24 hours ahead of the current UTC time. Use a version no later than 20261113120000.",
  },
  { files: ["20261113120001_past_window.sql"], ok: false, message: "more than 24 hours ahead" },
  { files: ["20261112000001_a.sql", "20261112000001_b.sql"], ok: false, message: "Duplicate migration version" },
  { files: ["20261112000000_equal.sql"], ok: false, message: "strictly greater" },
  { files: ["20261111000000_old.sql"], ok: false, message: "strictly greater" },
  { files: ["bad.sql"], ok: false, message: "Invalid migration filename" },
];
test.each(cases)("migration version guard checks %j", (scenario) => {
  const initial = scenario.baseFile ?? baseFile;
  const check = () => planMigrations("main", inventory(initial), inventory(initial, ...scenario.files), now);
  if (scenario.ok) {
    expect(check().additions).toEqual(scenario.files.map(path));
    return;
  }
  expect(check).toThrow(scenario.message);
  if (scenario.also) expect(check).toThrow(scenario.also);
  if (scenario.message !== "Invalid migration filename") expect(check).toThrow(renumber);
});

test("a concurrent merge can invalidate the same migration candidate", () => {
  const candidate = inventory(baseFile, "20261112000001_next.sql");
  expect(planMigrations("main", inventory(baseFile), candidate, now).additions).toEqual([
    path("20261112000001_next.sql"),
  ]);
  const advanced = inventory(baseFile, "20261112000002_concurrent.sql");
  expect(() => planMigrations("main", advanced, candidate, now)).toThrow("strictly greater");
});

test.each([
  ["LOCK", "lock table public.jobs"],
  ["SAVEPOINT", "savepoint migration"],
  ["RELEASE SAVEPOINT", "release migration"],
  ["ROLLBACK TO SAVEPOINT", "rollback work to savepoint migration"],
  ["PREPARE TRANSACTION", "prepare transaction 'migration'"],
  ["DECLARE CURSOR", "declare migration cursor for select 1"],
])("requires an explicit transaction for %s", (command, sql) => {
  expect(transactionErrors(`-- comment\n${sql};`)).toEqual([
    `Line 2: ${command} requires an explicit BEGIN transaction.`,
  ]);
  expect(transactionErrors(`begin; ${sql}; commit;`)).toEqual([]);
});

test("tracks real transaction boundaries and ignores SQL inside comments and bodies", () => {
  expect(
    transactionErrors(`
      -- begin;
      do $$ begin lock table public.jobs; end; $$;
      start transaction;
      savepoint migration;
      rollback to migration;
      prepare transaction as select 1;
      lock jobs;
      end and chain;
      lock jobs;
      rollback and no chain;
      lock jobs;
      declare migration cursor with hold for select 1;
      declare migration cursor without hold for select 1;
      create or replace procedure p() language sql begin /* body */ atomic
        select case when true then 'END;' else 'BEGIN ATOMIC' end;
      end;
      lock jobs;
    `),
  ).toEqual([
    "Line 12: LOCK requires an explicit BEGIN transaction.",
    "Line 14: DECLARE CURSOR requires an explicit BEGIN transaction.",
    "Line 18: LOCK requires an explicit BEGIN transaction.",
  ]);
});

test("a SQL-standard routine body does not close the migration transaction", () => {
  expect(
    transactionErrors(`
    BEGIN;
    CREATE FUNCTION f() RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT 1; END;
    LOCK TABLE public.jobs;
    COMMIT;
  `),
  ).toEqual([]);
});

test.each([
  [
    "create or replace function public.f(x numeric(10, 2)) returns int language sql set armada /* flag */ . share = 'on' as $$ select 1 $$",
    "armada.share",
  ],
  ['alter function public.f set "armada.share" to default', "armada.share"],
  [`alter function public.f() set U&"armada!002eshare" UESCAPE '!' from current`, "armada.share"],
  [String.raw`alter function public.f() set U&"armada!002eshare" UESCAPE E'\x21' to 'on'`, "armada.share"],
  [
    `alter function public.f() set U&"armada!002eshare" UESCAPE '' -- continued
    '!' to 'on'`,
    "armada.share",
  ],
  [`alter function public.f() set U&"armada\b002eshare" UESCAPE E'\\b' to 'on'`, "armada.share"],
  ["create procedure public.p() language sql set armada.share = 'on' begin atomic select 1; end", "armada.share"],
  ["alter routine public.f() set armada.share to 'on'", "armada.share"],
])("rejects a custom routine setting in %s", (sql, parameter) => {
  expect(routineSettingErrors(`-- comment\n${sql};`)).toEqual([
    expect.stringMatching(new RegExp(`^Line 2: .*custom parameter.*${parameter}.*pg_catalog[.]set_config`)),
  ]);
});

test("allows built-in routine settings, schema changes and SQL inside function bodies", () => {
  expect(
    routineSettingErrors(`
    create function f() returns int set search_path = public language plpgsql as $$
      begin
        set armada.share = 'on';
        return 1;
      end
    $$;
    alter function f() set "work_mem" to '4MB';
    alter function f() set schema private;
    create function g() returns text language sql return 'set armada.share to on';
    create procedure p() language sql begin atomic update public.flags set armada.share = 'on'; end;
    set armada.share = 'off';
  `),
  ).toEqual([]);
});

test("finds top-level drops and renames, including quoted names and multi-object statements", () => {
  expect(
    destructiveStatements(String.raw`
      -- DROP TABLE ignored;
      /* /* nested */ DROP TYPE ignored; */
      select 'DROP TYPE ignored;';
      select ${"$é$"}ignored; DROP TABLE ignored; ${"$é$"};
      do $body$ begin raise notice 'DROP TABLE ignored;'; end $body$;
      DROP TABLE IF EXISTS postgres.public.OLD_TABLE, "old.schema"."Old Table",
        public.U&"retired!005fitems" UESCAPE '!' CASCADE;
      drop view public.report;
      drop function public.old_lookup(numeric(10, 2), text), public.old_count();
      drop type public.report_state;
      drop trigger old_trigger on public.sandboxes;
      alter table only public.old_rows rename to new_rows;
      -- contract: last-used-in v2.57.1
      alter table postgres.public.sandboxes drop column if exists foo cascade, drop bar;
      alter table public.sandboxes rename other to replacement;
      -- contract: last-used-in v2.57.1
      alter type public.state rename value U&'ol\0064; value' to 'new';
      alter type public.mode rename value 'old'
        ' mode' to 'new';
      alter table public.sandboxes drop constraint unused_check;
    `),
  ).toEqual([
    ...[
      "old_table",
      "Old Table",
      "retired_items",
      "report",
      "old_lookup",
      "old_count",
      "report_state",
      "old_trigger",
      "old_rows",
    ].map((name) => ({ kind: "object" as const, name })),
    { kind: "column", name: "sandboxes.foo", lastUsedIn: "v2.57.1" },
    { kind: "column", name: "sandboxes.bar", lastUsedIn: "v2.57.1" },
    { kind: "column", name: "sandboxes.other", lastUsedIn: undefined },
    { kind: "enum value", name: String.raw`state.U&'ol\0064; value'`, lastUsedIn: "v2.57.1" },
    { kind: "enum value", name: "mode.'old'", lastUsedIn: undefined },
  ]);
});

test("object drops require both the base and release to be clean", () => {
  const statements = destructiveStatements("drop table public.retired_items;");
  const file = "packages/mcp-server/src/items.ts";
  for (const refWithReference of ["base", "v2.57.1", undefined]) {
    const files = new Map(refWithReference ? [[refWithReference, new Map([["retired_items", [file]]])]] : []);
    expect(
      dropSafety(statements, {
        base: "base",
        latestRelease: "v2.57.1",
        packageVersion: "v2.57.2",
        references: (name, ref) => files.get(ref)?.get(name) ?? [],
      }),
    ).toEqual(refWithReference ? [`retired_items is still referenced at ${refWithReference}: ${file}`] : []);
  }
});

test("column drops require an adjacent contract version covered by the release and older than the candidate", () => {
  const header = "-- contract: last-used-in v2.57.1";
  for (const { prefix, latestRelease, packageVersion, allowed } of [
    { prefix: "", latestRelease: "v2.57.1", packageVersion: "v2.57.2", allowed: false },
    { prefix: `${header}\n\n`, latestRelease: "v2.57.1", packageVersion: "v2.57.2", allowed: false },
    { prefix: `${header}\n`, latestRelease: "v2.57.0", packageVersion: "v2.57.2", allowed: false },
    { prefix: `${header}\n`, latestRelease: "v2.57.1", packageVersion: "v2.57.1", allowed: false },
    { prefix: `${header}\n`, latestRelease: "v2.57.1", packageVersion: "v2.57.2", allowed: true },
    { prefix: `${header}\r\n`, latestRelease: "v2.57.10", packageVersion: "v2.58.0", allowed: true },
  ]) {
    const errors = dropSafety(destructiveStatements(`${prefix}alter table public.sandboxes drop column foo;`), {
      base: "base",
      latestRelease,
      packageVersion,
      references: () => {
        throw new Error("Column names must not be searched");
      },
    });
    expect(errors).toHaveLength(allowed ? 0 : 1);
    if (!allowed) expect(errors[0]).toContain("column sandboxes.foo requires -- contract: last-used-in");
  }
});

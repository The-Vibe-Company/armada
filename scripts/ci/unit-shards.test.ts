import { expect, test } from "bun:test";
import manifest from "../../package.json";
import runtime from "../../packages/agent-runtime/package.json";
import { OPENCODE_ARTIFACT } from "../../packages/agent-runtime/src/opencode-artifact.ts";
import { isolateFiles, planShards, SHARD_COUNT, validatePlan, workerBatches } from "./unit-shards.ts";

test("the filtered CI install pins both Linux OpenCode test binaries to the runtime artifact", () => {
  expect(runtime.dependencies["opencode-ai"]).toBe(OPENCODE_ARTIFACT.version);
  expect(manifest.optionalDependencies?.["opencode-linux-x64"]).toBe(OPENCODE_ARTIFACT.version);
  expect(manifest.optionalDependencies?.["opencode-linux-arm64"]).toBe(OPENCODE_ARTIFACT.version);
});

test("balanced shards include new files exactly once without depending on discovery order", () => {
  const files = [
    "slow.test.ts",
    "medium.test.ts",
    "small.test.ts",
    ...Array.from({ length: SHARD_COUNT }, (_, i) => `new-${i}.test.ts`),
  ];
  const weights = { "slow.test.ts": 10, "medium.test.ts": 8, "small.test.ts": 6 };
  const plan = planShards(files, weights, {});
  expect(plan).toEqual(planShards([...files].reverse(), weights, {}));
  expect(plan.flat(2).sort()).toEqual([...files].sort());
  const sql = Array.from({ length: 12 }, (_, i) => `packages/mcp-server/test/atomic-${i}.test.ts`);
  const sources = Object.fromEntries(sql.map((file) => [file, "await migratedDatabase()"]));
  const observations = Array.from({ length: 6 }, (_, i) => ({ files: sql.slice(i * 2, i * 2 + 2), seconds: 10 }));
  const atomic = planShards(sql, {}, {}, sources, observations);
  expect(atomic).toEqual(planShards([...sql].reverse(), {}, {}, sources, observations));
  expect(
    observations.every(({ files }) => atomic.flat().some((batch) => files.every((file) => batch.includes(file)))),
  ).toBe(true);
});

test("the planner budgets different serial check costs against two parallel test workers", () => {
  const files = Array.from({ length: 30 }, (_, i) => `file-${i}`);
  const reserve: Record<number, number> = { 2: 1, 4: 2 };
  const plan = planShards(files, {}, reserve);
  const wallTimes = plan.map((shard, index) => Math.ceil(shard.length / 2) + (reserve[index + 1] ?? 0));
  expect(Math.max(...wallTimes)).toBe(3);
});

test("coverage guard refuses missing, duplicate, foreign and empty shard assignments", () => {
  const files = Array.from({ length: SHARD_COUNT }, (_, i) => `file-${i}`);
  const valid = files.map((file) => [file]);
  for (const invalid of [
    [...valid.slice(0, -1), []],
    [...valid.slice(0, -1), [files[0]!]],
    [...valid.slice(0, -1), ["foreign"]],
    [files],
  ])
    expect(() => validatePlan(files, invalid)).toThrow("exactly one");
});

test("SQL worker merging keeps every file once and leaves native or global-mock suites isolated", () => {
  const sql = Array.from({ length: 15 }, (_, i) => `packages/mcp-server/test/sql-${i}.test.ts`);
  const unsafe = [
    "Bun.spawn",
    "Bun.env",
    "captureGitHubAuditLogs",
    "mock.module",
    "spyOn(",
    "process.env",
    "globalThis.fetch",
    "test.concurrent",
    "CodexDriver",
    "runtimeFixture",
    "Runner",
  ];
  const files = [
    ...sql,
    ...unsafe.map((_, i) => `packages/mcp-server/test/unsafe-${i}.test.ts`),
    "scripts/other.test.ts",
  ];
  const owners = [
    "const db = await migratedDatabase();",
    'import { database, harness } from "./support.ts"; await database();',
    'import { harness as fixture } from "./support.ts"; await fixture();',
  ];
  const sources = Object.fromEntries(
    files.map((file, i) => [
      file,
      `${owners[i % owners.length]} ${i < sql.length ? "" : (unsafe[i - sql.length] ?? "")}`,
    ]),
  );
  const batches = workerBatches(files, sources);
  expect(batches.flat().sort()).toEqual([...files].sort());
  expect(isolateFiles(batches[0]!, sources)).toBe(false);
  expect(batches.slice(0, 2).map((batch) => batch.length)).toEqual([12, 3]);
  expect(batches.slice(2).every((batch) => batch.length === 1)).toBe(true);
  const measured = [{ files: [sql[1]!, sql[3]!], seconds: 1 }];
  expect(workerBatches(files, sources, measured)[0]).toEqual(measured[0]!.files);
  const changed = { ...sources, [sql[1]!]: "Bun.spawn()" };
  expect(workerBatches(files, changed, measured).find((batch) => batch.includes(sql[1]!))).toEqual([sql[1]!]);
});

test("SQL hooks and schema builders reuse separate workers without absorbing long or stateful files", () => {
  const hook = 'import { useMigratedDatabase } from "./migrated-database.ts"; const get = useMigratedDatabase();';
  const builder = 'import { openDatabase } from "../../../scripts/db/apply.ts"; const db = await openDatabase();';
  const sources: Record<string, string> = {
    "packages/core/test/a.test.ts": builder,
    "packages/core/test/b.test.ts": builder,
    "packages/mcp-server/test/c.test.ts": hook,
    "packages/mcp-server/test/d.test.ts": "const db = rowOnlyDatabase();",
    "packages/mcp-server/test/e.test.ts": hook,
    "packages/mcp-server/test/f.test.ts": hook + "spyOn(console, 'warn')",
    "packages/core/test/g.test.ts": builder + "process.env.NAME = 'temp'",
    "packages/core/test/h.test.ts": 'import { openDatabase } from "./other.ts"; await openDatabase();',
  };
  const files = Object.keys(sources);
  const batches = workerBatches([...files].reverse(), sources, [], { [files[4]!]: 16 });
  const shared = batches.filter((batch) => batch.length > 1);
  expect(shared).toHaveLength(2);
  expect(shared).toContainEqual(files.slice(0, 2));
  expect(shared).toContainEqual(files.slice(2, 4));
  expect(shared.every((batch) => !isolateFiles(batch, sources))).toBe(true);
  expect(batches.flat().sort()).toEqual([...files].sort());
});

test("only measured short suites without native, global or database state share isolated workers", () => {
  const short = Array.from({ length: 14 }, (_, i) => `unit-${i}.test.ts`).sort();
  const separate = {
    "unknown.test.ts": "test()",
    "slow.test.ts": "test()",
    "driver.test.ts": "CodexDriver",
    "stub.test.ts": "mock.module",
    "globals.test.ts": "process.env",
    "assign.test.ts": "Object.assign(globalThis, {})",
    "console.test.ts": "console.warn = replacement",
    "sql-constructor.test.ts": "Bun.SQL = mockSql",
    "stdin.test.ts": 'Object.defineProperty(Bun, "stdin", {})',
    "sql.test.ts": "migratedDatabase()",
    "packages/cli/test/npm.test.ts": "test()",
    "packages/agent-runtime/test/enrolled-harness.test.ts": "test()",
  };
  const files = [...short, ...Object.keys(separate)];
  const sources = {
    ...Object.fromEntries(short.map((file) => [file, 'import { test } from "bun:test";'])),
    ...separate,
  };
  const weights = Object.fromEntries(files.filter((file) => file !== "unknown.test.ts").map((file) => [file, 0.1]));
  weights["slow.test.ts"] = 1;
  const batches = workerBatches(files.reverse(), sources, [], weights);
  expect(batches.filter((batch) => isolateFiles(batch, sources))).toEqual([short.slice(0, 12), short.slice(12)]);
  expect(batches.filter((batch) => batch.length > 1)).toEqual([short.slice(0, 12), short.slice(12)]);
  expect(batches.flat().sort()).toEqual(files.sort());
});

test("the slowest suite starts first and its sibling worker stays productive", () => {
  const files = ["z", ...Array.from({ length: 22 }, (_, i) => "a" + i)];
  const plan = planShards(files, { z: 2 }, {});
  const heavy = plan.find((shard) => shard.flat().includes("z"))!;
  expect(heavy[0]).toEqual(["z"]);
  expect(heavy.flat()).toHaveLength(3);
});

test("the verified OpenCode binary suite stays on the native runner even with a large static reserve", () => {
  const native = "packages/agent-runtime/test/enrolled-harness.test.ts";
  const files = [native, ...Array.from({ length: 60 }, (_, i) => `unit-${i}.test.ts`)];
  const plan = planShards(files, { [native]: 4 }, { 1: 50 });
  expect(plan[0]?.flat()).toContain(native);
  expect(plan.flat(2).sort()).toEqual(files.sort());
});

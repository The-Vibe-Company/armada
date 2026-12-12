import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MIGRATED_DATABASE_TEMPLATE_ENV, migratedTemplate } from "../test-support/migrated-database.ts";
import durations from "./test-durations.json";

export const SHARD_COUNT = 6;
const WORKERS_PER_SHARD = 2;
const STATIC_RESERVE_SECONDS: Record<number, number> = durations.static;
type WorkerObservation = { files: string[]; seconds: number };
const workerKey = (files: readonly string[]) => [...files].sort().join(",");
const root = fileURLToPath(new URL("../../", import.meta.url));

// Bun's default discovery names; explicit ./ paths below are exact files, not filters.
export function testFiles() {
  const result = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (result.exitCode !== 0) throw new Error("Cannot discover tracked test files");
  return result.stdout
    .toString()
    .split("\0")
    .filter((path) => /[._](test|spec)\.(jsx?|tsx?)$/.test(path))
    .sort();
}

export function validatePlan(files: string[], shards: string[][]) {
  const expected = new Set(files);
  const assigned = shards.flat();
  if (
    shards.length !== SHARD_COUNT ||
    shards.some((shard) => shard.length === 0) ||
    expected.size !== files.length ||
    assigned.length !== files.length ||
    new Set(assigned).size !== assigned.length ||
    assigned.some((file) => !expected.has(file))
  ) {
    throw new Error(`Every test file must occur in exactly one of ${SHARD_COUNT} nonempty shards`);
  }
}

export function planShards(
  files: string[],
  weights: Record<string, number>,
  staticReserve: Record<number, number>,
  sources: Record<string, string> = {},
  observations: WorkerObservation[] = [],
) {
  const shards: string[][][] = Array.from({ length: SHARD_COUNT }, () => []);
  const loads = shards.map((_, index) => {
    const shard = index + 1;
    const seconds = staticReserve[shard] ?? 0;
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`Invalid static reserve for shard ${shard}`);
    return Array.from({ length: WORKERS_PER_SHARD }, () => seconds);
  });
  const measured = new Map(observations.map((worker) => [workerKey(worker.files), worker.seconds]));
  const weight = (batch: string[]) => {
    const observed = measured.get(workerKey(batch));
    const cold = batch.reduce((total, path) => {
      const value = weights[path] ?? 1;
      if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid test duration: ${path}`);
      return total + value;
    }, 0);
    // Schema builders still run their own migrations. Only fixture suites share the migrated image.
    const shared = batch.length > 1 && sqlOwner(batch[0]!, sources[batch[0]!] ?? "") === "fixture";
    const value = observed ?? (shared ? Math.max(0.1, cold - (batch.length - 1) * 1.5) : cold);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid worker duration: ${workerKey(batch)}`);
    return value;
  };
  // Schedule workers atomically: regrouping cold files after placement skews loads.
  const ordered = workerBatches(files, sources, observations, weights);
  while (ordered.length < SHARD_COUNT && ordered.some((batch) => batch.length > 1)) {
    const batch = ordered.find((batch) => batch.length > 1)!;
    ordered.push([batch.pop()!]);
  }
  const queue = ordered.map((batch) => ({ batch, seconds: weight(batch), key: workerKey(batch) }));
  queue.sort((a, b) => b.seconds - a.seconds || a.key.localeCompare(b.key));
  const native = queue.findIndex(({ batch }) => batch.includes("packages/agent-runtime/test/enrolled-harness.test.ts"));
  if (native >= 0) {
    const pinned = queue.splice(native, 1)[0]!;
    shards[0]!.push(pinned.batch);
    loads[0]![0] = loads[0]![0]! + pinned.seconds;
  }
  for (const [position, { batch, seconds }] of queue.entries()) {
    const empty = shards.flatMap((shard, index) => (shard.length === 0 ? [index] : []));
    // A batch occupies one worker for its full duration. Break ties across runners.
    const available = loads.map((workers) => Math.min(...workers));
    const earliest = Math.min(...available);
    const index =
      queue.length - position === empty.length
        ? empty[0]!
        : (empty.find((i) => available[i] === earliest) ?? available.indexOf(earliest));
    const workers = loads[index]!;
    const lane = workers.indexOf(available[index]!);
    workers[lane] = workers[lane]! + seconds;
    shards[index]!.push(batch);
  }
  validatePlan(
    files,
    shards.map((shard) => shard.flat()),
  );
  return shards;
}

const processTests = new Set(readFileSync(join(root, "scripts/ci/process-tests.txt"), "utf8").trim().split(/\r?\n/));
const dedicated =
  /Bun\.(spawn|serve|env|SQL|std(in|out|err))|runtimeFixture|runtime\.fixture|\b(Journal|Runner)\b|captureGitHubAuditLogs|mock\.(module|restore)|\b(CodexDriver|ClaudeDriver|OpencodeDriver)\b|\b(globalThis|console)\b|process\.(env|on|once|chdir|std(in|out|err))|spyOn\(|child_process|test\.concurrent|setSystemTime|Date\.now\s*=/;

/** Reviewed helpers own per-suite SQL/row cleanup, never global hooks or mocks. */
function sqlOwner(file: string, source: string) {
  if (!/^packages\/(core|mcp-server)\/test\//.test(file)) return;
  if (
    file.startsWith("packages/core/test/") &&
    /import\s*\{[^}]*\bopenDatabase\b[^}]*\}\s*from "\.\.\/\.\.\/\.\.\/scripts\/db\/apply\.ts"/.test(source)
  )
    return "schema";
  if (
    /\b(migratedDatabase|openMigratedDatabase|rowOnlyDatabase|rowOnlyConnection)\s*\(/.test(source) ||
    /import\s*\{[^}]*\buseMigratedDatabase\b[^}]*\}\s*from "\.\/migrated-database\.ts"/.test(source) ||
    /import\s*\{[^}]*\b(database|harness)\b[^}]*\}\s*from "\.\/support\.ts"/.test(source)
  )
    return "fixture";
}

export function isolateFiles(batch: string[], sources: Record<string, string>) {
  return batch.length > 1 && !sqlOwner(batch[0]!, sources[batch[0]!] ?? "");
}

export function workerBatches(
  files: readonly string[],
  sources: Record<string, string>,
  observations: WorkerObservation[] = [],
  weights: Record<string, number> = {},
) {
  const sql = { fixture: new Set<string>(), schema: new Set<string>() };
  const short: string[] = [];
  const isolated: string[][] = [];
  for (const file of files) {
    const source = sources[file];
    const owner = source && sqlOwner(file, source);
    if (!source || processTests.has(file) || dedicated.test(source)) isolated.push([file]);
    else if (owner) {
      // A long file already occupies a full SQL worker on hosted runners.
      if ((weights[file] ?? 0) >= 15) isolated.push([file]);
      else sql[owner].add(file);
    } else if (
      (weights[file] ?? 1) <= 0.5 &&
      !/\b(Bun|process|global|window|document)\b/.test(source) &&
      !/^packages\/(agent-runtime|docker-host)\//.test(file) &&
      !/pglite|migrated.database|row.only.database|migratedDatabase|rowOnly|support\.ts|fixture|beforeAll|afterAll|beforeEach|afterEach|\bmock\b/i.test(
        source,
      )
    )
      short.push(file);
    else isolated.push([file]);
  }
  const batches: string[][] = [];
  for (const remaining of Object.values(sql)) {
    for (const { files: cohort } of observations) {
      // Source changes that require isolation invalidate the whole measured cohort.
      if (cohort.length < 2 || cohort.length > 12 || new Set(cohort).size !== cohort.length) continue;
      if (!cohort.every((file) => remaining.has(file))) continue;
      batches.push([...cohort]);
      for (const file of cohort) remaining.delete(file);
    }
    const unmeasured = [...remaining].sort();
    for (let offset = 0; offset < unmeasured.length; offset += 12) batches.push(unmeasured.slice(offset, offset + 12));
  }
  short.sort();
  for (let offset = 0; offset < short.length; offset += 12) batches.push(short.slice(offset, offset + 12));
  return [...batches, ...isolated];
}

if (import.meta.main) {
  const allFiles = testFiles();
  const sources = Object.fromEntries(allFiles.map((path) => [path, readFileSync(join(root, path), "utf8")]));
  const shards = planShards(allFiles, durations.files, STATIC_RESERVE_SECONDS, sources, durations.workers);
  console.log(
    `Validated ${shards.flat(2).length} test files, assigned exactly once: ${shards.map((s) => s.flat().length).join(" / ")}`,
  );
  if (process.argv[2] !== "--check") {
    const index = Number(process.argv[2]);
    if (!Number.isInteger(index) || index < 1 || index > SHARD_COUNT)
      throw new Error(`Expected shard 1..${SHARD_COUNT} or --check`);
    let failed = false;
    const batches = shards[index - 1]!;
    const templateDirectory = mkdtempSync(join(tmpdir(), "armada-unit-schema-"));
    const templatePath = join(templateDirectory, "schema.tar");
    try {
      // Replaying the entire migration history in concurrent workers can exceed
      // Bun's setup-hook timeout. Share only the pristine, checkout-local bytes.
      await Bun.write(templatePath, await migratedTemplate());
      const run = async (batch: string[]) => {
        const started = performance.now();
        const isolate = isolateFiles(batch, sources);
        const args = [process.execPath, "test", "--no-orphans"];
        if (isolate) args.push("--isolate");
        const child = Bun.spawn([...args, ...batch.map((path) => `./${path}`)], {
          cwd: root,
          env: { ...process.env, [MIGRATED_DATABASE_TEMPLATE_ENV]: templatePath },
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        const code = await child.exited;
        if (code !== 0) failed = true;
        const elapsed = ((performance.now() - started) / 1000).toFixed(3);
        if (batch.length === 1) console.log(`Completed ${batch[0]} in ${elapsed}s`);
        else console.log(`Completed ${isolate ? "isolated" : "SQL"} worker in ${elapsed}s: ${batch.join(", ")}`);
      };
      let next = 0;
      // Two isolated processes fit the measured SQL-worker memory envelope; never
      // fan out every file. This uses runner cores without requesting more jobs.
      await Promise.all(
        Array.from({ length: WORKERS_PER_SHARD }, async () => {
          while (next < batches.length) await run(batches[next++]!);
        }),
      );
    } finally {
      rmSync(templateDirectory, { recursive: true, force: true });
    }
    process.exitCode = failed ? 1 : 0;
  }
}

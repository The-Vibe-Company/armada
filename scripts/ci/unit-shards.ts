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
    // Only unobserved cohorts need an estimate. Keep one cold startup per worker.
    const value = observed ?? (batch.length === 1 ? cold : Math.max(0.1, cold - (batch.length - 1) * 1.5));
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid worker duration: ${workerKey(batch)}`);
    return value;
  };
  // Schedule workers atomically: regrouping cold files after placement skews loads.
  const ordered = workerBatches(files, sources, observations);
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

/** Reviewed helpers own per-suite SQL/row cleanup, never global hooks or mocks. */
function shareSqlWorker(file: string, source: string) {
  return (
    /^(packages\/(core|mcp-server)\/test\/)/.test(file) &&
    (/\b(migratedDatabase|openMigratedDatabase|rowOnlyDatabase|rowOnlyConnection)\s*\(/.test(source) ||
      /import\s*\{[^}]*\b(database|harness)\b[^}]*\}\s*from "\.\/support\.ts"/.test(source)) &&
    !/Bun\.(spawn|serve|env)|runtimeFixture|runtime\.fixture|\b(Journal|Runner)\b|captureGitHubAuditLogs|mock\.(module|restore)|\b(CodexDriver|ClaudeDriver|OpencodeDriver)\b|globalThis\.|process\.(env|on|once|chdir)|spyOn\(|child_process|test\.concurrent|setSystemTime|Date\.now\s*=/.test(
      source,
    )
  );
}

/** Only database-only suites share a worker. Native/global-mock suites retain process isolation. */
export function workerBatches(
  files: readonly string[],
  sources: Record<string, string>,
  observations: WorkerObservation[] = [],
) {
  const sql: string[] = [];
  const isolated: string[][] = [];
  for (const file of files) {
    if (shareSqlWorker(file, sources[file] ?? "")) sql.push(file);
    else isolated.push([file]);
  }
  const batches: string[][] = [];
  const remaining = new Set(sql);
  for (const { files: cohort } of observations) {
    // Source changes that require isolation invalidate the whole measured cohort.
    if (cohort.length < 2 || cohort.length > 12 || new Set(cohort).size !== cohort.length) continue;
    if (!cohort.every((file) => remaining.has(file))) continue;
    batches.push([...cohort]);
    for (const file of cohort) remaining.delete(file);
  }
  const unmeasured = [...remaining].sort();
  // Bound memory/lifetime without rebuilding the pristine image for every SQL suite.
  for (let offset = 0; offset < unmeasured.length; offset += 12) batches.push(unmeasured.slice(offset, offset + 12));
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
        const child = Bun.spawn([process.execPath, "test", "--no-orphans", ...batch.map((path) => `./${path}`)], {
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
        else console.log(`Completed SQL worker in ${elapsed}s: ${batch.join(", ")}`);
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

# Unit shards

`bun scripts/ci/unit-shards.ts --check` discovers Git-tracked Bun test filenames
and assigns every file exactly once to six nonempty shards. Stage new files
before checking locally. Run a shard with `bun scripts/ci/unit-shards.ts 1`
(through `6`). Shard 1 also runs static checks, sharing checkout/Bun/dependencies;
the planner starts each shard with its measured static reserve from
`test-durations.json` before placing tests. An omitted shard has zero reserve.
The required aggregate remains exactly `Lint, typecheck and test`.

## Refresh timing data

Refresh `test-durations.json` manually from green CI runs. Update `files` and
`workers` from the worker completion logs described below. Update `static` from
Actions step timestamps with the following command. Static steps belong between
dependency installation and runtime preparation in the unit matrix.

```sh
python3 - <<'PYTHON'
from datetime import datetime
from json import dumps, loads
from statistics import median
from subprocess import check_output

def api(path, *fields):
    command = ["gh", "api", path, "--method", "GET"]
    for field in fields:
        command.extend(["-f", field])
    return loads(check_output(command))

repo = "repos/The-Vibe-Company/armada/actions"
runs = api(f"{repo}/workflows/ci.yml/runs", "event=merge_group", "status=success", "per_page=6")["workflow_runs"]
assert len(runs) == 6, "Expected six green queue runs"
samples = {}
for run in runs:
    jobs = api(f"{repo}/runs/{run['id']}/attempts/{run['run_attempt']}/jobs", "per_page=100")["jobs"]
    for job in jobs:
        if not job["name"].startswith("Unit tests ("):
            continue
        shard = int(job["name"].split("(")[1].split("/")[0])
        steps = job["steps"]
        names = [step["name"] for step in steps]
        first = next(i for i, name in enumerate(names) if name in {"Install locked dependencies", "Run bun install --frozen-lockfile"}) + 1
        last = names.index("Run bun scripts/prepare-runtime.ts")
        assert first <= last, "Expected static steps before runtime preparation"
        seconds = sum(
            (datetime.fromisoformat(step["completed_at"].replace("Z", "+00:00"))
             - datetime.fromisoformat(step["started_at"].replace("Z", "+00:00"))).total_seconds()
            for step in steps[first:last] if step["conclusion"] == "success"
        )
        print(run["id"], shard, seconds)
        samples.setdefault(shard, []).append(seconds)

assert all(len(samples[shard]) == 6 for shard in range(1, 7))
reserves = {shard: median(values) for shard, values in sorted(samples.items())}
print("static =", dumps({shard: seconds for shard, seconds in reserves.items() if seconds > 0}))
PYTHON
```

A PR that adds a static step to a shard measures it on its own CI run and raises
that shard's reserve in the same PR. Use the same jobs endpoint with the PR's
green run ID and attempt and measure the added step from its timestamps.

## Worker isolation

Each runner executes at most **two** Bun workers concurrently with `--no-orphans`.
Native, driver, global-mock and process suites keep one process per file.
Measured short tests (at most 0.5 seconds) without recognized shared state run
in groups of up to 12 with `--isolate`, giving each file a fresh Bun global.
The planner charges the full sum of their individual times until measured as a group.
Database-only core/MCP suites can share bounded workers of at most
12 files. Fixture suites, including `useMigratedDatabase`, reuse the immutable
migrated schema Blob. Core suites importing `openDatabase` from the migration
runner form separate groups. They reuse the compiled PGlite engine and each
builds its own schema. Every suite retains its own database and close hook.
Files measured at 15 seconds or longer already occupy about as much time as a
large SQL group and stay on their own. The measured largest bounded SQL worker used 1.57 GB
RSS locally; two fit the hosted runner's memory envelope without unbounded
parallel test discovery. Artifact fixtures use temporary directories.
Files using explicit process/server/driver/global-mock/environment manipulation
are conservatively left isolated, as are callers of the audit helper that installs
global console spies. Imported helpers must obey the same isolation rule; this
is a reviewed SQL-suite policy, not a complete transitive static analysis. New tests are still discovered automatically;
unsupported sources fall back to their own worker. Do not add transitive native
process or global mock behavior to database-only suites; keep those contracts in
separate isolated files.

A grouped worker logs its actual total (`Completed SQL worker in ...: files` or
`Completed isolated worker in ...: files`). Single-file measurements retain the original
`Completed <file> in <seconds>s` format. Recorded weights keep raw isolated-file observations and actual SQL-worker totals
from completed CI separately. The planner schedules measured workers atomically,
preserving their membership instead of redistributing fictional per-file costs.
New fixture groups use cold-file sums minus a 1.5-second startup credit for
each file after the first. Schema builders keep their full cold-file costs
until measured together. The log records only actual elapsed time.
A source change requiring isolation invalidates the entire old cohort automatically.
Reviewed SQL owners include the direct migrated/row-only helpers and the existing
`database` and `harness` wrappers. Runtime fixtures/Runner/Journal suites retain
process isolation, not SQL-worker sharing. Imported helpers must
remain free of global hooks/mocks. Shared-worker savings require hosted measurements.

## Runner demand and cancellation

PR/merge-queue CI uses six unit runners plus one final aggregate (seven, formerly
ten). PR-ref concurrency keys stay stable across pushes and explicitly cancel
superseded PR runs; distinct merge-group candidates never cancel each other.
Static checks no longer pay a separate checkout/Bun/dependency installation.
Every runner installs the frozen workspace tree without optional dependencies
or install scripts. Shard 1 then includes optional dependencies of the root
workspace for native TypeScript, lint and the real pinned OpenCode artifact
test. The two Linux packages in the root manifest are already dependencies of
the runtime. Keep their versions aligned with `OPENCODE_ARTIFACT` on upgrades.
The planner reserves that test on shard 1 and charges its cost to one worker.
The other five runners run without native harness binaries. No test is skipped when
a dependency is missing. Release installs are unchanged.

Static checks retain lint, generated iOS wire parity, strict typecheck and the
migration-version/complete-coverage guards in shard 1. Native artifact/Codex/OS
namespace contracts are publishing release checks, including exact JUnit no-skip
validation and both checkpoint process-conformance modes. No native build runs
on every PR. No required check is weakened or renamed, and no retries are added.

Before measurements and source: completed merge-queue run 43482535658. Jobs
waited 11–71 seconds; eight unit job runtimes ranged 60–90 seconds. Actual
post-change queue wait and runtime must be measured on the PR/after merge; local
worker timings or old isolated-file sums are not an observed six-shard result.

## Documentation assets

`bun run lint` checks `docs/` for images, video, other non-text files and
files over 200,000 bytes. The generated `docs-guard-allowlist.json` records
the exact paths and SHA-256 hashes of existing violations while #2713 is in
progress. Delete the corresponding entry when a file is removed or made
compliant. CI compares the inventory with the base commit of the checked-out candidate
and rejects additions or hash changes.

## Table ownership

`bun run lint` checks literal SQL insert/update/delete statements and Supabase
mutation chains in non-test TypeScript against the owner globs in
[`tables.ts`](tables.ts). New writes to those tables belong in the owning module.
Each allowlist line covers one existing write by file, table and verb. Delete the
matching line when a write moves into its owning module or is removed. Shard 1
checks that exception counts do not increase against the same frozen base used by the docs guard.
Local lint uses the merge base with `origin/main` when available.
Dynamic SQL identifiers, indirect client calls, raw HTTP requests and SQL files
are outside the scanner's scope.

## Landmines

`bun run lint` runs Landmines through Oxlint with Node 22.18 or newer.
For existing violations, lower the count in `landmines-baseline.json` or
the native allowance in the root `.oxlintrc.json`. At zero, remove the entry
and any matching override path. CI compares both sets of counts with the
candidate's base and rejects additions and increases. The lint step logs
Landmines wall time on shard 1.

## Scheduling measurements

The planner assigns each batch to the earliest available worker, charging its
full observed time to that worker. Both workers start after their runner's serial
checks. Each runner takes the assigned batches in decreasing weight order from
one queue. Execution uses the exact planned groups, including the isolation
decisions made during discovery.

The December 2026 refresh used ten successful merge groups from 48000921588
through 48784478004. It filled missing file weights, refreshed weights where
either observation was at least one second, and recorded SQL group medians
separately. The slowest previously unmeasured file was jobs/store.test.ts.

## Type checking

`bun run typecheck` uses the pinned native TypeScript CLI for both projects.
Each project owns its own incremental state under `node_modules/.cache`.
A fresh runner checks both projects from scratch. No build state crosses jobs.
The dashboard's Next.js cache stays separate.

Keep the TypeScript 5 compiler API for the repository scanners, protocol
snapshots and SDK declaration checks. Both packages provide a binary named
`tsc`, so invoke each by package path, including the release smoke test.

/**
 * #2560: launch time per stage. One activation is one launch (activation 1) or one resume (each later
 * activation) of a sandbox, on every provider and path. Each stage keeps its earliest recorded time.
 * Browser-safe: no I/O.
 */
import type { AgentEvent } from "./provider.ts";

export const LAUNCH_STAGES = [
  /** The launch or resume request was accepted. */
  "accepted",
  /** The provider allocated the machine (Boat/Modal fork returned; Docker host picked up the job). */
  "provider_claimed",
  /** The machine is running (provider readiness, Docker host completion, or the bootstrap's first report). */
  "machine_started",
  /** Armada prepared or refreshed the repository checkout. */
  "checkout_done",
  /** The Armada runtime bootstrap reported it started inside the machine (runtime paths only). */
  "bootstrap_started",
  /** The Armada runtime exchanged its ticket for a session (runtime paths only). */
  "enrolled",
  /** The sandbox can take a prompt: workspace, skills and connections are ready. */
  "harness_ready",
  /** First model output of the activation, dated by the model event (runtime uploads and native event reads). */
  "first_token",
] as const;
export type LaunchStage = (typeof LAUNCH_STAGES)[number];

export const LAUNCH_STAGE_LABELS: Record<LaunchStage, string> = {
  accepted: "Accepted",
  provider_claimed: "Provider claimed",
  machine_started: "Machine started",
  checkout_done: "Checkout done",
  bootstrap_started: "Bootstrap started",
  enrolled: "Enrolled",
  harness_ready: "Harness ready",
  first_token: "First model token",
};

const isLaunchStage = (value: unknown): value is LaunchStage =>
  typeof value === "string" && (LAUNCH_STAGES as readonly string[]).includes(value);

export interface LaunchStageRow {
  activation: string | number;
  stage: string;
  at: string;
}

export interface LaunchTiming {
  /** "1" is the launch; a higher activation is a resume. */
  activation: string;
  /** Recorded stages in time order; `ms` is the time since the previous recorded stage. */
  stages: { stage: LaunchStage; at: string; ms: number | null }[];
  /** Harness ready was recorded: the launch finished. */
  ready: boolean;
  /**
   * First recorded stage to harness ready (or to the last stage reached so far). first_token is excluded: it waits
   * for the first prompt, which an idle launch may receive hours later.
   */
  totalMs: number | null;
  /** Largest step within totalMs, named by the stage that ended it. */
  slowest: { stage: LaunchStage; ms: number } | null;
}

const order = (stage: string) => LAUNCH_STAGES.indexOf(stage as LaunchStage);

/** Summarize the latest activation in `rows`; unknown stages and unparsable timestamps are ignored. */
export function summarizeLaunch(rows: readonly LaunchStageRow[]): LaunchTiming | null {
  const valid = rows.filter((row) => isLaunchStage(row.stage) && Number.isFinite(Date.parse(row.at)));
  if (!valid.length) return null;
  const activation = valid.map((row) => BigInt(row.activation)).reduce((max, value) => (value > max ? value : max));
  // Time order, not catalog order: a runtime launch prepares its checkout after enrolment.
  const ordered = valid
    .filter((row) => BigInt(row.activation) === activation)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || order(a.stage) - order(b.stage));
  const first = ordered.findIndex((row) => row.stage !== "first_token");
  const ready = ordered.findIndex((row) => row.stage === "harness_ready");
  const last = ready === -1 ? ordered.findLastIndex((row) => row.stage !== "first_token") : ready;
  let slowest: LaunchTiming["slowest"] = null;
  const stages = ordered.map((row, index) => {
    const previous = ordered[index - 1];
    const ms = previous ? Date.parse(row.at) - Date.parse(previous.at) : null;
    if (ms !== null && index > first && index <= last && row.stage !== "first_token" && (!slowest || ms > slowest.ms))
      slowest = { stage: row.stage as LaunchStage, ms };
    return { stage: row.stage as LaunchStage, at: new Date(row.at).toISOString(), ms };
  });
  return {
    activation: activation.toString(),
    stages,
    ready: ready !== -1,
    totalMs: first !== -1 && last > first ? Date.parse(ordered[last]!.at) - Date.parse(ordered[first]!.at) : null,
    slowest,
  };
}

/** Human duration: "850 ms", "12.4 s", "2 min 5 s". */
export function formatLaunchDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/**
 * Server-only SQL: record `stage` for the sandbox's current activation, `elapsedMs` before the database clock.
 * No activation yet (a sandbox started before #2560) records nothing. A repeated or late report keeps the earliest time.
 */
export async function recordLaunchStageSql(
  sql: { query(text: string, values?: unknown[]): Promise<unknown> },
  sandboxId: string,
  stage: LaunchStage,
  elapsedMs = 0,
  generation?: number,
): Promise<void> {
  await sql.query(
    `insert into public.sandbox_launch_stages(sandbox_id,activation,stage,at)
     select $1::uuid,max(l.activation),$2,clock_timestamp()-make_interval(secs=>$3::double precision/1000)
       from public.sandbox_launch_stages l
       join public.sandboxes s on s.id=l.sandbox_id
       where l.sandbox_id=$1::uuid and ($4::bigint is null or (s.lifecycle_generation=$4
         and (s.status='starting' or (s.status='ready' and $2='harness_ready' and s.activity_lease_id is not null))))
       having max(l.activation) is not null
     on conflict(sandbox_id,activation,stage) do update set at=least(sandbox_launch_stages.at,excluded.at)`,
    [sandboxId, stage, Math.max(0, Math.round(elapsedMs)), generation ?? null],
  );
}

/** Assistant output (text or tool calls) from the model, not a prompt echo, tool result or retracted response. */
export const isModelOutput = (event: AgentEvent): boolean =>
  event.kind === "message" && event.responseKind !== "tool_result" && event.retracted !== true;

/**
 * Server-only SQL: record first_token for the sandbox's latest activation from model output (runtime uploads and
 * native Boat/Modal event reads), dated by the event's own time and never later than the database clock. Only output
 * at or after the activation was accepted counts, so an earlier activation's history never dates a resume. Earliest
 * wins.
 */
export async function recordFirstTokenSql(
  sql: { query(text: string, values?: unknown[]): Promise<unknown> },
  sandboxId: string,
  events: readonly AgentEvent[],
): Promise<void> {
  const times = events.filter(isModelOutput).flatMap((event) => (Number.isFinite(event.at) ? [event.at] : []));
  if (!times.length) return;
  await sql.query(
    `with latest as (
       select sandbox_id,activation,at from public.sandbox_launch_stages
        where sandbox_id=$1::uuid and stage='accepted' order by activation desc limit 1),
     observed as (
       select l.sandbox_id,l.activation,least(min(to_timestamp(t.ms/1000.0)),clock_timestamp()) as at
         from latest l cross join unnest($2::double precision[]) as t(ms)
        where to_timestamp(t.ms/1000.0)>=l.at
        group by l.sandbox_id,l.activation)
     insert into public.sandbox_launch_stages(sandbox_id,activation,stage,at)
     select sandbox_id,activation,'first_token',at from observed
     on conflict(sandbox_id,activation,stage) do update set at=least(sandbox_launch_stages.at,excluded.at)`,
    [sandboxId, times],
  );
}

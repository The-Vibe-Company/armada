import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { type FailureDiagnostic, failureDiagnostic, type Sql } from "@armada/core/server";
import { redactForLog } from "./log.ts";
import type { StopRefusalEvidence } from "./stop-refusal-evidence.ts";
import { deferTransactionLog, hasTransactionLogs } from "./wake-bus.ts";

export const REQUEST_ID_HEADER = "x-request-id";
type Log = (line: string) => void;
type RequestContext = { id: string; log: Log | undefined; operation?: string };
const current = new AsyncLocalStorage<RequestContext>();
const stderr: Log = (line) => console.error(line);

export function currentRequestId(): string | undefined {
  return current.getStore()?.id;
}

export function noteControlOperation(operation: string | undefined) {
  const request = current.getStore();
  if (request) request.operation ??= operation ?? "unknown";
}

export function bestEffortLog(write: () => void) {
  try {
    write();
  } catch {
    // A diagnostic sink failure cannot change the operation result.
  }
}

function diagnosticJson(event: object) {
  return JSON.stringify(event, (key, value) =>
    key === "activityLeaseId" && typeof value === "string"
      ? createHash("sha256").update(value.toLowerCase()).digest("hex")
      : value,
  );
}

export function recordActivityDiagnostic(
  event:
    | { event: "sandbox_activity_admitted"; sandboxId: string; activityLeaseId: string | undefined; kind: string }
    | { event: "sandbox_delete_admission_refused"; sandboxId: string; observed: Record<string, unknown> | null },
) {
  bestEffortLog(() => console.info(diagnosticJson(event)));
}

const serverId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

const sequence = /^[0-9]{1,19}$/;

export function recordJobAdmission(db: Sql, operationId: string, generation: number | null, autocommit = false) {
  const request = current.getStore();
  if (!request || !serverId.test(operationId)) return;
  const { id: requestId, log } = request;
  const write = () =>
    bestEffortLog(() => {
      (log ?? console.info)(
        JSON.stringify({
          event: "job_admitted",
          requestId,
          operationId,
          generation:
            generation === null || Number.isSafeInteger(generation) ? (generation?.toString() ?? null) : undefined,
        }),
      );
    });
  if (!deferTransactionLog(db, write) && autocommit) write();
}

export function recordTriggerAdmission(tx: Sql, id: string) {
  bestEffortLog(() => recordJobAdmission(tx, id, null));
}

export async function observeTriggerJobs(
  tx: Sql,
  sandboxId: string,
  source: "status" | "output" | "report" | readonly string[],
) {
  if (!currentRequestId() || !hasTransactionLogs(tx)) return;
  const turns = typeof source !== "string";
  const types = turns
    ? ["turn.finished", "turn.failed"]
    : source === "status"
      ? ["sandbox.stopped", "sandbox.expired", "sandbox.reclaimed"]
      : source === "output"
        ? ["sandbox.output.available"]
        : ["agent.report.ready", "agent.report.blocked"];
  const exportJobs = turns
    ? `and d.payload->>'promptId'=any($3::text[])
      union all
      select j.id, j.xmin from public.sandboxes s cross join unnest($3::text[]) as p(prompt)
      join public.jobs j on j.idem_key=jsonb_build_array('internal',s.org_id,'langfuse_export',s.id,null,p.prompt)::text
      where s.id=$1::uuid and j.kind='langfuse_export' and j.sandbox_id=s.id`
    : "";
  // WARNING: A visible in-progress row can belong to a savepoint with its own xmin.
  async function read() {
    try {
      await tx.query("savepoint admission_read");
      try {
        const { rows } = await tx.query<{ id: string }>(
          `with candidates(id,writer) as materialized (
             select d.id,d.xmin from public.outbound_webhook_deliveries d
             where d.next_attempt_at=now() and d.delivered_at is null and d.attempts<5
               and d.payload->>'sandboxId'=$1::uuid::text and d.payload->>'type'=any($2::text[])
             ${exportJobs}
           )
           select id from candidates cross join (
             select pg_current_xact_id_if_assigned()::text::bigint as top_id
           ) owner
           where writer=pg_current_xact_id_if_assigned()::xid
              or (writer::text::bigint > (top_id & 4294967295)
                  and pg_xact_status(((top_id & ~4294967295::bigint) | writer::text::bigint)::text::xid8)='in progress')`,
          turns ? [sandboxId, types, source] : [sandboxId, types],
        );

        return new Set(rows.map((row) => row.id));
      } catch {
        await tx.query("rollback to savepoint admission_read");
      } finally {
        await tx.query("release savepoint admission_read");
      }
    } catch {
      return;
    }
  }
  const before = await read();
  if (!before) return;
  return async () => {
    for (const id of (await read()) ?? []) if (!before.has(id)) recordTriggerAdmission(tx, id);
  };
}

export async function observeCommittedReport(sql: Sql, id: string, writer: string, started: string) {
  if (!currentRequestId() || !writer || !started || hasTransactionLogs(sql)) return;
  try {
    const { rows } = await sql.query<{ id: string }>(
      `select id from public.outbound_webhook_deliveries
       where next_attempt_at=$3::timestamptz and delivered_at is null and attempts<5
         and xmin=$2::xid and pg_current_xact_id_if_assigned() is null
         and payload->>'sandboxId'=$1::uuid::text and payload->>'type' in ('agent.report.ready','agent.report.blocked')`,
      [id, writer, started],
    );
    for (const row of rows) recordJobAdmission(sql, row.id, null, true);
  } catch {
    return;
  }
}

type TurnOutcome = "admitted" | "deferred" | "denied" | "uncertain";
type JobCommit = { pending?: { write?: () => void } };

export type ClaimSettlement = JobCommit & {
  generation?: string;
  outcome: "done" | "fail" | "retry" | "lost";
  turnOutcome?: TurnOutcome;
};

type Attempt = JobCommit & {
  operationId: string;
  generation: string | null;
  leaseEpoch: string;
  turnOutcome?: TurnOutcome;
  log: Log;
};
const attempts = new AsyncLocalStorage<Attempt>();

function attemptFields(attempt: Attempt) {
  const { operationId, generation, leaseEpoch } = attempt;
  return {
    operationId: serverId.test(operationId) ? operationId : undefined,
    generation: generation === null || sequence.test(generation) ? generation : undefined,
    leaseEpoch: sequence.test(leaseEpoch) ? leaseEpoch : undefined,
  };
}

export function observeJobAttempt<T>(
  { id, generation, lease_epoch }: { id: string; generation: string | null; lease_epoch: string },
  log: Log,
  work: () => T,
  observed?: { id: string; lease_epoch: string },
) {
  if (observed?.id === id && observed.lease_epoch === lease_epoch) return attempts.exit(work);
  const attempt: Attempt = { operationId: id, generation, leaseEpoch: lease_epoch, log };
  return attempts.run(attempt, () => {
    bestEffortLog(() => log(JSON.stringify({ event: "job_attempt", ...attemptFields(attempt) })));
    return work();
  });
}

export function noteJobGeneration(generation: string | null) {
  const attempt = attempts.getStore();
  if (attempt) attempt.generation = generation;
}

export function noteTurnOutcome(outcome: TurnOutcome) {
  const attempt = attempts.getStore();
  if (attempt) attempt.turnOutcome = outcome;
}

export function trackJobCommit(tx: Sql, target: JobCommit | undefined = attempts.getStore()) {
  if (!target) return;
  // WARNING: A scoped transaction can return before its outer owner commits or rolls back.
  const pending: NonNullable<JobCommit["pending"]> = {};
  const confirm = () => {
    delete target.pending;
    pending.write?.();
  };
  if (deferTransactionLog(tx, confirm)) target.pending = pending;
}

export function recordJobOutcome(
  result: "done" | "fail" | "retry" | "lost" | "stale" | "interrupted" | "uncertain" | ClaimSettlement,
) {
  const attempt = attempts.getStore();
  if (!attempt) return;
  if (typeof result !== "string" && result.generation !== undefined) attempt.generation = result.generation;
  const outcome = typeof result === "string" ? result : result.outcome;
  const { turnOutcome: turn, pending } = typeof result === "string" ? attempt : result;
  const committed = outcome === "done" || outcome === "fail" || outcome === "retry";
  const turnOutcome = committed ? turn : undefined;
  const write = () =>
    bestEffortLog(() => {
      attempt.log(
        JSON.stringify({
          event: committed ? "job_committed" : "job_uncommitted",
          ...attemptFields(attempt),
          outcome: outcome === "fail" && turnOutcome === "deferred" ? "retry" : outcome,
          turnOutcome,
        }),
      );
    });
  if (committed && pending) pending.write = write;
  else write();
}

/**
 * Resume a request's correlation inside durable background work it handed off, so provider records there carry the ID returned to the caller. Without a well-formed ID
 * the work runs uncorrelated, like other background provider work.
 */
export function continueRequest<T>(id: string | undefined, work: () => Promise<T>, log?: Log): Promise<T> {
  return id && serverId.test(id) ? current.run({ id, log }, work) : current.exit(work);
}

function requestLogForStatus(status: number) {
  if (status >= 500) return console.error;
  if (status >= 400) return console.warn;
  return console.info;
}

const requestMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const requestPaths = [
  "/healthz",
  "/mcp",
  "/api/v1/sandbox/status",
  "/api/runtime/channel",
  "/api/runtime/enrol",
  "/api/runtime/events",
  "/api/runtime/github/credentials",
  "/api/runtime/model-access",
  "/api/runtime/poll",
  "/api/runtime/progress",
  "/api/runtime/results",
  "/api/runtime/session",
];

function requestPath(pathname: string) {
  if (pathname.startsWith("/mcp/gateway/")) return "/mcp/gateway/:connectionId";
  if (pathname.startsWith("/api/runtime/artifacts/")) return "/api/runtime/artifacts/:digest";
  if (pathname.startsWith("/api/runtime/artifact-sets/")) return "/api/runtime/artifact-sets/:digest";
  return requestPaths.find((path) => path === pathname);
}

/** Generate our own ID. Caller-supplied headers and runtime idempotency keys are independent. */
export function observeRequest<T extends Response | undefined>(
  work: () => T | Promise<T>,
  log?: Log,
  request?: Request,
) {
  const id = crypto.randomUUID();
  const context: RequestContext = { id, log };
  return current.run(context, async () => {
    const started = performance.now();
    let response: T | Response;
    let errorClass: string | undefined;
    try {
      response = await work();
    } catch (error) {
      const diagnostic = failureDiagnostic(error);
      recordOperatorDiagnostic("http.handler", diagnostic);
      errorClass = diagnostic.errorClass;
      response = Response.json({ error: "internal" }, { status: 500 });
    }
    const status = response?.status ?? 101;
    bestEffortLog(() => {
      const requestLog = log ?? requestLogForStatus(status);
      const pathname = request ? new URL(request.url).pathname : undefined;
      const artifactDigest =
        status === 200 && request?.method === "GET" && pathname
          ? /^\/api\/runtime\/artifacts\/([a-f0-9]{64})$/.exec(pathname)?.[1]
          : undefined;
      requestLog(
        JSON.stringify({
          event: "http_request",
          method: request && requestMethods.has(request.method) ? request.method : "unknown",
          operation: context.operation ?? "unknown",
          path: pathname && requestPath(pathname),
          ...(artifactDigest ? { artifactDigest } : {}),
          requestId: id,
          status,
          durationMs: Math.round(performance.now() - started),
          ...(errorClass ? { errorClass } : {}),
        }),
      );
    });
    if (!response) return response;
    const headers = new Headers(response.headers);
    headers.set(REQUEST_ID_HEADER, id);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  });
}

/** Server log sink only. Never attach diagnostics to an HTTP/tool response or sandbox event. */
export function recordOperatorFailure(
  phase: string,
  error: unknown,
  options?: { sandboxId?: string | undefined; log?: Log },
): void {
  recordOperatorDiagnostic(phase, failureDiagnostic(error), options);
}

/** Callers construct these fields from a closed vocabulary or failureDiagnostic. */
export function recordOperatorDiagnostic(
  phase: string,
  diagnostic: FailureDiagnostic,
  options: {
    sandboxId?: string | undefined;
    correlationId?: string | null;
    operationId?: string;
    operationSequence?: string;
    code?: string | undefined;
    refusalCode?: string | undefined;
    causeCode?: string | undefined;
    stopEvidence?: StopRefusalEvidence | null;
    log?: Log;
  } = {},
): void {
  const request = current.getStore();
  const attempt = attempts.getStore();
  const log = options.log ?? request?.log ?? stderr;
  bestEffortLog(() => {
    log(
      diagnosticJson({
        event: "operator_failure",
        phase: redactForLog(phase),
        requestId: options.correlationId && serverId.test(options.correlationId) ? options.correlationId : request?.id,
        sandboxId: options.sandboxId && serverId.test(options.sandboxId) ? options.sandboxId : undefined,
        ...(attempt && (!options.operationId || options.operationId === attempt.operationId)
          ? attemptFields(attempt)
          : {}),
        ...(options.operationId && serverId.test(options.operationId) ? { operationId: options.operationId } : {}),
        operationSequence:
          options.operationSequence && sequence.test(options.operationSequence) ? options.operationSequence : undefined,
        code: options.code,
        refusalCode: options.refusalCode,
        causeCode: options.causeCode,
        stopEvidence: options.stopEvidence,
        ...diagnostic,
      }),
    );
  });
}

type Provider = "boat" | "modal" | "docker";

/** A call's admission slot. Admission marks every enclosing call's slot too. */
type Admission = { admitted: boolean; parent: Admission | undefined };
const admissions = new AsyncLocalStorage<Admission>();

/**
 * Durable enqueue points (Docker host jobs, runtime commands) call this when they create new
 * provider-bound work, never when they find a stored request with the same ID. A replayable call
 * uses it to tell real admission from a retry answered by Armada's database.
 */
export function noteAdmission(): void {
  for (let slot = admissions.getStore(); slot; slot = slot.parent) slot.admitted = true;
}

/**
 * One `provider_call` record per call made inside an HTTP request. `provider` may be resolved
 * late (the enrolled-runtime boundary learns it under its lock), and so may `operation`; `accepted` classifies a
 * returned value, so a refusal reply that does not throw still records `outcome: "error"`. `null` means no
 * provider was reached after all, so nothing is recorded. With `replayable`, a call that returns without
 * admitting new work (see `noteAdmission`) was a replay answered from Armada's database and records
 * nothing; a thrown failure is still recorded.
 */
export async function observeProviderCall<T>(
  provider: Provider | (() => Provider | undefined),
  operation: string | (() => string),
  work: () => Promise<T>,
  accepted: (result: T) => boolean | null = () => true,
  options: { replayable?: boolean; sandboxId?: () => string | undefined } = {},
): Promise<T> {
  const request = current.getStore();
  if (!request) return work();
  const started = performance.now();
  const slot: Admission = { admitted: false, parent: admissions.getStore() };
  let outcome: "ok" | "error" | null = "error";
  try {
    const result = await admissions.run(slot, work);
    const verdict = options.replayable && !slot.admitted ? null : accepted(result);
    outcome = verdict === null ? null : verdict ? "ok" : "error";
    return result;
  } catch (error) {
    bestEffortLog(() => {
      const phase = typeof operation === "function" ? operation() : operation;
      recordOperatorFailure(phase, error, { sandboxId: options.sandboxId?.() });
    });
    throw error;
  } finally {
    if (outcome !== null) {
      bestEffortLog(() => {
        const attempt = attempts.getStore();
        const name = typeof provider === "function" ? provider() : provider;
        const log = request.log ?? (outcome === "ok" ? console.info : console.warn);
        log(
          JSON.stringify({
            event: "provider_call",
            requestId: request.id,
            ...(attempt ? attemptFields(attempt) : {}),
            ...(name ? { provider: name } : {}),
            operation: redactForLog(typeof operation === "function" ? operation() : operation),
            outcome,
            durationMs: Math.round(performance.now() - started),
          }),
        );
      });
    }
  }
}

/** Provider methods are async. Preserve the original receiver and resolve context at invocation. */
export function observeProvider<T extends object>(
  provider: Provider,
  adapter: T,
  options: { replayable?: boolean; sandboxId?: () => string | undefined } = {},
): T {
  return new Proxy(adapter, {
    get(instance, property) {
      const value = Reflect.get(instance, property, instance);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: unknown[]) =>
        observeProviderCall(provider, property, () => Reflect.apply(value, instance, args), undefined, options);
    },
  });
}

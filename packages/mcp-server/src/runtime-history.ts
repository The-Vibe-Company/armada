import {
  type AgentEvent,
  buildEventPage,
  type EventPage,
  type EventsRequest,
  eventPageOptions,
  isFinalPromptStatus,
  type Provider,
  ProviderError,
  type SandboxProviderId,
  type SandboxStatus,
  type SandboxUsage,
  withUsageTotals,
} from "@armada/core";
import { decryptSecret, modalLaunchSetupKeySql, type Sql, VaultError } from "@armada/core/server";
import type { Caller } from "./caller.ts";
import { createSqlData, type DataSource, SANDBOX_USAGE, type SandboxView } from "./data.ts";
import { modalSetupFailureReason } from "./jobs/modal-launch-setup.ts";
import { publicSandboxStatusSql } from "./sandbox-readiness.ts";
import { SANDBOX_VISIBLE } from "./sandbox-visibility.ts";
import { withServerCost } from "./turn-pricing.ts";

/** Durable journal reads, never live host/native-agent observations. */
export function createRuntimeHistory(
  sql: Sql,
  key: string,
  trusted?: {
    provider: SandboxProviderId | "docker";
    authorize(caller: Caller, sandboxId: string): Promise<{ status: string; statusReason: string | null }>;
  },
) {
  const provider = trusted?.provider ?? "boat";
  const data = createSqlData(sql);
  return async (caller: Caller, sandboxId: string, request: Omit<EventsRequest, "sandboxId">): Promise<EventPage> => {
    const denied = () =>
      new ProviderError({
        provider,
        code: "not_found",
        message: "No runtime history for this sandbox.",
        retryable: false,
      });
    const authorize = async () => {
      if (trusted) return trusted.authorize(caller, sandboxId);
      const row = await data(caller).sandboxes.get(sandboxId);
      if (row?.boatRuntime !== true && row?.modalTransport !== "dialout") throw denied();
      return row;
    };
    await authorize();
    const { limit, backward } = eventPageOptions(request, provider);
    const prefix = `ar1_${sandboxId}_`;
    let boundary: string | undefined;
    if (request.cursor !== undefined) {
      boundary = request.cursor.startsWith(prefix) ? request.cursor.slice(prefix.length) : undefined;
      if (boundary === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(boundary) || !Number.isSafeInteger(Number(boundary)))
        throw new ProviderError({
          provider,
          code: "invalid_request",
          message: "Invalid runtime history cursor.",
          retryable: false,
        });
    }
    request.signal?.throwIfAborted();
    const rows = (
      await sql.query<{ sequence: string; event_enc: Uint8Array<ArrayBuffer> }>(
        `select sequence::text,event_enc from public.runtime_events where sandbox_id=$1
       and ($2::bigint is null or sequence ${backward ? "<" : ">"} $2)
       order by runtime_events.sequence ${backward ? "desc" : "asc"} limit $3`,
        [sandboxId, boundary ?? (backward ? null : "0"), limit + 1],
      )
    ).rows;
    let entries: { cursor: string; event: AgentEvent }[];
    try {
      entries = await Promise.all(
        rows.slice(0, limit).map(async (row) => ({
          cursor: `${prefix}${row.sequence}`,
          event: JSON.parse(await decryptSecret(row.event_enc, key)) as AgentEvent,
        })),
      );
    } catch {
      throw new ProviderError({
        provider,
        code: "unavailable",
        message: "Runtime history is unavailable.",
        retryable: false,
      });
    }
    request.signal?.throwIfAborted();
    const page = buildEventPage(entries, request, rows.length > limit, provider);
    // Scope is revalidated after decryption, not merely before the archive query.
    const latest = await authorize();
    request.signal?.throwIfAborted();
    return {
      ...(latest.status === "failed"
        ? { runtimeFailure: { status: "failed" as const, reason: latest.statusReason ?? "Armada runtime failed." } }
        : {}),
      ...page,
      // Raw cursor/limit anchors include inspected unrelated conversation entries.
      // Filter after bounding to preserve forward progress on empty filtered pages.
      events:
        request.conversationId === undefined
          ? page.events
          : page.events.filter((event) => event.conversationId === request.conversationId),
      source: "armada-runtime",
    };
  };
}

export type SandboxLogReader = Pick<Provider, "events" | "get" | "getPrompt"> & {
  followSettled?(fenceEvents?: boolean): Promise<boolean | undefined>;
};

export function createSandboxLogTarget(
  data: DataSource,
  logProvider: (sandbox: SandboxView, caller: Caller) => Promise<SandboxLogReader>,
) {
  return async (caller: Caller, sandboxId: string) => {
    const sandbox = await data(caller).sandboxes.get(sandboxId);
    if (!sandbox) throw new VaultError("not_found", "Sandbox not found.");
    return {
      provider: await logProvider(sandbox, caller),
      providerSandboxId: sandbox.providerSandboxId,
      sandbox,
    };
  };
}

interface JobEvidence {
  job_owned: boolean;
  status: SandboxStatus;
  status_reason: string | null;
  enrolled_status: SandboxStatus | null;
  setup_reason: string | null;
  settled: boolean;
  confirmed_stop: boolean;
  task_prompt: string | null;
  turn_finished: boolean;
  projected: boolean;
  latest_prompt_enc: Uint8Array<ArrayBuffer> | null;
  turn_model: { requestedModel: string | null; evidence: unknown } | null;
  usage: SandboxUsage | null;
}

export function createModalJobReader(sql: Sql, key: string) {
  const data = createSqlData(sql);
  return async (sandbox: SandboxView, caller: Caller) => {
    if (sandbox.modalTransport !== "dialout" || sandbox.lifecycleGeneration === undefined) return null;
    const current = async () => {
      const row = await data(caller).sandboxes.get(sandbox.id);
      if (!row) throw new VaultError("not_found", "No visible runtime sandbox.");
      if (row.lifecycleGeneration !== sandbox.lifecycleGeneration)
        throw new VaultError("conflict", "The sandbox binding changed during observation.");
      return row;
    };
    const scope = [caller.orgs.map((org) => org.orgId), caller.userId, sandbox.id, sandbox.lifecycleGeneration];
    const evidence = async () =>
      (
        await sql.query<JobEvidence>(
          `select exists(select 1 from public.jobs j where j.sandbox_id=s.id and j.kind='launch' and j.payload_enc is not null
            and j.generation<=s.lifecycle_generation
            and j.org_id=s.org_id and j.request_owner_id=s.owner_id) as job_owned,
          s.status::text as status, s.status_reason,
          case when s.status in ('ready','running') then ${publicSandboxStatusSql} end as enrolled_status,
          setup.outcome->>'reason' as setup_reason,
          case
            when s.stop_requested_at is not null or s.status in ('starting','stopping') then false
            when s.status='running' and nullif(s.task_prompt_id,'') is null then false
            when s.status in ('stopped','deleted','failed') then true
            else coalesce(setup.state not in ('leased','queued'),true)
              and not exists(select 1 from public.account_turn_queue q where q.sandbox_id=s.id
                and q.queued_generation=s.lifecycle_generation and q.state in ('queued','dispatching'))
              and not exists(select 1 from public.runtime_idle_turns t where t.sandbox_id=s.id and not t.settled)
              and (nullif(s.task_prompt_id,'') is null or coalesce(turn.settled,false))
          end as settled,
          (s.status in ('stopped','failed') and s.stop_requested_at is null and s.stopped_at is not null) as confirmed_stop,
          nullif(s.task_prompt_id,'') as task_prompt, coalesce(turn.settled,false) as turn_finished,
          ${SANDBOX_USAGE} as usage,
          coalesce(idle.prompt_projection_sequence,0)>=(select coalesce(max(e.sequence),0) from public.runtime_events e
            where e.sandbox_id=s.id) as projected, idle.latest_prompt_enc,
          (select jsonb_build_object('requestedModel',m.requested_model,'evidence',m.evidence)
            from public.sandbox_turn_models m where m.sandbox_id=s.id and m.prompt_id=s.task_prompt_id) as turn_model
         from public.sandboxes s
         left join public.jobs setup on setup.idem_key=${modalLaunchSetupKeySql()}
         left join public.runtime_idle_turns turn on turn.sandbox_id=s.id and turn.prompt_id=s.task_prompt_id
         left join public.runtime_idle_evidence idle on idle.sandbox_id=s.id
         where ${SANDBOX_VISIBLE} and s.id=$3 and s.lifecycle_generation=$4 and s.provider='modal' and s.runtime_transport='dialout'`,
          scope,
        )
      ).rows[0];
    const first = await evidence();
    if (!first?.job_owned) {
      await current();
      return null;
    }
    let observed: JobEvidence = first;
    const revalidate = async () => {
      const latest = await evidence();
      if (!latest) {
        await current();
        throw new VaultError("conflict", "The sandbox binding changed during observation.");
      }
      return latest;
    };
    let initial: JobEvidence | undefined = first;
    const history = createRuntimeHistory(sql, key, {
      provider: "modal",
      async authorize() {
        const known = initial;
        initial = undefined;
        observed = known ?? (await revalidate());
        return { status: observed.status, statusReason: observed.status_reason };
      },
    });
    const events: Provider["events"] = ({ sandboxId: _placement, ...pagination }) =>
      history(caller, sandbox.id, pagination);
    return {
      id: sandbox.provider,
      events,
      enrolledStatus: observed.enrolled_status,
      setupFailure: modalSetupFailureReason(observed.setup_reason),
      verify: current,
      get settled() {
        return observed.settled;
      },
      stopConfirmed: (status: SandboxStatus) => observed.confirmed_stop && observed.status === status,
      journal: {
        promptId: observed.task_prompt,
        unfinished: !observed.turn_finished,
        turnModel: observed.turn_model,
        get usage() {
          return withServerCost(withUsageTotals(observed.usage), sandbox.harness);
        },
      },
      async getPrompt({ promptId, signal }: Parameters<Provider["getPrompt"]>[0]) {
        const { latest_prompt_enc, projected } = observed;
        const unfinished = observed.task_prompt === promptId && !observed.turn_finished;
        if (projected && latest_prompt_enc) {
          const latest = await decryptSecret(latest_prompt_enc, key).then(
            (event) => JSON.parse(event) as AgentEvent,
            () => null,
          );
          if (latest?.kind === "prompt" && latest.promptId === promptId)
            return { promptId, status: latest.status, done: isFinalPromptStatus(latest.status) };
        }
        if (projected && unfinished) return { promptId, status: "running" as const, done: false };
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
          const read = await events({
            sandboxId: sandbox.providerSandboxId,
            direction: "backward",
            limit: 1000,
            maxBytes: 1_048_576,
            ...(cursor ? { cursor } : {}),
            ...(signal ? { signal } : {}),
          });
          const last = read.events.findLast((event) => event.kind === "prompt" && event.promptId === promptId);
          if (last?.kind === "prompt") {
            return { promptId, status: last.status, done: isFinalPromptStatus(last.status) };
          }
          if (!read.hasMore || !read.olderCursor || read.olderCursor === cursor) break;
          cursor = read.olderCursor;
        }
        if (unfinished) return { promptId, status: "running" as const, done: false };
        throw new ProviderError({
          provider: sandbox.provider,
          code: "not_found",
          message: "No recorded runtime prompt.",
          retryable: true,
        });
      },
    };
  };
}

export function createModalLogReader(
  sql: Sql,
  key: string,
  resolveProvider: (sandbox: SandboxView, caller: Caller) => Promise<Provider>,
) {
  const history = createRuntimeHistory(sql, key);
  const jobReader = createModalJobReader(sql, key);
  const read: (sandbox: SandboxView, caller: Caller) => Promise<SandboxLogReader> = async (sandbox, caller) => {
    if (sandbox.modalTransport !== "dialout") return resolveProvider(sandbox, caller);

    let observation: Promise<Provider> | undefined;
    let followed: Awaited<ReturnType<typeof jobReader>> = null;
    const observe = () => (observation ??= resolveProvider(sandbox, caller));
    return {
      events: (request) => followed?.events(request) ?? history(caller, sandbox.id, request),
      async followSettled(fenceEvents = true) {
        const job = await jobReader(sandbox, caller);
        if (fenceEvents) followed = job;
        return job?.settled;
      },
      get: async (...args) => (await observe()).get(...args),
      getPrompt: async (request) => (await observe()).getPrompt(request),
    };
  };
  return read;
}

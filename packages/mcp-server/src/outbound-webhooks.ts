import { createHmac, randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BodyTooLargeError, readBoundedText } from "@armada/auth";
import type { SelfEmitRequest } from "@armada/core/contract";
import { decryptSecret, encryptSecret, type Sql } from "@armada/core/server";
import { FOLLOWUP_COMMAND, UNPUBLISHED_FOLLOWUP } from "./account-turn-recovery.ts";
import type { CallerResult } from "./caller.ts";
import type { Route } from "./http.ts";
import type { Job, JobResult } from "./jobs/runner.ts";
import { DELIVERY_PROOF, type PromptMapping, queuedPromptAliases, validatedNativeId } from "./queued-prompt-ids.ts";
import { recordTriggerAdmission } from "./request-observability.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEBHOOK_EVENT_TYPE = /^[a-z][a-z0-9._-]{0,63}$/;
const MAX_WEBHOOK_EVENT_TYPES = 32;

export function parseWebhookEventTypes(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_WEBHOOK_EVENT_TYPES)
    throw new Error("invalid_event_types");
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error("invalid_event_types");
    const trimmed = item.trim();
    if (!WEBHOOK_EVENT_TYPE.test(trimmed)) throw new Error("invalid_event_types");
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/** Versioned signature binds the timestamp and durable delivery id to the exact bytes. */
export function webhookSignature(secret: string, timestamp: string, id: string, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${id}.${body}`).digest("hex")}`;
}

/** Conservative IPv4-only public egress. DNS is resolved anew and pinned on every attempt. */
export function publicWebhookAddress(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99) || (b === 2 && c === 0))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function endpointUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 2048) throw new Error("invalid_url");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || (url.port && url.port !== "443"))
    throw new Error("invalid_url");
  return url;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/**
 * Pin a validated address while honouring both Node lookup contracts: `net` asks for
 * `all: true` (address records) when it may race families, and a single address otherwise.
 */
export function pinnedLookup(address: string) {
  return (_host: string, options: { all?: boolean | undefined } | number | undefined, callback: LookupCallback) => {
    if (typeof options === "object" && options?.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
}

/** Sends to one already-validated address; the URL host stays the TLS server name and Host header. */
export function postPinned(
  url: URL,
  address: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: "POST", headers, signal, lookup: pinnedLookup(address) }, (response) => {
      // No receiver body is retained or logged. Redirects are never followed.
      const status = response.statusCode ?? 0;
      response.destroy();
      resolve(status);
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function deliver(url: URL, body: string, headers: Record<string, string>, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  let addresses: string[];
  try {
    addresses = await resolver.resolve4(url.hostname);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((address) => !publicWebhookAddress(address)))
    throw new Error("invalid_address");
  const address = addresses[0];
  if (!address) throw new Error("invalid_address");
  return postPinned(url, address, body, headers, signal);
}

export async function enqueueDurableActorWebhook(sql: Sql, orgId: string, actorId: string, event: SelfEmitRequest) {
  const { rows } = await sql.query<{ id: string }>(
    `insert into public.outbound_webhook_deliveries (id,endpoint_id,payload)
     select delivery.id,e.id,jsonb_build_object('id',delivery.id,'type','durable.actor.event',
       'orgId',e.org_id,'actorId',$2::uuid,'occurredAt',clock_timestamp(),'event',$3::jsonb)
     from public.outbound_webhook_endpoints e cross join lateral
       (select gen_random_uuid() as id where e.id is not null) delivery
     where e.org_id=$1 and e.enabled and (e.event_types is null or 'durable.actor.event' = any(e.event_types)) returning id`,
    [orgId, actorId, JSON.stringify(event)],
  );
  for (const row of rows) recordTriggerAdmission(sql, row.id);
}

const aliasTuple = `jsonb_build_array(d.id,q.org_id,q.owner_id,q.sandbox_id,q.request_id,q.native_prompt_id,
  q.queued_generation,q.sequence,e.epoch,e.lifecycle_generation)`;
export const TURN_VERSION = "row(q.xmin,q.ctid,s.xmin,s.ctid,e.xmin,e.ctid)::text";
const proofVersion = `row(${TURN_VERSION},history.versions,proof.unambiguous,d.endpoint_id)::text`;

// At most two command identities. A replay can change xmin without changing the
// first durable reply. Use row versions only for the write fence, never for history.
export const WEBHOOK_EVIDENCE = `${DELIVERY_PROOF}
  left join public.runtime_enrolments e on e.sandbox_id=q.sandbox_id
  cross join lateral (
    select jsonb_object_agg(c.sequence::text,row(c.epoch,c.result_enc is not null,
      c.accepted_prompt_id::text is not distinct from q.native_prompt_id,
      proof.unambiguous is false or c.request_id is not distinct from proof.command_id)::text) as observed,
      string_agg(row(c.xmin,c.ctid)::text,',' order by c.sequence) as versions
    from public.runtime_commands c where ${FOLLOWUP_COMMAND}
  ) history`;

const scoped = `d.confirmed_prompt_alias->'scope'=${aliasTuple}`;
const confirmed = `(${scoped} and d.confirmed_prompt_alias->'accepted'='true'::jsonb)`;

// Only a strict subset of the same evidence can inherit a decision. Revalidate
// a surviving eligible command unless it was part of a rejected ambiguous pair.
function remainder(observed: string, unambiguous: string) {
  return `coalesce((${scoped}
    and d.confirmed_prompt_alias->'commands' @> ${observed}
    and d.confirmed_prompt_alias->'commands' <> ${observed}
    and ((${unambiguous} is null and d.confirmed_prompt_alias->'accepted'='true'::jsonb)
      or (${unambiguous} is true and d.confirmed_prompt_alias->'accepted'='false'::jsonb))),false)`;
}

type Decision = Pick<PromptMapping, "sandbox_id" | "request_id"> & {
  native_prompt_id: string;
  version: string;
  accepted: boolean;
  observed: Record<string, string>;
  unambiguous: boolean | null;
  delivery_id?: string;
};

export async function recordWebhookDecisions(tx: Sql, decisions: Decision[], job?: Job) {
  const retained = new Set<string>();
  if (!decisions.length) return retained;
  const projecting = decisions[0]?.delivery_id !== undefined;
  const keep = remainder("a.observed", "a.unambiguous");
  // A stale-only prune can retain a positive even when validation found no
  // eligible command. Fence it against new arrivals just like a fresh positive.
  const valid = projecting
    ? `proof.late_followup and not ${keep} and a.version=${proofVersion}`
    : `a.version=${TURN_VERSION} and (not (a.accepted or ${keep})
        or not exists(select 1 from public.runtime_commands c where ${FOLLOWUP_COMMAND}))`;
  const statement = `with targets as materialized (
       select d.id,d.ctid as tid,d.endpoint_id,q.sandbox_id,q.request_id,
         case when ${keep} then d.confirmed_prompt_alias
           when a.accepted or a.unambiguous is false then jsonb_build_object(
             'scope',${aliasTuple},'accepted',a.accepted,'commands',a.observed) end as alias,
         q.result_enc is not null and a.accepted as published,(${UNPUBLISHED_FOLLOWUP} and ${valid}) as valid
       from jsonb_to_recordset($1::jsonb) as a(sandbox_id uuid,request_id uuid,native_prompt_id text,
         version text,accepted boolean,delivery_id uuid,observed jsonb,unambiguous boolean)
       join public.account_turn_queue q using(sandbox_id,request_id,native_prompt_id)
       join public.sandboxes s on s.id=q.sandbox_id and s.owner_id=q.owner_id and s.org_id=q.org_id
       join public.outbound_webhook_endpoints endpoint on endpoint.org_id=q.org_id
       join public.outbound_webhook_deliveries d on d.endpoint_id=endpoint.id and d.payload->>'sandboxId'=a.sandbox_id::text
         and d.payload->>'promptId'=a.native_prompt_id and (a.delivery_id is null or d.id=a.delivery_id)
       ${projecting ? WEBHOOK_EVIDENCE : "left join public.runtime_enrolments e on e.sandbox_id=q.sandbox_id"}
       where $2::bigint is null or exists(select 1 from public.jobs j where j.id=d.id and j.org_id=q.org_id
         and j.kind='webhook' and j.state='leased' and j.lease_epoch=$2 and j.lease_owner=$3 and j.lease_until>clock_timestamp())
     ), updated as (
       update public.outbound_webhook_deliveries d set confirmed_prompt_alias=t.alias from targets t
       where t.valid and d.id=t.id and d.endpoint_id=t.endpoint_id and d.ctid=t.tid
       returning d.id
     ) select t.sandbox_id,t.request_id,coalesce(t.alias->'accepted'='true'::jsonb,false) as accepted,
         t.published or u.id is not null as applied,t.valid and u.id is null as contested
       from targets t left join updated u using(id)`;
  const args = [JSON.stringify(decisions), job?.lease_epoch ?? null, job?.lease_owner ?? null];
  const apply = () =>
    tx.query<Pick<Decision, "sandbox_id" | "request_id" | "accepted"> & { applied: boolean; contested: boolean }>(
      statement,
      args,
    );
  const initial = await apply();
  const result = projecting && initial.rows.some((r) => r.contested) ? await apply() : initial;
  if ((projecting && result.rows.length !== decisions.length) || result.rows.some((r) => !r.applied))
    throw Error("Webhook evidence changed.");
  for (const row of result.rows) if (row.accepted) retained.add(`${row.sandbox_id}:${row.request_id}`);
  return retained;
}

export function createOutboundWebhooks(
  sql: Sql,
  key: string | undefined,
  dashboardUrl: string,
  { now = Date.now, send = deliver } = {},
) {
  async function project(org: string, endpoint: string | null, job?: Job) {
    type Delivery = { id: string; payload: Record<string, unknown> };
    type Times = { created_at: Date; delivered_at: Date | null; next_attempt_at: Date };
    type Projection = Pick<Decision, "version" | "observed"> & {
      delivery: Delivery;
      confirmed: boolean;
      unproven: boolean;
      remainder: boolean;
      unchanged: boolean;
    };
    const { rows } = await sql.query<PromptMapping & Times & Projection>(
      `with page as (
        select d.id,d.endpoint_id,d.payload,d.attempts,d.next_attempt_at,d.delivered_at,d.last_status,d.created_at
        from public.outbound_webhook_deliveries d join public.outbound_webhook_endpoints ep on ep.id=d.endpoint_id
        where ep.org_id=$1 and ($2::uuid is null or ep.id=$2) and ($3::uuid is null or d.id=$3)
        order by d.created_at desc,d.id desc limit 100
      )
      select to_jsonb(page) as delivery,page.created_at,page.delivered_at,page.next_attempt_at,q.sandbox_id,q.request_id,q.native_prompt_id,q.result_enc,proof.*,
        ${proofVersion} as version,history.observed,coalesce(${confirmed},false) as confirmed,
        ${remainder("history.observed", "proof.unambiguous")} as remainder,
        d.confirmed_prompt_alias->'commands'=history.observed as unchanged,
        (${UNPUBLISHED_FOLLOWUP} and proof.late_followup is null and not exists(
          select 1 from public.runtime_resumes r where r.sandbox_id=q.sandbox_id and r.request_id=q.request_id
            and r.receipt->>'promptId'=q.native_prompt_id)) as unproven
      from page join public.outbound_webhook_deliveries d on d.id=page.id
      left join public.sandboxes s on s.id=(page.payload->>'sandboxId')::uuid and s.org_id=$1
      left join public.account_turn_queue q on q.sandbox_id=s.id and q.org_id=s.org_id and q.owner_id=s.owner_id
        and page.payload->>'promptId' is not null
        and (q.native_prompt_id=page.payload->>'promptId' or (q.native_prompt_id is null and q.result_enc is not null
          and page.id=(select p.id from page p where p.payload->>'sandboxId'=s.id::text and p.payload->>'promptId' is not null limit 1)))
      ${WEBHOOK_EVIDENCE}
      order by page.created_at desc,page.id desc,q.sequence`,
      [org, endpoint, job?.id ?? null],
    );
    const deliveries = new Map<string, Delivery & Times>();
    const decisions: Decision[] = [];
    const published = new Map<string, string>();
    const aliases = new Map<string, string>();
    for (const r of rows) {
      const { delivery, sandbox_id, request_id, native_prompt_id, version } = r;
      const { id } = delivery;
      const { created_at, delivered_at, next_attempt_at } = r;
      deliveries.set(id, { ...delivery, created_at, delivered_at, next_attempt_at });
      if (!request_id) continue;
      if (r.result_enc) {
        const native = native_prompt_id ?? (await queuedPromptAliases([r], key)).keys().next().value;
        if (native) published.set(`${sandbox_id}:${native}`, request_id);
      } else if (native_prompt_id) {
        const accepted =
          r.unproven || (r.late_followup && r.remainder && key)
            ? r.confirmed
            : !!(await validatedNativeId(r, key, key ? "prune" : "read"));
        if (accepted) aliases.set(id, request_id);
        if (r.late_followup && key && !r.remainder && (!accepted || !r.confirmed || !r.unchanged))
          decisions.push({
            delivery_id: id,
            sandbox_id,
            request_id,
            native_prompt_id,
            version,
            accepted,
            observed: r.observed,
            unambiguous: r.unambiguous,
          });
      }
    }
    if (decisions.length) {
      const confirm = (tx: Sql) => recordWebhookDecisions(tx, decisions, job);
      await (sql.transaction ? sql.transaction(confirm) : confirm(sql));
    }
    for (const [id, d] of deliveries) {
      const promptId = published.get(`${d.payload.sandboxId}:${d.payload.promptId}`) ?? aliases.get(id);
      if (promptId) d.payload = { ...d.payload, promptId };
    }
    return [...deliveries.values()];
  }

  return {
    route(authenticate: (request: Request) => Promise<CallerResult>): Route {
      return async (request) => {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path !== "/api/v1/webhooks" && !path.startsWith("/api/v1/webhooks/")) return null;
        try {
          const auth = await authenticate(request);
          if (!auth.ok) return Response.json({ error: "unauthorized" }, { status: 401 });
          const org = url.searchParams.get("org");
          if (!org || !UUID.test(org)) return Response.json({ error: "org UUID required" }, { status: 400 });
          if (!auth.caller.orgs.some((m) => m.orgId === org && m.role === "admin"))
            return Response.json({ error: "forbidden" }, { status: 403 });
          if (path === "/api/v1/webhooks/deliveries" && request.method === "GET") {
            const endpoint = url.searchParams.get("endpointId");
            if (endpoint && !UUID.test(endpoint))
              return Response.json({ error: "invalid endpointId" }, { status: 400 });
            return Response.json({ deliveries: await project(org, endpoint) });
          }
          if (path === "/api/v1/webhooks" && request.method === "GET") {
            const rows = await sql.query(
              `select id,url,enabled,event_types,created_at from public.outbound_webhook_endpoints where org_id=$1 order by created_at desc limit 100`,
              [org],
            );
            return Response.json({ endpoints: rows.rows });
          }
          if (path === "/api/v1/webhooks" && request.method === "POST") {
            let raw: string;
            try {
              raw = await readBoundedText(request, 4096);
            } catch (error) {
              if (error instanceof BodyTooLargeError)
                return Response.json({ error: "body too large" }, { status: 413 });
              throw error;
            }
            let parsed: { url?: unknown; eventTypes?: unknown; event_types?: unknown };
            let target: URL;
            try {
              parsed = JSON.parse(raw) as { url?: unknown; eventTypes?: unknown; event_types?: unknown };
              target = endpointUrl(parsed.url);
            } catch {
              return Response.json({ error: "A public HTTPS URL on port 443 is required" }, { status: 400 });
            }
            let eventTypes: string[] | null;
            try {
              eventTypes = parseWebhookEventTypes(
                parsed.eventTypes !== undefined ? parsed.eventTypes : parsed.event_types,
              );
            } catch {
              return Response.json(
                { error: "eventTypes must be null or a non-empty array of valid event type names" },
                { status: 400 },
              );
            }
            const secret = randomBytes(32).toString("hex");
            const encrypted = await encryptSecret(secret, key);
            const rows = await sql.query(
              `insert into public.outbound_webhook_endpoints(org_id,url,secret_enc,event_types) values($1,$2,$3,$4) returning id,url,enabled,event_types,created_at`,
              [org, target.href, encrypted, eventTypes],
            );
            return Response.json(
              { endpoint: rows.rows[0], secret },
              { status: 201, headers: { "Cache-Control": "no-store" } },
            );
          }
          const id = path.slice("/api/v1/webhooks/".length);
          if (request.method === "PATCH" && UUID.test(id)) {
            let raw: string;
            try {
              raw = await readBoundedText(request, 4096);
            } catch (error) {
              if (error instanceof BodyTooLargeError)
                return Response.json({ error: "body too large" }, { status: 413 });
              throw error;
            }
            let parsed: { eventTypes?: unknown; event_types?: unknown; enabled?: unknown };
            try {
              parsed = JSON.parse(raw) as { eventTypes?: unknown; event_types?: unknown; enabled?: unknown };
            } catch {
              return Response.json({ error: "invalid JSON body" }, { status: 400 });
            }
            const hasEventTypes = "eventTypes" in parsed || "event_types" in parsed;
            const hasEnabled = "enabled" in parsed;
            if (!hasEventTypes && !hasEnabled) {
              return Response.json({ error: "Provide eventTypes or enabled to update" }, { status: 400 });
            }
            let eventTypes: string[] | null = null;
            if (hasEventTypes) {
              try {
                eventTypes = parseWebhookEventTypes("eventTypes" in parsed ? parsed.eventTypes : parsed.event_types);
              } catch {
                return Response.json(
                  { error: "eventTypes must be null or a non-empty array of valid event type names" },
                  { status: 400 },
                );
              }
            }
            if (hasEnabled && typeof parsed.enabled !== "boolean") {
              return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
            }
            const rows = await sql.query(
              `update public.outbound_webhook_endpoints
               set event_types = case when $3::boolean then $4::text[] else event_types end,
                   enabled = case when $5::boolean then $6::boolean else enabled end
               where id=$1 and org_id=$2
               returning id,url,enabled,event_types,created_at`,
              [id, org, hasEventTypes, eventTypes, hasEnabled, hasEnabled ? parsed.enabled : false],
            );
            if (!rows.rows[0]) return Response.json({ error: "not_found" }, { status: 404 });
            return Response.json({ endpoint: rows.rows[0] });
          }
          if (request.method === "DELETE" && UUID.test(id)) {
            // Keep delivery history while cancelling future sends.
            await sql.query(`update public.outbound_webhook_endpoints set enabled=false where id=$1 and org_id=$2`, [
              id,
              org,
            ]);
            return new Response(null, { status: 204 });
          }
          return Response.json({ error: "not_found" }, { status: 404 });
        } catch {
          return Response.json({ error: "webhooks_unavailable" }, { status: 503 });
        }
      };
    },
    async run(
      job: Job,
      {
        signal,
        canDispatch,
      }: {
        signal: AbortSignal;
        canDispatch(): Promise<boolean>;
      },
    ) {
      const rows = await sql.query<{
        id: string;
        url: string;
        secret_enc: Uint8Array<ArrayBuffer>;
        payload: Record<string, unknown>;
        attempts: number;
        next_attempt_at: Date;
        org_id: string;
        alias_ready: boolean;
      }>(
        `
        select d.id,d.payload,d.attempts,d.next_attempt_at,e.url,e.secret_enc,e.org_id,
          -- Only a prompt identity can need a public alias, and only one not yet captured.
          -- A pending command blocks only while its epoch can still complete it (an
          -- active session in the sandbox's current lifecycle); a superseded command can
          -- never produce the alias, so it must not hold any delivery.
          (d.payload->>'promptId' is null
            or exists(select 1 from public.account_turn_queue a
              where a.sandbox_id::text=d.payload->>'sandboxId' and a.native_prompt_id=d.payload->>'promptId')
            or not exists(select 1 from public.account_turn_queue q
            where q.sandbox_id::text=d.payload->>'sandboxId'
              and q.native_prompt_id is null and q.result_enc is null
              and (q.state='dispatching' or exists(select 1 from public.runtime_commands c
                join public.sandboxes s on s.id=c.sandbox_id
                join public.runtime_enrolments r on r.sandbox_id=c.sandbox_id and r.epoch=c.epoch
                  and r.lifecycle_generation=s.lifecycle_generation and r.runtime_hash is not null
                where c.sandbox_id=q.sandbox_id and c.result_enc is null
                  and c.request_id in ('follow_'||q.request_id::text,'docker_prompt_'||q.request_id::text,'resume_'||q.request_id::text))))) as alias_ready
        from public.outbound_webhook_deliveries d
        join public.outbound_webhook_endpoints e on e.id=d.endpoint_id
        where d.id=$1 and e.enabled and d.delivered_at is null
        for update of d
      `,
        [job.id],
      );
      const row = rows.rows[0];
      if (!row) return { status: "done" } satisfies JobResult;
      if (row.attempts >= 5) return { status: "fail", reason: "delivery_attempts_exhausted" } satisfies JobResult;
      const due = new Date(row.next_attempt_at);
      if (due.getTime() > now()) return { status: "retry", after: due } satisfies JobResult;
      if (!row.alias_ready) return { status: "retry", after: new Date(now() + 1_000) } satisfies JobResult;
      if (!(await canDispatch())) return { status: "fail", reason: "dispatch_unavailable" } satisfies JobResult;
      const payload = row.payload.promptId ? (await project(row.org_id, null, job))[0]?.payload : row.payload;
      if (!payload) return { status: "done" } satisfies JobResult;
      const reservation = await sql.query<{ attempts: number }>(
        `with claim as (
           select id from public.jobs where id=$1 and kind='webhook' and state='leased'
             and lease_epoch=$2 and lease_until>clock_timestamp() and lease_owner=$4 and org_id=$5
           for update
         ) update public.outbound_webhook_deliveries d set attempts=d.attempts+1
           from claim where d.id=claim.id and d.attempts=$3 returning d.attempts`,
        [row.id, job.lease_epoch, row.attempts, job.lease_owner, row.org_id],
      );
      const attempt = reservation.rows[0];
      if (!attempt) return { status: "fail", reason: "dispatch_unavailable" } satisfies JobResult;
      let status: number | null;
      try {
        const secret = await decryptSecret(row.secret_enc, key);
        const timestamp = String(Math.floor(now() / 1000));
        const body = JSON.stringify({
          ...payload,
          ...(typeof row.payload.sandboxId === "string" && {
            links: { sandbox: `${dashboardUrl.replace(/\/$/, "")}/sandboxes/${row.payload.sandboxId}` },
          }),
        });
        signal.throwIfAborted();
        status = await send(
          endpointUrl(row.url),
          body,
          {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
            "Armada-Webhook-Id": row.id,
            "Armada-Webhook-Timestamp": timestamp,
            "Armada-Webhook-Signature": webhookSignature(secret, timestamp, row.id, body),
          },
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        );
      } catch {
        status = null;
      }
      const success = status !== null && status >= 200 && status < 300;
      const { attempts } = attempt;
      const after = new Date(now() + Math.min(3600, 30 * 2 ** (attempts - 1)) * 1_000);
      const result: JobResult = success
        ? { status: "done" }
        : attempts < 5
          ? { status: "retry", after }
          : { status: "fail", reason: "delivery_attempts_exhausted" };
      return {
        ...result,
        async commit(tx: Sql) {
          await tx.query(
            `update public.outbound_webhook_deliveries
             set last_status=$3,delivered_at=case when $4 then now() else null end,next_attempt_at=$5
             where id=$1 and attempts=$2`,
            [row.id, attempts, status, success, after],
          );
        },
      } satisfies JobResult;
    },
  };
}

export async function pruneCompletedWebhookDeliveries(sql: Sql, cutoff: Date, batchLimit = 5000) {
  if (!Number.isFinite(cutoff.getTime())) throw new Error("Invalid retention cutoff.");
  if (!Number.isInteger(batchLimit) || batchLimit <= 0) throw new Error("Invalid retention batch limit.");
  const { rows } = await sql.query<{ count: number }>(
    `with batch as (
       select ctid
       from public.outbound_webhook_deliveries
       where (delivered_at is not null or attempts >= 5)
         and created_at < $1::timestamptz
       limit $2
       for update skip locked
     ), deleted as (
       delete from public.outbound_webhook_deliveries d
       using batch
       where d.ctid = batch.ctid
       returning 1
     )
     select count(*)::int as count from deleted`,
    [cutoff.toISOString(), batchLimit],
  );
  return rows[0]?.count ?? 0;
}

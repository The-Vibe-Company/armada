import { createHmac, randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BodyTooLargeError, readBoundedText } from "@armada/auth";
import type { SelfEmitRequest } from "@armada/core/contract";
import { decryptSecret, encryptSecret, type Sql } from "@armada/core/server";
import { UNPUBLISHED_FOLLOWUP } from "./account-turn-recovery.ts";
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

export function createOutboundWebhooks(
  sql: Sql,
  key: string | undefined,
  dashboardUrl: string,
  { now = Date.now, send = deliver } = {},
) {
  async function publicPayloads(deliveries: { id: string; payload: Record<string, unknown> }[], org: string) {
    const payloads = deliveries.map((d) => d.payload);
    const sandboxIds = [
      ...new Set(
        payloads.flatMap((p) =>
          typeof p.promptId === "string" && typeof p.sandboxId === "string" ? [p.sandboxId] : [],
        ),
      ),
    ];
    if (!sandboxIds.length) return [...payloads];
    const receipts = await sql.query<
      PromptMapping & {
        owner_id: string;
        queued_generation: string;
        unproven: boolean;
        delivery_id: string | null;
        evidence: Uint8Array<ArrayBuffer> | null;
      }
    >(
      `select q.sandbox_id::text as sandbox_id,q.request_id,q.native_prompt_id,q.result_enc,proof.*,
         q.owner_id,q.queued_generation::text,saved.delivery_id,saved.evidence,
         (${UNPUBLISHED_FOLLOWUP} and proof.late_followup is null and not exists(
           select 1 from public.runtime_resumes r where r.sandbox_id=q.sandbox_id and r.request_id=q.request_id
             and r.receipt->>'promptId'=q.native_prompt_id)) as unproven
       from public.account_turn_queue q join public.sandboxes s on s.id=q.sandbox_id
       ${DELIVERY_PROOF}
       left join (
         select d.id as delivery_id,d.payload,j.payload_enc as evidence
         from public.outbound_webhook_deliveries d join public.jobs j on j.id=d.id
         where d.id=any($3::uuid[]) and j.kind='webhook' and j.org_id=$2 and j.payload_enc is not null
       ) saved on saved.payload->>'sandboxId'=q.sandbox_id::text and saved.payload->>'promptId'=q.native_prompt_id
       where q.sandbox_id = any($1::uuid[]) and q.org_id=$2 and s.org_id=q.org_id and s.owner_id=q.owner_id
         and (q.native_prompt_id is not null or q.result_enc is not null) order by q.sequence`,
      [sandboxIds, org, deliveries.map((d) => d.id)],
    );
    const retained = new Map<string, string>();
    const bySandbox = new Map<string, typeof receipts.rows>();
    for (const r of receipts.rows) {
      const group = bySandbox.get(r.sandbox_id) ?? [];
      group.push(r);
      bySandbox.set(r.sandbox_id, group);
    }
    const aliasesBySandbox = new Map<string, Map<string, string>>();
    for (const [sandboxId, group] of bySandbox) {
      const aliases = await queuedPromptAliases(
        group.filter((r) => !r.native_prompt_id && r.result_enc !== null),
        key,
      );
      for (const r of group) {
        if (r.delivery_id && r.evidence && key) {
          const saved = JSON.parse(await decryptSecret(r.evidence, key));
          if (
            saved.org_id === org &&
            saved.owner_id === r.owner_id &&
            saved.queued_generation === r.queued_generation &&
            saved.sandbox_id === sandboxId &&
            saved.request_id === r.request_id &&
            saved.native_prompt_id === r.native_prompt_id
          )
            retained.set(r.delivery_id, r.request_id);
        }
        // A legacy sweep leaves exactly the same mapping for a valid ACK and a missing reply.
        if (r.unproven) continue;
        const nativeId = await validatedNativeId(r, key);
        if (nativeId) aliases.set(nativeId, r.request_id);
      }
      aliasesBySandbox.set(sandboxId, aliases);
    }
    return deliveries.map(({ id, payload: p }) =>
      typeof p.promptId === "string" && typeof p.sandboxId === "string"
        ? { ...p, promptId: retained.get(id) ?? aliasesBySandbox.get(p.sandboxId)?.get(p.promptId) ?? p.promptId }
        : p,
    );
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
            const rows = await sql.query<{ id: string; payload: Record<string, unknown> }>(
              `select d.id,d.endpoint_id,d.payload,d.attempts,d.next_attempt_at,d.delivered_at,d.last_status,d.created_at
              from public.outbound_webhook_deliveries d join public.outbound_webhook_endpoints e on e.id=d.endpoint_id
              where e.org_id=$1 and ($2::uuid is null or e.id=$2::uuid) order by d.created_at desc,d.id desc limit 100`,
              [org, endpoint],
            );
            const payloads = await publicPayloads(rows.rows, org);
            return Response.json({
              deliveries: rows.rows.map((row, index) => ({ ...row, payload: payloads[index]! })),
            });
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
      const reservation = await sql.query<{ attempts: number }>(
        `with claim as (
           select id from public.jobs where id=$1 and kind='webhook' and state='leased'
             and lease_epoch=$2 and lease_until>clock_timestamp()
           for update
         ) update public.outbound_webhook_deliveries d set attempts=d.attempts+1
           from claim where d.id=claim.id and d.attempts=$3 returning d.attempts`,
        [row.id, job.lease_epoch, row.attempts],
      );
      const attempt = reservation.rows[0];
      if (!attempt) return { status: "fail", reason: "dispatch_unavailable" } satisfies JobResult;
      let status: number | null;
      try {
        const secret = await decryptSecret(row.secret_enc, key);
        const timestamp = String(Math.floor(now() / 1000));
        const payload = (await publicPayloads([row], row.org_id))[0]!;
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

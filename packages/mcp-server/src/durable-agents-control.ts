import { BodyTooLargeError, readBoundedText } from "@armada/auth";
import { API_FAILURE_STATUS, type Sql } from "@armada/core";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { VaultError } from "@armada/core/server";
import type { ZodType } from "zod";
import { apiFailureCode } from "./api-failure.ts";
import type { Caller } from "./caller.ts";
import { bearerToken } from "./caller.ts";
import { authenticatedControlCaller, selectedCaller, Unauthorized } from "./control-caller.ts";
import type { ControlOptions } from "./control-options.ts";
import { VAULT_STATUS } from "./control-response.ts";
import { childControl, childRoute } from "./durable-agents-child-control.ts";
import { childKey } from "./durable-agents-children.ts";
import { changeDurableImage } from "./durable-agents-image.ts";
import { requestDurableIdle } from "./durable-agents-jobs.ts";
import { type Actor, durableStore, unavailable } from "./durable-agents-store.ts";
import type { Route } from "./http.ts";
import { templateRuntime } from "./launch-control.ts";
import { enqueueDurableActorWebhook } from "./outbound-webhooks.ts";
import { usesHostLaunch } from "./provider-runtime-admission.ts";
import type { ServerServices } from "./server-services.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const invalid = () => new VaultError("invalid", "Invalid durable agent request.");
const absent = () => new VaultError("not_found", "Durable agent or launch source not found.");
const publicFields = new Set(ops.get.output.options.flatMap((variant) => Object.keys(variant.shape)));
const metadata = (actor: Actor) =>
  Object.fromEntries(Object.entries(actor).filter(([field]) => publicFields.has(field)));

function validate<T>(schema: ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
async function readBody(request: Request, maxBytes: number) {
  const raw = await readBoundedText(request, maxBytes);
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    throw invalid();
  }
}

type Services = Pick<ServerServices, "jobs" | "templates" | "dockerEnabled"> & {
  sql: Sql;
  config: Pick<ServerServices["config"], "encryptionKey">;
  handlerOptions: Parameters<typeof authenticatedControlCaller>[1];
  control: Parameters<typeof templateRuntime>[0] & Omit<ControlOptions, "authStore" | "supabase">;
};
export function durableRoutes({ sql, config, jobs, handlerOptions, control, templates, dockerEnabled }: Services) {
  const key = config.encryptionKey;
  const store = durableStore(sql, key, jobs);
  const route: Route = async (request) => {
    const url = new URL(request.url);
    const base = "/api/v1/durable-agents";
    const self = "/api/v1/actors/self/";
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`) && !url.pathname.startsWith(self)) return null;
    const headers = { "Cache-Control": "no-store" };
    const result = (value: unknown, status = 200) => Response.json(value, { status, headers });
    const failure = (code: string, status: number, message: string) => result({ error: { code, message } }, status);
    try {
      if (url.pathname.startsWith(self)) {
        const child = childRoute(url.pathname, request.method);
        if (request.method !== "POST" && !child) throw absent();
        const bearer = bearerToken(request.headers.get("authorization")) ?? "";
        const [orgId, id, signature] = bearer.split(".");
        if (!orgId || !id || !uuid.test(orgId) || !uuid.test(id) || !signature || bearer.length !== 138)
          return failure("unauthorized", 401, "Actor token required.");
        const scope = { orgId, id };
        const authenticate = async (tx: Sql) => {
          const actor = await store.authenticate(tx, bearer, scope);
          if (!actor) throw new Unauthorized("Actor token refused.");
          return actor;
        };
        if (child) {
          const actor = await store.transaction(authenticate);
          if (child.operation === ops.selfStopChild) control.configureStopRequest?.(request);
          return await childControl({ key, sql, options: { ...control, ...handlerOptions } }, actor, child);
        }
        const operation = [ops.selfAlarm, ops.selfEmit, ops.selfSpawnChild, ops.selfIdle].find(
          (o) => o.route.path === url.pathname,
        );
        if (!operation) throw absent();
        const input: unknown = await readBody(
          request,
          "maxBodyBytes" in operation.input ? operation.input.maxBodyBytes : 1024,
        );
        if (operation === ops.selfSpawnChild) {
          const { templateId, idempotencyKey, ...options } = validate(ops.selfSpawnChild.input.body, input);
          const authorizeChild = async (tx: Sql) => {
            const actor = await authenticate(tx);
            if (!actor.allowedChildTemplates.includes(templateId.toLowerCase()))
              throw new VaultError("forbidden", "Child template is not allowed.");
            return actor;
          };
          const actor = await store.transaction(authorizeChild);
          const caller: Caller = { userId: actor.ownerId, orgs: [{ orgId, role: "member" }], via: "service" };
          const runtime = templateRuntime(control, caller);
          if (!runtime) throw unavailable();
          const fenceAdmission = async (tx: Sql) => {
            await authorizeChild(tx);
          };
          const template = templateId.toLowerCase();
          const launch = {
            org: orgId,
            id: template,
            requestKey: childKey(key, actor, idempotencyKey),
            ...options,
          };
          const child = await templates.command(caller, "launch", launch, { ...runtime, fenceAdmission });
          if (child.state === "failed" && child.failureCode === "account_low_quota") {
            throw new VaultError("account_low_quota", "Child launch refused.");
          }
          if (child.state === "failed" && typeof child.id === "string") {
            const { rows } = await sql.query("select 1 from public.sandboxes where id=$1", [child.id]);
            if (!rows.length)
              return failure(
                "start_failed",
                422,
                "Child launch refused before a sandbox was created. Retry with a new idempotency key.",
              );
          }
          if (child.state !== "succeeded") throw unavailable();
          return result(ops.selfSpawnChild.output.parse({ sandboxId: child.id }));
        }
        return await store.transaction(async (tx) => {
          const actor = await authenticate(tx);
          if (operation === ops.selfAlarm) {
            return result(await store.alarm(tx, actor, validate(ops.selfAlarm.input.body, input)));
          }
          if (operation === ops.selfEmit) {
            await enqueueDurableActorWebhook(tx, orgId, id, validate(ops.selfEmit.input.body, input));
            return result({ accepted: true });
          }
          validate(ops.selfIdle.input.body, input);
          await requestDurableIdle(tx, store, actor);
          return result({ status: "draining" });
        });
      }
      const caller = await authenticatedControlCaller(request, handlerOptions);
      if (!caller) return failure("unauthorized", 401, "Authentication required.");
      const { org } = validate(ops.list.input.query, Object.fromEntries(url.searchParams));
      const selected = await selectedCaller(control, caller, org);
      if (selected.orgs.length !== 1) throw invalid();
      const { orgId, role } = selected.orgs[0]!;
      if (url.pathname === base && request.method === "GET") {
        const { rows } = await store.list(orgId);
        return result({ agents: rows.map(metadata) });
      }
      if (url.pathname === base && request.method === "POST") {
        const input = validate(ops.create.input.body, await readBody(request, ops.create.input.maxBodyBytes));
        if (usesHostLaunch(input.provider) && !dockerEnabled)
          return failure("unavailable", VAULT_STATUS.unavailable, "Docker placement is disabled on this server.");
        const id = crypto.randomUUID();
        return await store.transaction(async (tx) => {
          const actor = await store.create(tx, { id, orgId }, caller.userId, input);
          return result(metadata(actor), 201);
        });
      }
      const [, id, action, extra] = url.pathname.slice(base.length).split("/");
      if (!id || extra !== undefined || !ops.get.input.path.id.safeParse(id).success) throw absent();
      const event =
        request.method === "POST" && action === "events"
          ? validate(ops.enqueueEvent.input.body, await readBody(request, ops.enqueueEvent.input.maxBodyBytes))
          : undefined;
      const accounts =
        request.method === "POST" && action === "accounts"
          ? validate(ops.updateAccounts.input.body, await readBody(request, ops.updateAccounts.input.maxBodyBytes))
          : undefined;
      const image =
        request.method === "POST" && action === "image"
          ? validate(ops.updateImage.input.body, await readBody(request, ops.updateImage.input.maxBodyBytes))
          : undefined;
      return await store.transaction(async (tx) => {
        const actor = await store.read(tx, { id, orgId }, request.method === "POST");
        if (!actor) throw absent();
        if (request.method === "GET" && !action) return result(metadata(actor));
        if (request.method !== "POST") throw absent();
        if (image) {
          if (actor.ownerId !== caller.userId)
            throw new VaultError("forbidden", "Only the durable agent owner can change its image.");
          return result(metadata(await changeDurableImage(tx, store, actor, image)));
        }
        if (actor.ownerId !== caller.userId && role !== "admin")
          throw new VaultError("forbidden", "Durable agent control requires ownership or organization administration.");
        if (event) return result(await store.event(tx, actor, event.idempotencyKey, event.type, event.payload));
        if (accounts) return result(metadata(await store.updateAccounts(tx, actor, accounts)));
        if (action !== "archive") throw absent();
        return result(await store.archive(tx, actor));
      });
    } catch (error) {
      if (error instanceof BodyTooLargeError) return failure("invalid", 413, "Request body too large.");
      if (error instanceof Unauthorized) return failure("unauthorized", 401, error.message);
      const code = apiFailureCode(error) ?? (error instanceof VaultError ? error.code : "internal");
      if (code === "account_low_quota" && url.pathname === ops.selfSpawnChild.route.path) {
        return failure(code, VAULT_STATUS[code], "The child template's model account has insufficient quota.");
      }
      return failure(
        code,
        code in API_FAILURE_STATUS
          ? API_FAILURE_STATUS[code as keyof typeof API_FAILURE_STATUS]
          : ({ invalid: 400, unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, unavailable: 503 }[
              code as string
            ] ?? 500),
        error instanceof VaultError ? error.message : "Durable agent operation failed.",
      );
    }
  };
  return route;
}

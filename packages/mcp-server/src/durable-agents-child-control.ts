import { durableAgentOperations as ops } from "@armada/core/contract";
import { type Sql, VaultError } from "@armada/core/server";
import type { Caller } from "./caller.ts";
import { controlFailureResponse } from "./control-errors.ts";
import type { ControlOptions } from "./control-options.ts";
import { fail } from "./control-response.ts";
import { sandboxToolRoutes } from "./control-tool-routes.ts";
import { signedChildParent } from "./durable-agents-children.ts";
import type { Actor } from "./durable-agents-store.ts";

const childPath = /^\/api\/v1\/actors\/self\/children\/([^/]+)(\/stop)?$/;
const notFound = () => new VaultError("not_found", "Child not found.");

/** The child operation a path names, or null when it names none. */
export function childRoute(pathname: string, method: string) {
  const match = childPath.exec(pathname);
  if (!match) return null;
  const operation = match[2] ? ops.selfStopChild : ops.selfReadChild;
  if (method !== operation.route.method) return null;
  return { operation, id: match[1]! };
}

/**
 * Reads or stops one child of the authenticated actor. Only a sandbox launched through an intact,
 * actor-signed launch request of this actor, organization and owner is a child; anything else is
 * the same `not_found`. The work runs through the shared sandbox status and stop tools as the owner.
 */
export async function childControl(
  { key, sql, options }: { key: string; sql: Sql; options: ControlOptions },
  actor: Actor,
  { operation, id }: NonNullable<ReturnType<typeof childRoute>>,
): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  try {
    if (!ops.selfReadChild.input.path.id.safeParse(id).success) throw notFound();
    const sandboxId = id.toLowerCase();
    const { rows } = await sql.query<{ client_key: string; status: string | null }>(
      `select r.client_key, s.status from public.template_launch_requests r
       left join public.sandboxes s on s.id=r.sandbox_id and s.org_id=r.org_id and s.owner_id=r.actor_id
       where r.sandbox_id=$1 and r.org_id=$2 and r.actor_id=$3 and r.client_key like $4`,
      [sandboxId, actor.orgId, actor.ownerId, `actor:${actor.id}:%`],
    );
    const child = rows[0];
    if (!child?.status || signedChildParent(key, child.client_key, actor.orgId, actor.ownerId)?.id !== actor.id)
      throw notFound();
    if (child.status === "deleted") return fail(410, "absent", "The child was deleted.");
    const caller: Caller = { userId: actor.ownerId, orgs: [{ orgId: actor.orgId, role: "member" }], via: "service" };
    const shared = (route: "sandbox/status" | "sandbox/stop") =>
      sandboxToolRoutes.handlers[route]!.handler({
        route,
        caller,
        options,
        body: { id: sandboxId, org: actor.orgId },
      }) as Promise<{ status: string; prompt?: { rateLimit?: unknown } | null }>;
    if (operation === ops.selfReadChild) {
      const report = await shared("sandbox/status");
      const body = ops.selfReadChild.output.parse({
        sandboxId,
        status: report.status,
        rateLimit: report.prompt?.rateLimit ?? null,
      });
      return Response.json(body, { headers });
    }
    const stopped = await shared("sandbox/stop");
    const confirmed =
      stopped.status === "stopped" || (stopped.status === "failed" && (await stoppedAt(sql, sandboxId)));
    return Response.json(ops.selfStopChild.output.parse({ sandboxId, status: confirmed ? "stopped" : "stopping" }), {
      headers,
    });
  } catch (error) {
    return controlFailureResponse(error);
  }
}

async function stoppedAt(sql: Sql, sandboxId: string) {
  const { rows } = await sql.query<{ stopped: boolean }>(
    "select stopped_at is not null as stopped from public.sandboxes where id=$1",
    [sandboxId],
  );
  return rows[0]?.stopped === true;
}

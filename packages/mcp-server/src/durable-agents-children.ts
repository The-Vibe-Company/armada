import { createHmac, timingSafeEqual } from "node:crypto";
import { HARNESS_ERROR_CODES, type HarnessErrorCode } from "@armada/agent-runtime";
import type { Sql } from "@armada/core/server";
import { type Actor, durableStore, first, hash } from "./durable-agents-store.ts";
import { scopedRuntimeSql } from "./runtime-enrolment.ts";

type Parent = Pick<Actor, "id" | "orgId" | "ownerId">;

function childSignature(key: string, parent: Parent, digest: string) {
  return createHmac("sha256", Buffer.from(key, "base64"))
    .update(JSON.stringify(["actor-child", parent.orgId, parent.id, parent.ownerId, digest]))
    .digest("hex");
}

export function childKey(key: string, parent: Parent, request: string) {
  const digest = hash(request).slice(0, 20);
  return `actor:${parent.id}:${digest}:${childSignature(key, parent, digest)}`;
}

/** The parent that signed a child launch request key, or null when the key is not an intact actor child key. */
export function signedChildParent(key: string, clientKey: string, orgId: string, ownerId: string): Parent | null {
  const [prefix, id, digest, signature, extra] = clientKey.split(":");
  if (prefix !== "actor" || extra !== undefined || !id || !digest || !signature || !/^[a-f0-9]{64}$/.test(signature))
    return null;
  const parent = { id, orgId, ownerId };
  const expected = childSignature(key, parent, digest);
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex")) ? parent : null;
}

export function childFailureReason(reason: string | undefined) {
  const code = reason?.split(":")[0];
  return HARNESS_ERROR_CODES.find((known) => known === code) ?? ("harness_failed" satisfies HarnessErrorCode);
}

export async function durableChildCompleted(
  tx: Sql,
  key: string,
  sandboxId: string,
  status: string,
  failureReason?: string,
) {
  const child = await first(
    tx.query<{ org_id: string; actor_id: string; client_key: string; template_id: string }>(
      `select s.org_id,r.actor_id,r.client_key,r.template_id from public.sandboxes s
     join public.template_launch_requests r on r.sandbox_id=s.id and r.org_id=s.org_id and r.actor_id=s.owner_id
     where s.id=$1 and r.client_key like 'actor:%'`,
      [sandboxId],
    ),
  );
  if (!child) return;
  const parent = signedChildParent(key, child.client_key, child.org_id, child.actor_id);
  if (!parent) return;
  const store = durableStore(scopedRuntimeSql(tx), key);
  const actor = await store.read(tx, parent, true);
  if (
    actor?.ownerId === parent.ownerId &&
    actor.status !== "archived" &&
    actor.allowedChildTemplates.includes(child.template_id)
  )
    await store.event(tx, actor, hash(`child:${sandboxId}`), "child.completed", {
      sandboxId,
      status,
      ...(status === "failed" ? { reason: childFailureReason(failureReason) } : {}),
    });
}

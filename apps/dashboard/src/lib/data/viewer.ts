import type { MemberRole, Org } from "@armada/core";
import { redirect } from "next/navigation";
import { cache } from "react";
import { supabaseEnv } from "@/lib/env";
import { verifySessionClaims } from "@/lib/jwks-cache";
import { createClient, type Supabase } from "@/lib/supabase/server";

export type Viewer = {
  id: string;
  email: string;
  token: string | null;
};

export type Membership = { org: Pick<Org, "id" | "name" | "created_at">; role: MemberRole };

/**
 * The signed-in user, from the session cookie's access token once its signature and expiry check out against
 * the project's signing keys (cached, so no Auth round trip per render). Null when there is no session.
 */
export const readViewer = cache(async (): Promise<Viewer | null> => {
  const supabase = await createClient();
  const { data: stored } = await supabase.auth.getSession();
  const token = stored.session?.access_token;
  if (!token) return null;
  const claims = await verifySessionClaims(supabase.auth, token, supabaseEnv());
  if (!claims?.sub) return null;
  return {
    id: claims.sub,
    email: typeof claims.email === "string" ? claims.email : "",
    token,
  };
});

/** {@link readViewer}, sending a signed-out visitor to the login page. */
export const requireViewer = cache(async (): Promise<Viewer> => {
  const viewer = await readViewer();
  if (!viewer) redirect("/login");
  return viewer;
});

export const listMemberships = cache(async (supabase: Supabase, userId: string): Promise<Membership[]> => {
  const { data, error } = await supabase
    .from("orgs")
    .select("id, name, created_at, members!inner(role)")
    .eq("members.user_id", userId)
    .order("name");
  if (error) throw new Error(error.message);
  return data.flatMap(({ members: [member], ...org }) => (member ? [{ org, role: member.role }] : []));
});

const orgMembers = cache(async (supabase: Supabase, orgId: string) => {
  const { data } = await supabase.rpc("org_members", { target_org: orgId });
  return data ?? [];
});

const cachedMemberDirectory = cache(async (supabase: Supabase, orgIdsKey: string) => {
  const orgIds = orgIdsKey ? orgIdsKey.split("\0") : [];
  const rosters = await Promise.all(orgIds.map((id) => orgMembers(supabase, id)));
  const directory = new Map<string, string>();
  for (const roster of rosters) {
    for (const member of roster) directory.set(member.user_id, member.email);
  }
  return directory;
});

/** user id -> email, for everyone who shares an org with the viewer. */
export const memberDirectory = cache(async (supabase: Supabase, orgIds: readonly string[]) => {
  const key = [...new Set(orgIds)].sort().join("\0");
  return cachedMemberDirectory(supabase, key);
});

export function displayUser(directory: Map<string, string>, userId: string, viewerId: string): string {
  if (userId === viewerId) return "You";
  return directory.get(userId) ?? `${userId.slice(0, 8)}…`;
}

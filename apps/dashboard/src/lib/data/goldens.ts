import type { Golden } from "@armada/core";
import { cache } from "react";
import { boundedEnrichment } from "@/lib/bounded-enrichment";
import type { Supabase } from "@/lib/supabase/server";
import { selectedOrganization } from "./selected-org";

// Explicit JWT projection: schema additions must be reviewed before becoming dashboard data.
const GOLDENS_COLUMNS =
  "id,org_id,name,visibility,owner_id,config,created_at,provider,provider_sandbox_id,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id,removed_at,size_policy,build_warnings,helper_receipt,baseline_version";

/**
 * A golden row as read here. `removed_at` (#566) is set once the golden is retired: the row stays readable as a
 * tombstone so the sandboxes started from it keep their history. Absent before that migration.
 */
export type GoldenRow = Omit<Golden, "boat_snapshot_id" | "boat_sandbox_id"> & { removed_at?: string | null };

/**
 * The goldens of the selected org that can still be used: the Goldens page, launch and rebuild choose from these.
 * A removed golden is filtered here, in the query; row level security keeps tombstones readable.
 */
export const listGoldens = cache(async (supabase: Supabase): Promise<GoldenRow[]> => {
  const selected = await selectedOrganization();
  if (!selected) return [];
  const { data, error } = await supabase
    .from("goldens")
    .select(GOLDENS_COLUMNS)
    .eq("org_id", selected.org.id)
    .is("removed_at", null)
    .order("name");
  if (error) throw new Error(error.message);
  return data;
});

/**
 * Every golden of the selected org the viewer may read, removed ones included: for naming the golden of a sandbox
 * (and filtering by it), which must not lose its history when the golden is retired. Never a source for launch.
 */
export const listGoldenHistory = cache(async (supabase: Supabase): Promise<GoldenRow[]> => {
  const selected = await selectedOrganization();
  if (!selected) return [];
  const { data, error } = await supabase
    .from("goldens")
    .select(GOLDENS_COLUMNS)
    .eq("org_id", selected.org.id)
    .order("name");
  if (error) throw new Error(error.message);
  return data;
});

export async function listBoundGoldenLabels(supabase: Supabase, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const selected = await selectedOrganization();
  if (!selected) return [];
  return boundedEnrichment("listBoundGoldenLabels", ids, (batch) =>
    supabase
      .from("goldens")
      .select("id,name,visibility,provider,removed_at")
      .eq("org_id", selected.org.id)
      .in("id", batch),
  );
}

/** The selected-org label for a sandbox's golden, including readable tombstones. RLS still owns visibility. */
export async function findGoldenLabel(
  supabase: Supabase,
  id: string,
): Promise<Pick<GoldenRow, "id" | "name" | "removed_at"> | null> {
  const selected = await selectedOrganization();
  if (!selected) return null;
  const data = await boundedEnrichment("findGoldenLabel", [id], (ids) =>
    supabase.from("goldens").select("id,name,removed_at").in("id", ids).eq("org_id", selected.org.id),
  );
  return data[0] ?? null;
}

/**
 * A golden of the selected org that the database records as removed, or null: the confirmation after a removal names
 * it from this row, never from the URL, so a crafted link cannot announce a removal that did not happen.
 */
export async function findRemovedGolden(supabase: Supabase, id: string): Promise<GoldenRow | null> {
  const selected = await selectedOrganization();
  if (!selected) return null;
  const { data, error } = await supabase
    .from("goldens")
    .select(GOLDENS_COLUMNS)
    .eq("id", id)
    .eq("org_id", selected.org.id)
    .not("removed_at", "is", null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

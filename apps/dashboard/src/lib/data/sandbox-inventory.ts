import { type Database as Generated, HARNESSES } from "@armada/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { headers } from "next/headers";
import { cache } from "react";
import type { ControlClient } from "../control";
import { parseSandboxListMetadata, type SandboxListMetadata } from "../sandbox-access";
import {
  classifySandboxTurns,
  type RecordedTurn,
  type SandboxActivity,
  sandboxActivityPage,
} from "../sandbox-activity";
import {
  canPushDownDeletedSearch,
  FACETS,
  type Facet,
  filterSandboxes,
  matchesSandboxSearch,
  type parseSandboxFilters,
  SANDBOX_INVENTORY_HEADER,
  type SandboxFilters,
  type SandboxSearchRow,
  sandboxFacetCounts,
  sandboxInventoryIncludesDeleted,
  sortSandboxes,
} from "../sandbox-filters";
import { createClient, type Supabase } from "../supabase/server";
import type { Database } from "../supabase/types";

type ScopedMetadataFunction = Generated["public"]["Functions"]["sandbox_list_metadata_scoped"];
type PageMetadataFunction = Generated["public"]["Functions"]["sandbox_list_metadata_page"];
type SummaryFunction = Generated["public"]["Functions"]["sandbox_list_summary"];
type MetadataDatabase = Database & {
  public: {
    Functions: {
      sandbox_list_metadata_scoped: ScopedMetadataFunction;
      sandbox_list_metadata_page: PageMetadataFunction;
      sandbox_list_summary: SummaryFunction;
    };
  };
};

const PAGE_SIZE = 50;
const TURN_CANDIDATE_STATUSES = ["starting", "ready", "running"];
const ACTIVITIES = new Set<SandboxActivity>(["all", "active", "need", "stopped", "failed"]);

export function scopedSandboxMetadata(
  supabase: Supabase,
  args: ScopedMetadataFunction["Args"],
  options?: { head?: boolean; get?: boolean; count?: "exact" },
) {
  return (supabase as SupabaseClient<MetadataDatabase>).rpc("sandbox_list_metadata_scoped", args, options);
}

function pageSandboxMetadata(supabase: Supabase, args: PageMetadataFunction["Args"]) {
  return (supabase as SupabaseClient<MetadataDatabase>).rpc("sandbox_list_metadata_page", args);
}

function summarizeSandboxList(supabase: Supabase, args: SummaryFunction["Args"]) {
  return (supabase as SupabaseClient<MetadataDatabase>).rpc("sandbox_list_summary", args);
}

export function canUseServerSandboxList(filters: SandboxFilters) {
  return (
    (filters.sort === "newest" || filters.sort === "oldest") && (!filters.q || canPushDownDeletedSearch(filters.q))
  );
}

function parseActivity(value: string | string[] | undefined) {
  return typeof value === "string" && ACTIVITIES.has(value as SandboxActivity)
    ? (value as SandboxActivity)
    : ("all" satisfies SandboxActivity);
}

function serverFilterArgs(orgId: string, filters: SandboxFilters, viewerId: string) {
  const owners = filters.owner.length
    ? [...new Set(filters.owner.map((value) => (value === "me" ? viewerId : value)))]
    : null;
  return {
    target_org: orgId,
    include_deleted: sandboxInventoryIncludesDeleted(filters),
    target_statuses: filters.status.length ? filters.status : null,
    target_providers: filters.provider.length ? filters.provider : null,
    target_harnesses: filters.harness.length ? filters.harness : null,
    target_models: filters.model.length ? filters.model : null,
    target_owners: owners,
    target_sizes: filters.size.length ? filters.size : null,
    search_query: filters.q || null,
  };
}

const asRecord = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const asCount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function numberRecord(value: unknown) {
  const map = new Map<string, number>();
  for (const [key, count] of Object.entries(asRecord(value) ?? {})) {
    if (typeof count === "number" && Number.isFinite(count)) map.set(key, count);
  }
  return map;
}

function parseSummary(raw: unknown) {
  const value = asRecord(raw);
  if (!value) throw new Error("The sandbox list summary did not match its contract.");
  const countsObj = asRecord(value.counts) ?? {};
  const facetsObj = asRecord(value.facets) ?? {};
  const counts = Object.fromEntries(
    (["all", "active", "need", "stopped", "failed"] as const).map((key) => [key, asCount(countsObj[key])]),
  ) as Record<SandboxActivity, number>;
  const facets = Object.fromEntries(FACETS.map((key) => [key, numberRecord(facetsObj[key])])) as Record<
    Facet,
    Map<string, number>
  >;
  return { inventoryTotal: asCount(value.inventoryTotal), total: asCount(value.total), counts, facets };
}

async function readLiveTurnCandidates(supabase: Supabase, orgId: string) {
  const rows: SandboxListMetadata[] = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await scopedSandboxMetadata(supabase, {
      target_org: orgId,
      include_deleted: false,
      target_statuses: TURN_CANDIDATE_STATUSES,
    })
      .order("id")
      .range(from, from + 499);
    if (error?.code === "PGRST103") break;
    if (error) throw new Error(error.message);
    const parsed = parseSandboxListMetadata(data);
    rows.push(...parsed.rows);
    if (parsed.rows.length + parsed.skipped.length < 500) break;
  }
  return rows;
}

async function fetchMetadataPage(
  supabase: Supabase,
  filterArgs: ReturnType<typeof serverFilterArgs>,
  activity: SandboxActivity,
  sort: "newest" | "oldest",
  page: number,
  workingIds: string[],
  waitingIds: string[],
) {
  const { data, error } = await pageSandboxMetadata(supabase, {
    ...filterArgs,
    activity_tab: activity,
    working_ids: workingIds.length ? workingIds : null,
    waiting_ids: waitingIds.length ? waitingIds : null,
    sort_order: sort,
    row_limit: PAGE_SIZE,
    row_offset: (page - 1) * PAGE_SIZE,
  });
  if (error) throw new Error(error.message);
  return parseSandboxListMetadata(data);
}

async function loadServerSandboxInventory(
  supabase: Supabase,
  orgId: string,
  filters: SandboxFilters,
  viewerId: string,
  requestedActivity: string | string[] | undefined,
  control: ControlClient | null,
) {
  const activity = parseActivity(requestedActivity);
  const sort = filters.sort === "oldest" ? "oldest" : "newest";
  const filterArgs = serverFilterArgs(orgId, filters, viewerId);
  const pageIndependentOfTurns = activity === "all" || activity === "failed";

  const turnsRead = readRecordedTurns(orgId, control);
  const liveCandidatesRead = readLiveTurnCandidates(supabase, orgId);
  const eagerPageRead = pageIndependentOfTurns
    ? fetchMetadataPage(supabase, filterArgs, activity, sort, filters.page, [], [])
    : null;

  const [turns, liveCandidates] = await Promise.all([turnsRead, liveCandidatesRead]);
  const liveIds = new Set(liveCandidates.map((row) => row.id));
  const missingQueuedIds = Object.entries(turns)
    .filter(([id, state]) => state === "queued" && !liveIds.has(id))
    .map(([id]) => id);
  let queuedStopped: SandboxListMetadata[] = [];
  if (missingQueuedIds.length) {
    const { data, error } = await scopedSandboxMetadata(supabase, {
      target_org: orgId,
      include_deleted: false,
      target_statuses: ["stopped"],
    }).in("id", missingQueuedIds);
    if (error) throw new Error(error.message);
    queuedStopped = parseSandboxListMetadata(data).rows;
  }

  const now = new Date();
  const filteredCandidates = filterSandboxes([...liveCandidates, ...queuedStopped], filters, viewerId);
  const { workingIds, waitingIds } = classifySandboxTurns(filteredCandidates, viewerId, turns, now);
  const workingList = [...workingIds];
  const waitingList = [...waitingIds];

  const summaryRead = summarizeSandboxList(supabase, {
    ...filterArgs,
    working_ids: workingList.length ? workingList : null,
    waiting_ids: waitingList.length ? waitingList : null,
  });
  const initialPageRead =
    eagerPageRead ?? fetchMetadataPage(supabase, filterArgs, activity, sort, filters.page, workingList, waitingList);
  const [summaryResponse, initialPage] = await Promise.all([summaryRead, initialPageRead]);
  if (summaryResponse.error) throw new Error(summaryResponse.error.message);
  const summary = parseSummary(summaryResponse.data);
  const page = Math.min(filters.page, Math.max(1, Math.ceil(summary.counts[activity] / PAGE_SIZE)));
  const finalPage =
    page === filters.page
      ? initialPage
      : await fetchMetadataPage(supabase, filterArgs, activity, sort, page, workingList, waitingList);

  return {
    rows: finalPage.rows,
    activity,
    counts: summary.counts,
    page,
    workingIds,
    waitingIds,
    now,
    total: summary.total,
    inventoryTotal: summary.inventoryTotal,
    skipped: finalPage.skipped.length,
    facets: summary.facets,
  };
}

const DELETED_SEARCH_COLUMNS = "id,providerSandboxId,displayLabel,harness,createdAt";

const recordedTurnsCache = cache(() => new Map<string, Promise<Record<string, RecordedTurn>>>());

async function fetchRecordedTurns(organizationId: string, control: ControlClient) {
  const turns: Record<string, RecordedTurn> = {};
  try {
    const result = await control.post<unknown>("sandbox/list-turns", { org: organizationId });
    if (result && typeof result === "object" && !Array.isArray(result)) {
      for (const [id, state] of Object.entries(result)) {
        if (state === "queued" || state === "running" || state === "finished") turns[id] = state;
      }
    }
  } catch {
    console.error("Recorded sandbox activity is unavailable.");
  }
  return turns;
}

export function readRecordedTurns(organizationId: string, control: ControlClient | null) {
  if (!control) return Promise.resolve({} as Record<string, RecordedTurn>);
  const pending = recordedTurnsCache();
  let read = pending.get(organizationId);
  if (!read) {
    read = fetchRecordedTurns(organizationId, control);
    pending.set(organizationId, read);
  }
  return read;
}

export async function loadSandboxInventory(
  supabase: Supabase,
  orgId: string,
  filters: ReturnType<typeof parseSandboxFilters>,
  viewerId: string,
  requestedActivity: string | string[] | undefined,
  control: ControlClient | null,
  metadata?: ReturnType<typeof readSandboxMetadata> | (() => ReturnType<typeof readSandboxMetadata>),
) {
  if ((!metadata || typeof metadata === "function") && canUseServerSandboxList(filters)) {
    return loadServerSandboxInventory(supabase, orgId, filters, viewerId, requestedActivity, control);
  }
  const turnsRead = readRecordedTurns(orgId, control);
  const includeDeleted = sandboxInventoryIncludesDeleted(filters);
  const resolvedMetadata =
    typeof metadata === "function" ? metadata() : (metadata ?? readSandboxMetadata(supabase, orgId, includeDeleted));
  const [{ inventory, skipped }, turns, deletedFacetCount] = await Promise.all([
    resolvedMetadata,
    turnsRead,
    includeDeleted ? null : countDeletedSandboxes(supabase, orgId, filters, viewerId),
  ]);
  const now = new Date();
  const rows = sortSandboxes(filterSandboxes(inventory, filters, viewerId), filters.sort, now);
  const activityPage = sandboxActivityPage(rows, viewerId, requestedActivity, filters.page, turns, now);
  const facets = sandboxFacetCounts(inventory, filters, viewerId);
  if (deletedFacetCount !== null) facets.status.set("deleted", deletedFacetCount);
  return {
    ...activityPage,
    now,
    total: rows.length,
    inventoryTotal: inventory.filter((row) => row.status !== "deleted").length,
    skipped,
    facets,
  };
}

function postgrestIn(values: readonly string[]) {
  return `(${values.map((value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")})`;
}

type DeletedFacetQuery<T> = {
  in(column: "provider" | "harness" | "ownerId" | "machineSize", values: readonly string[]): T;
  is(column: "machineSize", value: null): T;
  filter(column: "model", operator: "in", value: string): T;
  or(filters: string): T;
};

function applyDeletedFacetFilters<Q extends DeletedFacetQuery<Q>>(query: Q, filters: SandboxFilters, viewerId: string) {
  let filtered = query;
  if (filters.provider.length) filtered = filtered.in("provider", filters.provider);
  if (filters.harness.length) filtered = filtered.in("harness", filters.harness);
  if (filters.owner.length) {
    const owners = [...new Set(filters.owner.map((value) => (value === "me" ? viewerId : value)))];
    filtered = filtered.in("ownerId", owners);
  }
  if (filters.size.length) {
    const known = filters.size.filter((value) => value !== "unknown");
    if (!filters.size.includes("unknown")) filtered = filtered.in("machineSize", known);
    else if (known.length === 0) filtered = filtered.is("machineSize", null);
    else filtered = filtered.or(`machineSize.is.null,machineSize.in.(${known.join(",")})`);
  }
  if (filters.model.length) {
    const quoted = postgrestIn(filters.model);
    if (filters.model.includes("unknown")) filtered = filtered.or(`model.is.null,model.in.${quoted}`);
    else filtered = filtered.filter("model", "in", quoted);
  }
  return filtered;
}

function isSearchableDeletedRow(value: unknown): value is SandboxSearchRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    row.id.length > 0 &&
    typeof row.displayLabel === "string" &&
    row.displayLabel.length > 0 &&
    typeof row.createdAt === "string" &&
    !Number.isNaN(Date.parse(row.createdAt)) &&
    (row.providerSandboxId === null ||
      (typeof row.providerSandboxId === "string" && row.providerSandboxId.length > 0)) &&
    typeof row.harness === "string" &&
    (HARNESSES as readonly string[]).includes(row.harness)
  );
}

function escapePostgrestIlike(value: string) {
  return value.replaceAll("_", "\\_");
}

async function countDeletedSandboxes(supabase: Supabase, orgId: string, filters: SandboxFilters, viewerId: string) {
  const args = { target_org: orgId, include_deleted: true, target_statuses: ["deleted"] };
  if (!filters.q || canPushDownDeletedSearch(filters.q)) {
    let query = applyDeletedFacetFilters(
      scopedSandboxMetadata(supabase, args, { head: true, count: "exact" }),
      filters,
      viewerId,
    );
    if (filters.q) {
      const pattern = `*${escapePostgrestIlike(filters.q)}*`;
      query = query.or(`displayLabel.ilike.${pattern},providerSandboxId.ilike.${pattern}`);
    }
    const { count, error } = await query;
    if (error) throw new Error(error.message);
    if (count === null) throw new Error("The deleted sandbox count was unavailable.");
    return count;
  }
  const q = filters.q.toLocaleLowerCase();
  let count = 0;
  for (let from = 0; ; from += 500) {
    const { data, error } = await applyDeletedFacetFilters(
      scopedSandboxMetadata(supabase, args).select(DELETED_SEARCH_COLUMNS),
      filters,
      viewerId,
    )
      .order("id")
      .range(from, from + 499);
    if (error?.code === "PGRST103") break;
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error("The deleted sandbox list did not match its contract.");
    for (const item of data) {
      if (isSearchableDeletedRow(item) && matchesSandboxSearch(item, q)) count++;
    }
    if (data.length < 500) break;
  }
  return count;
}

export const listSandboxMetadata = cache(async (orgId: string) => {
  const [supabase, request] = await Promise.all([createClient(), headers()]);
  return readSandboxMetadata(supabase, orgId, request.get(SANDBOX_INVENTORY_HEADER) === "all");
});

export async function readSandboxMetadata(supabase: Supabase, orgId: string, includeDeleted: boolean) {
  const inventory: SandboxListMetadata[] = [];
  let skipped = 0;
  for (let from = 0; ; from += 500) {
    const { data, error } = await scopedSandboxMetadata(supabase, {
      target_org: orgId,
      include_deleted: includeDeleted,
    })
      .order("id")
      .range(from, from + 499);
    if (error?.code === "PGRST103") break;
    if (error) throw new Error(error.message);
    const parsed = parseSandboxListMetadata(data);
    inventory.push(...parsed.rows);
    skipped += parsed.skipped.length;
    if (parsed.rows.length + parsed.skipped.length < 500) break;
  }
  return { inventory, skipped };
}

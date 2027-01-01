import { expect, test } from "bun:test";
import type { SandboxStatus, Sql } from "@armada/core";
import { pruneEventLogBatch } from "../src/event-feed.ts";
import { pruneExpiredSandboxHistory } from "../src/retention-maintenance.ts";
import { pruneRuntimeCommandsBatch, pruneRuntimeEventsBatch } from "../src/runtime-history-prune.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const sharedDatabase = rowOnlyDatabase();
const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date("2026-11-30T18:00:00.000Z");
const CUTOFF = new Date(NOW.getTime() - 72 * HOUR_MS);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR_MS).toISOString();
const hoursFromNow = (h: number) => new Date(NOW.getTime() + h * HOUR_MS).toISOString();
const ZERO = {
  candidates: 0,
  runtimeEventsDeleted: 0,
  runtimeCommandsDeleted: 0,
  eventLogDeleted: 0,
  sandboxesMarkedPruned: 0,
};

async function seedSandbox(
  sql: Sql,
  ctx: { orgId: string; ownerId: string; goldenId: string },
  spec: {
    status: SandboxStatus;
    stoppedAt?: string | null;
    deletedAt?: string | null;
    expiresAt?: string;
    events?: number;
    commands?: number;
  },
) {
  const id = crypto.randomUUID();
  await sql.query(
    `insert into public.sandboxes
       (id, provider, provider_sandbox_id, golden_id, org_id, owner_id, harness, status, created_at, stopped_at, deleted_at, expires_at)
     values ($1, 'boat', $2, $3, $4, $5, 'claude', $6::public.sandbox_status, $7::timestamptz, $8::timestamptz, $9::timestamptz, $10::timestamptz)`,
    [
      id,
      `bx_${id.slice(0, 8)}`,
      ctx.goldenId,
      ctx.orgId,
      ctx.ownerId,
      spec.status,
      hoursAgo(120),
      spec.stoppedAt ?? null,
      spec.deletedAt ?? null,
      spec.expiresAt ?? hoursAgo(73),
    ],
  );
  const payload = new Uint8Array([1, 2, 3, 4]);
  for (let seq = 1; seq <= (spec.events ?? 2); seq++) {
    await sql.query(
      "insert into public.runtime_events (sandbox_id, sequence, epoch, event_enc) values ($1, $2, 1, $3)",
      [id, seq, payload],
    );
  }
  for (let idx = 1; idx <= (spec.commands ?? 2); idx++) {
    await sql.query(
      "insert into public.runtime_commands (sandbox_id, request_id, epoch, request_enc) values ($1, $2, 1, $3)",
      [id, `req_${idx}`, payload],
    );
  }
  const toStatus = spec.status === "starting" ? "ready" : spec.status;
  await sql.query(
    `insert into public.sandbox_transitions (sandbox_id, from_status, to_status, actor, code, generation)
     values ($1, 'starting'::public.sandbox_status, $2::public.sandbox_status, 'reconciler', 'test_transition', 1)`,
    [id, toStatus],
  );
  return id;
}

async function seedJob(
  sql: Sql,
  orgId: string,
  sandboxId: string,
  kind: string,
  state: "queued" | "leased" | "done" | "failed",
) {
  const leased = state === "leased";
  const lifecycle = ["launch", "stop", "resume", "delete"].includes(kind);
  await sql.query(
    `insert into public.jobs
       (kind, sandbox_id, org_id, generation, idem_key, request_owner_id, request_digest, state, deadline_at, max_attempts, lease_owner, lease_until)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, 3, $10, $11::timestamptz)`,
    [
      kind,
      sandboxId,
      orgId,
      lifecycle ? 1 : null,
      `${kind}:${sandboxId}:${crypto.randomUUID()}`,
      kind === "launch" ? crypto.randomUUID() : null,
      kind === "launch" ? "digest" : null,
      state,
      lifecycle ? hoursFromNow(1) : null,
      leased ? crypto.randomUUID() : null,
      leased ? hoursFromNow(1) : null,
    ],
  );
}

async function rowCounts(sql: Sql, sandboxId: string) {
  const { rows } = await sql.query<{
    events: number;
    commands: number;
    runtime_feed: number;
    transition_feed: number;
    status: string;
    lifecycle_generation: string;
    events_pruned_at: Date | string | null;
  }>(
    `select
       (select count(*)::int from public.runtime_events where sandbox_id = s.id) as events,
       (select count(*)::int from public.runtime_commands where sandbox_id = s.id) as commands,
       (select count(*)::int from public.event_log where sandbox_id = s.id and kind = 'runtime_event') as runtime_feed,
       (select count(*)::int from public.event_log where sandbox_id = s.id and kind = 'transition') as transition_feed,
       s.status::text, s.lifecycle_generation::text, s.events_pruned_at
     from public.sandboxes s where s.id = $1`,
    [sandboxId],
  );
  return rows[0];
}

const dbFixture = async () => {
  const { db, people, sharedGoldenId } = await sharedDatabase();
  return {
    db,
    sql: { query: (q, v) => db.query(q, v) } satisfies Sql,
    ctx: { orgId: people.org, ownerId: people.owner, goldenId: sharedGoldenId },
  };
};

test("prunes runtime history for terminal expired sandboxes past 72h while preserving transitions and metadata", async () => {
  const { db, sql, ctx } = await dbFixture();
  const deletedId = await seedSandbox(sql, ctx, {
    status: "deleted",
    stoppedAt: hoursAgo(80),
    deletedAt: hoursAgo(75),
    expiresAt: hoursAgo(76),
    events: 3,
    commands: 2,
  });
  const failedId = await seedSandbox(sql, ctx, {
    status: "failed",
    stoppedAt: hoursAgo(74),
    expiresAt: hoursAgo(73),
    events: 2,
    commands: 1,
  });
  const stoppedId = await seedSandbox(sql, ctx, {
    status: "stopped",
    stoppedAt: hoursAgo(80),
    expiresAt: hoursAgo(73),
    events: 2,
    commands: 2,
  });
  await seedJob(sql, ctx.orgId, stoppedId, "langfuse_export", "done");

  const result = await db.transaction(async (tx) => {
    await tx.exec("set local role service_role");
    return pruneExpiredSandboxHistory({ query: (q, v) => tx.query(q, v) }, CUTOFF, { now: NOW });
  });
  expect(result).toEqual({
    candidates: 3,
    runtimeEventsDeleted: 7,
    runtimeCommandsDeleted: 5,
    eventLogDeleted: 7,
    sandboxesMarkedPruned: 3,
  });

  for (const [id, status] of [
    [deletedId, "deleted"],
    [failedId, "failed"],
    [stoppedId, "stopped"],
  ] as const) {
    const c = await rowCounts(sql, id);
    expect([c?.events, c?.commands, c?.runtime_feed, c?.transition_feed, c?.status, c?.lifecycle_generation]).toEqual([
      0,
      0,
      0,
      1,
      status,
      "1",
    ]);
    expect(new Date(c?.events_pruned_at ?? 0).toISOString()).toBe(NOW.toISOString());
  }
});

test("protects active, resumable Boat, recent, failed-without-stopped_at, and active-job sandboxes", async () => {
  const { sql, ctx } = await dbFixture();
  const protectedIds = await Promise.all([
    seedSandbox(sql, ctx, { status: "ready", expiresAt: hoursFromNow(4) }),
    seedSandbox(sql, ctx, { status: "running", expiresAt: hoursFromNow(4) }),
    seedSandbox(sql, ctx, { status: "stopped", stoppedAt: hoursAgo(100), expiresAt: hoursFromNow(24 * 20) }),
    seedSandbox(sql, ctx, { status: "stopped", stoppedAt: hoursAgo(100), expiresAt: hoursAgo(10) }),
    seedSandbox(sql, ctx, {
      status: "deleted",
      stoppedAt: hoursAgo(80),
      deletedAt: hoursAgo(12),
      expiresAt: hoursAgo(75),
    }),
    seedSandbox(sql, ctx, { status: "failed", stoppedAt: null, expiresAt: hoursAgo(90) }),
  ]);
  for (const [status, kind, state] of [
    ["deleted", "langfuse_export", "queued"],
    ["deleted", "langfuse_export", "leased"],
    ["stopped", "delete", "queued"],
    ["failed", "stop", "leased"],
  ] as const) {
    const id = await seedSandbox(sql, ctx, {
      status,
      stoppedAt: hoursAgo(90),
      deletedAt: status === "deleted" ? hoursAgo(80) : null,
      expiresAt: hoursAgo(80),
    });
    await seedJob(sql, ctx.orgId, id, kind, state);
    protectedIds.push(id);
  }

  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW })).toEqual(ZERO);
  for (const id of protectedIds) {
    const c = await rowCounts(sql, id);
    expect([c?.events, c?.commands, c?.runtime_feed, c?.transition_feed, c?.events_pruned_at]).toEqual([
      2,
      2,
      2,
      1,
      null,
    ]);
  }
});

test("rolls back all three deletes and the completion stamp with the caller transaction", async () => {
  const { db, sql, ctx } = await dbFixture();
  const id = await seedSandbox(sql, ctx, { status: "stopped", stoppedAt: hoursAgo(90) });
  const before = await rowCounts(sql, id);

  await expect(
    db.transaction(async (tx) => {
      await tx.exec("set local role service_role");
      const result = await pruneExpiredSandboxHistory({ query: (q, v) => tx.query(q, v) }, CUTOFF, { now: NOW });
      expect(result.sandboxesMarkedPruned).toBe(1);
      throw new Error("abort caller transaction");
    }),
  ).rejects.toThrow("abort caller transaction");
  expect(await rowCounts(sql, id)).toEqual(before);
});

test("drains across batches, recovers from mid-batch and pre-stamp crashes, and skips stamped sandboxes", async () => {
  const { db, sql, ctx } = await dbFixture();
  const id = await seedSandbox(sql, ctx, {
    status: "deleted",
    deletedAt: hoursAgo(90),
    expiresAt: hoursAgo(90),
    events: 5,
    commands: 3,
  });

  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, rowBatchLimit: 2 })).toEqual({
    candidates: 1,
    runtimeEventsDeleted: 2,
    runtimeCommandsDeleted: 2,
    eventLogDeleted: 2,
    sandboxesMarkedPruned: 0,
  });
  expect((await rowCounts(sql, id))?.events_pruned_at).toBeNull();

  const failOn = (needle: string) =>
    ({
      query: (q, v) => (q.includes(needle) ? Promise.reject(new Error(`crash:${needle}`)) : db.query(q, v)),
    }) satisfies Sql;

  await expect(
    pruneExpiredSandboxHistory(failOn("delete from public.runtime_commands"), CUTOFF, { now: NOW, rowBatchLimit: 2 }),
  ).rejects.toThrow("crash:delete from public.runtime_commands");
  expect(await rowCounts(sql, id)).toMatchObject({ events: 1, commands: 1, runtime_feed: 3, events_pruned_at: null });

  await expect(
    pruneExpiredSandboxHistory(failOn("delete from public.event_log"), CUTOFF, { now: NOW, rowBatchLimit: 2 }),
  ).rejects.toThrow("crash:delete from public.event_log");
  expect(await rowCounts(sql, id)).toMatchObject({ events: 0, commands: 0, runtime_feed: 3, events_pruned_at: null });

  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, rowBatchLimit: 2 })).toEqual({
    candidates: 1,
    runtimeEventsDeleted: 0,
    runtimeCommandsDeleted: 0,
    eventLogDeleted: 2,
    sandboxesMarkedPruned: 0,
  });

  await expect(
    pruneExpiredSandboxHistory(failOn("set events_pruned_at"), CUTOFF, { now: NOW, rowBatchLimit: 2 }),
  ).rejects.toThrow("crash:set events_pruned_at");
  expect(await rowCounts(sql, id)).toMatchObject({ events: 0, commands: 0, runtime_feed: 0, events_pruned_at: null });

  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, rowBatchLimit: 2 })).toEqual({
    ...ZERO,
    candidates: 1,
    sandboxesMarkedPruned: 1,
  });
  const done = await rowCounts(sql, id);
  expect(done?.transition_feed).toBe(1);
  expect(new Date(done?.events_pruned_at ?? 0).toISOString()).toBe(NOW.toISOString());
  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, rowBatchLimit: 2 })).toEqual(ZERO);
});

test("respects sandboxBatchLimit oldest-first ordering and empty batch no-ops", async () => {
  const { sql, ctx } = await dbFixture();
  expect(await pruneRuntimeEventsBatch(sql, [])).toBe(0);
  expect(await pruneRuntimeCommandsBatch(sql, [])).toBe(0);
  expect(await pruneEventLogBatch(sql, [])).toBe(0);

  const olderId = await seedSandbox(sql, ctx, {
    status: "deleted",
    deletedAt: hoursAgo(100),
    expiresAt: hoursAgo(100),
    events: 1,
    commands: 1,
  });
  const newerId = await seedSandbox(sql, ctx, {
    status: "deleted",
    deletedAt: hoursAgo(80),
    expiresAt: hoursAgo(80),
    events: 1,
    commands: 1,
  });
  const one = {
    candidates: 1,
    runtimeEventsDeleted: 1,
    runtimeCommandsDeleted: 1,
    eventLogDeleted: 1,
    sandboxesMarkedPruned: 1,
  };
  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, sandboxBatchLimit: 1 })).toEqual(one);
  expect((await rowCounts(sql, olderId))?.events_pruned_at).not.toBeNull();
  expect((await rowCounts(sql, newerId))?.events_pruned_at).toBeNull();

  expect(await pruneExpiredSandboxHistory(sql, CUTOFF, { now: NOW, sandboxBatchLimit: 1 })).toEqual(one);
  expect((await rowCounts(sql, newerId))?.events_pruned_at).not.toBeNull();
});

# Sandbox event history paging

`POST /api/v1/logs/read` accepts `id`, optional `cursor`,
`direction` (`forward`, default, or `backward`), `limit` (default 100, 1–1000),
`maxBytes` (default 262144, 256–1048576), and `coalesce` (default false).
Existing `all` and `follow` remain; `all` cannot combine with backward reads.
MCP `logs` calls the cursor `since_cursor` and has a count limit of 500. Both
operations page the sandbox history, including events from historical conversations.
Core exports `EventsRequest` and `EventPage`.

Responses contain chronological `events`, `cursor` (forward continuation after
newest included raw event), `olderCursor` (backward continuation before oldest
included raw event, absent on empty pages), and direction-relative `hasMore`.
HTTP logs returns `settled` for follow handling. The MCP `logs` tool includes
`settled` for Docker sandboxes only. Use `status` or `wait` to check whether
a turn has settled on any provider.
Cursors are opaque and exclusive; never decode or mix sources.

Start with `direction: backward` without a cursor. Save its `cursor` as the
live frontier. Prepend older pages requested with `direction: backward,
cursor: olderCursor` while `hasMore`. Poll forward with the saved live frontier
and no coalescing. Advance that frontier only from forward responses, never
from older pages. Empty first reads have no frontier (HTTP logs uses null);
follow without a cursor until one is returned. Preserve existing event-ID
upsert semantics for repeated/updated events.

Count applies to raw events before coalescing. Byte bound covers UTF-8 JSON of
the returned events array, not headers/response metadata. An indivisible event
larger than the requested budget is returned alone (the soft budget is exceeded).
Above the hard 1 MiB events-array limit, it is replaced by one closed
`kind: other, type: event_truncated` marker. Its `data.reason` is
`event_exceeds_hard_limit`, with `originalKind`, `originalBytes` and `limitBytes`; the payload
is omitted, not retryable with a larger budget. The raw cursor still advances.
Markers preserve the
conversation and prompt IDs when present and at most 256 characters each.
Oversized context IDs are omitted with `data.contextTruncated: true`, not
clipped into misleading identities, so the marker itself remains bounded.
Non-agent envelope markers retain
the original envelope kind in `data.originalKind` and use its timestamp.

There are two `event_truncated` data shapes: the runtime journal's pre-existing
marker has `{ originalKind, bytes }` (`bytes` counts serialized UTF-16 code units
after redaction, at its 262144-unit journal limit). The history hard-limit marker
has `{ originalKind, reason: "event_exceeds_hard_limit", originalBytes, limitBytes }`;
`originalBytes` counts UTF-8 JSON events-array bytes. Clients must accept both as closed gaps and must not rely
on `reason` being present on journal markers.

Coalescing combines adjacent message events with matching explicit
message/conversation/prompt IDs and known text modes:
- From a native snapshot, subsequent deltas append, subsequent snapshots replace,
  and tool IDs retain latest values; the result stays in `snapshot` mode with the
  newest event ID.
- Adjacent text-only `delta` events (with empty `tools`) merge by concatenating
  `text` while staying in `delta` mode, so Armada still never manufactures a
  synthetic replacement snapshot from a page-local suffix.
- A native `snapshot` immediately after text-only `delta` events supersedes those
  deltas and keeps `snapshot` mode.
- Delta events carrying `tools`, legacy/unidentified fragments, and non-message
  events are never merged across boundaries.
Read older pages, put events in chronological order, then apply snapshots as
replacements and deltas as appends; do not apply an older page directly over a
newer rendered message.

### Consumer change from #814 / #818

Consumers may now enable coalescing without receiving partial-message synthetic
snapshots, but must accept raw deltas in coalesced pages. Rebuild a message from
chronologically ordered pages when prepending history. Handle `event_truncated`
as an explicit gap, not as message text or a request to retry. The byte budget
is soft for one event; keep a 1 MiB receive allowance plus envelope overhead.

Visibility rules are unchanged.

CLI: `armada events [id] --tail N`, optionally `-f` to follow until settled. Piped output and `--json` emit one JSON object per event.
Follow switches from the initial backward page to forward polling at its newest cursor.

## Historical measurement

The #814 synthetic delta-only coalescing measurement no longer describes the
safe contract: delta-only windows coalesce adjacent text-only deltas in `delta`
mode rather than collapsing them into a synthetic partial snapshot.

## Retention

The shared `maintenance` job runs again ten minutes after each sweep. Each cleanup
runs independently in bounded batches.

A sandbox is terminal for retention when it is `deleted`, `failed` with a recorded
`stopped_at`, or `stopped` with `expires_at` at or before the sweep time. Active
sandboxes and resumable stops keep their history, outputs and launch payloads.

### History and outputs

`ARMADA_EVENT_RETENTION_HOURS` sets the retention window (1–8760 hours, default 72).
Queued or leased lifecycle jobs (`launch`, `stop`, `resume`, `delete`) protect both
history and outputs.

- Pending `langfuse_export` jobs also protect history. The sweep stamps
  `sandboxes.events_pruned_at` after draining `runtime_events`, `runtime_commands`
  and `event_log` rows of kind `runtime_event`. Sandbox rows and lifecycle
  transitions remain intact.
- Pending `outputs_capture` jobs also protect outputs. Deleted sandboxes skip the
  retention window for `sandbox_outputs` and `sandbox_output_transfers`. Removing
  transfers cascades to `sandbox_output_chunks` and releases the output quota.

### Jobs and launch receipts

`ARMADA_JOB_RETENTION_DAYS` sets the job window (1–365 days, default 7). The sweep
prunes eligible completed jobs, Docker host jobs and delivered or exhausted
webhook deliveries. It keeps `maintenance` jobs, trigger jobs referenced by
`trigger_deliveries` and durable Docker stop receipts needed to prove removal.

For `launch` and `launch_initial_turn`, the sweep sets only `payload_enc` to
`NULL` and preserves the job ID, `idem_key`, state and outcome for replay and
reconciliation. The job must be `done` or `failed` with `created_at` strictly
before the cutoff. Any queued or leased job for that sandbox, across all
generations, postpones clearing until a later sweep. It also delays deletion
of completed `stop`, `resume` and `langfuse_export` jobs for that sandbox.

Initial turns require a terminal sandbox in the same organization. Missing,
null or mismatched sandbox references keep the initial-turn payload. Launch
receipts also qualify when the sandbox row has been removed. The sweep clears
up to 5,000 payloads per batch. Its `launchPayloadsCleared` count includes both
launch kinds and excludes Docker stop receipts.

## Reclaiming Physical Disk Space (Postgres / Neon)

Regular `DELETE` marks tuples dead; inspect per-table, index, and TOAST sizes with:

```sql
select
  c.relname as table_name,
  pg_size_pretty(pg_relation_size(c.oid)) as heap,
  pg_size_pretty(coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0)) as toast,
  pg_size_pretty(pg_indexes_size(c.oid)) as indexes,
  pg_size_pretty(pg_total_relation_size(c.oid)) as total
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'runtime_events', 'runtime_commands', 'event_log', 'sandbox_output_chunks',
    'jobs', 'docker_host_jobs', 'outbound_webhook_deliveries'
  )
order by pg_total_relation_size(c.oid) desc;
```

- **Online reuse**: run `VACUUM (VERBOSE, ANALYZE) public.<table_name>;` to mark dead tuples reusable for future writes and refresh planner stats without taking an `ACCESS EXCLUSIVE` lock.
- **Shrinking physical files**: after draining a large historical backlog, `VACUUM FULL public.<table_name>;` reclaims disk blocks immediately under an `ACCESS EXCLUSIVE` lock (schedule a maintenance window). Use `pg_repack` when online physical compaction is required.
- **Neon PITR history**: Neon retains pre-vacuum pages until the project's point-in-time recovery (`history_retention_seconds`) window expires; reported Neon storage drops only after that history window elapses (or is shortened).

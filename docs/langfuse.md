# Sandbox traces in Langfuse

Export is server-side, organization-scoped and off by default. Armada records export jobs in the same database transaction that settles a
turn. Delivery runs in a background worker and requires no Langfuse request
during event acknowledgement, launch, or usage accounting. No project key is delivered to a sandbox.

Create a Langfuse project in [Cloud](https://langfuse.com) (choose your region),
or follow the [self-hosting guide](https://langfuse.com/self-hosting). For a
self-hosted installation, expose HTTPS reachable from armada-server. Use its
origin as host (no path). The server uses the supported
[OTLP HTTP/JSON endpoint](https://langfuse.com/integrations/native/opentelemetry)
with `x-langfuse-ingestion-version: 4` and posts turn scores best-effort to
`/api/public/scores`; no legacy ingestion API or SDK is required.

An organization admin sends an authenticated `PUT` to
`/api/v1/orgs/<org-id>/langfuse` with JSON fields `enabled` (boolean), `host`
(HTTPS origin), `publicKey`, `secretKey`, and `contentMode` (`metadata` or `full`).
Initial configuration requires both keys. The defaults are
`https://cloud.langfuse.com`, `metadata`, and disabled. Subsequent updates
retain omitted fields, including when switching export off. A new host requires
both keys so saved credentials stay bound to their original origin.
Send the body from a protected file or stdin. Both keys and the host are encrypted
with ARMADA_ENCRYPTION_KEY. RLS and explicit privilege revocation deny all
user-JWT table access.

GET returns `enabled` and `contentMode` to organization members. For admins it
also returns `host`, `publicKey`, `configured` (whether credentials are stored),
durable organization counters, `lastExportAt` (the last successful export
time, or null), `queued` (the count of queued or leased export jobs for the
organization), `lastError` (`{ reason, status, at }` for the most recent failed
or retrying export, or `null`), and `dropReasons` (counts of dropped exports
grouped by `dropReason`, such as `disabled`, `missing_sandbox`,
`payload_too_large`, or `dispatch_aborted`). The existing `content_mode` field remains available to admins
with saved settings. The secret key is write-only. DELETE removes configuration
and disables future exports.

An admin can POST to `/api/v1/orgs/<org-id>/langfuse/test` with candidate `host`,
`publicKey` or `secretKey` fields. Omitted fields use the saved values when
available, subject to the same rule for changing origins. The check reads
[Langfuse project access](https://langfuse.com/docs/api-and-data-platform/features/public-api)
over HTTPS without sending a trace or saving changes. It refuses redirects and
times out after five seconds. The response `status` is `ok` for success,
`rejected` for a 401 or 403, or `unreachable` for transport failures and other
unsuccessful responses. Outbound destination restrictions are tracked in #2587.

Metadata mode exports timing, model/token usage, persisted estimated cost when
known, turn status and safe closed error codes (or a generic category), plus tool names, MCP servers,
durations, statuses and IDs. Full mode additionally exports prompt/message text
(capped at 64 KiB UTF-8 per field), tool inputs/results (capped at 32 KiB UTF-8
with `input_truncated`/`output_truncated` flags), and failure text, which can
contain customer data and secrets. Choose full only with the appropriate
customer authorization and Langfuse retention policy. Each turn records the mode
in force when it settled. Delivery uses the more restrictive of that mode and
the current one, so switching to full never exports content for a turn that
settled under metadata.

Raw unknown harness payloads are never exported. Every exported string,
including nested tool fields, object keys, tags, metadata and failure text,
passes through the server's credential redactor (GitHub, Armada gateway and
Skillpack tokens, bearer values, JWTs, API keys and connection-string passwords)
before export, because runtime histories are not redacted at storage. Redaction
is pattern-based; it does not know arbitrary customer secrets. A sandbox whose
template (Boat, Modal) or Docker launch binds application secrets, or that
carries `application_secret_tainted`, always exports in metadata mode marked
`content_withheld: application_secret_bindings`. In either mode such a turn also
withholds provider- and sandbox-controlled strings: the trace name is fixed to
`Armada sandbox`, spans use fixed names (`Armada turn`, `generation`, `tool`),
and unknown model names, MCP servers, usage metadata, agent-reported outcomes/branches,
and turn-event PR scanning are omitted, leaving token counts, known closed-enum Armada catalog `model.name`, cost, and numeric
metrics. Subscription quotes remain estimates, not invoices; unavailable costs
are omitted.

## Trace hierarchy, linking, and scores

Each sandbox is one Langfuse session (`langfuse.session.id = sandboxId`). Each
completed turn has a stable `traceId` with trace attributes emitted on the root
`agent` span only (not duplicated on child spans): `langfuse.trace.name` (e.g. `antigravity · owner/repo #123`, or
fixed `Armada sandbox` when withheld), `langfuse.session.id`, `langfuse.user.id`
(normalized `auth.users.email` when available, falling back to `owner_id`),
`langfuse.release`, `langfuse.trace.tags` (OTLP `arrayValue`:
provider, harness, status, plus repo, `pr_linked`, template, golden, and models
when trusted, or `content_withheld`), and `langfuse.trace.metadata.*` (`org_id`,
`owner_id`, `user_email`, `provider`, `harness`, `prompt_id`, `pr_url`,
`pr_number`, `pr_repo`, `pr_state`, `branch`, `head_sha`, `repo`, `repo_url`,
`template_name`, `golden_name`, `baseline_version`, `docker_host_name`, `machine_size`, `orchestrator_id`, `parent_sandbox_id`, `requested_model`, `executed_models`,
`reasoning_effort`, `external_ref`, `status`, `tool_count`, `tool_error_count`,
`turn_duration_ms`, `ttft_ms`).

- **Root `agent` span**: turn timing (`langfuse.observation.metadata.duration_ms` alongside trace `turn_duration_ms`), `langfuse.observation.level` (`ERROR` on failed turns, `WARNING` on interrupted turns or tool errors, `DEFAULT` otherwise), OTLP `status.message` and `metadata.failure_reason` on failed or interrupted turns (scrubbed failure reason capped at 512 bytes in full mode; safe closed Armada error code such as `rate_limited`, `usage_limit_exceeded`, `context_length_exceeded`, `authentication_failed`, `invalid_harness_protocol`, or `harness_failed` in metadata or withheld mode, else `turn_failed`/`turn_interrupted`), `events_truncated_count` when `event_truncated` markers appear, 64 KiB scrubbed main-thread input/output caps in full mode, and turn status metadata.
- **Child `generation` spans**: one child per distinct model row in turn usage (never comma-joined; literal `"default"` is filtered out), row-wise normalized non-null token dimensions (`input`, `output`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `reasoning`), per-bucket `cost_details` (`input`, `output`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `total`) from Armada pricing snapshots when priced, `langfuse.observation.completion_start_time` (first main-thread model text or tool output timestamp for TTFT), OTLP `status.message` matching the root turn on failed or interrupted turns, and `langfuse.observation.metadata.*` breakdown dimensions (`harness`, `provider`, `org_id`, `owner_id`, `user_email`, plus `repo`, `repo_url`, and `template_name` when content is not withheld) for cost-by-user and cost-by-harness analytics on `observations`.
- **Child `tool` spans**: `mcp_server`, individual `duration_ms` (separate from trace `turn_duration_ms`, with distinct spans when a `toolCallId` is reused after a terminal call), nested under their spawning tool span when `parentToolUseId` matches a tool call in the turn, `level=ERROR` and OTLP `status.message` on error (scrubbed summary capped at 512 bytes in full mode; `tool_error` in metadata or withheld mode), and 32 KiB scrubbed caps on `input`/`output` with `input_truncated`/`output_truncated` flags.

PR, repository, branch, head SHA, template, golden, and `external_ref` linking
follows deterministic precedence: (1) `sandboxes.pull_requests`, (2)
`sandboxes.task_outcome` / `pull_request_reports` (trusted turns only), (3)
strict GitHub PR URL allowlist (`https://github.com/<owner>/<repo>/pull/<n>`)
over turn events only when content is not withheld. PR URLs and `repo_url`
(`https://github.com/<owner>/<repo>`) are canonicalized without `.git`, query
strings, or fragments; repo/branch also falls back to `pull_request_source`,
`runtime_github_capabilities`, `github_runtime_capabilities`,
`goldens.config->'repos'`, `resource_project`, and `pull_request_scan`.

After OTLP `2xx`, Armada posts idempotent turn scores best-effort to
`${host}/api/public/scores` with `id = sha256("${traceId}:${name}").slice(0, 32)`:
`turn_success` (`BOOLEAN`), `tool_error_rate` (`NUMERIC`, when tools ran),
`ttft_ms` (`NUMERIC`, when timing is complete), `pr_linked` (`BOOLEAN`),
`startup_ms` (`NUMERIC`, first turn when `sandbox_launch_stages` records `accepted` to `harness_ready`),
`rate_limited` (`BOOLEAN`, when rate-limit/throttle events occurred), and `steered` (`BOOLEAN`, when `steer` events occurred).
When `pr_scan` detects a tracked PR transitioning to `merged`, it posts `pr_merged` (`BOOLEAN`) best-effort for exported turns.
Non-2xx score responses or transport errors never fail the trace export or PR scan job.

## Placement coverage and delivery bounds

| Placement | Harnesses | Available evidence |
| --- | --- | --- |
| Boat runtime | Codex, Claude Code, OpenCode | Encrypted per-turn runtime journal, recorded usage/cost, and sandbox metadata. |
| Modal runtime | Codex, Claude Code, OpenCode, Antigravity | Encrypted per-turn runtime journal, recorded usage/cost, and sandbox metadata. |
| Docker host runtime | Codex, Claude Code, OpenCode, Antigravity | Encrypted per-turn runtime journal, recorded usage/cost, and sandbox metadata. |

When start timing is unavailable, Armada emits an instant observation marked
`timing_incomplete`. If the terminal event is missing, Armada uses the recorded
settlement status and observation time. Turns settled before export was enabled
are not backfilled.

Pending export identities survive server restarts. Export workers run with
bounded concurrency (`4` concurrent jobs overall, capped at `2` in-flight per
organization so a slow host cannot starve other organizations). A worker leases
each job and records structured outcome diagnostics (`result`, `dropReason`,
`errorReason`, `httpStatus`, `historyTruncated`, `scoresFailed`) in
`jobs.outcome` alongside durable organization counters. An unfinished lease can
be reclaimed after expiry; each claim reserves an attempt. Runtime history is
read per turn, from the turn's first archived event to its settlement. When a
turn's archived history exceeds 2,000 records or 4 MiB of ciphertext, Armada
degrades gracefully to a bounded head/tail truncated metadata export marked
`history_truncated: true` (`historyTruncated: true` in `jobs.outcome`) so
tokens, cost, timing, and scores are still exported instead of silently
dropped. Each outbound OTLP payload is bounded at 4 MiB; if a `full`-mode
payload exceeds 4 MiB, Armada retries serialization in `metadata` mode and only
marks the job `dropped` (`dropReason: "payload_too_large"`) if even metadata
mode exceeds 4 MiB. Jobs whose settings were disabled before delivery
(`disabled`), whose sandbox disappeared (`missing_sandbox`), or whose dispatch
fence aborted (`dispatch_aborted`) also count as `dropped`. Requests time out
after five seconds and reject redirects. Transient HTTP `429`, `5xx`, and
transport errors are retried automatically with exponential backoff (10s base,
4m cap, deterministic bounded jitter) across up to 8 attempts (~13–15 minutes
total) before settling as `failed`, while permanent `4xx` errors (such as `400`,
`401`, `403`) fail fast. Best-effort score delivery performs one quick retry on
`429`/`5xx` and tracks remaining failures in `jobs.outcome.scoresFailed`
without failing the trace export. A restart during delivery can replay the same
stable trace, observation, and score IDs. Disabling may leave an in-flight
request running. Settings are resolved when the job is claimed.

Deployment requires the Langfuse export migration, the normal encryption key,
and outbound HTTPS to the chosen Langfuse origin. Apply migrations through
the normal validated deployment path.

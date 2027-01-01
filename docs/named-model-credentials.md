# Named model accounts

Boat and Modal remain canonical singleton provider credentials. Model accounts use
`credentials.id` (UUID), canonical encrypted `value_enc`, and safe metadata:
`id`, `kind`, `name`, `isDefault`, `status`, `expiresAt`, `updatedAt`, `version`
(and the legacy `createdAt`, plus `maxAgents`). No account DTO contains ciphertext or plaintext.

All control routes are authenticated POSTs under `/api/v1/`:

- `creds/list`: optional `org`; returns `{user, orgs}` with safe metadata. Org model credentials include `canMakePrivate` (boolean for org admins: true when the admin created the account or it is a legacy row with `created_by IS NULL`; never exposes `created_by`).
- `creds/accounts/set`: `scope`, optional `org`, `kind`, `value`, optional `id`, `name`, `expiresAt`, `maxAgents`. Existing-ID writes require `expectedVersion`; stale revisions return conflict before publication.
  Without ID creates an account; with ID rotates that account's secret. Kind is immutable.
- `creds/accounts/rename`: `scope`, optional `org`, `id`, `name`.
- `creds/accounts/default`: `scope`, optional `org`, `id`.
- `creds/accounts/limits`: `scope`, optional `org`, `id`, `maxAgents` (positive integer or null for unlimited).
- `creds/accounts/remove`: `scope`, optional `org`, `id`; retains a deleted tombstone.
- `creds/accounts/visibility`: `id`, `visibility` (`"org"` or `"personal"`), optional `org` (required unless scoped by token); moves a model account between personal and org scope and returns `{account, scope, orgId?}`. Requires org admin role, clears `isDefault` and affected `agent_defaults`, allows same-kind coexistence, restricts privatization to the creator (or legacy rows with `created_by IS NULL`, returning 404 for other admins), and returns 409 if running/starting sandboxes or pending turns/reservations in another org or owned by another member still depend on the account (idle `ready`, `stopped`, and `failed` sandboxes do not block visibility changes and fail closed on follow-up/resume).

Mutations return `{account}`. Org writes require a fresh admin check inside the
mutation transaction. Personal writes address only the caller's rows.

CLI equivalents: `armada account add openai --name Work` (stdin or `--file`),
`account add openai --id <uuid> --expected-version <revision>`,
`account default <uuid>`, `account rm <uuid>`, and `account ls --json`.
Rename accounts from Models in the dashboard.
Each supports `--org <org>` where applicable. `launch --credential-id <uuid>`
selects an explicit account (`credentialId` in the control API and MCP launch).

Morph accounts support Claude Code, Codex and OpenCode. Create a Morph account in the dashboard or through
[`armada api creds/accounts/set`](cli-admin.md#model-account-presets).
Select the account ID and a supported Morph model at launch. Morph defaults to
2 simultaneous agents per account; other kinds default to unlimited. Creation/
replacement accepts `--max-agents N` or `--unlimited`. Update capacity with:

```sh
armada account limits ACCOUNT_UUID --max-agents 2
armada account limits ACCOUNT_UUID --unlimited
```

Limits span providers and harnesses; stopped/idle-paused sandboxes do not count.
Over-cap starts refuse before allocation; lowering a cap leaves existing running
agents alone. Limit edits do not rotate the secret or account binding version.
See [Morph](morph.md) for models and runtime restrictions.

Z.ai Coding Plan accounts (`zai`) support Claude Code and OpenCode with GLM coding
models (defaulting to `glm-5`, `glm-4.7`, `glm-4.6`, `glm-4.5`, and `glm-4.5-air`).
Add one in the dashboard under Models (`/harness` -> **Add an account** -> **Z.ai Coding Plan**)
with a Coding Plan API key from z.ai (API Keys -> Coding Plan) and an optional custom
model list, or through the CLI:

```sh
armada account add zai --name Work --file /path/to/zai-key
```

Rotating a Z.ai Coding Plan key with `--id <uuid> --expected-version <n>` (or without a
model list in the dashboard) preserves the saved model list.

`account add <kind>` without an account name updates the sole row of that kind.
`account rm --kind <kind>` removes it. If a kind has multiple rows, supply an account ID. Legacy set also rejects duplicate
accounts of another compatible kind in that harness, before writing anything. Legacy kind writes preserve
historical harness-kind preference through defaults when only legacy-named rows
exist. Migration sets explicit defaults using Claude OAuth before Anthropic and
OpenAI before Codex auth.json. Provider singleton storage is unchanged.

Resolution selects an authorized explicit compatible account, otherwise personal
harness default, sole compatible personal row, org default, sole compatible org
row. Ambiguity, expired/revoked/deleted selections and incompatible explicit IDs
fail, never silently change billing. Removed defaults remain blocking tombstones
until another default is chosen. Model credentials are injected only at launch,
never into snapshots.

Launch persists `sandboxes.credential_id` and `credential_version` (TypeScript
`credentialId` and `credentialVersion`). `HarnessCredentials.binding` carries the
selection from the resolver to persistence. Send validates this original binding,
not current defaults. Secret updates increment version; rename/default edits do
not. Deleted rows remain for historical identity and cause pinned sends to fail
explicitly. Native authentication/usage consumers should use this binding and
must not resolve a current default. Legacy unbound sandboxes remain unbound.

For the historical [migration 202 maintenance cutover](named-model-credentials-cutover.md), remove
old production writers before applying migration 202 and reopen named writes only
after backend and frontend are both ready. This historical procedure is not a
request to reapply a migration or evidence of current production state.
Native login/quota collection and dashboard account controls are separate work.

Direct user-JWT model-account INSERT, UPDATE and DELETE are deliberately fenced;
canonical model writes use the authorized service-role account API. Safe metadata
reads remain available. Provider Boat/Modal writes keep their existing owner/admin
rules and canonical singleton storage.

The replacement CAS above is for explicit user replacement/reconnect, not routine
OAuth refresh. Native auth may maintain separate encrypted state keyed by the
pinned account ID/version and rotate that state with its own auth revision;
routine refresh must not advance the account binding version.

## Recover a legacy unbound Modal workspace

`POST /api/v1/sandbox/bind-credential` takes `{id, credentialId, org?}`.
The API-only CLI equivalent is `armada bind-credential <sandbox-id>
--credential-id <account-uuid> [--org UUID] [--json]`.
Only the original sandbox owner, with live organization membership, can bind it;
an organization admin cannot adopt another person's workspace. The chosen UUID
must be an authorized, active, compatible account. No default is adopted.

Stop safely first. Recovery requires confirmed stopped public/private state, a
retained recovery image and no lifecycle/activity/reconciliation lease. Active,
uncertain and leased states return HTTP 409 `credential_binding_unsafe` with stop
and reconciliation guidance. An unbound send/restore returns
`credential_binding_required` (409 at the control API) with chooser/CLI guidance.
Partially inconsistent records refuse rather than guessing a binding.
Already-bound workspaces now support explicit owner account changes on supported
placements; see [existing sandbox billing accounts](account-binding-change.md).
That flow can safely stop ready compute before changing the pin; it is not
limited to legacy unbound Modal recovery.

When the selected binding changes, recovery updates the sandbox's account ID
and version, advances its lifecycle generation and records pricing context for
future admissions in one transaction. The stopped workspace and its
conversation IDs are preserved. A later send resumes the retained workspace
using the selected account. Success is the safe DTO
`{id, credentialId, credentialVersion, harness, status:"bound"}`.

## Subscription quota tracking

`armada-runtime` reports passive, best-effort subscription quota telemetry inside
running sandboxes without triggering extra inference or credential rotation:

- **Claude**: captures SDK `rate_limit_event` frames (merging `five_hour`,
  `seven_day`, model-scoped windows, and overage flags) and structured
  `usage_report` events.
- **Codex**: captures app-server `account/rateLimits/read` snapshots and sparse
  `account/rateLimits/updated` notifications (including metered buckets and
  native credits).
- **Antigravity (Google OAuth)**: polls `v1internal:retrieveUserQuota` best-effort
  and emits private `antigravity/quota` per-model utilization buckets.
- **Z.ai Coding Plan**: `armada-server` polls `https://api.z.ai/api/monitor/usage/quota/limit`
  directly (on `creds/accounts/usage` reads and after completed sandbox turns, deduplicated
  and throttled) and persists the 5h (`five_hour`) and 7d (`seven_day`) token-limit
  windows into `public.account_quota`. Both windows surface in `/harness`, `armada account ls`,
  and the 10% low-quota launch reserve.

Raw quota events stay private (filtered from public sandbox logs and redacted
through strict field allowlists in the runtime journal). When
`POST /api/runtime/events` ingests these events for an active sandbox,
`armada-server` normalizes and merges the snapshot into `public.account_quota`,
keyed by `account_id` and gated monotonically by `(account_version, event_at)`.
Persisting snapshots in `account_quota` keeps the latest known subscription
quota available across Modal, Boat, and Docker hosts even after sandboxes are
deleted or runtime events age past 72-hour retention. Rotating an account's
secret increments `version`, so stale prior-version snapshots are excluded.

When a subscription window is rejected or exhausted with a future reset time
(for example, Claude `rate_limit_event` rejections normalized into `usage_limit`
events with `code: "usage_limit_exceeded"`), the runtime emits `usage_limit`
and `armada-server` records the reset boundary in `public.account_exhaustion`
for the pinned `(account_id, account_version)`. Active exhaustion windows are
surfaced on accounts and considered during launch admission until `resets_at`
passes or the credential version advances.

New sandbox launches also enforce a **10% low-quota reserve**: when an account's
active, non-expired primary quota window is at or above 90% used (10% or less
remaining), pool selection skips it in favor of healthy candidates, and launches
targeting only low-quota accounts fail with HTTP 409 `account_low_quota`. Pass
`force: true` in the API/SDK/MCP request, `--force` on `armada new`, or check
**Force launch anyway (override 10% quota reserve)** in the dashboard launch
dialog to bypass the guard. Running sandboxes' follow-up turns and resumes are
never blocked by this reserve.

Persisted subscription quota and rate-limit state appear in four surfaces:

- **Dashboard `/harness`**: account cards show primary quota windows and
  rate-limit/exhaustion state; the account detail drawer shows full windows,
  resets, and credits/extra usage.
- **CLI `armada account ls`**: text mode prints inline `rate limited` state and
  a concise summary of up to two primary windows (`quota: ...`); `--json`
  outputs the raw `creds/list` payload including full `quota` snapshots.
- **`POST /api/v1/creds/list`**: projects the matching-version `quota` snapshot
  (`AccountQuotaSnapshot`) alongside `exhaustedUntil` and `rateLimited` on each
  listed account.
- **`POST /api/v1/creds/accounts/usage`**: reads persisted `account_quota`
  directly (applying the 60-second `fresh`/`stale` boundary) with zero provider
  log scans when `sandboxId` is omitted, falling back to live sandbox event
  inspection when unpersisted or pinned to a specific `sandboxId`. See
  [model usage](model-usage.md) for the full read contract.

## Team subscriptions & "Ask a friend for some credits"

Personal subscription accounts default to `share_quota_with_org = true` so
teammates in the same organization can view live 5h/7d quota bars in the **Team
subscriptions** section on `/harness` without seeing secrets or launching on the
account. Account owners can opt out at any time using the **Visible to
teammates / Hidden from teammates** switch in the account detail drawer
(`POST /api/v1/creds/accounts/team-visibility`).

Any organization member can click **Ask for credits** on a teammate's visible
subscription to request a capped percentage (`1%`–`100%`) of a quota window
(`POST /api/v1/creds/borrows/request`):

- **Email notification**: when `RESEND_API_KEY` (and optionally
  `ARMADA_MAIL_FROM`) is configured on `armada-server`, the lender receives an
  email with a direct `/harness?creditRequest=<id>` review link. Without
  `RESEND_API_KEY`, requests still succeed and `/harness` surfaces a copyable
  review link.
- **Approval, withdrawal & revocation**: lenders approve (optionally adjusting
  `Grant %`), decline (`POST /api/v1/creds/borrows/decide`), or revoke active
  grants at any time (`POST /api/v1/creds/borrows/revoke`); borrowers can also
  withdraw their own pending requests through `POST /api/v1/creds/borrows/revoke`.
- **Proportional quota attribution & enforcement**: approved borrowed accounts
  appear in the borrower's `creds/list` and launch picker with a
  `Borrowed from <email> · X% left` badge. As `account_quota` advances, usage is attributed
  proportionally across active borrower/lender turns by total tokens and hard-capped
  once `used_percent >= granted_percent` or the grant expires/is revoked.

An approved grant cannot fund a new ordinary sandbox launch. The API returns
HTTP 422 `borrowed_credit_unsupported` before creating a sandbox, even with
`force`. Select your own model account or an organization account. Armada
does not switch accounts automatically. A template can reject an unavailable
account earlier with HTTP 409 `conflict` and reason `model_account_unavailable`.
Existing receipts, grant balances, attribution and billing are unchanged.

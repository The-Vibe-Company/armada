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
- `creds/accounts/visibility`: `id`, `visibility` (`"org"` or `"personal"`), optional `org` (required unless scoped by token); moves a model account between personal and org scope and returns `{account, scope, orgId?}`. Requires org admin role, clears `isDefault` and affected `agent_defaults`, allows same-kind coexistence, restricts privatization to the creator (or legacy rows with `created_by IS NULL`, returning 404 for other admins), and returns 409 if active/stopped sandboxes in another org or owned by another member or pending reservations depend on the account.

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

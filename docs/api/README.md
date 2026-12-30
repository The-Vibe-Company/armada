# Embed Armada

Use the Armada HTTP API from your application's backend. Launch a sandbox for
your product's work item, give authorized users a short-lived viewer token, and
use webhooks to learn when a turn settles or a file is available.

## Authenticate

Send `Authorization: Bearer <token>` on each authenticated request. The control
API accepts Armada service tokens, Armada OAuth access tokens and verified
Supabase sessions. For a backend integration, sign in with the CLI and create a
revocable service token scoped to the intended organization:

```sh
armada api token/create '{"org":"acme","label":"product-backend"}'
```

Store the response's `token` in your backend's secret store. Armada
stores its hash. Access still depends on the issuing user's membership and
permissions. Keep this bearer out of browsers, URLs and logs. Send
`Content-Type: application/json` with JSON request bodies.

## Launch a sandbox

Sandbox responses use `providerSandboxId` for the provider identifier. Golden
metadata uses `providerSnapshotId` and `providerSandboxId`. The Boat-specific
response fields `boatId`, `boatSnapshotId` and `boatSandboxId` have been removed.

`POST /api/v1/sandbox/launch` serves Boat, Modal and Docker, but Docker takes a
different body (see [Docker launches](#docker-launches)). For Boat and Modal,
the body requires `provider`, a snapshot name in `golden`, and an agent
identifier in `harness`. This example assumes a Modal snapshot called `review` and a
configured Codex account:

```json
{
  "golden": "review",
  "provider": "modal",
  "harness": "codex",
  "prompt": "Review the application and write a summary to /home/user/outputs/summary.md.",
  "idempotencyKey": "application-1042-launch-1",
  "externalRef": "application-1042"
}
```

The CLI emits the API receipt with `--json`, for example
`armada new review --provider modal --agent codex --json`.
Read the Armada ID from `sandbox.id`. Public Boat and Modal golden launches through REST
and MCP return `{sandbox:{id,status}}`. A fresh receipt returns `starting`.
Ordinary Boat REST launches return HTTP 202 on fresh admission. A keyed replay
returns HTTP 200 with the same sandbox ID and its current status.
After enrolment, read status or logs to find the first prompt. Explicit pinned
Modal launches also include the frozen manifest at `sandbox.templateManifest`.
The separate `templates/launch` operation returns a durable template receipt.
Boat, Modal, and Docker templates return `status: "starting"` before provider allocation.
Use the same request key to read the completed receipt or follow the sandbox ID in status and logs.
Routines use the same launch job and track the original first turn. A scoped child
launch returns a succeeded admission receipt with the sandbox ID. On a starting
child, scoped read returns the stored status and an empty event page. The
provider ID is null until allocation. Scoped message waits within the server's
admission deadline for the child to leave starting. If admission ends before
dispatch, the receipt is failed. A new attempt needs a new idempotency key.
Scoped stop can request cancellation of a starting Boat or Modal launch. If
there is no applicable launch to cancel, stop fails before contacting the
provider. The scoped operation catalog does not grant delete.

For Boat and Modal snapshot launches and for Docker launches, use
`credentialId` to select a model account. The account’s simultaneous-agent
limit applies across sandbox providers. When the selected account has an active,
non-expired primary quota window at 10% or less remaining (90%+ used), new
launches return HTTP 409 `account_low_quota` so running sandboxes can finish
cleanly; pass `"force": true` (`--force` in the CLI) to launch anyway. Follow-up
turns and resumes are never blocked by this reserve. For Morph account setup, model
selection and the default limit, see [Morph model accounts](../morph.md).

Omit `prompt` to launch without starting a turn. The first
`sandbox/send` then opens the conversation. Save the returned Armada
sandbox ID from `sandbox.id` for subsequent calls. Ordinary cloud launches
inherit snapshot visibility. A private snapshot is visible to its owner.

- Put `idempotencyKey` in the JSON body (16–128 characters). The receipt is
  scoped to the caller and organization. Reusing the key with changed input
  returns HTTP 409 `conflict`.
- Set `externalRef` to an opaque product identifier (1–200 characters, no
  control characters). The reference can be shared by several sandboxes.
  Authorized status and list reads and webhooks return it.
- After a dropped response or HTTP 503 `outcome_unknown`, keep the original
  key and body. Both providers check that the caller can still see the named
  golden. Armada looks up the receipt before preparing any new launch.
  A removed golden can return `not_found`. Recreating it under the
  same name changes its ID and returns HTTP 409 `conflict`.
- When a replay returns one of these errors, never launch with a new key. Look
  up recorded sandboxes with `POST /api/v1/sandbox/list` and
  `{"externalRef":"application-1042"}`. An empty list is expected when the
  allocation succeeded but the sandbox was never registered.
- If recovery needs an operator, include the organization, idempotency key,
  `externalRef` and receipt UUID when available. The UUID is the logical sandbox
  ID and is recorded in the provider's sandbox ownership label.

The recovery rules above describe Boat and Modal launches. See [idempotency and recovery](../launch-idempotency.md)
for receipt lookup and template launch keys.

### Docker launches

A launch with `"provider":"docker"` takes a host or Docker snapshot as its
source. Send an `idempotencyKey` of 16–128 characters. Read the assigned sandbox
ID from `sandbox.id`. Replay the same inputs with the same key. A changed normalized request
returns 409 `conflict`. Set `externalRef` to look up the sandbox later.

- Select `org` by slug or UUID with a personal session. A scoped token can
  omit it or send its scoped UUID.
- `hostId` (a Docker host UUID) is required, unless you launch from a Docker
  snapshot with `snapshotId` (a snapshot UUID). The snapshot selects its host:
  a different `hostId` returns 404 `not_found`, and `repos` with
  `snapshotId` returns 400 `invalid`.
- `harness` is required. Optional fields include `credentialId`,
  `credentialVersion`, `model`, `reasoningEffort`, `prompt`, `ttlSeconds`,
  `repos`, `skills`, `force` and `"visibility":"private"`.

The launch returns `{ "sandbox": { "id": "...", "status": "starting" } }`
before allocation. A replay with the same inputs and key returns the original
sandbox ID and current status. The worker sends any initial prompt after
runtime enrolment. Use `sandbox/status` for its prompt and conversation IDs
and `logs/read` for the transcript. Keep the same key after an uncertain outcome.
See
[Docker hosts](../docker-host-daemon.md) for an example body.

## Embed the conversation

Authorize the product user in your backend, then use the backend's Armada
service token to call `POST /api/v1/sandbox/viewer-token` with
`{"id":"<sandbox UUID>"}`. Return the resulting `{token, expiresAt}` to the
browser. The token expires after five minutes and is bound to one sandbox.
Renew it through the same backend authorization flow.

Minting needs only read access: the token's issuer must be able to read the
sandbox's logs, which requires the sandbox owner or an organization admin,
whatever the sandbox's visibility. Every viewer call then runs as that issuer.
Either issuer can read status, read logs and subscribe to the sandbox event
stream. `viewer/send` succeeds only when the issuing service token belongs to the
sandbox owner. Otherwise it returns HTTP 404 `not_found` ("No owned sandbox"),
even for an organization admin.
For an interactive embed, mint with a service token created by the sandbox
owner, and check that your product user may send prompts to this sandbox
before you hand over the token.

A viewer token has no read-only scope. It carries the full send authority of
its issuer, so a token minted with the owner's service token can always send,
even if your product only shows a read-only view. A backend that launches a
sandbox with its own service token owns that sandbox. If it reuses that token
to mint for a view-only user, that user can send prompts with
`viewer/send`. For a read-only embed, do one of the following:

- Mint with a service token created by an organization admin who does not
  own the sandbox. Minting requires the owner or an organization admin, even
  on an organization-visible sandbox, so an ordinary member's token cannot
  mint. Sends from the admin's token are always refused, usually with 404
  `not_found`. When an earlier send check fails first, the refusal is 409
  `credential_binding_required` or 409 `sandbox_terminal` instead (see the
  send checks below).
- Keep the bearer on your backend and expose only proxy routes for
  `viewer/status`, `viewer/logs` and the sandbox event stream. Do not give the browser
  the viewer token or a route to `viewer/send`.

| Viewer route | Input |
| --- | --- |
| `POST /api/v1/viewer/status` | `{}` |
| `POST /api/v1/viewer/logs` | `{}` or `{"cursor":"<saved cursor>"}` |
| `POST /api/v1/viewer/send` | `{"message":"Write a shorter summary","requestId":"<UUID>"}` |

See [sandbox viewers](sandbox-viewer.md) for proxy and cursor handling.

## Stream sandbox events

Boat sandboxes report events and token usage through the enrolled Armada runtime.

Fetch `GET /api/v1/events?sandbox=<UUID>` with an `Authorization: Bearer ...` header. The sandbox owner, an organization admin, and a bearer scoped to read that child or view that sandbox can subscribe. A refusal returns HTTP 403 before streaming.

Each frame carries the global decimal-string SSE `id` and event metadata. Public runtime entries include the per-sandbox `sequence` and inline decrypted `event` payload. Transition entries have a null sequence and include `status` and `statusReason`.

Reconnect with the last processed ID in `Last-Event-ID` or `cursor`. The header takes precedence and playback starts strictly after that ID. Pass `cursor=tail` to start at the live frontier without replaying history, or omit both to replay available history. Idle feeds send a heartbeat comment every 15 seconds.

## Drive a turn over MCP

Call `launch_options` with `{}` to read the same server-wide launch catalog as
`POST /api/v1/launch/options`. MCP `launch` accepts Boat and Modal snapshots.
Call `outputs_list` with `id` to list the stored output snapshot. Call
`output_read` with `id` and `name` to read a file up to 32 KiB as a JSON object
with a `base64` field. Use `GET /api/v1/sandboxes/{id}/outputs/{name}` for
larger files. Both transports enforce the same snapshot access rules.

| Tool | Mode | Result |
| --- | --- | --- |
| `send` | `steer: true`, with the instruction in `prompt` | Redirect the running turn. The receipt includes `delivery` and `mode`. |
| `status` | `wait: true` | Wait for settlement and return status with `timedOut`. Omit `recorded` when waiting. |
| `stop` | `turn: true` | Interrupt the turn and keep the machine up. The receipt includes `interrupted`. |
| `stop` | `after: true` | Wait for settlement and then request an idle-only stop. On timeout the receipt contains the observed sandbox status and `timedOut: true`. Omit `turn` and `only_if_idle`. |

Both wait modes accept `timeout_seconds` from 0 to 600 and default to 60. For `stop` with `after: true`, zero seconds observes status without sending a stop request.
Steer and interrupt target the sandbox by ID. The standalone steer, wait and
interrupt operations are available through the REST API.

## Drive the sandbox from your backend

These routes are POSTs under `/api/v1/`. The table shows JSON body fields.
`id` is the Armada sandbox UUID. Supply an `org` selector when needed for
organization routing. For service or Armada OAuth bearers, omit `org` or use
the UUID bound to the token.

Each request body is limited to 128 KiB (131,072 bytes) of serialized JSON,
counted before parsing. `logs/read` accepts up to 512 KiB. A larger body is
rejected before any sandbox check or queue admission with HTTP 413 and code
`invalid`, so nothing is sent. This includes a `sandbox/send` whose `prompt`
pushes the body over the limit. Shorten the prompt, or put large context in a
repository or file the agent can read, then send again. `viewer/send` reports
an oversized body differently: a viewer body over 128 KiB returns HTTP 503
`{"error":"viewer_access_denied"}`, which is not an outage, so do not retry it
unchanged. Armada adds the sandbox `id` and `request_id` when it forwards the
message, so a message just under the limit can still be refused with 413. Keep
viewer messages well below 128 KiB.

| Route | Required | Optional | Result |
| --- | --- | --- | --- |
| `sandbox/list` | None, send `{}` | `org`, `idPrefix` (case-insensitive UUID prefix with canonical hyphens), `externalRef`, `harness`, `golden` (snapshot UUID), `owner` (UUID or `me`), `status` (nonempty array), `page`, `limit` | `sandboxes`, `total`, `page`, `limit`, `hasMore`, `nextPage`. Page starts at 1 and is capped at 1,000,000. Default limit 25, maximum 200. Deleted rows are excluded by default. |
| `sandbox/status` | `id` | `prompt_id`, `recorded` (boolean) | Sandbox status and turn details. Omit `prompt_id` for the latest turn. With `recorded: true` use stored state. When the provider or the runtime journal does not answer within 2 seconds, the answer is the recorded state and `statusMessage` says so: `prompt` is then null unless the turn is known to be open, and `settled` is true only for a confirmed stop. On Modal, an unfinished turn on a stopped machine is `finished` when the machine stopped because the agent was done, else `interrupted`. |
| `sandbox/wait` | `id` | `prompt_id`, `timeout_seconds` (integer 0–600, default 60) | Status with `timedOut`. Call again to keep waiting. |
| `sandbox/send` | `id`, `prompt` | `request_id` (UUID), `model` and `reasoning_effort`, subject to the rules below | Includes `promptId`, `conversationId` and the send status, which can be `queued`. A queued answer also includes `requestId`. |
| `sandbox/stop` | `id` | `request_id` (UUID), `only_if_idle` (boolean) | `id`, `status` and an optional `preservationNote`. |

Send rules depend on the sandbox:

| Sandbox | `request_id` | `model`, `reasoning_effort` |
| --- | --- | --- |
| Native Boat or Modal | Optional | Optional, for this turn only |
| Runtime Boat or Modal, including OpenCode | Required without a pinned model account. Otherwise Armada generates one when omitted. | Refused. Boat accepts values equal to the launch values. |
| Docker | Armada generates one when omitted, because every Docker sandbox has a pinned model account | Refused |

Before the queue or the provider sees a send, Armada checks the sandbox, in
this order:

1. HTTP 404 `not_found` when the caller is neither the sandbox owner nor an
   admin of its organization.
2. HTTP 409 `credential_binding_required` for a Modal sandbox without a model
   account binding that could otherwise accept the send, including a stopped
   and retained one. A `request_id` does not bypass this check. The sandbox
   owner must bind an account first. Use the sandbox's dashboard page,
   `armada bind-credential SANDBOX_UUID --credential-id ACCOUNT_UUID`, or
   `POST /api/v1/sandbox/bind-credential` with
   `{"id":"<sandbox UUID>","credentialId":"<account UUID>"}`. Replace the UUID
   placeholders with the sandbox and model account IDs. Stop the sandbox
   safely and let lifecycle reconciliation finish before binding. Binding
   retains the workspace and conversations without starting the sandbox.
3. HTTP 409 `sandbox_terminal` when the sandbox cannot take a send in its
   current state: it has expired, failed or been deleted, or it is stopped and
   a send cannot resume it. Stopped Boat and Modal sandboxes resume on send
   when their work was retained, and idle-paused sandboxes wake on send. A
   Docker sandbox stopped any other way refuses sends. Its owner can try
   `POST /api/v1/sandbox/resume` with `id` and a `request_id` UUID, which
   restarts the same allocation when it is still retained.
4. HTTP 404 `not_found` ("No owned sandbox") when the caller does not own the
   sandbox. Read access is not enough: an organization admin who passes the
   first check still gets 404 here. Because this check comes last, the same
   admin gets 409 `credential_binding_required` or 409 `sandbox_terminal`
   instead when check 2 or 3 fails first.
   Send with a service token created by the sandbox owner.

Send opens or continues the sandbox's conversation. Send and runtime resume
refuse conversation selectors with HTTP 409 `conflict`. Launch another sandbox
for a separate conversation. An identical retry of an admitted account-queued
send can still retrieve its original receipt. For a send originally submitted
with a selector, use `sandbox/status` with its original request UUID as
`prompt_id` to reconcile the outcome.

Sends that pass these checks to a sandbox with a pinned model account, which
includes every Docker sandbox, then pass through the account turn queue. For runtime and Docker
sandboxes, the queue returns HTTP 400 `invalid` for a refused override. It
returns HTTP 409 `conflict` for a pending stop request, a reused `request_id`
with different input, or a request whose queued send has failed.

Modal and ordinary Docker launch jobs accept sends while the sandbox
is still `starting`. Armada holds those sends until launch setup finishes and
the initial prompt settles, if the launch supplied one.

An admitted send returns `queued` with its `requestId`. Until the conversation
is recorded, the returned `conversationId` is a placeholder. Armada dispatches
the prompt after earlier prompts for the sandbox finish. Docker applies its
own checks at dispatch, and a prompt rejected there is marked failed. Call
`sandbox/status` with the `requestId` as `prompt_id` to follow a queued send.
Until dispatch, status reports the turn as `running`, with the queue message
in `statusMessage`. A rejected send reports `failed` with the reason.

A Boat runtime sandbox without a pinned model account accepts a send only
while it is stopped and resumable. Otherwise the send returns 409 `conflict`.
A Modal sandbox in that state returns `credential_binding_required` first. Such a
send returns HTTP 400 `invalid` for a refused override or a missing UUID
`request_id`. Runtime and Docker
sends keep the model and reasoning effort selected at launch. When Armada
generates the request ID, it returns it as `requestId`. If that answer is lost,
the send cannot be replayed, so send your own.

Steer receipts report `in-place` or `restart`, depending on the runtime harness.

Supply a stable request UUID for sends, as `request_id` on backend requests
and `requestId` on viewer requests. The account turn queue deduplicates admitted
sends by ID. Direct runtime sends also support replay with identical input.
Inspect status before retrying an uncertain send.

The sandbox states are `starting`, `ready`, `running`, `stopping`, `stopped`,
`failed` and `deleted`. A turn has its own state. Send can return `queued`
before a turn starts, and status can report a turn as `running`, `finished`,
`interrupted` or `failed`. A `stopping` response is an acknowledgment of
the lifecycle transition. Check status for completion. Resuming a stopped
sandbox depends on retaining recoverable work. See the
[lifecycle state model](../state-model.md).

## Delete a stopped sandbox

Send `DELETE /api/v1/sandboxes/{id}` with your bearer token. Use the optional
`org` query parameter to select an organization. For Docker, send a UUID as
`requestId` and reuse it after an uncertain response to identify the same
deletion request. A confirmed deletion returns
`{"id":"<sandbox-id>","status":"deleted"}` and removes the sandbox's recovery
archives.

## Save Git changes before losing a Docker host

Between turns the sandbox owner can call `POST /api/v1/sandbox/save-work`
with `{"id":"<sandbox UUID>"}` and optional `org`. The server chooses repository
directories from the sealed launch manifest. The call never starts or stops
compute. It requires an enrolled, idle runtime that supports the read, a
live installation, and a launch without application secret bindings or taint.
Allow more than 20 seconds for the request. Do not retry automatically.

- `saved` includes the source `generation`, `recovery_id`, `saved_at`, `bytes` and
  `sha256` for the uncompressed tar. The write replaces the previous Docker
  save atomically. Only confirmed work up to that save is covered.
- `clean` includes `generation` and a nullable `previous_recovery_id`. The
  previous copy remains available. A refusal leaves the last save in place.

On an uncertain response, check the latest archive. The current owner or
an organization admin can call `POST /api/v1/sandbox/recovery` with `id` and
an optional `recovery_id`, even with the original host offline. Handle
`archive` as private base64 or null. Download before confirmed deletion or
host cleanup. See [limits and restoration](../work-preservation.md).

## Receive signed webhooks

An organization admin registers a public HTTPS receiver with
`POST /api/v1/webhooks?org=<org UUID>` and
`{"url":"https://receiver.example/events"}`. Save the `secret` from the 201 response.
The event types are:

- `turn.finished`, `turn.failed`
- `sandbox.stopped`, `sandbox.expired`, `sandbox.reclaimed`
- `agent.report.ready`, `agent.report.blocked`
- `sandbox.output.available`

Verify `Armada-Webhook-Signature` (`v1=<hex HMAC-SHA256>`) with the endpoint
secret over the exact bytes of
`Armada-Webhook-Timestamp + "." + Armada-Webhook-Id + "." + rawBody`.
Check timestamp freshness and deduplicate by the stable delivery ID before
producing side effects. Return 2xx after durable acceptance. Deliveries carry
`externalRef` (null if absent) and may be retried, with up to five attempts.
See [outbound webhooks](../outbound-webhooks.md) for payloads and endpoint management.

## Relay interactive shell and TCP forwarding

Mint a short-lived single-use ticket via `POST /api/v1/sandboxes/{id}/relay-ticket` (`{"mode":"pty","cwd":"/home/user"}` or `{"mode":"tcp","port":3000}`, optional `org`; `Cache-Control: no-store`).
Connect to `wsUrl` (`/api/v1/relay/ws`) with `Authorization: Bearer <ticket>` (never query strings) using `@armada/core/relay`.
CLI commands: `armada shell [sandbox-id] [--cwd PATH] [--org UUID]` and `armada port-forward [sandbox-id] <remote-port> [local-port] [--org UUID]` (loopback `127.0.0.1` only).

## Download outputs

Have the agent write files directly to `/home/user/outputs` on every provider.
Authorized owners and organization admins can list metadata with
`GET /api/v1/sandboxes/{id}/outputs` and download bytes with
`GET /api/v1/sandboxes/{id}/outputs/{encodedName}`.

Only regular files directly in that directory are collected. Chunked collection
supports up to 32 files, 32 MiB per file and 64 MiB total per snapshot. The
organization budget is 1 GiB. MCP inline reads are limited to 32 KiB. A directory with more than
4,096 entries is skipped. Armada samples while compute is live and serves the
last successful capture after stop. A provider-initiated stop can leave writes
since the last capture unavailable. Sandboxes exposed to application secrets
return 404 for outputs. The `sandbox.output.available` event includes file
metadata, so fetch the bytes separately. See [sandbox outputs](../sandbox-outputs.md)
for sampling, exclusions and stop-time limits.

## Durable agents

Durable agent routes run on the direct Armada server origin and accept an optional `org` query parameter (for scoped tokens, omit `org` or pass the scoped organization UUID):

| Route | Purpose |
| --- | --- |
| `POST /api/v1/durable-agents` | Create a sleeping agent from a Modal golden (`goldenId`) or a Modal or Docker template (`templateId`, optional `templateRevision`). |
| `GET /api/v1/durable-agents` | List durable agents in the selected organization. |
| `GET /api/v1/durable-agents/{id}` | Read durable agent metadata. |
| `POST /api/v1/durable-agents/{id}/accounts` | Update `orgSubscriptionAccess` or `modelAccountIds` for the next wake (owner or org admin). |
| `POST /api/v1/durable-agents/{id}/image` | Move a fully detached, idle agent (sleeping, or in `error` after a failed startup) to another template revision or snapshot without losing its status, volume, identity or state (owner only). |
| `POST /api/v1/durable-agents/{id}/events` | Queue an idempotent event (`type`, `payload`, `idempotencyKey`). |
| `POST /api/v1/durable-agents/{id}/archive` | Archive an agent and schedule permanent deletion of its state volume. |

### Docker templates for durable agents

Follow the [counter quickstart](../durable-docker-quickstart.md) for a self-contained
actor on the official image. For repository code, choose a [trusted Docker installation](../docker-host-daemon.md#durable-agents-on-one-installation)
with placement enabled, a current daemon, free capacity and outbound HTTPS to Armada.
Build a [host-local snapshot](../docker-snapshots.md) with the actor and its dependencies.
Wait for `ready`. The repository checkout is `/home/user/<dir>`.

For a checkout named `counter`, send this body to `POST /api/v1/templates/create`
(or `armada api templates/create -` on stdin), substituting the three UUIDs.

```json
{
  "org": "ORG_UUID", "name": "counter", "scope": "personal",
  "definition": { "provider": "docker", "hostId": "HOST_UUID", "snapshotId": "SNAPSHOT_UUID", "harness": "codex" }
}
```

Use the returned `item.id` and `item.currentRevision` in `POST /api/v1/durable-agents?org=ORG_UUID`.
Omitting `templateRevision` pins the current published revision at creation.

```json
{
  "externalRef": "counter", "provider": "docker", "templateId": "TEMPLATE_UUID",
  "templateRevision": 1, "entrypoint": ["node", "/home/user/counter/actor.mjs"]
}
```

HTTP 201 returns sleeping metadata with `goldenId: null`. The executable must
run as UID 1000. Listen on `127.0.0.1` at `ARMADA_ACTOR_PORT`, serve `GET /health`,
`POST /events` and `POST /drain`, and persist changes under `ARMADA_STATE_DIR`
before acknowledging events with 2xx. No native model account is required.
Organization members can read the entrypoint. Keep credentials out of arguments,
snapshots, state and logs. The host operator can inspect the process and volume.

Boat, Docker goldens, direct host or snapshot fields on the agent, an old daemon
without volume support, and unsafe `stateDir` values such as `/tmp/state` or
`/root/data` return `400 invalid`. A missing, inaccessible or offline source
returns `404 not_found`, a draining host `409 conflict`, and disabled placement
`503 unavailable`. The server inserts no agent on these refusals.

The state volume stays on this installation. A missing initialized volume fails
the wake. Armada provides no automatic replacement, backup or migration.
Archiving schedules permanent deletion. Keep the installation online through
cleanup. The [coordinator smoke](../../scripts/durable-docker-smoke/README.md)
uses synthetic images to exercise revision changes and isolation.

### Child completion event

When a child launched with `POST /api/v1/actors/self/children` ends its first turn or stops, Armada queues one `child.completed` event for the parent and wakes it. The payload is `{ "sandboxId", "status" }`. `status` is the turn's status (`finished`, `failed`, `interrupted`), or the sandbox state (`stopping` or `stopped`) when the child stops before a turn ends.

When the turn failed, the payload also carries `reason`: a closed cause code, never the provider's text. Examples are `usage_limit_exceeded` (a plan window or a spend limit on the API key, project or organization), `rate_limited`, `authentication_failed`, `context_window_exceeded` and `harness_failed` (any other failure). The field is optional and additive, so a parent that ignores it keeps working. After `usage_limit_exceeded`, Armada refuses new launches on that account until the limit resets. When an `openai` API key gives no reset time, as with a spend limit, the refusal lasts one hour and the key is then tried again. Other accounts without a reset time are not refused. Choose another account instead of retrying on the same one.

### Read or stop a child

With its actor token, a durable agent can read and stop the children it launched:

| Route | Purpose |
| --- | --- |
| `GET /api/v1/actors/self/children/{id}` | Returns `{ "sandboxId", "status", "rateLimit" }`. `rateLimit` is the current turn's model provider retry evidence (`retryCount`, `delayMs`, `totalWaitMs`, `retryAt` in epoch milliseconds, `waiting`, `message`). `null` means no known wait, including when the evidence could not be read. No message, event or prompt content is returned. |
| `POST /api/v1/actors/self/children/{id}/stop` | Stops the child through the normal sandbox stop and returns `{ "sandboxId", "status" }`, where `status` is `stopped`, or `stopping` while the machine shuts down. Repeating the call is safe and stops nothing twice. A stop sent while the child is starting is recorded on its launch; such a child may never send `child.completed`, so read it, or call stop again, until it is `stopped`. |

Another actor's child, an ordinary sandbox and an unknown ID all return HTTP 404 with code `not_found`. A deleted child returns HTTP 410 with code `absent`. An archived agent or a token from an older generation gets HTTP 401, as for a launch.

An event reaches the agent at least once, oldest first. When its machine stops before the agent's answer is recorded, the event is
delivered again on a new machine with the same `id` and `idempotencyKey`, at most three deliveries, then it is `failed`. The agent
must ignore a key it has already handled.

### Change a durable agent's image

Send `POST /api/v1/durable-agents/{id}/image?org=<org>` with `expectedGeneration` (non-negative integer), `expected` (current source), and `target` (desired source of the same kind):

```json
{
  "expectedGeneration": 3,
  "expected": { "templateId": "<template UUID>", "templateRevision": 1 },
  "target": { "templateId": "<template UUID>", "templateRevision": 2 }
}
```

For a Modal golden-backed agent, pass `{"goldenId":"<current UUID>"}` in `expected` and `{"goldenId":"<target UUID>"}` in `target`. The response returns the updated `DurableAgent` metadata (the actor token hash and volume name are never returned).

- **Owner only**: only the agent owner (`ownerId`) can change the image. Organization admins who do not own the agent receive HTTP 403 `forbidden`.
- **Sleeping (or error) and detached**: the agent must have `status: "sleeping"` (or `status: "error"` after a failed start, allowing rollback), `activeSandboxId: null`, and no queued/dispatched event or active sandbox job.
- **Compare-and-set (CAS)**: `expectedGeneration` must equal the agent's current `generation` and `expected` must equal its current source.
- **Compatible source.** Keep the same template and supply an explicit revision. To change the Docker snapshot, publish the complete definition with the new `snapshotId` through `POST /api/v1/templates/publish` using `org`, `id` and `expectedRevision`. The new snapshot must be ready and visible on the original host installation. A different host or replacement installation is refused even with `allowDefinitionChange`. For Modal, keep the workspace, app and environment and change only `goldenId` and `goldenBinding`. Golden-backed agents can only move between ready, visible Modal goldens.
- **State preserved**: the agent's ID, organization, owner, external reference, provider, status, durable volume, state directory, entrypoint, allowed child templates, idle timeout, account access, generation, token hash, events and alarms remain unchanged. No provider call, archive/recreate or volume operation occurs; the next normal wake launches from the new image with the same volume.
- **Definition change (`allowDefinitionChange: true`)**: optional, default `false`. Accepts a target revision of the same template whose `secrets`, `variables`, `model` or `reasoningEffort` differ from the current revision. Every other guard above still applies. The target's secrets and variables are checked with the owner's access before the write; an inaccessible or changed reference returns `409 conflict` with `Template launch refused: secret_unavailable.` (or `secret_version_changed`, `variable_unavailable`, `variable_version_changed`) and nothing is written. The next wake launches with the target's snapshot, secrets, readable variables, model and reasoning effort. The agent keeps its entrypoint, state directory, idle timeout, allowed child templates, model account access (`orgSubscriptionAccess`, `modelAccountIds`), durable volume and identity. A target that changes any other definition field (`harness`, `connections`, `skills`, `modelAccount`, `accountSteps`, `provider` or Docker placement) returns `400 invalid` naming the fields: the harness binds the agent's model accounts and state, and the other fields are not applied to durable agents. Roll back by swapping `expected` and `target` with the same field.
- **Idempotent replay**: if the agent already equals `target` and `generation === expectedGeneration`, the server returns HTTP 200 with the current metadata without writing.
- **Failed startup on Docker.** The agent can show `error` while cleanup is pending. Wait for `activeSandboxId: null` and idle jobs before rolling back. Restore connectivity to the original installation if physical removal is unconfirmed. Image rollback cannot recover lost state.
- **Failed startup on Modal.** If the runtime fails after the machine is allocated (for example an unreadable entrypoint), Armada first stops the machine, then marks the event `failed` and the agent `error` with `activeSandboxId: null`. Until that stop completes, the agent stays `waking` and attached, and image changes return `409 conflict`. The stop job has a 15-minute deadline. If the agent is still `waking` with a `failed` sandbox after that, stop the sandbox in `activeSandboxId`. The agent then detaches the same way, and the image change can roll it back from `error`.
- **Retrying a 409 conflict**: after a wake or drain, background jobs for the last sandbox (for example output capture) can keep returning `409` for a short time after the agent already shows `sleeping` with `activeSandboxId: null` and its events `acked`. Retry only while `GET /api/v1/durable-agents/{id}` still shows all of these: the same `generation` as `expectedGeneration`, the same source as `expected`, `status` `sleeping` or `error`, and `activeSandboxId: null`. Send the same body again, at most about 5 times over about 2 minutes with increasing delays. Stop retrying as soon as `GET` shows any change: someone else changed the agent, so read its state again and decide. Never raise `expectedGeneration` just to make a retry succeed. If the conflict lasts past that limit, report it rather than retrying without end.
- **Rollback**: read the actor's current `generation` after any wake (or failed startup), then send the same request with `expected` and `target` swapped back to the previous revision or snapshot using that current `expectedGeneration`.
- **Errors**
  - `400 invalid` covers a different source kind, template ID or provider, an unready Modal snapshot, a different Modal workspace, app or environment, or a change to fields the agent keeps. Other non-image changes require `allowDefinitionChange`. For Docker, this error also covers a different host, a replacement host installation, a daemon without durable volume support or a resolved image that is not local to the pinned installation.
  - `403 forbidden` means the caller is not the agent owner (including non-owner organization admins).
  - `404 not_found` means the agent or target template, revision or snapshot is missing or inaccessible to the owner. This includes a missing, revoked or offline Docker host and a Docker snapshot that is not ready or belongs to an earlier installation of its host.
  - `409 conflict` applies if the agent is not detached and idle in `sleeping` or `error`, has queued or dispatched events or active sandbox jobs, or no longer matches `expectedGeneration` or `expected`. A target secret or variable the owner cannot use causes `409` only when `allowDefinitionChange` is `true` and the template definition changes beyond the image. A draining Docker host causes `409` even while offline. Revoking the host changes the response to `404 not_found`.

#### Manual verification recipe (disposable synthetic actor only)

> **Never run against production or real customer actors.** Run only on a non-production/staging direct Armada server (`ARMADA_URL`) using a disposable synthetic actor owned by your test user, and archive it afterward.
>
> Use exact pinned source configs: two ready Modal snapshots `A` and `B` in the **same Modal workspace, app, and environment**. Bake the same `/app/actor.mjs` below into both snapshots, with `/app/image-id` containing `image-A` in snapshot A and `image-B` in snapshot B. For template-backed actors, publish two explicit revisions (`1` and `2`) of the **same template** whose pinned definitions are identical except for snapshot identity — **do not use revisions with secrets, variables, harness, or model differences** (those are rejected with `400 invalid`).
>
> The runtime user must be able to read the actor. If the image is built as root with umask `077`, set the modes explicitly: `/app` to `755`, and `/app/actor.mjs` and `/app/image-id` to `644` (for example `chmod 755 /app && chmod 644 /app/actor.mjs /app/image-id`). Otherwise the actor fails at startup with `runtime_configuration`.

Bake this minimal Node HTTP actor at `/app/actor.mjs` (listens on `ARMADA_ACTOR_PORT`, serves `GET /health`, `POST /events`, `POST /drain`, and stores markers exclusively under `ARMADA_STATE_DIR` — `DurableActorDriver` ignores actor stdout, so pass/fail is observed via event `acked`/`failed` status):

```js
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.env.ARMADA_ACTOR_PORT);
const stateDir = process.env.ARMADA_STATE_DIR;
const imageId = readFileSync(process.env.CANARY_IMAGE_FILE || "/app/image-id", "utf8").trim();
const readTrim = (name) => readFileSync(join(stateDir, name), "utf8").trim();
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, imageId });
  if (req.method === "POST" && req.url === "/drain") {
    send(res, 200, { drained: true });
    return server.close(() => process.exit(0));
  }
  if (req.method !== "POST" || req.url !== "/events") return send(res, 404, { error: "not_found" });
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    try {
      const { type, payload = {} } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const { nonce } = payload;
      if (typeof nonce !== "string" || !nonce) return send(res, 400, { error: "missing_nonce" });
      if (type === "init-A") {
        if (imageId !== payload.expectedImage) return send(res, 409, { error: "image_mismatch" });
        writeFileSync(join(stateDir, "init-a.txt"), `${nonce}:${imageId}\n`, { flag: "wx" });
        return send(res, 200, { ok: true, imageId });
      }
      if (type === "wake-B") {
        if (imageId !== payload.expectedImage || imageId === payload.priorImage)
          return send(res, 409, { error: "image_mismatch" });
        if (readTrim("init-a.txt") !== `${nonce}:${payload.priorImage}`)
          return send(res, 409, { error: "init_a_mismatch" });
        writeFileSync(join(stateDir, "wake-b.txt"), `${nonce}:${imageId}\n`, { flag: "wx" });
        return send(res, 200, { ok: true, imageId });
      }
      if (type === "rollback-A") {
        if (imageId !== payload.expectedImage || imageId === payload.secondImage)
          return send(res, 409, { error: "image_mismatch" });
        if (readTrim("init-a.txt") !== `${nonce}:${payload.expectedImage}`)
          return send(res, 409, { error: "init_a_mismatch" });
        if (readTrim("wake-b.txt") !== `${nonce}:${payload.secondImage}`)
          return send(res, 409, { error: "wake_b_mismatch" });
        return send(res, 200, { ok: true, imageId });
      }
      return send(res, 400, { error: "unknown_event_type" });
    } catch (err) {
      return send(res, 500, { error: err?.code || "event_failed" });
    }
  });
});
server.listen(port, "127.0.0.1");
```

1. **Create a disposable synthetic actor pinned to image A and capture initial generation `G0`** (for golden-backed actors pass `--golden-id "$GOLDEN_A"` instead of `--template-id`/`--template-revision`):
   ```sh
   RUN_NONCE="canary-$(date +%s)-$$"
   AGENT_ID=$(armada durable create \
     --external-ref "synthetic-image-$RUN_NONCE" \
     --provider modal --template-id "$TEMPLATE_ID" --template-revision 1 \
     --entrypoint /usr/bin/node --entrypoint-arg /app/actor.mjs \
     --idle-timeout-seconds 15 --org "$ORG_ID" --json | jq -r .id)
   G0=$(armada durable get "$AGENT_ID" --org "$ORG_ID" --json | jq -r .generation)
   ```
2. **Send `init-A`, verify `acked` via idempotent same-key replay, wait for `generation > G0` and `sleeping`, capture `G1`**:
   ```sh
   KEY_A="init-a-${RUN_NONCE}"
   PAYLOAD_A="{\"nonce\":\"$RUN_NONCE\",\"expectedImage\":\"image-A\"}"
   # Send once, then replay the exact same command until status == "acked" (fail immediately on "failed"):
   armada durable send "$AGENT_ID" --type init-A --payload "$PAYLOAD_A" --idempotency-key "$KEY_A" --org "$ORG_ID" --json
   # Poll `get` until status=="sleeping", activeSandboxId==null, and generation > G0:
   G1=$(armada durable get "$AGENT_ID" --org "$ORG_ID" --json | jq -r .generation)
   ```
3. **Verify stale-observation rejection (`G0`), then repin A → B using `G1`**:
   ```sh
   # Stale prior generation G0 must fail with conflict (exit 1) without mutating the actor:
   armada durable image "$AGENT_ID" --template-revision 2 --expected-generation "$G0" --org "$ORG_ID" --json
   # Valid CAS repin A -> B (or --golden "$GOLDEN_B" for golden-backed actors):
   armada durable image "$AGENT_ID" --template-revision 2 --expected-generation "$G1" --org "$ORG_ID" --json
   ```
   Confirm `templateRevision` is `2` (`goldenId` is `$GOLDEN_B`) and `id`, `generation` (`G1`), and `status` are preserved.
4. **Send `wake-B`, verify `acked` via same-key replay, wait for `generation > G1` and `sleeping`, capture `G2`**:
   ```sh
   KEY_B="wake-b-${RUN_NONCE}"
   PAYLOAD_B="{\"nonce\":\"$RUN_NONCE\",\"expectedImage\":\"image-B\",\"priorImage\":\"image-A\"}"
   # Replay exact same command until status == "acked" (fails if init-a.txt is missing/wrong or image != image-B):
   armada durable send "$AGENT_ID" --type wake-B --payload "$PAYLOAD_B" --idempotency-key "$KEY_B" --org "$ORG_ID" --json
   # Poll `get` until status=="sleeping" (or "error" after failed startup), activeSandboxId==null, and generation > G1:
   G2=$(armada durable get "$AGENT_ID" --org "$ORG_ID" --json | jq -r .generation)
   ```
   Every wake increments `generation`, so always capture `G2` (`> G1`) before swapping source and target for rollback.
5. **Roll back B → A using `G2`, send `rollback-A`, verify `acked` via same-key replay, wait for `generation > G2`**:
   ```sh
   # Swap target back to A using fresh G2 (on REST/SDK, swap expected and target with expectedGeneration: G2):
   armada durable image "$AGENT_ID" --template-revision 1 --expected-generation "$G2" --org "$ORG_ID" --json
   KEY_RB="rollback-a-${RUN_NONCE}"
   PAYLOAD_RB="{\"nonce\":\"$RUN_NONCE\",\"expectedImage\":\"image-A\",\"secondImage\":\"image-B\"}"
   # Replay exact same command until status == "acked" (requires BOTH init-a.txt and wake-b.txt + image-A identity):
   armada durable send "$AGENT_ID" --type rollback-A --payload "$PAYLOAD_RB" --idempotency-key "$KEY_RB" --org "$ORG_ID" --json
   # Poll `get` until status=="sleeping", activeSandboxId==null, and generation > G2:
   G3=$(armada durable get "$AGENT_ID" --org "$ORG_ID" --json | jq -r .generation)
   ```
6. **Clean up the disposable actor**:
   ```sh
   armada durable archive "$AGENT_ID" --yes --org "$ORG_ID" --json
   ```

## Handle errors

Ordinary control errors use `{"error":{"code":"…","message":"…"}}`. Branch on the
code. Handle 400 `invalid` for request correction, 413 `invalid` for a request
body over the size limit, 401 `unauthorized` for
authentication, 403 `forbidden` for permission, and 404 `not_found` for a
missing or inaccessible sandbox. A 409 `conflict` or `sandbox_not_ready`
requires checking the current state or request before retrying. During runtime
startup or shutdown, `exec`, `steer` and `interrupt` return 409 `conflict`
before dispatch. Wait for the sandbox to be ready or running before sending
commands. A 409
`sandbox_terminal` means the sandbox cannot take that control in its current
state, and the message says why. An expired, failed or deleted sandbox is
final. A stopped Boat or Modal sandbox with retained work resumes on a send,
after which steer, exec and interrupt work again. A stopped Docker sandbox
needs `sandbox/resume` first. A 409 `credential_binding_required` means the sandbox owner must
bind a model account before a control can succeed. A 409 `account_low_quota`
means the selected model account has 10% or less quota remaining on an active
window; choose another account, wait for reset, or retry launch with
`"force": true`. A 422 `borrowed_credit_unsupported` calls for selecting your own model account
or an organization account. It is distinct from 422 `credential_refused`. Docker launches report
request errors as 400 `invalid_request`. A 503
`outcome_unknown` requires inspecting or replaying the existing operation
with the same identity.

Viewer grant errors use `{"error":"viewer_access_denied"}`. Forwarded viewer
calls can return ordinary control errors. Webhooks management and output routes
also use string-valued `error` bodies. See the [error-code catalogue](../api-error-codes.md)
for control mappings by route.

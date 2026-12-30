# TypeScript SDK

`@the-vibe-company/armada-sdk` (`npm install @the-vibe-company/armada-sdk`) is a small fetch-based client for the Armada `/api/v1` API. It runs in Bun, Node.js 20.3+ and browsers with Web Crypto. Its source is the private workspace package `packages/sdk` (`@armada/sdk`), which uses the browser-safe core operation contract. Releases bundle it with that core code into a dependency-free ES module and self-contained declarations (`scripts/npm.ts`), smoke-test the packed tarball in an isolated install (`scripts/npm-smoke.sh`) and publish it with the CLI (`docs/releasing.md`). Keep service tokens on your application's backend, never in public browser bundles.

```ts
import { Armada, ArmadaError, verifyWebhookSignature } from "@the-vibe-company/armada-sdk";

const armada = new Armada({ token: process.env.ARMADA_TOKEN! });
const { sandbox } = await armada.launch({
  provider: "boat", golden: "product-worker", harness: "codex", prompt: "Implement the requested change",
  idempotencyKey: crypto.randomUUID(),
});
const result = await armada.wait({ id: sandbox.id, timeout_seconds: 60 });
const page = await armada.logs({ id: sandbox.id });
await armada.send({ id: sandbox.id, prompt: "Review the change", request_id: crypto.randomUUID() });
await armada.stop({ id: sandbox.id });
```

The client defaults to the Armada dashboard origin. It sends its service token on every request, so `url` must be an `https:` origin. Plain `http:` is accepted only for loopback hosts (`localhost`, `127.0.0.0/8` and `[::1]`), for local servers and test fixtures; any other `http:` origin throws a `TypeError` before a request is made.

`launch` accepts `DockerLaunchInput` with `provider: "docker"`, `harness`, and either `hostId` (with optional `repos`) or `snapshotId` (which selects its host and workspace). Supply an `idempotencyKey` of 16–128 characters and keep it for retries. An optional `externalRef` lets you find the sandbox later. With a service token, omit `org` or set it to the token's organization UUID. Discover Docker availability with `launch/options`. Both cloud and Docker launch inputs (and `launchFromTemplate`) accept optional `force: true` to override the 10% low-quota launch reserve (`ArmadaError` code `account_low_quota`, HTTP 409). Follow-up `send` turns and resumes are never blocked by the low-quota reserve.

Antigravity launches use `harness: "antigravity"`, a compatible `credentialId`, and optionally a model such as `"default"` or a verified Gemini 4 base model ID (for example `"gemini-4-neon"` with optional `reasoningEffort` such as `"high"`). The server admits Antigravity on Modal and Docker. See [Antigravity runtime](runtime/antigravity.md) for account setup.

For a Docker sandbox launched from a snapshot, `client.status({ id })` reports
the recorded `snapshotId` alongside the host and image.
`client.deleteDockerSnapshot({ org, id })` returns an idempotent `{ deleted: true }` receipt for the snapshot UUID. An upgraded host daemon collects the unused image during maintenance.

Read the Armada ID from `result.sandbox.id`. Ordinary Docker launches and Modal golden launches return the minimal `ModalLaunchReceipt` variant of `LaunchResult`, which contains just `sandbox.id` and `sandbox.status`. The launch answers `starting` at admission and can return a later status on replay. Narrow with `"golden" in result` before using the full envelope's fields. In the full envelope, `promptId` and `conversationId` are null when their IDs are unavailable. Read the provider ID from the full envelope's `sandbox.providerSandboxId` or from a later sandbox list response, where it is nullable.

For a pinned Modal template, pass `PinnedModalLaunchInput` to `launch` with
`provider: "modal"`, `runtimeVersion: 1`, `modalTransport: "dialout"`, the template
`id`, its `revision` and `harness`, and an `idempotencyKey`. Keep the key for
identical retries and use `externalRef` to correlate the sandbox. The starting receipt
includes the frozen template manifest at `sandbox.templateManifest`. Read the first
prompt ID from sandbox status or logs after enrolment.

`send` opens or continues the conversation of the sandbox identified by `id`. Launch another sandbox for a separate conversation.

The SDK validates each `SendResult` against the published send response schema. The sandbox `id` must match, ignoring UUID case. If both the input `request_id` and the receipt's `requestId` are present, the receipt must echo the supplied UUID or its lowercase form. The server can generate a request ID when the caller omits it.

| Send example | Result |
| --- | --- |
| Queued | `{ id, promptId, conversationId, status: "queued", requestId }` confirms admission. The turn can still be waiting. |
| Direct | `{ id, promptId, conversationId, status: "running" }` is valid without `requestId`. |
| Incomplete or malformed | `{ ok: true }`, an ID alone, missing prompt or conversation IDs, missing or invalid status, malformed optional fields and truncated JSON all produce `unknown_response`. |
| Wrong turn | A complete receipt for another sandbox or a different supplied request ID produces `unknown_response`. |
| Unreadable body | A connection failure while reading a successful response produces `transport_error` with status `0`. |

`steer` validates the published `SteerResult` for the requested sandbox, ignoring UUID case. Both `in-place` and `restart` delivery require `promptId`, `conversationId` and a `mode` field. The mode can be a string or `null`. A different sandbox, missing field or malformed receipt produces `unknown_response`. An unreadable success produces `transport_error` with status `0`.

For either operation, an unconfirmed success sets `ArmadaError.outcomeUnknown` to `true`. The SDK never retries either mutation automatically. Check sandbox status and logs before deciding whether to replay it.

`send` to a Docker sandbox uses the shared `SendInput`. For Docker, `model` and `reasoning_effort` are refused with `invalid_request` before anything is queued, because a Docker sandbox keeps the model and effort chosen at launch. The prompt is queued durably under `request_id`, a lowercase UUID: supply one to retry uncertain delivery with the same `request_id` and identical input, and use a new one for a new turn. When `request_id` is omitted the server generates one (the receipt's `requestId`), so a retry without it queues the prompt again; a caller-supplied key is required for a safe replay.

An ordered template chooses the first eligible account and model on the same harness. The pinned Modal receipt exposes that model at `sandbox.templateManifest.account.model`. The original default stays in `definition.model`. Replaying an identical launch request retains the original choice. Omit the `modelAccount` override on ordered templates. Their percentage thresholds and API budgets still apply when `force` is set.

Every request body is limited to 128 KiB of serialized JSON: a larger body fails with code `invalid`, HTTP 413 and `outcomeUnknown: false` before anything is dispatched. `launchFromTemplate` is limited to 64 KiB, and the server refuses a larger template body with code `invalid` and HTTP 400, also before anything is dispatched. This bounds a `send` prompt below Docker's own 256 KiB admission limit, so over REST the body limit is the effective prompt limit. Each OpenAPI operation publishes its limit in `requestBody.x-max-body-bytes` and the server's refusal status in `requestBody.x-oversized-body-status`. Golden (Boat and Modal) sandboxes take `SendInput`, whose optional `model` and `reasoning_effort` override one turn.

`launchFromTemplate` accepts the server's `org`, template `id`, optional `revision`, and durable `requestKey`, plus supported prompt/resource overrides. Retain the original key and identical input after uncertain delivery. The result is a receipt with a `requestId` and `state` (`succeeded`, `failed` with a `reason`, or still in progress) or, when golden admission refuses the launch before any request is recorded, a refusal: HTTP 200, `state: "failed"`, a golden `reason` and `message`, and no `requestId`. Nothing was launched in that case. Check `"requestId" in result` before using the receipt. Ordinary launches also support a durable `idempotencyKey` when enabled by the server. Native send operations do not guarantee deduplication even when given a `request_id`.

All methods accept a final `{ signal, timeoutMs }` request option. A per-call
`timeoutMs` wins. Otherwise the client timeout applies, with three exceptions.

- `wait` allows at least the requested wait plus 30 seconds.
- `exec` allows at least five minutes and at least the command timeout plus 45 seconds. The runtime has 30 seconds to return the result and the client allows another 15 seconds for transport. The SDK and CLI send exec UUIDs in lowercase. A previously recorded command with different casing blocks a new admission.
- `work.save` allows at least 30 seconds.

With no timeout configured, these three methods use their minimums. Other
methods default to five minutes. `wait` performs one bounded server wait and
returns `timedOut`. Call it again when necessary. Logs return one page by
default. Pass `cursor` into the next call. The request timeout bounds `follow`.

`ArmadaError` exposes a typed `code`, HTTP `status`, optional original `serverCode`, `outcomeUnknown`, and `retryAfterSeconds` when the server asked for a delay. Recognized server codes come from the operation contract and shared API failures. Codes with a dedicated help message use the core’s safe text. Unknown codes are preserved separately; untrusted server messages and details never enter errors. A transport failure (including a connection that fails or times out while a successful response body is being read) is `transport_error`; a successful JSON endpoint response that is not a JSON object is `unknown_response`. A transport failure or server failure during a mutation can mean the operation was accepted: inspect status/receipts before retrying.

The optional `ArmadaError.requestId` is a string for tracing a single HTTP request with support. It comes only from a single lowercase UUID in the response's `X-Request-Id` header. A missing or malformed header leaves it undefined. Keep the original `request_id` for send or runtime steer separately for replay. Never substitute the HTTP correlation ID for it.

New API work can be refused with `budget_exhausted` when either the account or template limit has been reached, `budget_unavailable` for an invalid budget period or `pricing_unknown` when model pricing or recorded usage is incomplete. These are definite admission refusals (HTTP 409). Review the budget in the dashboard or select an eligible subscription.

`FailureCode` includes `borrowed_credit_unsupported` (HTTP 422). If a launch returns this code, select your own model account or an organization account. Reconnecting a credential only addresses a separate `credential_refused` error.

For individual JSON requests, automatic retries default to zero. Set `readRetries` (maximum 3) to replay only read-only status, wait, logs, list, outputs, work archive reads and durable agent reads after HTTP 429/502/503/504. For these requests, the client performs no retries when the server asks for a delay (a `Retry-After` header, or `retryAfterSeconds` in the failure body such as a provider rate limit). The caller owns delayed scheduling: wait at least `error.retryAfterSeconds` before trying again. A draining server refuses with HTTP 503 before dispatching anything: that error has code `unavailable` and `outcomeUnknown: false`, so a mutation can be sent again after the delay. These requests never retry transport failures or mutations automatically. A request's timeout and abort signal cover all attempts.

`list({ status, idPrefix, externalRef, page, limit })` returns a page of sandbox metadata and a `nextPage` when more results are available. For a short sandbox ID, pass `idPrefix` with canonical UUID hyphens and `limit: 2`. Only use a match when `total` is 1. The filter ignores case and preserves organization and visibility rules. Use `steer({ id, text, request_id })` and `interrupt({ id, request_id })` on the current turn. Use `exec({ id, command, cwd, timeout_seconds, request_id })` to run a command. Inspect its `exitCode`, `timedOut` and `truncated` fields. For runtime operations, keep the same request ID and input if replaying an uncertain result.

On your backend, construct an `Armada` client with the direct Armada server origin in `url` to mint a short-lived sandbox viewer token with `createViewerToken({ id })`. For Armada Cloud, the direct origin is listed in the [onboarding guide](dave-onboarding.md). See [sandbox viewers](api/sandbox-viewer.md) for authorization requirements.

`outputs.list({ id })` lists the stored snapshot of the sandbox's declared outputs directory. `outputs.get({ id, name })` returns a streaming Fetch `Response`. Read its `body` for large files or call `arrayBuffer()` to buffer the bytes. Optional `range` and `ifRange` fields support HTTP range requests. Inspect the response's status, `ETag` and `Content-Range` headers. An unsatisfiable range returns a response with status 416 and the current file size in `Content-Range`. Request cancellation and deadlines apply while streaming. Failures after the response arrives surface when reading the body. See [sandbox outputs](sandbox-outputs.md).

### Save and recover work

After a Docker turn settles, the owner can call `work.save` with
`SaveWorkInput`. This asks the enrolled runtime to preserve declared
repositories while it is idle. No model or stop is requested. The SDK
allows at least 30 seconds unless the caller sets a per-call timeout.
A `SaveWorkResult` with status `saved` confirms replacement of the previous
Docker archive. Keep the receipt. A `clean` result keeps the previous copy.

```ts
const turn = await armada.wait({ id, timeout_seconds: 60 });
if (
  turn.id === id && turn.timedOut === false && turn.settled === true &&
  (turn.status === "ready" || turn.status === "running")
) {
  const receipt = await armada.work.save({ id });
  if (receipt.status === "saved") {
    // Keep the receipt in your own durable store for later verification.
    await storeReceipt(id, receipt);
  }
}
```

The owner or an organization admin can use
`armada.work.get({ id, recovery_id: receipt.recovery_id })` even after the
Docker host goes offline. Omit `recovery_id` for the latest copy. Unknown
input fields are rejected so a misspelled ID cannot select the latest copy. The input
is `RecoverWorkInput`. The `archive` field of `RecoverWorkResult` contains a
private base64 tar or null. Verify the decoded byte count and SHA-256 against
the receipt. On an uncertain save, inspect the latest copy before deciding
whether to save again. Never log the body or extract it automatically.
See [work preservation](work-preservation.md) for limits and retention.

### Webhooks

Verify outbound webhook signatures against the exact raw request body before parsing JSON:

```ts
const valid = await verifyWebhookSignature({
  secret: endpointSecret,
  body: await request.text(),
  headers: request.headers,
});
```

The verifier implements the server's `v1=HMAC-SHA256(secret, timestamp.id.body)` signature with Web Crypto and defaults to a five-minute timestamp tolerance. Store `Armada-Webhook-Id` values durably and reject duplicate deliveries to prevent replay within that window. `now` (milliseconds) and `toleranceSeconds` are configurable for deterministic verification and clock policy. Delivery retries may legitimately repeat the same ID.

The checked-in [OpenAPI 3.1 description](../packages/mcp-server/openapi.json) projects public and agent operations from `@armada/core/contract`, including launch discovery (`launch/options`, `golden/list`). Operations marked `x-armada-direct-server` use the server origin directly. The dashboard proxy test checks that distinction and requires a reason for each forwarded route outside the description. Administrative routes and some provider extensions are documented separately.

`sandbox/send` publishes the shared send input and a Docker variant that adds the rules from `packages/mcp-server/src/docker-send-request-schema.ts`. The server selects the variant based on the sandbox’s provider. `sandbox/launch` publishes golden and explicit runtime variants, plus Docker host and snapshot variants that require an idempotency key. The HTTP launch receipt contains `sandbox.id`. Template launch returns a receipt with `requestId` or a pre-admission refusal. REST `launch/options` and MCP `launch_options` share the launch catalog response schema from `@armada/core/contract`.

`Armada.logs({ id })` pages sandbox history by ID. Status and wait report pending prompt admission as `prompt.state: "queued"`. The SDK types request bodies and responses from the operation schemas. In particular, `logs.settled` is optional.

Run `bun scripts/generate-openapi.ts` after contract changes. The generator reads the operation schemas and uses the HTTP field names for launch and logs. The drift test compares the checked-in artifact with the generated document.

### Durable agents

Use `client.durableAgents` on an `Armada` (also exported as `ArmadaClient`) configured with
the [direct Armada server origin](dave-onboarding.md). All methods accept an optional
`org` selector and the standard request options. For a scoped token, omit `org` or use
its organization UUID.

For Docker, follow the [counter quickstart](durable-docker-quickstart.md) or
[create a Docker template](api/README.md#docker-templates-for-durable-agents).
This example assumes revisions 1 and 2 each pin a ready snapshot on the same
trusted installation with an actor in the `triage` repository directory.
The [coordinator smoke](../scripts/durable-docker-smoke/README.md) uses test images.

```ts
const { id } = await client.durableAgents.create({
  externalRef: "triage",
  provider: "docker",
  templateId,
  templateRevision: 1,
  entrypoint: ["node", "/home/user/triage/actor.mjs"],
});
const { agents } = await client.durableAgents.list();
const agent = await client.durableAgents.get({ id });
const upgraded = await client.durableAgents.updateImage({
  id,
  expectedGeneration: agent.generation,
  expected: { templateId, templateRevision: 1 },
  target: { templateId, templateRevision: 2 },
});
const event = await client.durableAgents.send({
  id, type: "triage.requested", payload: { ticket: 123 }, idempotencyKey: savedEventKey,
});
```

`CreateDurableAgentRequest` accepts a launch template UUID (`templateId`, optionally pinned
with `templateRevision`) for Docker and Modal. Only Modal also accepts `goldenId`.
Docker receipts always include a pinned revision and `goldenId: null`. Lists can contain both
providers. An old daemon without volume support returns `400 invalid` and disabled placement
returns `503 unavailable`. The host operator can read state and runtime secrets.
Keep credentials out of snapshots and the entrypoint, which takes an executable and its arguments. The server
defaults to `/var/lib/armada-state` and a 45-second idle timeout. Optional
`allowedChildTemplates` lists permitted child template UUIDs. After an uncertain create,
check the list for the agent's external reference before submitting again.

Set `orgSubscriptionAccess: true` to make active organization model accounts available at wake.
`modelAccountIds` can select up to eight accounts in priority order, including when automatic
access is off. The first active account per kind supplies that kind's credentials. Agent owners
and organization admins can change either field with `updateAccounts({ id, orgSubscriptionAccess, modelAccountIds })`.
Omitted fields keep their saved values. Changes take effect on the next wake.

`updateImage({ id, org, expectedGeneration, expected, target, allowDefinitionChange })` moves a sleeping (or failed)
detached, idle agent to another explicit revision of the same template
(`{ templateId, templateRevision }`) or another snapshot (`{ goldenId }`) for golden-backed
agents, returning the updated `UpdateDurableAgentImageResponse`. It is **owner-only**
(non-owner organization admins receive 403 `forbidden`) and uses compare-and-set on both
`expectedGeneration` and `expected`. The target snapshot must be active, visible to the owner,
ready, and on the original Docker host installation or in the same Modal workspace, app and environment.
Template updates must also keep all non-snapshot revision fields unchanged unless
`allowDefinitionChange: true`, which accepts a revision whose `secrets`, `variables`, `model` or
`reasoningEffort` differ (the owner must be able to use the target's secrets and variables; other
changed fields are refused by name, see the API reference). Status, volume,
identity, generation, accounts, events and alarms are preserved with no provider call, and the
next wake boots the new image with the same state volume. Replaying when the agent already
matches `target` at `expectedGeneration` returns 200 idempotently; rollback swaps `expected`
and `target` (including from `error` after a failed start). Errors use `ArmadaError` codes
`invalid` (400), `forbidden` (403), `not_found` (404) and `conflict` (409, awake/busy or stale
CAS).

`send` queues a JSON value and returns an event ID and delivery status. Save the 16–128
character idempotency key before sending and reuse it with the same agent, organization
and event body after uncertain delivery. `archive({ id })` returns an archived receipt and
schedules permanent removal of the state volume. Owners and organization admins can send
events and archive agents. Keep the original Docker installation online for cleanup.
If initialized state disappears, the wake fails. Changing revisions cannot restore it.

### Stream sandbox events

Pass a sandbox UUID to `client.events.stream({ sandbox, cursor }, { signal })`. Bearer SSE proxying is supported on both the default dashboard origin and the direct Armada server URL.
Pass `cursor: "tail"` to start at the live frontier without replaying history, or omit `cursor` to replay retained history.
The async iterator reconnects after a disconnect and resumes after the last yielded ID. Keep IDs as strings and save the
last processed ID if you need to resume in a new process. Call `abort()` on the signal's controller to stop following.
Request timeouts apply to each connection.

`SandboxEvent` distinguishes transition events (with optional `status` and `statusReason`) from runtime events (with
optional inline decrypted `event` payload for public events). Use `reduceSandboxEvent(state, event)` to retain the latest
event of each kind and the cursor for a single sandbox.

Steer receipts use `in-place` for delivery into the active turn and `restart` for a replacement turn in the same conversation.

# Armada runtime

The shared runtime owns harness commands, journal events and private model
configuration. Codex uses app-server; Claude uses the Agent SDK;
[OpenCode](runtime/opencode-modal.md) uses ACP v1 on Modal, Docker hosts and
the shared Boat runtime. The enrolled dial-out path selects the admitted
Claude Code, Codex or OpenCode harness. [Boat runtime](boat-runtime-first-prompt.md) is
experimental and default off; [Docker placement](docker-host-daemon.md) supports normal host-bound launches
and retained lifecycle controls behind its server opt-ins. Modal uses SDK exec to bootstrap the enrolled dial-out runtime.
Neither a successful build nor a synthetic protocol check proves real-provider
lifecycle acceptance.

Enrolment returns `relayDisabled: true` for sandboxes restricted by application
secrets. The runtime skips the terminal and port-forwarding WebSocket for that
session. The command channel still runs. The relay hub independently checks
access on every upgrade and revokes existing connections if access changes.
If an authenticated runtime still attempts a forbidden relay, the hub closes
the socket immediately with code 4403 without registering a relay or accepting
traffic. This stops retries even for runtimes enrolled before the restriction.

## Build and publish

Use installed workspace dependencies and pinned Bun 1.4.2 on Linux x64/arm64:

```sh
bun packages/agent-runtime/build-compiled.ts
```

`packages/agent-runtime/dist/compiled/` contains the glibc runtime, manifest and
selected Codex archive. The manifest pins versions, architecture, byte counts,
SHA256 and the harness's complete regular-file inventory, including executable
bits. Codex resources retain their native layout. Credentials are never embedded.
The separate `build.ts` path builds the bundle used by release validation.

The normal server Docker build runs `scripts/publish-runtime-artifacts.ts` and
publishes only x64 plus pinned harness/OpenCode bytes. The requestable architecture
list lives in `packages/agent-runtime/src/publication.ts`: current Boat snapshots,
Modal apps and verified Docker hosts are x64. Launch policy composition rejects
unpublished architectures before allocation. Standalone arm64 builds remain
available for development, not server publication; native ABI validation is separate. Public
files are digest-named, read-only, and contain no configuration or credentials:

- `ARMADA_RUNTIME_ARTIFACT_DIR` defaults to `/opt/armada/runtime-artifacts`;
  an explicit empty value disables publication routes.
- Matching manifests are `/opt/armada/runtime-manifests/x64.json`.
- Public immutable `GET`/`HEAD /api/runtime/artifacts/<sha256>` serves those bytes.

Always select a manifest from the same deployed build. After deployment, HEAD
**and** GET each `runtime`, `harnesses.*.archive` and `opencode` descriptor:
require HTTP 200, exact Content-Length and matching SHA256. Do not add a manual
publication step to the normal image deployment.

## Installation and private startup

`armada-runtime install-artifact` reads non-secret metadata on stdin:

```json
{"serverUrl":"https://armada.example","cacheDir":"/private/absolute/cache","artifact":{"sha256":"<64 lowercase hex characters>","bytes":82273760}}
```

It returns a JSON path receipt without executing or replacing the running binary.
The cache must be private. Warm hits require size **and** digest; downloads use
fixed-origin HTTPS without credentials or redirects, a two-minute deadline and
512 MiB ceiling. Verification and atomic rename prevent partial executables.
Corrupt entries are repaired; interrupted downloads leave no published partial.

`install-harness` similarly reads `{serverUrl,cacheDir,harness:"codex",manifest}`.
It verifies target Linux/architecture and every extracted file's path, mode,
size and digest, rejecting links, extras and incomplete archives. Limits are
512 MiB per artifact/file, 2 GiB selected files and 4,096 files. Cold extraction
materializes selected files in memory. A fully verified extracted cache needs
neither HTTP nor a retained archive. Install/update only at start/resume while
old native work is quiescent, never during a live turn.

Before HTTP, enrolled harness and OpenCode preparation look for
`/opt/armada/artifact-cache/<sha256>` (#2562). That path is only a content
address: links and special files are ignored, and a copy is used only with the
exact manifest size and SHA256, then extracted with the same file-inventory
checks into the private per-sandbox cache. Anything else falls back to the
normal download. Docker hosts mount their verified cache there read-only (see
[Docker hosts](docker-host-daemon.md#shared-verified-artifact-cache-2562)).
Enrolled Modal allocations mount the `armada-runtime-artifacts` Volume at that
path read-only when the Volume exists in the bound Modal environment. The Modal
bootstrap also checks that path for the runtime executable and verifies size
and SHA256 before publishing it to the private cache. Provider-run Modal and
Boat do not mount the Volume.

After the HTTP listener starts, the server uses the registered Modal App
credentials to warm the Volume in each bound environment in the background. Enrolled launches and resumes
also request warming for new bindings and failed startup seeds. A launch
that races warming can use the existing verified HTTP installer. The seeder
verifies existing entries and writes only missing or invalid manifest digests, verifies uploaded
bytes by SHA-256 and size, and preserves digests from other deployments. The
server image includes the Modal Python SDK used for Volume uploads. The Modal
credentials need permission to create and write the Volume. Server health
checks run independently of Volume warming.

The trusted launcher holds exclusive launch/lifecycle ownership and supplies
only `{serverUrl,enrolmentToken}` to `armada-runtime dialout` on private stdin.
No ticket file, argv/environment secret or public runtime port is needed.
The single-use five-minute ticket exchanges at `/api/runtime/enrol`; a lost
exchange response requires a new **trusted** issuance after lifecycle
reconciliation, not automatic re-enrolment. Configuration is AES-GCM sealed with
`ARMADA_ENCRYPTION_KEY` while pending, cleared on exchange; tokens are hashes.
No user-JWT grants expose those rows.

Every fresh process, including resume, enrols again even with warm caches.
The response identifies sandbox, immutable epoch, runtime token and private
configuration. The server supplies `selectedHarness`, its matching artifact configuration and
private root. Before journal/driver construction the process installs/verifies
the selected CLI, ignoring image CLI paths. Only the selected driver receives its
credentials and executable configuration. Commands naming another harness refuse.
Dial-out exec supports bounded synchronous commands; detached exec refuses rather
than promising an independent process lifetime.

`runtime-startup.ts` coordinates issuance, bounded host bootstrap and health.
After bootstrap the readiness budget defaults to 90 seconds (maximum 120).
Health must match the issued epoch **and** lifecycle generation; final authority
is rechecked before publishing ready. Bootstrap success alone means only spawned
process/stdin handoff, not enrolment or readiness. The lifecycle owner must fence
late work, mark failure and stop a failed allocation. It must not reissue a ticket,
retry a detached bootstrap or fall back to Boat's native agent on uncertainty.

## Dial-out authority and command reconciliation

Private requests use Bearer runtime token plus `X-Armada-Runtime-Epoch`, never
query credentials, cookies or ambient browser authority. Admission checks current
membership, owner, active unexpired persisted sandbox and epoch. Stop, failure,
replacement, deletion or membership loss revokes authority; re-adding membership
or resetting ready cannot revive it. Docker also requires its current immutable
host/installation and issuer fence. Short transactions lock memberships before
credential/host/sandbox/epoch work; no network call belongs inside those fences.

- `/api/runtime/channel`: WSS ready/ping/pong, 20-second heartbeat, eight-second
  connect/ready deadline and 30-second inactivity limit. Commands are at most
  1 MiB; client dispatch is serial, bounded to 16 queued commands. The server
  sends at most one unacknowledged command per connection. A command wake
  triggers immediate delivery. To recover missed wakes within short read
  deadlines, the shared heartbeat checks pending IDs every two seconds in
  groups of up to 256 connections. It reauthorizes each delivery against the
  durable mailbox, including the enrollment epoch and read expiry. Invalid/overfull
  frames or disconnect move that process to HTTPS, keeping its epoch and IDs.
  It polls until a redial after 5 s × 2^n (capped at 5 min, half of it random;
  a pong resets n), then dials again. One transport at a time: the socket is
  drained before polling, and polling stops between requests only after the
  last result is acknowledged; an idle long poll is cut at the redial. Revocation closes 4401/4403 and tears down native work;
  transient drain uses 1012, not a new enrolment.
- `/api/runtime/poll`: `{epoch}` returns `{epoch,command}`. Empty polls hold up
  to 20 seconds without holding SQL locks; the client deadline is 25 seconds.
  HTTPS also validates `/api/runtime/session` every 20 seconds, independently
  of blocked native work.
- `/api/runtime/results`: `{epoch,requestId,status,body}` commits before ACK
  `{epoch,requestId}`. Lost ACKs retry before another poll. First results are
  immutable; old epochs cannot commit. Result envelopes are bounded at 2 MiB.

The encrypted durable mailbox redelivers original request IDs; it does not
promise exactly-once execution. IDs are unique per logical sandbox across epochs.
Retry only identical serialized input in the same epoch. Changed input or
cross-epoch reuse conflicts. Runner's local receipt/fence protects native side
effects, but a crash can still yield `request_outcome_unknown`. A request refused
before any side effect (validation, admission, a closed turn) is stored as a
definite `409` and replays that same refusal for the identical ID.

Trusted `call` waits at most 120 seconds for command admission/result, **not**
turn completion. Abort/deadline ends the wait, not durable work;
`runtime_command_pending` requires reconciliation with the same ID. Never mint
another ID to retry uncertain side effects. New epochs do not adopt unfinished
old commands; active-owner readback labels them superseded. Validated health is
`{runtime:"armada",epoch}`; selection/health alone is not inference proof.

## Journal, history and subscription state

`/api/runtime/events` accepts at most 1 MiB/1,000 events, checking authenticated
sandbox/generation and common AgentEvent shapes. One persistent journal producer
sequence survives all epochs. Never reset an existing sandbox to an empty journal
or guess an offset; snapshot forks must begin with empty history.

Only a contiguous prefix commits. Identical replay after a lost ACK is safe;
conflicting replay rolls back. ACK follows encrypted archive **and** applicable
usage projection commit. Known harness counts remain known, missing values null;
private account/quota data is not usage. No age-pruning worker is implied.

Authorized archive reads work while stopped without compute. Pages identify
`source:"armada-runtime"` and use sandbox-bound `ar1_…` raw-sequence cursors,
including backward/coalesced/byte-bounded views. Native/foreign cursors refuse.
Filtering after bounding can produce an empty advancing page. Existing scoped
visibility and private-event filtering apply, with authorization rechecked after
decryption. Corruption returns fixed diagnostics, never ciphertext/raw errors.

Server-owned Codex subscriptions use `/api/runtime/model-access` to obtain
access-only token/account/plan/revision. No refresh token or stable guest capability
is exported. The broker owns refresh and encrypted state; authority is checked
again after network I/O. Clients register access tokens for redaction before
child delivery; 401/403 fences work, transient 503 does not revoke the epoch.
Legacy exclusive native holders alone may publish `nativeAuth` via events using
existing identity/CAS semantics. Such publication is not a checkpoint or host
stop proof; auth never enters the journal archive or usage.

## Validation

For coordinator-only on-demand Boat inference/continuity verification, consult
the [Boat lifecycle reference](boat-runtime-first-prompt.md#staging-acceptance);
do not add it to staging acceptance. Measure at least five matched native/runtime
cold, cached and resume launches, same snapshot/region/model/prompt: report artifact
bytes, install/readiness, launch-to-ready and first-event median/range. Installer
or bare-binary timings are not Boat baselines. A >20% regression needs an owner
decision; no synthetic check establishes production acceptance.

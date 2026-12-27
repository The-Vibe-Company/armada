# Docker hosts and placement

Docker hosts support normal dashboard/API/CLI launch, follow-up and retained
stop/resume, host-local snapshot builds and [durable agents](#durable-agents-on-one-installation). See the
[user quickstart](own-machine-quickstart.md) for the current path.
Machine lifecycle is the dial-out host daemon; enrolment, health, prompt and
journal use the existing Armada runtime channel. No inbound host port, Docker
socket in the sandbox, agent host API, fabricated cloud snapshot or Boat
compatibility ID is needed. Boat and Modal are unchanged.

This reference also retains historical plain-image preview procedures. Their
Codex-only, no-snapshot and no-resume limits describe that preview slice, not
the current normal launch path. Use server launch discovery for enabled harnesses;
later sections describe normal follow-up, snapshots and capacity.
These procedures do not assert deployed acceptance. Workers do not receive host
SSH/staging credentials, deploy or apply migrations.

## Staging prerequisites (coordinator only)

Deploy the merged revision through the normal process, with its existing migrations
(including the already merged Docker schema/mailbox/bound-job and runtime fences).
The normal server Docker build
already publishes the compiled runtime, Codex archive and manifests. Set explicitly:

```text
ARMADA_DOCKER_HOSTS=1
ARMADA_DOCKER_PLACEMENT=1
ARMADA_DOCKER_RUNTIME_MANIFEST=/opt/armada/runtime-manifests/x64.json
```

The coordinator reference host uses Linux x64 and Docker 29/runc. The manifest must be
from the **same deployed server build** as `/api/runtime/artifacts/<digest>`.
Other supported installations may choose the arm64 manifest on an arm64 host;
there is no scheduler/automatic architecture detection. Manifest/origin/architecture
are server deployment inputs, not request fields. The image must match that ABI and contain working HTTPS CA roots.
The smoke checks the [official sandbox image](official-sandbox-image.md) pinned by the deployed server. Set `DOCKER_IMAGE` to its full immutable image reference.
The server needs its normal encryption key and model-account configuration.
Use an org-admin Armada bearer and an active Codex-compatible account ID/version
that bearer can use (user-owned or this org's). API key/custom endpoint and the
existing Codex subscription broker are reused; no provider credential is a model key.

Defaults pending later owner decisions: host credential has no expiry and is
revocable; default sandbox TTL is the existing four hours; no disk quota. Ordinary
owner-trusted Docker only. Each sandbox has one conversation.
Send follow-up prompts through `sandbox/send` and reuse the same request UUID and
input when reconciling uncertain delivery.
Wait for the previous turn's acknowledged finished event before sending a follow-up.
Unresolved RPC admission blocks new requests; the runtime owns busy-turn refusal.

## Dashboard availability

The dashboard contains a Hosts page, admin add/revoke dialogs and a launch form
for an online host: supported agent, usable account, model/effort and optional
task. Armada chooses the image; users never type or choose a base image.
It acts as the signed-in viewer through server-side control calls;
registration tickets are shown once, never stored/logged. Launch keeps a stable
request key for identical choices after an unanswered request, rather than
allocating again blindly.

With `ARMADA_DOCKER_HOSTS=1`, the server now supplies bearer-only
`POST /api/v1/docker/hosts/list` with `{org}` for current members. The dashboard
uses that same signed-in user's bearer from server actions, without forwarding
browser Origin or using a Supabase service key. Without the opt-in the routes/page
remain absent. Admin register/revoke stay admin-only and registration tickets
are shown once, never stored/logged.

The list returns `placement` and safe `hosts` metadata: id, name (currently null),
state, createdAt, lastSeenAt, revokedAt and retained non-deleted sandbox count.
Pending means unregistered; online requires current registration/issuer membership
and a heartbeat within 60 seconds; otherwise offline, with revoked taking priority.
A host inside an active uninstall drain is `draining`, not online: it takes no new
launch, snapshot create or rebuild, and a launch from a saved snapshot names the
drain rather than "Snapshot is unavailable". The list, launch dialog, snapshots,
CLI diagnostics name the uninstall to finish or retry rather than reporting a
permission failure. A queued snapshot build interrupted by a drain fails with the
same uninstall reason, not "authorization is no longer valid".
Online is not scheduling eligibility, capacity or runtime readiness. SQL current
membership scopes every list; no credentials, token hashes or installation secrets
are returned and no direct user-JWT host-table grant is added.

`POST /api/v1/launch/options` adds typed `providers` entries with id, enabled,
launchSources, harnesses, capabilities and English unsupportedReasons. These are
installed-feature discovery, not authorization or account health. With all three
staging inputs above and a valid installed runtime manifest, Docker advertises
`capabilities.launch:true` and the host list advertises `placement:true`.
Host-only opt-in retains normal list/status/logs/stop/delete without admitting new
placement. A request field cannot enable placement. Docker launches use a
host-bound source.

## Durable agents on one installation

Start with the [counter quickstart](durable-docker-quickstart.md) or
[create a template with a ready local snapshot](api/README.md#docker-templates-for-durable-agents).
Check `placement: true` and `resources.capacity > running` in `armada host ls --json`.
Both the daemon and the sandbox need trusted HTTPS access to the direct server.
The host template selects the official image when `snapshotId` is omitted.
The entrypoint must exist in the image or run self-contained code. A repository
file lives under `/home/user/<dir>`. The actor needs no native conversation account.

**Trust the machine operator and the actor code.** Anyone controlling Docker
can inspect the process, its environment and the local state volume. Use
reviewed templates, grant only the needed accounts and bind secrets by reference.
The runtime receives the actor token and authorized secrets at enrolment.
Keep credentials out of snapshots, entrypoint arguments, labels, state files
and logs. The public agent receipt omits host pins, volume names and credentials.

The daemon advertises `x-armada-durable-volume: 1` on authenticated polls.
Protocol compatibility alone does not establish support. An older daemon
without this capability receives no durable volume jobs, including deletion.
Agent creation returns `400 invalid` in that case, or `503 unavailable` if
server placement is disabled. Upgrade the existing installation in place.

Before manually downgrading the daemon, pause new wakes, put every active
agent to sleep and wait for its backing sandbox to be removed. Let the current
daemon finish any outstanding cleanup or archive. An older daemon cannot
enforce expiry for a container with both HOME and an agent volume. Keep the
registration and state file intact. Upgrade in place before waking, archiving
or otherwise managing agents, including before uninstalling their host.

Each wake gets a disposable sandbox and home directory. A separate local
volume belongs to the installation, host and agent. The daemon checks ownership
and mounts it with `volume-nocopy` for UID/GID 1000 at `ARMADA_STATE_DIR`
(default `/var/lib/armada-state`). Never mount over system paths or HOME.
Only one backing sandbox may write at a time. Sleep, expiry and ordinary
cleanup preserve this volume. Snapshots, outputs and recovery archives provide
no state backup. Missing initialized state fails the wake. A replacement
installation cannot adopt the volume or receive the agent through an image update.

For an [update or rollback](api/README.md#change-a-durable-agents-image), use a
revision of the same template on the same installation. Before uninstalling,
archive agents with authorization and let the original daemon confirm removal
of each backing sandbox and volume. An archive receipt confirms scheduling only.
Keep the registration and journal intact through outages. For isolated verification,
see the [coordinator smoke](../scripts/durable-docker-smoke/README.md).

## Normal dashboard/API/CLI launch

`POST /api/v1/sandbox/launch` accepts the existing dashboard body:

```json
{
  "org": "ORG_UUID",
  "provider": "docker",
  "hostId": "HOST_UUID",
  "harness": "codex",
  "credentialId": "MODEL_ACCOUNT_UUID",
  "idempotencyKey": "saved-launch-key-0001",
  "visibility": "private",
  "model": "gpt-6.1-sol",
  "reasoningEffort": "medium",
  "prompt": "Reply with exactly DOCKER_OK."
}
```

The account's current version is resolved and frozen on first admission; optional
`credentialVersion` must match if provided. `prompt` and `ttlSeconds` are optional
(default TTL four hours, maximum one day). The example selects Codex; the launch
dialog offers the harnesses advertised by the server. Armada selects the environment
unless you select a host-local snapshot with the `--golden SNAPSHOT_UUID` flag.
Docker uses its own host limits and snapshot builds.
[Morph model accounts](morph.md) and [per-account simultaneous-agent limits](named-model-credentials.md)
also apply to Docker launches.
Armada returns `{ "sandbox": { "id": "...", "status": "starting" } }`
once it commits the launch job. The job allocates the container, bootstraps the
runtime and sends the initial prompt after enrolment. Read the prompt and
conversation IDs through `/api/v1/sandbox/status` and output through
`/api/v1/logs/read`.

Store the `idempotencyKey` before launch and use the returned `sandbox.id`
for sandbox operations. Identical retries resume the original phase IDs.
Changed input conflicts. A timeout is an unknown outcome, not permission to allocate a replacement.
The request and receipt are encrypted in a service-only ledger; no model secret
is copied into it. A completed retry returns the original sandbox ID and
current status (even after stop/delete), never restarts the sandbox.

The API-only CLI uses the same normal route. Normal
API requests, CLI launches and dashboard forms do not accept an image selector.
Armada chooses the official image pinned by the deployed server's release;
source/dev builds without a release pin use the server-owned immutable bootstrap
baseline. Users may instead select their own host-local snapshot. See
[official image policy](official-sandbox-image.md#slice-2-normal-launch-policy).
The server freezes the admitted image for exact request retries, including
retries across a release upgrade; clients must not send an `image` field.
The host automatically fetches a missing image. The dashboard shows preparation
progress, and a failed fetch is reported in plain language.

```sh
bun run armada new --provider docker --org "$ARMADA_ORG" \
  --host "$DOCKER_HOST_ID" \
  --credential-id "$ARMADA_CREDENTIAL" --idempotency-key "$LAUNCH_KEY" \
  --agent codex --json 'Reply with exactly DOCKER_OK.'
```

Normal follow-up and retained stop/resume are described in
[the current contract](#normal-follow-up-and-stopresume-1422).

### Repository history for direct launches

For an explicit `--repo` checkout, a successful launch leaves the requested
branch checked out and tracking its remote branch. Git can find a merge base
between `HEAD` and the remote default branch at `origin/<default>`, even when
the default is named something other than `main`. The default branch checkout
fetches up to three commits in one clone. For other branches, Armada fetches
both branches, trying depths of 3, 32, 128 and 512 commits. Deeper fetches ask
for commit history only. Git can fetch missing historical trees and blobs from
the same origin when a command needs them. If no merge base is available within
those bounds, checkout fails before the first prompt. The existing checkout
timeout also applies.

Snapshot repository history is governed by the
[snapshot recipe](docker-snapshots.md#repository-history-and-secret-scanning).
Use a direct repository launch when a merge base is required at startup.

### Coordinator acceptance: normal launch on the existing host

Deploy this revision and its new `docker_launch_requests` migration through the
normal staging process, with the three flags above. No new host binary is needed
for this server-side composition. Keep the daemon stopped before running; the
helper starts it and never removes a lock. Reuse the passed-check SSH alias,
staging org/account and image (these are public IDs, not credential values):

```sh
export ARMADA_STAGING='https://armada-mcp-staging.up.railway.app'
export DOCKER_HOST_ID='70bde9cd-36c9-40af-b15e-65b2f9d3c2a2'
export DOCKER_IMAGE='DEPLOYED_ARMADA_OFFICIAL_IMAGE_DIGEST'
# DOCKER_SSH, ARMADA_ORG and ARMADA_CREDENTIAL: use the previous passed check.
read -r -s -p 'Staging org-admin Armada bearer: ' ARMADA_TOKEN; printf '\n'
export ARMADA_TOKEN
python3 scripts/smoke-docker-lifecycle.py \
  --server "$ARMADA_STAGING" --org "$ARMADA_ORG" \
  --credential "$ARMADA_CREDENTIAL" --ssh "$DOCKER_SSH" --image "$DOCKER_IMAGE" \
  --host-id "$DOCKER_HOST_ID" --start-host
unset ARMADA_TOKEN
```

Expected: launch/options enables Docker launch, and the dashboard's Docker dialog
can submit unchanged. The helper starts the same registered daemon, sends one
**normal** launch request (no private launch/bootstrap/prompt calls), confirms
normal list/status/logs show this sandbox, observes `DOCKER_OK`, a finished turn
and reported tokens, then normal stop/delete ACKs. It prints
`PASS: normal Docker launch route created, bootstrapped and admitted one prompt; list/status/logs/answer/stop/delete confirmed.`
The host remains registered/running. Compare container/volume inventories with
the baseline; no prune, registration replacement or worker host access.

## Installing through the CLI

On the Docker machine, `armada host install --server https://ARMADA_ORIGIN`
reads the five-minute, single-use registration token **only from stdin**. It needs
no Armada login or organization selection. Use the one-line command from
`armada host add` or the dashboard rather than putting a token in CLI arguments.

The bootstrap prefers `bun x --bun`, then `npx -y`, pinned to the server's
exact published Armada version (not `latest`), retains the standalone no-Node
fallback and offers an optional global CLI installation. The `--bun` flag lets
Bun-only machines run the npm launcher's Node shebang. The bare globally installed
`armada` launcher requires Node; Bun-only users can use `bun x --bun` instead.

The CLI fetches the public `/api/docker-host/install.json` manifest and the
selected Linux or macOS x64/arm64 artifact from the same HTTPS origin, rejects redirects,
checks SHA-256 **before execution**, then atomically installs
`~/.local/bin/armada-docker-host`. Installation paths must not contain symlinks.
The separate binary owns Docker checks, registration and systemd or launchd user-service
installation. The CLI waits up to 60 seconds for a connected status; timeout is
not permission to exchange another registration token blindly.

Re-running reports the existing host ID, version and connectivity. Registered
hosts keep their registration while a verified temporary host binary upgrades the
managed executable in place and updates its ownership digest. Upgrade never exchanges
or deletes machine credentials. An interrupted executable replacement leaves a pending
digest in the private marker so validation accepts either the old or new verified
bytes; retrying upgrades reconciles it. The existing user service is restarted and
gets the same bounded reconnect wait.

A fresh registration token can cancel its own unused ticket and resolve an existing
registered host's name through `POST /api/docker-host/reuse-registration`. It cannot
read or alter another owner's or organization's machine. The response contains only
host ID and name; no long-lived machine credential is read by the CLI. The canceled
ticket disappears from the list, allowing `host add` to stop waiting. Expired unused
registrations are hidden too; registered/offline and revoked host records remain.
If cancellation or name lookup is unavailable, local registration is preserved,
the ticket expires naturally, and the installer gives Ctrl-C/list guidance.
Unregistered binaries without retained installation files can be replaced;
unreadable or partially registered state is preserved for diagnosis.

Run `armada-docker-host status` or `armada-docker-host uninstall` on the Docker
machine. The daemon drains and revokes the registration before removing its
installation. Retry an unresolved drain without bypassing it. Never delete registration state or
force-clear a daemon lock to make installation succeed.

## Host authority, ownership and failure recovery

An org admin obtains a five-minute single-use capability from
`POST /api/v1/docker/hosts/register-token` with `{org}`. The host exchanges it at
`/api/docker-host/register`, binding its installation; only hashes persist on the
server. The private host credential has no expiry but is revocable, and its issuer
must remain a member. Lost registration response needs inspection/new admin
issuance, not a blind exchange replay. `ARMADA_DOCKER_HOSTS=1` mounts registration,
poll/results and owner APIs; host authority never authenticates user/runtime APIs.

Run the compiled daemon under a dedicated owner-trusted account, using private
0700 state directories/0600 files and a service manager when unattended:

```sh
armada-docker-host register --server https://armada-mcp-staging.up.railway.app --state-dir /absolute/private/armada-host
# One-use registration capability on stdin, never argv.
armada-docker-host run --state-dir /absolute/private/armada-host
```

Jobs persist before side effects and redeliver the original request ID until
completion. Changed input under that ID refuses. After restart, pending work
requires current server redelivery; offline/revoked hosts may sweep TTL but cannot
start pending creates. On Linux, the daemon takes an OS flock on a file named for
the current boot. The locking process holds it while the daemon's private stdin
pipe is open. Process death closes the pipe, including after SIGKILL. A legacy
`daemon.lock` requires operator inspection. Remove it only after verifying no
daemon remains. Receipts
are not pruned automatically. Upgrade the host binary before sending new job
formats; old strict binaries refuse unknown bootstrap/deadline envelopes safely.
State writes validate existing configuration before replacing it.
Upgrade **all server replicas before creating bound work**. Do not roll back
while bound work remains queued: old readers deliberately refuse its envelope.

The daemon controls only exact-owned containers and named volumes. Identity binds
installation, host, sandbox and generation, not name or label alone. Images are
digest-pinned. No arbitrary Docker flags, host bind mounts, privileged guest,
inbound runtime port or sandbox Docker socket is admitted. Default runc/owner
trust is not hostile-tenant isolation; gVisor is not implemented here.

Machine create freezes absolute expiry once. Effective end is the minimum of
that persisted deadline and physical creation time plus relative TTL. Queue delay
must shorten remaining lifetime; retries and later phases retain the original
descriptor, never extend it. Expired creates/install/bootstrap refuse, but exact-owned
stop/delete remain possible. Host UTC clock and a running daemon are required for
local TTL enforcement; this is not a guaranteed scheduler during host/daemon loss.
An offline host means unknown/pending cleanup, not a fictional deletion receipt.
The host enforces deadlines per generation. Expiry and mailbox work for unrelated
generations may proceed concurrently.

The fixed runtime archive initializes `/home/user` volume ownership as uid/gid
1000:1000, modes 0700, without privileged guest exec. Installation/start is only
for fresh quiescent machines. A bootstrap job contains only origin, artifact
metadata and one-use enrolment token, sealed by `ARMADA_ENCRYPTION_KEY`; its token
goes through memory/private stdin, never receipt, argv, environment or a file.
The runtime retrieves model configuration itself and dials out directly to Armada.
The host mailbox neither proxies model calls nor relays runtime feature commands.

A completed bootstrap duplicate repeats ACK only. Recovered pending bootstrap is
terminally uncertain and cannot replay with the same or a fresh ID for that machine
generation. Resolve authority/clean up rather than assuming no process started.
Host ACK is handoff, **not** health, prompt completion or journal commit.
A recovered pending resume is likewise uncertain even if the daemon crashed
before starting the operation. Snapshot build failures suppress raw exception
text because build output and init commands can contain credentials. Known
baseline-tool and missing-ref failures retain their specific diagnostics.

## Persisted placement and admission

Reservation atomically stores a private Docker/Codex row and bound create job;
its stable request UUID is also sandbox/create identity. The host, installation,
generation and image bindings are fixed. Current owners
may create/bootstrap; owner or current org admin may stop/delete. Source member
locks precede credentials, host, sandbox and runtime. Issuer actor epoch, current
host registration, owner membership and pinned account version are rechecked.
Revoked/ineligible bound queue heads retire rather than block authorized cleanup.

Bootstrap composes the existing credential resolver/admission with encrypted
configuration issuance and bound-job enqueue in one transaction. Queue failure
rolls back the ticket. Same-ID reconciliation retains the original job/configuration,
even after ticket consumption or deployment changes; it does not rotate authority,
upgrade a runtime or re-resolve an account. Different IDs cannot replace the phase.

Enrolment reuses runtime epochs and checks registered host/org/installation plus
owner/issuer membership and persisted issuer fence. Issuer removal/rejoin or role
change cannot revive old grants. Default validators retain legitimate old grants
without enabling new issuance; Modal cannot enrol through this path. Cwd for
plain-image Docker is `/home/user`. Only the selected driver receives model
credentials through the existing encrypted bootstrap, never host jobs or public DTOs.

## Build/install, register on stdin, answer, stop/delete

Run these from a Linux coordinator checkout of the merged revision with Bun 1.4.2,
Python 3 and an existing SSH config entry for the test host. Do not use `set -x`.
The host account needs Docker CLI access (rootless where available); daemon access
is powerful even without root. No sudo or system-wide service install is required.
The commands install only under that account's `.local` directory.

```sh
set -euo pipefail
export DOCKER_SSH='YOUR_EXISTING_SSH_CONFIG_NAME'
export ARMADA_STAGING='https://armada-mcp-staging.up.railway.app'
export ARMADA_ORG='YOUR_STAGING_ORG_UUID'
export ARMADA_CREDENTIAL='YOUR_CODEX_ACCOUNT_UUID'
export ARMADA_CREDENTIAL_VERSION='1' # use its current version, not a guessed stale pin

bun build packages/docker-host/src/main.ts --compile --target=bun-linux-x64 --outfile dist/armada-docker-host
ssh -- "$DOCKER_SSH" 'docker version; docker info --format "{{json .Runtimes}}"; docker ps -a; docker image ls; docker volume ls'
ssh -- "$DOCKER_SSH" 'set -eu; umask 077; install -d -m 700 "$HOME/.local/bin"; test ! -e "$HOME/.local/state/armada-docker-smoke"; test ! -L "$HOME/.local/state/armada-docker-smoke"; test ! -e "$HOME/.local/bin/armada-docker-host"; test ! -L "$HOME/.local/bin/armada-docker-host"'
scp dist/armada-docker-host "$DOCKER_SSH:.local/bin/armada-docker-host"
ssh -- "$DOCKER_SSH" 'chmod 700 "$HOME/.local/bin/armada-docker-host"'
export DOCKER_IMAGE='DEPLOYED_ARMADA_OFFICIAL_IMAGE_DIGEST'
read -r -s -p 'Staging org-admin Armada bearer: ' ARMADA_TOKEN; printf '\n'
export ARMADA_TOKEN
python3 scripts/smoke-docker-lifecycle.py \
  --server "$ARMADA_STAGING" --org "$ARMADA_ORG" \
  --credential "$ARMADA_CREDENTIAL" --credential-version "$ARMADA_CREDENTIAL_VERSION" \
  --ssh "$DOCKER_SSH" --image "$DOCKER_IMAGE"
unset ARMADA_TOKEN
```

Registration calls the existing org-admin token endpoint and pipes its one-use
capability directly into `armada-docker-host register --server <staging-origin>
--state-dir "$HOME/.local/state/armada-docker-smoke"` over SSH stdin. It never prints
the token, writes it locally or passes it in argv; the daemon's private state retains
only its exchanged host credential at 0600. The script removes `ARMADA_TOKEN` from
SSH's environment so SSH `SendEnv` cannot forward the user's API bearer to the host.
It starts the daemon detached with `nohup setsid`, saving a private PID/log beside
state. Do not register again if an exchange outcome is unknown: inspect that state
or use a fresh admin registration ticket after checking whether exchange committed. Never replay an uncertain exchange.

Expected script output includes `HOST_ID`, `LAUNCH_KEY`, `SANDBOX_ID` and cleanup
request IDs. The ordinary launch admits the first prompt after runtime enrolment.
The script reads the **acknowledged server journal**
until answer, finished status and token counters are present. Missing usage is
unknown, never estimated; it fails the smoke rather than inventing a count.
It then waits for stop and delete ACKs. Stages have a bounded ten-minute budget;
the server holds each daemon poll up to 20 seconds and cold artifacts can take time. No CI polling.
After failure it attempts only this sandbox's stop/delete; offline/uncertain cleanup
stays unconfirmed, and printed IDs must be retained for reconciliation. Inspect the
private daemon log, not tokens or credential state. No readiness is inferred from
a host ACK or an HTTP enqueue response.

Run with `--host-id <printed-HOST_ID>` to reuse a host that is already registered
and running. Add `--start-host` if its daemon was stopped: the script starts it
detached but refuses a live/stale lock rather than deleting it. That skips
registration and allocates a new sandbox.
Do not do this to retry an unknown launch: first reconcile the original printed
sandbox/request IDs. A successful smoke removes its sandbox/container/workspace
volume, **not** the host registration, daemon or shared pulled image.

## HTTP contract / reconciliation

The daemon sends authenticated requests over HTTPS and rejects redirects.
Protocol responses and Docker inspection output are bounded. Raw parser,
transport, and Docker diagnostics can contain private data and are kept out
of command error output. The server checks retained-output admission before
the daemon reads or uploads the archive, fencing tainted or superseded work.

Keep stable UUIDs for launch/bootstrap/health/cleanup retries. Never generate
replacement operations for an unknown result. Bootstrap retries cannot rotate a
consumed/live ticket; deployment changes are not upgrades to an admitted operation.
`ARMADA_DOCKER_PLACEMENT=0` disables new launch/bootstrap/readiness; keep
`ARMADA_DOCKER_HOSTS=1` for retained metadata/journal, cleanup and daemon polling.
Removing the host flag unmounts both Docker API families; other providers are unaffected.

## Agent-declared completion

The sandbox-scoped Armada MCP surface exposes `finish`. Unlike the owner-facing
`report` tool (which records the latest finished turn's outcome only), `finish`
declares that the calling sandbox is no longer needed. It accepts no sandbox ID:
the current acknowledged epoch binds it to itself, never a sibling or child.
Native delegated access requires the existing `worker:stop` grant. Enrolled
runtimes receive a finish-only capability through private MCP configuration,
bound to their current runtime epoch and MCP generation even when no upstream
MCP connections were selected. Neither capability grants owner authority.

The report durably requests shutdown. Boat and Modal use their existing
work-preservation and stop lifecycle. Docker records the runtime preservation
limitation before dispatching stop, then dispatches permanent deletion as soon
as the owned stop is acknowledged, without waiting for the retention deadline.
The response and persisted preservation note warn that runtime Git work is not
archived: push work before calling `finish`. This is not a claim that a runtime
checkpoint backs up unpushed Git changes. The diagnostic remains after cleanup.
Only the exact registration-owned container and home volume are removed; user
snapshots, shared images/caches and unrelated workloads remain untouched.

Coordinator acceptance on staging: from a scoped Docker agent call `finish`,
confirm the warning is returned, then confirm stop followed by delete ACKs,
released account capacity and immediate disappearance of that sandbox's container
and home volume despite nonzero retention. Confirm the preservation diagnostic
remains visible and another sandbox/volume and a user snapshot are unchanged.
From a Modal agent confirm the same scoped report stops its machine through the
normal lifecycle. Boat is not part of the release gate; any Boat production
verification is coordinator-only and on demand. Revoked/stale epochs and a
request containing another sandbox ID must be refused.

## Host inspection and uninstall (coordinator only)

After ACKed deletion, compare inventories with the recorded baseline. The owned
container and volume for `SANDBOX_ID` must be absent; unrelated workloads/data
unchanged. All created Docker resources carry `dev.armada.machine.*` labels.
There is no global prune; shared official image removal follows the conservative policy below. The daemon now observes exact
ownership-verified stopped/failed/expired allocations and persists a local cleanup
deadline, default 24 hours after first observing physical exit. It removes only that
registration's labelled container and home volume (including sandbox files) after
the deadline, even when the server is unreachable. Shared runtime artifact caches
and user snapshot images are not sandbox files and remain untouched. Set
`ARMADA_DOCKER_RETENTION_SECONDS` in this host daemon's environment before starting
it to configure the period (`0` means the next local sweep); this setting persists
in its private state. Policy changes shift existing deadlines, preserving stopped age.
Resume admission uses a durable host claim, rather than server intent or a
successful mailbox poll alone. A resume request first waits for its generation's
claim; it does not start the sandbox until the host acknowledges that claim.
The host serializes claim acceptance with local cleanup authorization and saves
the winner before acknowledging a claim or physically deleting the workspace.
An accepted claim survives daemon restarts and protects the generation while its
resume waits behind other mailbox work. Once the machine’s immutable absolute
expiry is reached, an unexecuted claim stops protecting it and normal retention
scheduling resumes; this is not a claim timeout. If cleanup won, the host refuses the claim
and the caller receives non-retryable `sandbox_retention_ended` (HTTP 409), with
instructions to launch a new sandbox. A request sent before the deadline remains
pending if its poll fails; it cannot promise preservation until the host accepts.
Offline retention continues for generations without an accepted claim.
The daemon reports each retained generation's local deadline for inspection;
that deadline alone is not proof that a workspace was removed.
Deploy the claim schema and server before upgrading hosts. Older daemons cannot
acknowledge claims, so resume requests remain pending until the host is upgraded.
Cleanup refuses a running allocation. Missing resources are safe to retry. Authenticated physical-cleanup reports reconcile the
server to `deleted` after reconnection. Deploy the server support before upgrading
hosts; old servers reject the additive report and the daemon retries it safely.

Retention controls, cleanup-deadline display and the disk floor are described below.
To uninstall, first confirm every retained sandbox for this host is deleted; then
revoke `POST /api/v1/docker/hosts/revoke` with `{"org":"<org>","hostId":"<HOST_ID>"}`
using normal private bearer delivery. Verify the saved PID belongs to the exact
installed `armada-docker-host run --state-dir ...armada-docker-smoke` process before
sending SIGTERM. The daemon cancels idle waits and the outstanding poll, declines
late offers and drains work already admitted to its ledger. Wait for it to exit.
Only then remove that
private smoke state directory and `.local/bin/armada-docker-host`. Do not remove
a pre-existing binary/state or a shared pulled image. The managed installer below provides an ownership-checked uninstall CLI.

## Local checks

```sh
bun test packages/mcp-server/test/docker-runtime-lifecycle.test.ts packages/docker-host/test packages/core/test/docker-machine.test.ts
```

Migrated SQL plus fake host facts/Docker CLI protect dispatch, admission, durable
retries, real runtime command/enrolment/journal protocol, token projection and
stop/delete facts. No test network or wall-clock waits; no required CI job/budget
added. The real-host commands above are the coordinator's external acceptance.

## Follow-up acceptance on an existing host

Use this check only after reconciling the prior sandbox and confirming stop/delete
ACKs and unchanged inventories. It creates a **new** sandbox, not a retry of an
unknown launch. No resume or cost acceptance is implied.

After deploying this revision with the same explicit flags, run in Bash using
that host's existing SSH config and the staging org/account from the first check.
The host daemon must have exited cleanly; do not delete a lock to force startup.
The following intentionally updates only the binary retained from the previous
smoke, not an unrelated installation. Confirm no other daemon uses that binary.

```sh
set -euo pipefail
export DOCKER_SSH='YOUR_EXISTING_SSH_CONFIG_NAME'
export ARMADA_STAGING='https://armada-mcp-staging.up.railway.app'
export ARMADA_ORG='YOUR_STAGING_ORG_UUID'
export ARMADA_CREDENTIAL='YOUR_CODEX_ACCOUNT_UUID'
export ARMADA_CREDENTIAL_VERSION='1' # current pin from the passed check
export DOCKER_IMAGE='DEPLOYED_ARMADA_OFFICIAL_IMAGE_DIGEST'
export DOCKER_HOST_ID='YOUR_EXISTING_REGISTERED_HOST_UUID'
bun build packages/docker-host/src/main.ts --compile --target=bun-linux-x64 --outfile dist/armada-docker-host
ssh -- "$DOCKER_SSH" 'set -eu; state="$HOME/.local/state/armada-docker-smoke"; test -f "$state/state.json"; test ! -e "$state/daemon.lock"; test ! -L "$state/daemon.lock"; test ! -e "$HOME/.local/bin/armada-docker-host-1165-next"; test ! -L "$HOME/.local/bin/armada-docker-host-1165-next"'
scp dist/armada-docker-host "$DOCKER_SSH:.local/bin/armada-docker-host-1165-next"
ssh -- "$DOCKER_SSH" 'set -eu; binary="$HOME/.local/bin/armada-docker-host"; state="$HOME/.local/state/armada-docker-smoke"; test ! -e "$state/daemon.lock"; test ! -L "$state/daemon.lock"; test -f "$binary"; test ! -L "$binary"; chmod 700 "$binary-1165-next"; mv "$binary-1165-next" "$binary"; "$binary" --help'
read -r -s -p 'Staging org-admin Armada bearer: ' ARMADA_TOKEN; printf '\n'
export ARMADA_TOKEN
python3 scripts/smoke-docker-lifecycle.py \
  --server "$ARMADA_STAGING" --org "$ARMADA_ORG" \
  --credential "$ARMADA_CREDENTIAL" --credential-version "$ARMADA_CREDENTIAL_VERSION" \
  --ssh "$DOCKER_SSH" --image "$DOCKER_IMAGE" \
  --host-id "$DOCKER_HOST_ID" --start-host --follow-up
unset ARMADA_TOKEN
```

Expected: binary --help prints usage and exits zero, not a failure message.
The helper **starts the stopped daemon**, reuses the registration, creates a fresh
sandbox and sends two prompts in one returned conversation. Only the first prompt
contains a random DOCKER_MEMORY marker; the second asks it to recall that marker
without resending it. Require two distinct prompt IDs, the same conversation
ID, both answers and reported tokens in the acknowledged journal. It then confirms
stop/delete and prints `PASS: same-conversation follow-up recalled marker; both turns
reported tokens; stop/delete ACKed.` The host/daemon remain for inspection and may
be stopped by the coordinator again. Container/volume inventories must match the
baseline. No registration replacement, prune, migration or worker host access.

## Historical preview exclusions

The original preview excluded recipe builds, snapshot/fork, resume, automatic scheduling/failover,
public tunnels, gVisor and hostile multi-tenancy. Normal host-local snapshot
builds and retained stop/resume have since shipped; see
[host-local snapshots](docker-snapshots.md) and the normal follow-up contract
below. Automatic scheduling/failover, gVisor and hostile multi-tenancy are not
implied by those additions.
The existing Boat/Modal declared host capabilities do not authorize weakening
identity, ownership, source-retention or credential fences; provider names still
matter for immutable bindings. Modal tunnel removal and Boat native-runner
retirement are not Docker-host operations.

A host-local snapshot is a credential-free recipe built/scanned separately on
its host, never a snapshot of a live credential-bearing agent. Docker commit does
not include mounted volume contents; it cannot by itself promise workspace
preservation. Retained stop/resume must prove quiescence, retained disk/journal and
fresh enrolment/health, not assume a container start is conversation continuity.

Managed uninstall below drains through normal bound stop/delete jobs and never prunes. Any future implementation must drain,
revoke, reconcile exact labelled/receipt-owned resources, refuse shared/in-use or
uncertain data, preserve unrelated workloads and report offline remote revocation
pending. Current manual cleanup above is narrower; it does not delete shared
images or perform broad prune. Host credential rotation/expiry policy, disk quotas,
stronger resource admission remains an owner decision; local offline retention is described above.

## Terminal reconciliation

Upgrade the server and the retained host binary for expiry reporting; no migration
or re-registration is needed. A positive ownership-checked `stopIfExpired` result
is persisted before it is sent, then retried after reconnect/restart or lost ACK.
All physical sweeps run before network reporting. At most one confirmation is sent
per tick, with a durable fair cursor so an unacknowledged fact cannot starve others.
The existing machine results endpoint accepts either the original job outcome or
`{installationId,requestId,expired:true}` referring to a bound create/bootstrap.
The two packets are separate facts; expiry never rewrites the original job outcome.
Older servers reject the new packet safely and it remains pending until upgrade.

After the server acknowledges the physical expiry, the daemon can collect
`/home/user/outputs` from the stopped allocation. A short-lived collector uses the
official sandbox image, with networking disabled and the original workspace
mounted read-only. A separate sweep retries transient reads and uploads after
two minutes per workspace. The stop and configured retention cleanup proceed
independently. Armada keeps the last successful capture until a complete
replacement publishes. The server and host binary both need the new code.

### Container inventory

An authenticated `POST /api/docker-host/poll` advertises `containerInventory: 1`
and supplies `containerInventoryDeploymentId`. The daemon uses that identity
for entries sent to `POST /api/docker-host/container-inventory` and continues
sending requests to its registered HTTPS address, which can be an alias.
A daemon paired with the preceding server release derives the identity from
its registered origin when the poll omits the new field. Alias reporting
requires both the server and daemon updates. The receiver counts unknown
containers in the authenticated host installation and performs no deletions.
The daemon inventories actual allocations for the bound registration, including
created and stopped containers.

### Fetching the image (#1507)

Before it creates a container, the host checks whether it has the image. If it does
not, it runs `docker image pull` with its own 5-minute bound (half the launch
deadline), longer than the 30-second bound on other Docker commands. If the fetch fails or times out, the
failed create result carries `reason: "image_unavailable"`:
`{installationId,requestId,outcome:"failed",reason:"image_unavailable"}`.

- **What the person sees:** the server stores `DOCKER_IMAGE_UNAVAILABLE_MESSAGE`
  from `@armada/core` as the sandbox's status reason, in plain words. The launch
  answers with the same words instead of "did not become ready".
- **Where the reason counts:** only for a create, the only operation that fetches
  an image. Any other failure keeps the generic reason.
- **Older servers:** they refuse the extra field with a 400. The host then sends
  the plain failed outcome again, so the result is never left pending. Any other
  error keeps the reason for the next attempt.
- **Known limit:** each sandbox's jobs are serial. A pull blocks only that
  sandbox; the daemon keeps polling and runs other sandboxes' jobs (see
  [Mailbox latency](#mailbox-latency-2561)). If all concurrent slots are busy
  pulling, the host can show as offline (no poll for more than 60 seconds) until
  a slot frees.

For fused create and restore results, a 400 first removes startup telemetry.
A 400 on the telemetry-free fused result falls back to the pre-fusion result
format. Successful bootstrap keeps the allocation's machine ID so the server
can reconcile enrolment or dispatch standalone bootstrap. Failed bootstrap
saves the legacy failure in the daemon ledger and reports it to the server.
After acknowledgement, the daemon removes the recorded allocation and its
owned volume. The restore predecessor stays intact. The poll loop resumes
pending reports and cleanup after restart, even after the server stops
delivering the allocation job. Only HTTP 400 triggers format retries.

The server validates the current host/installation and the original frozen machine
identity, then records a terminal stop and revokes runtime authority. Server time
alone never proves compute stopped. Duplicate/delayed facts cannot revive deleted
rows or advance the generation twice. An already failed sandbox retains its failure
while recording the physical stop. Failed bound create/bootstrap ACKs (and rejected
startup admissions) become logical failed state without fabricating stopped_at;
confirmed cleanup remains available. Authenticated polling also repairs historical
failed startup jobs left active by older servers, without replaying those jobs.
Delete ACK clears the old status reason, preserving the database lifecycle invariant.
Offline/unreachable/revoked hosts still cannot claim a remote successful stop until
a trusted confirmation arrives. Local TTL enforcement continues even while offline.

## Host-list/discovery acceptance on a retained host

After deploying on staging with all three staging inputs above and a valid runtime
manifest from that deployed build, start
the stopped daemon on the same host. No new registration or sandbox is needed.
Use Bash and the same SSH configuration and staging org from the passed check.
A live or stale daemon lock must be inspected, never deleted automatically.

```sh
set -euo pipefail
export DOCKER_SSH='YOUR_EXISTING_SSH_CONFIG_NAME'
export ARMADA_STAGING='https://armada-mcp-staging.up.railway.app'
export ARMADA_ORG='YOUR_STAGING_ORG_UUID'
export DOCKER_HOST_ID='YOUR_EXISTING_REGISTERED_HOST_UUID'
env -u ARMADA_TOKEN ssh -- "$DOCKER_SSH" 'set -eu; umask 077; state="$HOME/.local/state/armada-docker-smoke"; test -f "$state/state.json"; test ! -e "$state/daemon.lock"; test ! -L "$state/daemon.lock"; nohup setsid "$HOME/.local/bin/armada-docker-host" run --state-dir "$state" >"$state/daemon.log" 2>&1 </dev/null & echo $! >"$state/smoke.pid"'
read -r -s -p 'Staging signed-in user bearer: ' ARMADA_TOKEN; printf '\n'
export ARMADA_TOKEN
python3 - <<'PY'
import json, os, time, urllib.request
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args): return None
opener = urllib.request.build_opener(NoRedirect)
def post(path, body):
    req = urllib.request.Request(os.environ['ARMADA_STAGING']+'/api/v1/'+path,
        data=json.dumps(body).encode(), method='POST', headers={
          'authorization':'Bearer '+os.environ['ARMADA_TOKEN'], 'content-type':'application/json'})
    with opener.open(req, timeout=30) as response:
        assert response.headers['cache-control'] == 'no-store'
        return json.load(response)
options = post('launch/options', {})
docker = next(p for p in options['providers'] if p['id'] == 'docker')
assert docker['enabled']
for capability in ('launch', 'followupPrompts', 'resume'):
    assert docker['capabilities'][capability], (capability, docker['unsupportedReasons'])
    assert capability not in docker['unsupportedReasons']
for attempt in range(31):
    listing = post('docker/hosts/list', {'org':os.environ['ARMADA_ORG']})
    host = next(h for h in listing['hosts'] if h['id']==os.environ['DOCKER_HOST_ID'])
    assert {'id','name','state','createdAt','lastSeenAt','revokedAt','sandboxes'} <= set(host)
    assert listing['placement']
    if host['state']=='online': break
    if attempt==30: raise SystemExit('Host heartbeat not online within 60 seconds; inspect private daemon log')
    time.sleep(2)
print(json.dumps({'host':host,'docker':docker}))
PY
unset ARMADA_TOKEN
```

Expect the retained HOST_ID online with the existing inventory/count and no
credential fields. Members can list; register/revoke remain admin-only.
Host owners can manage limits and retention through their respective controls. The daemon may be stopped by the coordinator afterward.
This checks the enabled normal-launch configuration: placement, launch, follow-up
and resume must be true. With host support alone (placement disabled),
placement and those capabilities are false; that is a separate configuration, not
a pass for this check. Enabling placement without a valid runtime manifest fails
server startup; it is not a disabled-capability fallback. Discovery describes installed support,
not user authorization, capacity or runtime readiness. This read-only API check
does not launch a sandbox or prove lifecycle acceptance; use the normal lifecycle
procedure for that evidence. Coordinator-only: workers must not run this procedure.

### Normal follow-up and stop/resume (#1422)

With Docker placement and the runtime manifest enabled, `sandbox/send` (MCP `send`)
accepts `{id, request_id, prompt}`. Reuse the UUID and identical input after
uncertain delivery. The sandbox determines the conversation;
model and effort stay pinned. Only the sandbox owner can send.

`POST /api/v1/sandbox/resume` accepts `{id, request_id}` after a confirmed stop.
It starts the **same** labelled container on the original host, retains the workspace,
native conversation and journal, and issues fresh enrolment/epoch before confirming
runtime health. It does not extend the original TTL or replace an expired/missing
allocation. Unknown outcomes require the same request ID, not another allocation.
Status exposes per-turn tokens and service-computed session cost; unknown prices
remain unknown rather than zero.

Deployment prerequisites: apply `20261113130000_docker_resume_jobs.sql` through the
normal release process and update the Docker host daemon before using resume. Older
daemons do not accept the new `resume` job. No new application-secret or repository
capabilities are enabled.

Coordinator-only staging proof: use `scripts/smoke-docker-lifecycle.py` with
`--normal-lifecycle --host-id 70bde9cd-36c9-40af-b15e-65b2f9d3c2a2` and the existing
server/org/credential/SSH/image arguments. This implies normal launch, follow-up,
stop/resume and a third same-conversation recall, then confirmed stop/delete. Keep
`ARMADA_TOKEN` private in the environment. This procedure is not evidence of a passed
real-host run.


## Daemon update design (#2647)

The daemon reports its installed version on each poll. The server reports
the minimum supported daemon version and any permitted update offer on that
same connection. The server sends release versions and policy. The minimum changes when
server functionality requires a newer daemon. Old daemons can still poll
and run existing workloads. New snapshot builds require a daemon that
verifies and reports the developer baseline.

Automatic updates use the registered HTTPS origin's `/api/docker-host/install.json`.
Its version must match the newer release offered on the authenticated poll. The
daemon verifies the platform's SHA-256 pin against `/api/runtime/artifacts/<sha256>`.
It drains active launches and builds without stopping containers or taking new
jobs. It records the pending attempt in `managed.json`, saves the verified
executable as `.previous` beside the active binary, swaps atomically and unlocks.

On systemd 246 or newer, the user service restarts the daemon. A pre-start hook
records the candidate's first start. The candidate uses the existing registration
and journal, checks Docker, and completes an authenticated poll. If it exits or
misses the two-minute readiness deadline, the hook restores the previous
executable on the next start. The daemon reports the result on its normal poll.
Each version gets one attempt, with an hour before trying a different target.
During a rolling server deploy, a manifest for another release or a missing
artifact defers the attempt until a subsequent offer. In manual mode, request the offer
again after the server finishes rolling out.
Unmanaged hosts and unsupported service managers skip updates. Daemons installed
before self-update support need one manual upgrade. The updater runs official
Armada release code as the installation owner.

In **Providers → Cloud**, open the Docker host's **Daemon updates** section.
Organization admins can save one of these policies:

- **Automatic** (default) offers the deployed release when available.
- **Manual** disables automatic offers. **Update now** allows one offer on the
  next eligible authenticated poll. It uses the same verification and cooldown.
- **Pinned** offers the specified release only when it matches the deployed
  installer manifest. Pin the installed version to hold it across server
  upgrades. Historical downloads and downgrades require operator intervention.
  Update now respects the pin.

The host page shows the installed and target versions and the last reported
update result. The owner API lists the same data at `POST /api/v1/docker/hosts/list`.
Admins set policy at `POST /api/v1/docker/hosts/update-policy` with `org`, `hostId`,
`policy`, and `pinnedVersion` for pinned policy. Send `org` and `hostId` to
`POST /api/v1/docker/hosts/update-now` to queue the one-shot request. If the poll
response is lost after the request is consumed, an admin can request it again.

The managed manual upgrade runs from the verified downloaded executable with
the saved registration. It stops the user service before taking the exclusive
daemon lock and attempts to restart the service even if the upgrade fails.
The updater syncs the pending digest before replacing the binary and commits
the new digest afterward. Temporary marker files live beside the state directory
so an interrupted write cannot leave an unknown file inside it.

Daemon requests carry the integer `x-armada-docker-host-protocol` header.
Protocol 1 is the first published protocol. The server accepts its current
protocol and the preceding integer. Missing, older, or newer protocols receive
HTTP 409 with `docker_host_upgrade_required`. The server does not claim work
for a refused daemon, and existing sandbox records stay readable. A daemon
reports its installed release for display. Bump the protocol when removing
or renaming an operation or field, changing a field's type or meaning, making
an optional field required, or changing authentication. Optional fields and
operations an older daemon never receives leave the protocol unchanged. The host list exposes the protocol
from its last accepted poll and whether an upgrade is required. The list also
compares the reported daemon release against its pin or the deployed release. The `versionStatus` field is `current`, `outdated`, `ahead`, or
`unknown` for an absent or unrecognized release. The CLI and dashboard show a
release mismatch even while the host protocol is supported. The poll response
and host list both advertise `minimumVersion`. The poll includes `targetVersion`
when policy permits an offer. The list includes the server's release as
`targetVersion` and the host's override as `pinnedVersion`. The minimum
identifies the first release in the supported protocol window. Release strings
are informational. The protocol header still determines whether a daemon can
take work, including building snapshots.

Before deploying the first server release with this requirement, finish active
host builds and install the daemon from that release candidate on each managed
host using its existing registration. Check that the user service reconnects
and that existing containers and workspaces are still intact. The installer
served by a deployed server uses that server's artifact, so use the candidate
binary for the pre-deploy upgrade. After the deploy, check `armada host ls --json`
for `protocol: 1` and `upgradeRequired: false`.

Snapshot build results still include the verified image baseline in the receipt.
Already queued builds retain the baseline recorded at admission, and existing
snapshots retain their launch behavior.

## Managed owner installation (#1453)

The server image publishes Linux and macOS x64/arm64 host executables by SHA-256 alongside
runtime artifacts. `/install-host.sh` serves a script pinned to those
build digests and the configured public server URL. Deploy all replicas from this
revision and apply `20261113150000_docker_host_version.sql` through the normal
operator release process before using it. No deployment or remote migration was
performed here.

Use **Register a Docker host** in the dashboard or `armada host add --org ORG_UUID`.
Paste its one command on the Linux or macOS Docker machine; the one-use token is included
under the owner-approved five-minute registration-token exception. Never share
or persist the command. The installer verifies SHA-256 before running the daemon
and passes the token to it on stdin. On Linux, install curl, sha256sum and
util-linux flock/loginctl and run from a systemd user session. An administrator
may need to configure linger and Docker access. On macOS, run from the logged-in
user's session with OrbStack, Docker Desktop, or Colima running. The launchd agent
loads at login through `~/Library/LaunchAgents/co.thevibecompany.armada-docker-host.plist`.
The installer releases its registration lock before the user service starts.
Use the current CLI installer below to safely upgrade an existing registration.
Failed or uncertain registration must be inspected, never blindly replayed.

`~/.local/bin/armada-docker-host status` reports registration, recent successful
poll (not inferred runtime health), daemon version and labelled running count.
The dashboard list displays the reported version; old hosts report unknown.
On Linux, run `systemctl --user restart armada-docker-host.service` to restart
the daemon. On macOS, use
`launchctl kickstart -k "gui/$(id -u)/co.thevibecompany.armada-docker-host"`.
The macOS log is at `~/Library/Logs/armada-docker-host/daemon.log`.
Kernel-held locks release on process death; legacy manual locks require inspection.

`~/.local/bin/armada-docker-host uninstall` fences new placements, drains through
normal bound stop/delete jobs and confirmed physical ACKs, revokes, stops/disables
the user service (including the launchd plist and daemon log on macOS) and removes the verified installation. The host registration's
issuer must retain cleanup authority (current admin for other owners' sandboxes).
Offline/uncertain cleanup, unknown labelled resources and changed managed files
refuse removal, preserving state for reconciliation. Shared images, other workloads
and account-wide linger are preserved. Failure is not deletion.
Removal clears daemon-owned artifact caches. If removal fails before the binary
is deleted, the daemon command remains available and uninstall attempts to
restore the saved unit, registration, and ownership marker.
A drain has no deadline: the host stays draining until the uninstall completes, so
an interrupted uninstall cannot re-admit work while its cleanup may still be queued.
Retrying the uninstall continues the same drain. An abandoned drain has no cancel
path; it is an open question for the owner, not a new command.

Single coordinator check on the real machine previously registered as
`70bde9cd-36c9-40af-b15e-65b2f9d3c2a2`: record container/volume baseline,
reconcile/delete its old sandboxes, revoke and remove the hand-made installation
using the manual runbook. Run the command from **Register a Docker host** interactively there.
Retain the new registration's host ID, not the revoked ID. Run the existing smoke
with server/org/credential/SSH/image arguments plus
`--host-id NEW_HOST_ID --service-install`. It restarts only the user service,
proves a normal launch/answer/stop/delete and uninstalls; compare inventories with
the baseline. No reboot, prune, shared-image removal or worker host access.
This procedure has not been run here.


### One-click command contract (owner clarification)

`POST /api/v1/docker/hosts/register-token` accepts `{org,name?}` and returns
`{hostId,registrationToken,command,expiresAt}`. `command` is server-generated using
the configured public origin and includes the single-use token:
`curl -fsSL --proto '=https' --proto-redir '=https' '<origin>/install-host.sh' | sh -s -- --token <one-time>`.
Expiry is the actual database expiry in ISO UTC. Show/copy once, no persistence
or telemetry. This is the sole token-in-argv exception in AGENTS.md; the exchanged
host credential still travels only in private state and authenticated requests.
The POSIX script verifies the architecture's digest, installs the existing user
service and prints `connected` after the daemon has successfully polled. A timeout
reports pending, not failed registration or permission to replay a token.

On a machine already linked to the same server, the current installer keeps its
registration/name, safely upgrades the binary, and attempts to cancel the unused
new ticket; if reconciliation fails, the ticket expires naturally.
For a different server it creates a separate server-scoped installation and user
service. Run the corresponding daemon binary with `status --instance SHA256_SERVER_ORIGIN`
or `uninstall --instance SHA256_SERVER_ORIGIN` for a named installation.
Unreadable existing identity/state refuses installation rather than guessing.

CLI: `armada host add [--name NAME] [--org UUID]` prints that command and waits
boundedly for the exact host. `armada host ls [--json]` shows safe metadata;
`armada host rm UUID` revokes through the admin API. Selected organization is
reused. `armada new --provider docker --agent codex --host UUID_OR_NAME`
resolves names exactly among nonrevoked hosts in the selected org and refuses
ambiguous names. Names are optional, nonempty trimmed display strings up to64
characters, never identity or authority.

Additional prerequisite: `20261113160000_docker_host_names.sql` after the prior
host-version migration, deployed by the authorized coordinator only. Same single
real-host smoke `--service-install` applies; use the one-click command instead of
manual binary installation or a second token prompt. Dashboard contract posted on
#1380; dialog redesign belongs to that agent.

### Harness and cost acceptance (#1454)

Coordinator only, on host `70bde9cd-36c9-40af-b15e-65b2f9d3c2a2`:
run `scripts/smoke-docker-lifecycle.py` with the existing staging server/org,
SSH alias, registered host ID and digest-pinned image arguments. Supply the
Armada bearer privately through `ARMADA_TOKEN`, never argv.

- `--cost`: Codex per-turn pricing and exact session total, including retained
  immutable quotes after follow-up and stop/resume.
- `--claude --cost`: Claude Code using an Anthropic API-key account.
- `--opencode --cost`: OpenCode using the staging `deepseek-check` custom
  OpenAI-compatible connection (pass its credential ID and configured model).

Each flag uses normal launch/status/logs/send/stop/resume routes, and cleans up
with normal stop/delete. These are coordinator acceptance procedures, not claims
that the real-host runs passed. No worker needs staging or host access.


### Dashboard server contract (#1380 / #1481)

`POST /api/v1/docker/hosts/register-token` accepts `{org,name?}` and returns
`{hostId,registrationToken,command,expiresAt}`. The dashboard consumes
`{hostId,command,expiresAt}` and discards the extra bare registration token.
`command` uses the configured public origin and POSIX `/install-host.sh` with
`--token` containing only the five-minute single-use registration capability.
`expiresAt` is the database expiry, ISO UTC. Optional names are trimmed visible
strings up to64 characters. The host credential is never in command/argv/public
responses. Additional migration: `20261113160000_docker_host_names.sql`, applied
only by the authorized coordinator after the host-version migration. This server
contract is included here so the merged dashboard does not wait on the stacked
CLI follow-up. Existing `--service-install` real-host acceptance remains pending.

### Default model accounts on normal Docker launch (#1579)

Docker launches such as `armada new --provider docker --agent codex --host HOST_UUID`
can omit `--credential-id`. With an account omitted, the server uses the same compatible
personal-default policy as ordinary launches: a personal subscription marked as
default wins over a personal API key. Explicit account choices still win; an
invalid default or ambiguous personal choice fails rather than silently using a
different account. `--credential-version` requires an explicit account ID.

The server resolves and freezes the selected ID/revision before allocation. The
original caller request remains the retry identity; later default changes do not
repin an admitted sandbox or change a retry's billing account. The resolved pin
is stored separately from an omitted caller choice in the encrypted launch
manifest and the sandbox row. No template/delegated-access grant rules change.
Scoped children and Armada-access parents still require explicit account pins;
omission on those paths is refused, not silently billed to another account (#1579).

Coordinator verification after normal deployment: mark a personal Codex
subscription default while retaining a personal API-key account, launch on the
owned Docker host without `--credential-id`, and inspect the returned pin. Repeat
the same idempotency key after changing the default: it must return the same sandbox
without allocation/rebilling. An explicit API-key account must remain explicit.
This procedure is not evidence that live subscription auth has passed.

### Default machine limits (#1773, slice a)

Updated daemons report CPU count and physical memory in each poll. Every new
sandbox receives at most 2 CPUs, 4 GiB RAM (shrunk to the machine size) and
4096 processes. Memory swap equals memory, preventing an additional swap budget.
Snapshot builds use a request-scoped Buildx docker-container builder with the
same CPU/memory/swap budget; its process cap is applied before build work.
The builder is removed after each attempt; shared builders/images are untouched.
Buildx with the docker-container driver is required for snapshot builds.
The Docker client is invoked directly with captured output. The snapshot GitHub
credential reaches BuildKit as a scoped build secret sourced from the client
environment. Buildx's separate client process may receive stdin as a socket
that it cannot reopen as `/dev/stdin`. The daemon keeps only a bounded tail of
build stderr in memory and extracts fixed tool names for errors.

This first slice does not persist resource reports, enforce host admission or
provide overrides/UI. Those are subsequent #1773 slices; do not treat this as
capacity protection. Existing retained containers keep their creation limits.
Older daemons still poll without reports; updated daemons retry without the
additive report when an older server refuses it. Host ACKs remain machine facts,
not runtime readiness.

Coordinator-only proof after normal deployment and daemon upgrade: launch a
sandbox and inspect HostConfig NanoCpus, Memory, MemorySwap and PidsLimit. Build
a snapshot and inspect its request-scoped BuildKit container during the build,
then confirm its removal. Verify small-machine limits fit the host. No real-host
verification was performed by this change.

### Automatic capacity admission (#1773, slice b)

Apply `20261114130000_docker_host_resources.sql` through the normal authorized
deployment path before deploying the server. Authenticated daemon polls persist
CPU/memory observations; old daemons without observations retain unknown capacity
and no admission limit. No new JWT access is granted.

New allocations and wakes from stopped/idle-paused state check capacity while
holding the host lock. The automatic limit is the smaller of the 2x CPU budget
and memory budget after a 2 GiB reserve, minimum one. Pending starts reserve a
slot to prevent concurrent launches exceeding capacity. A stop request alone
does not release it: confirmed physical stop/delete or daemon TTL-stop proof
does. A failed logical startup is conservatively retained until physical stop is
proven. Full hosts return an immediate actionable conflict, not a readiness wait.
Historical request retries retain their original allocation without another slot.

Coordinator-only acceptance: on an upgraded host, launch to the computed limit,
then verify one more launch returns HTTP 409 with the host name and running/limit.
Stop one sandbox, confirm its physical ACK, and retry the rejected request.
Repeat by attempting to wake an idle-paused sandbox while the host is full;
it must remain paused, then wake after another sandbox physically stops.
Older-daemon unknown-capacity behavior remains supported. Overrides and dashboard
capacity display belong to slice (c), not this deployment. No real-host checks
were performed here.

### Capacity visibility (#1773, slice c1)

The host list API now adds observed hardware, effective automatic per-sandbox
limits, admission capacity and running reservations. CLI `armada host ls` and
`armada host ls HOST` (exact name or UUID, optional `--json`) show these values;
the dashboard host row shows running/capacity and its Facts show hardware,
limits and automatic/manual mode. Retained sandbox count is separate from
running reservations. Pending starts reserve slots until physically stopped,
so running/capacity includes these reservations.

An old server or daemon without hardware observations shows
“Unknown — upgrade the host” rather than zero capacity or an invented limit.
No new migration is added in this display slice; it depends on slice b's
resource-observation migration. Overrides and their daemon enforcement remain
the next #1773 slice, not a capability claimed by this display.
Coordinator-only check: compare CLI text/JSON and dashboard Facts with the
host's observed hardware and Docker inspection, then stop a sandbox and confirm
the running/capacity display changes after the physical stop ACK.

### Owner overrides (#1773, final implementation slice)

Apply `20261114140000_docker_host_limit_overrides.sql` via the authorized release
path before deploying this server. Upgrade every participating host daemon and
wait for its policy-version heartbeat before enabling overrides. Old daemons
without that capability keep automatic operation; once a manual override exists,
they receive cleanup jobs but no new starts/builds until upgraded.

The current host owner (a current organization member, not another admin) uses:

```text
armada host limits HOST --cpus 1 --memory 2g --max-sandboxes 4
armada host limits HOST --auto
```

HOST is an exact name or UUID. Omitted options preserve existing overrides.
`--auto` resets all overrides and cannot be combined with other options.
The dashboard offers the same owner-scoped controls under host resource limits.
CPU and memory must fit observed hardware (minimum 0.01 CPU / 6 MiB).
Automatic capacity retains the 2 GiB reserve and 2x CPU budget. A manual max can
use that reserve but cannot exceed total RAM / per-sandbox RAM or the 2x CPU
budget; memory is never deliberately overcommitted.

Stop all sandboxes and finish pending work/builds before changing CPU or memory;
only future starts and resumes receive those changes. Capacity-only edits are
allowed while running, but never below existing reservations. Host-row locking
serializes edits with launch/wake admission. Retained containers receive the
current policy through Docker update before resume, and new containers and
request-scoped builders use the same limits. Hardware shrink invalidating a
manual policy refuses new work while preserving cleanup; drain and reset using
`--auto` or the dashboard's Use automatic action.

Coordinator-only acceptance: on the owner's real host, stop running work, set
small CPU/memory limits through CLI, launch and inspect NanoCpus/Memory/
MemorySwap/PidsLimit, then stop/resume and inspect again. Verify a snapshot
builder's caps during a build. Launch to manual capacity, verify one extra
launch and paused wake are refused, raise capacity within hardware budget and
retry. Use dashboard edits and automatic reset and compare displayed mode and
running/capacity. Confirm another org admin cannot edit this owner's limits.
No deployment, remote migration or real-host acceptance was performed here.

### Durable receipt retention and capacity

The daemon compacts terminal stop/delete/build receipts and TTL receipts whose
expiry confirmation was acknowledged and any retained output capture has settled
once state reaches 1 MiB. Pending receipts,
uncertain machine outcomes without a terminal result, and active TTL obligations
remain in full. Each retired record retains the request identity, SHA-256 of the
exact operation/request/input fingerprint, and generation and machine fingerprint
digests. Retired request IDs replay their saved outcome on exact redelivery (including
snapshot image IDs); changed input is rejected. Neither path executes again. Retired create/bootstrap/build identities cannot be repeated for that generation
under a new request ID (resume remains available);
cleanup must still match its original machine fingerprint. Fences are never
evicted or aged out within an installation. Compaction retains a stopped
generation's receipt until exact-generation retention or deletion evidence is
durable, so the daemon can still discover and clean up the allocation.

On disk, full agent receipts occupy distinct entries in the counted `retired`
array. An older daemon preserves these entries when it compacts ordinary jobs.
It cannot replay them or accept a different request for their generation.
Agent retention entries stay in `actorRetention` so older cleanup cannot act
on them. The current daemon restores both lists in order and validates the
combined ledger on load. The active TTL list still includes agent obligations.

Admission stops at 16,384 total full receipts plus fences or 8 MiB of state for
non-cleanup jobs. Legacy installations receive a one-time cleanup ceiling of their existing
identity count plus 1,024 if higher; this ceiling is persisted, never renewed.
Another 1,024 identities and the remaining half of the 16 MiB
atomic state limit are reserved for stop/delete and local TTL confirmations.
This is a finite installation lifetime, not indefinite history eviction: at the
admission limit drain the host and replace its registration/installation. At
the cleanup limit use operator-controlled Docker cleanup, then retire the host.
Do not delete receipts, fences, or state to resume an existing registration:
doing so removes replay protection. Preserve the private state for investigation;
never copy it into a new installation or publish it (it contains the host token).
Disk-full or permission failures still require operator storage repair; reserved
logical capacity cannot repair unavailable storage.

### Available-machine automatic capacity (#1773 follow-up)

Apply `20261114160000_docker_available_resources.sql` through the authorized
release path before deploying the server, then upgrade the host daemon.
Polls use a background sample of Linux MemAvailable and CPUs in use, plus the current
registration's labelled running sandbox containers using
[Docker stats](https://docs.docker.com/reference/cli/docker/container/stats/).
The CLI's memory metric excludes inactive file cache. Linux MemAvailable includes
reclaimable memory. Armada credits back its working-set memory and CPU use to
avoid charging its running agents twice. Unrelated containers and host processes
consume the remaining headroom.
CPUs in use are the smaller of the one-minute load and the CPU time measured
from `/proc/stat` since the previous sample. The load alone counts blocked
(uninterruptible) tasks, which use no CPU but would hold a slot back for as long
as they stay blocked. The load is kept as is on the first sample, which has no
interval, when `/proc/stat` cannot be compared, and when at least 95% of the CPU
time was used: a saturated host also needs its queue counted.
Snapshot builders are conservatively treated as other work during their build.
Linux shares a completed scan for one second across bursts of polls. Up to 32
container stats requests run concurrently. A slow request occupies only one slot.
Until the first result, or if a refresh stalls for 60 seconds, the daemon
reports zero automatic headroom and shortens held polls to one second.

Headroom decreases immediately and recovers through a quarter-weight EWMA
on successful samples, snapping within 0.05 CPU /
16 MiB to avoid permanently losing an integer boundary slot. A failed
container scan can only reduce the last headroom estimate and credits no
container usage. Missing host measurements report zero headroom. Cleanup
remains available. HTTP refusals include the status code in daemon logs
without the response body.
These are estimates, not reservations against unrelated workloads; Docker's
per-container caps remain the enforcement boundary.

Automatic admission uses the smaller of total-hardware capacity and available
CPU/memory capacity, retaining the 2 GiB reserve and 2x CPU budget. It can be zero
on an entirely busy host, but never below already-admitted running/pending
reservations. Existing sandboxes are never killed or stopped by a lower sample.
The CLI and dashboard show e.g. `5/7 (2 held back: machine busy)`.
Explicit max-sandbox overrides remain an owner's deliberate capacity choice;
CPU/memory overrides without an explicit max still get automatic headroom-based
capacity. Automatic reset and its response use current observed headroom.

Old daemons with no availability report retain total-hardware behavior; their
next poll clears old availability values. New daemons fall back to the earlier
quota handshake if a preceding server rejects the new fields, preserving manual
limits during an upgrade. A full host returns HTTP 409 with `host_full` through
the normal control API. CLI JSON retains that code and both clients
provide stop/raise-limit guidance rather than claiming an unknown launch outcome.

Coordinator-only follow-up acceptance: on the verified owner host, compare idle
automatic capacity to capacity while an unrelated container consumes memory/CPU.
Confirm held-back slots and gradual recovery after freeing that workload, with
existing sandboxes untouched. Fill capacity and verify normal launch and idle
wake return `host_full`, including CLI JSON and dashboard refusal. Repeat with
an explicit manual max and with an old-daemon/preceding-server pairing.
No deployment, remote SQL, unrelated workload changes or real-host proof was
performed by this PR.

## Existing Docker snapshot parity probe (#2052)

The coordinator can verify an already-built snapshot with the existing staging
parity checker; this probe never builds a snapshot or an image. Add `snapshotId`
(the exact snapshot UUID) to the owned Docker entry in `ARMADA_SMOKE_CASES`, keeping
its existing `org`, `hostId`, harness, model and model-account ID. The snapshot
must be ready and available on that same host and organization, private and owned
by the caller. This deliberately narrow smoke-fixture prerequisite does not mean
org-visible snapshots are unsupported by the product. Discovery uses the caller's
server-filtered snapshot list and account identity; no owner ID is accepted from
the smoke configuration.

After normal deployment, with existing staging origin/token and consent:

```sh
ARMADA_SMOKE=create_real_compute bun scripts/post-deploy-smoke.ts --parity --only docker --feature launch-snapshot
```

The server must advertise its snapshot launch source and capability. The
probe launches via normal `sandbox/launch` with the selected `snapshotId` and
`hostId`. The owner-filtered sandbox inventory in the configured organization
identifies the launch by its external reference. The status response confirms the
exact snapshot, host and image. The probe also requires a finished answer and
confirmed stop/delete cleanup. Missing, unready or unavailable fixtures allocate nothing;
malformed or mismatched identity cannot pass. A rejected receipt with a known
sandbox ID is still journaled and cleaned up.

Unfiltered parity keeps its ordinary plain-image Docker launch unchanged and
reports the snapshot cell as not-run with a dedicated-probe-required reason when
configured (or fixture-not-configured otherwise). It never claims that a plain
image proved snapshot launch. Staging and release acceptance exclude Boat.

## Multiple Armada servers on one machine (#2169)

The CLI installer keeps an existing legacy installation untouched when installing
for a different HTTPS server origin. Additional instances use
`armada-docker-host@<sha256-of-origin>` for their binary and private state
directory. Their systemd unit uses the same name plus `.service`. On macOS,
their launchd label is `co.thevibecompany.armada-docker-host.<sha256-of-origin>`.
Each has independent registration credentials, durable receipts and runtime cache.
The daemon's existing installation-ID and host-ID ownership labels scope container,
volume and snapshot operations, including cleanup; shared images remain shared.

Use `armada-docker-host@<sha256-of-origin> status --instance <sha256-of-origin>`
to inspect a named installation, or substitute `uninstall` to remove it.
An old legacy daemon's origin is read from its private state when status does not
yet expose it. Unreadable registration refuses installation before reading or
exchanging the new one-use token; repair the existing local installation first.
Managed daemon commands also accept `--instance SHA256_SERVER_ORIGIN`.

Capacity is computed independently per registration from the same machine.
Availability sampling treats other instances' workloads as unrelated machine
load; admission reservations are not coordinated across servers. Simultaneous
starts can therefore compete; use conservative per-host overrides as needed.

Coordinator acceptance (not performed here): run the production one-click
installer while staging remains connected; check both dashboards, launch one
sandbox from each and verify distinct ownership labels and state. Stop/delete
through each server, uninstall production with `--server`, and confirm staging
still runs. No production mutation or deployment was performed by this change.

### Diagnosing an immediate normal-launch refusal (#2239)

Normal CLI launch goes through `sandbox/launch` in `launch-control.ts`, then
`docker-launch-placement.ts`: retained receipt lookup, official image, personal
account defaults, membership/actor epoch, credential resolution, skill/MCP
defaults, and finally the transaction that reserves the sandbox and queues
the shared launch job. The job dispatches host work after admission commits.
The former outer catch silently wrapped dependency exceptions and most
`LaunchError` credential refusals in a receipt-bearing `unavailable` error;
`api-failure.ts` projected that as `outcome_unknown`, even before allocation.
This explains the fast, silent symptom but does not identify which production
dependency threw without production evidence.

Look for `docker_launch_failed` with its stable `reason`, typed `code` and
`dispatchPossible` fields. Raw dependency diagnostics are deliberately omitted.
Pre-reservation errors now retain definite categories; an uncertain reservation
commit or an existing receipt still requires inspection with the same request ID.

Production prerequisites to compare with the passing staging environment:

- Both Docker flags and the same-build architecture-specific manifest above;
  placement advertised true implies bootstrap construction succeeded at startup.
- The release's generated `packages/core/src/official-sandbox-image.json` must
  match the server version and contain the published GHCR digest. A source build
  deliberately uses the immutable source fallback, not a per-org image setting.
- Same-build runtime artifacts under `ARMADA_RUNTIME_ARTIFACT_DIR` (default
  `/opt/armada/runtime-artifacts`), manifest digests and published harness bundles.
  Bootstrap/enrolment needs the normal encryption key and public HTTPS server
  origin, reachable from the container for artifact download, enrolment and
  runtime WebSocket dial-out. Docker does not use Modal's authenticated tunnel
  or require `ARMADA_MODAL_DIALOUT`.
- Applied existing schema and matching `members`/`mcp_actor_epochs` rows for the
  launching user/org; active host installation in that org; usable user/org
  model account and current revision; skill/MCP defaults and their referenced
  resources. No Docker-specific first-launch organization seed is required.
  Do not repair rows blindly: diagnose the logged phase first.
- Staging smoke supplies its own org, account and registered host and explicit
  image for historical preview probes. Those do not configure production.
  Normal launch uses the server's official image. An online fresh registration
  proves polling/authentication, not any of the above runtime prerequisites.

After release, the coordinator must retry the owner's normal CLI launch with
its original body and idempotency key, inspect any retained reservation first, then verify
host create, runtime enrolment/readiness and an actual harness reply. Neither
unit tests nor passing staging probes establish that production is configured.

### Official image retention

The daemon performs an offline, hourly best-effort image sweep, removing at most
one superseded official image per sweep. It keeps the two newest locally present
official image generations (by Docker creation time), every container's image,
and every image with a descendant (including user snapshots). Only images whose
registry digests belong exclusively to `ghcr.io/the-vibe-company/armada-sandbox`
are candidates; foreign tags and snapshot ownership labels exclude an image.
Registry provenance identifies these shared release images, which do not carry
per-registration container labels. Unproven dangling images are left alone.
There is no global prune, forced removal, snapshot deletion or foreign-image
cleanup. Docker's non-forced removal provides the final concurrent-use guard.
If a sweep fails, the daemon waits until the next hourly sweep to try again.

### Retention controls and visibility

`armada host ls HOST` (also `--json`) and the Machines → Docker hosts panel show the
last reported retention delay and next local cleanup deadline, with the host's
last check-in. No reported deadline means none has been reported, not proof
that the disk is empty. Offline hosts continue enforcing their saved policy.

The member who added the Docker host can save retention in seconds in the
Machines → Docker hosts panel or with `armada host retention HOST 7d`
(a duration such as `0`, `90m`, `12h` or `7d`). Use 0 for next-sweep cleanup.
The maximum is 365 days. Other members, including other admins, cannot change
this machine policy. A saved request is applied and persisted at the daemon's
next check-in; the panel distinguishes requested from reported settings.
Changing the delay adjusts existing pending retention deadlines too; shortening
it can immediately make stopped sandboxes eligible. Until the daemon reports
its new deadlines, the server clears the old next-cleanup display rather than
inventing a deadline. Snapshots remain outside automatic sandbox retention.

Deploy the new retention-control schema and server before updating daemons.

Once a server-requested retention policy has been received, it takes precedence
over the installer/environment default even across daemon restarts. Before any
server override, changing the environment default shifts existing deadlines by
the policy delta, preserving their original stopped age.

### Disk visibility and launch floor

Hosts report unprivileged available bytes on the Docker data filesystem at each
check-in. `armada host ls HOST` and the Machines → Docker hosts panel show that observation
and the default **10 GB** floor (10,000,000,000 bytes). An unavailable observation
is shown as unknown, never as zero or invented free space. Reports are as fresh
as the host's last check-in, not a reservation or a guarantee of launch success.

Server admission refuses known-below-floor hosts before dispatch. The daemon
also takes a fresh measurement before create and new snapshot builds,
before image pulls/builds can consume space. Unknown measurements fail closed
locally with a safe disk-space diagnostic; stop/delete/expiry and retention
cleanup remain available. Retained resume also requires fresh disk proof; a low-disk
refusal identifies the disk floor rather than a runtime artifact failure.
A pending snapshot build recovery does not allocate
new space and is not gated. The floor is a preflight, not a disk quota or a
prediction of how much an arbitrary image/build will consume.

Measurement uses `docker info`'s DockerRootDir and filesystem available blocks,
not HOME's filesystem or total unallocated blocks. The daemon must have access
to that path on the same host; remote TCP/SSH Docker contexts cannot be measured
locally and are refused safely. No privileged fallback, prune or unrelated
resource deletion is performed. Deploy the additive schema/server support before
upgrading daemons; older servers can still receive retention and capacity data
without the new disk field.

### Cleanup after registrant removal or host revocation

Removing the registrant's membership or revoking a host blocks new launch work,
not physical reconciliation. The existing credential remains bound to the host
and installation for already-bound physical facts and authorized stop/delete jobs.
Keep the daemon and its state directory until TTL/retention cleanup reports reach
the server. A remaining organization admin can request stop/delete of retained
allocations. Unregister waits for physical cleanup; it is not proof of removal.
If polling is denied, ask an organization admin to restore membership for normal
operation or request cleanup of retained allocations; do not erase daemon state.

Revocation and registrant removal also retire queued work the server can no
longer dispatch, so a sandbox cannot stay `starting` with its capacity slot held
forever. The server marks a queued create/bootstrap/resume `failed` with
`DOCKER_LAUNCH_FAILURE_MESSAGES.hostUnavailable` and releases its reservation;
a queued snapshot build fails as `Host retired before snapshot publication.`.
Cancellation is server intent, not machine evidence: it never writes
`stopped_at`/`deleted_at`, and a later host receipt still wins (a completed
create restores the reservation until a stop, delete or expiry proves physical
exit). Queued stop/delete jobs stay dispatchable through the retained credential.
The same retirement runs from a denied poll, so a host removed from the
organization reaches this state without an admin action.

### Independent physical expiry

The run process starts a physical-only sweep immediately and every ten seconds,
independent of mailbox execution, image pulls, runtime installation and hourly
image cleanup. Sweeps do not overlap. Each sweep checks all durable active
generation identities concurrently through the executor's exact ownership and
expiry checks; a failed inspection never authorizes a stop. Docker command
latency and host/daemon downtime still bound enforcement, not a hard real-time
deadline. This lane never writes the state file or contacts the server. The
mailbox subsequently observes the stop and persists/reports its proof;
server acknowledgement can therefore lag physical enforcement during slow work.

The mailbox rotates its own TTL work across generations. A failed ledger write
does not prevent a physical expiry attempt, but the daemon publishes proof only
after saving it. The mailbox retries saved physical-cleanup and expiry reports
after local physical work, rotating the report cursors across restarts. Retained
output capture has a separate per-host lane with one archive read/upload in
flight. When opening an older ledger without an active TTL list, the daemon
reconstructs the list from receipts and keeps the obligation for a retained
resume when compacted receipts cannot establish stop/resume order.

### Diagnosing older daemons (#2540)

A daemon installed before self-update support needs a one-time upgrade. Upgrade on the
Docker machine using the current CLI: run `armada host add` from a signed-in
client for the same server, then run its generated installer command on that
same Docker machine. The installer verifies the published binary, preserves the registration and
private state, and restarts the existing user service. A service restart alone
runs the same installed binary. Until upgraded, a host continues its old policy.

Source audit of tag `v2.46.0` against the incident report:

- `daemon.ts` already defaults retention to 86,400 seconds. It schedules deletion
  from the first physical stopped observation, not from creation or TTL expiry.
  `docker-machine.ts:stopIfExpired` only stops the container; it does not remove
  the container or home volume. Therefore expiry is not a deletion deadline,
  and a sandbox stopped the previous morning can legitimately remain the next
  morning until that separate retention deadline. The deterministic offline
  retention test in `packages/docker-host/test/daemon.test.ts` proves this
  distinction and deletion only at the deadline.
- That tag's `native.ts` poll has no retention or disk telemetry; its `main.ts`
  does not wire a disk sampler and its machine executor has no disk floor.
  Thus a 2.49.6 server cannot enforce a disk floor from that host's null report.
  Null retention telemetry is not evidence that retention cleanup is absent.
- The reported count of 52 expired stopped sandboxes alone cannot prove that
  their 24-hour stopped-observation deadline passed. Establishing why any
  particular allocation exceeded that deadline requires its daemon state,
  receipts, labels and ownership/cleanup errors. Do not infer deletion authority
  from server expiry or shorten retention to mask missing evidence.

Part 1 left deletion policy unchanged. Part 2 below builds on the durable
resume fencing merged in #2534 and bounds default retention by expiry.
An older daemon must be upgraded once to a release with self-update support.

Stopped workspace usage is an approximate, read-only observation of writable
container layers plus attached named volumes for this installation's
exited/dead/created containers. Shared attached volumes are counted once. Volume
sizes come from `docker system df` (the Engine `/system/df` data); volume inspect
does not include usage. Docker rounds volume sizes; this is not a
reclaimable-space guarantee and excludes detached volumes. The scan inspects
only the required container fields in batches of 50 to stay within the CLI's
output and timeout bounds. It requests only volume rows from the disk usage
report, so unrelated image, container, and build cache rows consume none of
the output budget.
The daemon caches the scan for one minute; unsupported or unreadable inventory
is unknown. CLI and Machines display it alongside free disk and version guidance.
Deploy migration `20261117080000_docker_host_stopped_disk_observation.sql` and
the server through the normal release process before upgrading host daemons.
No migration or deployment was performed during this implementation.


### Disk-pressure reclamation (#2540 part 2)

Every mailbox iteration measures free space. Below the existing 10 GB floor,
cleanup reclaims stopped/failed owned allocations oldest first (Docker finished
 time when available, otherwise the durable observed stop age). It rechecks free
space after each deletion and stops once the floor is restored. Only then may
unreferenced official images be removed, under the existing two-generation
retention rule. User snapshots and foreign resources are never pruning targets.
Running/starting allocations and queued or durably claimed resumes are protected.
Cleanup authorization and its reason are saved before physical deletion; reports
retry after disconnection. Each iteration polls before deleting a retained
allocation so queued resume or bootstrap work can protect its generation even
when a different job is first in the mailbox. Offline cleanup still runs.
An already-deleted allocation keeps its pending cleanup report. An uncertain
Docker inspection never authorizes deletion. Sandbox status records `retention_elapsed` or
`disk_pressure`, displays the workspace loss, and refuses resume with that cause.
Old daemons can continue reporting without the optional reason and retain the
outdated-version guidance from part 1. Upgrade daemons to enable pressure cleanup.
The cleanup-reason migration must deploy before the new server accepts reports;
no migration was applied during development.

Default retention is the earlier of 24 hours after the first observed stop and
the allocation’s immutable expiry. Explicit retention overrides
keep their configured duration, including beyond expiry. Policy updates preserve
the observed stop age; default cleanup still respects durable resume fencing.

Owner decisions remain open: keep or shorten the proposed 24-hour retention,
and whether to warn users before reclamation. Measured on the affected 930 GB
host: 136 exited containers and 217 volumes held 1.17 TB (520 GB reclaimable);
after manual cleanup, free space fell from 411 GB to 242 GB in six hours with
57 stopped sandboxes, approximately 3 GB each, inside the 24-hour window.

Modal stops retain workspace storage for resume under its existing lifecycle;
Boat stop retains disk/conversations as described in the provider contract.
Neither provider shares this host's local disk admission boundary; no provider
lifecycle changes are included here.

### Mailbox latency (#2561)

**Root cause.** The daemon slept 20 seconds after every iteration and handled
one job per poll. A launch is two jobs (create, then bootstrap), so it waited up
to 20 seconds for the create and another 20 seconds after it for the bootstrap.
All jobs on a host ran one after another, so concurrent launches on one host
started about a minute apart.

**What changed.** The host still opens no inbound port.

- **Held poll.** The daemon sends `waitSeconds: 20`. The server rechecks the
  mailbox every second and answers as soon as a job or an unacknowledged resume
  claim exists, or after 20 seconds with `job: null`. The recheck is a single
  read-only query; the full poll (host reconciliation and heartbeat writes)
  runs at the start and again only when the recheck finds something, so an
  idle host costs one write transaction per hold, as before. The recheck is
  broader than the poll, which also applies admission refusals and job order. If
  the full poll it triggered finds nothing to hand out, the server does not
  recheck again in that hold, so such a job costs at most one more full poll per
  hold. The response
  carries `held: true`. Older servers refuse the field with a 400; the daemon
  then uses the previous poll body, keeps its 20-second idle period and runs
  jobs one at a time, because such a server cannot exclude running work.
- **Drain.** After taking a job, or after a held poll ends, the daemon polls
  again at once. It pauses 20 seconds only after a failed iteration, against a
  server that cannot hold a poll, or when the server can only re-deliver work
  that is already running here. When a held poll returns, the daemon checks the
  job against the operations still running at that moment, so a bootstrap
  returned after its create finished during the hold is admitted at once. A
  job refused because its sandbox (or a build) was running is polled for again
  at once if that operation finishes before the daemon would pause.
- **Snapshot builds against an older server** run inline as before and keep
  the 10-second background tick, so stop, TTL and retention work continue
  during the build.
- **Concurrency.** Up to four machine operations run at once
  (`DOCKER_HOST_CONCURRENT_JOBS`). The daemon reports their request IDs as
  `running`. The server never hands out a running job, a later job of the same
  sandbox, or a second snapshot build while one runs, so each sandbox stays
  serial. A reported job blocks only until its completion is recorded: the
  daemon completes jobs while a poll is held, so a bootstrap or stop queued
  behind a create that just finished is handed out on the next recheck, not
  after the hold. A held poll therefore omits `skipSnapshots`, which could not
  change during the hold; the server serializes builds from `running`. The
  server also records an outcome without the host when it cancels queued work
  (revocation, owner removal, snapshot build expiry), so the daemon does not
  rely on the server alone. It does not admit a job of a sandbox, or a snapshot
  build, while one of its own operations for that sandbox, or a build, is still
  executing, and the server delivers that job again later. Docker's
  per-container limits and the server's capacity admission still bound what
  runs.
- **Durable protocol unchanged.** Every ledger read-modify-write (admission
  receipt, resume-claim acknowledgement, retention, TTL, completion) is
  serialized per state file. Only the machine operation and the held poll run
  outside that section. While jobs are running, the ledger is saved before the
  poll and reloaded after it. If that save fails, the iteration ends before
  polling, because a later write of the unsaved copy would erase a completion
  saved during the poll. A receipt is still saved before its operation starts, replay fences
  and the resume-claim protocol (#2534) are untouched, and a job re-delivered
  while it is still running here is skipped, never recovered as uncertain.

**Why create and bootstrap stay two jobs.** Bootstrap admission requires the
completed create job as its authority, runs capacity admission, and only then
issues the single-use enrolment ticket. Merging them would change the receipt
identity and the replay fences. With a held poll, the bootstrap is taken within
about a second of its enqueue, so the merge would save little.

**Before and after (idle mailbox wait, from the protocol, not a measurement).**

| Stage | Before | After |
| --- | --- | --- |
| Create picked up after enqueue | 0 to 20 s (10 s on average) | up to 1 s (server recheck) |
| Bootstrap picked up after create completes | 20 s (daemon sleep), plus the launcher's 250 ms check | up to 1 s, plus the launcher's 250 ms check |
| Second launch on the same host | waits for the first launch's jobs and sleeps | runs alongside, up to four operations |

The per-stage launch timings of #2560 measure the real effect on staging once
that ticket lands; this change does not add its own timing.

## Runtime installation and bootstrap

The host durably fences each bootstrap or resume job before starting the runtime.
It uses the same installer for a fresh machine and after resuming a retained
allocation. The installer verifies the pinned public artifact's origin, size
and digest before copying the binary from the private cache. Installation and
bootstrap errors exposed by the host omit transport and Docker diagnostics.

The non-interactive launcher takes the enrolment payload on private stdin.
The background process disconnects its output before the Docker exec shell
exits. The runtime owns dial-out enrolment and harness setup.

## Shared verified artifact cache (#2562)

Without a shared cache every sandbox downloaded, verified and extracted its
harness archive into its own fresh volume (about 20 s between `enrolled` and
`harness_started` on one measured production launch). Design: share the
public, self-verifying unit, the digest-named archive, not extracted trees,
so a sandbox keeps today's guarantees without trusting the host or image.

- After each successful bootstrap the daemon, in the background, fetches
  `GET /api/runtime/artifact-sets/<runtime sha256>`: the public digests and
  sizes of the harness archives and OpenCode binary deployed with that runtime.
  Unknown digests and older servers return 404 and nothing happens. The mailbox
  can complete bootstrap while the background warm-up runs.
- Each artifact is verified through the shared installer (fixed HTTPS origin,
  no credentials or redirects, exact size and SHA256) into
  `<state>/artifact-cache-private`, then published atomically as a mode 0444
  file in `<state>/artifact-cache` (mode 0755; public bytes only). Runs are
  serialized. The small set is re-read on every bootstrap, so a redeploy that
  changes only archives is picked up; a changed set prunes entries named by
  neither it nor the previous set.
- New containers bind-mount that directory read-only at
  `/opt/armada/artifact-cache`. The daemon recreates the directory before
  every create/start. The mount uses the canonical state path. If the path
  contains Docker mount-field separators or the engine refuses the bind (for
  example, with confinement or a remote engine), the container runs without
  it. Ownership always accepts that exact read-only bind as the only extra
  mount, even when preparation fails;
  containers created before the upgrade keep their single home volume and
  download as before.
- Do not roll a host back to a daemon older than this change while containers
  with the bind exist: older daemons require exactly one mount and cannot stop
  or delete them. Upgrade forward instead.
- Inside the sandbox the runtime copies a matching archive into its private
  cache instead of downloading it, then extracts with the usual inventory checks.
  Extraction and verification remain per sandbox; only HTTP is removed. The
  first launch of a new deployment on a host still downloads.

Uninstall removes both cache directories with `runtime-cache`. Upgrade the
daemon to enable the cache; the server route needs no migration.

Modal and Boat: neither image carries a warm cache a new sandbox can use. The
enrolled root is `/home/user/.armada-runtime/<sandbox id>`, so any cache in a
snapshot belongs to another sandbox ID, and Modal snapshot finalization removes
`/home/user/.armada-runtime` before capture. Both download per launch; this
change does not alter their images or lifecycle.

## Docker host regression fixtures

Daemon restart fixtures simulate a fresh iteration from saved state. Receipt
compaction cases exercise the production compactor. The persistence size test
checks that a successful oversized save is readable and a rejected save leaves
the previous state readable. Mailbox cases use explicit gates to order poll
responses, completion, acknowledgement loss, and replay without timing delays.

The runtime install tests cover how the host invokes the shared installer.
The launcher test substitutes a local executable for the installed runtime and
runs the actual shell script. A separate file descriptor observes only a digest
of the enrolment input. The service upgrade fixture uses writable shared memory
where available to exercise real fsync and rename without adding load to the CI
runner's backing disk.

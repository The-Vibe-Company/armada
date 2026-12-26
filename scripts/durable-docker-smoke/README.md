# Manual durable Docker smoke

Only the coordinator should run this against a disposable, isolated local
Armada installation after Docker durable volumes are enabled. Provision a real
database, trusted TLS, a registered daemon with room for two concurrent actors
and a fresh active template. Keep the template free of secrets.

Bake [actor.mjs](actor.mjs) as `/app/actor.mjs` with Node on PATH. Bake the
marker as `/app/image-id` outside the state mount. Both files must be readable
by UID 1000 and immutable to the actor. Pin the following template revisions
with otherwise identical definitions.

| Revision | Host | Snapshot marker |
| --- | --- | --- |
| 1 | Test host | `image-A` |
| 2 | Same host, different ready snapshot | `image-B` |
| 3 (optional) | Another registered test host | Never launched |

Supply these variables through the environment. Keep the ephemeral token out
of command arguments, files and logs. Trust the local CA before starting Bun.
Leave TLS verification on and `BUN_CONFIG_VERBOSE_FETCH` unset.

| Variable | Value |
| --- | --- |
| `DURABLE_SMOKE_URL` | Explicit HTTPS origin on localhost, loopback or an RFC 1918 IPv4 address |
| `DURABLE_SMOKE_TOKEN` | Disposable service token authorized for this test organization |
| `DURABLE_SMOKE_ORG` | Organization UUID |
| `DURABLE_SMOKE_TEMPLATE` | Template UUID |
| `DURABLE_SMOKE_CROSS_HOST` | Set to `1` to require revision 3 and test refusal even with definition changes allowed |
| `DURABLE_SMOKE_PAUSE` | Set to `1` to pause after both agents first detach |

Run `bun --no-env-file scripts/durable-docker-smoke/run.ts` from the repository
root. At `PAUSED`, restart the isolated daemon or server, wait for readiness,
then press Enter or send SIGUSR2 to the Bun process. SIGINT and SIGTERM request
cleanup. The script runs the source CLI in process, passes events through
`--payload -`, checks REST replays and waits for timed idle after each wake.
It attempts to archive every agent it created even on failure. Archive receipts
confirm acceptance. Verify asynchronous container and volume removal separately.

## Actor protocol

The runtime supplies `ARMADA_ACTOR_ID`, `ARMADA_ACTOR_PORT` and `ARMADA_STATE_DIR`.
The actor serves `GET /health`, `POST /events` and `POST /drain` on loopback.
Send event type `step` with fields `actorId`, `nonce` (unique per actor),
`counter` (start at 1 and increment by one) and `expectedImage` in the payload.
Keep the nonce across wakes. Each distinct step needs a new idempotency key.
The first step exclusively creates `counter.json` in the state directory.
It stores a digest of actor identity and nonce plus one key digest per step.
Replaying the same step and key succeeds without advancing. A different key
for that counter, missing prior state, wrong identity, nonce or image fails.
Only successful checks return HTTP 204. Observe the terminal receipt by
replaying the same event to the public API.

Run `node scripts/durable-docker-smoke/check.mjs` for offline actor checks
and `bun --no-env-file scripts/durable-docker-smoke/check-config.ts` to check
the local-only guard. Neither command opens a socket or starts a child process.

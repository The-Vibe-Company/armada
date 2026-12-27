# Manual durable Docker smoke

Coordinator only. After Docker durable volumes are enabled, provision an isolated
local Armada server with real PostgreSQL, trusted TLS, a registered daemon with
two free slots and a fresh template without secrets. Bake [actor.mjs](actor.mjs)
at `/app/actor.mjs` with Node on PATH. Bake `/app/image-id` outside the state
mount. Both files must be readable by UID 1000 and immutable to the actor.
Pin ready snapshots with otherwise identical template definitions.

| Revision | Host | Image marker |
| --- | --- | --- |
| 1 | Test host | `image-A` |
| 2 | Same host, different snapshot | `image-B` |
| 3 (optional) | Another available test host | Never launched |

Keep the ephemeral token out of arguments, files and logs. Trust the CA before
starting Bun. Leave TLS verification on and `BUN_CONFIG_VERBOSE_FETCH` unset.

| Environment variable | Value |
| --- | --- |
| `DURABLE_SMOKE_URL` | HTTPS origin on localhost, loopback or an RFC 1918 IPv4 address |
| `DURABLE_SMOKE_TOKEN` | Disposable service token authorized for this test organization |
| `DURABLE_SMOKE_ORG` | Organization UUID |
| `DURABLE_SMOKE_TEMPLATE` | Template UUID |
| `DURABLE_SMOKE_CROSS_HOST` | Set to `1` to test revision 3 with the same definition-change flag as the successful update |
| `DURABLE_SMOKE_PAUSE` | Set to `1` to pause after both agents first detach |

Run `bun --no-env-file scripts/durable-docker-smoke/run.ts` from the repository
root. At `PAUSED`, restart the isolated daemon or server, wait for readiness,
then press Enter or send SIGUSR2. SIGINT and SIGTERM request cleanup.
Only validated HTTP 201 create receipts authorize archive. After ambiguous creation,
up to three list reads are diagnostic only. An unresolved result fails the run and
requires isolated lab cleanup. Verify asynchronous container and volume removal separately.

## Actor protocol

The actor uses `ARMADA_ACTOR_ID` and listens on loopback at `ARMADA_ACTOR_PORT`
for `GET /health`, `POST /events` and `POST /drain`.
Send `step` with `actorId`, a stable per-actor `nonce`, `counter` starting at 1
and `expectedImage` via `--payload -`. Use a fresh idempotency key for each step.
The first step exclusively creates `counter.json` in `ARMADA_STATE_DIR`.
Key digests count accepted steps. Replaying a step with the same key is safe.
A new key for step 1 and a foreign nonce each record a rejection key digest.
Use event type `confirm` for the next step, adding the two rejected keys as
`duplicate` and `foreign`. Only a matching record for both permits HTTP 204.
Replay the identical event via REST to observe the terminal receipt.

Offline checks run without sockets or child processes using
`node scripts/durable-docker-smoke/check.mjs` and
`bun --no-env-file scripts/durable-docker-smoke/check-config.ts`.

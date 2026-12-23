# Production readiness and database budget

## Incident #922: evidence and limits

The incident reported two starts four seconds apart, session pooler admission
failure (EMAXCONNSESSION, pool_size 15), and recovery on redeploy with identical
code. This is consistent with connection exhaustion, not proof of which
container held each connection. No production logs/settings were accessed in
this change; confirm live settings and connection counts with the operator.

Code audit: startServer constructs one bunSql shared by auth, control, MCP,
snapshot build jobs and invitation/lifecycle workers. Previously the main
Bun.SQL used its default maximum (10), plus a separate autonomous pool of 2:
up to 12 per process, 24 for two overlapping deployments, already over 15.
Construction is lazy; first boot SQL is MCP invalidation draining. Concurrent
worker/request traffic can expand the main pool at steady state. Workers do
not create their own database clients.

The validated server setting **ARMADA_DATABASE_POOL_MAX=N** sets the main
pool size (safe integer >= 2, default **3**). One additional autonomous
connection is fixed separately. Default three is a conservative single-replica
admission budget, not a measured steady-state throughput guarantee; raise it
only after measuring request/worker queue latency and auditing overlap.
With a 15-session pooler, require **(N + 1) × overlapping processes +
migration connections <= 15**, including other clients/admin headroom.
At the default each server is capped at **3 main + 1 autonomous = 4 connections**.
The autonomous connection is deliberately separate: credential refresh claims
must not queue behind transactions waiting on them. Two overlapping processes
use at most 8, three use 12. Budget one migration connection separately: 13 of
15, leaving two for administration. This is a single-replica budget, not a
guarantee for arbitrary overlap or other clients. Audit all clients sharing the
pooler user before increasing replicas. Idle connections close after 30s;
connection establishment times out after 5s. Graceful server stop drains workers
before closing both pools.

Stay on session pooling for this fix. Switching to transaction pooling would
need a separate audit of prepared statements and session/transaction semantics;
it is not required to fit this budget.

Boot retries only transient connection admission/unavailability errors, including
Supavisor EMAXCONNSESSION/EMAXCONN messages wrapped by Bun as
code ERR_POSTGRES_SERVER_ERROR with errno XX000, for approximately 120s (plus the final
in-flight connection attempt). Backoff starts at 250ms and caps at 5s. Only boot
invalidation draining is replayed; API writes/transactions are never retried.
Permanent SQL/auth/config errors fail immediately. Diagnostics never log driver
messages. Exhaustion closes the pools and exits for platform restart.

## Runtime HTTPS fallback (#4803)

A runtime that lost its websocket polls `/api/runtime/poll` and checks `/api/runtime/session`
every 20 seconds until its jittered redial (5 s doubling to 5 min), so a restart does not leave
the fleet on HTTPS nor bring every runtime back in the same second. Both routes share one in-memory lane of **max(1, N - 2)** main-pool
connections (1 at the default N = 3), so durable wakes, launches and `/healthz` keep at least
two. Past the lane, requests wait in memory, never in the pool queue. An idle poll turn and a
session check are one read-only statement over the same member, Docker host, epoch, protocol
and generation fences; only a queued command opens the locked delivery transaction, which gives up on a row lock
after 2 seconds (the runtime retries) instead of holding the lane; a request abandoned while
waiting for the lane leaves it without running. An idle
poll re-reads every 5 seconds (1 second while LISTEN is unhealthy), the former revalidation
period. `bun packages/mcp-server/test/runtime-fallback-load.ts` models 150 runtimes falling back at once on a
pool of three; pass `--root` to compare another checkout and `--dialout` to run the runtime's
own transport, which reports how many runtimes are back on the WebSocket.

## Railway rollout prerequisites (operator, no changes applied here)

The original incident fix replaced a 30-second readiness window and ten
failure restarts with 180 seconds and ALWAYS restart. Current settings are owned
by [.railway/railway.ts](../.railway/railway.ts), not the removed railway.json.
Complete the owner-only [IaC cutover](../.railway/README.md) in staging first;
`railway up` uploads source but does not apply those settings. Specifically, Railway's **restartPolicyType: ALWAYS** needs a
paid plan; Free/trial supports ON_FAILURE only, capped at ten restarts. On that
plan this ALWAYS configuration is unsupported and must not be assumed to take
effect: the operator must upgrade or explicitly choose ON_FAILURE (then another
outage can exhaust ten retries and remain crashed). The 180s healthcheck timeout
is not the setting requiring a paid plan. /healthz is not served until initial SQL draining
succeeds. Verify the effective service config uses this file, PORT matches the
listening port, no attached volume forces serialized teardown, and no UI/env
override shortens readiness. Do not delete the last healthy deployment manually.

Railway only switches traffic after a successful health check; it does not
continuously monitor that endpoint. Current IaC declares 180-second overlap and 30-second draining. Include that
overlap in the connection budget above; do not assume promotion immediately
removes the old process. Verify the effective live overlap/draining settings and
any overrides in the intended environment. Config alone cannot
prove the historical teardown cause; sanitized deployment logs are needed.

References: [Railway readiness](https://docs.railway.com/deployments/healthchecks),
[restart policy](https://docs.railway.com/deployments/restart-policy),
[teardown](https://docs.railway.com/deployments/deployment-teardown),
[Bun SQL pooling](https://bun.sh/docs/runtime/sql).

## Independent production smoke and alert

Post-deploy compute smoke belongs to the serialized pinned staging workflow,
not deployment-status events. Missing required staging configuration fails closed;
there is no successful no-op or production gate bypass. See the current
[deployment policy](releasing.md#deployment-policy-1547) and
[smoke reference](post-deploy-smoke.md). A staging smoke pass is not an independent
production uptime signal; keep the public health monitor separate.

Production health now probes the public production API /healthz on all matching
production deployment statuses, manual dispatch, and every five minutes. It
requires a successful HTTP response and Armada JSON readiness, rejects redirects, has
a 10s timeout, and requires no token or billable compute. It defaults to the
production API origin documented in dave-onboarding.md. Repository variables
ARMADA_PRODUCTION_ORIGIN and ARMADA_PRODUCTION_DEPLOYMENT_ENVIRONMENT may
override the origin and Railway event environment (default armada / production).
Verify that event name against actual Railway payloads. The schedule runs
independently of event routing and staging.

Release and Rollback also publish a GitHub `production` deployment. Their
[environment URL](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idenvironment)
points to the exact commit selected for the hosts. Terminal deployment events
with that URL trigger the same independent health job. The configuration
preflight shares the environment but has no target URL. Keep the Railway
override separate from the GitHub environment name.

Failures fail the workflow and open one deduplicated GitHub incident issue.
Operators must enable Actions failure notifications and subscribe to repository
issues; an issue is durable evidence, not a guaranteed paging integration.
Close the incident after recovery; a later outage opens another. GitHub schedule
delivery can be delayed, so this is not a strict five-minute SLA. Configure an
external uptime pager for a guaranteed escalation SLA. No live probe, deploy,
migration or alert creation was performed while developing this PR.

## Connection residence during GitHub operations

GitHub refresh/profile HTTP must not run inside a database transaction. The
owner queue serializes same-process work without reserving a connection; a
durable consumed-refresh fence and compare-and-swap publish protect replicas.
A competing replica may receive unavailable while rotation is pending, rather
than holding a session waiting on GitHub. Reconnect can progress during HTTP;
stale publication cannot overwrite it. A consume-fence loser re-reads the
connection once and returns retryable unavailable. A changed token needs only a
retry; an unchanged token asks for a short retry and, if the problem persists,
reconnect under dashboard Your connections to recover a permanently uncertain refresh.
Uncertain refresh is never replayed. See [GitHub reconnect safety](github-app.md#reconnect-cache-deployment-585)
for the full ordering and validation mechanism.
Database queries/short publication transactions still queue behind DB work.
Snapshot build workers share the main pool; locks/transactions may hold
sessions while awaiting other database locks. No throughput or saturated-live-
pooler validation is claimed here.

## Coordinator post-merge checklist (not performed by this PR)

1. In live Railway settings confirm effective /healthz, timeout 180 seconds,
   and restartPolicyType ALWAYS; verify paid-plan support, PORT, overlap 180,
   draining 30 and overrides after the reviewed IaC cutover.
2. Dispatch Production health manually once and confirm it passes.
3. Confirm Railway's deployment_status environment is exactly armada / production
   (or set ARMADA_PRODUCTION_DEPLOYMENT_ENVIRONMENT to its actual value).
4. Safely verify the boot retry diagnostic against a deliberately busy pooler
   in an approved non-production environment, or record **unverified**.
   Live/saturated-pooler boot retry is currently **unverified**.

Successful deployments read `packages/core/package.json` through the GitHub
Contents API and check both the version and the full commit against `/healthz`.
Use the marked commit for a release, recovery or rollback because the workflow
can run on a different commit. Railway events use the deployment SHA.
Missing or invalid identity fails the probe. Scheduled, manual and failed
deployment probes test availability without assuming a rollout completed.

# Server settings (Railway IaC)

This named partial owns only the existing server settings: Dockerfile build,
/healthz health check (180 seconds), ALWAYS restart, overlap 180 and drain 30.
Project variables are explicitly unmanaged: IaC must never read or write the
existing service secrets/configuration. The partial preserves the linked GitHub
repository `The-Vibe-Company/armada` with `main` in staging and no explicit branch
in production. The SDK needs `branch: null` for the latter. Keep Git autodeploy
disabled. Actions uploads the clean validated source SHA. Running `railway up`
does not apply this partial.

## Owner cutover before the next release

Sources: [migration guide](https://docs.railway.com/infrastructure-as-code#migrating-from-config-as-code)
and [DSL reference](https://docs.railway.com/infrastructure-as-code/reference).
Use CLI 5.71.0 (the Actions pin) and bun install --frozen-lockfile to install
our pinned TypeScript SDK. Do staging first from merged main, in an authorized
operator session, never from a PR. No new workflow is needed.

1. Run `railway link`, explicitly selecting the existing staging project,
   environment and server service. Confirm IDs match the staging Actions
   environment. Set `ARMADA_RAILWAY_SERVICE_NAME=armada-mcp` locally. The
   authoring file checks the project and environment names and IDs, plus the
   service name. Verify the linked service ID separately. Stop if another
   deployment or a pending configuration change is present.
2. In that service's Railway Settings, clear the legacy **Railway Config File**
   path if set. This checkout removes railway.json. Railway blocks IaC planning
   for a service still managed by legacy Config as Code.
3. Use a private temporary directory outside the checkout for the plan.
   Run `railway config plan --json --out "$plan"` with a fresh path for each
   environment. Compare the full current and desired source objects, including
   the branch. CLI 5.71.0 can omit a branch difference from the summary.
   Require unmanaged variables. Only the seven settings above on the existing
   server may change. Reject creation, deletion, any variable or source
   change, and unrelated resource changes.
   If another partial owns the service,
   stop and resolve ownership explicitly using Railway's documented ownership
   procedure; do not rename this partial to bypass it.
4. After reviewing the exact target and bounded plan, run
   `railway config apply --plan "$plan"`. If the plan is stale, start over.
   Rerun `railway config plan` and require no changes. Verify the source,
   variable policy, partial ownership and disabled Git autodeploy again.
5. Let the existing main Actions staging deployment run (or use the existing
   authorized pinned staging procedure). Record source SHA, Actions run and
   Railway deployment ID. Verify Dockerfile selection, /healthz readiness,
   health timeout 180, ALWAYS restart, overlap 180 and drain 30 in Railway.
   Confirm public health reports the expected version and the existing
   owner-enabled Modal/Docker smoke succeeds. Boat is not part of the release
   gate. Run the [staging drain checks](../docs/deployment-draining.md#operator-staging-check-drain-grace-cutover)
   before promotion. Local SDK evaluation and green CI are insufficient.

After staging acceptance, the coordinator must repeat steps 1–4 for the existing
production project/environment/service **before the next publishing release**.
This is an owner prerequisite, not permission for an agent to touch production.
Production source deployment remains the exact-SHA staging-gated release path.
Record the reviewed production plan and subsequent release health separately;
staging does not prove production has been migrated.

No new Actions credentials, database changes or CI checks are required. For
rollback, retain prior live settings/source SHA and use an owner-reviewed IaC
plan. Keep rollback settings in IaC because legacy Config as Code is deprecated.

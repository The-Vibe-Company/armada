# Releasing the CLI to npm

Armada v2 replaces v1 under the existing public package `@the-vibe-company/armada`.
Keep that package name: existing users upgrade with `npm install -g @the-vibe-company/armada`.
The v2 launcher selects one of four optional platform packages, `@the-vibe-company/armada-{linux,darwin}-{x64,arm64}`.
The workspace packages stay private; the compiled binaries bundle their dependencies.
The TypeScript SDK is published as `@the-vibe-company/armada-sdk`: `scripts/npm.ts` bundles
`packages/sdk` with the browser-safe core code it uses and expands core types in its declarations,
so the package has no dependencies.

## Normal releases

1. Merge conventional commits (`feat`, `fix`, breaking changes) into `main`.
2. The Release workflow runs Release Please and opens or updates `chore(release): <version>`.
   It updates the root package, every workspace package, the changelog and the release manifest.
   The workflow also synchronizes Bun's lockfile. Review the final head after
   that step and approve its pending **CI** run on the PR. GitHub requires
   [approval for bot-created PR runs](https://docs.github.com/en/actions/concepts/security/github_token).
   A separate manual CI dispatch leaves the PR approval pending.
3. Review the version PR and run `bun scripts/release/readiness.ts train` before
   enqueueing it. Wait for the [ordinary staging result](post-deploy-smoke.md#ordinary-main-smoke-status)
   on current main and the version PR checks. Repeat if main changes.
   The Release workflow freezes and validates a same-version main SHA.
   It creates the tag and GitHub release after
   the build and exact-source staging smoke pass.
4. After release metadata validates the version and source SHA, `check` runs lint, typecheck,
   release-only contracts and the named sentinel files in parallel with sandbox image preparation.
   Once the image pin is ready, the binary jobs and exact-SHA staging smoke run in parallel while
   `check` can continue. The merge queue runs the ordinary unit suite for the same source tree.
5. Four native runners compile the binaries, pack npm tarballs and run the installation smoke
   test, including the SDK's Node import and TypeScript checks. Each runner uploads its tested
   platform tarball with a SHA-256 manifest, and linux-x64 also uploads the launcher and SDK
   tarballs. After production, the npm job verifies the full set against those manifests and
   publishes the exact tarballs. It retrieves each platform version from npm before publishing the
   launcher, then publishes the SDK. Newly uploaded platform tarballs must match the tested bytes.
   Recovery checks already-published versions for availability and skips uploading them.

For the next release, record the elapsed time of the **Publish to npm** job in
[#2834](https://github.com/The-Vibe-Company/armada/issues/2834) and check it against
the three-minute target. If it exceeds the target, record the upload times for
newly published packages and the registry retrieval times for the four platform
packages from the publish step. The launcher waits for
all four platform tarballs because a successful upload can precede download
availability, leaving new CLI installs without a binary. Use the four
`npm-tarballs-<version>-<sha>-<target>` artifacts
from the binary run used by that job. Run
`bun scripts/release/npm-evidence.ts VERSION PUBLISH_RUN_ID` after publication.
The read-only command follows the binary receipt across recovery runs, checks
the four artifact digests and prints a table for the issue when every package
matches. It requires `gh`, `unzip` and `npm`. It retrieves each exact version
with `npm pack "<package>@<version>" --ignore-scripts --prefer-online` in a
separate temporary directory and compares its SHA-256 with the corresponding
artifact manifest. Record all six comparisons with the release run URL.

Production publication supports stable versions only, sent to `latest`. The
mandatory production chain retains its existing latest-stable-tag guard, so a
prerelease tag cannot publish through this workflow; it fails closed before
production. Dry-run prerelease packing may still select `next`, but that is not
permission to publish without deployment/smoke. Restoring a separate prerelease
publication policy requires an explicit owner decision, not an automatic gate
bypass. The initial migration commit uses a
`Release-As: 2.0.0` footer to promote v2. Future versions follow conventional commits normally.
Version changes stay in the release PR; do not edit package versions or push release tags by hand
for the normal flow. All root and workspace versions must match the CLI's version.

## Production approval

Before merging the workflow change, a repository admin must create the
`production-deploy` environment under **Settings → Environments**. Set the
coordinator's GitHub user as the sole required reviewer, leave **Prevent
self-review** off, disable administrator bypass, and add no secrets. The
`release-configuration` job, the standalone migrations workflow, and the
production deployment job still use the existing `production` environment.

When a publishing run needs a production deployment, `production-approval`
waits for release finalization. Finalization requires checks, binaries and
exact-SHA staging smoke, including authenticated receipts for skipped stages.
A recovery with an authenticated production success receipt proceeds to npm
without another production approval. The release holds the
`release-production` lock while approval is pending, so ordinary staging deploys
queue during the E2E window. Plan for at most 40 minutes from the approval
request to the decision.

The coordinator runs the [fixture E2E journeys](e2e-retirement.md) against the
candidate SHA from release metadata. After the report is green, approve only
`production-deploy` through the
[pending deployments API](https://docs.github.com/en/rest/actions/workflow-runs#review-pending-deployments-for-a-workflow-run).
Use the coordinator's authenticated GitHub CLI session with Actions read and
Deployments write access. Set `run_id` to the numeric Release run ID. Once
the metadata job passes, use its exact candidate for the fixture run. The
trigger commit can differ. The E2E run can overlap image preparation and smoke.

```bash
candidate=$(bun scripts/release/readiness.ts candidate "$run_id") &&
  git switch --detach "$candidate" &&
  bun run e2e
```

Fetch main first and use a clean checkout with dependencies installed.
A release never pulls or launches the image on a Docker host. Before an on-demand
Docker check agreed with the host's owner, the owner can prefetch the smoked
image. The read-only lookup checks the release metadata, the successful image
build and the exact staging SHA and digest. Never use a mutable tag.

```bash
image=$(bun scripts/release/readiness.ts image "$run_id") &&
  time docker image pull --platform linux/amd64 "$image"
```

At the approval prompt, prepare the payload from that run and the local report.
This read-only command verifies the candidate again, checks for a staging
incident, and requires a complete desktop and phone pass without retries. The
payload records the report ID, SHA-256, journey counts and source commit.

```bash
approval_run="$run_id"
approval=$(bun scripts/release/readiness.ts approval "$approval_run") && printf '%s\n' "$approval"
```

Review the evidence, then explicitly submit the approval to the same run.

```bash
printf '%s\n' "${approval:?Missing reviewed evidence}" |
  gh api --method POST "repos/The-Vibe-Company/armada/actions/runs/${approval_run}/pending_deployments" --input -
```

Record the report and approval with the release run. If the journeys fail or
the coordinator cannot approve within the window, cancel the run to release
the lock and use the recovery procedure once the cause is resolved.
If an ordinary smoke failure arrives after enqueueing, let live pinned smoke
and cleanup finish. At the approval prompt, cancel the waiting run so ordinary
staging can acquire the shared lock. After the incident clears, recover the
same version and SHA using the authenticated stage receipts.
For the first five releases using the gate, record the time from version PR
merge to successful npm publication, including the approval window. The median
target is at most 60 minutes.

## npm authentication and the first v2 release

Publishing uses npm Trusted Publishing (GitHub OIDC), not a persistent `NPM_TOKEN`.
Configure each of the six packages to trust GitHub repository `The-Vibe-Company/armada`,
workflow **`release.yml`**, environment **`npm`**. The existing main package already trusts this
workflow. Preserve its settings and its requirement for two-factor authentication.

The four platform packages are new. npm requires a package to exist before a trusted publisher
can be configured. Bootstrap them once using the actual platform tarballs built by the verified
release workflow and an authenticated maintainer session (`npm login`). Publish under `next`
until the complete release is ready; never upload placeholder binaries. Then configure their
trusted publishers with npm's settings or npm 11.10+:

```sh
npm trust github @the-vibe-company/armada-darwin-arm64 \
  --repo The-Vibe-Company/armada --file release.yml --env npm --allow-publish
```

Repeat for the other three platform packages. npm requests the maintainer's 2FA confirmation.
Do not weaken publishing protections or commit credentials. After all platform packages exist,
resume the release to publish the main package using OIDC. Subsequent releases need no npm login.

The SDK package `@the-vibe-company/armada-sdk` is bootstrapped the same way before the first release
that contains it: publish the exact `the-vibe-company-armada-sdk-<version>.tgz` from that release's
`npm-tarballs-<version>-<sha>-linux-x64` artifact with a maintainer session, then run `npm trust github` for it.
Until then that release's npm job fails after the CLI packages are published; rerunning it after the
bootstrap skips the already-published versions and publishes nothing twice.

For any new npm package, the owner must bootstrap it and configure its trusted publisher
before adding its name to `scripts/release/npm-packages.json`. PR CI compares that list
with the package names staged for release.

After v2 is published and installation succeeds, deprecate **only** the legacy versions:

```sh
npm deprecate '@the-vibe-company/armada@<2.0.0' \
  'Armada v1 is retired. Upgrade with npm install -g @the-vibe-company/armada.'
```

Keep published historical versions available; do not unpublish them or delete users' v1 config.

## Release lead time (#2837)

Measure from the version PR's merge timestamp to the first publication of that
version of `@the-vibe-company/armada` in the npm registry. Include queue time,
approvals and recovery attempts because the package is unavailable until publication.

| Release PR | Merged (UTC) | npm publication (UTC) | Lead time |
| --- | --- | --- | --- |
| [4.0.0 (#2957)](https://github.com/The-Vibe-Company/armada/pull/2957) | Nov 19, 2026 20:42:59 | Nov 20, 2026 09:41:16 | 12h 58m 17s |
| [5.0.0 (#3538)](https://github.com/The-Vibe-Company/armada/pull/3538) | Nov 20, 2026 16:05:11 | Nov 20, 2026 20:10:32 | 4h 5m 21s |
| [6.0.0 (#3682)](https://github.com/The-Vibe-Company/armada/pull/3682) | Nov 21, 2026 18:10:02 | Nov 21, 2026 19:33:52 | 1h 23m 50s |

The first three releases after [#2989](https://github.com/The-Vibe-Company/armada/pull/2989)
had a median of **4h 5m 21s**, above the 20-minute target in
[#2837](https://github.com/The-Vibe-Company/armada/issues/2837).
Publication timestamps come from the [npm registry's version history](https://registry.npmjs.org/@the-vibe-company%2Farmada)
and are shown to the second. This measures elapsed time for the full train.

In a [4.0.0 release attempt](https://github.com/The-Vibe-Company/armada/actions/runs/44611538082),
the release check failed at 21:04:41 UTC, before the first binary job
started at 21:04:56 and pinned staging smoke started at 21:05:04.
The binaries and staging smoke overlapped on this attempt.

In the [initial 6.0.0 run](https://github.com/The-Vibe-Company/armada/actions/runs/44934011029),
the release check, binary matrix and pinned staging smoke all started.
Binaries and staging smoke succeeded, the release check failed, and
finalization, production and npm publication were skipped. The workflow concluded
with a failure. [#2989](https://github.com/The-Vibe-Company/armada/pull/2989)
also records a simulated check failure that skipped production and npm publication.

## Dry runs and recovery

If production Armada cannot launch a repair worker, use the
[break-glass launch runbook](break-glass-launch.md).

`Actions → Release → Run workflow` defaults to a dry run from the selected ref. It builds,
packs and smoke-tests every platform, then runs `npm publish --dry-run`.

Use **Re-run failed jobs** to resume the same workflow revision. If the workflow
or its tooling needs a fix, dispatch from `main` with the **version** and full
**sha** of the original release. Recovery uses the selected SHA's source and
the dispatch revision's tooling. A tooling-only recovery of the same SHA
reuses the version. Once a version is published, releasing changed source
requires a new version. See [Tag last](#tag-last).

Each successful stage records its run URL as a commit status on the release SHA:
`release/check`, `release/binaries`, `release/staging-smoke`,
`release/production` and `release/npm`. Recovery logs the receipts it finds.
A matching staging receipt also proves the immutable image digest. When the
binary artifacts are still available, recovery downloads the original image
pin and the smoke-tested npm tarballs and verifies the checksum manifests.
If those artifacts are unavailable or a newer attempt could have replaced them,
recovery rebuilds and smoke-tests packages from the selected SHA before
publishing them.

When staging or production stopped mid-deploy, recovery keeps the exact-source
migration checks. It reuses the server if the latest Railway deployment
succeeded with the selected image pin and live health reports the selected version and SHA. It reuses the
dashboard if Vercel's ready production target reports the selected SHA.

### One-off 14.29.2 online jobs index recovery

Authorized production recovery for `14.29.2` (`0ed94aa59e399a506ac2f69430fb96f5f2278232`) includes a single pinned step in `scripts/release/deploy-production.sh` (`scripts/release/online-jobs-index.ts` and `scripts/release/online-jobs-index.sql`) for migration `20261227121109_jobs_sandbox_hash_idx.sql` only. It is unreachable outside protected `production` `workflow_dispatch` on `refs/heads/main` for `The-Vibe-Company/armada`, `RELEASE_RESUME=true`, and the exact 325-predecessor inventory.

1. Dispatch `gh workflow run release.yml --ref main -f version=14.29.2 -f sha=0ed94aa59e399a506ac2f69430fb96f5f2278232` and approve `production-deploy`.
2. After `supabase db push --linked --dry-run` and before `supabase db push --linked --yes`, the helper validates `supabase/.temp/project-ref` and the session pooler URI in `supabase/.temp/pooler-url` and runs one `psql -X -w -v ON_ERROR_STOP=1` session with `PGSSLMODE=require` and `PGPASSWORD` in the child environment only.
3. The session takes a non-blocking session advisory lock, verifies primary status, ownership, and exact 325-predecessor history, runs top-level `CREATE INDEX CONCURRENTLY jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE sandbox_id IS NOT NULL` outside a transaction with finite session bounds (`lock_timeout = '2min'`, `statement_timeout = '15min'`), then re-verifies all catalog/ownership/history invariants under `SHARE UPDATE EXCLUSIVE NOWAIT` (permitting job writers) and `EXCLUSIVE NOWAIT` on `supabase_migrations.schema_migrations` before inserting the exact staging-matching row.
4. No automatic `DROP INDEX`, retry loop, or generic `migration repair` is performed. If interrupted after the index became valid/ready/live, re-dispatching adopts and verifies it before recording; if already recorded with the exact row and index, re-dispatching verifies both without writing. If interrupted leaving an `INVALID` index, or on ownership, object-conflict, or history-drift failure, nothing is recorded: inspect `public.jobs`, `pg_index`, ownership, and `supabase_migrations.schema_migrations` in an authorized operator session, drop only a confirmed `INVALID` `public.jobs_sandbox_hash_idx` with `DROP INDEX CONCURRENTLY public.jobs_sandbox_hash_idx;` when `20261227121109` is absent, confirm the 325 predecessors are intact, and re-dispatch `14.29.2`.

## Installation and migration

```sh
npm install --global @the-vibe-company/armada
armada --version
armada login --url https://armada.thevibecompany.co
```

Verify the installed version before removing any separate older installation.
See [onboarding](dave-onboarding.md) for first-run setup.

### Smoke resources and model accounts

User-facing saved environments are **snapshots**. Existing API/MCP names and
smoke configuration fields such as `golden` and `goldenId` retain their wire
spelling; do not rename them in case JSON. Model accounts are separate from
Boat/Modal provider credentials and Docker host registrations.

Morph is a shared model account for Claude Code, Codex and OpenCode on supported
runtime-backed placements. Its default limit is 2 simultaneous agents per account;
other account kinds default to unlimited. Stopped/idle-paused sandboxes do not
count. Existing account caps also apply to smoke admission: refusal is not a
provider pass, and the runner must not silently choose a different billing
account. Do not raise limits or reset bindings merely to bypass a failed smoke.
For deliberate owner-authorized account configuration, use
`armada account limits ACCOUNT_UUID --max-agents N` or `--unlimited`, as documented
in [model accounts](named-model-credentials.md).

These are existing product constraints, not new release inputs or a requirement
to add Morph/Boat cases. Retain the owner-enabled Modal release probes;
Docker hosts and Boat are outside the release gate and are checked on demand.

## Deployment policy (#1547)

**Token cutover:** both environments now require their Railway token. Disable
staging Git auto-deploy before the next Actions server upload; never use missing
or invalid credentials as permission to return to Git deployment.

Main pushes start **Release**, whose completion wakes **Pinned staging smoke**.
After migrations and the pinned Railway upload, Actions builds the dashboard
while Railway deploys the server. The prebuilt upload waits for both the build
and exact public server health. Sandbox smoke follows. There is one staging writer,
not an independent migration job plus provider-triggered deployments. No PR,
merge-queue or release-please branch deployment triggers smoke. The main-only
manual **Post-deploy smoke** entry point calls the same deploy/smoke workflow,
using its selected main SHA; it is not a deployment-status subscriber.

Production deploys **only through a publishing Release**. The Release workflow
requires successful `check`, binaries and exact-source staging smoke before it
promotes the image and creates the tag and GitHub release. Production migrations,
server, prebuilt dashboard and npm follow in that order. A failed `check` blocks
publication even if staging has already deployed and smoked that SHA.
A dry-run release never enters staging/production deployment or publishes npm.
There is no variable to bypass the gate: RELEASE_SYNCED_DEPLOYS and
STAGING_GATED_DEPLOYS are obsolete and ignored. Missing configuration fails,
never falls back to Git auto-deploy or a successful no-op smoke. Production
publication cannot proceed after a skipped/failed/cancelled publishing deploy.

Both dashboard projects use `apps/dashboard/vercel.json` with
`git.deploymentEnabled: false`. Vercel documents false for all branches in its
[Git configuration reference](https://vercel.com/docs/project-configuration/git-configuration#turning-off-all-automatic-deployments).
Both project Root Directories must be apps/dashboard with workspace inclusion.
Node 24, repository-pinned Bun and Vercel CLI 65.14.0 run `vercel pull` with
production environment selection, `vercel build --prod`, and
`vercel deploy --prebuilt --prod`. For staging, --prod targets the separate
staging project's domain, not Armada production. Token authentication uses the
environment, never argv. Clean source archives remain pinned to the validated
SHA; deployment tooling comes from the executing workflow revision for recovery.
Both projects use Actions for dashboard builds and deploy only prebuilt output.
PRs do not get dashboard previews. Provider-side settings and cutover evidence
are tracked in the deployment policy acceptance ledger below.

Pulled settings/env and generated artifacts live only in disposable runner files,
not the repository. See [Vercel's Actions guide](https://vercel.com/kb/guide/how-can-i-use-github-actions-with-vercel).

### Fail-fast release configuration

Before a publishing run can announce/tag a GitHub release, upload an image,
publish npm or deploy a host, the first step of each staging/production
configuration job checks the names below. A missing value fails with one line:
`Missing release configuration (<environment>): <missing names>`; values are
never printed. Both environment checks must succeed. Production rechecks at its
own first step, before checkout or mutation, in case configuration changed later.

The intent job uses GitHub metadata and loads no deployment credentials. For
automatic main runs, HTTP 200 permits version PR preparation and HTTP 404
admits a candidate after it verifies the merged version PR. Both candidate
publication and explicit recovery require the environment checks. API and
transport errors fail closed. Release Please always skips GitHub release
creation. Dry runs skip staging and production configuration.

Environment approvals/protections still apply, potentially earlier in a release.
Presence is not credential validity, network connectivity or scope verification.
Do not remove/rotate required configuration mid-release: later changes can still
fail after an earlier stage published, so the existing partial-recovery rules
remain necessary. No PR CI jobs or required checks are added by this workflow.

### Owner cutover prerequisites (no agent performs these operations)

Before merging the default-policy switch, freeze merges and drain active release,
migration and provider deployment writers. Confirm the earlier staging Actions
path built/uploaded a Ready deployment with matching githubCommitSha, working
staging domain and login. Keep known-good Railway IDs/Vercel URLs/source SHAs and
review database history/backups with the operator. Preparing stacked PRs does not
waive deployed proof; local checks do not prove provider settings or credentials.

1. GitHub Environments: allow **main and version tags v*** on staging/production,
   deny arbitrary branches, restrict dispatch and environment settings to owners.
   Keep existing npm OIDC protections and optional production approvals. No new
   required PR check: Lint, typecheck and test remains under two minutes. The
   only slow gated path is publishing release → staging smoke → production.
2. Populate the existing environment secrets below in **each** matching environment
   with its own project/service IDs. Keep staging variable ARMADA_ORIGIN and
   secrets ARMADA_SMOKE_TOKEN/ARMADA_SMOKE_CASES covering enabled pairs; the
   smoke origin must equal ARMADA_SERVER_URL. See [smoke setup](post-deploy-smoke.md).
   Preserve Vercel production-environment build variables including public Supabase
   values. No credential is supplied through dispatch or logged.
3. Railway administrator: in the **production server service** and **staging
   server service**, disable GitHub branch auto-deploy (disconnect the GitHub
   source if necessary). Leave the service, domain and runtime variables intact,
   root directory /, repository-root Dockerfile and /healthz checks enabled.
   Existing project tokens must be scoped to their matching environment. CLI
   uploads become the only deploy writer. Delete/disable independent deploy hooks
   or other automation that can promote main outside the serialized Actions path.
   For the default Modal runtime path, set `ARMADA_MODAL_DIALOUT=1` and
   `ARMADA_MODAL_RUNTIME_MANIFEST=/opt/armada/runtime-manifests/x64.json`.
   The server image provides `ARMADA_RUNTIME_ARTIFACT_DIR`.
   Before migrations, production release runs the candidate server's startup
   validator against the Railway deployment variables and the candidate image.
   The production project token needs read access to those variables. If a
   variable used by the validator is sealed in Railway, its value is unavailable
   and the release stops. Keep provider settings stable from validation through
   rollout.
4. Vercel owner: verify both projects use Root Directory apps/dashboard and
   **Include source files outside of the Root Directory in the Build Step**.
   Ensure old active branches incorporate the config; source-local disablement
   does not rewrite old branches. For a project-wide cutoff or lingering checks,
   disconnect the repo on **each project → Settings → Git → Connected Git
   Repository → Disconnect** per the [official guide](https://vercel.com/docs/project-configuration/git-settings#disconnect-your-git-repository).
   Keep domains/project IDs/build/runtime vars; explicit CLI paths stay available.
   Remove obsolete Vercel/Post-deploy smoke required checks in GitHub rules,
   never Armada's fast verdict. Historical checks are not erased by a commit.
5. No release opt-in flags are required. Dispatch main's pinned staging workflow
   under the freeze, confirm staging proof, then use an owner-reviewed release.
   Do not restore legacy production Git deployment or standalone SQL apply.

### Release configuration names

Before releasing CLI device login, provision a separate `ARMADA_CLI_CONSENT_KEY`
in each environment. Generate 32 random bytes encoded as 64 lowercase hex
characters and set the same value on its Railway server and Vercel dashboard
project (Production target on each environment's project). Enable the Supabase OAuth 2.1 server in the project's Auth settings
and set its Authorization Path to `/cli-login`. Armada reads the authorization
ID server-side without following that redirect. Disable dynamic client
registration and set the Supabase Auth Site URL to that environment's dashboard
origin.
Register a dedicated confidential OAuth client with `client_secret_post` and the
exact environment dashboard redirect URI (ending in `/cli-login`). Configure
`ARMADA_CLI_OAUTH_CLIENT_ID` and `ARMADA_CLI_OAUTH_CLIENT_SECRET` on the Railway
server only. Apply `20261120120730_cli_device_oauth_code.sql` before rolling out
the server. If a CLI login was in progress during the rollout, start it again.

Before deployment, the staging and production checks verify required variable
names in the target Railway service and Vercel project. The Vercel token needs
permission to list project environment variables. Verify the key matches across
both hosts and confirm the Supabase settings when configuring each environment.

Names only; resolve each from its matching environment or authorized inherited
scope. Never paste values into logs, argv, issues, dispatch inputs or repo files.

| Name | GitHub environments |
| --- | --- |
| `SUPABASE_ACCESS_TOKEN` | staging + production |
| `SUPABASE_DB_PASSWORD` | staging + production |
| `SUPABASE_PROJECT_ID` | staging + production |
| `RAILWAY_TOKEN` | staging + production |
| `RAILWAY_PROJECT_ID` | staging + production |
| `RAILWAY_ENVIRONMENT_ID` | staging + production |
| `RAILWAY_SERVICE_ID` | staging + production |
| `VERCEL_TOKEN` | staging + production |
| `VERCEL_ORG_ID` | staging + production |
| `VERCEL_PROJECT_ID` | staging + production |
| `ARMADA_SERVER_URL` | staging + production |
| `ARMADA_SMOKE_TOKEN` | staging |
| `ARMADA_SMOKE_CASES` | staging |
| `ARMADA_ORIGIN` | staging **variable**, not a secret |

Use distinct matching-environment Railway tokens; staging ARMADA_ORIGIN must
match ARMADA_SERVER_URL. Existing server runtime/model secrets and npm OIDC
configuration remain intact; this is workflow configuration, not a request to
recreate runtime credentials. GITHUB_TOKEN is automatically supplied by GitHub;
RELEASE_SHA/RELEASE_VERSION are workflow outputs, not owner-managed secrets.


### Ordering, failures, recovery and deployed proof

Railway CLI 5.71.0 uploads clean pinned source, then the workflow waits for the
**exact returned deployment ID** to reach SUCCESS and public /healthz to report
both the source version and full release SHA. The clean upload archive carries
`packages/mcp-server/src/source-identity.json`, bundled into the server binary;
this identity takes precedence over provider Git metadata. Missing or wrong
commit evidence (including a same-version older server) fails closed. Staging and
production can prepare the dashboard locally during that wait. Either failure
blocks the prebuilt upload. Vercel waits for Ready. The deployment summary times
migrations, Railway through public health, the local build and the dashboard
upload separately. The Railway and local build times overlap. A recovered stage
that already succeeded has no new duration. npm only follows successful production for publishing releases.
No deploy hook or moving main checkout substitutes for the validated source.

Steady-state releases do **not** require a merge freeze: continue merging green
PRs while the release owns staging. See the [merge queue operating policy and
acceptance evidence](merge-queue.md#releases-do-not-freeze-merges-1850). The
one-time provider cutover freeze above is separate.

Ordinary main workflows retain only the latest pending main without cancelling
active work. Release classifies intent before taking any shared lock. Only a
publishing pipeline call holds `release-production`, from post-admission
validation through npm publication. Ordinary staging and rollback acquire the
same lock. Exact-source child smoke uses a distinct lock, so it can run while
its parent holds the reservation. Version PR preparation uses its own group
to serialize writes to the version branch. Dry runs use a run-specific group.
An ordinary staging job that acquires the shared lock proceeds regardless of
queued Release preparation runs or stale Actions API rows.

A `workflow_run` completion wakeup (success, failure or cancellation) is the
sole automatic ordinary staging trigger. The wakeup resolves current main
after acquiring the shared lock. The deploy step rechecks the SHA before
mutation. Repeated wakeups share the latest-main group. A wakeup coalesces
when a trusted ordinary run successfully deployed and smoked the checked-out
SHA after the triggering Release finished and staging health still identifies
it as live. This protects recovery when a newer completion supersedes the
wakeup from a failed or cancelled Release. This includes existing push runs
during the transition. Coalescing reports a neutral summary. Unavailable or
ambiguous evidence falls back to deployment. Pinned releases use their own
exact-source, exact-image staging receipt.
Manual workflow_dispatch uses the same lock and proceeds too. Waiting admission
is visibly queued in Actions, never a green deployment with every mutation skipped.
There is no manual merge pause. API or main-resolution failure
fails closed. Schema-changing merges flow normally; their staging migrations wait
until the release relinquishes its reservation. Never cancel live smoke blindly.
Completion journals carry the triggering Release run ID. The shared ordinary and
pinned receipt consumer authenticates the producer repository, branch and workflow,
then fetches that Release and requires trusted repository/branch, Release workflow,
push/manual event and completed status. Missing or invalid provenance fails closed;
cleanup receipts are preserved rather than discarded. A cancelled Release therefore
still wakes newest main; a later active Release can defer it again. Continuous
queued releases do not guarantee ordinary staging progress.

Already-running old workflow revisions are not changed by this source update.

Owner proof: updated PR/queue/release-please deployment events create no smoke
workflow; ordinary main updates staging but not production or npm; a publishing
release uses its exact SHA for staging and production; failed/cancelled/skipped
release smoke blocks production/npm. Compare Actions source SHA, Railway message,
Vercel githubCommitSha, public server/dashboard version and deployment histories.
Record the actual results; a procedure is not proof. Do not intentionally fail
production. Only use staging fault cases under owner authorization.

Services do not provide an atomic transaction. If dashboard fails after server
or migrations succeeded, those changes remain applied; npm can fail after hosts
succeed. Keep migrations additive/backward-compatible. Never auto-undo SQL,
reset databases, unpublish npm or automatically roll back hosts. A timeout may
leave a remote deployment running: owner inspects/drains before recovery.

Recover via **Release → Run workflow** on main with the version and full source
SHA. For a published release, use the exact latest stable tag's SHA. Already
recorded migrations and published npm versions are skipped. Cut a forward
hotfix for a superseded version.
Older tags can still fail staging on unknown or non-forward migration history;
never repair history to force them through. Known forward main history is handled
by the staging-only check described below. A failed smoke has no variable-based emergency bypass.
Roll forward by default with a reviewed fix or revert release. A successful
production release attaches `release-receipt.json` to its GitHub release. The
receipt records the deployed source, provider deployment IDs, sandbox image
digest, migration changes, protocol values at both tags and detected surface
breaks. Migration evidence combines production history with the prior receipt and tag diff so that a retry still
records SQL applied during an earlier attempt. Missing prior production history,
protocol or API evidence prevents a reliable rollback comparison. Host rollback
requires schema-compatible known-good deployments and recorded approval.
On main, run **Rollback → Run workflow** with `to_version` set to the
previous stable tag (including the `v` prefix). Leave `restore` unchecked for
an eligibility-only run. The workflow shares the production release lock and
checks the current server's exact SHA and both receipts. A recorded migration
reports `rollback: refused (migrations)`.

To restore both hosts, check `restore` and approve the `production-deploy`
job. Under the production migration lock, restoration rechecks eligibility,
compares live migration history with the receipt, and verifies the active host
deployments. Railway rebuilds the previous tag's source with its recorded
sandbox image pin because the pinned CLI cannot redeploy an older deployment
by ID. After Railway reports success and `/healthz` shows the previous version
and SHA, Vercel restores the recorded production dashboard by deployment ID.
The workflow then verifies both hosts and records the result on the target
release. npm `latest` stays under owner control.

If the restore fails after a provider accepts a change, inspect both hosts
and wait for accepted provider operations to settle before rolling forward
with a reviewed release. Vercel Instant Rollback disables automatic
production domain assignment. On the next approved forward release, verify
the production aliases and explicitly promote the approved dashboard
deployment if Vercel still serves the rollback target. The Railway rebuild
can exceed the 10-minute goal. Before relying on host restoration, exercise a reversible
pair on isolated staging-equivalent targets and record the elapsed time from
dispatch to both hosts being verified.

Production history/confirmed repair and dry-run remain explicit manual operator
tools, not a release authorization or application SQL apply path.

### iOS TestFlight

TestFlight remains independent: main pushes changing apps/ios (or manual main
dispatch) verify, archive and upload to the Armada Internal tester group, using
the testflight environment. It neither triggers nor authorizes server/dashboard
production, migrations or npm and is not a release dependency. Its existing
APP_STORE_CONNECT_API_* and IOS_DISTRIBUTION_CERTIFICATE_* secrets remain in that
environment (see apps/ios/README.md); no new iOS credentials/settings are required.
Changing TestFlight's beta cadence or coupling its app binary to release tags is
outside this small deployment-gate PR.


## Railway token cutover (#1547)

The owner supplied RAILWAY_TOKEN in staging and production. The interim
staging-only no-token Git-wait path is retired. Both environments now require
Railway tokens/IDs before any migration or provider mutation. A missing token is
an immediate named configuration error; a present but invalid token, wrong IDs
or failed upload fails the CLI path. None falls back to Git. The public health
commit field remains useful deployment identity, not fallback authorization.

Before the next Actions server deployment, the Railway owner must select the
**staging** environment → server service → Settings → Source / Service Source →
connected repository/main trigger → **Disable** automatic deployments. Confirm
Enable is offered / deploymentTriggers is empty for staging. Keep the active
service, domain, runtime variables, root Dockerfile and healthcheck intact.
Inspect/drain already queued Git deployments and current Actions work so an old
Git writer cannot replace the Actions result; do not blindly cancel live smoke.
Production's owner-verified disabled Git trigger must remain off too.

Token presence is not an authentication/scope check. Perform one owner-authorized
pinned staging Actions upload with no parallel Git deployment; verify the returned
Railway deployment ID reaches SUCCESS, public health/version, source message and
Ready dashboard and the remaining non-Boat release-gate smoke. Only after the exclusive
writer is proven should normal merges resume. If credentials are wrong, fix
configuration; never re-enable Git as a fallback or restore production following
main without its release migrations. No agent performs provider changes or deploys.

The canonical [release configuration list](#release-configuration-names) above
applies to both environments. No tokenless exception remains.

## Deployment policy acceptance ledger (#1547)

The repository implementation is present; issue closure still requires the
coordinator's provider-side evidence. Merged code and a green PR verdict do not
prove that a provider's independent Git writer is disabled. Do not interpret
this ledger as a deployment receipt or permission to deploy.

| Acceptance criterion | Repository implementation | Outstanding owner evidence |
| --- | --- | --- |
| No Vercel builds or PR previews | `apps/dashboard/vercel.json` disables Git deployments; the shared deployment script runs `vercel pull`, `vercel build`, then `vercel deploy --prebuilt` in Actions | Compare both Vercel projects' deployment lists before/after a new PR push; confirm no new deployment or Vercel check |
| Staging follows main | `staging-gated-production.yml` handles main pushes; queued ordinary sources are superseded before mutation; active work finishes | Confirm staging Railway Git is disabled and old queued writers are drained, then record one main SHA, Actions run, Railway deployment ID, dashboard Ready deployment and Modal/Docker smoke receipts |
| Production only follows releases | `release.yml` requires exact-release staging smoke before protected production; the deployment script applies migrations before server upload and uploads a prebuilt dashboard | Confirm production Git and other independent writers remain disabled; compare production deployment history across an ordinary main push and an authorized publishing release |
| Fast PR verdict is unchanged | Builds and provider smoke stay in post-merge/release workflows, not PR checks | Record the latest PR aggregate verdict and elapsed time; no new required check is introduced |

Existing recovery/cutover comments on #1547 are historical context, not fresh
proof for another environment or deployment. Attach actual non-secret IDs,
source SHAs and results to the issue when the coordinator performs these checks.
Until then, report provider acceptance as **not verified**, not passed. No agent
should trigger a release, change provider settings or apply SQL to fill this
ledger. Follow the owner cutover and recovery procedures above.

## Railway IaC cutover (#1918)

Server settings now live in [.railway/railway.ts](../.railway/railway.ts), not
railway.json. **Before the next publishing release**, the Railway owner must
complete the [staging-first cutover checklist](../.railway/README.md) for both
environments. `railway up` uploads source but does not apply IaC. Actions order,
CLI pin and disabled Git autodeploy remain unchanged. Code and unit CI do not
establish that the live environments have been migrated.

## Exact-release migration inventory (#2394)

Pinned release staging rejects any remote migration outside the release inventory,
even if it belongs to newer main. Pending release migrations still apply normally.
Production keeps its existing exact-source SQL path. Ordinary staging retains the
known-forward-history check for its own deployment/recovery behavior. No history
repair, rollback or newer-main SQL is allowed to make release staging pass.

Deferring ordinary staging for the whole release prevents newly merged migrations
from entering staging between its pinned smoke and production. If staging was
already ahead before the reservation, the release fails closed; recover with a
forward release containing that history. This policy compares immutable migration
versions, not arbitrary database objects or untracked manual SQL drift. The owner
must keep independent database/provider writers disabled.

### Exact-commit staging evidence

A pinned release requires smoke under the reservation or an authenticated
`release/staging-smoke` receipt for the same SHA and image digest. Only pinned
release smoke records that receipt after exact-schema acceptance. Official-image
releases use the generated pin from their calling release.

### Docker normal-launch production prerequisite check

Before accepting Docker launch after a release, compare production with the
[normal-launch diagnostic checklist](docker-host-daemon.md#diagnosing-an-immediate-normal-launch-refusal-2239):
Docker flags, matching architecture manifest/artifacts and release image pin,
public HTTPS runtime enrolment/WebSocket reachability, encryption/model accounts,
and membership/actor-epoch/default-resource rows in the production org.
Staging's smoke org, registration and preview image do not seed production.
An online host with placement enabled is not runtime readiness. For #2239 the
specific missing production dependency remains unverified without the new
phase-coded refusal; the coordinator must capture that reason and re-run the
owner's normal launch after release. Do not infer a production pass from CI.

## Release latency investigation (#2394)

Baseline: [release 43817524703](https://github.com/The-Vibe-Company/armada/actions/runs/43817524703)
(2026-11-16, 2.46.4), from the Actions jobs/steps API and timestamped logs:

| Phase | Elapsed |
| --- | ---: |
| Release checks | 6m 23s |
| Official image | 1m 46s |
| Slowest binary runner | 2m 12s |
| Staging admission after configuration | 45s |
| Staging job setup through client installation | 26s |
| Migrations, server and dashboard | 3m 38s |
| Dependencies and journal restoration | 2s |
| Smoke (including cleanup) | 13m 49s |
| Production | 4m 31s |
| npm | 9m 28s |

Within smoke, logs place the clean lifecycle at 121405ms and the preservation
lifecycle at 47925ms. The final journal cleanup runs from approximately 06:56:07
to 07:03:07 UTC (7m). Repeated `sandbox_not_ready` delete acknowledgements dominate
that interval. This is not evidence of redundant snapshot creation. Cleanup already
runs independent receipts concurrently in two authority-ordered waves; do not
parallelize delegated children with their parent fence or drop cleanup coverage.

Probe receipts now include individual `elapsedMs` for default-skill reads, vault,
templates, expiry and lifecycle steps, including failed steps. These durations
measure actions directly, not gaps between unrelated interleaved log lines. No
credentials, action return values or error messages are added to logs.

Current source already uses `queue: max` on `release-production` and the shared
staging job lock; pinned staging calls have run-specific outer groups. The
cancelled [2.46.2 run](https://github.com/The-Vibe-Company/armada/actions/runs/43799989064)
is historical evidence of cancellation, not sufficient evidence that today's
FIFO configuration still evicts releases. Confirm the cancellation reason and
executing workflow revision before replacing these controls.

### #2394 acceptance ledger (repository work and outstanding evidence)

| Criterion | Evidence / outstanding work |
| --- | --- |
| Merge-safe pinned release | Whole-release staging reservation, early ordinary admission yield and completion wakeup implemented; coordinator must record a release concurrent with ordinary main and schema-changing merges |
| Exact production SQL equals smoked SQL | Pinned release staging rejects forward history; ordinary migrations defer for the entire release. Coordinator must compare smoked and production immutable migration inventories; no deployed proof claimed |
| Faster Modal/Docker probes, no lost coverage | Baseline measured above; current ordinary smoke validates Modal cases only. Full parity provider scheduling landed in #2406. Existing release smoke remains Modal-only; parity gate wiring and authenticated same-commit snapshot reuse remain outstanding |
| Before/after timings | Baseline above; per-step instrumentation implemented. Coordinator must collect an authorized post-merge staging run; no after measurement or speedup is claimed |

No new configuration, CI job, required check or deployment prerequisite is added
by timing instrumentation. Boat remains outside the release gate. This ledger
must not be read as release-path acceptance or permission to deploy.

The owner decision “Différer staging” (2026-11-16) supersedes FIFO fairness for
ordinary queued staging. The reported 2.49.1 delay (pinned smoke pending after
13:10Z behind ordinary smoke begun at 13:00Z, issue comment) is consistent with
the shared job lock, not proof of pending replacement under current `queue: max`.
The workflow source reserved staging only during the smoke job, leaving the rest
of a release exposed to ordinary staging/schema writes; the whole-release lock
addresses that cause. No new required PR check or provider setting is added.

This repository change does not close #2394: gate wiring, any proven duplicate
snapshot work and authorized before/after runtime evidence remain outstanding.
The current smoke entrypoints launch authenticated existing snapshots rather than
building them; no duplicate build was found to remove. Do not infer a same-commit
snapshot cache hit from a snapshot name or a successful historical smoke alone.

## Tag last

The release sequence follows the design in [#2838](https://github.com/The-Vibe-Company/armada/issues/2838).

1. **Prepare the version PR.** Always set `skip-github-release: true`.
   The [pinned action](https://github.com/googleapis/release-please-action/blob/5c625bfb5d1ff62eadeeb3772007f7f66fdcf071/src/index.ts#L136-L151)
   leaves PR creation enabled and stops emitting `release_created` and
   `tag_name`. Publication intent supplies `version`, `sha` and `mode` (prepare, candidate or recover) to
   `release-metadata`, replacing its Release Please inputs and tag-first guard.
   Keep workspace-version validation there. Checks, builds and smoke use
   the validated SHA and retain their parallel ordering. Candidate mode can
   publish only after checks, binaries and exact-source smoke succeed.
   Recover mode uses the verified published SHA and digest. Prepare mode
   may reconcile labels and run Release Please without entering deployment
   environments. Production requires verified publication and successful
   smoke for the selected SHA.
2. **Freeze the candidate SHA at admission.** For an automatic run, use the
   current main head under the release lock, provided it still carries the
   triggering version and contains that version PR's merge commit. A same-version
   fix-forward retry can therefore include fixes merged since the version PR.
   Checks, binaries, image, smoke and production all use this same source and
   pin. The version PR's changelog ends at its original cutoff. Generate a
   compare link and include intervening changes from the version PR merge to
   the selected SHA in the GitHub release notes. Release Please bases the next
   changelog on commits after the actual tag. Its
   [release reader](https://github.com/googleapis/release-please/blob/891bcf6253b390e39df9ff3e1c059a836bd39c98/src/github.ts#L848-L925)
   supplies the tag's commit SHA to the
   [commit scan](https://github.com/googleapis/release-please/blob/891bcf6253b390e39df9ff3e1c059a836bd39c98/src/manifest.ts#L541-L675).
3. **Build and smoke before publishing.** Push the sandbox image as
   `:<version>-rc.<full-sha>` if it does not already exist. Carry the full SHA and immutable registry digest
   in workflow evidence. The binaries embed `<registry>@sha256:<digest>` via
   `official-sandbox-image.json`, and staging smokes that pin. After the smoke
   passes, promote from the tested digest with
   `docker buildx imagetools create --prefer-index=false -t "<registry>:<version>" "<registry>@<digest>"`.
   Resolve the stable image tag and require the same digest before publishing.
   Docker [copies an index](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/)
   unchanged when given a single index source. The flag also preserves the
   single-manifest format. Promotion leaves the embedded binary pin intact.

   Candidate builds export [BuildKit inline cache](https://docs.docker.com/build/cache/backends/inline/).
   The only import source is the immutable image digest from the previous
   stable ancestor's production receipt. Its version and commit must match the
   tag. Missing evidence leaves the build cold. The baseline layer refreshes
   on each new UTC release day and when its inputs change. The final image
   verifies the toolchain after copying the release manifests. All builds
   still require exact-source, exact-image staging acceptance.
4. **Publish and reconcile the labels.** Create the GitHub release with
   `gh release create "v<version>" --target "<sha>" --notes-file "<notes>"`
   as the final publication step before production. A failed smoke leaves the
   version and stable image unpublished. A failure between image promotion and
   release creation can leave a stable image. Until release creation, only a
   candidate with successful smoke for the selected SHA and image may reconcile
   it. Once the release exists, verify the peeled tag commit and stable image
   digest on recovery.
   `--target` only sets the commit when the tag is missing, so check any
   existing tag explicitly and reject conflicts.
   [GitHub CLI release creation](https://cli.github.com/manual/gh_release_create)

   After verifying the release, the publishing job adds `autorelease: tagged`
   and removes `autorelease: pending` on the original version PR. Do this
   idempotently in that order. Successful release and exact-tag verification
   is required for production approval. A label failure emits a workflow
   warning and production can proceed. Release Please's
   [PR builder](https://github.com/googleapis/release-please/blob/891bcf6253b390e39df9ff3e1c059a836bd39c98/src/manifest.ts#L920-L939)
   blocks while a merged release PR carries the pending label, even when a
   release exists. With release creation disabled, the publishing job owns
   [the label change](https://github.com/googleapis/release-please/blob/891bcf6253b390e39df9ff3e1c059a836bd39c98/src/manifest.ts#L1294-L1316).
   On a published-version main push or recovery, reconcile before invoking
   Release Please: resolve the original merged version PR from the version
   change, verify the published tag contains its merge commit, then add and
   remove the labels with the GitHub issue-label API. Already-correct labels
   are success. If identity or the update cannot be verified, stop before
   PR preparation so a later admission can repair it. Keep npm downstream
   of production.

### Admission and recovery

Every main push starts a Release run. Its intent job reads release-by-tag
without holding the [`release-production` group](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
A 404 for the current version with a matching merged version PR allows a
candidate. A 200 allows version PR preparation and verified label reconciliation.
Other API responses fail closed. Only a candidate or explicit recovery queues
for the shared lock, with `queue: max`. The publishing pipeline rechecks intent
after admission, so a queued candidate for a version that was already published
or superseded exits before opening deployment environments. If the version
was already published, the run prepares the next version PR after the call
releases the lock. After the SHA is frozen, a same-version main advance alone
does not invalidate a passing candidate.
Before publication, require the candidate version on main and reject a newer
stable tag. After publication, production and recovery require the latest stable
version and its exact tag SHA.

Dispatch the **Release** workflow from main with `version` and a full commit
`sha` to retry a release with fixed workflow tooling:
`gh workflow run release.yml --ref main -f version=<version> -f sha=<full-sha>`.
[Actions dispatch](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow#running-a-workflow)
selects the workflow ref independently of its input values. Validate the SHA
belongs to main, contains the matching version PR merge and has that version
in source. Use the selected SHA for source and builds. The workflow reuses
completed stages using the [release stage receipts](#dry-runs-and-recovery).
If a tag exists without a release, require its exact SHA and ensure staging
has passed for that SHA and image before creating the release. If the release
already exists, both inputs must match the latest stable tag and its peeled
commit. Verify its published image digest, repair any interrupted label
update and resume the protected downstream steps.
A different SHA after publication requires a new version.

### Tag-last acceptance ledger (#2839)

| Criterion | Evidence to record |
| --- | --- |
| Failed smoke leaves no stable publication | Open. Needs a scratch workflow run with a failing smoke and before/after checks of the tag, GitHub release and stable image. |
| Real tag-last release | [8.0.0 release run](https://github.com/The-Vibe-Company/armada/actions/runs/45026146771). The exact-source staging job recorded a successful smoke for `3bf92d8c5e21cde3538fa73c37371b303039c408` and its candidate digest. Finalization promoted and verified that digest and created `v8.0.0` on the smoked SHA. Production and npm publication then succeeded. |
| First-try reliability | Open. The coordinator tracks ten releases against the 90% first-try green target. |

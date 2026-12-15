# Deployed checks

**Owner decision 2026-11-13: Boat is not part of the release gate.**
Boat remains a first-class provider, not disabled or retired. Post-deploy, pinned and
release-gate entry points ignore Boat cases before validating their unused
credentials, model and snapshot fields. They print exactly once per invocation:
`boat: not part of the release gate`. This supersedes Boat
acceptance procedures below for automated staging/release use, not Boat product
support. Modal full smoke and existing owner Docker-host parity probes remain.
Boat verification belongs to the coordinator on demand against production,
with the explicit production-only parity opt-in below. Workers
and CI must never perform production verification.
Boat omission is explicit not-run evidence, never a claimed pass or quota guess.

> **Mandatory deployment gate:** Main staging deployments and exact-SHA publishing
> release calls own smoke. No opt-in or deployment-event fallback exists. Release
> requires its staging smoke before production. See [deployment policy](releasing.md#deployment-policy-1547).

`scripts/post-deploy-smoke.ts` allocates **real, billable compute**. It uses only
an Armada bearer token and the deployed server's `/api/v1/` API. It does not
deploy, apply migrations, or contact a provider/database directly.

User-facing saved environments are **snapshots**. Existing API/MCP names,
case keys such as `golden`/`goldenId`, and flags/step identifiers such as
`--golden-runtime` retain their wire spelling; do not rename them in smoke JSON.

## Ordinary main smoke status

A failed ordinary main smoke opens or updates the single `staging red` issue
with the tested SHA range, failing smoke step codes and workflow run link. The
range starts at the latest green status found within 50 first-parent main
commits. The next passing ordinary smoke sets `staging/smoke` to `success`
on the tested commit and closes the issue with a comment naming that SHA.
Pinned release smokes skip this reporting.

The coordinator cuts a train from a main commit with a green `staging/smoke`
status and waits while `staging red` is open.

## Configure staging

The GitHub environment **staging** uses the following exact configuration names.
Set these at environment scope, not to production values:

| Kind | Name | Purpose |
| --- | --- | --- |
| Variable | `ARMADA_ORIGIN` | `https://armada-mcp-staging.up.railway.app`; smoke API origin |
| Secret | `SUPABASE_PROJECT_ID` | Separate staging Supabase project reference; migrations only |
| Secret | `SUPABASE_DB_PASSWORD` | Staging database password; migrations only |
| Secret | `SUPABASE_ACCESS_TOKEN` | Supabase management token authorized for staging; migrations only |
| Secret | `ARMADA_SMOKE_TOKEN` | Staging Armada bearer token; smoke only |
| Secret | `ARMADA_SMOKE_CASES` | JSON array with staging org, snapshot and model account identifiers; smoke only |

Verify required environment settings before running. Migration credentials are never
passed to the smoke script. Missing settings in legacy diagnostics can no-op; a
skipped/no-op run cannot authorize promotion.

No origin is defaulted. Set only the explicit staging API HTTPS origin (no
path/query/userinfo), never production or the deployment payload's URL. Protect
the staging environment. Smoke actor requires launch/interior/cleanup rights;
provider/model/GitHub connections live in Armada, not workflow credentials.

Example cases (replace placeholders; account IDs are identifiers, not credentials):

```json
[
  {
    "provider": "modal",
    "harness": "claude",
    "org": "<staging-org-id>",
    "golden": "<modal-snapshot-name>",
    "goldenId": "<modal-snapshot-id>",
    "model": "<available-model>",
    "modelAccountId": "<claude-model-account-id>",
    "repo": "/home/user/armada"
  },
  {
    "provider": "modal",
    "harness": "codex",
    "org": "<staging-org-id>",
    "golden": "<modal-snapshot-name>",
    "goldenId": "<modal-snapshot-id>",
    "model": "<available-model>",
    "modelAccountId": "<codex-model-account-id>",
    "repo": "/home/user/armada"
  }
]
```

Each entry is an explicit provider × harness pair; add entries for every pair
you want to cover. Snapshots must already exist for their provider and contain a
git checkout with an `origin` remote at `repo`. Configure the user's model
accounts and GitHub connection on staging beforehand. For private repositories,
the token's user must have access. No provider/database credentials belong in
this workflow.


### Legacy smoke receipts during Boat exclusion

New durable receipts include the confirmed provider. Automatic cleanup accepts
only Modal/Docker-tagged receipts; it never calls Boat or contacts an unknown
provider to classify a historical ID. Old untagged receipts and Boat receipts
are preserved as deferred operator reconciliation debt, not deleted and not
claimed cleaned. They do not authorize a Boat test or block the owner-approved
non-Boat gate. Unexpected new provider receipts still fail the attempt and are
retained for reconciliation without contacting Boat. Existing known Modal/Docker
handles retain ordinary cleanup guarantees.

The default post-deploy lifecycle path retains Modal probes. The existing
`--parity --only docker` path continues testing the explicitly configured owned
Docker host; no implicit host registration or machine discovery is introduced.
`--only boat` emits owner-decision not-run rows and no API traffic, returning no
successful eligible-provider proof. The default lifecycle gate with only Boat cases provides no Modal/Docker
coverage and fails closed, without Boat calls. Accounts parity retains its
observational not-run/no-account semantics and is not a substitute release gate.


## Coordinator-only production Boat verification

Boat remains a supported, first-class provider. The coordinator may verify it
against production **on demand**, independently of the release gate. Workers
must never run this mode. No CI workflow calls it; CI/GitHub Actions execution
is rejected before any API request. This is not an automatic production smoke.

Use the existing parity entry point with **both** `--only boat` and
`--production-boat`. An optional existing `--feature` filter is allowed. The
opt-in rejects Modal/Docker selection, account-matrix mode, staging origin,
non-HTTPS/non-origin URLs, duplicate/unknown flags and a staging cleanup journal.
Without the opt-in, parity remains staging-only and Boat is not part of the
gate. The flag is operator acknowledgement, not a credential or a substitute for
the server's normal actor/org authorization.

Coordinator procedure (never executed by workers):
1. Select one existing production Boat snapshot and the coordinator's own model
   account/org. Supply one valid selected Boat case via ARMADA_SMOKE_CASES.
   These are identifiers, not credentials; no snapshot or host registration or
   production deployment settings are changed.
2. Set ARMADA_URL to the exact production Armada **API origin** (no path, query,
   userinfo or fragment). Read the production bearer securely from stdin/env,
   never argv or a checked-in file. Set ARMADA_SMOKE=create_real_compute to
   acknowledge real compute explicitly.
3. Run manually outside CI/worker execution:

```sh
# Coordinator only: replace the origin and supply an identifier-only case file.
export ARMADA_URL='https://YOUR-PRODUCTION-ARMADA-ORIGIN'
read -rs ARMADA_TOKEN; export ARMADA_TOKEN; echo
export ARMADA_SMOKE_CASES="$(cat /path/outside/repo/production-boat-case.json)"
export ARMADA_SMOKE=create_real_compute
bun scripts/post-deploy-smoke.ts --parity --only boat --production-boat
unset ARMADA_TOKEN
```

Case shape (identifiers/placeholders only):

```json
[{"provider":"boat","harness":"codex","org":"<production-org-id>","golden":"<existing-production-boat-snapshot>","model":"<configured-model>","modelAccountId":"<coordinator-model-account-id>"}]
```

Only the sandbox ID returned by this invocation's own launch may be prompted,
resumed, stopped or deleted. The probe never sweeps a staging journal, lists
pre-existing sandboxes for cleanup, or replays an ambiguous launch. Cleanup runs
after failure for a confirmed owned handle. Unknown allocation or failed delete
is explicit coordinator reconciliation debt, never permission to stop unrelated
resources. API traffic stays on the selected origin; token redirects are rejected.
Review pass/fail/not-run and cleanup receipts. Unsupported/unimplemented rows
are not verified support. Mocked tests are not actual production verification.

## Run

From a trusted checkout with Bun installed, set environment variables without
putting the token in shell history or command arguments:

```sh
export ARMADA_URL='https://armada-mcp-staging.up.railway.app'
read -rs ARMADA_TOKEN; export ARMADA_TOKEN; echo
export ARMADA_SMOKE_CASES="$(cat /path/to/staging-cases.json)"
export ARMADA_SMOKE=create_real_compute
bun scripts/post-deploy-smoke.ts
unset ARMADA_TOKEN
```

The normal path launches each case, sends one trivial prompt, waits for success,
checks `git status -sb` and `git ls-remote origin HEAD` in the checkout, stops
the sandbox and checks provider state.

### Concurrent lanes

Default-pin reads and the vault family (no compute) run first, in case order.
After that every independent sandbox runs concurrently in its own lane, one per
case and family: `templates`, `expiry`, `real-model`, `scoped`, and `lifecycle` (the clean
worker, then the dirty preservation worker of the same case, in that order). The expiry TTL
wait therefore overlaps the lifecycle work instead of adding to it (work on one
model account takes turns, see below).
Every step receipt from a lane carries its `case` index and `lane`, so
interleaved output still gives one attributable failure report per case. Each
lane keeps its own cleanup reserve: one lane entering cleanup never extends or
shortens another lane's deadline. The run waits for every lane, including its
cleanup, before journal deletion and passes only if every lane passes.
The scoped-access snapshot diff ignores sandboxes this same run launched through
the owner API in other lanes; any other new sandbox remains unattributed and
fails the probe. Verified children are stopped first. Only a row nothing else
explains waits for launches still in flight to return its handle, until none
is in flight or for at most the longest launch request timeout (10 minutes).
When nothing is unexplained there is no wait, so an unrelated launch does not
delay scoped cleanup or the next scoped parent. A scoped child is registered under its parent's owner and
snapshot without an owner API launch, so the run cannot attribute another case's
child: scoped Codex probes that share an org and snapshot run one after
another, from the baseline snapshot through scoped cleanup. Expiry, templates
and scoped runs on other snapshots are not held by that queue. Scoped parent
launch, ready, and stop receipts have distinct step names in the journal.

A model account admits a bounded number of working agents, possibly one, and
every launch reserves a slot before its fork. Work that occupies the same
`modelAccountId` therefore takes turns across lanes, first come first served:
the template cases first, then every expiry lane, then real-model checks
and clean lifecycle runs. A template launch can take up to 10 minutes, so it
finishes before starting the expiry clock. The expiry lane releases its slot
only once the sandbox is ready and idle. The same account can then run real
turns and lifecycle checks during the natural expiry wait. All lanes finish
their own cleanup, including on failure. A case's dirty preservation run queues
when its clean run ends. A lane is never refused with a conflict caused by its
sibling. Cases on distinct model accounts stay concurrent.

### Pair prerequisites

All selected pairs share staging `ARMADA_ORIGIN`, `ARMADA_SMOKE_TOKEN` and
`ARMADA_SMOKE_CASES`; no per-pair GitHub/provider key. Each needs an authorized
model account for its harness, supported model, org UUID, provider-specific snapshot
and checkout path with origin. `goldenId` names that same snapshot, not the other
provider's. Optional effort and exact skill pins retain their documented semantics.
Boat configuration may remain in ARMADA_SMOKE_CASES during rollout, but it is
ignored and creates no provider/model/GitHub/default/template/vault/expiry probe.
Provider/model keys remain in Armada's vault, never cases or workflow arguments.

The **Post-deploy smoke** workflow is a manual **main-only** entry point to the
same pinned staging deployment-and-smoke workflow used after main merges. It
first deploys the dispatch's main SHA, then smokes that deployment; it no longer
accepts `deployment_status` events. PR, merge-queue (`gh-readonly-queue/*`) and
release-please branch deployments cannot trigger smoke or attach its slow check
to those branches. Dispatch from any other ref is skipped. The publishing Release
workflow remains the only slow gated path: exact release commit staging deploy
and smoke, then production. Main post-merge smoke is not a PR/merge-queue gate.

The manual alias requires all staging deployment secrets and smoke cases; missing
configuration fails before smoke rather than producing a successful no-op
attestation. The old deployment opt-in variables are ignored. Set ARMADA_ORIGIN, ARMADA_SMOKE_TOKEN and ARMADA_SMOKE_CASES
in staging as documented above. Do not restore deployment-event smoke as a
fallback. The pinned deployment and smoke stay serialized together and are not
cancelled by a newer deploy, allowing cleanup to finish.

Each step emits a fixed diagnostic line; failures exit nonzero. API bodies,
command output, tokens and provider error messages are never printed. Requests
and polling are bounded, and cleanup runs even after a failed step. This is
a receipt-scoped smoke, not a fleet-wide resource janitor: a killed runner or an ambiguous create
response can still require operator reconciliation in the staging dashboard.
Do not blindly rerun a timed-out create. Without a deletion journal, stopped resources retain provider disks
according to the normal retention policy; this smoke does not delete snapshots or unrelated resources. With a durable journal,
known sandbox rows are deleted only after their stop/recovery assertions (below).

## Offline validation

```sh
bun test scripts/post-deploy-smoke.test.ts
```

Tests drive the real step logic through a fake API and virtual polling clock;
they require no credentials, network calls, compute or wall-clock waits.

### Managed GitHub runtime mode

`bun scripts/post-deploy-smoke.ts --github-runtime` runs the staging-only native
Git/push check. It additionally requires each case's `disposableRepository` field
(an exact credential-free HTTPS GitHub `.git` origin), both Modal harness
pairs, gate/revision assertions and disposable push authority. See the
[settings, manual renewal and provider-specific broker procedures](github-runtime.md#automated-first-slice-822).
First run the default smoke above with the staging gate off for the stock baseline;
then retire those workers and turn staging on before running the new mode. A zero
exit from this partial check does not authorize production enablement.

For the Modal runtime launch smoke, use a staging golden with Git, gh, and the
normal runtime bootstrap tools installed, but without Python 3 on the image.
Verify the absence of `/usr/bin/python3` and `python3` on PATH, launch with a
disposable private repository, and confirm the initial checkout succeeds.
From the checkout, run `git ls-remote origin` and `gh repo view --json nameWithOwner`
to exercise the installed Git credential helper and gh shim against that repository.

### Work preservation

Both staging workflow entrypoints now pass `--work-preservation`. This mode
refuses any origin other than `https://armada-mcp-staging.up.railway.app` before
making requests. The existing case format is unchanged: every selected pair runs
twice, using separate disposable sandboxes. The first must start clean with no
local-only refs and stop without a preservation note or recovery archive. The
second creates a single empty, unpushed commit (no remote push), stops, retrieves
the same recovery endpoint used by `armada api sandbox/recovery`, and checks the in-memory
tar manifest for that exact commit. The selected bundle pack is indexed with Git
in a private temporary object store, then Git must read the expected commit
object. Incremental bundle prerequisite parents/trees need not be present; this
is an object-payload check, not a full checkout/restore. The archive is capped at
3 MiB base64, Git subprocesses at 10 seconds each, and the temporary store is
removed in a finally block. No tar paths are extracted. Archive contents, commit
IDs and Git/provider output are never logged. The smoke runner now requires Git.

Named steps are `preservation_clean_checkout`, `preservation_commit`,
`preservation_clean_stop` and `preservation_archive`. Missing or mismatched
archives fail with `preservation_failed`; the existing stop and cleanup receipts
still confirm provider termination. Recovery is checked after stop/status so a
lifecycle capture overwriting the stop result cannot silently pass.

Budget: two allocations and two trivial model turns per selected pair, instead
of one. Expect roughly 4–10 minutes per pair (provider/model dependent); the
functional probe phase has a 35-minute work budget plus five minutes of local
cleanup. Historical and final receipt sweeps bound each request to two minutes.
Slow selected pairs can exhaust the work budget and
fail closed. Cost is twice the baseline sandbox/model usage, plus small recovery
storage; stopped disks/archives retain the normal retention cost. No dollar
estimate is reliable without the configured provider/model rates. Do not run
this mode with production credentials. Live staging execution is performed by
the existing post-deploy workflows, not by a PR or offline test run.

### Template and skill pins

The template mode exercises personal readable-variable templates and pinned
public/private skills on the explicitly selected provider × harness cases when
the corresponding exact pins are configured.
A random disposable value must be read by the native
agent (not included in the prompt), while a plain exec must not inherit its
environment binding. Installation receipts must match the requested exact pins.
Private installation is skipped only when Skillpack connection metadata confirms
no personal or matching-org key is configured; a configured but unusable key is
a failure. Template, variable and sandbox cleanup runs even after a failed check.

Both staging entrypoints pass `--templates-skills` in addition to
`--work-preservation`. The new mode also refuses any origin other than the exact
staging API origin before requests. It can be run independently with:

```sh
bun scripts/post-deploy-smoke.ts --templates-skills
```

For this mode every case additionally requires `goldenId`. Optional `publicSkill`
(`org/slug@exact-version`) and `privateSkill` (`slug@exact-version`) enable their
individual install checks. Omit either pin to emit an explicit
`skill_pin_not_configured` SKIP for that step, while the readable-variable template
launch, answer and exec-isolation checks still run. For example,
add `"publicSkill": "your-catalog/public-smoke@1.0.0"` and
`"privateSkill": "your-private-smoke@1.0.0"` to each existing case, using real
accessible pins. There are no default pins; malformed supplied pins fail configuration.
The selected `modelAccountId` is pinned to its current metadata version through
`creds/list`; no silent default-account substitution is used. The existing
`repo` remains the absolute exec cwd, not a template repository selector;
template launches use the snapshot's default native cwd.

Cases are the explicit enabled provider × harness matrix, as in the baseline.
There is still no ordinary sandbox capabilities API; a configured unsupported
pair fails rather than silently skipping. Keep the staging cases current.
The existing staging token needs readable-variable/template create/delete,
credential metadata, launch, interior access and stop permissions. Provider/model
keys and Skillpack keys remain in Armada's staging store, never in the cases.

Per pair, the first template carries the random variable, with a public pin only
when configured; a second template launch checks a configured private pin if a
key is available. Both the completed launch
manifest and sandbox status must carry matching receipts (reference, exact
version, skill ID, SHA-256 checksum and registry origin). The agent answer must
equal the random value exactly, and plain exec must see the variable as unset.
A private-key skip is a separate structured `skip: true` receipt, not a pass.

Budget: this adds one public and up to one private sandbox/model turn per pair,
roughly 3–8 minutes extra per pair depending on install/provider/model latency.
Combined with work preservation, expect three or four sandbox allocations and
model turns per pair, plus Skillpack install traffic; compute/model charges are
roughly three or four times the original one-worker baseline. The shared
35-minute work deadline and five-minute cleanup reserve are unchanged; slow
matrices fail closed rather than extending the run. Each new sandbox has a
15-minute TTL. Stopped disks and tombstoned metadata use normal retention.

Cleanup attempts every known sandbox, template and variable even if an earlier
cleanup fails. Lost variable/template create responses are reconciled by their
unique random names. An unknown launch response is never retried: without a
cleanup handle the run reports `cleanup_unconfirmed` and requires operator
reconciliation before rerunning. A final `template_cleanup_summary` reports
`leftoverSandboxIds` for failed stops and `uncertainLaunches` with the template
ID/name, exact durable launch request key and returned request ID when available.
These handles survive template deletion; never retry a launch with a new key to
reconcile it. Non-success launch receipts retain allowlisted `state`/`reason`
labels (including Skillpack transport/authorization and allocation uncertainty);
unknown remote text is replaced by `unrecognized_refusal`. This remains a smoke, not a resource janitor.
No live staging run or deployment is implied by the offline API tests.

### Sandbox lifecycle and timings

Both staging entrypoints additionally pass `--lifecycle`. This flag is
independently runnable against the exact staging origin and needs no new case
fields. It reuses the ordinary clean-case worker, not the template worker:
launch → ready → send/wait → idle steer refusal → extend → stop → send/resume →
wait → final stop. The existing dirty preservation worker is not resumed.

Named verdicts include `list_ready`, `steer_refused`, `extend`, `list_stopped`,
`resume_send`, `resume_wait`, `list_resumed`, `stop_resumed` and
`list_stopped_final`. Idle steer must return exactly HTTP 409 /
`no_running_turn`; other errors and accidental admission fail. Extension must
advance the persisted expiry and match the status receipt. List/status checks
compare this worker's ID, harness, provider, status and expiry, with owner/harness/
status filters and bounded pagination (at most 20 × 200 entries).

A named `time_to_ready` pass records milliseconds from immediately before
launch through its ready observation, tagged with provider/harness and case.
Each ordinary worker also emits `lifecycle_cleanup_summary`, with total elapsed
time, known leftover IDs and an explicit unknown-launch flag. An ambiguous
launch cannot be retried or declared clean: use the reported `org`, `golden` (snapshot name),
and `startedAt` fields to reconcile staging resources before rerunning. No new
correlation API is introduced. Interrupted runners still require operator reconciliation.

This mode adds one tiny model turn and one retained stop/resume physical incarnation
per selected pair, not a new logical sandbox. Expect roughly 1–4 extra minutes
per pair; provider cold-start/model rates determine cost. Extension requests
1860 seconds from now (initial logical TTL 1800), within existing Modal physical
headroom, then cleanup stops compute; no TTL wall-clock wait is added.
The run reserves 35 minutes for work and five minutes for cleanup.
Lifecycle polling uses the measured step deadline when available and the
existing poll limit otherwise.
Lifecycle alone is not expiry-as-stop proof; use the expiry check below.

### Personal vault

Both staging entrypoints additionally pass `--vault`. Standalone
`bun scripts/post-deploy-smoke.ts --vault` performs only vault checks, allocating
no sandbox/provider compute. Every selected provider × harness case gets fresh
personal variable/secret names under its staging org UUID. No new case fields,
provider keys, database access or migrations.

Named verdicts cover variable set/list/read, secret set/list metadata-only,
secret read refusal (direct control API400/invalid), rotation v1→v2, stale
rotation409/conflict with unchanged version/epoch, revoke v2→v3, and refused
rotation after revoke with unchanged revoked metadata. These are management/API
checks, not runtime secret delivery or multi-user RLS proofs.

Secret values are random disposable canaries protected before any request.
Success metadata accepts only the shipped metadata columns; responses are checked
for canary echoes. Error envelopes are checked too, before an expected409 can be
accepted. Canaries, readable values, response bodies and exception text are never
printed or written to local files; HTTP bodies are authenticated over HTTPS.
Only owned identifiers/names appear in cleanup summaries.

Finally, reconcile exact owned names/current metadata versions, delete the secret
then variable, and continue cleanup if either fails. Unknown mutations are never
replayed. A known ID is still deleted when a list omits it; an unknown create
with no discoverable ID stays unconfirmed, with its exact random name reported.
`vault_cleanup_summary` lists `leftoverSecrets` / `leftoverVariables`; a lost
delete acknowledgement can be confirmed by read-only absence, without replaying
the write. Normal runs leave only deleted metadata/audit history under ordinary
retention; no active secret/value or compute remains.

Approximately16 small API requests per pair, plus bounded reconciliation reads
on failure; expect seconds per pair, no model/compute charges. The shared
35-minute work deadline and five-minute cleanup reserve apply, with each request
bounded by remaining time. Missing staging personal-vault permissions/encryption
configuration fail closed. The existing smoke token must have personal vault
management rights. No live staging receipt is implied by offline tests.

### Durable recovery handles and repeat reads

The existing `--work-preservation` checks now also verify the durable recovery
reference, not only the latest archive payload. Empty unpushed commits use a
fresh per-worker message marker, so two workers started in the same second
cannot accidentally share the same commit identity.

After Git validates the archive/expected commit, `preservation_recovery_handle`
parses the saved note's sandbox/recovery UUID pair, requires this sandbox, and
fetches that exact `recovery_id`. It must return the same archive as the latest
lookup. `preservation_unknown_handle_refused` probes a fresh absent UUID and
requires null, so an endpoint that ignores the selector cannot falsely pass. `preservation_recovery_read_only` repeats the latest read and confirms
the worker remains physically reported stopped and its preservation note is
unchanged. Clean stops also retain their no-note invariant after recovery reads.
A changing/missing explicit archive or changed note fails closed; no full
checkout/restore is claimed beyond the existing Git pack/object proof.

The earlier stop receipt is invalidated before these verification reads, so any
failure still runs idempotent cleanup rather than trusting potentially stale
state. `preservation_cleanup_summary` reports known leftover IDs or an unknown
launch with `org`, `golden` (snapshot name), and `startedAt`, plus a validated
recovery ID when available.
Archive bytes, commit IDs and note/provider text are never logged.

No new allocation, model turn, case field, secret or migration. The dirty worker
adds two bounded archive readbacks, an absent-handle probe and one status observation (up to roughly5.4MiB
extra base64 response data at the existing2MiB raw archive ceiling); the clean
worker adds one status read. Expect seconds of API/storage traffic under the
existing35+5-minute shared deadline. Git's bounded private temporary object store
and finally cleanup are unchanged. Offline tests are not live acceptance receipts.

### Default skill pins

`--default-skills` deliberately requires `--work-preservation`: it reuses that
clean/dirty worker pair and its cleanup inventory, adding no allocation or model
turn. Both staging entrypoints include the flag. Every case requires its existing
org and snapshot UUIDs; canonical casing is used.

Before any compute, named `default_skills_golden`, `default_skills_org` and
`default_skills_personal` reads fetch the shipped defaults API. The client derives
snapshot < org < personal precedence by skill slug independently of the server's
merge helper. No defaults are changed: concurrent settings edits can intentionally
fail the probe rather than overwrite someone else's configuration.

The clean launch omits both explicit skills and opt-out, then
`default_skills_receipts` checks the exact effective pins, including versions,
IDs, checksums and registry origin. For a full launch response it compares the
launch and persisted status receipts and checks the returned snapshot ID. For a
Modal admission receipt it verifies the sandbox in owner inventory filtered to
the expected snapshot, then waits for setup to settle successfully and checks
persisted receipts on a fresh status read. Lost acknowledgements recover by
request key and also require successful setup before accepting the receipts.
The dirty worker supplies `skipSkillDefaults: true` and no explicit pins. Its
`default_skills_opt_out_receipts` check expects zero pins. Both workers still
run their normal work preservation and recovery checks.

If all defaults are empty, empty receipt evidence is still checked, but delivery
steps emit explicit `no_default_pins_configured` SKIPs instead of claiming a
non-empty install/opt-out proof. Configure real defaults through the existing
settings API/UI when pins are available; no dummy catalogue pin is required.
Nonempty defaults must be installable, including a working key for private pins:
broken configured defaults fail rather than skip. Explicit template-pin probes
opt out of defaults so their separate receipt checks remain isolated.

Each pair adds three read-only policy calls. Full acknowledgements add two
status reads. Admission receipts add owner inventory and bounded status
observation for each worker. Installs follow normal defaults. Model and registry
latency stays within the shared work and cleanup deadlines.

### Scoped Armada access

`--scoped-access` requires `--work-preservation`. Each Modal Codex case runs
two dedicated parents on the scripted account. The enabled parent requests
`armadaAccessVersion: 1` and `maxActiveChildren: 1`. The no-option control
omits the grant and opts out of skill defaults. Each probe emits a
`scoped_access` journal entry with `model: scripted`. GitHub, lifecycle, and
work-preservation turns still use the case's ordinary model and account.
Claude cases emit a `codex_only` skip. Codex cases require staging scoped
access to be configured.

For a prompt-free Modal admission receipt, the runner follows the parent ID.
Owner inventory confirms the provider and harness under the requested snapshot
filter. After setup settles, a fresh ready status confirms the parent's model,
account version and visibility before the scoped turn. Readiness and
configuration share the scoped launch budget from acknowledgement, capped by
the run deadline.

The parent drives the configured scoped MCP launch, message, read, and stop
tools. The runner uses the owner API to verify receipts and clean up compute.

When the enabled probe sees no launch, `scoped_launch_diagnostic` records
`parentReply` for the accepted turn. A `no_access` reply can mean the tool was
absent or a call was denied. A `missing_marker` reply means the scripted endpoint
did not recognize the prompt. The other classifications are `completed`,
`stopped`, `other`, `ambiguous` and `none` (no final reply).
`keyedLaunchOutsideTurn` indicates that a top-level launch with this probe's
exact key appeared outside the accepted turn, including missing turn attribution.
Neither field prints the reply or key, proves a launch or authorizes cleanup.

Named proofs: parent configuration, native turn, actual correlated child launch,
message, nonpartial child assistant answer (not prompt/tool echo), stop and
operation ordering. Launch is idle; message supplies a fresh answer challenge.
Input selection must match the parent's snapshot/account/version/model. Read
evidence must match the child identity/binding. A no-option control must show no
successful delegated effect and either no tools with a fresh no-access reply,
or the exact authority denial for the valid launch request—not generic failure.
This is a live native control, not a claim that separately supplied user tokens
are banned; backend scope/epoch denial remains covered by its owning tests.

Before parent allocation, record a complete ordinary inventory for the owner and snapshot.
After the parent is quiesced/stopped, cleanup re-reads bounded logs and inventory.
Only receipt-claimed IDs corroborated as new owned rows can be stopped with the
owner API. Preexisting, parent, unverified and unclaimed IDs are never blindly
stopped. `scoped_cleanup_summary` retains parent/local request key, operation
UUIDs and leftover/unverified/unattributed IDs/uncertainty without raw tool text.
When another lane of the same run lost an owner launch outcome (no handle), or
a launch was still in flight when the bounded wait ended, the summary also sets `unknownSiblingLaunch` beside any unattributed ID: the probe
still fails, but that ID may be the other lane's sandbox rather than a child.
Unknown mutations are never replayed; reconcile reported handles before rerun.
If the parent's stop cannot be confirmed, cleanup still attempts safe known
children but must report an unquiesced producer/future-child uncertainty. A
snapshot taken while a parent remains active is never declared final/clean.

Budget: two dedicated parent allocations and one idle child with one short
message per supported pair. Parent
polling is capped at300 observations (~5minutes plus bounded request latency),
native child reads at20, logs/inventory at20pages; shared35+5-minute deadline still
wins. Normal cleanup stops all known compute. The shipped delegated launch has
no TTL field: child defaults to4hours (plus existing provider headroom), so a
rare unconfirmed allocation can require immediate operator reconciliation.
Never invent a TTL parameter or repeat launch to discover its outcome.
Use dedicated/exclusive staging smoke actors/cases, clean secretless snapshots,
named account UUIDs, and a staging public MCP URL; no production origins/sessions.
No migrations/new credentials/case fields. Offline tests are not live receipts.

### Runtime GitHub refresh

Both staging entrypoints add `--github-refresh`, requiring `--lifecycle`
and excluding managed-runtime test modes. It reuses the
ordinary clean worker; no additional allocations or model turns. Readiness is
recorded immediately before the new `github_launch_access` read-only git
probe. This proves origin access before the first model turn or explicit
repair, so a later repair cannot mask broken launch access.

The `github_refresh` step requires a successful Armada runtime configuration
receipt for the same sandbox, with a GitHub login, runtime epoch and configuration
revision. The smoke journal records only whether validation passed. Token
renewal after expiry is covered separately from this receipt check.

### Ordinary expiry-as-stop

Both staging entrypoints add `--expiry`. Standalone
`bun scripts/post-deploy-smoke.ts --expiry` runs only this family.
It is admitted only on the exact staging origin. Combined mode requires
`--lifecycle`, so template-only early returns cannot silently skip the probe;
unsupported combinations are refused.

For every selected pair, launch one additional prompt-free ordinary worker
with a 180-second logical TTL, no connections and default skills opted out.
Named `expiry_launch`, `expiry_ready` and `expiry_deadline` steps check its
identity, readiness, persisted effective TTL and bounded expiry receipt.
The existing paginated sandbox/list API supplies provider/harness, effective
TTL and stop timestamp; sandbox/status supplies the physical state/reason.
List reads filter owner and harness and allow at most20pages of200rows,
matching the known worker ID without assuming undocumented status fields.
`expiry_time_to_ready` records readiness immediately, before waiting for TTL.

`expiry_as_stop` polls status without sending, extending or explicitly stopping
the worker. Success requires logical stopped, the matching physical stopped
state (Modal stopped), unchanged expiry, reason exactly
`expired`, and a stopped timestamp at or after that expiry. Failed workers,
early/manual-looking stops, changed deadlines and provider hard exits without
the expiry reason cannot count as proof.

A failing known worker gets one explicit cleanup-stop attempt plus read-only
reconciliation (never mutation replay). That cleanup cannot convert the expiry
verdict to success. Failed workers retain logical failed status after cleanup;
their finite durable stoppedAt receipt confirms physical exit because the
terminal-failure status projection intentionally hides provider state. A failed
row without that receipt remains unconfirmed. `expiry_cleanup_summary` reports leftover IDs or ambiguous
launches with `org`, `golden` (snapshot name), and `startedAt`. Lost create
responses are never retried.
This is not a resource janitor: an interrupted runner or unknown create still
requires operator reconciliation.

Expected added duration: about 3–5 minutes per pair, overlapping the other lanes; no model
turns, one extra short-lived worker per pair plus normal retained-disk cost.
Each request remains bounded by the existing shared 35-minute work deadline
and five-minute cleanup reserve. Readiness, TTL metadata and natural stop proof
use the measured `expiry_ready`, `expiry_deadline` and `expiry_as_stop` budgets.
The TTL check shares one deadline across all inventory pages, and natural stop
proof includes its final inventory read. Without a measured entry, the TTL check
retains its existing per-request timeout and pagination limit, readiness allows
120 observations and natural expiry allows 360. Cleanup still allows 120
observations. Staging operators must budget this extra compute time.
No production, new capabilities or migrations.
The coordinator executes the eligible Modal pairs after merge; fake transport tests
prove verdicts and cleanup, not real-provider expiry success.

<a id="golden-runtime-integrity"></a>

### Snapshot runtime integrity

Both staging entrypoints enable `--golden-runtime`. On the existing ordinary
worker (only the clean worker when preservation is enabled), named
`golden_helper_integrity` and `golden_skillpack_integrity` steps verify installed
bytes, executable resolution and version/protocol. No extra allocation or model
turn is added. The flag refuses non-staging origins, template-only
combinations without preservation or lifecycle (which would otherwise return
before the ordinary worker checks).

The helper must match the bundled architecture-specific digest and closed
0.1.0/protocol-1 report. Skillpack and skillpack-runtime must match the contents
of the SHA-256-pinned runtime-v0.3.5 release archive used by the snapshot bootstrap.
The probe downloads that archive to a private temporary directory, verifies its
pin before extraction, compares both installed executables, and removes its
temporary files. It never installs, repairs, or executes downloaded binaries.
The helper bootstrap symlink and the Skillpack command must resolve to the verified bytes;
the helper is not required on PATH (Modal exec intentionally omits user-local bin). missing, stale, altered,
unsupported-architecture or unavailable-download cases fail closed and the
existing worker cleanup still runs. Guest output is not printed.

Prerequisite: staging snapshots must contain the shipped helper and Skillpack
runtime (a snapshot built with the soft Skillpack download warning will fail this
check and needs an operator rebuild). No policy, production or database changes.
Expected added duration: seconds to about one minute per pair; two existing
60-second exec bounds and the shared 35+5-minute run deadline apply. Cost: one
pinned release download per pair plus trivial hashing/exec, with no model usage
or extra worker. Offline transport tests do not prove deployed provider bytes;
the coordinator runs the eligible Modal pairs after merge; Boat omission is not a pass.

## Dashboard read probes (password-free)

Both staging workflows run `bun scripts/dashboard-read-smoke.ts` concurrently
with compute smoke. This uses the **fallback read-level approach** from #1460,
not signed-in HTML. The dashboard authenticates with a Supabase session cookie;
the existing Armada service bearer cannot mint one. No existing smoke credential
authorizes Supabase admin-generated links. We do not provision a password, user,
admin key, or session secret.

Only the existing `ARMADA_URL`, `ARMADA_TOKEN` and `ARMADA_SMOKE_CASES` are needed.
Every distinct case org is checked. Named steps are `dashboard_configuration`,
`dashboard_sandboxes`, `dashboard_hosts`, and
`dashboard_launch_options`. Each read step has a 15-second bound and reports only
pass, elapsed time and a closed failure code; response bodies and credentials
are never logged. Non-2xx, error states, malformed/skipped rows, incomplete
pagination and slow answers fail, rather than silently disabling a probe.
Docker host list routes must be enabled on staging.

`dashboard_sandboxes` calls the server `/api/v1/sandbox/list` endpoint (not the
dashboard page) and imports the dashboard's own
`parseSandboxListMetadata`, rejecting skipped rows even though the UI tolerates
them. Hosts and launch options use the same dashboard parsers.
These are read-only API calls; no compute or account is created.

**Uncovered:** actual HTML rendering, hydration, session cookies, selected-org
handling and user-JWT RLS/Supabase RPC paths (including sandbox costs, membership,
snapshots and other resource pages). These probes do not claim full dashboard page
coverage or prove that the dashboard's RPC schema matches the control API.

Coordinator check after merge (workers have no staging access): run the staging
smoke and confirm all named steps pass for the existing smoke identity within
the bound. No new credentials should be configured. Offline proof:
`bun test scripts/dashboard-read-smoke.test.ts` injects malformed sandbox rows
through the real parser and confirms only `dashboard_sandboxes` fails, with
siblings finishing. Staging evidence remains the coordinator's responsibility.

## Migration ownership

The standalone `migrations.yml` workflow is manual/main-only for previews,
history and owner repair; it neither independently applies staging SQL nor
applies production SQL. There is no release-only-gates toggle or successful
missing-configuration no-op to authorize promotion.
Staging SQL belongs to the serialized pinned deployment path; production SQL
belongs only to the validated publishing-release path. See
[releasing](releasing.md) and [database migrations](database-migrations.md).
Historical workflow behavior is not a current deployment prerequisite.

## Targeted staging checks

These supplement automated smoke families, not evidence that they passed. Use
only authorized **disposable staging** resources and synthetic canaries. Workers
do not deploy, apply migrations, alter production or acquire operator secrets.
Product/API contracts live in [templates](templates-cli.md) and [vault](vault-cli.md).

### Vault and template authorization

- As personal owner/peer/admin/outsider and org member/admin, test explicit
  scope, personal invisibility even to admins, shared reads/admin-only writes and
  immediate denial after membership removal. Direct PostgREST must neither expose
  ciphertext nor bypass API writes. Audit/tombstones contain IDs, operation,
  version/outcome/time, never value-derived length/hash/prefix/suffix.
- Test empty variables, multiline/literal shell text, reserved names, NUL/invalid
  Unicode, >8 KiB inputs, empty secrets, stale/concurrent rotation/revoke and
  terminal revoked names. Errors must not echo random canaries. Check omitted
  expiry preserves it, null clears it, both direct and upload/commit. Uploads
  expire after five minutes and reject wrong actor/org/replay. No secret reveal
  API, provider traffic or backup-erasure guarantee follows from vault management.
- Create personal/org templates on each provider with two distinguishable variables
  (one empty), exact tools/model/effort, and accessible public/private skill pins.
  Verify native configuration and manifest/receipt checksums, including idle-first-
  send, stop/restore, new Modal runner and cleared Boat `/run` rehydration. No values
  should enter build/pull/init or unrelated exec **environment**. Boat's 0644 JSON
  file remains intentionally readable to guest users/exec: this is not secrecy.
- Readable source edits/deletion after admission retain frozen manifest values;
  normal independent sandbox/model/tool authorization still applies. Secret
  bindings instead re-resolve exact references with current ownership/version/
  revocation/expiry. Test a random secret through template CLI/dashboard picker:
  agent reports a boolean, never prints it; APIs return references only. Rotate,
  require old-version new/later delivery refusal, republish; revoke and require
  denial. Do not claim previously delivered copies were erased.
- Reject personal refs in org templates, stale account/ref, removed snapshot,
  disabled tool or remap before allocation. Revoke during init: no hydration or
  first prompt, and confirm stopped compute. Concurrent matching key/body and
  replay after restart/lost response keep one allocation; changed input conflicts.
  Snapshot A in-flight stays A (or refuses if retired); a new key may follow
  rebuilt B without republication. Unknown fork remains reconciling: inspect
  recorded logical/provider IDs and labels, never delete its fence/request or
  submit a fresh key to guess. Frozen results replay unchanged after tombstoning.
- Compare actionable direct/API/CLI/dashboard refusal messages, stale revisions,
  pinned-account override refusal and private busy-holder link visibility. A
  definite refusal can choose an eligible alternate account/new request; uncertain
  allocation cannot. Check both public proxy and MCP operations.

### Raw delivery and the existing taint gate

Template raw-secret environment delivery is enabled by owner decision on Boat and
Modal using ordinary lifecycle/readable transport, including Boat's readable file.
**No taint is added and no secret-safe recovery, retention, snapshot, redaction or
erasure is promised.** Agents/children, same-UID/root, provider-key holders and
publishers can read/exfiltrate plaintext. Transforms, screenshots, files, commits
and network output evade known-value masking; rotate upstream after exposure.

The existing irreversible `application_secret_tainted` marker is a separate first
gate: preservation/recovery, ordinary prompt resume and all ordinary exec refuse
before native hooks. On a deliberately marked disposable Boat sandbox, allow
provider TTL archival while SQL remains ready, then test CLI/MCP/control exec:
no command or compute revival. Running tainted exec also refuses. Stop/delete
must still clean compute with value-free preservation warning. Do not set this
marker on real workloads or infer that template delivery uses it.

This is **not** concurrency-safe hydration or provider-internal recovery fencing.
Provider-internal recovery (including Modal filesystem recovery images) is not
covered by this first gate; it cannot authorize proposed hardening. Keep permanent
exposure history/tombstones in rollback/restore; dropping the marker is unsafe.
Database deletion does not erase backups, provider disks/events or delivered
copies. The broader [hardening design](design/templates-variables-secrets.md)
remains proposed, not a prerequisite silently imposed on owner-approved raw delivery.

### Native Boat stop

**Historical procedure, not a staging/release acceptance step.** Do not execute
this Boat procedure on staging. On-demand production verification is
coordinator-only through the explicit parity opt-in above; this old direct
sequence is not a substitute authorization.

The original procedure used an ordinary **native** Boat sandbox, not the enrolled runtime lane.
Exercise exec/send/wait/logs, then `armada stop ID --json` twice: return stopping/
stopped, not lease conflict or a second physical stop. Status/detail remain readable
while archiving; once Boat confirms archival, list shows stoppedAt. If unconfirmed,
retain retry reason and investigate Boat archival, never infer exit from time or
resume. After completion repeat stop; require one `sandbox_stop_dispatch` for the
successful archival, not repeated dispatch while archiving. Contested observations
return authorized persisted state; pending archival/unconfirmed failed stop cannot
make wait claim the native turn settled.

### Database runtime readiness

`/healthz` uses the existing serving SQL pool's read-only `select 1`. Success is
200/ok/version; failure or two-second observation deadline is503,
`database_unavailable`, no-store and Retry-After5, never raw driver/connection data.
Results cache for one second and share **one** in-flight query. Observation timeout
does not cancel raw SQL or permit another pool/query buildup; late success cannot
publish recovery without a fresh successful observation.

In authorized disposable staging, block serving pooled sockets/queries **after
boot**, not merely new connections. After cache expiry require bounded503,
including concurrent probes without query-per-probe growth. Restore; wait for
old query settlement/cache expiry and require fresh success/200 without restart.
Separately stall a readiness query: stay503 until it settles; late success alone
cannot recover. Capture safe timings/proxy query counts. This is not proof of
writes, migrations, Auth, providers/models. Railway health gates deployment, not
a promise that it continuously restarts running deployments.

## Subject-specific acceptance

Use [runtime validation](runtime-startup.md#validation),
[Boat runtime](boat-runtime-first-prompt.md#staging-acceptance),
[Docker hosts](docker-host-daemon.md) and [OpenCode](runtime/opencode-modal.md) for their implemented feature gates and real-provider checks.
Synthetic protocol/build proofs are not inference or production acceptance.

## Sandbox deletion receipts

Both staging workflows upload `.smoke/sandboxes.json` as an artifact even when probes fail, restore the latest named artifact across branches/tags, and set
`ARMADA_SMOKE_JOURNAL` for the compute smoke. Launch receipts are persisted before
probe validation; cleanup deletes known IDs after all stop/recovery assertions.
The startup sweep submits one stop and one DELETE per older sandbox ID, up to 32 IDs;
current-run deletion has an independent 64-ID bound. It never lists all stopped
sandboxes for deletion. The target `smoke_cleanup_summary.remainingRows` is zero;
deleted audit rows remain but do not grow active dashboard lists.

For a manual staging run set `ARMADA_SMOKE_JOURNAL` to a durable receipt path.
Without it, the legacy operator smoke retains its stop-only behavior. The removed
`--orchestrator` mode is refused before compute; no compatibility mode is available.
Lost launch responses or forced termination before persistence require coordinator
reconciliation: direct launches have no idempotency lookup. Unknown outcomes
fail the run instead of claiming zero growth. Artifact expiry can lose retry
receipts; preserve `smoke_sandbox_receipt` output as independent audit evidence.

Coordinator checks: compare org counts before/after a normal run; deliberately
fail a probe after launch; restore one known smoke receipt on the next run and
verify its deletion while an unrelated stopped sandbox remains unchanged.

## Historical cleanup plan

1. Recover an explicit ID manifest from trusted smoke execution receipts. Each
   entry is `{ "requestKey": "post-deploy-smoke:<UUID>", "org": "<staging org>",
   "id": "<sandbox UUID>" }`. The key labels the original smoke request in the
   audit manifest; it is **not** a server-side sandbox label. Keep its source run
   URL alongside the manifest. Never manufacture attribution from stopped status,
   age, owner or snapshot. Old direct launches did not persist labels: without
   trustworthy receipts, stop and request coordinator attribution.
2. Set `ARMADA_URL=https://armada-mcp-staging.up.railway.app`,
   `ARMADA_SMOKE_ORG=<exact staging org from receipts>` and
   `ARMADA_SMOKE_JOURNAL=<manifest path>`. No token is needed for dry-run.
3. Run `bun scripts/cleanup-staging-smoke.ts`. Inspect candidate counts and source
   receipts. Wrong origins (including production) and mixed-org manifests are
   refused before requests.
4. Set `ARMADA_TOKEN` through the staging secret store, then run
   `bun scripts/cleanup-staging-smoke.ts --delete`. At most 32 explicit IDs are
   attempted per invocation, with one stop and one DELETE per ID. Counts are
   printed and failures return nonzero. Preserve
   the source manifest and partition into batches of 32. Already-deleted IDs can
   safely be repeated. Never paste tokens into argv or logs.
5. Compare the staging org's visible sandbox count before/after. Run an ordinary
   staging smoke, check all deletion steps and final count zero, then confirm the
   visible count did not grow. No deployment or migration is part of this script.

Offline checks: `bun test scripts/smoke-sandbox-cleanup.test.ts scripts/cleanup-staging-smoke.test.ts`.
Coordinator checks: deliberately fail a probe after launch; restore a journal with
one known leftover on the next run; verify unrelated stopped sandboxes survive.

## Diagnosing and reconciling deletion

`delete_smoke_sandbox` reports the sandbox ID and whether cleanup settled. Each
selected sandbox gets one bounded DELETE request per sweep. The final sweep
runs after functional lanes have handled shutdown. The startup and manual sweeps
first make one stop request to recover sandboxes from interrupted runs. The
receipt settles on a matching `deleted`
response or an explicit HTTP 404 `not_found` from the sandbox endpoint.
Ordinary receipts are processed before delegated child receipts because the
server requires the parent to be durably deleted first.

HTTP 409 can mean either a refusal to start deletion or an operation still in
progress. A 409, a lost response, or a mismatched receipt fails cleanup and
keeps the ID in the journal. Failure output includes the HTTP status and a safe
error code. Restore the journal on the next run or use the manual sweep for
known receipts. A 404 settles the logical receipt only. It provides no evidence
about a provider machine whose allocation never registered a sandbox row.

### Modal and Docker parity observation (#1532)

Run `bun scripts/post-deploy-smoke.ts --parity` against staging with the usual
`ARMADA_TOKEN`, `ARMADA_SMOKE=create_real_compute`, and `ARMADA_URL` guards.
`ARMADA_SMOKE_CASES` must retain one Modal and one Docker case for a full parity
run. Any Boat entries (including malformed/duplicate Boat entries) are ignored.
Use `--parity --only docker --feature exec` to run one provider/feature;
a provider-filtered run may supply only that provider case. Unknown or duplicate
filters are rejected before any request. All
cases supply `org`, `harness`, `model`, and `modelAccountId`. Modal also
supplies `golden`; Docker instead supplies `hostId` (an already registered owned
host). Normal launch uses the server-selected official environment, or an
authorized host-local `snapshotId` for the dedicated snapshot probe; do not
add an `image` selector to a normal launch request. No SSH, registration,
host startup, preview lifecycle endpoint or provider credentials are used.
The configured host is checked through host discovery; an offline host produces
one explicit `host_offline` diagnostic without preventing Modal probes.

This is an **additive observation**, not a replacement for any existing deploy
gate or its flags. No workflow/deploy failure policy changes. The command fails
if any advertised operation fails; unsupported operations are reported separately
with the server's `launch/options` reason, never as passes. Dependent operations
that cannot run are failures with a dependency reason, not unsupported claims.
The matrix inventories every requested feature. Implemented probes are
launch/send/status/logs/exec/stop/resume/delete and resume-recall (a random token
remembered before stop and recovered after resume). Exec checks a fixed stdout
marker as well as successful exit. Other rows are explicitly
`not-run: probe_not_implemented`: this is an incremental migration, not proof
that those features work or are unsupported. The older scripts remain until
their checks are migrated. A filtered run still executes launch and cleanup
prerequisites, plus send/stop/resume when recall needs them; these have separate
`prerequisite:*` rows. Nonselected cells remain `not-run`. Unsupported and
not-run counts are printed per provider; only failures make the run nonzero.
There is at most one launch attempt per selected provider, recorded as
`starts` in JSON; stop/resume can allocate additional provider compute.
A full run is not bounded to two minutes; a feature filter skips unrelated
turns, but provider startup time still applies. Client request builders and
cleanup-row reconciliation are follow-up work; do not treat this runner as
evidence those acceptance criteria have passed. The final
`provider_parity` JSON line contains the entire matrix, and the Markdown table is
appended to `GITHUB_STEP_SUMMARY` (or printed locally). Normal sandbox cleanup
journaling via `ARMADA_SMOKE_JOURNAL` remains available; retain that journal after
unknown outcomes for reconciliation. This command creates real staging compute;
a procedure or fake-API test is not evidence of a successful staging run.

#### First staging findings (#1532, 2026-11-13)

Failure cells now include the public API error code, HTTP status, and bounded
credential-redacted server message (never the envelope/details). Local validation
and transport failures have fixed diagnostics. HTTP 429 / explicit quota codes
are `not-run: quota`; dependent cells inherit that diagnostic, not a defect.
No automatic launch retry is made.

Docker's send path sets the persisted machine state to `running`
(`docker-runtime-lifecycle.ts`); status returns that persisted state even after a
prompt finishes. The old Python runner checks host/conversation identity rather
than demanding `ready`. Parity now accepts both live states, with turn completion
proved independently by the logs. The provider field is optional in the shared
status schema; launch already checks provider identity. This is a runner
assertion mismatch, not evidence of a provider regression.

Modal delete was a single attempt here. The adapter can report pending termination
or recovery-image removal; cleanup can retain a two-minute activity lease.
Parity now reconciles the same delete/request ID with a bounded retry, without
replaying stop, and retains the last server diagnostic if confirmation never
arrives. The older Modal runtime script **only stops**, never deletes; its success
does not contradict a delete failure. Because the historical run hid its error,
we cannot assert which server refusal it received; the next staging run will
identify it. No staging result is claimed by these code-level corrections.

#### Parity cleanup receipts and failure paths

Parity uses the same `post-deploy-smoke:<uuid>` journal request-key format as
the other smoke probes. The previous callback key `parity:<uuid>` was
incompatible with `smokeReceipts`. The normal journal wrapper records the launch
first and deduplicates this callback, so this mismatch is not evidence of the
historical `remainingRows:5` cause. It is now safe for receipt consumers that
validate the callback directly. A journal-write error after a known allocation
still requires cleanup, regardless of the callback key.

Every known allocation now has an independent final cleanup attempt, including
journal-write failure and unknown resume outcomes. Cleanup confirms stop before
deleting, reconciles a lost stop acknowledgement by reading status (without
replaying stop), and requires the delete receipt's ID and terminal status.
The table includes a `cleanup` cell and `parity_cleanup` JSON reports the ID and
whether deletion was confirmed. A failed cleanup is a failure even if another
probe was already failed or not-run. Keep the journal for unconfirmed resources;
a lost launch response without an ID still requires operator reconciliation.
The parity probes share a 35-minute run deadline, but final cleanup has a
separate observation window. The journal-enabled wrapper additionally runs its
own reserved cleanup phase. This slice does not prove the cause of the
historical five remaining rows or guarantee deletion after provider refusal.

#### Idle pause and wake-on-send (#1562)

The table includes implemented `idle-pause` and `wake-on-send` probes, not
aliases for explicit `stop`/`resume` or permanent `probe_not_implemented`
placeholders. See [natural idle pause and ordinary-send wake](#natural-idle-pause-and-ordinary-send-wake)
for current configuration and observation bounds. Both Modal and the owner's
Docker host use their supported lifecycle paths; Boat remains excluded from
staging acceptance.

The coordinator still needs actual idle-delay, checkpoint, shutdown and
same-conversation recall evidence; a mocked test or stop ACK is not enough.
The default ten-minute delay cannot be proved in a two-minute feature run.
Any staging-only delay override and restoration require operator control.
These instructions do not change the deployed setting or claim a live pass.

#### Usage and exact-cost parity rows

`--parity --only docker --feature usage` checks measured input/output counters
for each observed prompt before and after stop/resume. `--feature exact-cost`
also requires persisted, fully priced USD turn quotes, an exact session sum,
unique prompt/model rows and unchanged earlier quotes after resume. Both filters
reuse one sandbox and run the necessary send/stop/resume/cleanup prerequisites.
A pre-resume pass alone leaves the aggregate feature not-run; phase rows show
the before/after observations separately.

Amounts are compared as 18-decimal fixed-point integers, matching the server's
USD precision; the runner does not recalculate prices from a current catalog or
compare binary floating-point sums. Unknown pricing or missing counters fail,
never silently become zero/unsupported. Quotes and counters are not printed.
These probes migrate the older Docker cost check without deleting that script;
its other checks and the remaining feature rows still need migration. A full
staging run, not fixture tests, is the evidence that a provider/harness passes.

#### Accounts dimension (#1579)

`bun scripts/post-deploy-smoke.ts --parity --accounts` reuses the same lifecycle
probe for each configured account on Modal and owned Docker hosts. Boat is never
selected in this mode. Optionally add `--only modal` or `--only docker`.

Each `ARMADA_SMOKE_CASES` entry additionally declares one stable `account` ID:
`codex-openai`, `codex-subscription`, `codex-azure`, `claude-anthropic`,
`claude-subscription`, `claude-gateway`, `opencode-deepseek`, `opencode-openai`,
`opencode-anthropic`, `opencode-custom`, `opencode-azure`, `claude-morph`,
`codex-morph`, or `opencode-morph`. Keep the usual
`org`, `harness`, `model`, `modelAccountId`, and `golden` (Modal) or `hostId`
(Docker). More than one account per provider is allowed; duplicate provider/account
pairs and mismatched harnesses fail configuration before any allocation.
The label describes an operator-selected credential; it does not convert a
credential or assert upstream protocol support.

Morph is one shared model account for Claude Code, Codex and OpenCode, not a
compute provider. Configure the appropriate Morph account label and compatible
model for each harness; the same `modelAccountId` may be used across those
harness cases. Unconfigured Morph cells report `no account configured`, not a
pass. Do not provision accounts merely to fill unrequested cells.

Per-account simultaneous-agent caps apply to these real launches across all
providers/harnesses. Morph defaults to 2; other account kinds to unlimited.
Stopped/idle-paused sandboxes do not count. Busy-account admission refuses; it
does not silently switch billing. Lowering a cap does not stop existing agents.
For deliberate owner-authorized configuration, use
`armada account limits ACCOUNT_UUID --max-agents N` or `--unlimited`; do not raise
caps or reset bindings just to force a smoke pass. Account caps are distinct from
provider snapshot-build and Docker-host capacity.

A normal two-provider configuration has no `account` labels and cannot identify
which matrix cells to run. Configuration errors include a `field` path and a
safe explanation (for example `ARMADA_SMOKE_CASES[0].account`); they never echo
credentials or the submitted JSON. Indexes refer to the original input, including
skipped Boat entries.

To expand the existing normal Modal/Docker cases into Codex OpenAI, Codex Azure
and OpenCode DeepSeek cells, run the following in **Bash** from the checkout.
Keep `ARMADA_TOKEN` and the original `ARMADA_SMOKE_CASES` exported from your
staging secret source. Set the three **account IDs, not keys** below to the IDs
shown in staging Accounts. The code preserves each provider's existing `org`,
`golden` and `hostId`; it uses the normal Codex model for OpenAI and the first
declared model/deployment for each custom connection (no guessed Azure alias).
The metadata request is read-only and returns no upstream key or endpoint.

```bash
set -euo pipefail
export ARMADA_URL=https://armada-mcp-staging.up.railway.app
export ARMADA_SMOKE=create_real_compute
export SMOKE_OPENAI_ACCOUNT='your-openai-account-uuid'
export SMOKE_AZURE_ACCOUNT='your-azure-account-uuid'
export SMOKE_DEEPSEEK_ACCOUNT='your-opencode-deepseek-account-uuid'
: "${ARMADA_TOKEN:?Export the staging Armada token from your secret source}"
: "${ARMADA_SMOKE_CASES:?Keep the original normal Modal and Docker cases exported}"

accounts_cases="$(bun --eval '
const env = process.env;
const bases = JSON.parse(env.ARMADA_SMOKE_CASES).filter(c => c.provider !== "boat");
if (bases.length !== 2 || !["modal", "docker"].every(p => bases.some(c => c.provider === p)))
  throw new Error("ARMADA_SMOKE_CASES must contain one normal Modal and one normal Docker case");
const result = [];
for (const base of bases) {
  if (base.harness !== "codex" || !base.model || !base.org)
    throw new Error("Each normal case must declare org, harness: codex, and model");
  const response = await fetch(`${env.ARMADA_URL}/api/v1/creds/accounts/models`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.ARMADA_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ org: base.org }),
  });
  if (!response.ok) throw new Error(`Account model discovery failed: HTTP ${response.status}`);
  const { connections } = await response.json();
  const custom = (account, harness, id) => {
    const model = connections.find(c => c.id === id)?.models[0]?.model;
    return { ...base, account, harness, modelAccountId: id, model: model ?? "",
      ...(model ? {} : { notRunReason: "account has no declared model" }) };
  };
  result.push(
    { ...base, account: "codex-openai", harness: "codex", modelAccountId: env.SMOKE_OPENAI_ACCOUNT },
    custom("codex-azure", "codex", env.SMOKE_AZURE_ACCOUNT),
    custom("opencode-deepseek", "opencode", env.SMOKE_DEEPSEEK_ACCOUNT),
  );
}
console.log(JSON.stringify(result));
')"
export ARMADA_SMOKE_CASES="$accounts_cases"
bun scripts/post-deploy-smoke.ts --parity --accounts
```

This deliberately launches **up to six cells** (three account selections on two
providers), with follow-up and resumed turns, then cleanup. A custom account
with no declared model produces `not-run: account has no declared model` for
only its two cells; the remaining cells still run and the full table prints.
The internal `notRunReason` is a closed configuration marker, never a pass or a
reason to allocate compute with a guessed deployment. Account IDs, provider
resource fields and other configuration still undergo normal validation. Do not rerun the
expansion on already-expanded cases. No Anthropic or subscription credentials
are required. Their unconfigured cells remain explicitly not-run, not failures
or claimed passes. To choose a different declared custom model, replace
`models[0]` in the recipe with the intended declared model selection.

##### Azure deployment configuration and verification

Both owner-facing creation paths are implemented: **Azure AI Foundry** for
Codex and **Azure for OpenCode**. The shared preset requires at least one model;
for Azure, enter the **deployment name configured in your Azure resource**,
not an assumed underlying model name. In dashboard **Models → Add a model
account**, select the appropriate provider, enter its OpenAI v1 address and API
key, and enter its actual deployment under **Azure deployment names**. Azure
presets do not offer the generic model catalog or infer prices from an underlying
model name. **Test and add connection** sends one tiny billable Responses request
per declared deployment before saving. Empty lists, rejected/invalid responses
and unavailable checks save nothing. All declarations must pass; this is not an
optional browser-only check.

For automated setup, submit separate personal accounts using
`armada api creds/accounts/set -` with JSON on stdin. Use `kind: "openai"` for
Azure Codex and `kind: "opencode"` for Azure OpenCode. Set `value` to the
serialized JSON string for the selected account kind. The inner objects have
different shapes (placeholders only):

- Codex: `{"endpoint":{"version":1,"baseUrl":"AZURE_V1_URL"},"apiKey":"KEY","models":["DEPLOYMENT"]}`
- OpenCode: `{"endpoint":{"version":1,"baseUrl":"AZURE_V1_URL","protocol":"azure","models":["DEPLOYMENT"]},"apiKey":"KEY"}`

Build the outer request with `scope: "user"`, the account `name`, `kind` and
the serialized `value`. Pass it through stdin from your secret source.
See [model-account administration](cli-admin.md#model-account-presets).
OpenCode uses API-key authentication and the v1 Responses path;
legacy versioned Azure URLs and interactive Entra sign-in are not supported by
that preset. The route uses the same mandatory server admission as the dashboard. Save success means each declared Azure deployment returned an accepted
native Responses receipt, **not** that answer/follow-up/resume with a harness is
proven. See Microsoft’s [v1 endpoint/deployment guidance](https://learn.microsoft.com/en-us/azure/ai-foundry/model-inference/concepts/endpoints).

The older **OpenAI API key → Use a custom endpoint** route now also requires an
explicit deployment/model list. CLI `account add openai --base-url` requires
`--models`; direct named/legacy API writes cannot omit the list or bypass the
Azure check. Existing sealed accounts remain readable; they are not rewritten,
automatically verified or rebound. For an old undeclared Azure account, choose
**Replace key → Azure AI Foundry**, re-enter address/key/deployment and test/save
(version rotation), or create a new account with the commands above.

Admission is intentionally limited to public Microsoft Azure OpenAI/Foundry
resource hosts (`*.openai.azure.com`, `*.services.ai.azure.com`,
`*.cognitiveservices.azure.com`), HTTPS default port and an `/openai/v1` address.
DNS must resolve exclusively to public addresses and is pinned to the socket;
redirects are refused. Private endpoints, custom proxy addresses and legacy
non-v1 addresses are not accepted by the Azure presets. Other generic Responses
connections remain separate and are not contacted from the server. The overall
check budget is 25 seconds; clients allow 45 seconds for the account write.
Only closed HTTP/error diagnostics are returned, never the upstream body, key or
address. These tiny setup requests are billable validation, not sandbox turns;
they do not fabricate sandbox usage/cost receipts. An account name alone does not
establish its sealed endpoint or authentication.

For Codex, dashboard **Test connection** (or
`bun run armada account test SANDBOX_ID --model "$AZURE_DEPLOYMENT"`) sends a tiny
billable request through an already idle Modal sandbox pinned to that account
and revision; it does not launch/resume a machine or prove the full harness
lifecycle. Custom OpenCode connections with declared models also support this
check on Modal; OpenCode plan keys do not. The dashboard picker remains Modal-only.
API/CLI checks additionally support the shared Boat runtime, not Docker; Boat
verification remains coordinator-only outside the staging gate.
For full OpenCode harness verification use the existing `opencode-azure` accounts cell: use the new account ID and
`armada/YOUR-ACTUAL-DEPLOYMENT-NAME` as the model. Codex uses the bare deployment
name. Run both Modal and owned-Docker cells for answer, follow-up, resumed recall,
usage, honest costs and cleanup. Creation now performs the bounded Azure
**deployment** check for both harnesses without starting a sandbox; it does not
perform this full lifecycle test. Actual Modal/Docker accounts observations
remain required before claiming parity for a newly connected deployment.

An absent pair prints `not-run: no account on staging`, including subscriptions.
Only provision supported connections: the generic **Other OpenAI-compatible**
OpenCode route speaks chat completions. Dedicated OpenCode presets select native
Anthropic Messages, OpenAI Responses or Azure v1 Responses instead. Azure's
OpenCode preset takes no API-version query parameter and supports API keys, not
interactive Entra sign-in. Claude gateways must speak Anthropic Messages.
Implemented configuration paths are not evidence of successful live cells; gaps
and unsupported variants remain tracked by #1579.

The probe sends an initial answer request, a follow-up recall request, then checks
recall after stop/resume, token receipts, cost classification and cleanup.
Account mode accepts explicitly unknown cost (`usd: null` with a reason), rather
than inventing a price or failing solely because a subscription is unpriced.
Priced costs still use the existing fixed-point sum and resume-retention checks.
The `exact-cost` feature name remains for compatibility; in account mode its
reason explicitly says `unknown` when appropriate. The strict provider parity
mode is unchanged.

The accounts run prints two Markdown tables (also appended together to
`GITHUB_STEP_SUMMARY`): an account/provider overview, then **Account feature and
cost details**. The second table shows every reported feature, including explicit
not-implemented debt and before/after resume usage and cost checks independently. The historical `exact-cost` feature
name means fixed-point quote validation, not invoice validation. Its reason
retains `included in subscription`, a validated `estimated`/`api_equivalent` USD
reference, or `unknown` and its reason. Subscription inclusion is never a
zero-dollar pay-as-you-go charge. An optional API-equivalent reference is not
the subscription payment or an inferred invoice. A failed cost check
never becomes a displayed verified price. Unconfigured/undeclared cells have an
explicit `all` not-run row, without synthetic feature passes or zero costs.
This is reporting only; it makes no extra provider calls.

The `accounts_parity` JSON contains independent per-account/provider feature
reports unchanged; neither table overwrites one account with another. A cell
passes only when the required lifecycle, usage, cost and cleanup observations
pass. Unsupported or quota-limited prerequisites cannot become a passing cell.
A successful process exit means no observed failures, not that missing accounts
were tested. Review `not-run` rows before claiming matrix completeness. Each
configured cell may allocate once (and resume compute); run this deliberately,
not as an unbounded default deployment probe.

#### Turn latency and stop/delete reconciliation (#1532)

Parity no longer treats 120 reads as a turn timeout. Every provider uses the
same elapsed-time observation ceiling of 600 seconds (the server wait tool's
maximum), including HTTP/read latency, with at most 600 reads. This is a bound,
not a measured or promised provider latency. Each `parity_turn` receipt reports
local `elapsedMs`, `polls`, and `serverElapsedMs`: the latter is the difference
between matching queued/running and terminal prompt events' server `at`
timestamps. Missing timestamps remain null/unknown; the probe never substitutes
a guess or compares unsynchronized local/server clocks. Failure cells include
these measurements; successful receipts let the coordinator measure actual
first/follow-up latency on the target server without printing prompts.

Staging parity submits one DELETE per known Modal or Docker sandbox. If the
probe has yet to request a stop, cleanup requests it once before deletion.
A matching `deleted` receipt or HTTP 404 with the sandbox `not_found` code
satisfies the delete check. Pending, conflict, and missing acknowledgements
fail cleanup with the known sandbox ID. Cleanup does not poll status or
retry deletion. The release gate checks the Modal and Docker reaper evidence
before launching probes and reports overdue machine IDs from prior runs.

The coordinator-only production Boat probe still observes terminal stop and
reconciles deletion within its 600-second cleanup deadline.

#### GitHub clone and push authorization

Set `githubRepository: "owner/private-fixture"` on each selected
`ARMADA_SMOKE_CASES` entry to opt into the `github` row. Use an existing,
populated **private test repository** to which the sandbox owner's connected
GitHub account has push access; the runner does not create repositories or
request local/provider credentials. The fixture must have a populated `main`
branch. Docker declares this repository in its ordinary launch `repos` manifest
so its runtime grant is bound to it; Boat/Modal require the fixture in the selected
snapshot's frozen repository configuration. A read-only `golden/size-policy`
preflight verifies that binding before compute is allocated (the coordinator
must be authorized to read the snapshot settings). Invalid owner/repository syntax fails
configuration before traffic. Missing configuration is
`not-run: github_repository_not_configured`; `--feature github` then allocates
no compute. Example recheck:
`bun scripts/post-deploy-smoke.ts --parity --only modal --feature github`.
The production Boat coordinator can select the same row with
`--only boat --production-boat --feature github` and its existing production
guards/environment. The probe is identical on all providers.

The row uses the existing sandbox after an ordinary first turn has prepared its
GitHub access. Inside that sandbox it verifies private-repository/push permission
with `gh api`, clones to a fresh temporary directory using the delivered Git
credentials, and performs `git push --dry-run` of the cloned HEAD to a unique
scratch ref. This checks clone access and push authorization/receive-pack
admission, **not an actual ref update**, branch-protection acceptance, or
repository refresh after resume. No remote branch or commit is created, and a
trap removes the local clone on command exit; inherited Git hooks/template
hooks are disabled for clone/push. The server-owned Docker workspace clone is
removed with the sandbox. Sandbox cleanup still runs on
failure. Only fixed auth/clone/push result markers are inspected. Raw tool
output, token values and repository contents are never printed.

A filtered run reuses one sandbox and executes launch/send/stop/delete/cleanup
prerequisites. Full runs reuse their existing allocation. GitHub access refused
by the server's capability discovery is unsupported with its reason, never a
Boat-specific exemption. Missing `gh`/Git tooling, revoked access, failed clone,
or refused dry-run fails the cell; only a coordinator execution is proof that
the selected account/provider passes. Older scripts remain until their other
checks (including real write/refresh lifecycle checks) are migrated.

### Harness feature rows

The `codex`, `claude-code` and `opencode` rows require a real launch followed by
an answered, finished turn, not an advertised capability. They reuse each
case's lifecycle sandbox and configured model account. `claude-code` maps to the
wire harness `claude`; the other feature IDs match their harness IDs.

Use `--parity --only docker --feature opencode` (or the other provider/harness)
with an `ARMADA_SMOKE_CASES` case explicitly selecting that harness, compatible
`modelAccountId` and model. A case configured for a different harness reports
`not-run: harness_account_not_configured` without allocating compute; the probe
never guesses an account or model. In a full parity run, only the configured
harness is proved. To exercise multiple available accounts/harnesses, use the
existing `--parity --accounts` matrix: each configured account case runs these
same harness rows and cleanup. Missing account cells remain not-run. Boat stays
outside staging acceptance; its coordinator-only production opt-in is unchanged.

### Cost classification in parity receipts

`usage.cost.classification` separates the billing meaning from an optional USD
quote: `priced` is a precise persisted list/connection-price estimate (not an
invoice); `included_in_subscription` means admitted subscription turns have no
per-token bill; `unknown` means a complete USD estimate cannot be established.
A subscription may still carry a frozen `api_equivalent` USD reference, or null
USD with `unknown: price`. Missing admission or turn coverage is never inferred
to be a subscription. Custom endpoints without declared prices remain unknown.

The historical `exact-cost` parity row now proves this classification before and
after resume. It validates precise USD sums when quotes exist, explicit null USD
and price reasons otherwise, and preserves the earlier per-turn quotes across
resume. A subscription pass is labeled `included in subscription`, not zero USD.

### Natural idle pause and ordinary-send wake

`--parity --feature idle-pause` observes automatic `stopped` / `idle_paused`
after a finished token-memory turn. `--feature wake-on-send` additionally sends
an ordinary recall message (never a resume request), requires its exact final
assistant answer, and checks the original conversation IDs and absolute expiry
remain unchanged. Full runs reuse their existing provider sandbox and memory
turn for both rows. Status reasons are canonical; the optional list-style
`idlePaused` flag, when supplied, must agree.

The runner reads `/healthz.idlePauseDelayMs`; it never guesses or changes the
server delay. It allows that delay plus three minutes for the lifecycle sweep
and checkpoint, within the run deadline and original sandbox expiry. Missing
diagnostics or a delay longer than the remaining run budget is not-run, never
a pass. These feature checks necessarily take the configured idle interval
(ten minutes by default), unlike quick lifecycle cells. Reads do not replace
natural idle with stop/resume. Cleanup still runs on every known allocation.

This encodes the coordinator's #1562 pause/recall observation. It relies on the
server's confirmed shutdown projection, not a host ACK; independent provider
console/host observations remain the coordinator's physical-compute evidence.

### Steer and interrupt parity

`--parity --feature steer` and `--parity --feature interrupt` reuse the selected
provider case's sandbox. The probe sends a controlled terminal-wait task and
observes that exact prompt running before issuing the control once. Steer must
produce its unique redirected final assistant answer and a finished event on
the same run (the Boat steer-record ID is not assumed to be a run ID). Interrupt
must produce an interrupted outcome for the original prompt; an acknowledgement
alone, or ordinary completion, is not a pass. Tool-result echoes are not answers.

Each control shares a 110-second observation/request budget, with no mutation
retries. Cleanup remains independent. Advertised unsupported controls remain
visible debt. Full runs place these controls after resume/usage observations so
the deliberately interrupted task does not contaminate their cost evidence;
there are no extra sandbox allocations. These are coordinator/provider probes,
not unit-test sleeps or CI provider calls.

### Saved-snapshot launch row

`--parity --feature launch-snapshot` uses the configured snapshot on Modal/Boat.
It first reads the authorized provider-scoped snapshot list and requires exactly
one matching snapshot with a published `providerSnapshotId`, then launches that
snapshot and requires a finished, answered turn. Full runs reuse their ordinary
snapshot launch rather than allocating another sandbox. This proves launch from
an existing saved snapshot, not creation of a new checkpoint or mutation
of an operator's snapshot. A missing snapshot or wrong-provider source cannot pass.
For Docker, add an explicit `snapshotId` UUID to the owned-host case and run
`--parity --only docker --feature launch-snapshot`. The probe verifies the
existing ready, owned-private snapshot's host, organization and digest before
launch, then matches the returned snapshot/host/image/owner and requires an
answered turn and cleanup. This is a deliberate private smoke fixture, not a
restriction on product support for shared snapshots. Missing/unready fixtures
allocate nothing. The probe never builds or mutates the source snapshot.
Unfiltered Docker runs keep their plain-image source and report this row
`not-run` with a dedicated-probe requirement rather than claiming snapshot proof.
See [Docker snapshot acceptance](docker-host-daemon.md) for setup.
### Configured template-revision parity

Add `template: {"id":"<template UUID>","revision":2}` to a provider case and run
`--parity --feature templates` (optionally `--only docker` or `--only modal`).
The probe launches that existing revision idle, checks the frozen manifest's
provider, harness, model and admitted account against the case, then requires a
finished answered turn. It never creates, publishes or deletes the operator's
template. Use a dedicated smoke template; its configured resources are real.
Missing configuration is `not-run: template_revision_not_configured`, with no
allocation for the filtered feature.

In a full run, this is one additional launch per configured provider case,
because template admission is a distinct launch path. The combined table counts
these starts and includes template cleanup failures. Pending admission replays
only the identical durable request key; claimed sandbox IDs are journaled before
waiting for completion and cleaned up even if acknowledgement remains unknown.
Child probes share the outer run deadline; cleanup keeps its independent budget.
Boat retains the coordinator-only production opt-in. Template CRUD/publication
and routine execution are not established by this launch probe.

### Scheduled routine-execution parity

The `routines` feature builds on the configured `template` revision above.
`--parity --feature routines` creates a uniquely named **personal, disposable**
routine, hourly UTC, with one run per day and a 900-second sandbox TTL. Its first
minute is selected 15–75 seconds ahead; no manual template launch/send or scheduler
override substitutes for the scheduled occurrence. The probe requires that new
occurrence's exact configuration version/due time, admitted template request,
matching sandbox/model/account placement, exact initial instruction, final
assistant answer and terminal event. History or an ACK alone is not a pass.

Set `routine: true` on a configured provider case to include this additional
scheduled launch in a full run. Otherwise the full-run row is explicitly
`not-run: routine_probe_not_enabled`; a filtered feature without a template is
`not-run: routine_template_revision_not_configured`. A due time beyond the
110-second observation budget is not-run after cleaning the disposable routine.
Use a dedicated smoke template; its references and billing account are real.

Cleanup tombstones only the newly created routine, then drains its authorized
history (which remains readable after deletion) to journal late allocations.
All claimed sandboxes use the existing parity stop/delete reconciliation. Lost
create/enable acknowledgements and uncertain admissions cannot become a pass;
unconfirmed cleanup remains a failure with the routine ID and nonce reported.
This proves one scheduled initial execution, not pause across a later hourly
boundary, daily-limit exhaustion or the older routine script's entire campaign.

### Readable-variable delivery parity

Use a dedicated **non-secret** canary variable with value
`parity_readable_<fresh random UUID>`. Publish a smoke template revision binding
it to an environment key such as `PARITY_READABLE_CANARY` (the
`PARITY_READABLE_` namespace, **not** the reserved `ARMADA_` namespace), then add this metadata
to that provider case (never put the value in the case JSON):

```json
"readableVariable": {
  "id": "<variable UUID>",
  "version": 1,
  "key": "PARITY_READABLE_CANARY"
}
```

Run `--parity --feature readable-variables`, optionally `--only modal|docker`.
The probe reads authorized variable metadata/value, requires the dedicated
canary shape and exact template/version binding, checks frozen provenance, and
first verifies a guest exec digest, then asks the native harness to hash the delivered environment value with a fresh
public nonce. The prompt/command contains only the key and nonce—not the value
or expected digest. Only the exact final parent-assistant digest plus the same
turn's finished event passes; tool echoes, partial/retracted messages and other
prompts cannot pass. Ordinary operator values are refused as explicit not-run,
without a sandbox allocation. No variable or template is created or modified.

Full runs share the configured template launch between template and readable-
variable evidence, with one cleanup and no extra allocation for the variable
row. Missing configuration is explicit not-run; unsupported delivery stays debt. An unavailable exec API leaves the proof not-run rather than trusting a model answer alone.
Observation/requests share a 110-second budget; cleanup remains independent.
Transient template-admission failures reconcile only the identical durable
request key. The safe `parity_template_intent` record permits reconciliation;
if no allocation identity can be recovered, cleanup is explicitly unconfirmed,
never a successful absence. No values or raw manifests are printed.
### Installed skill-content parity

Configure a dedicated existing template revision with at least one exact skill
pin, then add `skill` to that provider case:

```json
"skill": {
  "reference": "parity-fixture@1.0.0",
  "projectDir": "/home/user/project",
  "fileSha256": "<64 lowercase hexadecimal characters>"
}
```

`fileSha256` is the independently known SHA-256 of that published fixture's
`SKILL.md`, not its package checksum. Use a non-secret smoke skill. `projectDir`
is the actual project installation root for the chosen template/environment;
the probe never searches unrelated projects or prints skill contents.

Run `--parity --feature skills`, optionally `--only modal|docker`. The probe
checks the authorized template revision, exact frozen skill pins, valid launch
receipts and identical persisted status identities, then hashes the installed
file in the harness's skill root (`.claude/skills` for Claude Code,
`.agents/skills` for Codex/OpenCode). Receipt acknowledgements alone cannot pass.
Missing configuration or unavailable exec stays explicit not-run without an
allocation. The proof requests share a 110-second budget; cleanup retains its
independent window and durable template-admission reconciliation.

A full run adds one template allocation per configured skill case, counted and
cleaned in the same parity table. This slice proves explicit template-pinned
installation and installed content, not model invocation of the skill, default
pin precedence, or skill persistence after resume. Keep the older coordinator
checks until all their additional behaviors have replacement rows. Boat remains
coordinator-only via `--only boat --production-boat`, never the release gate.

### Application-secret canary delivery parity

Use a dedicated **non-secret** canary stored as an application secret, with
value `parity_secret_<fresh random UUID>`, no expiry, and a dedicated template
revision binding exactly that one secret to `PARITY_SECRET_CANARY`. Never use
real application credentials for this probe. Add value-free metadata and its
independently known SHA-256 to the provider case:

```json
"applicationSecret": {
  "id": "<secret UUID>",
  "version": 1,
  "key": "PARITY_SECRET_CANARY",
  "canarySha256": "<64 lowercase hexadecimal characters>"
}
```

Run `--parity --feature application-secrets`, optionally `--only modal|docker`.
The probe reads authorized template and secret **metadata only**; no secret-read
API exists or is requested. It requires active/current metadata, no expiry and
exact frozen secret references. A guest command refuses values outside the
dedicated canary shape, computes SHA-256 of the value, then hashes that digest
with a fresh nonce. Only this nonce-specific proof leaves the guest; the raw
value and its configured expected hash never enter argv, prompts or probe logs.
An exec digest and the exact final parent-assistant digest on an answered,
finished turn must both match. The same drained final-answer oracle as the
readable-variable probe rejects tool echoes and later-page supersession.

Missing configuration, unadvertised delivery or unavailable exec is explicit
not-run without allocation; advertised lack of secret delivery is unsupported,
not a pass. Expiring fixtures are not-run without allocation. Requests and
observation share 110 seconds; durable template admission and every attributable
sandbox retain independent cleanup even after a failed proof. A full run adds
one counted template allocation per configured secret case in the same table.
Existing secrets/templates are never created, rotated, revoked or deleted.

This proves initial canary delivery through the actual secret-binding path,
not rotation/revocation, denied cross-owner access, or delivery after resume.
Those checks and MCP parity remain separate debt; keep the older coordinator
scripts until every check is represented. Boat remains coordinator-only via
`--only boat --production-boat`, never the release gate.

### Native MCP canary-tool parity

Use a dedicated, already-connected smoke MCP connection exposing a zero-argument
read-only tool named `parity_<name>`. Its independently known, non-secret output
must be exactly `parity_mcp_<fresh UUID>` (plain text or MCP text content). Publish
a dedicated template revision selecting exactly that connection, then configure:

```json
"mcp": {
  "connectionId": "<connection UUID>",
  "tool": "parity_probe",
  "expectedText": "parity_mcp_<fresh UUID>",
  "readOnly": true
}
```

`readOnly: true` is the operator's explicit attestation about this dedicated
fixture, not a claim that the runner can infer tool safety from its name. Do not
point this probe at a general-purpose or mutating tool, a real credential,
or a resource containing private application data. No upstream tool arguments
are accepted: the probe requests exactly `{}`. It never connects/reconfigures
an account or reads upstream credentials; existing connection metadata must
already say connected.

Run `--parity --feature mcp`, optionally `--only modal|docker`. The probe verifies
authorized template selection, frozen connection/grant identity and current
sandbox binding, then requires **native** tool-call/result evidence for that
server/tool, empty arguments, successful exact canary output, and an answered,
finished parent-assistant turn with a fresh acknowledgement. Expected tool
output is never included in the prompt. Claude's separate call/result messages
must join by exact tool-use ID even across pages; tool echoes, wrong calls,
nested-agent observations, retractions and later-page supersession cannot pass.

This initial slice supports Codex and Claude Code on Modal/Docker. Native Boat
remains no-allocation not-run until its adapter retains unambiguous MCP server
and result provenance; the probe never weakens the evidence oracle to count
a plain tool name or assistant claim as a native MCP call. Modal OpenCode additionally
requires advertised `opencodeMcpProofVersion: 1`, a complete authorized tool
inventory before allocation and the same inventory after native execution. The
selected tool must have one unambiguous normalized native name. Its successful
`armada/opencodeMcp` event must match the prompt, server, native tool, empty input,
expected output, and nonempty native message/call/configuration identities. ACP
display messages alone never pass. Docker OpenCode remains explicit no-allocation
not-run for this probe; its normal runtime support is not expanded here. Missing configuration or unadvertised
MCP support also allocates nothing; declared unsupported delivery stays visible
debt. Proof requests/observations share 110 seconds and reuse the existing durable
template launch and independent cleanup. A full run adds one counted template
allocation per configured MCP case to the same table. No create/update/delete or
connect/disconnect endpoint is called; authorized inventory/status checks follow
the existing server-side lifecycle and refresh policy.

This is initial native tool execution, not OAuth renewal, denied connection
access, native Boat evidence or post-resume tool execution. Keep the
older coordinator checks for those behaviors. Boat remains coordinator-only via
`--only boat --production-boat`, never the release gate.

### Subscription-account inference parity

Set `subscriptionAccount: true` on a provider case whose `modelAccountId` is a
dedicated connected subscription account. Run `--parity --feature
subscription-account`, optionally `--only modal|docker`. Missing opt-in is
not-run without allocation; an account label alone never establishes billing.

The probe reuses one lifecycle sandbox and its ordinary answered turn, stop,
resume and answered recall turn. Both turns must finish with the exact final
parent-assistant response, not a tool echo or superseded message. Server-owned
usage must cover every measured prompt, carry `included_in_subscription` /
`api_equivalent` session classification, and have captured subscription billing,
API-equivalent basis, the exact selected credential ID and a positive captured
credential version for each measured turn. The existing persisted-quote checks
must also pass. Unknown API-equivalent prices remain unknown; this proves the
admitted subscription account was used, not an upstream bill or free inference.

Before- and after-resume receipts are shown separately; baseline-only evidence
never passes the main row. Wrong-account/version provenance, missing usage or a
failed quote check fails the proof; an unobserved/refused resume stays not-run.
Filtered proof requests and observation share 110 seconds; cleanup has its own
window even if the proof budget expires. Full runs opt in with the same flag and
reuse existing usage observations without extra allocations or turns. No account
is created, reconnected or modified. Boat remains coordinator-only via
`--only boat --production-boat`, never the release gate.

### Running-turn control observation

Steer/interrupt probes wait through `queued` observations until the exact
original prompt is `running`, within the existing shared 110-second budget.
They never send a control action to a queued-only or already-terminal turn;
missing running evidence is a failure, not a control ACK or provider pass.

Steer proof drains all available log pages and requires the **current final**
parent-assistant answer and current `finished` status on the same run. Logical
message snapshots/deltas update that answer; retractions, a later different
answer or a later failed terminal state cannot leave a sticky success behind.
The native/restart steer-record distinction remains unchanged. Interrupt still
requires the exact original prompt to settle `interrupted`, not ordinary
completion. Known sandbox cleanup remains independent of the proof result.

The focused coordinator checks are `--parity --only modal --feature steer` and
`--parity --only modal --feature interrupt`. These observations do not replace
live Modal execution evidence; workers run only deterministic transport tests.

### Installed skills after resume

Use `--parity --feature skills-resume`, optionally `--only modal|docker`, with the
same existing `skill` fingerprint and template configuration as `--feature
skills`. The installation-only probe remains available and does not require
follow-up support. The deeper probe additionally requires advertised stop, resume,
follow-up, logs and exec support; missing support allocates nothing and is explicitly
unsupported/not-run, never downgraded to an initial-only pass.

The deep probe verifies frozen launch/status skill identities and installed
`SKILL.md` bytes before stopping its own sandbox. It then resumes the same logical
sandbox (ordinary send on native providers, explicit resume plus send on Docker),
observes an answered finished wake turn, and rechecks the original receipt
identities and independently known file hash. It does not trust metadata alone
or replace the expected hash with whatever the resumed guest returns.
`skills-before-resume` and `skills-after-resume` are separate receipts; only both
observations pass `skills-resume`. A refused/unobserved resume never passes, and
post-resume file/receipt loss fails even after a valid initial installation.

Filtered proof requests and observation share 110 seconds, including late guest
exec replies; known-sandbox cleanup remains independent. No skill/template is
modified. To include this depth in a full run set `skillsResume: true` on the
case. The full run chooses this deeper probe instead of the installation-only
skills child, so it adds no allocation beyond that child; ordinary lifecycle and
separate template proof allocations remain counted as before. The before/after checks share the same skills sandbox,
and the one final table carries initial and resumed evidence plus cleanup.

This proves installed content persistence, not skill invocation by the model or
default pin precedence. Keep those older coordinator checks until they have
replacement rows. Boat remains coordinator-only via
`--only boat --production-boat`, never the release gate.

### Native MCP execution after resume

Use `--parity --feature mcp-resume`, optionally `--only modal|docker`, with the
existing dedicated read-only zero-argument MCP canary and template configuration.
The initial-only `--feature mcp` remains available. The deeper probe additionally
requires advertised stop/resume/follow-up/logs support before allocating.

The same template sandbox performs two native MCP turns: one before
stop and one after resume. Native providers wake through the resumed MCP send;
Docker explicitly resumes before that send. Each turn must independently prove
the selected server/tool, empty arguments, successful known canary output and a
fresh finished final parent acknowledgement. The second phase cannot borrow the
first turn's native proof. Current sandbox binding/authorization checks remain in
force; no create/update/connect/disconnect/revoke endpoint is called.

Modal OpenCode rechecks the complete authorized inventory **before** a repeated
native send as well as after it. A new normalized-name collision while stopped
therefore blocks the resumed tool effect, rather than merely failing a later
receipt. Its normal fresh native configuration identity is allowed across
runtime epochs; ACP display messages still cannot substitute for native proof.
Native Boat and Docker OpenCode retain their existing no-allocation deferrals.

Only both `mcp-before-resume` and `mcp-after-resume` observations pass
`mcp-resume`. A refused/unobserved resume never passes; lost binding, stale tool
proof or failed resumed tool execution fails. Proof requests, including the
required stop, share 110 seconds; cleanup has an independent window. To include
this depth in a full run set `mcpResume: true`. It replaces the existing configured
MCP child, not its allocation count; other ordinary/template allocations stay
counted, and initial/deep/stage/cleanup receipts share the final table.

This does not prove OAuth renewal itself or denied cross-owner access. Existing
server-side status/refresh policy applies. Keep remaining older coordinator
checks until they have replacement rows; live Modal/Docker evidence is still
coordinator-owned. Boat never enters the release gate.

### Follow-up request parity: dashboard and CLI

`--parity --feature client-send`, optionally `--only modal|docker`, launches one
normal private smoke sandbox, primes one conversation, and sends one follow-up
through each **production client path**: dashboard `sandboxGateway.send` over
the control API, then CLI `operation("send", ...)` over the control API. It
does not reconstruct either request body in the runner.

Both no-override sends select the single recorded conversation and carry fresh
stable request UUIDs as those clients serialize them. Each must return its own
prompt identity and produce an exact finished final parent acknowledgement;
tool echoes, prior prompt replies and later-page supersession cannot pass.
Multiple/missing recorded conversations are explicit not-run, not an arbitrary
thread choice. The caller's `ARMADA_TOKEN` must be authorized for the control API.

Dashboard/CLI rows are separate, including partial success if the second client
fails. Failures retain the client, safe server code and available HTTP status,
never raw CLI output or API error text. Authentication uses only the explicitly
provided environment token: no saved-session read/write, login or file input.
The adapter limits clients to the configured origin's control send/log-read endpoints,
adds the shared deadline and rejects redirects; actual paths, payloads and
client response decoders remain those of the production clients.

Proof requests share 110 seconds; cleanup of the one allocated sandbox remains
independent. Full runs opt in with `clientSend: true`, reusing the ordinary
sandbox after its initial turn and adding two follow-up turns, not allocations.
Existing usage/cost/recall checks still observe the resulting session. This slice
covers no-override sends in an existing single conversation, not browser
rendering/CORS, other conversation choices or launch/stop/resume/delete client
request parity. Those and live provider acceptance remain owed. Boat remains
coordinator-only via `--only boat --production-boat`, never the release gate.

### Absent launch handles (#2080)

A journal entry is a cleanup handle, not proof that a sandbox row was registered.
In particular, `template-service.ts` reserves `template_launch_requests.sandbox_id`
before allocation. Its failed/reconciling response and replay include that ID
even when allocation was refused before registration. The smoke wrapper records
the response ID before validating success, deliberately retaining any possible
allocation. The template helper also adopts that ID for cleanup. Thus a receipt
can legitimately refer to a sandbox that never existed; cancellation is not
required. This is a code-supported path, not attribution of the two historical
IDs to a particular launch failure without their original response evidence.

Keep this conservative recording: discarding every failed or reconciling launch
handle could hide an uncertain provider allocation. Instead, the cleanup boundary
resolves an explicit API HTTP 404 `not_found` from DELETE. Other
404 codes (including `unknown_route`), permission refusals and transport failures
remain unresolved. A failed functional probe still fails the smoke even when
cleanup succeeds. A 404 is not a provider-allocation reconciliation proof;
unknown launch outcomes retain their existing failure/reconciliation handling.

On the first main staging smoke carrying #2081, the startup sweep reads the
restored journal, resolves the two Modal handles that answer 404, and saves the
reduced journal before new probes. The workflow uploads that file even if later
probes fail; the next run restores it without those handles. Provider-unverified
and Boat entries remain deferred, not silently deleted. No database repair,
migration or production mutation is needed.

Coordinator acceptance: confirm both historical IDs have successful
`delete_smoke_sandbox` entries, `smoke_cleanup_summary.remainingRows` is zero,
and the uploaded journal omits both IDs. Then confirm the next main staging
smoke does not sweep them again and the exact-commit release smoke passes.
The unit recovery test exercises two invocations against the same journal while
keeping an unrelated deferred receipt and a functional launch failure.

### Stop request parity: dashboard and CLI

`--parity --feature client-stop`, optionally `--only modal|docker`, primes one
private sandbox and exercises the production dashboard `sandboxGateway.stop`
over the control API, then CLI `operation("stop", ...)` over the control API. Neither request
body is copied or augmented by the runner. Before each client stop, the same
sandbox must be ready/running; acceptance alone never passes—an ID-matched
`stopped` observation is required. Between clients the normal server lifecycle
wakes that sandbox and proves answered recall, so the second stop cannot pass by
merely observing the first client's already-stopped machine.

The phase requires stop/resume/follow-up/logs/status capabilities. Missing support
is unsupported/not-run without allocation in filtered mode. Dashboard and CLI
rows retain partial success and safe code/status diagnostics. Actual outbound
stop attempts are recorded before dispatch; lost acknowledgements are observed
without blindly replaying the client stop. Definite authentication/request-schema
refusals permit the ordinary cleanup path. Unknown stop/cleanup outcomes remain
failures with their resource identity; no acknowledgement is treated as deletion.

The clients share the same origin/target/action/deadline-confined transport as
`client-send`, using only the explicitly provided environment token, never a
saved login or raw error output. Filtered proof has 110 seconds including launch
and prime; full runs grant the client phase 110 seconds inside the existing outer
run deadline. Cleanup remains independent. Set `clientStop: true` for full-run
inclusion: it replaces the ordinary stop step with both client stops, reuses the
same allocation, and adds one intermediate wake turn. The normal final resume,
recall, usage/cost and cleanup checks remain. Unsupported full-run depth falls
back to the ordinary stop, not a client-parity pass.

This covers stop requests, not browser rendering/CORS, physical compute billing,
other client actions or the intermediate resume's client-request parity. Live
Modal/Docker acceptance is coordinator-owned. Boat remains coordinator-only via
`--only boat --production-boat`, never the release gate.

### Parallel provider observation (#2394)

Full `--parity` runs validate the entire configuration first, then run the Modal
and Docker observations concurrently. Each provider keeps its own poll deadlines,
request state and ordered lifecycle/cleanup; one provider's failure does not
short-circuit the other. Provider/feature-filtered calls and coordinator-only production
Boat verification keep their existing scheduling. Account-matrix
runs still sequence accounts to respect shared model-account admission limits.

Only the selected provider column from each worker contributes to the one final
matrix and Actions summary. Missing provider reports fail closed. The smoke
journal remains shared through its serialized durable writer; cleanup fences
within each provider are not parallelized. Existing configured snapshot sources
are reused; this change does not create, trust or cache a new snapshot.

This removes the sum of independent provider observation times from full parity's
critical path; it does not change the ordinary Modal-only staging invocation.
Coordinator acceptance still needs an authorized full Modal/Docker parity run
with step timings before/after. No measured speedup is claimed from unit tests,
and no Docker host/account is registered implicitly. Boat is not part of the gate.

## First-login journey (#2446)

Run against the staging **dashboard origin**, separately from the server-origin
compute probes above. Record the tested SHA, origin and each result; this journey
has not passed merely because the server-origin smoke passed.

1. Unset `ARMADA_TOKEN`. In the shell where you run this journey, export
   `XDG_CONFIG_HOME` pointing to a new disposable directory and `ARMADA_URL`
   set to the staging dashboard origin.
2. From a shell without a browser, run `armada login` and open its printed
   link in a browser on another machine. Sign in with an enabled dashboard
   method. Verify the host and short code shown at consent, authorize, and
   confirm that the CLI reports the signed-in account.
3. Verify that `armada org list` uses the saved session. Run `armada logout`,
   start again with an existing dashboard session, deny the request, and
   confirm that the CLI reports denial. Remove the disposable configuration
   directory. Keep codes, tokens and approval links out of the evidence.

The authenticated control audit also repaired missing `creds/accounts/models`,
`creds/defaults/set` and `skillpack/connection` forwarding, plus `golden/adopt`,
`github/runtime-status`, `sandbox/resume` and the authenticated `DELETE /api/v1/sandboxes/{id}`
control alias. Experimental preflight routes (`sandbox/mcp-preflight-v1` and
`sandbox/github-preflight-v1`) remain server-only;
`sandbox/checkpoint-runtime-v1` and `sandbox/resume-runtime-v1` also remain
experimental server-only routes; normal launch uses `sandbox/launch`. Runner secret callbacks remain excluded.

### Refreshing measured step deadlines

Collect the JSONL receipt streams from the latest 20 ordinary green staging
runs. Use the `armada-smoke.jsonl` output from the smoke step and keep one file
per run. Name the files with sortable UTC timestamps so the most recent run
sorts last. Generate the configuration with this command.

```sh
bun scripts/smoke-deadlines.ts /path/to/green-journals > scripts/smoke-deadlines.json
```

The generator uses successful receipts with a positive `elapsedMs` and
explicit `provider`, `lane`, and `step` fields. A run can contribute multiple
receipts. Each provider, lane, and step needs 20 of its own receipts from the
20-run window. Missing entries use the lane's generic request or observation
limit. After a launch timing contract changes, collect samples under the new
contract before reusing measured launch or readiness budgets.

The deadline is `max(3 × p99, 10 s)` using nearest-rank p99 and rounding up to
milliseconds. At 20 samples the p99 is the largest observation. The multiplier
and floor leave room for staging network latency spikes across runs.
Usage polling sends another read only when its remaining budget can
cover at least two seconds. Each read still fits within the enclosing deadline.

The expiry lane uses `expiry_launch` for the initial response timeout
and for a separate observation window capped by the overall smoke deadline.
After an ambiguous response it reads sandbox inventory using the launch's
unique reference. A recovered launch records the full elapsed time. An
unresolved launch records the reference and any available server request ID.

The Modal lifecycle and preservation launches also use keyed observation and
read their timeout from the `launch` entry, with a ten-minute default. Public
and private template installs use their named launch entries and keep the
ten-minute default when there are too few samples. Inventory can identify
allocations for cleanup after an ambiguous response. Snapshot, default-skill,
scoped-parent and template-install checks still require their launch-specific
proof before they can pass. Scoped child evidence comes from the parent's
keyed tool receipt when its delivery is delayed. `scoped_snapshot` budgets all
initial inventory pages together. `scoped_native_turn` budgets prompt admission
and turn completion together. Both keep their previous bounds when no measured
entry exists. The `scoped_tool_evidence`
budget covers the initial log read and subsequent observation. Without a
measured entry, the initial read keeps its existing request timeout and
subsequent observation keeps its ten-second window. Scheduled routine evidence
comes from occurrence history. Lifecycle readiness, prompt admission,
turn completion and token usage use their respective `ready`, `send`,
`resume_send`, `wait`, `resume_wait`, `usage`, and `resume_usage` entries. Each
request is capped at the time remaining for the step. Template prompt completion
uses the corresponding public or private wait entry. A step without a measured
entry keeps its existing poll limit. Template account lookup, configuration and
skill receipt checks, resource creation, answer reads, and exec isolation use
their named budgets when available. All answer pages share one deadline, and a
late successful response fails the step. Vault functional checks use their named
step budgets for request timeouts and reject late successful checks. Vault
checks without a measured entry keep the generic timeout. Cleanup has a
separate budget.

Ordinary provider parity records launch latency as `parity_modal_launch` and
`parity_docker_launch`. It uses the corresponding entry for its response and
observation timeouts, with a ten-minute default. It submits once and observes
owner inventory by the exact launch reference after an ambiguous response.
For Docker the inventory row must also match the submitted sandbox UUID.
An unresolved result retains the reference and any server request ID in the
parity diagnostic. Docker snapshot parity still requires the launch receipt's
snapshot provenance.

### Scripted scoped-child model

The server's scripted Responses endpoint is for the Modal Codex scoped-child
probe. Its script covers launch, message, observing the child's answer, and stop,
plus the no-access control. The probe must still check actual gateway receipts
and sandbox events. After provisioning, the coordinator counts non-defect
`scoped_*_unproven` failures across 50 ordinary staging runs.

The coordinator provisions the endpoint on the pinned Railway staging server
only. Use a dedicated random base64url bearer with at least 32 bytes of entropy.
Seal it with the staging `ARMADA_ENCRYPTION_KEY` using `encryptSecret` from
`packages/core/src/crypto.ts`. Set the base64-encoded ciphertext in the staging
secret `ARMADA_SCRIPTED_MODEL_BEARER_ENC`, then set `ARMADA_SCRIPTED_MODEL=1`.
Startup requires the Railway environment name `staging` and the pinned staging
public origin. Leave the flag unset in production.

Provision a staging named OpenAI API-key account using
`armada account add openai --name scripted --base-url
https://armada-mcp-staging.up.railway.app/internal/scripted-model/v1 --models scripted`. Pass the
same bearer privately on stdin. Keep the bearer out of the smoke configuration,
logs and command arguments. Before the smoke wiring is deployed, set
`scriptedModelAccountId` to the scripted account UUID in each Modal Codex
entry in staging's `ARMADA_SMOKE_CASES`. Keep the ordinary `modelAccountId`
and `model` on that entry for its baseline workers. The scoped probe always
selects the `scripted` model, and validates that its account UUID differs from
the baseline account.

The marker is a user message beginning with `ARMADA_SCOPED_SMOKE_V1 ` followed
by a JSON object. For the parent, send `lane: "parent"`, `launch` with the
original `idempotencyKey` and `selection`, `messageKey`, `stopKey`, `answer`,
and `noAccess`. Use one fresh nonce per key or answer, retaining the existing
`smoke-scoped-`, `SCOPED_CHILD_`, and `NO_ACCESS_` prefixes. The endpoint emits
the child prompt with the same prefix and a `lane: "child"` marker containing
`answer`. The smoke runner verifies that exact child prompt in the message evidence
before checking the child's answer.

### Provider inventory gate

Ordinary and pinned staging smoke check the configured Railway staging service
before and after deployment. The outgoing deployment can contribute overdue
evidence even if it was replaced before its first successful sweep. Fresh
coverage comes from the candidate's exact Railway deployment ID.

The reaper starts eligible and schedules its next sweep 60 seconds after the
previous sweep completes. The gate gives the candidate up to three minutes to
report a complete observation within the last five minutes for both Modal and
Docker and every observed candidate source. Missing or incomplete coverage at
the deadline blocks smoke before any probe launches. Truncated logs or overdue
machines block smoke immediately.

Each check looks back 15 minutes across the two deployments it queries and
reports observed overdue physical machine IDs, even if the Modal reaper
subsequently deleted the machine. Docker's inventory path reports overdue
containers. Frequent replacement can move older deployments out of the query
scope before their observations reach 15 minutes.

The ordinary journal cleanup submits a bounded delete request per receipt and
retains IDs with unresolved outcomes for the next run or manual sweep.
A matching `stopped` or `deleted` stop receipt is enough for cleanup-only
stops in the ordinary and pinned lanes. Nonterminal receipts and ambiguous
responses that the lane can reconcile still use bounded status observation.
Docker DELETE requires a stopped or failed row. A Docker STOP conflict still
fails the stop step, and an unacknowledged DELETE keeps its journal entry. Explicit
stop/resume, preservation, natural expiry, and scoped parent quiescence still
use their own observations as functional evidence.

### Real Codex authentication

Pinned staging runs `--real-model` alongside the existing smoke. The flag can
also run by itself against the pinned staging origin. It requires exactly one
Modal Codex case and one Docker Codex case in `ARMADA_SMOKE_CASES`. Keep the
existing Modal Codex case and add a Docker entry with `provider: "docker"`,
`harness: "codex"`, the staging organization UUID in `org`, the registered
staging host UUID in `hostId`, and an authorized real Codex
`modelAccountId` and `model`. The host must have a working default runtime
image. Use the named scripted account only in `scriptedModelAccountId` on
the Modal case.

The Docker real-model lane reads `docker/hosts/list` for the configured
organization before dispatch. It checks the exact `hostId` and never substitutes
another registration. The following failures occur before a launch request.

| Smoke code | Operator action |
| --- | --- |
| `docker_host_unlisted` | Check the staging organization and host ID. An expired unused registration can disappear from the list. |
| `docker_host_pending` | Finish registration on the designated staging machine and confirm its heartbeat. |
| `docker_host_revoked` | Confirm the owner-approved replacement installation and update only the Docker case's `hostId` in the staging `ARMADA_SMOKE_CASES` secret. |

Keep the configured organization and model account paired with the intended
machine. Never paste the case configuration or the host inventory into logs.
An offline heartbeat alone does not establish a lost installation. The server
still decides admission and checks for concurrent draining or revocation.
After a launch request, the usual receipt observation and cleanup rules apply.
The lane passes only after completing the real turn and stopping the sandbox.

| Lane | Model | Coverage |
| --- | --- | --- |
| Modal Codex authentication | real | Launch, one plain prompt, completed turn with non-empty completed assistant message, stop |
| Docker Codex authentication | real | Same check on the registered host |
| Modal scoped child, enabled and no-option control | scripted | Scoped gateway and child receipts |
| Modal baseline lifecycle and preservation, including default-skill and GitHub refresh checks | real | Existing usage, resume and retained-work evidence |
| Public/private template-skill probes when enabled | real | A turn using the installed skill |
| Manual GitHub runtime and manual provider/account parity when invoked | real | Harness/tool execution, continuity and account evidence |

Expiry, vault and dashboard reads send no model turns. The authentication
lanes print `model: "real"` and report `model_authentication_refused` for a
credential refusal or `model_timeout` when the turn fails to finish before the
wait deadline. A terminal turn without a completed assistant message fails separately. Smoke
does not print the answer or raw model diagnostics.

After provisioning, compare the median total smoke step duration of 20
ordinary green staging runs with the median of 20 ordinary green runs from
before the change. Record the sample runs and both medians in #2844.

Template-backed parity launches emit `parity_<provider>_<feature>_launch`
receipts that include time spent observing the launch after a timeout. The same
step names select the generated deadlines, capped by the lane budget. Parity
uses the original template request key to read the stored launch receipt
through the template API. If observation expires, parity reports that key and
the most recent diagnostic carrying a server request ID, or the last HTTP
diagnostic if no response carried an ID.

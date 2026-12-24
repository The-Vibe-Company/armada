# Refresh repositories when launching a snapshot

## Credential contract

Build authorization and launch authorization are different actors/lifetimes.
Golden builders use short-lived scoped installation credentials; a launch must
act as the **launching caller**, never reuse the golden owner's build token.

Before refresh, native launch installs its caller credential helper and enrolled
runtimes prepare their authorized GitHub broker/helper. The shared core refresh
now preserves that helper: the old per-command credential.helper= reset disabled
it and made private repositories prompt with terminal prompts disabled.

No new token is put in command arguments, logs, remote URLs, Git config or a
refresh file. Helpers reference the existing caller environment/broker rather
than embedding a value. Refresh does not persist another credential copy; normal
native/runtime credential lifetime and revocation rules remain in force. It
never copies worker authentication back into the golden. Unit tests guard the
command/secret boundary without a private smoke repository.

## Before allocating compute

The shared core launch policy invokes the server repository-access port before
beginOperation/fork. When GitHub is configured it checks only requested GitHub
repositories using the caller's resolved connection (or anonymous public access).
Private metadata is followed by a read of the requested Git ref, so metadata-only
permission does not masquerade as contents access. Credentials are headers to
GitHub's fixed API origin; redirects are refused.

Confirmed private visibility (`private: true` from `GET /repos/{owner}/{repo}` followed
by a matching `refs/heads/<branch>` response) is cached in process memory for ten minutes
per user, GitHub identity, connection epoch, repository, and branch (bounded to 500
entries, FIFO eviction, with no tokens stored). Public visibility is never cached, so a
repository that becomes private is caught on the next launch. Because snapshots already
hold the repository checkout, private repositories still verify the requested Git ref to
prove current caller access; a 401, 403, or 404 ref refusal immediately blocks the launch
and clears the cached private visibility. Concurrent launches for the same key share an
in-flight verification only when it ends in a proven result (verified public or private
access, or a non-401 denial); non-probative outcomes (timeouts, 5xx, 429, empty quota,
unreadable or incomplete responses), 401 token rejections, and internal errors are never
cached or shared, so each waiting launch runs its own verification.

A known 401/403/404 access refusal blocks with code no_credentials and the
repository directory with instructions to run `armada account login github` and grant repository access. No
compute or sandbox row is allocated. Missing connection with unknown public
visibility also blocks conservatively; do not infer that an inaccessible repo is
public because GitHub is unavailable. Authenticated preflight transport/rate-limit
outages are not proof of denial: the actual refresh classifies its own outcome
when caller credential setup can still complete.

An empty GitHub API quota (or a timeout or 5xx) proves nothing either way. A connected
caller passes preflight in that case; blocking would stop every legitimate launch while
the API quota is spent. The proof of access is then the refresh itself: Git fetches with
the caller's credential, and a refusal there ends the sandbox as described below. If that
fetch also fails transiently, the launch keeps the snapshot fallback with its visible
warning; the visible snapshot remains the authorization boundary. An anonymous caller
is still blocked, because public visibility cannot be inferred. Required broker/enrollment or
unknown credential-delivery failures remain blocking; they are not safe Git-fetch
fallbacks. Legacy integrations without the port can only diagnose authorization at refresh.

Runtime-only preflight resolves the caller connection server-side but does not
add its token to harness credentials/environment. Docker snapshot launches use
the same caller-access port before host admission and recheck it in deferred
workers; proven-public snapshots remain anonymous-capable after disconnection.
Fresh image launches that explicitly clone requested repositories retain their
existing connection-required preflight. Runtime enrollment boundaries remain intact.

## Refresh failure policy

One core path is used by native Boat/Modal, enrolled Boat/Modal workspaces and
ordinary Docker snapshot launches. Docker runs refresh after its enrolled GitHub
helper is prepared; it neither re-clones baked repositories nor replays init
commands already baked into the image. Each repository performs a fetch, then a
fast-forward-only merge (with the existing tag-following behavior preserved):

- Authorization refusal (Git reports 401, 403 or 404) blocks launch with no_credentials
  and a repository-specific reconnect/access remedy, not unavailable. HTTP/MCP preserve
  the code; CLI keeps the code and message in JSON output. The refusal also ends the
  sandbox, because its snapshot checkout is already on disk: Modal and Boat launch setup
  moves it from ready to failed with the remedy as its status reason and queues the
  normal stop in the same transaction; Docker records the same failure and queues the
  host stop. Controls such as exec are refused once it is failed, and replaying the
  launch returns no_credentials.
- A fetch GitHub answers with a rate-limit message (primary or secondary, even with a
  403) is transient, not a refusal: it keeps the snapshot fallback and its warning.
- Credentials that could not be delivered (helper or broker outage) are not a refusal
  either: setup fails with init_failed and nothing is stopped.
  Armada itself refusing the credential, because the connection or its binding changed,
  is an access refusal and ends the sandbox.
- The refresh fetches the requested repository only, not its submodules, so a submodule
  the caller cannot read does not decide the outcome.
- A **completed fetch** with a recognized transient Git transport/HTTP failure can
  continue on the existing snapshot checkout. Fetch cannot modify that checkout;
  the merge is not executed. A visible warning names the repository in launch's
  GitHub message (CLI Note/JSON and the normal API/MCP response).
- A reserved fetch-failure exit code and exact protocol marker are both required
  before fallback. Raw merge/filter stderr cannot opt into fallback by echoing the
  marker alone.
- Unknown outcomes, provider exec throws/timeouts, detached work, merge/filter/LFS
  failures, divergent history, ownership refusals after the existing bounded
  ownership retry, and init failures still block. Do not claim the snapshot tree
  is unchanged after an unknown or partially applied checkout.
- Existing launch init commands still run after a safe transient-fetch fallback;
  Docker's already-baked init policy remains unchanged; no automatic
  network retry, reset --hard, credential bypass, token persistence or scan change
  is introduced.

A visible org snapshot remains the source authorization boundary for fallback;
this is not permission to read another user's private snapshot. Refresh warnings
never include raw upstream diagnostics or token values. A later successful refresh
can update the caller's sandbox normally.

## Coordinator acceptance (#1792)

After release, with the owner's approval re-add the private repository to the
Boat golden (preserve all five public entries; Armada history:shallow), then launch
as the same connected owner. Confirm the private working tree is present/current,
the response reports the caller's GitHub identity, and no credential appears in
commands, URLs or persisted checkout configuration. A disconnected/denied caller
must get the explicit repository access refusal without a fork where knowable.
A simulated fetch-only transport failure should report snapshot fallback visibly.

Production Boat verification is coordinator-only/on-demand, never CI. No private
repository is required in post-deploy smoke. This change adds no CI job or schema
migration and is not evidence that the production acceptance has passed.

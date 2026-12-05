# GitHub identity in sandboxes

Inside every sandbox Armada launches, `git commit`, `git push` and the `gh` CLI act as the person who launched it. Commits and pull requests are authored by that person, not by a bot. This uses a GitHub App with user-to-server OAuth (expiring user tokens and refresh tokens). There are no personal access tokens.

## How it works

1. **Connect GitHub** (dashboard, **Setup → Your connections**). The person authorizes the Armada GitHub App. GitHub calls back `<origin>/github/callback` with a one-time code. The dashboard trades it for a user access token (8 hours) and a refresh token (6 months), asks GitHub who the person is, then lists the App installations that token can see (`GET /user/installations`, kept only when the installation's app slug or app id is this App).
   - Already installed: the refresh token is sealed with `ARMADA_ENCRYPTION_KEY` and stored in `github_connections` through `save_github_connection`, with the GitHub id, login and those installations (which account or org, and whether the App sees all repositories or a selected set). The access token is dropped.
   - Not installed, and `GITHUB_APP_SLUG` is set: nothing is stored yet. The browser is sent to `https://github.com/apps/<slug>/installations/new` with the same state cookie and `state` parameter. With **Request user authorization (OAuth) during installation** on, GitHub installs the App and authorizes in one step, then calls the callback with `code`, `installation_id` and `setup_action` (`install` or `update`).
   - That install return is accepted even when the state cookie is missing (the install started on GitHub, or in another browser). A signed-in Armada session is required; the code is exchanged and the `installation_id` must be an installation of this App, and only then is the connection saved. With no session the login page says so, and nothing is saved. A plain OAuth callback, with no `setup_action`, still requires the state cookie.
   - A user JWT cannot read the ciphertext column or write the table directly (it only selects the other columns, including `installations`, and deletes its row); row level security keeps each row to its owner. Your connections shows the recorded installations, a Manage installation link for each, and a warning when none are recorded.
   - Calling `POST /api/v1/github/status` refreshes live installations from GitHub and persists them to `github_connections.installations` without rotating `connection_epoch`, keeping Dashboard **Your connections** in sync after multi-org installs. Calling `POST /api/v1/github/install` starts a stateful CLI install flow (`armada_cli_` state on `https://github.com/apps/<slug>/installations/new?state=...`), and `POST /api/v1/github/repos` lists accessible repositories across all connected installations (filterable by `account` and `query`).
2. **Launch** (`armada new`, the MCP `launch` tool). The server reads the caller's row, refreshes to get a fresh access token, stores the rotated refresh token (compare-and-swap, so two launches racing cannot lose the new token) and:
   - puts `GH_TOKEN` and `GITHUB_TOKEN` in the fork's environment (never in a snapshot; forks stay `noEnv` apart from the credentials Armada injects);
   - sets the global git identity to `<name or login>` and `<id>+<login>@users.noreply.github.com`;
   - installs a git credential helper for `https://github.com` that reads `$GH_TOKEN` at run time (no token is written to disk) and rewrites `git@github.com:` and `ssh://git@github.com/` remotes to HTTPS. `gh` reads `GH_TOKEN` by itself.
3. **No connection, a revoked grant or an outage**: the launch still succeeds. The result says `GitHub: not set up.` with the reason (CLI text, `--json` and the MCP `launch` output carry `github: {status, login, message}`; status is `connected`, `not_connected`, `revoked` or `unavailable`). If the git setup itself fails inside the sandbox, the launch fails loudly.
4. **Revocation**: when GitHub answers `bad_refresh_token` the row is marked revoked (once, no retry storm). Reconnecting in Your connections clears it.

## Limits to know

- Static sandbox tokens share the owner connection: GitHub advertises eight hours from issuance, but rotation or revocation can invalidate them earlier. Launch does not reset that clock. See [Early rotation investigation](#shared-token-lifetime-and-diagnostics) for repair and automatic-refresh guidance.
- `gh` must exist in the snapshot. Add an init command that installs the GitHub CLI. Without it git works as the user and `gh` does not (the launch says so).
- The App acts only on repositories where it is installed and the person has access. Install it on each org or account whose repositories sandboxes push to.
- Disconnect in Your connections deletes Armada's row. To invalidate tokens already issued, also revoke the authorization in GitHub (Settings, Applications, Authorized GitHub Apps).
- No org-level fallback (an installation-token bot) is implemented. Someone who has not connected GitHub gets no GitHub identity.

The normal server image includes `openssh-client` for the disposable snapshot
builder's authenticated checkout. For builder ownership and cleanup, see
[snapshot creation](golden-create.md).

## Create the GitHub App (owner, once)

GitHub: Settings (of the account or org that owns the app), Developer settings, GitHub Apps, New GitHub App.

| Setting | Value |
| --- | --- |
| GitHub App name | for example `Armada` (the slug is the last part of `https://github.com/apps/<slug>`) |
| Homepage URL | `https://armada.thevibecompany.co` |
| Callback URL | `https://armada.thevibecompany.co/github/callback` |
| Callback URL (local dev) | `http://localhost:3000/github/callback` (GitHub allows several callback URLs; add a Vercel preview origin the same way if you test connecting there) |
| Expire user authorization tokens | **On**. Required: without it GitHub returns no refresh token and Connect GitHub reports the app as set up wrong. |
| Request user authorization (OAuth) during installation | **On**. Connect then sends a person who has not installed the App through installation and authorization together, and GitHub returns to the callback with `code`, `installation_id` and `setup_action`. |
| Enable Device Flow | off |
| Setup URL | leave empty |
| Webhook, Active | **off** (Armada receives no webhooks) |
| Repository permission: Contents | Read and write |
| Repository permission: Pull requests | Read and write |
| Repository permission: Checks | Read-only (needed for `gh pr checks` and check-run inspection) |
| Repository permission: Commit statuses | Read-only (needed for commit statuses in `gh pr checks`) |
| Repository permission: Metadata | Read-only (always on) |
| Repository permission: Actions | optional; Read-only (needed for `gh run list` / `gh run view`) |
| Repository permission: Workflows | optional; Read and write if agents change `.github/workflows` |
| Repository permission: Issues | optional; Read and write if agents use `gh issue` |
| Where can this app be installed | **Any account** (required to install the App across multiple GitHub organizations or personal accounts; **Only on this account** restricts installation to the single owning account) |

Then, on the app's page:

1. Copy the **Client ID** (`Iv1...` or `Iv23...`).
2. **Generate a new client secret** and copy it once.
3. Install the app (Install App) on every account or org whose repositories sandboxes push to, selecting those repositories.

When updating permissions on an existing GitHub App, organization or account admins must accept the pending permission update on each installation before tokens for that installation receive the new permissions (otherwise commands such as `gh pr checks` or `gh run view` continue to fail with `Resource not accessible by integration`).

User OAuth needs the client ID and secret. To let snapshot builds mint
repository-limited installation tokens, also configure the App ID and a private
key on the server.

## Environment variables

| Variable | Vercel (dashboard) | Railway (server) |
| --- | --- | --- |
| `GITHUB_APP_CLIENT_ID` | yes, build and runtime | yes |
| `GITHUB_APP_CLIENT_SECRET` | yes, runtime | yes |
| `GITHUB_APP_SLUG` | yes — the slug of the App (`https://github.com/apps/<slug>`). Connect redirects there when the person has no installation, and Your connections links to it | yes — required for `POST /api/v1/github/install`, `installUrl` in `github/status`, and filtering App installations on `github/status` and `github/repos` |
| `GITHUB_APP_ID` | optional numeric App ID (not the client id). When set together with the slug, an installation must match both | optional numeric App ID for snapshot checkout and filtering App installations (when set together with `GITHUB_APP_SLUG`, an installation must match both) |
| `GITHUB_APP_PRIVATE_KEY` | no | optional PEM key for snapshot checkout, paired with `GITHUB_APP_ID` |
| `ARMADA_ENCRYPTION_KEY` | already set (seals the refresh token) | already set (opens it) |

The two services must hold the same client id and secret and the same `ARMADA_ENCRYPTION_KEY`. Apply the migrations `supabase/migrations/20261108180000_github_connections.sql`, `20261108190000_revoke_default_grants.sql`, `20261108200000_token_hash_column_grants.sql` and `20261108210000_github_installations.sql` to the Supabase project. `20261108190000` removes Supabase's default table grants, without which a user JWT can read `refresh_token_enc`. `20261108210000` adds the `installations` column and the `installation_list` argument of `save_github_connection`; without it Connect cannot store which accounts have the App. If either variable is missing, Your connections says GitHub is not configured and launches report GitHub as `unavailable`.

Nothing secret is printed or logged. Tokens are masked in command output (`gh[pousr]_...`), kept out of snapshots, and the refresh token only ever exists as ciphertext. When GitHub refuses the callback or the token request, the dashboard logs only the OAuth `error` and `error_description` (for example `redirect_uri_mismatch`), so a misconfigured App can be diagnosed without a code, a state or a token in the log.

## Reconnect cache deployment (#585)

Apply `20261110110100_github_reconnect_cache.sql` after the existing migrations,
then deploy the current server. Drain older server replicas before relying on
the current concurrency safeguards. No dashboard or CLI rollout is required.
The RPC signature and encrypted-only column grants are unchanged.

Reconnect atomically clears both cached access-token columns while replacing
the identity and refresh token. Although the reconnect RPC still takes its
advisory lock, server refresh no longer holds that lock or a pooled transaction
during GitHub HTTP. A per-process owner queue orders local refresh callers;
across replicas, a durable consumed-token fence prevents replay, and token
compare-and-swap guards rotation and profile publication. Validation re-reads
the connection before returning a token.

Reconnect can therefore finish while an older refresh is in flight. If that
refresh observes the changed grant during publication or validation, it returns
retryable `unavailable` rather than overwriting the new identity or handing out
the old account's token. A caller that loses the consume fence re-reads once.
If another replica has published a same-account successor with enough remaining
lifetime, it validates that access token against GitHub and rechecks the stored
connection before using it. This lets an existing managed-runtime acquisition
recover from completed concurrent rotation without another refresh or command
replay. Missing, expired, revoked, mismatched or rejected successors remain
unavailable; this never switches the linked account or reuses consumed material.
If the token changed without a usable successor, retry shortly without assuming
reconnect is needed. If the token is unchanged, a rotation may still be pending;
if this persists, reconnect GitHub in the dashboard under Your connections. An outage,
timeout or crash after the durable fence was written can leave the token
permanently unchanged, and reconnect is then the recovery path. No automatic
retry reuses consumed refresh material. See the connection-residence and
overlap budget in [Production readiness](production-readiness.md#connection-residence-during-github-operations).

## Shared token lifetime and diagnostics

GitHub advertises eight-hour access tokens, but refreshing the shared owner
connection invalidates older copies. Armada uses the returned expiry, not a
hardcoded eight-hour lifetime. Launch, Modal restore, and cloud and Docker snapshot creation require more than
one hour remaining. Account status and managed-runtime brokering use five
minutes. Legacy repair and prompt hydration use zero. Repair may reuse an
older token and does not reset its issuance time. See [#952](https://github.com/The-Vibe-Company/armada/issues/952)
for the historical investigation and expiry/fence code trace.

After deployment read `github_token_rotated` by `ownerId` for `caller`, `reason`,
`previousRemainingLifetimeMs`, `minimumLifetimeMs`, `accessExpiresAt` and
`observedRemainingLifetimeMs`. This records remote success before local CAS.
`github_token_refresh_started` records fenced attempts;
`github_connection_replaced` records OAuth saves with the same owner id.
`github_connection_revoked` records a committed bad-refresh-token revocation;
`github_connection_disconnected` records successful explicit disconnects.
No credential material is logged. Historical events before this instrumentation
cannot be reconstructed.

Static copies have no guaranteed usable lifetime after another client's rotation.
Push work frequently. Use `armada api github/refresh '{"id":"SANDBOX_UUID"}'` for legacy Boat repair;
reconnect only for revoked or uncertain grants. Automatic credential-helper
refresh (#908) is the durable remedy, not weakening the refresh fence.

## Service-token callers and provider parity

A service token is attached to an Armada **user ID**. Runtime GitHub access uses
that user's `github_connections` row, just as a personal session does. A service
bearer is allowed to use an existing linked connection; it is not a separate
organization GitHub identity. The selected model credential and Docker host owner
do not supply this access.

`armada account ls github` is an account-management endpoint and rejects service
bearers **before checking the connection**. Its “Sign in as a person” response
therefore does not prove that the service token's user lacks GitHub access. Sign
in as the same token-owning user to manage/connect GitHub. Merely switching bearer
type without connecting that user will not create a GitHub grant.

Docker, managed Boat and managed Modal share the user-token resolver and runtime
credential broker. There is no organization-installation fallback for runtime
`git`/`gh`. Snapshot builds are different: after authorizing the creating
user, their shared build adapter can mint a repository-limited installation token
for disposable checkout. That build token is not the running agent's identity.

Cloud launches from an already-built checkout may succeed with
`github.status: not_connected`; an explicit Docker repository checkout cannot be
prepared without current caller authorization. That is a checkout prerequisite,
not a different service-token identity rule. The managed Boat/Modal `--github`
probes require both archived successful `gh` execution and a current-epoch broker
credential acquisition, not merely an unauthenticated public-repository read.

Missing-connection diagnostics say “This caller has no GitHub connection.”
Configuration-delivery failures remain distinct: that path is reached only after
the caller's connection and runtime binding have passed validation. Do not
relabel an unacknowledged configuration as a missing connection without evidence.

The Docker smoke now checks the completed launch's declared GitHub connection
before demanding GitHub tool proof (including snapshot proof), so a genuinely
unconnected caller gets the connection reason rather than a generic missing
`gh` result. A connected declaration is still not a substitute for the successful
archived command proof.

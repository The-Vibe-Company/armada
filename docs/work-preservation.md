# Sandbox work preservation

Eligible Armada-managed stops attempt a bounded recovery archive before removing
compute. Boat shared-runtime stops report acknowledged runtime checkpoint evidence,
and sandboxes exposed to application secrets are excluded from archive capture.
Recovery archives use encrypted server storage, even with valid GitHub credentials: this avoids network pushes and expired-authorization failures without
changing a working branch. No remote ref is pushed or forced.

The archive contains local repository history and dirty work, not ignored files.
Archives may contain sensitive work and are encrypted with ARMADA_ENCRYPTION_KEY;
only the sandbox owner or an organization administrator can retrieve them through
`work_recovery`. Keep that encryption key available to read existing archives.

Provider-native TTL termination cannot be intercepted by this version. Armada's
lifecycle reconciler attempts preservation when it drives expiry while compute is
still available. Ordinary sandboxes have no idle-stop scheduler. Automatic
restoration, rescue-ref pushing and external object storage are out of scope.

On a Modal stop, a failed Git collection after process quiescence can leave a
warning instead of an archive. If the warning is durably recorded and the
pinned runtime checkpoint still matches, the stop job proceeds to save the
disk image. It must confirm that image before terminating compute. A warning
is never proof of a clean workspace or a saved Git archive. If the machine is
retained, resume it to inspect and copy any work that was not archived.

Without a matching checkpoint, a failed collection leaves the stop pending.
The same applies when the worker cannot confirm quiescence, the warning write
or its stop claim. Once the dispatch budget is exhausted the job can only
observe the existing operation. It cannot initiate a new termination.

## Saving work before a Docker host disappears

After a turn finishes, the owner can request a private off-host copy with
`armada work save SANDBOX`. Use a runtime supporting
private Git reads and a Docker launch or snapshot with declared repositories.
Busy, stale, application-secret-bound and tainted sandboxes are ineligible.
The read does not stop or resume compute, push code or call a model.

Only a `saved` receipt confirms a new archive. Keep the recovery ID, byte
count and SHA-256 for the decoded tar. A successful write replaces the
previous Docker copy. A `clean` response leaves it intact. If the response is
lost, retrieve the latest copy before deciding whether to save again. The
server can recover a confirmed save after the host disappears. Later edits
and in-flight work may be lost. There is no automatic cross-host resume.
Download before deletion or host cleanup. Treat the archive as sensitive.

To make a save at the next idle point, wait once for up to 60 seconds
and keep the receipt. Adjust the wait with `--timeout` from 1 to 600 seconds.
Run the command outside the disposable host. Use a fresh private destination
for each attempt so a failed command or clean result cannot truncate the
last confirmed receipt.

```sh
armada work save SANDBOX --after --json > receipt.json
```

For a `saved` receipt, download the exact recovery ID into a new private
file. The CLI checks the expected byte count and SHA-256 before publishing
the file. It never overwrites a file or extracts its contents.

```sh
armada work download --receipt receipt.json -o work.tar
```

If the CLI reports `outcome_unknown`, the server may have committed the
save before the reply was lost. The CLI does not repeat the write. Use
`armada work download SANDBOX -o latest.tar` in the same organization
and check the result before deciding whether to save again. The latest copy
may predate this attempt. Without a matching receipt, the download reports
`verified: false` even though it computes a digest. A `clean` response cannot
serve as a receipt for an earlier save. Downloading also works for existing
provider stop archives.

## Retrieval and restore

`armada info <sandbox-id>` and `armada ls` show the stop preservation receipt.
For raw base64 JSON, use `POST /api/v1/sandbox/recovery` with `id`.
To retrieve an older archive, pass its `recovery_id` to `POST /api/v1/sandbox/recovery`.
Subsequent stops never overwrite older archives. These are sensitive responses:
redirect to a private file, not a shared transcript. Ordinary archives are retained until
the sandbox is deleted (`armada rm <id> --yes`, or API DELETE `/api/v1/sandboxes/:id`); ordinary stop does not delete them. Deletion requires the owner or a current org admin and a stopped/failed sandbox. Provider deletion errors or queued/pending deletion leave the row and archives intact. Retry deletion after the short activity lease (up to two minutes); do not resume a sandbox with deletion pending. Replays after completed deletion are safe.

Retrieval checks current membership and ownership or admin rights directly against
the sandbox. It needs no running machine, golden, or connection to a Docker host.
An unreachable host alone leaves a saved archive accessible. A confirmed Docker
deletion, including authenticated retention or disk-pressure cleanup, removes
ordinary archives in the same transaction. Download before cleanup if you need
to retain a copy longer.

Verified Boat and Modal archives copied to private drain recovery survive normal
deletion. The sandbox owner and current organization admins can retrieve one
through the same recovery operation while the deleted sandbox record exists.
With no recovery ID, the operation returns the most recent detached copy by
copy time. Application-secret taint prevents recovery.

Decode the `archive` field to a tar file. Extract only into an empty private
directory (treat paths and symlinks as untrusted). `manifest.json` maps `repo-N`
directories to original repositories. For version 2, start with a fresh clone
and follow the incremental bundle instructions below. Only version 1 archives
are standalone. For version 1, clone `commits.bundle` for each repository,
or initialize an empty repository when `head` is null. Apply nonempty
`index.patch` with `git apply --index`, then `worktree.patch` with `git apply`;
copy `untracked/` contents into the worktree. Bundles include local refs and HEAD.
No ignored files, external LFS objects or submodule object stores are promised.

Capture requires the Armada runtime Bun (or Bun on PATH) and git in the provider image; Python is not required. The archive limit is
2 MiB total; collection gets 12 seconds at the provider and a 15-second server
bound. The whole preservation attempt has a 20-second wait budget. In-flight
storage operations can finish after the wait budget. A successor checks for
a committed receipt before collecting again. Child sandbox stops use this
work archive too.

Before a managed stop capture Armada interrupts active turns and waits for acknowledgement under
its stop lease. Repository fingerprints before/after capture reject concurrent
writes; conflicted indexes fail closed rather than promising an unreplayable patch.
Detached/background writers outside the harness are not frozen. The collector
uses private mode-0700 temporary storage and bounded chunk reads to support the
Modal runtime's 64 KiB stdout cap. A sandbox-local janitor attempts removal after
120 seconds; a stop before then can retain these temporary files on the provider's
retained disk until resume. They never enter a snapshot. No cleanup exec is submitted
after stop. Modal recovery reads refuse stopped compute rather than resuming it.

OpenSSL is also required in the sandbox image. Recovery bytes are encrypted
inside the sandbox *before* any exec response: AES-256-CBC/PBKDF2 with a random
one-use password, wrapped with the server's ephemeral RSA-OAEP-SHA256 public key.
Only ciphertext enters provider command history. The server decrypts this private
transport and seals the archive with the standard AES-256-GCM storage key. The
ephemeral private key and password never enter command arguments or logs.
`armada stop` uses an extended, non-retrying transport budget for preservation.

## Incremental recovery (manifest version 2)

Capture skips hidden directories (including agent/tool caches) and node_modules.
Repositories from the launch snapshot live in nonhidden directories under the sandbox home.
Version 2 checks HEAD (when present), all local branches and tags for commits
outside remote-tracking history. A clean checkout still produces a bundle if
another branch or a tag has unpublished commits. A change to these refs or the
remote-tracking base during packing invalidates the capture. Bundles exclude
published history to stay within the 2 MiB limit. Branch names pointing only
to published commits are not guaranteed. Capture uses no network access.

For version 2, start with a fresh clone of the original repository so the
published base commits are available. When `bundle` is true, use
`git bundle verify /private/path/commits.bundle` to check the prerequisites and
`git bundle list-heads /private/path/commits.bundle` to see which refs it contains.
Import the advertised branches and tags into an unused namespace with
`git fetch --no-tags /private/path/commits.bundle 'refs/*:refs/recovered/*'`.
Fetch `HEAD` separately if advertised. A published HEAD may be absent from a
bundle that only contains another branch.

With or without a bundle, check out the manifest's `head` commit with
`git checkout --detach <commit>` before applying patches. For an unborn
repository (`head: null`), create an empty orphan branch instead. Its other
refs may still have commits in the bundle. Inspect `git for-each-ref refs/recovered`
and create local branches or tags from the refs you want to keep.
Version 1 archives remain standalone and use the original instructions above.

Failures use closed receipt reasons: missing_git, missing_bun,
missing_openssl, collector_exit, collector_signal, collector_failed,
output_invalid, output_truncated, timeout, size_limit, decrypt, unavailable,
or storage. A failed attempt logs only the Armada sandbox ID and that reason,
never command output, repository paths, archive content or exception messages.

## Private runtime Git reads

The enrolled runtime can produce a fresh version 2 archive without stopping
compute. Its internal `readGitWork` operation accepts up to 16 distinct launch
directory names under `/home/user`. It never discovers repositories by walking
the home. Missing directories, symlinked roots, linked Git directories and
redirected worktrees fail the entire read. Builder runtimes, active turns,
in-flight commands and pending checkpoints prevent collection. The packaged
Docker runtime starts its bundled Bun interpreter for this child only. It
reads the fixed collector from stdin with automatic dependency installation,
environment file loading and local Bun configuration disabled.

An owned Bun child runs the fixed collector for up to 12 seconds without
inheriting the agent's environment. Git prompts, hooks, remote protocols and
lazy fetching are disabled. The archive is limited to 2 MiB and its gzip
encoding to 720 KiB so a single reply fits the existing 1 MiB channel. The
reply includes the size and SHA-256 of the original archive. It travels
through the authenticated runtime channel and bypasses the agent journal,
event stream and command replay cache. It uses no temporary archive on disk.
The read alone neither schedules saves nor confirms off-host storage.

Both collectors use a private metadata directory for Git worktree and pack
operations. It contains links to Git data, a HEAD pointer and, for SHA-256,
the object format. Repository config, hooks and user programs are excluded.
Standard ignore files still apply. Custom clean/process filters, exclude
or attributes files, sparse checkouts, partial clones, alternate object stores,
linked metadata and alternate ref storage
fail closed. The collector removes the directory on exit. A hard kill can
leave these metadata links until the temporary directory is reclaimed.

After packing, both collectors recheck the metadata and fingerprints,
including Git status and refs in repositories that appeared clean. A
detected change invalidates the whole read. Independent background writers
can still change files after the last observation.

The server-side decoder bounds the base64 and gzip payloads, limits inflation
to the declared size, and checks the exact length and SHA-256. It reads the tar
in memory without writing or following any archive paths. A missing footer,
unexpected entry, duplicate path, undeclared repository, or missing patch or
bundle invalidates the response. For mixed reads the manifest also lists
verified clean paths in `unchanged`. Each requested checkout must occur once
across the changed and unchanged lists. Nonempty patches must start with a Git diff
header. Bundle checks cover the advertised ref, pack header and pack checksum.
These checks establish structural integrity. The original repository still
supplies published commits. Treat restored code and link targets as untrusted.

The private storage format reuses the validated gzip body. The `gzip:`
encoding tag and base64 body go inside the encrypted record. A recovery read
expands it within the same limits and returns the original base64 tar. Native
stop and historical drain records already contain base64 tar. The receipt
always describes the uncompressed tar.

### Real sandbox validation (#759)

On the five-repository Boat snapshot fork, Python 3.12.3, OpenSSL 3.0.13 and
Git 2.43.0 were present. The original collector returned capture_failed with one
local commit. Full bundles measured 15.6 MB (Armada) through 219.9 MB (website),
well above the 2 MiB cap. Recursive discovery also included a hidden agent
plugin repository with unpublished history. Git's pack-objects child hit
SIGXFSZ, while the parent git command returned exit 1.

After the fix, the actual collector and encrypted chunk/decryption path succeeded
under the sandbox user using bash -c, with the real HOME and five repositories.
Each stdout response was capped at 65,536 bytes; chunks remain 32 KiB raw.
The live Boat command API could not be exercised: boat exec self returned HTTP
401 (expired session). This is local real-process evidence, not a claim of
successful remote API transport or production validation.

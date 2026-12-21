# Claude Code runtime upgrade

## Pin and compatibility

Armada pins Claude Code **2.1.354** and Claude Agent SDK **0.3.354**.
The [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21354)
lists both new [Claude models](https://platform.claude.com/docs/en/models/overview).
New Claude launches default to `claude-opus-5-6` with `medium` effort.
Choose `claude-sonnet-5-6` for Sonnet. Both support `low`, `medium`, `high`,
`xhigh` and `max`. Explicit 5.5 choices and stored session models are preserved.

Check account access before rollout. Enterprise admins may need to enable
the models. Check the organization's data retention requirements for Opus 5.6.
For [fast mode](https://code.claude.com/docs/en/fast-mode#opus-56-and-fast-mode),
explicitly select `claude-opus-5-5`. The runtime refuses fast mode with 5.6
to prevent a silent switch to 5.5.

## Build/distribution inventory

The exact npm pins and integrity hashes are in `packages/agent-runtime/package.json`
and `bun.lock`. Native build and portable preparation emit matching manifests;
native validation checks actual executable versions. Modal artifact loading and
server-embedded manifest guards use the same pins. Modal's image installs those
exact packages; runner SHA-256 is computed from the rebuilt bundle, not a static
checksum to hand-edit. The server must be rebuilt with that artifact.

The shared snapshot recipe upgrades an older preinstalled Claude executable to
2.1.354 at `/usr/local/bin/claude` using `sudo -n npm install --global --prefix /usr/local`;
it verifies that absolute executable and fails the build on a mismatch. A newer
image version is deliberately downgraded to the exact validated pin, rather than
shadowed by a different PATH installation. Modal's base image is
already pinned to it. Repo-specific setup/init commands can still override it:
remove/update any old Claude install in your saved config or setup script.

## Refresh snapshots after upgrading

After releasing the rebuilt server/runtime, refresh **every Boat and Modal
snapshot used for Claude launches**, including private and organization snapshots.
Existing snapshots and already-running sandboxes are not upgraded by a release.
Keep each snapshot's full repo/branch/init configuration (and original setup file,
if used); update any explicit old tool pin. Rebuild from that configuration. Save it
as `snapshot.json`, replace `SNAPSHOT_NAME` with the snapshot name and `ORG_UUID`
with its organization UUID, and use the returned build job UUID for `JOB_UUID`.

```sh
armada snapshot update "SNAPSHOT_NAME" --provider boat --org ORG_UUID --replace --config snapshot.json
armada snapshot update "SNAPSHOT_NAME" --provider modal --org ORG_UUID --replace --config snapshot.json
# Add --setup "path/to/original-setup.sh" when the original build used one.
armada snapshot show --build JOB_UUID
```

Run only the command for each provider actually hosting that snapshot. Boat and
Modal snapshots are separate: updating one does not update the other. Boat gets
the executable from the shared recipe; Modal also gets the rebuilt managed
runner and pinned image. Use the correct owner's session for private snapshots.
Wait for each build to succeed; launch fresh sandboxes for validation.

On each refreshed snapshot, replace `PROVIDER` with `boat` or `modal` to match
the snapshot. Use `CLAUDE_ACCOUNT_UUID` for the UUID of a Claude account entitled to the
requested model. Run Boat verification only on demand through the coordinator.
Omit the model on the first launch to verify the Opus 5.6 default.

```sh
armada new "SNAPSHOT_NAME" --provider PROVIDER --org ORG_UUID --agent claude --credential-id CLAUDE_ACCOUNT_UUID "Which model are you running? Report your exact model ID."
armada new "SNAPSHOT_NAME" --provider PROVIDER --org ORG_UUID --agent claude --credential-id CLAUDE_ACCOUNT_UUID --model claude-sonnet-5-6 "Which model are you running? Report your exact model ID."
```

Inspect turn/model metadata as well as the response. Test with an entitled account;
an account without access must fail normally, without model substitution.
No authenticated production/model call is part of local build validation.

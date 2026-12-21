# Morph model accounts

One Morph API-key account is shared by Claude Code, Codex and OpenCode. No additional third-party tools or skills are needed.

## Add and launch

In the dashboard, open **What agents have → Models → Add account → Morph**.
Name the account, paste the key and save. For automation, see
[model-account preset replacements](cli-admin.md#model-account-presets).
Use `armada account ls` to find the account ID. The model picker offers the
catalog’s Morph plan models. The key is encrypted and never returned by listing.

Use the ordinary launch flow for the target snapshot or Docker host, with
`--credential-id ACCOUNT_UUID --model morph-kimik31` and the desired harness.
For example (replace uppercase IDs; `MODAL_SNAPSHOT` is a Modal snapshot):

```sh
armada new MODAL_SNAPSHOT --provider modal --agent claude "Reply briefly" --credential-id ACCOUNT_UUID --model morph-kimik31
armada new MODAL_SNAPSHOT --provider modal --agent codex "Reply briefly" --credential-id ACCOUNT_UUID --model morph-kimik31
armada new MODAL_SNAPSHOT --provider modal --agent opencode "Reply briefly" --credential-id ACCOUNT_UUID --model morph-kimik31
armada new "Reply briefly" --provider docker --host HOST_UUID --org ORG_UUID --agent claude --credential-id ACCOUNT_UUID --model morph-kimik31
armada new "Reply briefly" --provider docker --host HOST_UUID --org ORG_UUID --agent codex --credential-id ACCOUNT_UUID --model morph-kimik31
armada new "Reply briefly" --provider docker --host HOST_UUID --org ORG_UUID --agent opencode --credential-id ACCOUNT_UUID --model morph-kimik31
```

Modal, Docker hosts and runtime-backed Boat use the same credential envelopes.
Boat native Claude gateways remain refused: the native path does not translate
runtime endpoint configuration. Use a runtime-backed launch, not a native fallback.

Claude uses `https://api.morphllm.com`, API-key authentication (not an Anthropic
bearer/OAuth token) and provider aliases. Codex uses the Responses wire at
`https://api.morphllm.com/v1`; the internal provider/env names are Armada's,
not secrets in command arguments. Codex may warn about missing model metadata.
OpenCode receives a compatible endpoint envelope with the Morph base URL and
model list; its account selection uses the same Morph account UUID.

## Simultaneous-agent limit

Morph accounts default to **2 simultaneous agents**, shared across harnesses
and sandbox providers. Other account kinds default to unlimited. Set an explicit
positive cap with `--max-agents N` or opt out with `--unlimited` when connecting.
For an existing account, use its ID from `account ls`:

```sh
armada account limits ACCOUNT_UUID --max-agents 2
armada account limits ACCOUNT_UUID --unlimited
```

Stopped and idle-paused sandboxes do not count. Admission over the cap refuses
before allocation; lowering the limit does not stop existing running agents.
A busy selected account does not silently switch billing to another account.
Organization accounts use `--org NAME_OR_UUID` and require administrator authority.

On Morph and Z.ai accounts, a model limit on an upstream ID also counts OpenCode
work under `armada/<id>`. For example, a limit of six on `morph-dsv41flash`
covers both spellings. If you also set a limit on `armada/morph-dsv41flash`,
each spelling has its own limit. The account-wide cap still applies across both.

## Usage and diagnostics

Status retains the model and tokens actually reported by the harness. Morph
model prices are not inferred from Claude/OpenAI prices: cost is unknown when
no saved price is known, never zero or a fabricated estimate. A flat plan's
subscription payment is not a token-based invoice.

`armada account test SANDBOX_UUID --model morph-kimik31` checks the bound account
with a tiny billable request. HTTP 401 means the account was rejected: replace
its saved key or check its access. HTTP 429 means rate limited; connection-test
CLI/dashboard diagnostics include a bounded numeric `Retry-After` delay when
provided. No automatic retry is introduced. These checks do not prove streaming
or tool compatibility; live harness errors remain the harness's diagnostics.

## Coordinator staging acceptance

Configure `claude-morph`, `codex-morph` and `opencode-morph` account cases in the existing accounts
parity runner, using the **same** `modelAccountId`, model `morph-kimik31`, an org
and a Modal snapshot or Docker `hostId`. Run the ordinary post-deploy accounts
probe. Unconfigured Morph cells say **no account configured**, not pass.
Boat is not part of the release gate; on-demand Boat verification is coordinator-only.

For all three harnesses on Modal and the owner's Docker host, expect an answer,
the selected Morph model and reported tokens in status. Stop/resume and send
must retain the account binding. Missing live evidence is not a provider pass.
No worker holds a Morph key or claims this live acceptance was run.

Vendor references: [K3.1 configuration](https://www.morphllm.com/kimi-k3-1)
and [API setup](https://www.morphllm.com/kimi-k3-1-api). Current pages describe
Responses support; older provider pages contradict it, so staging must confirm.

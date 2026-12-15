# Account pools, health and budget

This is the Step 4 policy design for [#2812](https://github.com/The-Vibe-Company/armada/issues/2812). It applies to model accounts across sandbox providers.

## Why selection changes

[Credential resolution](../packages/core/src/credentials.ts) currently picks an explicit credential, a saved agent default, a personal default or sole personal account, then an org default or sole org account. [Capacity admission](../packages/mcp-server/src/account-capacity.ts) checks `max_agents` and `model_limits` after that choice. [Plan-limit parsing](../packages/core/src/plan-limit.ts) supplies exhaustion evidence. A single choice made before admission cannot use capacity, health or spend to pick the next eligible account.

The target has one selection policy for direct, template and routine launches. It removes implicit org selection. Settings and values for model accounts remain separate from sandbox provider credentials.

## Selection

- A pool belongs to one user and one harness. It stores an ordered list of personal account IDs and a default model. Resolve the requested model once, using the pool default when omitted and the harness default when neither is set. Trying a later account preserves that model. A pool with no eligible member gives an actionable refusal.
- Explicit placement uses exactly the supplied `credentialId`, including a template's bound account where applicable. It bypasses the pool and uses the same eligibility checks. Use the requested model or the frozen template model if set. Otherwise use the harness default, even when the pool has its own default. Org accounts require explicit placement by an authorized org member. Scoped child launches must use their authorized account and version under the existing child-grant rules. They never evaluate the owner's pool.
- On every evaluation, the server resolves current authorization, account state and version, harness/model compatibility, capacity, health and budget. Pool membership grants no access by itself. A retry from a queue repeats authorization and admission. An explicit version must match. Reasons exposed to callers must avoid revealing metadata about inaccessible accounts.
- `choose(pool, model, facts) → account | wait | refuse` is pure. Facts include the evaluation time, the authorized candidates and their eligibility data, and whether the caller's admission path supports waiting. Check candidates in pool order and choose the first eligible ID and version. Preserve per-account reasons for skips and for a pool refusal. Explicit placement evaluates a single candidate.
- Selection is advisory until reservation. New launch choice and capacity reservation must agree in one admission transaction before provisioning. Use a consistent lock order across requests, independent of pool preference order, and preserve pool order for the decision. A transaction can serialize admission for a shared account. Subscriptions and API keys both support concurrent use subject to configured caps, with no exclusive sandbox ownership.

| Candidate state at evaluation | Decision for that candidate |
| --- | --- |
| Missing, unauthorized, inactive, expired, requested version changed, or incompatible with the harness/model | Skip in a pool. Refuse explicit placement. |
| Known exhaustion with a reset in the future | Skip in a pool. Return the exhaustion code and reset for an authorized account. At the reset, evaluate the other checks again. |
| Budgeted API account at or above its cap, or with unknown pricing | Skip in a pool. Refuse pinned admission with the budget or pricing reason. A monthly reset does not make unknown pricing valid. |
| Account or per-model capacity full | Skip in a pool. If capacity is the only remaining barrier and this path supports queuing, return `wait` with the capacity reason. |
| Eligible | Return the account ID and version. |

Launch refuses when all accounts are full and reports each authorized account's reason. A wait result permits an existing queued send to retry the same binding. Budget and pricing failures give a refusal even on a path that supports waiting.

## Ordered template accounts

A template revision can have a single `modelAccount`, an ordered `accountSteps` list, or neither. Use between 1 and 32 entries. Supply the account ID and its version for each step. An optional model uses the same harness and reasoning effort as the template. The same account can appear again for a different model. A shared template can only name shared accounts in its own organization. Personal templates may use the owner's accounts and accessible organization accounts.

```json
{
  "accountSteps": [
    { "credentialId": "11111111-1111-4111-8111-111111111111", "credentialVersion": 1, "thresholdPercent": 50 },
    { "credentialId": "22222222-2222-4222-8222-222222222222", "credentialVersion": 2, "model": "gpt-5.3-codex", "thresholdPercent": 95 },
    { "credentialId": "33333333-3333-4333-8333-333333333333", "credentialVersion": 1 }
  ]
}
```

A subscription is skipped when usage in an active quota window reaches its threshold (default 90%). After a reset, the next evaluation starts from the first step. Set dollar budgets separately for API keys. Stale versions, incompatible models, exhausted accounts and full capacity can move the selection to a later step. Update the revision after rotating an account. Explicit account overrides are refused for ordered templates. Force cannot bypass their thresholds. The durable launch receipt keeps the chosen version and model in `manifest.account` and the original revision in `manifest.definition`. Replaying the same launch key always uses its recorded choice.

Before each new message reaches the runtime, Armada walks the frozen order again using the latest quota and spend. Messages wait in order for active work to settle. If the selection changes, Armada checkpoints the idle runtime, waits for a confirmed retained stop and resumes the same conversation with the selected account and model. The first launch prompt and previously dispatched messages keep their original receipts. A reset during a turn can affect the next message.

Switches require a resumable harness and retained workspace on enrolled Modal, Boat runtime or a supported Docker host. An unavailable checkpoint, exposed application secrets or a native sandbox prevents automatic switching. No eligible step means the new message is refused, except when all choices are waiting for capacity. A scoped child never inherits the owner's list.

## Health and pinned work

Keep the last exhaustion fact `{code, resetsAt}` for the account version that produced it. Qualifying runtime evidence supplies the code and reset. A missing reset supplies no timed exclusion and must never be filled with a guessed timestamp. Late events for an older version cannot mark the current version exhausted. Ordinary transient provider 429 handling stays with the runtime. Exhaustion with a known future reset skips the account for new selection.

Admission binds the sandbox to the selected account and version. Outside ordered templates, sends and resumed work reauthorize the binding and apply admission limits to it. If it is exhausted, report the reset and keep the binding. A pool edit, provider error or exhausted account never switches a running turn. Ordinary launches and single-account templates keep their existing binding across messages.

## API budgets

In **Templates**, choose **Use accounts in order** in the editor. Set each subscription’s **Skip at % used** and optionally override the template model. Save the template, open its details, then choose **API spending limit → Set limit**. Set a separate limit in **Models → account details** for each API key. Both limits take effect independently of template publication. For example, a $50 daily key limit and a $1,000 monthly template limit stop new work on that key when either is reached. Another key may still run if only the first key hit its limit. A subscription can run even if the template's API limit is reached.

An account limit covers every use of one API account across models and templates, including direct launches. A template limit covers its API spend across all keys, revisions and sandboxes. Rotation of a credential preserves spend. Subscription usage contributes to neither limit. An owner may manage private limits. Only org admins can change shared limits. Members can see shared limits and totals.

Antigravity can use Google sign-in or a Gemini API key. The server freezes the billing method for the admitted account version. Only Gemini API key usage counts toward dollar limits. A Google subscription uses its reported quota. Antigravity does not support retained conversation switching.

The dashboard uses personal login sessions for two administrative operations. `POST /api/v1/budgets/list` accepts `org` and `scope` (`account` or `template`). `POST /api/v1/budgets/set` also takes the resource `id` and a `budget` with `capUsd` as a decimal string and a `reset` schedule. A zero cap blocks new API work. A null budget removes the limit and retains the underlying usage history.

Reset schedules use UTC. Use `{"frequency":"never"}` for all recorded history. For `once`, `daily`, `weekly` or `monthly`, supply an ISO `anchor` such as `2026-12-15T10:00:00.000Z`. Recurring schedules extend in both directions. Monthly dates clamp to the last day of short months. The server computes the current period on each read and admission. A turn completed exactly at the boundary belongs to the new period. Changing a schedule recalculates usage from the ledger. Older turns recorded only to the month count conservatively when their possible completion dates overlap the period. The summary identifies these as `approximateTurns`.

Each frozen turn quote and its ledger increment are published atomically, counting a replay once. Refuse new API work when recorded spend is at least either applicable cap. A pool may select a later eligible account. Unknown model pricing or unresolved unpriced usage in an applicable period blocks budgeted API work. Spend is estimated USD. Use the vendor's hard limit for billing enforcement.

In-flight turns may finish. The accepted overrun is their unposted cost, including turns admitted while a threshold-crossing quote is being published. Admission and quote publication must serialize their view of the account's ledger so new work sees a committed threshold crossing. The bound is the set of turns admitted before that crossing, with no fixed dollar bound.

## Examples

These examples show how pool order, admission limits and explicit placement interact.

| Scenario | Result |
| --- | --- |
| A Codex pool lists an OpenAI API key first and a ChatGPT subscription second. | Use the API key while it is eligible. Try the subscription only when the API key is unusable, for example because it is at capacity, exhausted until reset or refused by its monthly budget. The subscription must pass its own eligibility checks for the same model. |
| Morph has a two-agent limit and is running two agents ([#2069](https://github.com/The-Vibe-Company/armada/issues/2069)). | A compatible later pool member can take the launch. A launch explicitly pinned to Morph is refused before compute allocation. |
| A Morph account allows at most two agents on model X and eight on model Y. Two agents are already using model X. | A third launch requesting X tries the next pool member with the same model, or is refused if pinned to Morph. A launch requesting Y can still use Morph if its own limit and the other admission checks allow it. |
| Two Claude subscription accounts are ordered A then B. A reports exhaustion until 14:00 UTC ([#2816](https://github.com/The-Vibe-Company/armada/issues/2816)). | A new launch can use B. At 14:00 A is eligible again if its other checks pass. An ordered template can switch on its next message. Other sandboxes bound to A stay bound to A. |
| An API key is capped at $500 per month ([#2818](https://github.com/The-Vibe-Company/armada/issues/2818)). | At $500 of recorded spend, launch and send admission for that binding refuse until the next UTC month. Pool selection can advance to another eligible account. Unknown pricing on the capped account also blocks admission. |
| The personal pool is full and the org owns a compatible key. | Refuse the launch through the pool. An authorized caller can explicitly place it on the org account, subject to that account's limits. |
| A scoped child launch has an authorized binding to A, while the owner's pool now prefers B. | Evaluate A and its authorized version only. A stale or revoked binding is refused. |

## Scope

This note introduces no durable writes, awaits or leases. The policy applies to Boat, Modal and Docker launches. Ordered template handoff is tracked in [#4704](https://github.com/The-Vibe-Company/armada/issues/4704). Provider allocation, admission transaction crash points and competing reservations belong to [#2814](https://github.com/The-Vibe-Company/armada/issues/2814). Pool storage and UI, health ingestion, the spend ledger and budget enforcement are implementation tickets under [#2835](https://github.com/The-Vibe-Company/armada/issues/2835).

Full subscription allowance tracking ([#873](https://github.com/The-Vibe-Company/armada/issues/873), [#877](https://github.com/The-Vibe-Company/armada/issues/877)), send-time failover outside ordered templates and runtime retry changes are outside this design.

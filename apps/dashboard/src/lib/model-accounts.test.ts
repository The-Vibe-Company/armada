import { describe, expect, test } from "bun:test";
import { MODEL_CATALOG } from "@armada/core";
import producer from "../../test/fixtures/model-usage-v3.json";
import { createAccountControl } from "./account-control.ts";
import { ControlError } from "./control.ts";
import { readAccountUsage } from "./data/model-accounts.ts";
import { initialLaunchSelection, launchPickerGroups } from "./launch-picker.ts";
import {
  ACCOUNT_KINDS,
  type AccountUsage,
  accountCardQuota,
  accountHasSubscriptionQuota,
  accountLimitControls,
  accountLowQuotaWindow,
  accountState,
  accountsFor,
  accountsFromList,
  checkAccountChoice,
  checkDefaultChoice,
  compactResetTime,
  KIND_INFO,
  launchAccounts,
  launchDefault,
  type ModelAccount,
  missingPlanModels,
  modelAccountFailure,
  monthlyApiSpendLabel,
  orderAccounts,
  PASTE_SIGN_IN,
  parseAccount,
  parseAccountAgentLimit,
  parseUsage,
  usageView,
  visibilityChangeFailure,
} from "./model-accounts.ts";
import { zaiAccountValue } from "./model-connection-input.ts";
import { modelsPageModel } from "./models-page.ts";

const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function account(n: number, fields: Partial<ModelAccount> = {}) {
  return {
    id: uuid(n),
    scope: "user",
    kind: "claude_oauth",
    name: `Account ${n}`,
    isDefault: false,
    status: "active",
    expiresAt: null,
    updatedAt: "2026-11-08T10:00:00.000Z",
    version: 1,
    ...fields,
  } satisfies ModelAccount;
}

describe("the account a launch bills", () => {
  test.each([
    [
      "the personal default wins over the org's",
      [account(1), account(2, { isDefault: true }), account(3, { scope: "org", isDefault: true })],
      { state: "resolved", id: 2, why: "personal-default" },
    ],
    [
      "a single personal account needs no default",
      [account(1), account(3, { scope: "org", isDefault: true })],
      { state: "resolved", id: 1, why: "personal-only" },
    ],
    [
      "two personal accounts and no default ask, even with an org default",
      [account(1), account(2), account(3, { scope: "org", isDefault: true })],
      { state: "ambiguous" },
    ],
    [
      "no personal account falls to the org's only one",
      [account(3, { scope: "org" })],
      { state: "resolved", id: 3, why: "org-only" },
    ],
    [
      "an expired default is named, never skipped for another",
      [account(1, { isDefault: true, expiresAt: "2026-11-01T00:00:00.000Z" }), account(2)],
      { state: "unusable", id: 1 },
    ],
    [
      "another agent's accounts do not count",
      [account(1, { kind: "codex_auth", isDefault: true }), account(2, { kind: "openai" })],
      { state: "none" },
    ],
  ] as const)("%s", (_name, accounts, expected) => {
    const resolved = launchDefault(accounts, "claude", NOW);
    expect(resolved.state).toBe(expected.state);
    if ("id" in expected && "account" in resolved) expect(resolved.account.id).toBe(uuid(expected.id));
    if ("why" in expected && resolved.state === "resolved") expect(resolved.why).toBe(expected.why);
  });
});

describe("the account a launch request bills, as the server action checks it", () => {
  const ready = (...accounts: ModelAccount[]) => ({ state: "ready", orgId: "org", orgName: "Acme", accounts }) as const;
  const work = account(1, { name: "Work" });
  const other = account(2, { kind: "codex_auth", name: "Codex" });

  test.each([
    ["a listed, usable account", ready(work, other), "claude", work.id, { ok: true, id: work.id }],
    [
      "a server older than named accounts sends none",
      { state: "legacy" } as const,
      "claude",
      "",
      { ok: true, id: undefined },
    ],
    ["an agent with no account sends none", ready(other), "claude", "", { ok: true, id: undefined }],
    ["a blank choice", ready(work), "claude", "", { ok: false, error: "Choose which account the agent runs on." }],
    ["another agent's account", ready(work, other), "claude", other.id, { ok: false }],
    ["an id that is not listed (another org's)", ready(work), "claude", uuid(99), { ok: false }],
    ["any id when the agent has no account", ready(other), "claude", uuid(99), { ok: false }],
    [
      "an expired account",
      ready(account(3, { name: "Old", expiresAt: "2026-11-01T00:00:00.000Z" })),
      "claude",
      uuid(3),
      { ok: false, error: "Old is expired. Replace its token or choose another." },
    ],
    ["a revoked account", ready(account(4, { status: "revoked" })), "claude", uuid(4), { ok: false }],
    [
      "a Morph account whose models could not be loaded",
      ready(account(5, { kind: "morph" })),
      "codex",
      uuid(5),
      { ok: false, error: "Morph models could not be loaded. Reload and try again." },
    ],
    ["a malformed id", ready(work), "claude", "not-a-uuid", { ok: false, error: "That request is not valid." }],
    [
      "an unreadable list",
      { state: "error", message: "HTTP 503: credential_version unavailable" } as const,
      "claude",
      work.id,
      { ok: false, error: "Model accounts could not be loaded. Reload Models and try again." },
    ],
    ["no Armada server", { state: "not-configured" } as const, "claude", "", { ok: false }],
  ] as const)("%s", (_name, list, harness, requested, expected) => {
    expect(checkAccountChoice(list, harness, requested, NOW)).toMatchObject(expected);
  });
});

describe("an account that may become the default", () => {
  const accounts = [
    account(1, { name: "Work" }),
    account(2, { name: "Old", status: "revoked" }),
    account(3, { name: "Lapsed", expiresAt: "2026-11-09T11:00:00.000Z" }),
  ];
  test.each([
    ["a usable account", 1, { ok: true }],
    [
      "a revoked account",
      2,
      { ok: false, error: "Old cannot run now (revoked). Reconnect it before making it the default." },
    ],
    [
      "an expired account",
      3,
      { ok: false, error: "Lapsed cannot run now (expired). Reconnect it before making it the default." },
    ],
    ["an account no longer listed", 9, { ok: false, error: "That account no longer exists. Reload the page." }],
  ] as const)("%s", (_name, n, expected) => {
    expect(checkDefaultChoice(accounts, uuid(n), NOW)).toEqual(expected);
  });
});

describe("creds/list as accounts", () => {
  const row = (n: number, extra: Record<string, unknown> = {}) => ({
    id: uuid(n),
    kind: "claude_oauth",
    name: `Account ${n}`,
    isDefault: false,
    status: "active",
    expiresAt: null,
    updatedAt: "2026-11-08T10:00:00.000Z",
    version: 1,
    ...extra,
  });

  test("scope is where a row sits; another org, hosting singletons and stray fields are left out", () => {
    const { accounts, legacy } = accountsFromList(
      {
        user: [
          row(1, {
            scope: "org",
            value_enc: "\\x0102",
            modelLimits: { "morph-kimik3": 2 },
            modelCounts: { "morph-kimik3": { runningAgents: 1, waitingAgents: 3 } },
          }),
        ],
        orgs: [
          { id: uuid(10), credentials: [row(2), { kind: "boat", createdAt: null }] },
          { id: uuid(11), credentials: [row(3)] },
        ],
      },
      uuid(10),
    );
    expect(accounts.map((item) => [item.id, item.scope])).toEqual([
      [uuid(1), "user"],
      [uuid(2), "org"],
    ]);
    expect(accounts[0]?.modelLimits).toEqual({ "morph-kimik3": 2 });
    expect(accounts[0]?.modelCounts).toEqual({ "morph-kimik3": { runningAgents: 1, waitingAgents: 3 } });
    expect(Object.keys(accounts[0] ?? {})).not.toContain("value_enc");
    expect(legacy).toBe(false);
  });

  test("preserves the exact monthly API subtotal on personal and organization accounts", () => {
    const monthlySpend = { periodStart: "2026-11-01", usd: "312.00000000000000001", unpricedTurns: 2 };
    const { accounts } = accountsFromList(
      {
        user: [row(1, { kind: "openai", monthlySpend })],
        orgs: [{ id: uuid(10), credentials: [row(2, { kind: "anthropic", monthlySpend })] }],
      },
      uuid(10),
    );
    expect(accounts.map((account) => account.monthlySpend)).toEqual([monthlySpend, monthlySpend]);
  });

  test.each([
    ["openai", undefined, "API: — USD this month"],
    ["anthropic", { usd: "0", unpricedTurns: 0 }, "API: 0 USD this month"],
    ["opencode", { usd: "0", unpricedTurns: 1 }, "API: — USD this month (1 unpriced turn)"],
    [
      "openai",
      { usd: "312.00000000000000001", unpricedTurns: 2 },
      "API: 312.00000000000000001 USD this month (2 unpriced turns)",
    ],
    ["openai", { usd: 312, unpricedTurns: 0 }, "API: — USD this month"],
    ["codex_auth", undefined, null],
    ["morph", undefined, null],
  ] as const)("renders monthly ledger data for %s with %j", (kind, spend, label) => {
    const monthlySpend = spend && { periodStart: "2026-11-01", ...spend };
    const { accounts } = accountsFromList({ user: [row(1, { kind, monthlySpend })] }, uuid(10));
    expect(accounts.map(monthlyApiSpendLabel)).toEqual([label]);
  });

  test("model rows without ids are a server older than named accounts, not an empty list", () => {
    expect(accountsFromList({ user: [{ kind: "claude_oauth", createdAt: "2026-11-01" }], orgs: [] }, uuid(10))).toEqual(
      {
        accounts: [],
        legacy: true,
      },
    );
  });

  test("parses canMakePrivate only when boolean", () => {
    const { accounts } = accountsFromList(
      {
        user: [row(1)],
        orgs: [
          {
            id: uuid(10),
            credentials: [
              row(2, { canMakePrivate: true }),
              row(3, { canMakePrivate: false }),
              row(4, { canMakePrivate: "yes" }),
            ],
          },
        ],
      },
      uuid(10),
    );
    expect(accounts.map((item) => [item.id, item.canMakePrivate])).toEqual([
      [uuid(1), undefined],
      [uuid(2), true],
      [uuid(3), false],
      [uuid(4), undefined],
    ]);
  });
});

describe("usage", () => {
  const report = (fields: Partial<AccountUsage> = {}) =>
    ({
      accountId: uuid(1),
      version: 1,
      status: "fresh",
      observedAt: "2026-11-09T11:58:00.000Z",
      windows: [{ id: "five_hour", label: "Five hour", usedPercent: 40, resetsAt: "2026-11-09T14:00:00.000Z" }],
      extraUsage: null,
      credits: [],
      hiddenWindows: 0,
      hiddenCredits: 0,
      ...fields,
    }) as AccountUsage;

  test.each([
    ["a server that does not report usage", null, "unknown"],
    ["a failed read", report({ status: "error", windows: [] }), "error"],
    ["an account that reports no allowance", report({ status: "unavailable", windows: [] }), "unavailable"],
    ["a current report", report(), "fresh"],
    ["a report the server marks stale", report({ status: "stale" }), "stale"],
    ["a report from before the token was replaced", report({ version: 0 }), "stale"],
    [
      "reported spend with no rolling windows",
      report({ windows: [], extraUsage: { used: 12.5, limit: null, currency: "EUR" } }),
      "fresh",
    ],
    ["a fresh read with neither windows nor spend", report({ windows: [] }), "unavailable"],
  ] as const)("%s reads as %s", (_name, usage, kind) => {
    const view = usageView(usage, { version: 1 });
    expect(view.kind).toBe(kind);
    expect("windows" in view).toBe(kind === "fresh" || kind === "stale");
  });

  test("extra usage is minor units in the reported currency, shown only when enabled with a currency", () => {
    const base = { accountId: uuid(1), version: 1, status: "fresh", observedAt: null, windows: [] };
    const extra = (fields: object) => parseUsage({ ...base, extraUsage: fields })?.extraUsage;
    expect(extra({ enabled: true, currency: "USD", usedMinor: 450, limitMinor: 2000 })).toEqual({
      used: 4.5,
      limit: 20,
      currency: "USD",
    });
    expect(extra({ enabled: true, currency: "JPY", usedMinor: 450, limitMinor: null })).toEqual({
      used: 450,
      limit: null,
      currency: "JPY",
    });
    expect(
      extra({ enabled: true, currency: "HUF", usedMinor: 45000, limitMinor: null, used: 450, limit: null }),
    ).toEqual({ used: 450, limit: null, currency: "HUF" });
    expect(
      extra({ enabled: true, currency: "HUF", usedMinor: 45000, limitMinor: null, used: null, limit: null }),
    ).toBeNull();
    expect(extra({ enabled: false, currency: "USD", usedMinor: 450, limitMinor: 2000 })).toBeNull();
    expect(extra({ enabled: true, currency: null, usedMinor: 450, limitMinor: 2000 })).toBeNull();
  });

  test("#624 windows: a null reading is kept as unavailable, unreadable siblings are counted, never all dropped", () => {
    const report = { accountId: uuid(1), version: 1, status: "fresh", observedAt: "2026-11-09T11:58:00.000Z" };
    const parsed = parseUsage({
      ...report,
      windows: [
        { kind: "five_hour", usedPercent: 40, resetsAt: "2026-11-09T14:00:00.000Z", severity: "normal" },
        { kind: "seven_day", usedPercent: 12, resetsAt: null, model: "opus" },
        { kind: "seven_day", usedPercent: null, resetsAt: null, model: "sonnet" },
        { kind: "monthly", utilization: 0.4 },
      ],
    });
    expect(parsed?.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ["Five hour", 40],
      ["Seven day (opus)", 12],
      ["Seven day (sonnet)", null],
    ]);
    expect(parsed?.hiddenWindows).toBe(1);
    const view = parsed && usageView(parsed, { version: 1 });
    expect(view?.kind).toBe("fresh");
    const repeated = parseUsage({
      ...report,
      windows: [
        { kind: "five_hour", usedPercent: 10, resetsAt: null, group: "team" },
        { kind: "five_hour", usedPercent: 20, resetsAt: null, group: "team" },
      ],
    });
    expect(repeated?.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ["Five hour (team)", 10],
      ["Five hour (team)", 20],
    ]);
    expect(new Set(repeated?.windows.map((window) => window.id)).size).toBe(2);
    expect(repeated?.hiddenWindows).toBe(0);
    const v1 = parseUsage({
      ...report,
      windows: [{ id: "five_hour", label: "5-hour limit", kind: "five_hour", usedPercent: 30, resetsAt: null }],
    });
    expect(v1?.windows.map((window) => [window.id, window.label])).toEqual([["five_hour", "5-hour limit"]]);
    expect(parseUsage({ ...report, windows: [{ kind: "monthly", utilization: 0.4 }] })).toBeNull();
  });

  test("a server that does not offer usage is null; a failure for the account itself is an error", async () => {
    const answer = (status: number, message: string, code?: string) =>
      createAccountControl({
        serverUrl: "https://armada.test/mcp",
        token: "session",
        fetch: (async () => Response.json({ error: { code, message } }, { status })) as unknown as typeof fetch,
      });
    expect(await answer(404, "Unknown route.", "unknown_route").usage(uuid(1))).toBeNull();
    const unreadable = createAccountControl({
      serverUrl: "https://armada.test/mcp",
      token: "session",
      fetch: (async () =>
        Response.json({
          usage: { accountId: uuid(1), version: 1, status: "fresh", observedAt: null, windows: [{ utilization: 0.4 }] },
        })) as unknown as typeof fetch,
    });
    expect(usageView(await unreadable.usage(uuid(1)), { version: 1 }).kind).toBe("unreadable");
    await expect(answer(404, "No such account.").usage(uuid(1))).rejects.toThrow("No such account.");
  });
});

describe("#624 v3 native credits and meters, as the producer reports them", () => {
  type Case = Exclude<keyof typeof producer, "$comment">;
  const read = (name: Case) => {
    const usage = parseUsage(producer[name].usage);
    const view = usageView(usage, { version: 1 });
    if (!("credits" in view)) throw new Error(`${name} reads as ${view.kind}`);
    return view;
  };

  test.each([
    ["creditOnlyZero", { hasCredits: false, unlimited: false, balance: "0" }],
    ["creditOnlyDecimal", { hasCredits: true, unlimited: false, balance: "9007199254740993.0012300" }],
    ["creditOnlyUnlimited", { hasCredits: false, unlimited: true, balance: null }],
  ] as const)("a %s reading is a reading on its own, kept exactly as the provider sent it", (name, credits) => {
    const view = read(name);
    expect(view.kind).toBe("fresh");
    expect(view.credits).toEqual([
      { key: "summary", sourceId: "codex", label: "codex", ...credits, observedAt: "2026-11-09T12:00:16.000Z" },
    ]);
    expect(view.windows).toEqual([]);
    expect(view.extra).toBeNull();
  });

  test("every meter is shown once; a meter's own view that differs from the summary is shown and named as such", () => {
    const view = read("meters");
    expect(
      view.windows.map((window) => [window.label, window.sourceId, window.usedPercent, window.durationMins]),
    ).toEqual([
      ["Primary", "codex", 25, 300],
      ["Secondary", "codex", 50, 10080],
      ["Review · primary", "review", 42, null],
      ["Review · secondary", "review", 7, null],
      ["codex · Primary (meter view)", "codex", 26, 300],
    ]);
    expect(new Set(view.windows.map((window) => window.id)).size).toBe(view.windows.length);
    expect(view.credits.map((meter) => [meter.label, meter.sourceId, meter.balance, meter.unlimited])).toEqual([
      ["codex", "codex", "0", false],
      ["codex (meter view)", "codex", "1.200", false],
      ["Review", "review", "12.3400", false],
      ["extra", "extra", null, true],
    ]);
  });

  test("a sparse update keeps older parts with their own read time, and the report reads as last known", () => {
    const view = read("sparseStale");
    expect(view.kind).toBe("stale");
    expect(view.observedAt).toBe("2026-11-09T12:01:33.000Z");
    expect(view.windows.map((window) => [window.sourceId, window.usedPercent, window.observedAt])).toEqual([
      ["codex", 31, "2026-11-09T12:01:33.000Z"],
      ["review", 42, "2026-11-09T12:00:16.000Z"],
    ]);
    expect(view.credits.map((meter) => [meter.sourceId, meter.balance, meter.observedAt])).toEqual([
      ["codex", "0.000", "2026-11-09T12:00:16.000Z"],
      ["review", "12.3400", "2026-11-09T12:00:16.000Z"],
    ]);
  });

  test("malformed credits are left out rather than read as zero, and a shape it cannot read is counted", () => {
    expect(usageView(parseUsage(producer.malformedCredits.usage), { version: 1 }).kind).toBe("unavailable");
    const { usage } = producer.creditOnlyZero;
    const numeric = parseUsage({
      ...usage,
      credits: { hasCredits: true, unlimited: false, balance: 12.5 },
      buckets: [],
    });
    expect(numeric?.credits).toEqual([]);
    expect(numeric?.hiddenCredits).toBe(1);
  });
});

describe("the Harness list (#805)", () => {
  test("a row says Ready, or why it cannot run in plain words", () => {
    expect(accountState(account(1), NOW)).toEqual({ label: "Ready", tone: "ok", needsAction: false });
    expect(accountState(account(2, { expiresAt: "2026-11-01T00:00:00.000Z" }), NOW)).toEqual({
      label: "Expired",
      tone: "error",
      needsAction: true,
    });
    expect(accountState(account(3, { status: "revoked" }), NOW).label).toBe("Revoked");
    expect(accountState(account(4, { status: "unknown" }), NOW)).toMatchObject({ tone: "warn", needsAction: true });
  });

  test("needs action first, then the default, then yours before the org's, then by name", () => {
    const list = [
      account(1, { name: "Zed", scope: "org" }),
      account(2, { name: "Beta" }),
      account(3, { name: "Alpha", scope: "org", isDefault: true }),
      account(4, { name: "Old", status: "revoked" }),
      account(5, { name: "Aaron", scope: "org" }),
    ];
    expect(orderAccounts(list, NOW).map((item) => item.name)).toEqual(["Old", "Alpha", "Beta", "Aaron", "Zed"]);
  });
});

test("every subscription pasted by hand names the exact local command to run", () => {
  const subscriptions = ACCOUNT_KINDS.filter((kind) => KIND_INFO[kind].billing === "subscription");
  const cliSubscriptions = subscriptions.filter((kind) => kind !== "zai");
  expect(cliSubscriptions.map((kind) => PASTE_SIGN_IN[kind]?.command)).toEqual([
    "claude setup-token",
    "codex login && cat ~/.codex/auth.json",
  ]);
  expect(PASTE_SIGN_IN.zai).toBeUndefined();
  expect(ACCOUNT_KINDS.filter((kind) => PASTE_SIGN_IN[kind] && !subscriptions.includes(kind))).toEqual([]);
});

test("a shared Morph account is selectable for all three supported harnesses", () => {
  const morph = account(1, { kind: "morph" });
  expect(accountsFor([morph], "claude")).toEqual([morph]);
  expect(accountsFor([morph], "codex")).toEqual([morph]);
  expect(accountsFor([morph], "opencode")).toEqual([morph]);
  expect(KIND_INFO.morph.harnessLabel).toBe("Claude Code and Codex and OpenCode");
});

test("account action errors retain conflict/access recovery without upstream diagnostics", () => {
  expect(modelAccountFailure(409)).toContain("changed elsewhere");
  expect(modelAccountFailure(undefined, "conflict")).toContain("changed elsewhere");
  expect(modelAccountFailure(401)).toContain("Sign in again");
  expect(modelAccountFailure(403)).toContain("permission");
  expect(modelAccountFailure(404)).toContain("Reload Models");
  for (const status of [undefined, 502, 503]) expect(modelAccountFailure(status)).toContain("could not be confirmed");
});

test("launch account observation keeps unknown distinct from ready and legacy without echoing diagnostics", () => {
  const result = launchAccounts(
    { state: "error", message: "HTTP 503: credential_version account_id digest sha256:example" },
    0,
  );
  expect(result).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Reload Models") });
  expect(JSON.stringify(result)).not.toMatch(/HTTP|credential_version|account_id|sha256/);
  expect(launchAccounts({ state: "legacy" }, 0)).toEqual({ state: "legacy" });
  expect(launchAccounts({ state: "no-org" }, 0)).toMatchObject({
    state: "unavailable",
    reason: expect.stringContaining("join an organization"),
  });
});

test("an agent limit must fit the database integer before an account can be saved", () => {
  expect(parseAccountAgentLimit("")).toBeNull();
  expect(parseAccountAgentLimit("2147483647")).toBe(2_147_483_647);
  expect(parseAccountAgentLimit("2147483648")).toBeUndefined();
});

test("visibilityChangeFailure preserves actionable server conflict, access and not-found messages", () => {
  expect(
    visibilityChangeFailure(
      new ControlError("Another member has an active sandbox using this account.", 409, "conflict"),
    ),
  ).toBe("Another member has an active sandbox using this account.");
  expect(
    visibilityChangeFailure(new ControlError("Only the account creator can make it personal.", 403, "forbidden")),
  ).toBe("Only the account creator can make it personal.");
  expect(visibilityChangeFailure(new ControlError("Account not found.", 404, "not_found"))).toBe("Account not found.");
  expect(visibilityChangeFailure(new ControlError("Unknown route.", 404, "unknown_route"))).toContain(
    "does not support changing account visibility",
  );
  expect(visibilityChangeFailure(new ControlError("   ", 409, "conflict"))).toContain("changed elsewhere");
  expect(visibilityChangeFailure(new ControlError("upstream 502 traceback", 502))).toContain("could not be confirmed");
  expect(visibilityChangeFailure(new ControlError("bad session", 401))).toContain("Sign in again");
});

test("setVisibility sends visibility payload and applies response scope", async () => {
  let seenPath = "";
  let seenBody: unknown;
  const control = createAccountControl({
    serverUrl: "https://armada.test/mcp",
    token: "session",
    fetch: (async (url: URL, init?: RequestInit) => {
      seenPath = url.pathname;
      seenBody = JSON.parse(String(init?.body));
      return Response.json({
        account: {
          id: uuid(1),
          kind: "openai",
          name: "Shared key",
          isDefault: false,
          status: "active",
          expiresAt: null,
          updatedAt: "2026-11-09T12:00:00.000Z",
          version: 1,
          canMakePrivate: true,
        },
        scope: "org",
        orgId: uuid(10),
      });
    }) as unknown as typeof fetch,
  });
  const saved = await control.setVisibility({ id: uuid(1), visibility: "org", org: uuid(10) });
  expect(seenPath).toBe("/api/v1/creds/accounts/visibility");
  expect(seenBody).toEqual({ id: uuid(1), visibility: "org", org: uuid(10) });
  expect(saved.scope).toBe("org");
  expect(saved.canMakePrivate).toBe(true);
});

describe("persisted quota on creds/list and /harness card helpers", () => {
  const obs = "2026-11-09T11:59:30.000Z";
  const baseRow = (n: number, extra: Record<string, unknown> = {}) => ({
    id: uuid(n),
    scope: "user",
    kind: "claude_oauth",
    name: `Account ${n}`,
    isDefault: false,
    status: "active",
    expiresAt: null,
    updatedAt: "2026-11-08T10:00:00.000Z",
    version: 3,
    ...extra,
  });
  const win = (
    id: string,
    label: string,
    kind: string,
    usedPercent: number | null,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    label,
    kind,
    usedPercent,
    resetsAt: null,
    ...extra,
  });

  test("parseAccount parses Claude, Codex, and Antigravity quota snapshots and drops malformed or stray fields", () => {
    const claude = parseAccount(
      baseRow(1, {
        quota: {
          source: "claude_rate_limit",
          observedAt: obs,
          token: "should-never-survive",
          windows: [
            win("five_hour", "5h limit", "five_hour", 48, {
              windowDurationMins: 300,
              resetsAt: "2026-11-09T14:00:00.000Z",
              observedAt: obs,
              rawSecret: "drop-me",
            }),
            win("seven_day", "7d limit", "seven_day", 72, {
              windowDurationMins: 10080,
              resetsAt: "2026-11-16T00:00:00.000Z",
              observedAt: obs,
            }),
          ],
          extraUsage: { enabled: true, currency: "USD", usedMinor: 450, limitMinor: 2000, used: 4.5, limit: 20 },
        },
      }),
    );
    expect(claude?.quota).toMatchObject({
      accountId: uuid(1),
      version: 3,
      status: "fresh",
      observedAt: obs,
      extraUsage: { used: 4.5, limit: 20, currency: "USD" },
    });
    expect(claude?.quota?.windows.map((w) => [w.id, w.label, w.usedPercent, w.durationMins])).toEqual([
      ["five_hour", "5h limit", 48, 300],
      ["seven_day", "7d limit", 72, 10080],
    ]);
    expect(Object.keys(claude?.quota ?? {})).not.toContain("token");
    expect(Object.keys(claude?.quota?.windows[0] ?? {})).not.toContain("rawSecret");

    const { accountId: _id, version: _v, status: _s, ...codexFields } = producer.meters.usage;
    const codex = parseAccount(
      baseRow(2, { kind: "codex_auth", quota: { source: "codex_rate_limits", ...codexFields } }),
    );
    expect(codex?.quota?.windows.length).toBe(5);
    expect(codex?.quota?.credits.map((c) => [c.sourceId, c.balance])).toEqual([
      ["codex", "0"],
      ["codex", "1.200"],
      ["review", "12.3400"],
      ["extra", null],
    ]);

    const antigravity = parseAccount(
      baseRow(3, {
        kind: "antigravity",
        quota: {
          source: "antigravity_quota",
          observedAt: obs,
          windows: [
            win("gemini-2.5-pro", "Gemini 2.5 Pro", "model_quota", 84, { model: "gemini-2.5-pro", observedAt: obs }),
            win("gemini-2.5-flash", "Gemini 2.5 Flash", "model_quota", 95, {
              model: "gemini-2.5-flash",
              observedAt: obs,
            }),
          ],
        },
      }),
    );
    expect(antigravity?.quota?.windows.map((w) => [w.id, w.label, w.usedPercent])).toEqual([
      ["gemini-2.5-pro", "Gemini 2.5 Pro", 84],
      ["gemini-2.5-flash", "Gemini 2.5 Flash", 95],
    ]);

    for (const bad of [
      "bad",
      { observedAt: "not-a-date", windows: [] },
      { observedAt: obs, windows: "not-an-array" },
      { observedAt: obs, windows: [{ kind: "five_hour", usedPercent: "bad" }] },
      { observedAt: obs, windows: [] },
    ]) {
      expect(parseAccount(baseRow(4, { quota: bad }))?.quota).toBeUndefined();
    }
  });

  test("accountCardQuota selects up to 2 primary windows, computes tones and staleness, and handles inactive/empty", () => {
    const boundary = new Date(NOW - 60_000).toISOString();
    const quota = parseAccount(
      baseRow(1, {
        kind: "antigravity",
        version: 1,
        quota: {
          source: "antigravity_quota",
          observedAt: boundary,
          windows: [
            win("m1", "Model A", "model_quota", 69.9, { resetsAt: "2026-11-09T14:00:00.000Z" }),
            win("m2", "Model B", "model_quota", 70, { resetsAt: "2026-11-09T15:00:00.000Z" }),
            win("m3", "Model C", "model_quota", 90, { resetsAt: "2026-11-09T13:00:00.000Z" }),
          ],
        },
      }),
    )!;
    const card = accountCardQuota(quota, null, NOW);
    expect(card?.stale).toBe(false);
    expect(card?.observedAt).toBe(boundary);
    expect(card?.windows).toEqual([
      {
        id: "m3",
        label: "Model C",
        usedPercent: 90,
        leftPercent: 10,
        resetsAt: "2026-11-09T13:00:00.000Z",
        tone: "danger",
      },
      {
        id: "m2",
        label: "Model B",
        usedPercent: 70,
        leftPercent: 30,
        resetsAt: "2026-11-09T15:00:00.000Z",
        tone: "warn",
      },
    ]);
    expect(accountCardQuota(quota, null, NOW + 1)?.stale).toBe(true);
    expect(accountCardQuota({ ...quota, status: "revoked" }, null, NOW)).toBeNull();
    expect(accountCardQuota(account(2), null, NOW)).toBeNull();

    const claude = parseAccount(
      baseRow(5, {
        version: 1,
        quota: {
          source: "claude_rate_limit",
          observedAt: new Date(NOW - 10_000).toISOString(),
          windows: [
            win("seven_day_sonnet", "7d · Sonnet", "seven_day_sonnet", 99),
            win("seven_day", "7d limit", "seven_day", 89),
            win("five_hour", "5h limit", "five_hour", 40, { resetsAt: "2026-11-09T14:00:00.000Z" }),
          ],
        },
      }),
    )!;
    expect(accountCardQuota(claude, null, NOW)?.windows.map((w) => [w.id, w.tone])).toEqual([
      ["five_hour", "normal"],
      ["seven_day", "warn"],
    ]);
    const codexDurations = parseAccount(
      baseRow(7, {
        kind: "codex_auth",
        version: 1,
        quota: {
          source: "codex_rate_limits",
          observedAt: new Date(NOW - 10_000).toISOString(),
          windows: [
            win("primary", "primary", "primary", 13, { windowDurationMins: 10080 }),
            win("secondary", "secondary", "secondary", 22, { windowDurationMins: 300 }),
          ],
        },
      }),
    )!;
    expect(accountCardQuota(codexDurations, null, NOW)?.windows.map((w) => [w.id, w.label])).toEqual([
      ["primary", "7d limit"],
      ["secondary", "5h limit"],
    ]);
    expect(usageView(claude.quota ?? null, { version: 1 }, NOW).kind).toBe("fresh");
    expect(usageView(claude.quota ?? null, { version: 1 }, NOW + 50_001).kind).toBe("stale");
  });

  test("accountHasSubscriptionQuota and compactResetTime cover subscription, Antigravity OAuth, and API keys", () => {
    const agWithQuota = parseAccount(
      baseRow(6, {
        kind: "antigravity",
        quota: { source: "antigravity_quota", observedAt: obs, windows: [win("gemini", "Gemini", "model_quota", 20)] },
      }),
    )!;
    expect(accountHasSubscriptionQuota(account(1, { kind: "claude_oauth" }), null)).toBe(true);
    expect(accountHasSubscriptionQuota(account(2, { kind: "codex_auth" }), null)).toBe(true);
    expect(accountHasSubscriptionQuota(agWithQuota, null)).toBe(true);
    expect(accountHasSubscriptionQuota(account(3, { kind: "antigravity" }), agWithQuota.quota)).toBe(true);
    expect(accountHasSubscriptionQuota(account(4, { kind: "antigravity" }), null)).toBe(false);
    expect(accountHasSubscriptionQuota(account(5, { kind: "openai" }), null)).toBe(false);
    expect(accountHasSubscriptionQuota({ ...agWithQuota, status: "revoked" }, null)).toBe(false);

    expect(compactResetTime("2026-11-09T14:00:00.000Z", NOW)).toBe("resets 2h");
    expect(compactResetTime("2026-11-09T12:25:00.000Z", NOW)).toBe("resets 25m");
    expect(compactResetTime("2026-11-12T12:00:00.000Z", NOW)).toBe("resets 3d");
    expect(compactResetTime("2026-11-09T11:59:00.000Z", NOW)).toBeNull();
    expect(compactResetTime(null, NOW)).toBeNull();
  });

  test("accountLowQuotaWindow flags active non-expired primary windows at or above 90% used", () => {
    const future = "2026-11-09T15:00:00.000Z";
    const past = "2026-11-09T11:00:00.000Z";
    const healthy = parseAccount(
      baseRow(10, {
        kind: "codex_auth",
        version: 2,
        quota: {
          source: "codex_rate_limits",
          observedAt: obs,
          windows: [win("primary", "primary", "primary", 89.9, { windowDurationMins: 300, resetsAt: future })],
        },
      }),
    )!;
    expect(accountLowQuotaWindow(healthy, NOW)).toBeNull();

    const low = parseAccount(
      baseRow(11, {
        kind: "codex_auth",
        version: 2,
        quota: {
          source: "codex_rate_limits",
          observedAt: obs,
          windows: [
            win("primary", "primary", "primary", 92.5, { windowDurationMins: 300, resetsAt: future }),
            win("secondary", "secondary", "secondary", 96, { windowDurationMins: 10080, resetsAt: future }),
          ],
        },
      }),
    )!;
    expect(accountLowQuotaWindow(low, NOW)).toEqual({
      id: "secondary",
      label: "7d limit",
      usedPercent: 96,
      leftPercent: 4,
      resetsAt: future,
    });
    expect(accountLowQuotaWindow({ ...low, status: "revoked" }, NOW)).toBeNull();
    expect(accountLowQuotaWindow({ ...low, version: 3 }, NOW)).toBeNull();

    const expired = parseAccount(
      baseRow(12, {
        kind: "claude_oauth",
        version: 2,
        quota: {
          source: "claude_rate_limit",
          observedAt: obs,
          windows: [win("five_hour", "5h limit", "five_hour", 98, { windowDurationMins: 300, resetsAt: past })],
        },
      }),
    )!;
    expect(accountLowQuotaWindow(expired, NOW)).toBeNull();
  });

  test("Z.ai Coding Plan accounts expose subscription quota, plan models, form parsing, and usage fallback", async () => {
    expect(KIND_INFO.zai).toMatchObject({
      label: "Z.ai Coding Plan",
      billing: "subscription",
      valueLabel: "Coding Plan API key",
      harnessLabel: "Claude Code and OpenCode",
    });
    expect(KIND_INFO.zai.hint).toContain("API Keys");
    expect(KIND_INFO.zai.hint).toContain("Coding Plan");

    const bareZai = account(20, { kind: "zai", name: "Z.ai Work" });
    expect(accountHasSubscriptionQuota(bareZai, null)).toBe(true);
    expect(accountHasSubscriptionQuota({ ...bareZai, status: "revoked" }, null)).toBe(false);
    expect(monthlyApiSpendLabel(bareZai)).toBeNull();
    expect(missingPlanModels(bareZai)).toContain("Z.ai Coding Plan models");
    expect(modelsPageModel(bareZai, "claude")).toBe("Model list unavailable");
    expect(
      checkAccountChoice(
        { state: "ready", orgId: "org", orgName: "Acme", accounts: [bareZai] },
        "claude",
        bareZai.id,
        NOW,
      ),
    ).toEqual({ ok: false, error: "Z.ai Coding Plan models could not be loaded. Reload and try again." });

    const configuredZai = {
      ...bareZai,
      models: ["glm-5", "glm-4.7"].map((model) => ({ model, input: null, output: null })),
    };
    expect(missingPlanModels(configuredZai)).toBeNull();
    expect(modelsPageModel(configuredZai, "opencode")).toBe("glm-5");
    expect(accountsFor([configuredZai], "claude")).toEqual([configuredZai]);
    expect(accountsFor([configuredZai], "opencode")).toEqual([configuredZai]);
    expect(accountsFor([configuredZai], "codex")).toEqual([]);
    const [group] = launchPickerGroups([configuredZai], MODEL_CATALOG, "opencode", NOW);
    expect(group?.reason).toBeNull();
    expect(group?.options.map((item) => [item.id, item.harness])).toEqual([
      ["glm-5", "opencode"],
      ["glm-4.7", "opencode"],
    ]);
    expect(
      initialLaunchSelection(
        { state: "ready", accounts: [bareZai], now: NOW, orgName: "Acme" },
        MODEL_CATALOG,
        "claude",
      ),
    ).toEqual({ credentialId: bareZai.id, model: "" });
    expect(
      initialLaunchSelection(
        { state: "ready", accounts: [configuredZai], now: NOW, orgName: "Acme" },
        MODEL_CATALOG,
        "claude",
      ),
    ).toEqual({ credentialId: configuredZai.id, model: "glm-5" });

    const form = new FormData();
    form.set("value", "fixture_zai_key");
    form.set("zaiModels", "glm-5\nglm-4.7\nglm-5");
    expect(zaiAccountValue(form)).toEqual({
      ok: true,
      value: JSON.stringify({ apiKey: "fixture_zai_key", models: ["glm-5", "glm-4.7"] }),
    });
    const replaceOnly = new FormData();
    replaceOnly.set("value", "fixture_zai_key");
    expect(zaiAccountValue(replaceOnly, { replacing: true })).toEqual({ ok: true, value: "fixture_zai_key" });
    expect(zaiAccountValue(replaceOnly).ok).toBe(false);

    const zaiWithQuota = parseAccount(
      baseRow(21, {
        kind: "zai",
        version: 1,
        quota: {
          source: "zai_quota",
          observedAt: obs,
          windows: [
            win("five_hour", "5h limit", "five_hour", 92, {
              windowDurationMins: 300,
              resetsAt: "2026-11-09T15:00:00.000Z",
            }),
            win("seven_day", "7d limit", "seven_day", 30, {
              windowDurationMins: 10080,
              resetsAt: "2026-11-14T00:00:00.000Z",
            }),
          ],
        },
      }),
    )!;
    expect(accountCardQuota(zaiWithQuota, null, NOW)?.windows.map((w) => [w.id, w.usedPercent, w.tone])).toEqual([
      ["five_hour", 92, "danger"],
      ["seven_day", 30, "normal"],
    ]);
    expect(accountLowQuotaWindow(zaiWithQuota, NOW)?.id).toBe("five_hour");

    const requested: string[] = [];
    const usage = await readAccountUsage([bareZai, zaiWithQuota], async () => ({
      usage: async (id: string) => {
        requested.push(id);
        return {
          accountId: id,
          version: 1,
          status: "fresh",
          observedAt: obs,
          windows: [],
          extraUsage: null,
          credits: [],
          hiddenWindows: 0,
          hiddenCredits: 0,
        };
      },
    }));
    expect(requested).toEqual([bareZai.id]);
    expect(usage[zaiWithQuota.id]).toEqual(zaiWithQuota.quota!);
  });
});

test("Antigravity exposes both possible limits without assuming that missing quota means API billing", () => {
  expect(accountLimitControls({ kind: "antigravity" })).toEqual({ percent: true, usd: true });
  expect(accountLimitControls({ kind: "codex_auth" })).toEqual({ percent: true, usd: false });
  expect(accountLimitControls({ kind: "openai" })).toEqual({ percent: false, usd: true });
});

import { expect, test } from "bun:test";
import type { AccountQuotaSnapshot, QuotaWindow } from "@armada/core/model-quota";
import { accountCommand } from "../src/account-commands.ts";
import { productionAuthIo } from "../src/auth-commands.ts";
import { quotaSummaryLabel } from "../src/vault-commands.ts";

test("account ls shows account exhaustion, monthly API spend, and unknown pricing", async () => {
  let output = "";
  const auth = productionAuthIo({ out: (text) => (output += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  auth.fetch = (async (url) => {
    expect(new URL(String(url)).pathname).toBe("/api/v1/creds/list");
    return Response.json({
      user: [
        { id: "user-api", name: "Personal API", kind: "openai", status: "active" },
        {
          id: "user-sub",
          name: "Subscription",
          kind: "codex_auth",
          status: "active",
          exhaustedUntil: "2026-11-19T14:00:00.000Z",
        },
        {
          id: "zero-api",
          name: "Zero spend",
          kind: "opencode",
          status: "active",
          monthlySpend: { periodStart: "2026-11-01", usd: "0", unpricedTurns: 0 },
        },
        {
          id: "unpriced-api",
          name: "Unknown spend",
          kind: "openai",
          status: "active",
          monthlySpend: { periodStart: "2026-11-01", usd: "0", unpricedTurns: 1 },
        },
      ],
      orgs: [
        {
          name: "Team",
          role: "member",
          credentials: [
            {
              id: "org-api",
              name: "Team API",
              kind: "anthropic",
              status: "active",
              monthlySpend: { periodStart: "2026-11-01", usd: "312.00000000000000001", unpricedTurns: 2 },
            },
          ],
        },
      ],
    });
  }) as typeof fetch;
  const unused = async () => {
    throw new Error("Listing accounts requires no input");
  };

  expect(await accountCommand(["ls"], { auth, readStdin: unused, readFile: unused })).toBe(0);

  const lines = output.split("\n");
  expect(lines.find((line) => line.includes("user-api"))).toContain("API: — USD this month");
  expect(lines.find((line) => line.includes("user-sub"))).toContain("exhausted until 2026-11-19 14:00 UTC");
  expect(lines.find((line) => line.includes("user-api"))).not.toContain("exhausted until");
  expect(lines.find((line) => line.includes("user-sub"))).not.toContain("USD this month");
  expect(lines.find((line) => line.includes("zero-api"))).toContain("API: 0 USD this month");
  expect(lines.find((line) => line.includes("unpriced-api"))).toContain("API: — USD this month (1 unpriced turn)");
  expect(lines.find((line) => line.includes("org-api"))).toContain(
    "API: 312.00000000000000001 USD this month (2 unpriced turns)",
  );
});

const FIXED_NOW = "2026-12-03T22:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW);

function quotaWindow(
  id: string,
  kind: string,
  usedPercent: number | null,
  resetsAt: string | null = null,
  extra?: Partial<QuotaWindow>,
) {
  return { id, label: id, kind, usedPercent, resetsAt, ...extra } satisfies QuotaWindow;
}

function quotaFixturePayload() {
  const claudeQuota: AccountQuotaSnapshot = {
    source: "claude_rate_limit",
    observedAt: FIXED_NOW,
    windows: [
      quotaWindow("seven_day_opus", "seven_day_opus", 95, "2026-12-10T00:00:00.000Z", {
        label: "7d · Opus",
        model: "Opus",
      }),
      quotaWindow("seven_day", "seven_day", 42, null, { label: "7d limit", windowDurationMins: 10080 }),
      quotaWindow("five_hour", "five_hour", 64, "2026-12-03T23:00:00.000Z", {
        label: "5h limit",
        windowDurationMins: 300,
      }),
    ],
    extraUsage: { enabled: true, currency: "USD", usedMinor: 500, limitMinor: 2000, used: 5, limit: 20 },
  };
  const codexQuota: AccountQuotaSnapshot = {
    source: "codex_rate_limits",
    observedAt: FIXED_NOW,
    windows: [
      quotaWindow("spark:primary", "primary", 99, "2026-12-04T00:00:00.000Z", { label: "Spark · primary" }),
      quotaWindow("secondary", "secondary", 18, "2026-12-10T00:00:00.000Z"),
      quotaWindow("primary", "primary", 35, "2026-12-03T23:30:00.000Z"),
    ],
    credits: { hasCredits: true, unlimited: false, balance: "12.50" },
  };
  const antigravityQuota: AccountQuotaSnapshot = {
    source: "antigravity_quota",
    observedAt: FIXED_NOW,
    windows: [
      quotaWindow("gemini-2.5-flash", "model_quota", 12, null, {
        label: "Gemini 2.5 Flash",
        model: "gemini-2.5-flash",
      }),
      quotaWindow("claude-sonnet-4-5", "model_quota", 66.7, null, {
        label: "Claude Sonnet 4.5",
        model: "claude-sonnet-4-5",
      }),
      quotaWindow("gemini-2.5-pro", "model_quota", 80, "2026-12-04T00:00:00.000Z", {
        label: "Gemini 2.5 Pro",
        model: "gemini-2.5-pro",
      }),
    ],
  };
  const nullOnlyQuota: AccountQuotaSnapshot = {
    source: "claude_usage_report",
    observedAt: FIXED_NOW,
    windows: [quotaWindow("five_hour", "five_hour", null, null, { label: "5h limit" })],
  };
  const expiredPrimaryQuota: AccountQuotaSnapshot = {
    source: "claude_rate_limit",
    observedAt: FIXED_NOW,
    windows: [
      quotaWindow("five_hour", "five_hour", 98, "2026-12-03T21:00:00.000Z", { label: "5h limit" }),
      quotaWindow("seven_day", "seven_day", 25, "2026-12-09T00:00:00.000Z", { label: "7d limit" }),
    ],
  };
  return {
    user: [
      {
        id: "acct-claude",
        name: "Work Claude",
        kind: "claude_oauth",
        status: "active",
        isDefault: true,
        quota: claudeQuota,
      },
      {
        id: "acct-codex",
        name: "Work Codex",
        kind: "codex_auth",
        status: "active",
        rateLimited: true,
        quota: codexQuota,
      },
      { id: "acct-ag", name: "Google AG", kind: "antigravity", status: "active", quota: antigravityQuota },
      { id: "acct-none", name: "No Quota", kind: "claude_oauth", status: "active", rateLimited: false },
      { id: "acct-null", name: "Null Quota", kind: "claude_oauth", status: "active", quota: nullOnlyQuota },
    ],
    orgs: [
      {
        name: "Team",
        role: "admin",
        credentials: [
          {
            id: "org-claude-expired",
            name: "Org Claude",
            kind: "claude_oauth",
            status: "active",
            quota: expiredPrimaryQuota,
          },
        ],
      },
    ],
  };
}

test("account ls renders subscription quota summaries and rate-limited state", async () => {
  let output = "";
  const auth = productionAuthIo({ out: (text) => (output += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  auth.now = () => new Date(FIXED_NOW);
  auth.fetch = async () => Response.json(quotaFixturePayload());
  const unused = async () => {
    throw new Error("Listing accounts requires no input");
  };

  expect(await accountCommand(["ls"], { auth, readStdin: unused, readFile: unused })).toBe(0);

  const lines = output.split("\n");
  const lineFor = (id: string) => lines.find((line) => line.includes(id)) ?? "";

  expect(lineFor("acct-claude")).toContain("  quota: 5h 64% (resets 2026-12-03 23:00 UTC) / 7d 42%");
  expect(lineFor("acct-claude")).not.toContain("Opus");
  expect(lineFor("acct-claude")).not.toContain("rate limited");

  expect(lineFor("acct-codex")).toContain("  rate limited");
  expect(lineFor("acct-codex")).toContain(
    "  quota: primary 35% (resets 2026-12-03 23:30 UTC) / secondary 18% (resets 2026-12-10 00:00 UTC)",
  );
  expect(lineFor("acct-codex")).not.toContain("Spark");

  expect(lineFor("acct-ag")).toContain(
    "  quota: gemini-2.5-pro 80% (resets 2026-12-04 00:00 UTC) / claude-sonnet-4-5 66.7%",
  );
  expect(lineFor("acct-ag")).not.toContain("gemini-2.5-flash");

  expect(lineFor("acct-none")).not.toContain("quota:");
  expect(lineFor("acct-none")).not.toContain("rate limited");
  expect(lineFor("acct-null")).not.toContain("quota:");

  expect(lineFor("org-claude-expired")).toContain("  quota: 7d 25% (resets 2026-12-09 00:00 UTC)");
  expect(lineFor("org-claude-expired")).not.toContain("5h");
});

test("account ls --json preserves full structured quota and rateLimited verbatim", async () => {
  let output = "";
  const fixture = quotaFixturePayload();
  const auth = productionAuthIo({ out: (text) => (output += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  auth.now = () => new Date(FIXED_NOW);
  auth.fetch = async () => Response.json(fixture);
  const unused = async () => {
    throw new Error("Listing accounts requires no input");
  };

  expect(await accountCommand(["ls", "--json"], { auth, readStdin: unused, readFile: unused })).toBe(0);
  expect(JSON.parse(output)).toEqual(fixture);
});

test("quotaSummaryLabel handles empty, invalid, offset UTC, and control-character inputs", () => {
  expect(quotaSummaryLabel(undefined, FIXED_NOW_MS)).toBe("");
  expect(quotaSummaryLabel({ source: "claude_rate_limit", observedAt: FIXED_NOW, windows: [] }, FIXED_NOW_MS)).toBe("");
  expect(
    quotaSummaryLabel(
      {
        source: "antigravity_quota",
        observedAt: FIXED_NOW,
        windows: [
          quotaWindow("m1", "model_quota", -0, "2026-12-04T01:00:00+02:00", {
            label: "Model 1",
            model: "gemini-\x1b[31mpro\n",
          }),
          quotaWindow("m2", "model_quota", Number.NaN, "invalid-date", { label: "Model 2", model: "gemini-flash" }),
        ],
      },
      FIXED_NOW_MS,
    ),
  ).toBe("quota: gemini-pro 0% (resets 2026-12-03 23:00 UTC)");
  expect(
    quotaSummaryLabel(
      {
        source: "codex_rate_limits",
        observedAt: FIXED_NOW,
        windows: [
          quotaWindow("primary", "primary", 13, null, { label: "primary", windowDurationMins: 10080 }),
          quotaWindow("secondary", "secondary", 25, null, { label: "secondary", windowDurationMins: 300 }),
        ],
      },
      FIXED_NOW_MS,
    ),
  ).toBe("quota: 7d 13% / 5h 25%");
});

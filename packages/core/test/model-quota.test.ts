import { describe, expect, test } from "bun:test";
import {
  type AccountQuotaPayload,
  findLowQuotaBlockingWindow,
  formatLowQuotaLaunchRefusal,
  LOW_QUOTA_USED_PERCENT_THRESHOLD,
  mergeClaudeRateLimitEvent,
  parseAntigravityQuotaEvent,
  type QuotaWindow,
  selectPrimaryQuotaWindows,
} from "@armada/core/model-quota";

const AT = "2026-12-03T22:00:00.000Z";
const NOW = Date.parse(AT);
const FUTURE = "2026-12-04T00:00:00.000Z";
const PAST = "2026-12-03T21:00:00.000Z";

function merge(data: unknown, previous?: AccountQuotaPayload | null) {
  return mergeClaudeRateLimitEvent(previous, data, AT);
}

function win(
  id: string,
  kind: string,
  usedPercent: number | null,
  resetsAt: string | null = FUTURE,
  extra?: Partial<QuotaWindow>,
) {
  return { id, label: id, kind, usedPercent, resetsAt, ...extra } satisfies QuotaWindow;
}

function agPlanWin(usedPercent: number | null, resetsAt: string | null) {
  return { id: "primary", label: "Plan limit", kind: "primary", usedPercent, resetsAt, observedAt: AT };
}

describe("mergeClaudeRateLimitEvent", () => {
  test("normalizes wrapped events and merges sibling windows in deterministic order", () => {
    const info = { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.734, resetsAt: 1796342400 };
    const first = merge({ type: "rate_limit_event", rate_limit_info: info }, null);
    expect(first?.windows).toEqual([
      {
        id: "five_hour",
        label: "5h limit",
        kind: "five_hour",
        windowDurationMins: 300,
        usedPercent: 73.4,
        resetsAt: FUTURE,
        observedAt: AT,
        severity: "warning",
      },
    ]);

    const events = [
      { status: "allowed", rateLimitType: "seven_day_sonnet", utilization: 0.4, resetsAt: "2026-12-10T00:00:00Z" },
      { status: "allowed", rateLimitType: "seven_day", utilization: 0.25, resetsAt: 1796860800000 },
      { status: "allowed", rateLimitType: "overage", utilization: 0.1 },
      { status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.6 },
    ];
    const merged = events.reduce<AccountQuotaPayload | null>((acc, ev) => merge(ev, acc), first);

    expect(first?.windows).toHaveLength(1);
    const ids = merged?.windows.map((w) => w.id);
    expect(ids).toEqual(["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "overage"]);
    expect(merged?.windows[1]?.resetsAt).toBe("2026-12-10T00:00:00.000Z");
    expect(merged?.windows[2]).toMatchObject({ label: "7d · Opus", model: "Opus", windowDurationMins: 10080 });
    expect(merged?.windows[3]).toMatchObject({ label: "7d · Sonnet", model: "Sonnet", windowDurationMins: 10080 });
    expect(merged?.windows[4]).toMatchObject({ label: "Extra usage", kind: "overage", usedPercent: 10 });
  });

  test("maps seven_day_overage_included, custom/prototype types, and absent rateLimitType", () => {
    const extra = merge({ status: "allowed", rateLimitType: "seven_day_overage_included", utilization: 0.125 });
    const w0 = extra?.windows[0];
    expect(w0).toMatchObject({ id: "seven_day_overage_included", label: "7d · Extra", windowDurationMins: 10080 });
    expect(w0?.usedPercent).toBe(12.5);

    const longCustom = "custom_limit_" + "x".repeat(80);
    const custom = merge({ status: "allowed", rateLimitType: longCustom, utilization: 42 })?.windows[0];
    expect(custom).toMatchObject({ id: longCustom.slice(0, 60), label: longCustom.slice(0, 60), usedPercent: 42 });
    expect(custom?.kind).toBe(longCustom.slice(0, 80));

    const proto = merge({ status: "allowed", rateLimitType: "constructor", utilization: 0.5 });
    expect(proto?.windows[0]).toMatchObject({ id: "constructor", label: "constructor", usedPercent: 50 });

    const plan = merge({ status: "allowed_warning", utilization: 0.9 });
    expect(plan?.windows[0]).toMatchObject({ id: "plan", label: "Plan limit", kind: "plan", usedPercent: 90 });
  });

  test("handles rejected default 100%, invalid utilization, extraUsage, and invalid inputs", () => {
    const rejected = merge({ rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    expect(rejected?.windows[0]).toMatchObject({ id: "five_hour", usedPercent: 100, severity: "rejected" });

    for (const bad of [150, -1, Number.NaN]) {
      const res = merge({ status: "allowed", rateLimitType: "five_hour", utilization: bad });
      expect(res?.windows[0]?.usedPercent).toBeNull();
    }

    const rich: AccountQuotaPayload = {
      windows: [],
      extraUsage: { enabled: true, currency: "USD", usedMinor: 1250, limitMinor: 5000, used: 12.5, limit: 50 },
    };
    const ev = { status: "allowed", rateLimitType: "five_hour", utilization: 0.3, overageEnabled: false };
    expect(merge(ev, rich)?.extraUsage).toEqual(rich.extraUsage);

    const flagged = merge({ status: "allowed", rateLimitType: "five_hour", utilization: 0.5, isUsingOverage: true });
    const emptyExtra = { enabled: true, currency: null, usedMinor: null, limitMinor: null, used: null, limit: null };
    expect(flagged?.extraUsage).toEqual(emptyExtra);
    expect(merge(ev, flagged)?.extraUsage?.enabled).toBe(false);

    const bads = [null, "bad", {}, { status: "unknown" }, { rate_limit_info: { status: 123 } }, { status: "allowed" }];
    for (const bad of bads) expect(merge(bad)).toBeNull();
  });

  test("preserves numeric usedPercent when a follow-up allowed event omits utilization in the same reset window", () => {
    const measured = merge(
      {
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          utilization: 0.34,
          resetsAt: 1796342400,
        },
      },
      null,
    );
    expect(measured?.windows[0]).toMatchObject({ id: "five_hour", usedPercent: 34, resetsAt: FUTURE });

    const passiveSameReset = merge(
      {
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          resetsAt: 1796342400,
        },
      },
      measured,
    );
    expect(passiveSameReset?.windows[0]).toMatchObject({ id: "five_hour", usedPercent: 34, resetsAt: FUTURE });

    const passiveNextWindow = merge(
      {
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          resetsAt: 1796360400,
        },
      },
      passiveSameReset,
    );
    expect(passiveNextWindow?.windows[0]).toMatchObject({
      id: "five_hour",
      usedPercent: null,
      resetsAt: "2026-12-04T05:00:00.000Z",
    });
  });
});

describe("parseAntigravityQuotaEvent", () => {
  test("extracts Gemini 5h and weekly summary windows and ignores 3p Claude/GPT buckets", () => {
    const result = parseAntigravityQuotaEvent(
      {
        buckets: [
          {
            modelId: "gemini-weekly",
            label: "Weekly Limit Remaining",
            tokenType: "weekly",
            remainingFraction: 0.887,
            resetTime: "2026-12-09T05:59:54Z",
          },
          {
            modelId: "gemini-5h",
            label: "Five Hour Limit Remaining",
            tokenType: "5h",
            remainingFraction: 0.958,
            resetTime: FUTURE,
          },
          { modelId: "3p-weekly", tokenType: "weekly", remainingFraction: 0.5, resetTime: "2026-12-08T04:23:09Z" },
          { modelId: "3p-5h", tokenType: "5h", remainingFraction: 0.1 },
        ],
      },
      AT,
    );

    expect(result?.windows).toEqual([
      {
        id: "five_hour",
        label: "5h limit",
        kind: "five_hour",
        windowDurationMins: 300,
        usedPercent: 4.2,
        resetsAt: FUTURE,
        observedAt: AT,
      },
      {
        id: "seven_day",
        label: "7d limit",
        kind: "seven_day",
        windowDurationMins: 10080,
        usedPercent: 11.3,
        resetsAt: "2026-12-09T05:59:54.000Z",
        observedAt: AT,
      },
    ]);

    const later = "2026-12-03T22:05:00.000Z";
    const afterLegacy = parseAntigravityQuotaEvent(
      { buckets: [{ modelId: "gemini-2.5-flash", remainingFraction: 0.91, resetTime: FUTURE }] },
      later,
      result,
    );
    expect(afterLegacy?.windows).toEqual([
      {
        id: "five_hour",
        label: "5h limit",
        kind: "five_hour",
        windowDurationMins: 300,
        usedPercent: 9,
        resetsAt: FUTURE,
        observedAt: later,
      },
      {
        id: "seven_day",
        label: "7d limit",
        kind: "seven_day",
        windowDurationMins: 10080,
        usedPercent: 11.3,
        resetsAt: "2026-12-09T05:59:54.000Z",
        observedAt: AT,
      },
    ]);
  });

  test("collapses legacy per-model Gemini buckets into one plan window and ignores Claude/Tab buckets", () => {
    const result = parseAntigravityQuotaEvent(
      {
        buckets: [
          { modelId: "claude-opus-5-5-high", remainingFraction: 0.05, resetTime: "2026-12-04T05:00:00Z" },
          { modelId: "tab_flash_lite_preview", remainingFraction: 0.1, resetTime: "2026-12-04T05:00:00Z" },
          { modelId: "gemini-2.5-flash", remainingFraction: 0.971, resetTime: "2026-12-04T03:00:00Z" },
          { modelId: "gemini-4-hydrogen-sonar", remainingFraction: 0.72, resetTime: FUTURE },
          { modelId: "gemini-3-flash", remainingFraction: 0.72, resetTime: "2026-12-04T02:00:00Z" },
          { modelId: "gemini-bad", remainingFraction: 1.5, resetTime: "invalid" },
        ],
      },
      AT,
    );

    expect(result?.windows).toEqual([agPlanWin(28, FUTURE)]);
  });

  test("falls back when no gemini-* bucket exists, caps at 64 buckets, and returns null when empty", () => {
    const fallback = parseAntigravityQuotaEvent(
      {
        buckets: [
          { modelId: "claude-sonnet-4-5", remainingFraction: 0.1, resetTime: "2026-12-04T05:00:00Z" },
          { modelId: "custom-model", remainingFraction: 0.4, resetTime: 1796346000 },
        ],
      },
      AT,
    );
    expect(fallback?.windows).toEqual([agPlanWin(60, "2026-12-04T01:00:00.000Z")]);

    const buckets = Array.from({ length: 70 }, (_, i) => ({
      modelId: `gemini-m-${i}`,
      remainingFraction: i < 64 ? 0.5 : 0,
    }));
    const capped = parseAntigravityQuotaEvent({ buckets }, AT);
    expect(capped?.windows).toEqual([agPlanWin(50, null)]);

    const invalid = [null, {}, { buckets: [] }, { buckets: [null, { modelId: "" }, { modelId: "   " }] }];
    for (const bad of invalid) expect(parseAntigravityQuotaEvent(bad, AT)).toBeNull();
  });
});

describe("selectPrimaryQuotaWindows", () => {
  test("prioritizes 5h/7d and primary/secondary, else highest usedPercent descending", () => {
    const claude = [
      win("seven_day_opus", "seven_day_opus", 95),
      win("seven_day", "seven_day", 40),
      win("five_hour", "five_hour", 15),
    ];
    expect(selectPrimaryQuotaWindows(claude, NOW).map((w) => w.id)).toEqual(["five_hour", "seven_day"]);

    const codex = [
      win("spark:primary", "primary", 99),
      win("secondary", "secondary", 30),
      win("primary", "primary", 10),
    ];
    expect(selectPrimaryQuotaWindows(codex, NOW).map((w) => w.id)).toEqual(["primary", "secondary"]);

    const ag = [
      win("gemini-flash", "model_quota", 12),
      win("claude-sonnet", "model_quota", 68),
      win("gemini-pro", "model_quota", 91),
    ];
    expect(selectPrimaryQuotaWindows(ag, NOW, 2).map((w) => w.id)).toEqual(["gemini-pro", "claude-sonnet"]);
  });

  test("ignores expired windows when fresh exist, falls back if all expired, and prefers active finite windows", () => {
    const mixed = [win("five_hour", "five_hour", 98, PAST), win("seven_day", "seven_day", 25, FUTURE)];
    expect(selectPrimaryQuotaWindows(mixed, NOW).map((w) => w.id)).toEqual(["seven_day"]);

    const expired = [win("seven_day", "seven_day", 45, PAST), win("five_hour", "five_hour", 90, PAST)];
    expect(selectPrimaryQuotaWindows(expired, NOW).map((w) => w.id)).toEqual(["five_hour", "seven_day"]);

    const filtered = [
      win("inactive", "five_hour", 99, FUTURE, { active: false }),
      win("null-pct", "seven_day", null, FUTURE, { active: true }),
      win("active-ok", "model_quota", 22, FUTURE, { active: true }),
    ];
    expect(selectPrimaryQuotaWindows(filtered, NOW).map((w) => w.id)).toEqual(["active-ok"]);
    expect(selectPrimaryQuotaWindows([], NOW)).toEqual([]);
    expect(selectPrimaryQuotaWindows(filtered, NOW, 0)).toEqual([]);
  });
});

describe("findLowQuotaBlockingWindow", () => {
  test("blocks at >= 90%, allows 89.9%, ignores expired/inactive/null windows, and picks worst primary window", () => {
    const later = "2026-12-05T00:00:00.000Z";
    const block = (windows: QuotaWindow[] | null) => findLowQuotaBlockingWindow(windows, NOW);
    expect(LOW_QUOTA_USED_PERCENT_THRESHOLD).toBe(90);
    expect(block([win("five_hour", "five_hour", 89.9, FUTURE)])).toBeNull();
    expect(block([win("five_hour", "five_hour", 90, FUTURE)])?.id).toBe("five_hour");
    expect(block([win("seven_day", "seven_day", 97, FUTURE)])?.id).toBe("seven_day");
    expect(block([win("five_hour", "five_hour", 98, PAST)])).toBeNull();
    expect(block([win("five_hour", "five_hour", 98, PAST), win("seven_day", "seven_day", 40, FUTURE)])).toBeNull();
    expect(block([win("five_hour", "five_hour", 92, FUTURE), win("seven_day", "seven_day", 97, later)])?.id).toBe(
      "seven_day",
    );
    expect(block([win("five_hour", "five_hour", 95, later), win("seven_day", "seven_day", 95, FUTURE)])?.id).toBe(
      "seven_day",
    );
    expect(
      block([
        win("five_hour", "five_hour", 99, FUTURE, { active: false }),
        win("seven_day", "seven_day", null, FUTURE, { active: true }),
      ]),
    ).toBeNull();
    expect(block(null)).toBeNull();
    expect(block([])).toBeNull();
  });

  test("formats refusal with account, remaining/used %, label, reset time, and force guidance", () => {
    const withReset = formatLowQuotaLaunchRefusal("Work Claude", {
      label: "5h limit",
      usedPercent: 97,
      resetsAt: FUTURE,
    });
    for (const part of ["Work Claude", "3%", "97%", "5h limit", FUTURE, "--force", "force: true"])
      expect(withReset).toContain(part);
    const withoutReset = formatLowQuotaLaunchRefusal("Work Codex", {
      label: "7d limit",
      usedPercent: 90,
      resetsAt: null,
    });
    expect(withoutReset).toContain("10%");
    expect(withoutReset).toContain("90%");
    expect(withoutReset).not.toContain("resets at");
  });
});

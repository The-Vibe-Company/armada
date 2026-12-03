import { describe, expect, test } from "bun:test";
import {
  type AccountQuotaPayload,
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

function agWin(id: string, usedPercent: number | null, resetsAt: string | null, label = id) {
  return { id, label, kind: "model_quota", model: id, usedPercent, resetsAt, observedAt: AT };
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
});

describe("parseAntigravityQuotaEvent", () => {
  test("parses valid buckets, rejects invalid fractions, and deduplicates keeping highest usedPercent", () => {
    const result = parseAntigravityQuotaEvent(
      {
        buckets: [
          { modelId: "gemini-2.5-pro", label: "Gemini 2.5 Pro", remainingFraction: 0.25, resetTime: FUTURE },
          { modelId: "claude-sonnet-4-5", remainingFraction: 0.3333, resetTime: 1796346000 },
          { modelId: "dup-model", remainingFraction: 0.6, resetTime: "2026-12-04T01:00:00Z" },
          { modelId: "dup-model", remainingFraction: 0.2, resetTime: "2026-12-04T02:00:00Z" },
          { modelId: "dup-model", remainingFraction: 0.9, resetTime: "2026-12-04T03:00:00Z" },
          { modelId: "bad-high", remainingFraction: 1.5, resetTime: 1796346000000 },
          { modelId: "bad-low", remainingFraction: -0.1, resetTime: "invalid" },
        ],
      },
      AT,
    );

    expect(result?.windows).toEqual([
      agWin("gemini-2.5-pro", 75, FUTURE, "Gemini 2.5 Pro"),
      agWin("claude-sonnet-4-5", 66.7, "2026-12-04T01:00:00.000Z"),
      agWin("dup-model", 80, "2026-12-04T02:00:00.000Z"),
      agWin("bad-high", null, "2026-12-04T01:00:00.000Z"),
      agWin("bad-low", null, null),
    ]);
  });

  test("caps at 64 buckets, truncates long fields, and returns null when empty", () => {
    const buckets = Array.from({ length: 70 }, (_, i) => ({ modelId: `model-${i}`, remainingFraction: 0.5 }));
    const capped = parseAntigravityQuotaEvent({ buckets }, AT);
    expect(capped?.windows).toHaveLength(64);
    expect(capped?.windows[63]?.id).toBe("model-63");

    const longId = "m".repeat(150);
    const trunc = parseAntigravityQuotaEvent({ buckets: [{ modelId: longId, remainingFraction: 0 }] }, AT);
    expect(trunc?.windows[0]).toMatchObject({
      id: longId.slice(0, 80),
      label: longId.slice(0, 60),
      model: longId.slice(0, 120),
      usedPercent: 100,
    });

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

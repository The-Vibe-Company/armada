import { expect, test } from "bun:test";
import { exactLocalTime, relativeAge } from "./relative-time.ts";

const NOW = Date.parse("2026-11-09T12:00:00Z");

test("a creation time reads as its age, never negative and never NaN", () => {
  const cases: [string, string | null][] = [
    ["2026-11-09T11:59:30Z", "just now"],
    ["2026-11-09T11:55:00Z", "5 min ago"],
    ["2026-11-09T11:00:01Z", "59 min ago"],
    ["2026-11-09T11:00:00Z", "1 hour ago"],
    ["2026-11-09T10:00:00Z", "2 hours ago"],
    ["2026-11-08T12:00:00Z", "1 day ago"],
    ["2026-10-30T12:00:00Z", "10 days ago"],
    ["2026-09-10T12:00:00Z", "2 months ago"],
    ["2024-11-09T12:00:00Z", "2 years ago"],

    ["2026-11-09T12:03:00Z", "just now"],
    ["not a date", null],
    ["", null],
  ];
  expect(cases.map(([iso]) => [iso, relativeAge(iso, NOW)])).toEqual(cases);
});

test("exact times reuse the formatter's time zone across calls", () => {
  const originalZone = process.env.TZ;
  const iso = "2026-11-09T12:00:00Z";
  const formatted = exactLocalTime(iso);
  try {
    process.env.TZ = formatted?.endsWith("(Pacific/Honolulu)") ? "UTC" : "Pacific/Honolulu";
    expect(exactLocalTime(iso)).toBe(formatted);
    expect(exactLocalTime("invalid")).toBeNull();
  } finally {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  }
});

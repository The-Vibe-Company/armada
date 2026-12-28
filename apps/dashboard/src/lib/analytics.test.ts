import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { analyticsEnabled, POSTHOG_CONFIG, POSTHOG_PROJECT_KEY, sanitizeAnalyticsEvent } from "./analytics";

test("Next's global client entry initializes US PostHog with initial and client navigation pageviews", () => {
  const entry = readFileSync(new URL("../instrumentation-client.ts", import.meta.url), "utf8");
  expect(entry).toContain('import posthog from "posthog-js"');
  expect(entry).toContain("posthog.init(POSTHOG_PROJECT_KEY, POSTHOG_CONFIG)");
  expect(POSTHOG_PROJECT_KEY).toBeTruthy();
  expect(POSTHOG_CONFIG.api_host).toBe("https://us.i.posthog.com");
  expect(POSTHOG_CONFIG.capture_pageview).toBe("history_change");
});

test("only the two production domains report, excluding development, previews and forks", () => {
  for (const hostname of ["armada-dashboard.vercel.app", "armada.thevibecompany.co"]) {
    expect(analyticsEnabled(hostname, true)).toBe(true);
    expect(analyticsEnabled(hostname, false)).toBe(false);
  }
  for (const hostname of ["localhost", "preview.vercel.app", "fork.example.com"]) {
    expect(analyticsEnabled(hostname, true)).toBe(false);
  }
});

test("pageview URLs and initial referrers omit query and fragment credentials", () => {
  const result = sanitizeAnalyticsEvent({
    uuid: "synthetic-event",
    event: "$pageview",
    properties: { $current_url: "https://example.com/auth/callback?code=short#token", $pathname: "/auth/callback" },
    $set: { $referrer: "https://example.com/login?next=sensitive" },
    $set_once: { $initial_current_url: "https://example.com/device?user_code=short" },
  });
  expect(result?.properties).toEqual({
    $current_url: "https://example.com/auth/callback",
    $pathname: "/auth/callback",
  });
  expect(result?.$set).toEqual({ $referrer: "https://example.com/login" });
  expect(result?.$set_once).toEqual({ $initial_current_url: "https://example.com/device" });
  expect(sanitizeAnalyticsEvent(null)).toBeNull();
});

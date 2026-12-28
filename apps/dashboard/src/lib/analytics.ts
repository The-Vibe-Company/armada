import type { CaptureResult, PostHogConfig } from "posthog-js";

export const POSTHOG_PROJECT_KEY = "phc_wFiYmJ2FcxQbMEouYdJ5c7hbRUUBTo2xdq7VqWjvyxVG";

export function analyticsEnabled(hostname: string, production: boolean) {
  return production && ["armada-dashboard.vercel.app", "armada.thevibecompany.co"].includes(hostname);
}

function stripQuery(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return value;
  }
}

export function sanitizeAnalyticsEvent(event: CaptureResult | null) {
  if (!event) return null;
  const clean = (properties: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, stripQuery(value)]));
  return {
    ...event,
    properties: clean(event.properties),
    ...(event.$set ? { $set: clean(event.$set) } : {}),
    ...(event.$set_once ? { $set_once: clean(event.$set_once) } : {}),
  };
}

export const POSTHOG_CONFIG: Partial<PostHogConfig> = {
  api_host: "https://us.i.posthog.com",
  ui_host: "https://us.posthog.com",
  capture_pageview: "history_change",
  autocapture: false,
  disable_session_recording: true,
  capture_performance: false,
  before_send: sanitizeAnalyticsEvent,
};

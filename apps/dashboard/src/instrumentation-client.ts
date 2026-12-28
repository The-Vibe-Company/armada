import posthog from "posthog-js";
import { analyticsEnabled, POSTHOG_CONFIG, POSTHOG_PROJECT_KEY } from "./lib/analytics";

if (analyticsEnabled(window.location.hostname, process.env.NODE_ENV === "production")) {
  try {
    posthog.init(POSTHOG_PROJECT_KEY, POSTHOG_CONFIG);
  } catch {}
}

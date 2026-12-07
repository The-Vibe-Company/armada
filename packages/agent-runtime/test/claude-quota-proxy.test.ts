import { describe, expect, test } from "bun:test";
import { mergeClaudeRateLimitEvent } from "@armada/core/model-quota";
import {
  type ClaudeHeaderRateLimitInfo,
  parseClaudeRateLimitHeaders,
  startClaudeQuotaProxy,
} from "../src/claude-quota-proxy.ts";

describe("parseClaudeRateLimitHeaders", () => {
  test("extracts both 5h and 7d utilization windows during normal allowed usage", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-5h-status": "allowed",
      "anthropic-ratelimit-unified-5h-utilization": "0.34",
      "anthropic-ratelimit-unified-5h-reset": "1796406000",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d-utilization": "0.125",
      "anthropic-ratelimit-unified-7d-reset": "1796860800",
      "anthropic-ratelimit-unified-7d_sonnet-status": "allowed",
      "anthropic-ratelimit-unified-7d_sonnet-utilization": "0.4",
      "anthropic-ratelimit-unified-overage-status": "rejected",
      "anthropic-ratelimit-unified-overage-disabled-reason": "overage_not_provisioned",
    });

    const parsed = parseClaudeRateLimitHeaders(headers);
    expect(parsed).toEqual([
      {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.34,
        resetsAt: 1796406000,
      },
      {
        status: "allowed",
        rateLimitType: "seven_day",
        utilization: 0.125,
        resetsAt: 1796860800,
      },
    ]);

    const observedAt = "2026-12-04T14:00:00.000Z";
    const merged = parsed.reduce(
      (prev, info) => mergeClaudeRateLimitEvent(prev, { rate_limit_info: info }, observedAt),
      null as ReturnType<typeof mergeClaudeRateLimitEvent>,
    );
    expect(merged?.windows.map((w) => ({ id: w.id, usedPercent: w.usedPercent, resetsAt: w.resetsAt }))).toEqual([
      { id: "five_hour", usedPercent: 34, resetsAt: "2026-12-04T17:40:00.000Z" },
      { id: "seven_day", usedPercent: 12.5, resetsAt: "2026-12-10T00:00:00.000Z" },
    ]);
    expect(merged?.extraUsage).toBeUndefined();
  });

  test("ignores invalid numbers, drops overage representative-claim, and falls back only for 5h/7d", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "not-a-number",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-status": "allowed_warning",
      "anthropic-ratelimit-unified-reset": "1796406000",
    });
    expect(parseClaudeRateLimitHeaders(headers)).toEqual([
      { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1796406000 },
    ]);

    const overageOnly = new Headers({
      "anthropic-ratelimit-unified-representative-claim": "overage",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-overage-status": "rejected",
    });
    expect(parseClaudeRateLimitHeaders(overageOnly)).toEqual([]);
  });
});

describe("startClaudeQuotaProxy", () => {
  test("forwards requests transparently to upstream and emits deduplicated rate-limit header updates", async () => {
    let callCount = 0;
    const seen: ClaudeHeaderRateLimitInfo[] = [];
    const proxy = startClaudeQuotaProxy({
      upstreamOrigin: "https://api.anthropic.com",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        callCount += 1;
        const url = input instanceof URL ? input.toString() : String(input);
        expect(url).toBe("https://api.anthropic.com/v1/messages?beta=true");
        expect(init?.method).toBe("POST");
        const utilization5h = callCount <= 2 ? "0.28" : "0.42";
        return new Response("data: ok\n\n", {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "anthropic-ratelimit-unified-5h-status": "allowed",
            "anthropic-ratelimit-unified-5h-utilization": utilization5h,
            "anthropic-ratelimit-unified-5h-reset": "1796406000",
            "anthropic-ratelimit-unified-7d-status": "allowed",
            "anthropic-ratelimit-unified-7d-utilization": "0.15",
            "anthropic-ratelimit-unified-7d-reset": "1796860800",
          },
        });
      }) as typeof fetch,
      onRateLimit: (info) => seen.push(info),
    });

    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${proxy.url}/v1/messages?beta=true`, {
          method: "POST",
          headers: { authorization: "Bearer test-token", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-opus-4-6" }),
        });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("data: ok\n\n");
        expect(res.headers.get("anthropic-ratelimit-unified-5h-utilization")).toBe(i < 2 ? "0.28" : "0.42");
      }

      expect(seen).toEqual([
        { status: "allowed", rateLimitType: "five_hour", utilization: 0.28, resetsAt: 1796406000 },
        { status: "allowed", rateLimitType: "seven_day", utilization: 0.15, resetsAt: 1796860800 },
        { status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1796406000 },
      ]);
    } finally {
      proxy.close();
    }
  });
});

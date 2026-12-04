const DEFAULT_UPSTREAM_ORIGIN = "https://api.anthropic.com";

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

const UNIFIED_WINDOW_HEADERS: readonly (readonly [prefix: string, rateLimitType: string])[] = [
  ["5h", "five_hour"],
  ["7d", "seven_day"],
  ["7d_sonnet", "seven_day_sonnet"],
  ["7d_opus", "seven_day_opus"],
  ["7d_overage_included", "seven_day_overage_included"],
  ["overage", "overage"],
];

const VALID_STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

export interface ClaudeHeaderRateLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  rateLimitType: string;
  utilization?: number;
  resetsAt?: number;
  overageEnabled?: boolean;
}

function parseFiniteNumber(raw: string | null) {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function parseStatus(raw: string | null) {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (VALID_STATUSES.has(normalized)) return normalized as ClaudeHeaderRateLimitInfo["status"];
  return undefined;
}

function parseOverageEnabled(headers: Headers) {
  const disabledReason = headers.get("anthropic-ratelimit-unified-overage-disabled-reason")?.trim();
  if (disabledReason) return false;
  const status = parseStatus(headers.get("anthropic-ratelimit-unified-overage-status"));
  if (status === "allowed" || status === "allowed_warning") return true;
  return undefined;
}

export function parseClaudeRateLimitHeaders(headers: Headers) {
  const overageEnabled = parseOverageEnabled(headers);
  const items: ClaudeHeaderRateLimitInfo[] = [];
  const seen = new Set<string>();

  for (const [prefix, rateLimitType] of UNIFIED_WINDOW_HEADERS) {
    const status = parseStatus(headers.get(`anthropic-ratelimit-unified-${prefix}-status`));
    const utilRaw = parseFiniteNumber(headers.get(`anthropic-ratelimit-unified-${prefix}-utilization`));
    const utilization = utilRaw !== undefined && utilRaw >= 0 && utilRaw <= 100 ? utilRaw : undefined;
    const resetRaw = parseFiniteNumber(headers.get(`anthropic-ratelimit-unified-${prefix}-reset`));
    const resetsAt = resetRaw !== undefined && resetRaw >= 0 ? resetRaw : undefined;
    if (utilization === undefined && resetsAt === undefined && status === undefined) continue;
    seen.add(rateLimitType);
    items.push({
      status: status ?? "allowed",
      rateLimitType,
      ...(utilization !== undefined ? { utilization } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(overageEnabled !== undefined && items.length === 0 ? { overageEnabled } : {}),
    });
  }

  const claim = headers.get("anthropic-ratelimit-unified-representative-claim")?.trim();
  if (claim && !seen.has(claim)) {
    const status = parseStatus(headers.get("anthropic-ratelimit-unified-status"));
    const resetRaw = parseFiniteNumber(headers.get("anthropic-ratelimit-unified-reset"));
    const resetsAt = resetRaw !== undefined && resetRaw >= 0 ? resetRaw : undefined;
    if (status !== undefined || resetsAt !== undefined) {
      items.push({
        status: status ?? "allowed",
        rateLimitType: claim,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(overageEnabled !== undefined && items.length === 0 ? { overageEnabled } : {}),
      });
    }
  }

  return items;
}

export interface ClaudeQuotaProxy {
  readonly url: string;
  close(): void;
}

export function startClaudeQuotaProxy(options: {
  upstreamOrigin?: string;
  fetch?: typeof fetch;
  onRateLimit: (info: ClaudeHeaderRateLimitInfo) => void;
}) {
  const upstreamOrigin = new URL(options.upstreamOrigin ?? DEFAULT_UPSTREAM_ORIGIN).origin;
  const doFetch = options.fetch ?? globalThis.fetch;
  const lastByType = new Map<string, string>();

  const emitHeaders = (headers: Headers) => {
    try {
      for (const info of parseClaudeRateLimitHeaders(headers)) {
        const key = JSON.stringify(info);
        if (lastByType.get(info.rateLimitType) === key) continue;
        lastByType.set(info.rateLimitType, key);
        options.onRateLimit(info);
      }
    } catch {}
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const incoming = new URL(req.url);
      const target = new URL(`${incoming.pathname}${incoming.search}`, upstreamOrigin);
      if (target.origin !== upstreamOrigin) return new Response("Bad Gateway", { status: 502 });

      const reqHeaders = new Headers();
      req.headers.forEach((value, name) => {
        if (!HOP_BY_HOP_REQUEST_HEADERS.has(name.toLowerCase())) reqHeaders.append(name, value);
      });

      const method = req.method.toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD" && req.body !== null;
      let upstream: Response;
      try {
        upstream = await doFetch(target, {
          method,
          headers: reqHeaders,
          ...(hasBody ? { body: req.body } : {}),
          redirect: "manual",
          signal: req.signal,
        });
      } catch {
        return new Response("Bad Gateway", { status: 502 });
      }

      emitHeaders(upstream.headers);

      const resHeaders = new Headers();
      upstream.headers.forEach((value, name) => {
        if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) resHeaders.append(name, value);
      });
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: resHeaders,
      });
    },
  });

  let stopped = false;
  return {
    url: `http://127.0.0.1:${server.port}`,
    close() {
      if (stopped) return;
      stopped = true;
      void server.stop(true);
    },
  } satisfies ClaudeQuotaProxy;
}

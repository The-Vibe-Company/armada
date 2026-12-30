import type { AgentEvent } from "@armada/core";
import {
  type AccountQuotaPayload,
  type AccountQuotaSource,
  mergeClaudeRateLimitEvent,
  parseAntigravityQuotaEvent,
} from "@armada/core/model-quota";
import { codexReading, quotaPercent, quotaRecord } from "./model-usage-codex.ts";

const instant = (x: unknown) => {
  const n = typeof x === "number" ? x * 1000 : typeof x === "string" ? Date.parse(x) : NaN;
  return Number.isFinite(n) && Math.abs(n) <= 8.64e15 ? new Date(n).toISOString() : null;
};

function decoded(source: AccountQuotaSource, payload: AccountQuotaPayload | null) {
  return payload ? { source, payload } : null;
}

export function decodeModelQuotaEvent(event: AgentEvent, previous: AccountQuotaPayload | null) {
  if (event.kind !== "other" || !Number.isFinite(event.at) || event.at < 0 || event.at > 8.64e15) return null;
  const observedAt = new Date(event.at).toISOString();
  const data = quotaRecord(event.data);
  if (event.type === "usage_report") {
    const limits = quotaRecord(data.rate_limits);
    const payload: AccountQuotaPayload = {
      ...(!Array.isArray(limits.limits) ? { unavailable: true } : {}),
      windows: (Array.isArray(limits.limits) ? limits.limits : [])
        .slice(0, 64)
        .map((raw, index) => {
          const row = quotaRecord(raw);
          const scope = quotaRecord(row.scope),
            model = quotaRecord(scope.model),
            surface = quotaRecord(scope.surface);
          const kind = typeof row.kind === "string" && row.kind ? row.kind.slice(0, 80) : "unknown";
          const scopedLabel =
            typeof model.display_name === "string"
              ? model.display_name
              : typeof surface.display_name === "string"
                ? surface.display_name
                : "";
          return {
            id: `${kind.slice(0, 40)}-${index}`,
            label:
              `${typeof row.group === "string" && row.group ? row.group : kind}${scopedLabel ? ` · ${scopedLabel}` : ""}`.slice(
                0,
                60,
              ),
            ...(typeof row.group === "string" ? { group: row.group.slice(0, 80) } : {}),
            ...(typeof row.severity === "string" ? { severity: row.severity.slice(0, 80) } : {}),
            ...(typeof row.is_active === "boolean" ? { active: row.is_active } : {}),
            ...(typeof model.display_name === "string" ? { model: model.display_name.slice(0, 120) } : {}),
            ...(typeof surface.display_name === "string" ? { surface: surface.display_name.slice(0, 120) } : {}),
            kind,
            usedPercent: quotaPercent(row.percent),
            resetsAt: instant(row.resets_at),
          };
        })
        .filter((window) => window.kind !== "overage" && window.kind !== "seven_day_overage_included"),
    };
    return decoded("claude_usage_report", payload);
  }
  if (event.type === "rate_limit_event") {
    return decoded("claude_rate_limit", mergeClaudeRateLimitEvent(previous, event.data, observedAt));
  }
  if (event.type === "account/rateLimits/updated" || event.type === "account/rateLimits/read") {
    return decoded(
      "codex_rate_limits",
      codexReading(data, observedAt, event.type === "account/rateLimits/updated", previous ?? { windows: [] }),
    );
  }
  if (event.type === "antigravity/quota") {
    return decoded("antigravity_quota", parseAntigravityQuotaEvent(event.data, observedAt, previous));
  }
  return null;
}

import type { SandboxStatus } from "./database.types.ts";
import { SANDBOX_STATES } from "./provider.ts";

export const SANDBOX_STATUSES = [...SANDBOX_STATES, "deleted"] as const satisfies readonly SandboxStatus[];
export const SANDBOX_EVENT_STREAM_PATH = "/api/v1/events";

const DECIMAL_EVENT_ID = /^(0|[1-9][0-9]{0,18})$/;
const MAX_EVENT_ID = "9223372036854775807";

export function isSandboxEventId(id: string) {
  return DECIMAL_EVENT_ID.test(id) && (id.length < MAX_EVENT_ID.length || id <= MAX_EVENT_ID);
}

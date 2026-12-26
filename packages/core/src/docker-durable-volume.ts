import { z } from "zod";
import { durableStateDir } from "./contract/durable-agents.ts";
import { isRecord } from "./record.ts";

const reserved = ["/tmp", "/var/tmp", "/var/run", "/var/lock", "/root", "/.dockerenv"];

const descriptor = z.strictObject({
  actorId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
  mountPath: durableStateDir.refine(
    (path) => !reserved.some((root) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`)),
  ),
  initialize: z.boolean(),
});

export function parseDockerDurableVolume(input: unknown) {
  if (!isRecord(input) || !Object.keys(descriptor.shape).every((key) => Object.hasOwn(input, key))) return;
  const parsed = descriptor.safeParse(input);
  if (parsed.success) return parsed.data;
}

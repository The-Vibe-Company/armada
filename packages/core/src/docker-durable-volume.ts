import { z } from "zod";
import { hostDurableStateDir } from "./durable-state-dir.ts";
import { isRecord } from "./record.ts";

const descriptor = z.strictObject({
  actorId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
  mountPath: hostDurableStateDir,
  initialize: z.boolean(),
});

export function parseDockerDurableVolume(input: unknown) {
  if (!isRecord(input) || !Object.keys(descriptor.shape).every((key) => Object.hasOwn(input, key))) return;
  const parsed = descriptor.safeParse(input);
  if (parsed.success) return parsed.data;
}

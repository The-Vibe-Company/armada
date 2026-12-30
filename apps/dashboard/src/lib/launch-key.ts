import { CONNECTION_CHOICE_FIELD } from "./connections.ts";

/** The form field carrying one launch submission's request key. */
export const LAUNCH_KEY_FIELD = "launch_key";

export type LaunchKey = { fingerprint: string; key: string };

/**
 * The request key of a launch submission: the same as the previous submission's while every submitted choice is the
 * same (a retry of the same form), a new one as soon as any choice changed. `entries` are the form's own fields,
 * without the key itself.
 */
export function launchKeyFor(
  previous: LaunchKey | null,
  entries: Iterable<[string, FormDataEntryValue]>,
  fresh: () => string = () => crypto.randomUUID(),
): LaunchKey {
  const fingerprint = JSON.stringify(
    [...entries]
      .filter(([name]) => name !== LAUNCH_KEY_FIELD)
      .map(([name, value]) => [name, typeof value === "string" ? value : `file:${value.name}:${value.size}`]),
  );
  return previous?.fingerprint === fingerprint ? previous : { fingerprint, key: fresh() };
}

export function snapshotSubmission(previous: LaunchKey | null, data: FormData, fresh?: () => string) {
  const source = ["viewer", "goldenId", "golden", "provider", "org", "repo"];
  const agent = ["harness", "model", "other_model", "reasoning_effort", "credential", "prompt"];
  const options = ["ttl", "size", "sizePolicy", "skills", "armada_access", "force"];
  const fields = [...source, ...agent, ...options, CONNECTION_CHOICE_FIELD];
  if (data.get(CONNECTION_CHOICE_FIELD) === "explicit") fields.push("connections");
  const key = launchKeyFor(
    previous,
    fields.flatMap((name) => data.getAll(name).map((value) => [name, value] satisfies [string, FormDataEntryValue])),
    fresh,
  );
  data.set(LAUNCH_KEY_FIELD, key.key);
  return key;
}

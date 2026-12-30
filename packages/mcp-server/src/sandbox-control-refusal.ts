import { sandboxControlRefusal } from "@armada/core";
import { VaultError } from "@armada/core/server";
import { CREDENTIAL_BINDING_GUIDANCE } from "./credential-binding.ts";
import type { ScopedData } from "./data.ts";
import { requiresCredentialBinding } from "./provider-runtime-admission.ts";
import { ToolError } from "./tool-error.ts";

export { sandboxControlRefusal };

function requireVisible<T>(found: T | null, id: string) {
  if (!found) throw new ToolError("not_found", `No sandbox with id '${id}' that you can see.`);
  return found;
}

export async function visibleSandbox(data: ScopedData, id: string) {
  return requireVisible(await data.sandboxes.get(id), id);
}

export async function checkSandboxControl(context: { data: ScopedData; now(): Date }, id: string, operation: string) {
  const { sandboxes } = context.data;
  const found = sandboxes.controlState
    ? requireVisible(await sandboxes.controlState(id), id)
    : await visibleSandbox(context.data, id);
  if (
    requiresCredentialBinding(found.provider) &&
    !found.credentialId &&
    !sandboxControlRefusal(found, context.now(), "send")
  )
    throw new VaultError("credential_binding_required", CREDENTIAL_BINDING_GUIDANCE);
  const refusal = sandboxControlRefusal(found, context.now(), operation);
  if (refusal) throw new ToolError("sandbox_terminal", refusal);
}

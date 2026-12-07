import { readBoundedText } from "@armada/auth";
import { vaultControlRoute } from "@armada/core";
import { CONTROL_BODY_MAX_BYTES, VAULT_CONTROL_BODY_MAX_BYTES, VaultError } from "@armada/core/server";

const MAX_BODY_BYTES = CONTROL_BODY_MAX_BYTES;

export async function readBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return readJsonBody(request, false, maxBytes);
}

/** Both policies count bytes before decoding; vault bodies additionally require valid UTF-8. */
export async function readControlBody(request: Request, route: string): Promise<Record<string, unknown>> {
  return vaultControlRoute(route) ? readVaultControlBody(request) : readBody(request);
}

export function readVaultControlBody(request: Request, maxBytes = VAULT_CONTROL_BODY_MAX_BYTES) {
  if (new URL(request.url).search) throw new VaultError("invalid", "Parameters must be in the request body.");
  return readJsonBody(request, true, maxBytes);
}

async function readJsonBody(request: Request, vault: boolean, maxBytes: number) {
  const invalid = (message: string) =>
    new VaultError("invalid", vault ? "Invalid application vault request." : message);
  const tooLarge = new VaultError("invalid", `Request body exceeds the ${maxBytes}-byte limit.`);
  const reader = vault ? request.body?.getReader() : undefined;
  const decoder = new TextDecoder("utf-8", { fatal: vault });
  let text = vault ? "" : await readBoundedText(request, maxBytes),
    bytes = 0;
  try {
    if (reader) {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
          // Do not drain an untrusted stream, or wait for its producer to finish cancellation.
          void reader.cancel().catch(() => {});
          throw tooLarge;
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    }
    if (!vault && text.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalid("The request is not JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw invalid("The request is not a JSON object.");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error === tooLarge) throw error;
    if (vault) throw invalid("");
    throw error;
  } finally {
    reader?.releaseLock();
  }
}

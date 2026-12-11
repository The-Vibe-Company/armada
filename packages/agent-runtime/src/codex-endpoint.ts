import { chmod, rm, writeFile } from "node:fs/promises";
import { type CodexEndpoint, isAzureResourceHost, parseCodexEndpoint } from "@armada/core";
import type { ReasoningEffort } from "./codex-schema/ReasoningEffort.ts";

export function codexTurnEffort(
  endpoint: CodexEndpoint | undefined,
  model: string | null | undefined,
  effort: ReasoningEffort,
) {
  if (endpoint && model === "gpt-6.2-sol") {
    const { hostname, pathname } = new URL(endpoint.baseUrl);
    if (
      isAzureResourceHost(hostname) &&
      hostname.endsWith(".services.ai.azure.com") &&
      /^\/api\/projects\/[^/]+\/openai\/v1$/.test(pathname)
    ) {
      return undefined;
    }
  }
  return effort;
}

/** Runtime-owned config, never a project config or command-line secret. */
export async function configureCodexEndpoint(home: string, endpoint?: CodexEndpoint): Promise<void> {
  const path = `${home}/config.toml`;
  if (!endpoint) {
    await rm(path, { force: true });
    return;
  }
  const parsed = parseCodexEndpoint(endpoint);
  const content = [
    'model_provider = "armada"',
    'web_search = "disabled"',
    "[model_providers.armada]",
    'name = "Armada connection"',
    `base_url = ${JSON.stringify(parsed.baseUrl)}`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "responses"',
    "requires_openai_auth = false",
    ...(parsed.apiVersion ? [`query_params = { "api-version" = ${JSON.stringify(parsed.apiVersion)} }`] : []),
    "",
  ].join("\n");
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

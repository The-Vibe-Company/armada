import { sandboxOperations } from "@armada/core/contract";
import { VaultError } from "@armada/core/server";
import { requireSendResult } from "./account-turn-execute.ts";
import { admitTurn } from "./account-turn-queue.ts";
import { scopedOrg, selectedCaller } from "./control-caller.ts";
import { optional, UUID } from "./control-input.ts";
import { exposedSecrets, launchCredentials } from "./launch-credentials.ts";
import { measureRequestPhase } from "./request-timing.ts";
import { type ControlRouteContext, defineRoutes } from "./routes.ts";
import { boundedSandboxCall } from "./sandbox-call.ts";
import { refuseConversationSelector } from "./sandbox-conversation.ts";
import { callSharedTool, restToolFailure, validatedToolInput } from "./tool-api.ts";
import type { ToolContext } from "./tools.ts";

export const sandboxToolRoutes = defineRoutes(
  "sandbox tools",
  Object.fromEntries(
    Object.values(sandboxOperations).map((operation) => {
      const route = operation.route.path.slice("/api/v1/".length);
      return [
        route,
        {
          methods: [operation.route.method],
          handler: async (context: ControlRouteContext) => {
            if (operation === sandboxOperations.sendPrompt) {
              const { options, caller, body } = context;
              if (!options.data || !options.providers)
                throw new VaultError("unavailable", "Sandbox control is not configured.");
              const scoped = await selectedCaller(options, caller, optional(body, "org"));
              return callRestSend(
                {
                  caller: scoped,
                  data: options.data(scoped),
                  now: options.now ?? (() => new Date()),
                  ...(options.runtimeSend ? { runtimeSend: options.runtimeSend } : {}),
                  ...(options.accountTurns ? { accountTurns: options.accountTurns } : {}),
                  ...(options.dockerControls ? { dockerControls: options.dockerControls } : {}),
                  measure: (phase, work) => measureRequestPhase(options.timing, phase, work),
                },
                body,
              );
            }
            const parsed = operation.input.body.safeParse(context.body);
            if (operation.toolName === "stop" && parsed.success && context.request)
              context.options.configureStopRequest?.(context.request);
            return callSharedTool(
              await sandboxToolContext(context, parsed.success),
              operation.toolName,
              context.body,
              parsed,
            );
          },
        },
      ];
    }),
  ),
);

export async function callRestSend(
  context: Parameters<typeof admitTurn>[0] & Pick<ToolContext, "measure" | "logError">,
  body: Record<string, unknown>,
) {
  try {
    refuseConversationSelector(body);
  } catch (error) {
    throw restToolFailure(error, "send", context.logError);
  }
  const measure: NonNullable<ToolContext["measure"]> = context.measure ?? ((_phase, work) => work());
  return measure("tool_call", () =>
    boundedSandboxCall(async () => {
      const input = validatedToolInput("send", sandboxOperations.sendPrompt.input.body.safeParse(body));
      try {
        const result = await admitTurn(context, input);
        requireSendResult(result, input);
        return result;
      } catch (error) {
        throw restToolFailure(error, "send", context.logError);
      }
    }),
  );
}

export async function sandboxToolContext(
  { route, caller, body, options, request }: ControlRouteContext,
  validInput = false,
) {
  if (!options.data || !options.providers) throw new VaultError("unavailable", "Sandbox control is not configured.");
  const ref = optional(body, "org");
  const listRef =
    route === "sandbox/list" && options.scopedSandboxData && ref !== undefined && validInput
      ? scopedOrg(caller, ref)
      : undefined;
  const listOrgId = listRef && UUID.test(listRef.trim()) ? listRef.trim().toLowerCase() : undefined;
  const scopedCaller =
    listRef !== undefined
      ? listOrgId
        ? { ...caller, orgs: caller.orgs.filter((org) => org.orgId === listOrgId) }
        : caller
      : await selectedCaller(options, caller, ref);
  const signals = [request?.signal, options.stopAdmissionShutdown].filter((signal) => signal !== undefined);
  const context: ToolContext = {
    ...(signals.length ? { stopSignal: AbortSignal.any(signals) } : {}),
    caller: scopedCaller,
    ...(options.sandboxBillingAccount
      ? { sandboxBillingAccount: (id: string) => options.sandboxBillingAccount!(scopedCaller, id) }
      : {}),
    ...(options.dockerControls ? { dockerControls: options.dockerControls } : {}),
    ...(options.runtimeStopCheckpoint ? { runtimeStopCheckpoint: options.runtimeStopCheckpoint } : {}),
    ...(options.accountTurns ? { accountTurns: options.accountTurns } : {}),
    ...(options.connections ? { connections: options.connections } : {}),
    data: listRef !== undefined ? options.scopedSandboxData!(scopedCaller, listRef) : options.data(scopedCaller),
    measure: (phase, work) => measureRequestPhase(options.timing, phase, work),
    ...(options.modalJobReader ? { modalJobReader: (target) => options.modalJobReader!(target, scopedCaller) } : {}),
    storedProviders: options.storedProviderFor
      ? {
          modal: (target) =>
            measureRequestPhase(options.timing, "stored_provider", () =>
              options.storedProviderFor!(target, scopedCaller),
            ),
        }
      : {},
    provider: (target) =>
      measureRequestPhase(options.timing, "provider", () =>
        options.providers
          ? options.providers.resolve(target, scopedCaller)
          : Promise.reject(new VaultError("unavailable", "Resource providers are not configured.")),
      ),
    launchCredentials: launchCredentials(
      options.store,
      options.encryptionKey,
      options.github ? { ...options.github, store: options.store } : undefined,
      options.modelAuth,
    ),
    exposedSecrets: (orgId) => exposedSecrets(options.store, options.encryptionKey, { userId: caller.userId, orgId }),
    now: options.now ?? (() => new Date()),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  return context;
}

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
              const scoped = await sandboxRequestContext(context);
              const { runtimeSend } = context.options;
              return callRestSend({ ...scoped, ...(runtimeSend ? { runtimeSend } : {}) }, context.body);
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

async function sandboxRequestContext({ route, caller, body, options }: ControlRouteContext, validInput = false) {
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
  return {
    caller: scopedCaller,
    data: listRef !== undefined ? options.scopedSandboxData!(scopedCaller, listRef) : options.data(scopedCaller),
    measure: (phase, work) => measureRequestPhase(options.timing, phase, work),
    now: options.now ?? (() => new Date()),
    ...(options.dockerControls ? { dockerControls: options.dockerControls } : {}),
    ...(options.accountTurns ? { accountTurns: options.accountTurns } : {}),
  } satisfies Pick<ToolContext, "caller" | "data" | "measure" | "now" | "dockerControls" | "accountTurns">;
}

export async function sandboxToolContext(routeContext: ControlRouteContext, validInput = false) {
  const { options, request, caller } = routeContext;
  const scoped = await sandboxRequestContext(routeContext, validInput);
  const scopedCaller = scoped.caller;
  const signals = [request?.signal, options.stopAdmissionShutdown].filter((signal) => signal !== undefined);
  const context: ToolContext = {
    ...scoped,
    ...(signals.length ? { stopSignal: AbortSignal.any(signals) } : {}),
    ...(options.sandboxBillingAccount
      ? { sandboxBillingAccount: (id: string) => options.sandboxBillingAccount!(scopedCaller, id) }
      : {}),
    ...(options.runtimeStopCheckpoint ? { runtimeStopCheckpoint: options.runtimeStopCheckpoint } : {}),
    ...(options.connections ? { connections: options.connections } : {}),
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
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  return context;
}

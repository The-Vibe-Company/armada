import type { TemplateRuntime, TemplateService } from "@armada/core/server";
import type { Caller } from "./caller.ts";
import type { ControlOptions } from "./control-options.ts";
import { launchCredentials } from "./launch-credentials.ts";
import { observeGoldenLaunch } from "./request-timing.ts";
import { selectTemplateAccount } from "./template-account-selection.ts";

export type TemplateLaunchOptions = Pick<
  ControlOptions,
  | "data"
  | "store"
  | "encryptionKey"
  | "connections"
  | "github"
  | "modelAuth"
  | "launch"
  | "admitHostLaunch"
  | "admitModalLaunch"
>;

export function launchTemplate(
  templates: TemplateService,
  caller: Caller,
  input: Record<string, unknown>,
  runtime: TemplateRuntime | undefined,
  surface: "template_rest" | "routine" | "durable",
) {
  const execute = () => templates.command(caller, "launch", input, runtime);
  return surface === "durable" ? execute() : observeGoldenLaunch(surface, execute, "template_execution");
}

/** Bind stores and admission to the current caller for this launch only. */
export function templateRuntime(options: TemplateLaunchOptions, caller: Caller) {
  const stores = options.data?.(caller);
  if (!stores) return undefined;
  const { admitModalLaunch, admitHostLaunch } = options;
  return {
    selectAccountStep: async (tx, actor, id, scope, definition) =>
      (await selectTemplateAccount(tx, actor, id, scope, definition, options.encryptionKey)).index,
    stores: {
      goldens: stores.goldens,
      sandboxes: stores.sandboxes,
      credentials: launchCredentials(
        options.store,
        options.encryptionKey,
        options.github ? { ...options.github, store: options.store } : undefined,
        options.modelAuth,
      ),
      ...(options.connections ? { connections: options.connections } : {}),
    },
    ...(admitModalLaunch
      ? {
          admitModal: (actor, golden, request, pin) => admitModalLaunch(actor, golden, stores, request, { pin }),
        }
      : {}),
    ...(admitHostLaunch
      ? {
          launchDocker: (body, admission) => admitHostLaunch(caller, body, admission),
        }
      : {}),
    options: options.launch ?? {},
  } satisfies TemplateRuntime;
}

import { API_FAILURE_HELP } from "./api-failure.ts";
import type { Harness } from "./contract.ts";
import type { ModalBinding, SandboxPlacementProviderId, SandboxProviderId } from "./sandbox-provider.ts";

type TemplatePlacement =
  | { provider: SandboxProviderId; goldenId: string; goldenBinding: ModalBinding | null }
  | {
      provider: Extract<SandboxPlacementProviderId, "docker">;
      goldenId: null;
      goldenBinding: null;
      hostId: string;
      /** Immutable host-local environment; absent for the official base environment. */
      snapshotId?: string;
    };
export type TemplateDefinition = TemplatePlacement & {
  harness: Harness;
  model: string;
  reasoningEffort: string;
  modelAccount?: { id: string; version: number };
  accountSteps?: import("./account-pool.ts").TemplateAccountStep[];
  /** Stable connection identities; live connected grant versions resolve only at launch admission. */
  connections: string[];
  variables: import("./readable-variables.ts").ReadableVariableBinding[];
  /** Value-free references; optional for revisions published before secret bindings. */
  secrets?: import("./application-secret-bindings.ts").ApplicationSecretBinding[];
  skills: string[];
};
export interface LaunchTemplate {
  id: string;
  orgId: string;
  ownerId: string;
  scope: "personal" | "org";
  name: string;
  currentRevision: number;
  status: "active" | "deleted";
  createdAt: string | Date;
  updatedAt: string | Date;
}

/** Closed, value-free launch refusal diagnostics shared by API clients and receipts. */
export const TEMPLATE_REFUSAL_HELP = {
  budget_exhausted: API_FAILURE_HELP.budget_exhausted,
  budget_unavailable: API_FAILURE_HELP.budget_unavailable,
  pricing_unknown: API_FAILURE_HELP.pricing_unknown,
  account_low_quota:
    "The selected model account has 10% or less quota remaining. Wait for the quota window to reset, choose another account, or pass --force (API: force: true) to launch anyway.",
  missing_credential: "No usable model credential is available. Add a model account before retrying.",
  credential_refused: "The model credential is expired, revoked or incompatible. Reconnect the model account.",
  credential_busy: "The model account is busy. Wait before retrying or choose another account.",
  unauthorized: "Your authorization is no longer valid. Sign in again before retrying.",
  launch_unavailable:
    "The environment or a launch dependency is unavailable. Check the golden or Docker host before retrying.",
  allocation_or_start_unknown:
    "The launch outcome is uncertain. Check the existing request before retrying; a sandbox may have started.",
  reference_unavailable: "A template reference is missing or inaccessible. Check the template definition.",
  environment_unavailable:
    "Template environment is removed, unavailable or inaccessible. Check the golden or Docker host.",
  environment_binding_changed:
    "Template environment provider binding changed. Publish a revision with the current environment binding.",
  environment_snapshot_unavailable: "Template snapshot is unavailable or retired. Check the snapshot before retrying.",
  environment_admission_unavailable:
    "Template golden became unavailable during admission. Check the golden before retrying.",
  connection_unavailable:
    "Template connection is unknown, disabled, disconnected or inaccessible. Check the exact connection ID.",
  connection_version_changed:
    "Template connection grant changed during admission. Check the connection before retrying.",
  environment_limits_exceeded:
    "Template environment exceeds transport limits: 64 entries, 8 KiB per value and 64 KiB total. Reduce the bound variables or secrets.",
  secret_unavailable: "Secret is missing, expired, revoked or inaccessible. Check its reference.",
  secret_version_changed: "Secret version changed. Publish a revision with its current version.",
  secret_delivery_unavailable: "Secret environment delivery is unavailable for this provider.",
  variable_unavailable: "Readable variable is missing or inaccessible. Check its reference.",
  variable_version_changed: "Readable variable version changed. Publish a revision with its current version.",
  variable_delivery_unavailable:
    "Readable variable delivery is unavailable for this environment. Check runtime support.",
  model_account_unavailable:
    "No usable model account is available for this agent in this organization. Add one in Models or choose another agent.",
  model_account_ambiguous:
    "Several model accounts can run this agent. Set a default in Models or publish a revision with an explicit account binding.",
  model_account_refused:
    "The selected model account is expired, revoked, changed or incompatible. Reconnect the model account in Models or publish a revision with a usable account binding.",
  model_account_version_changed:
    "Template model account version changed. Publish a revision with the current account version.",
  model_account_incompatible:
    "Template model account is incompatible with the selected harness. Publish a compatible account binding.",
  template_revision_changed: "Template revision changed during admission. Get the current revision before retrying.",
  authorization_changed: "Template launch authorization changed during admission. Check current membership and access.",
} as const;
type TemplateRefusalReason = keyof typeof TEMPLATE_REFUSAL_HELP;

export function templateRefusalHelp(reason: unknown): string {
  return typeof reason === "string" && Object.hasOwn(TEMPLATE_REFUSAL_HELP, reason)
    ? TEMPLATE_REFUSAL_HELP[reason as TemplateRefusalReason]
    : "Template launch could not proceed. Check current access, references and environment availability.";
}

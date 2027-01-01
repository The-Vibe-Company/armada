import {
  API_FAILURE_HELP,
  PROMPT_STATUSES,
  planLimitFromMessage,
  promptFailureReason,
  sandboxControlRefusal,
} from "@armada/core";
import type { SandboxStatus } from "@armada/core/contract";
import { describeFailure } from "./failure.ts";
import { type LaunchKey, launchKeyFor } from "./launch-key.ts";
import { type ModelFields, OTHER_MODEL } from "./model-choice.ts";

/**
 * How the composer's model fields differ from the launch choice: `changed` makes a new turn with an override (a
 * steer refuses it), `incomplete` is "Other model id" left empty, which must never fall back to the launch model.
 */
export function modelChange(fields: ModelFields): "none" | "changed" | "incomplete" {
  if (fields.model === OTHER_MODEL && !fields.otherModel.trim()) return "incomplete";
  const model = fields.model === OTHER_MODEL ? fields.otherModel : fields.model;
  return model.trim() || fields.reasoningEffort.trim() ? "changed" : "none";
}

export const INCOMPLETE_MODEL = "Enter the model id, or choose a listed model.";
export const STEER_KEEPS_MODEL = "A model or effort change needs a new turn. Send it instead.";
export const STEER_NO_RUNNING_TURN =
  "No running turn was found to steer. Check the sandbox status and history first. Use Send only for new work.";

/** On an owned Docker host the model and effort chosen at launch serve every message (#1526). */
export const PINNED_MODEL = "This sandbox keeps the model and effort chosen at launch for every message.";

/** The form field carrying one Docker message's request key: the same on a retry of the same message. */
export const SEND_KEY_FIELD = "send_key";

/**
 * A Docker send: the server admits it once per request key, so a retry of the same message never runs twice, and it
 * keeps the launch model and effort, so no override is sent.
 */
export function pinnedSend(
  fields: ModelFields,
  key: string,
): { ok: true; requestId: string } | { ok: false; error: string } {
  if (modelChange(fields) !== "none") return { ok: false, error: PINNED_MODEL };
  if (!UUID.test(key)) return { ok: false, error: "That request is not valid. Reload the page and send it again." };
  return { ok: true, requestId: key };
}

/** Lowercase, as the server checks it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const UNCONFIRMED_ACTION = "This action could not be confirmed. Check the conversation before trying again.";
export const UNCERTAIN_SEND_MESSAGE =
  "The message has not been confirmed and may still run. Keep it unchanged and check the sandbox status before retrying.";

const UNCERTAIN_COMPOSER_ERRORS = new Set([
  UNCONFIRMED_ACTION,
  UNCERTAIN_SEND_MESSAGE,
  describeFailure("outcome_unknown")?.hint,
]);

export function isDefiniteComposerRefusal(outcome: { ok: boolean; error?: string }) {
  return !outcome.ok && !UNCERTAIN_COMPOSER_ERRORS.has(outcome.error);
}

/** Only curated guidance reaches the composer, never an arbitrary API/provider sentence. */
export function drivingFailureMessage(
  error: { message: string; code?: string | undefined; status?: number | undefined },
  owner: boolean,
  keyedSend = false,
): string {
  if (error.code === "sandbox_terminal") return error.message;
  if (error.code === "credential_binding_required")
    return owner
      ? "This sandbox needs an account before it can resume. Choose one above."
      : "This sandbox needs an account before it can resume. Only its owner can choose it.";
  const known = describeFailure(error.code);
  if (known) return known.hint;
  if (error.status === 401 || error.status === 403)
    return "This session cannot access the sandbox. Sign in again, or ask an organization admin to check your access.";
  return keyedSend ? plainSendFailure(error.message) : UNCONFIRMED_ACTION;
}

/** A keyed Docker retry checks the same admission; never suggest editing or starting a second message. */
function plainSendFailure(message: string): string {
  return /\b(pending|uncertain|unknown)\b/i.test(message)
    ? UNCERTAIN_SEND_MESSAGE
    : "The host could not confirm delivery. Send the same message again without editing it to check.";
}

// WARNING: Stop and cancellation can cover dispatching rows. Only these queue refusals rule out delivery.
const QUEUE_REFUSALS = new Set([
  "Queued prompt could not start before its dispatch budget expired.",
  "Queued prompt rejected before dispatch; inspect sandbox and account settings before resending.",
  "Queued prompt cannot start: sandbox stopped, deleted, expired, or stopping.",
  "Conversation busy. Wait for the current prompt to finish before resending.",
  "Authorization or sandbox lifecycle changed.",
  "The runtime refused the account change checkpoint. Inspect the sandbox before retrying.",
  "This sandbox cannot safely change template accounts. Launch a new sandbox.",
  "No retained runtime checkpoint is available for this account change.",
  "This workspace cannot safely resume with another template account.",
  "No template account is eligible. Check account versions, model compatibility, capacity and reset times.",
  API_FAILURE_HELP.budget_unavailable,
  API_FAILURE_HELP.pricing_unknown,
]);

function queueRefusal(reason: string) {
  if (QUEUE_REFUSALS.has(reason)) return true;
  return (
    /^The (account|template) API budget has been reached\. (Choose a subscription or adjust the limit|It resets at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\.$/.test(
      reason,
    ) ||
    /^No template account is eligible\. A subscription has reached its threshold( until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z)?\.$/.test(
      reason,
    )
  );
}

const FAILURE_PHASES = [
  "authentication",
  "session_restore",
  "model_selection",
  "session_start",
  "turn_start",
  "initialization",
];
const PHASE_FAILURES = new Set(
  [
    "rate_limited",
    "usage_limit_exceeded",
    "context_window_exceeded",
    "output_limit_exceeded",
    "reasoning_only",
    "harness_failed",
    "authentication_failed",
    "model_unavailable",
    "model_selection_failed",
    "session_restore_failed",
    "session_start_failed",
    "turn_start_failed",
    "harness_initialization_failed",
  ].flatMap((code) => FAILURE_PHASES.map((phase) => promptFailureReason(`${code}:${phase}`))),
);

export type SendResolution = "delivered" | "rejected";

type PromptFields = Partial<Record<keyof NonNullable<SandboxStatus["prompt"]>, unknown>>;

function nullableString(value: unknown) {
  return value === null || typeof value === "string";
}

export function sendResolution(prompt: PromptFields, statusMessage: unknown) {
  if (!PROMPT_STATUSES.some((state) => state === prompt.state)) return;
  if (!nullableString(prompt.conversationId) || !nullableString(prompt.reason)) return;
  if (prompt.state === "running" && prompt.reason !== null) return;
  if (prompt.state !== "failed") return "delivered";
  if (!prompt.reason?.trim()) return;
  if (prompt.reason === statusMessage) {
    if (queueRefusal(prompt.reason)) return "rejected";
    return;
  }
  if (
    nullableString(prompt.requestedModel) &&
    nullableString(prompt.observedModel) &&
    (prompt.modelSelectionReason === null ||
      prompt.modelSelectionReason === "model_selection_mismatch" ||
      prompt.modelSelectionReason === "model_selection_unverified") &&
    nullableString(prompt.modelSelectionMessage)
  )
    return "delivered";
  if (
    statusMessage === null &&
    (prompt.reason === promptFailureReason(prompt.reason) ||
      PHASE_FAILURES.has(prompt.reason) ||
      planLimitFromMessage(prompt.reason))
  )
    return "delivered";
}

/** Identical retry keeps its key; every submitted instruction/model choice participates. */
export function messageKeyFor(previous: LaunchKey | null, data: FormData, fresh?: () => string): LaunchKey {
  return launchKeyFor(
    previous,
    ["sandbox", "prompt", "model", "other_model", "reasoning_effort"].map(
      (field) => [field, String(data.get(field) ?? "")] as [string, string],
    ),
    fresh,
  );
}

export type ComposerKeyEvent = {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
};

export type ComposerKeyAction = "submit" | "interrupt" | "none";

export function composerKeyAction(event: ComposerKeyEvent, options: { running: boolean; pending: boolean }) {
  if (event.repeat || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229)
    return "none" satisfies ComposerKeyAction;
  if (event.key === "Escape") {
    return (
      options.running && !options.pending && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        ? "interrupt"
        : "none"
    ) satisfies ComposerKeyAction;
  }
  if (event.key === "Enter" && !event.altKey && !event.shiftKey) return "submit" satisfies ComposerKeyAction;
  return "none" satisfies ComposerKeyAction;
}

/**
 * Whether the composer may send to a sandbox, and whether that send wakes a retained workspace. The persisted stop
 * reason belongs to the rendered status only: once a poll reports another status, it is unknown until the page
 * re-renders. A Docker merge stop (`work_merged`) wakes from its retained idle checkpoint on send, like an idle pause.
 */
export function composerAdmission(
  sandbox: {
    provider: string;
    status: string;
    renderedStatus: string;
    renderedStatusReason: string | null;
    idlePaused: boolean;
    preservationNote: string | null;
    applicationSecretTainted?: boolean;
    expiresAt: string | null;
  },
  now: Date,
): { refusal: string | null; wakes: boolean } {
  const statusReason = sandbox.idlePaused
    ? "idle_paused"
    : sandbox.status === sandbox.renderedStatus
      ? sandbox.renderedStatusReason
      : null;
  const refusal = sandboxControlRefusal({ ...sandbox, statusReason }, now);
  const wakes = sandbox.status === "stopped" && refusal === null;
  return { refusal, wakes };
}

import type { Harness, SandboxStatus } from "@armada/core";
import type { ChatTurnModel } from "./chat-cache";
import { type ChatEvent, isActiveStatus } from "./events";
import { modelLabel } from "./template-fields";

const DEFAULT_MODEL_ALIAS = "default";
const DEFAULT_MODEL_LABEL = "Account default";

export function isDefaultModelAlias(model: string | null | undefined) {
  return typeof model === "string" && model.trim() === DEFAULT_MODEL_ALIAS;
}

function concreteModels(models: readonly (string | null | undefined)[] | null | undefined) {
  if (!models) return [];
  const seen = new Set<string>();
  const concrete: string[] = [];
  for (const raw of models) {
    const model = raw?.trim();
    if (!model || model === DEFAULT_MODEL_ALIAS || seen.has(model)) continue;
    seen.add(model);
    concrete.push(model);
  }
  return concrete;
}

export function displayedSandboxModel(
  harness: Harness,
  requestedModel: string | null | undefined,
  observedModels?: readonly (string | null | undefined)[] | null,
) {
  const requested = requestedModel?.trim() || null;
  if (requested && requested !== DEFAULT_MODEL_ALIAS) return requested;
  const executed = concreteModels(observedModels);
  if (executed.length > 0) return executed.join(", ");
  if (requested === DEFAULT_MODEL_ALIAS) {
    const label = modelLabel(harness, requested);
    return label === DEFAULT_MODEL_ALIAS ? DEFAULT_MODEL_LABEL : label;
  }
  return null;
}

export function costModelsLabel(models: readonly (string | null | undefined)[]) {
  const concrete = concreteModels(models);
  if (concrete.length > 0) return concrete.join(", ");
  return models.some(isDefaultModelAlias) ? DEFAULT_MODEL_LABEL : "Not reported";
}

export function turnModelLabel(model: string | null | undefined) {
  const trimmed = model?.trim();
  if (!trimmed) return "Model not reported";
  return isDefaultModelAlias(trimmed) ? DEFAULT_MODEL_LABEL : trimmed;
}

export function retainTurnDiagnostics(previous: ChatTurnModel | null, turn: ChatTurnModel | null, target?: string) {
  if (
    !target ||
    !turn?.state ||
    typeof turn.promptId !== "string" ||
    !turn.promptId ||
    turn.promptId === target ||
    previous?.promptId !== turn.promptId
  )
    return turn;
  const { requestedModel, observedModel, modelSelectionReason, modelSelectionMessage, rateLimit } = previous;
  return {
    requestedModel: requestedModel ?? null,
    observedModel: observedModel ?? null,
    modelSelectionReason: modelSelectionReason ?? null,
    modelSelectionMessage: modelSelectionMessage ?? null,
    ...(turn.state === "running" && rateLimit?.waiting ? { rateLimit } : {}),
    ...turn,
  };
}

export function refreshTurnWait(
  turn: ChatTurnModel | null,
  status: SandboxStatus,
  events: readonly ChatEvent[],
  now: number,
) {
  const wait = turn?.rateLimit;
  if (!turn || !wait?.waiting) return turn;
  const { promptId } = turn;
  if (!isActiveStatus(status) || !promptId || turn.state !== "running" || !(wait.retryAt > now))
    return { ...turn, rateLimit: null };

  const startedAt = wait.retryAt - wait.delayMs;
  const matchesTurn = (event: ChatEvent) => event.promptIdSource !== "native" && event.promptId === promptId;
  const marker = events.findLastIndex(
    (event) =>
      matchesTurn(event) && event.kind === "other" && event.type === "armada/modelRateLimit" && event.at === startedAt,
  );
  const progressed = events.some(
    (event, index) =>
      matchesTurn(event) &&
      (event.kind === "message" || (event.kind === "prompt" && event.status !== "running")) &&
      (marker >= 0 ? index > marker : event.at > startedAt),
  );
  if (progressed) return { ...turn, rateLimit: null };

  const seconds = Math.ceil((wait.retryAt - now) / 1000);
  const message = wait.message.replace(/ in \d+ s$/, ` in ${seconds} s`);
  return message === wait.message ? turn : { ...turn, rateLimit: { ...wait, message } };
}

export function turnModelDisplay(
  turnModel:
    | {
        requestedModel?: string | null;
        observedModel?: string | null;
        modelSelectionReason?: string | null;
        modelSelectionMessage?: string | null;
      }
    | null
    | undefined,
) {
  if (!turnModel) return null;
  const requested = turnModel.requestedModel?.trim() || null;
  const observed = turnModel.observedModel?.trim() || null;
  const concreteObserved = observed && !isDefaultModelAlias(observed) ? observed : null;
  if (
    isDefaultModelAlias(requested) &&
    concreteObserved &&
    turnModel.modelSelectionReason !== "model_selection_mismatch"
  ) {
    return { kind: "model" as const, model: concreteObserved };
  }
  if (turnModel.modelSelectionReason) {
    return {
      kind: "notice" as const,
      summary:
        turnModel.modelSelectionReason === "model_selection_mismatch"
          ? ("The agent used a different model" as const)
          : ("The model could not be verified" as const),
      requestedModel: isDefaultModelAlias(requested) ? DEFAULT_MODEL_LABEL : requested,
      observedModel: concreteObserved,
      message: turnModel.modelSelectionMessage ?? null,
    };
  }
  return concreteObserved ? { kind: "reported" as const, model: concreteObserved } : null;
}

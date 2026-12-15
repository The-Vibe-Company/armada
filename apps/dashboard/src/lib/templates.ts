import {
  type TemplateDefinition as CoreTemplateDefinition,
  type Harness,
  isHarness,
  isSandboxPlacementProvider,
  isSandboxProvider,
  MODEL_CATALOG,
  PROVIDER_LIMITS,
  resolveModelChoice,
  type SandboxPlacementProviderId,
  type SandboxProviderId,
  templateRefusalHelp,
  validateSkillPins,
} from "@armada/core";
import { templateAccountSteps } from "@armada/core/contract";
import { METERED_CREDENTIAL_KINDS } from "@armada/core/harnesses";
import { EFFORT_LABEL, HARNESS_LABELS } from "./labels.ts";
import { accountProblem, accountsFor, type LaunchAccounts } from "./model-accounts";
import { type ModelFields, modelChoice } from "./model-choice.ts";
import type { Bucket, ResourceState } from "./resource-list.ts";
import { skillLaunchFailure } from "./skills";

/**
 * The Templates page (#949, slice 6b of #906): launch presets as the control API's `templates/*` routes return them.
 * A template is a header (name, scope, current revision) and immutable numbered revisions, each freezing four
 * choices: a snapshot (a golden on one provider), tools (connection ids), the agent with its model and effort,
 * and readable variables (id and version). Secret bindings contain IDs and versions only, never values.
 */
export type TemplateScope = "personal" | "org";

export type TemplateHeader = {
  id: string;
  orgId: string;
  ownerId: string;
  scope: TemplateScope;
  name: string;
  currentRevision: number;
  createdAt: string;
  updatedAt: string;
};

type TemplateVariableBinding = { key: string; variableId: string; version: number };

/** The display parser omits the server-only golden binding, retaining the shared placement union. */
type DisplayDefinition<T> = T extends CoreTemplateDefinition ? Omit<T, "goldenBinding"> : never;
export type TemplateDefinition = DisplayDefinition<CoreTemplateDefinition>;

export type TemplateRevision = { id: string; revision: number; definition: TemplateDefinition };

/** A template with its current revision, or null when that revision could not be read. */
export type TemplateItem = TemplateHeader & { revision: Omit<TemplateRevision, "id"> | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_TEMPLATE_NAME = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const iso = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;

/** A list item or a mutation's `item`, kept only when well formed; a deleted template is not listed. */
export function parseTemplate(value: unknown): TemplateHeader | null {
  if (!isRecord(value)) return null;
  const { id, orgId, ownerId, scope, name, currentRevision, status } = value;
  const createdAt = iso(value.createdAt);
  const updatedAt = iso(value.updatedAt);
  if (
    !isId(id) ||
    !isId(orgId) ||
    !isId(ownerId) ||
    (scope !== "personal" && scope !== "org") ||
    typeof name !== "string" ||
    !name.trim() ||
    !isCount(currentRevision) ||
    status !== "active" ||
    !createdAt ||
    !updatedAt
  )
    return null;
  return { id, orgId, ownerId, scope, name: name.slice(0, MAX_TEMPLATE_NAME), currentRevision, createdAt, updatedAt };
}

/** A `get`'s `revision`: only the four choices are copied, never anything else the server might add. */
export function parseRevision(value: unknown): TemplateRevision | null {
  if (!isRecord(value) || !isId(value.id) || !isCount(value.revision)) return null;
  const definition = parseTemplateDefinition(value.definition);
  return definition ? { id: value.id, revision: value.revision, definition } : null;
}

function parseTemplateDefinition(d: unknown) {
  if (!isRecord(d)) return null;
  const provider = d.provider;
  if (!isSandboxPlacementProvider(provider)) return null;
  let placement:
    | Pick<Extract<TemplateDefinition, { provider: SandboxProviderId }>, "provider" | "goldenId">
    | Pick<Extract<TemplateDefinition, { hostId: string }>, "provider" | "goldenId" | "hostId" | "snapshotId">;
  if (isSandboxProvider(provider)) {
    if (!isId(d.goldenId)) return null;
    placement = { provider, goldenId: d.goldenId };
  } else {
    if (d.goldenId !== null || !isId(d.hostId) || (d.snapshotId !== undefined && !isId(d.snapshotId))) return null;
    placement = {
      provider,
      goldenId: null,
      hostId: d.hostId,
      ...(d.snapshotId === undefined ? {} : { snapshotId: d.snapshotId }),
    };
  }
  if (
    !isHarness(d.harness) ||
    typeof d.model !== "string" ||
    typeof d.reasoningEffort !== "string" ||
    !Array.isArray(d.connections) ||
    !d.connections.every(isId) ||
    !Array.isArray(d.variables)
  )
    return null;
  const variables: TemplateVariableBinding[] = [];
  for (const binding of d.variables) {
    if (!isRecord(binding) || typeof binding.key !== "string" || !isId(binding.variableId) || !isCount(binding.version))
      return null;
    variables.push({ key: binding.key, variableId: binding.variableId, version: binding.version });
  }
  const secrets: NonNullable<TemplateDefinition["secrets"]> = [];
  if (d.secrets !== undefined && !Array.isArray(d.secrets)) return null;
  for (const b of (d.secrets ?? []) as unknown[]) {
    if (!isRecord(b) || typeof b.key !== "string" || !isId(b.secretId) || !isCount(b.version)) return null;
    secrets.push({ key: b.key, secretId: b.secretId, version: b.version });
  }
  const skills = Array.isArray(d.skills) ? d.skills.filter((skill): skill is string => typeof skill === "string") : [];
  const account = isRecord(d.modelAccount) ? d.modelAccount : null;
  const modelAccount =
    account && isId(account.id) && isCount(account.version) ? { id: account.id, version: account.version } : undefined;
  const steps = d.accountSteps === undefined ? undefined : templateAccountSteps.safeParse(d.accountSteps);
  if (steps && (!steps.success || d.modelAccount !== undefined)) return null;
  return {
    ...placement,
    harness: d.harness,
    model: d.model,
    reasoningEffort: d.reasoningEffort,
    connections: [...d.connections],
    variables,
    ...(secrets.length ? { secrets } : {}),
    skills,
    ...(modelAccount ? { modelAccount } : {}),
    ...(steps ? { accountSteps: steps.data } : {}),
  } satisfies TemplateDefinition;
}

export function parseListedTemplate(value: unknown) {
  if (!isRecord(value)) return null;
  const header = parseTemplate(value);
  if (!header) return null;
  const definition = parseTemplateDefinition(value.currentDefinition);
  return { ...header, revision: definition ? { revision: header.currentRevision, definition } : null };
}

/** What a template refers to, as the viewer sees it now. A list that could not be read is null: nothing is judged. */
export type TemplateLookups = {
  hosts?: readonly { id: string; name: string | null }[];
  snapshots?: readonly { id: string; name: string; hostId: string; visibility: string; status: string }[];
  accounts?: LaunchAccounts;
  goldens: readonly {
    id: string;
    name: string;
    provider: SandboxProviderId;
    visibility: "org" | "private";
    ready: boolean;
  }[];
  connections: readonly { id: string; name: string; scope: TemplateScope; status: string }[] | null;
  secrets?:
    | readonly {
        id: string;
        name: string;
        scope: TemplateScope;
        version: number;
        status: string;
        expiresAt?: string | null;
      }[]
    | null;
  variables: readonly { id: string; name: string; scope: TemplateScope; version: number; status: string }[] | null;
};

type TemplateProblem = { kind: "environment" | "tool" | "variable" | "secret"; text: string };

/**
 * Why a launch from this revision would be refused, as far as the viewer can tell from what is listed. Only a fact
 * read from a list is a problem: a list that could not be read raises nothing (no false alarms).
 */
export function templateProblems(definition: TemplateDefinition, lookups: TemplateLookups): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const golden = lookups.goldens.find((row) => row.id === definition.goldenId);
  if (definition.goldenId !== null && (!golden || golden.provider !== definition.provider))
    problems.push({ kind: "environment", text: "Its snapshot was removed or is no longer visible to you." });
  else if (definition.goldenId !== null && golden && !golden.ready)
    problems.push({ kind: "environment", text: `${golden.name} has no snapshot yet.` });
  if (lookups.connections)
    for (const id of definition.connections) {
      const tool = lookups.connections.find((row) => row.id === id);
      if (!tool) problems.push({ kind: "tool", text: "A tool was removed or is no longer visible to you." });
      else if (tool.status !== "connected")
        problems.push({ kind: "tool", text: `${tool.name} is not connected: reconnect it in Tools.` });
    }
  if (lookups.variables)
    for (const binding of definition.variables) {
      const variable = lookups.variables.find((row) => row.id === binding.variableId);
      if (variable?.status !== "active")
        problems.push({ kind: "variable", text: `${binding.key} was revoked or deleted.` });
      else if (variable.version !== binding.version)
        problems.push({
          kind: "variable",
          text: `${variable.name} changed since this version: save a new version to use its new value.`,
        });
    }
  if (lookups.secrets)
    for (const binding of definition.secrets ?? []) {
      const secret = lookups.secrets.find((row) => row.id === binding.secretId);
      if (!secret || secret.status !== "active" || (secret.expiresAt && Date.parse(secret.expiresAt) <= Date.now()))
        problems.push({
          kind: "secret",
          text: `${binding.key} is expired, revoked, removed or inaccessible. Save a new version.`,
        });
      else if (secret.version !== binding.version)
        problems.push({ kind: "secret", text: `${binding.key} changed since this version: save a new version.` });
    }
  return problems.filter(
    (problem, index) =>
      problems.findIndex((other) => other.kind === problem.kind && other.text === problem.text) === index,
  );
}

/** A template's row state: ready to launch, or what needs the viewer first. */
export function templateState(
  item: Pick<TemplateItem, "revision">,
  lookups: TemplateLookups,
): ResourceState & { bucket: Bucket; problems: TemplateProblem[] } {
  if (!item.revision) return { bucket: "rest", tone: "neutral", label: "Details unavailable", problems: [] };
  const problems = templateProblems(item.revision.definition, lookups);
  if (problems.length === 0) return { bucket: "ready", tone: "success", label: "Ready", problems };
  const first = problems[0]?.kind;
  const label =
    first === "environment"
      ? "Snapshot unavailable"
      : first === "tool"
        ? "Tool not ready"
        : first === "secret"
          ? "Secret changed"
          : "Variable changed";
  return { bucket: "action", tone: "warning", label, problems };
}

/** The model's name as the catalog says it, or its id. */
export function modelLabel(harness: Harness, model: string): string {
  return MODEL_CATALOG[harness].models.find((option) => option.id === model)?.label ?? model;
}

/** "Claude Code · Opus 5.5 · High": the agent, model and effort of a revision. */
export function agentSummary(definition: Pick<TemplateDefinition, "harness" | "model" | "reasoningEffort">): string {
  return [
    HARNESS_LABELS[definition.harness],
    modelLabel(definition.harness, definition.model),
    EFFORT_LABEL[definition.reasoningEffort] ?? definition.reasoningEffort,
  ].join(" · ");
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Who can launch it: the row's fact. */
export function templateAudience(scope: TemplateScope, orgName: string): string {
  return scope === "personal" ? "Only you" : `Everyone in ${orgName}`;
}

/** Who may publish or delete it: its owner for a personal one, an admin for an org one (the server's rule). */
export function canManageTemplate(
  item: Pick<TemplateHeader, "scope" | "ownerId">,
  viewer: { userId: string; admin: boolean },
): boolean {
  return item.scope === "org" ? viewer.admin : item.ownerId === viewer.userId;
}

/** The create/edit form, as submitted. `variables` are variable ids; each binds under the variable's own name. */
export type TemplateFormFields = {
  name: string;
  scope: string;
  goldenId: string;
  placement?: string;
  harness: string;
  connections: readonly string[];
  variables: readonly string[];
  skills?: readonly string[];
  secrets?: readonly string[];
  credential?: string;
  accountSteps?: string;
} & ModelFields;

export type TemplateRequest = { name: string; scope: TemplateScope; definition: Record<string, unknown> };

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The control API's `{name, scope, definition}` from the form, checked against what the viewer can see, so each
 * refusal is said in words before sending (the server's own is a generic "Invalid template request."). An org
 * template may only use org resources; the server checks every reference again.
 */
export function templateRequest(
  fields: TemplateFormFields,
  lookups: TemplateLookups,
  /** The revision a new one starts from: its unreadable selections block, its variable keys are kept. */
  previous?: Pick<TemplateDefinition, "connections" | "variables" | "secrets" | "skills" | "accountSteps">,
): Parsed<TemplateRequest> {
  const lost = previous ? unreadableSelections(previous, lookups) : null;
  if (lost) return { ok: false, error: lost };
  const name = fields.name.trim();
  if (!name) return { ok: false, error: "Name the template." };
  if (name.length > MAX_TEMPLATE_NAME) return { ok: false, error: `Use at most ${MAX_TEMPLATE_NAME} characters.` };
  if (name.includes("\0")) return { ok: false, error: "The name cannot contain a NUL character." };
  if (fields.scope !== "personal" && fields.scope !== "org") return { ok: false, error: "Choose who can use it." };
  const scope = fields.scope;
  const golden = lookups.goldens.find((row) => row.id === fields.goldenId);
  let placement: Record<string, unknown>;
  if (fields.placement) {
    const [hostId, snapshotId, extra] = fields.placement.split(":");
    const host = lookups.hosts?.find((row) => row.id === hostId);
    const snapshot = snapshotId
      ? lookups.snapshots?.find((row) => row.id === snapshotId && row.hostId === hostId)
      : null;
    if (extra !== undefined || !host || (snapshotId && !snapshot))
      return { ok: false, error: "Choose an available server and snapshot." };
    if (snapshot && (snapshot.status !== "ready" || (scope === "org" && snapshot.visibility !== "org")))
      return { ok: false, error: "Choose a ready snapshot shared with everyone who can use this template." };
    placement = { provider: "docker", hostId, ...(snapshotId ? { snapshotId } : {}) };
  } else {
    if (!golden) return { ok: false, error: "Choose a snapshot." };
    if (!golden.ready) return { ok: false, error: `${golden.name} has no snapshot yet: build it first.` };
    if (scope === "org" && golden.visibility !== "org")
      return { ok: false, error: `${golden.name} is private: an organization template needs a shared snapshot.` };
    placement = { goldenId: golden.id, provider: golden.provider };
  }
  const model = modelChoice(fields.harness, fields);
  if (!model.ok) return model;
  let modelAccount: TemplateDefinition["modelAccount"];
  if (fields.credential) {
    const accounts = lookups.accounts;
    if (accounts?.state !== "ready")
      return { ok: false, error: "Model accounts could not be read. Refresh and try again." };
    const account = accountsFor(accounts.accounts, model.args.harness).find((row) => row.id === fields.credential);
    if (!account || accountProblem(account, accounts.now))
      return { ok: false, error: "The chosen model account is unavailable for this agent. Choose another account." };
    if (scope === "org" && account.scope !== "org")
      return { ok: false, error: "Organization templates use organization model accounts only." };
    modelAccount = { id: account.id, version: account.version };
  }
  if (previous?.accountSteps && fields.accountSteps === undefined)
    return { ok: false, error: "Reload the template to confirm its account order." };
  let accountSteps: TemplateDefinition["accountSteps"];
  if (fields.accountSteps) {
    if (modelAccount) return { ok: false, error: "Choose one account or an ordered list." };
    if (lookups.accounts?.state !== "ready")
      return { ok: false, error: "Model accounts could not be read. Refresh and try again." };
    try {
      accountSteps = templateAccountSteps.parse(JSON.parse(fields.accountSteps));
    } catch {
      return { ok: false, error: "Choose an account for each step and enter percentages above 0 and up to 100." };
    }
    const available = accountsFor(lookups.accounts.accounts, model.args.harness);
    const seen = new Set<string>();
    for (const [index, step] of accountSteps.entries()) {
      const account = available.find((row) => row.id === step.credentialId);
      const label = `Step ${index + 1}`;
      if (
        !account ||
        account.borrowed ||
        account.version !== step.credentialVersion ||
        accountProblem(account, lookups.accounts.now) ||
        (scope === "org" && account.scope !== "org")
      )
        return { ok: false, error: `${label} needs an available account. Select it again to use the current version.` };
      if (step.thresholdPercent !== undefined && METERED_CREDENTIAL_KINDS.includes(account.kind))
        return { ok: false, error: `${label} uses an API key. Set a USD budget instead of a percentage.` };
      const choice = step.model ?? model.args.model;
      const key = JSON.stringify([account.id, choice]);
      if (seen.has(key)) return { ok: false, error: `${label} repeats a previous account and model.` };
      seen.add(key);
      try {
        resolveModelChoice(model.args.harness, { model: choice, reasoningEffort: model.args.reasoningEffort });
      } catch {
        return { ok: false, error: `${label} needs a model that supports this agent and reasoning effort.` };
      }
    }
  }
  const skills = fields.skills ?? previous?.skills ?? [];
  try {
    validateSkillPins(skills);
  } catch {
    return {
      ok: false,
      error: "Choose at most 20 distinct skills pinned to exact versions. Armada tools are managed automatically.",
    };
  }

  const connections = [...new Set(fields.connections)];
  if (connections.length > 0 && !lookups.connections)
    return { ok: false, error: "Tools could not be read. Refresh and try again." };
  for (const id of connections) {
    const tool = lookups.connections?.find((row) => row.id === id);
    if (!tool) return { ok: false, error: "A chosen tool is no longer available. Refresh and try again." };
    if (scope === "org" && tool.scope !== "org")
      return { ok: false, error: `${tool.name} is personal: an organization template uses organization tools only.` };
    if (tool.status !== "connected")
      return { ok: false, error: `${tool.name} is not connected. Reconnect it in Tools, or leave it out.` };
  }

  const ids = [...new Set(fields.variables)];
  if (ids.length > 0 && !lookups.variables)
    return { ok: false, error: "Variables could not be read. Refresh and try again." };
  if (ids.length > 64) return { ok: false, error: "A template takes at most 64 variables." };
  const variables: TemplateVariableBinding[] = [];
  for (const id of ids) {
    const variable = lookups.variables?.find((row) => row.id === id);
    if (variable?.status !== "active")
      return { ok: false, error: "A chosen variable is no longer available. Refresh and try again." };
    if (scope === "org" && variable.scope !== "org")
      return {
        ok: false,
        error: `${variable.name} is personal: an organization template uses organization variables only.`,
      };
    // A variable the revision already binds keeps every key it is bound under, even ones that differ from the
    // variable's name; a newly chosen one is bound under its name.
    const retained = previous?.variables.filter((binding) => binding.variableId === id).map((binding) => binding.key);
    for (const key of retained?.length ? retained : [variable.name]) {
      if (variables.some((binding) => binding.key === key))
        return { ok: false, error: `Two chosen variables would both be ${key}: keep one.` };
      variables.push({ key, variableId: variable.id, version: variable.version });
    }
  }
  const secrets: NonNullable<TemplateDefinition["secrets"]> = [];
  const secretIds = [...new Set(fields.secrets ?? [])];
  if (secretIds.length > 64) return { ok: false, error: "A template takes at most 64 secrets." };
  for (const id of secretIds) {
    const secret = lookups.secrets?.find((row) => row.id === id);
    if (!secret || secret.status !== "active" || (secret.expiresAt && Date.parse(secret.expiresAt) <= Date.now()))
      return { ok: false, error: "A chosen secret is unavailable. Refresh and try again." };
    if (scope === "org" && secret.scope !== "org")
      return { ok: false, error: "Organization templates use organization secrets only." };
    const kept = previous?.secrets?.filter((b) => b.secretId === id).map((b) => b.key);
    for (const key of kept?.length ? kept : [secret.name]) {
      if (variables.some((b) => b.key === key) || secrets.some((b) => b.key === key))
        return { ok: false, error: "Chosen variables and secrets must use different environment names." };
      secrets.push({ key, secretId: id, version: secret.version });
    }
  }
  if (variables.length > 64) return { ok: false, error: "A template takes at most 64 variables." };

  return {
    ok: true,
    value: {
      name,
      scope,
      definition: {
        ...placement,
        harness: model.args.harness,
        model: model.args.model,
        reasoningEffort: model.args.reasoningEffort,
        ...(modelAccount ? { modelAccount } : {}),
        ...(accountSteps ? { accountSteps } : {}),
        ...(connections.length ? { connections } : {}),
        ...(variables.length ? { variables } : {}),
        ...(skills.length ? { skills: [...skills] } : {}),
        ...(secrets.length ? { secrets } : {}),
      },
    },
  };
}

/**
 * Why a new revision cannot be published from this page now: a list it needs could not be read, so the tools or
 * variables the current revision uses would be dropped without the person seeing them. Null when nothing is lost.
 */
export function unreadableSelections(
  previous: Pick<TemplateDefinition, "connections" | "variables" | "secrets">,
  lookups: Pick<TemplateLookups, "connections" | "variables" | "secrets">,
): string | null {
  if (previous.connections.length > 0 && !lookups.connections)
    return "Tools could not be read, so this version's tools would be lost. Refresh and try again.";
  if (previous.secrets?.length && !lookups.secrets) return "Secrets could not be read. Refresh before publishing.";
  if (previous.variables.length > 0 && !lookups.variables)
    return "Variables could not be read, so this version's variables would be lost. Refresh and try again.";
  return null;
}

/** Why a launch was refused, in words, from the server's value-free reason code. */
export function launchReason(reason: string | null | undefined): string {
  if (reason === "account_low_quota")
    return "The usage threshold has been reached. Wait for a reset or edit the template’s account order.";
  if (reason?.startsWith("skillpack_")) return skillLaunchFailure(reason);
  return templateRefusalHelp(reason);
}

/**
 * A control API refusal in words. The template service's messages are deliberately generic, so the page says what
 * each one means here; a `Template launch refused: <reason>.` names its reason.
 */
export function templateFailure(status: number | undefined, message: string, code?: string): string {
  if (
    [
      "missing_credential",
      "credential_refused",
      "credential_busy",
      "account_low_quota",
      "budget_exhausted",
      "budget_unavailable",
      "pricing_unknown",
    ].includes(code ?? "")
  )
    return launchReason(code);
  const refused = /^Template launch refused: ([a-z_]+)\.$/.exec(message);
  if (refused) return launchReason(refused[1]);
  switch (status) {
    case 401:
      return "This session cannot access templates. Sign in again, then reload Templates.";
    case 400:
      return "The server refused this template. Check the snapshot, tools and variables, then try again.";
    case 403:
      return message === "Template administrator permission required."
        ? "Only an admin changes organization templates."
        : "You no longer have access to templates in this organization. Refresh the page.";
    case 404:
      return "This template no longer exists. Refresh the page.";
    case 409:
      if (message === "Request key already used with a different request.")
        return "This launch is still being confirmed. Close the dialog and check Sandboxes before launching again.";
      if (message === "Template name or request key already exists.")
        return "A template with this name already exists for the same people. Choose another name.";
      return "Someone published a newer version since this page loaded. Refresh and try again.";
    case 503:
      return "Templates are not available on this Armada server right now.";
    default:
      return "The template request could not be confirmed. Reload Templates or check Sandboxes before trying again.";
  }
}

/** What a `templates/launch` answered: the sandbox it started, a definite refusal, or an outcome not known yet. */
export type LaunchOutcome =
  | { state: "succeeded"; id: string }
  | {
      state: "failed";
      reason: string;
      message?: string;
    }
  | { state: "reconciling"; id: string | null; reason?: string; message?: string };

export function parseLaunchOutcome(value: unknown): LaunchOutcome | null {
  if (!isRecord(value)) return null;
  if (value.state === "succeeded" && isId(value.id)) return { state: "succeeded", id: value.id };
  if (value.state === "failed")
    return {
      state: "failed",
      reason: typeof value.reason === "string" ? value.reason : "",
      ...(typeof value.message === "string" ? { message: value.message } : {}),
    };
  // Claimed, allocating or reconciling: a sandbox may exist. Never reported as a failure that invites a new launch.
  if (typeof value.state === "string")
    return {
      state: "reconciling",
      id: isId(value.id) ? value.id : null,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(typeof value.message === "string" ? { message: value.message } : {}),
    };
  return null;
}

/** A launch's idempotency key: one per opening of the dialog, so a retry after a lost answer starts nothing new. */
export const REQUEST_KEY = /^dashboard:[0-9a-f-]{36}$/;
export const newRequestKey = () => `dashboard:${crypto.randomUUID()}`;

/** The lifetimes offered at launch, within the provider's limit. Empty: the server's default. */
export function ttlOptions(provider: SandboxPlacementProviderId): { value: string; label: string }[] {
  return [
    { value: "", label: "Default (4 hours)" },
    { value: "3600", label: "1 hour" },
    { value: "28800", label: "8 hours" },
    { value: "86400", label: "24 hours" },
    { value: "604800", label: "7 days" },
  ].filter((option) => !option.value || Number(option.value) <= PROVIDER_LIMITS[provider].maxTtlSeconds);
}

/** The launch form's lifetime, checked against the provider's limit; undefined is the server's default. */
export function ttlChoice(value: string, provider: SandboxPlacementProviderId): Parsed<number | undefined> {
  if (!value) return { ok: true, value: undefined };
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > PROVIDER_LIMITS[provider].maxTtlSeconds)
    return {
      ok: false,
      error: `Choose how long it runs, up to ${PROVIDER_LIMITS[provider].maxTtlLabel}.`,
    };
  return { ok: true, value: seconds };
}

/**
 * Named model accounts as the dashboard sees them: the safe DTO of the control API (#603) and the rules the Harness page and the launch dialog apply to them. These are narrow app
 * interfaces matching the published contract, so the dashboard compiles on its own; no DTO carries a token, a
 * refresh token or auth state, and the parsers keep only the named fields, so nothing else is ever rendered.
 */
import type { AgentDefault, ConnectionModelInfo, Harness } from "@armada/core";
import {
  HARNESS_CATALOG,
  HARNESSES,
  harnessesForCredential,
  harnessForCredential,
  isRecord as isRow,
  MODEL_CREDENTIAL_KINDS,
} from "@armada/core";
import { borrowRemainingPercent } from "@armada/core/account-borrows";
import { API_BUDGET_KINDS, METERED_CREDENTIAL_KINDS } from "@armada/core/harnesses";
import { findLowQuotaBlockingWindow, type QuotaWindow, selectPrimaryQuotaWindows } from "@armada/core/model-quota";
import { type BorrowedAccountMeta, parseBorrowedAccountMeta } from "./account-borrows.ts";
import type { ControlError } from "./control.ts";

export const ACCOUNT_KINDS = MODEL_CREDENTIAL_KINDS;
/** #603's account statuses; any other value reads as `unknown` rather than as working. */
const ACCOUNT_STATUSES = ["active", "revoked", "deleted", "unknown"] as const;
const ACCOUNT_SCOPES = ["user", "org"] as const;

export type AccountKind = (typeof ACCOUNT_KINDS)[number];
type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
export type AccountScope = (typeof ACCOUNT_SCOPES)[number];

type MonthlySpend = { periodStart: string; usd: string; unpricedTurns: number };

export interface ModelAccount {
  monthlySpend?: MonthlySpend;
  maxAgents?: number | null;
  modelLimits?: Record<string, number>;
  modelCounts?: Record<string, { runningAgents: number; waitingAgents: number }>;
  runningAgents?: number;
  waitingAgents?: number;
  rateLimited?: boolean;
  exhaustedUntil?: string;
  id: string;
  scope: AccountScope;
  kind: AccountKind;
  name: string;
  /** The default of its scope for its harness. */
  isDefault: boolean;
  status: AccountStatus;
  expiresAt: string | null;
  updatedAt: string;
  /** Compare-and-swap version: every mutation names the version the person saw. */
  version: number;
  /** The models a custom connection declares (#1483), read separately; absent for every other account. */
  models?: ConnectionModelInfo[];
  canMakePrivate?: boolean;
  shareQuotaWithOrg?: boolean;
  borrowed?: BorrowedAccountMeta;
  quota?: AccountUsage;
}

type KindInfo = {
  label: string;
  harness: Harness;
  harnessLabel: string;
  /** A subscription bills a plan; an API key bills usage. */
  billing: "subscription" | "api";
  /** What to paste and where it comes from. */
  valueLabel: string;
  hint: string;
};

const KIND_PRESENTATION: Record<AccountKind, Omit<KindInfo, "harness" | "harnessLabel">> = {
  claude_oauth: {
    label: "Claude subscription",
    billing: "subscription",
    valueLabel: "OAuth token",
    hint: "Run claude setup-token on your machine, sign in, and paste the token it prints.",
  },
  morph: {
    label: "Morph",
    billing: "api",
    valueLabel: "API key",
    hint: "One Morph key for Claude Code, Codex and OpenCode.",
  },
  zai: {
    label: "Z.ai Coding Plan",
    billing: "subscription",
    valueLabel: "Coding Plan API key",
    hint: "From z.ai (API Keys → Coding Plan). Powers Claude Code and OpenCode with GLM coding models.",
  },
  anthropic: {
    label: "Anthropic API key",
    billing: "api",
    valueLabel: "API key",
    hint: "From console.anthropic.com. Billed per token.",
  },
  codex_auth: {
    label: "ChatGPT subscription",
    billing: "subscription",
    valueLabel: "auth.json",
    hint: "Run codex login on your machine, sign in with ChatGPT, and paste the content of ~/.codex/auth.json.",
  },
  openai: {
    label: "OpenAI API key",
    billing: "api",
    valueLabel: "API key",
    hint: "From platform.openai.com. Billed per token.",
  },
  antigravity: {
    label: HARNESS_CATALOG.antigravity.label,
    billing: "api",
    valueLabel: "Gemini API key",
    hint: "Use a Gemini Developer API key. Available on Modal and Docker hosts.",
  },
  opencode: {
    label: "OpenCode API key",
    billing: "api",
    valueLabel: "API key",
    hint: "An OpenCode plan key from opencode.ai, or a DeepSeek, OpenRouter or other OpenAI-compatible connection. Modal, Docker hosts, or Boat with the Armada runtime.",
  },
};

export const KIND_INFO = Object.fromEntries(
  ACCOUNT_KINDS.map((kind) => {
    const harness = harnessForCredential(kind);
    if (!harness) throw Error("Unknown model credential");
    return [
      kind,
      {
        ...KIND_PRESENTATION[kind],
        harness,
        harnessLabel: harnessesForCredential(kind)
          .map((id) => HARNESS_CATALOG[id].label)
          .join(" and "),
      },
    ];
  }),
) as Record<AccountKind, KindInfo>;

const ACCOUNT_PROBLEM_LABELS: Record<Exclude<AccountStatus, "active">, string> = {
  revoked: "Revoked",
  deleted: "Removed",
  unknown: "Status unknown",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** #603 accepts 1 to 120 characters. */
export const MAX_ACCOUNT_NAME = 120;

type Row = Record<string, unknown>;

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isoOrNull(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function parseMonthlySpend(value: unknown) {
  if (!isRow(value)) return;
  const { periodStart, usd, unpricedTurns } = value;
  if (
    typeof periodStart !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(periodStart) ||
    typeof usd !== "string" ||
    !/^\d+(?:\.\d+)?$/.test(usd) ||
    typeof unpricedTurns !== "number" ||
    !Number.isSafeInteger(unpricedTurns) ||
    unpricedTurns < 0
  )
    return;
  return { periodStart, usd, unpricedTurns };
}

export function monthlyApiSpendLabel({ kind, monthlySpend }: ModelAccount) {
  if (kind !== "openai" && kind !== "anthropic" && kind !== "opencode") return null;
  const unpriced = monthlySpend?.unpricedTurns ?? 0;
  const usd = monthlySpend && (monthlySpend.usd !== "0" || unpriced === 0) ? monthlySpend.usd : "—";
  const note = unpriced ? ` (${unpriced} unpriced ${unpriced === 1 ? "turn" : "turns"})` : "";
  return `API: ${usd} USD this month${note}`;
}

/** An account DTO, or null when it does not match the contract. An unknown status reads as `unknown`. */
export function parseAccount(value: unknown): ModelAccount | null {
  if (!isRow(value)) return null;
  if (typeof value.id !== "string" || !UUID.test(value.id)) return null;
  if (!oneOf(ACCOUNT_SCOPES, value.scope) || !oneOf(ACCOUNT_KINDS, value.kind)) return null;
  const name = text(value.name, MAX_ACCOUNT_NAME);
  const expiresAt = isoOrNull(value.expiresAt);
  const exhaustedUntil = isoOrNull(value.exhaustedUntil);
  const updatedAt = isoOrNull(value.updatedAt);
  if (!name || expiresAt === undefined || !updatedAt) return null;
  if (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 0) return null;
  const monthlySpend = parseMonthlySpend(value.monthlySpend);
  const quota = parseAccountQuota(value.quota, value.id, value.version);
  const borrowed = parseBorrowedAccountMeta(value.borrowed);
  return {
    ...(monthlySpend ? { monthlySpend } : {}),
    ...(quota ? { quota } : {}),
    ...(borrowed ? { borrowed } : {}),
    id: value.id,
    scope: value.scope,
    kind: value.kind,
    name,
    isDefault: value.isDefault === true,
    status: oneOf(ACCOUNT_STATUSES, value.status) ? value.status : "unknown",
    expiresAt,
    ...(exhaustedUntil ? { exhaustedUntil } : {}),
    updatedAt,
    version: value.version,
    maxAgents: typeof value.maxAgents === "number" ? value.maxAgents : null,
    modelLimits: isRow(value.modelLimits)
      ? Object.fromEntries(
          Object.entries(value.modelLimits).filter(
            (entry): entry is [string, number] =>
              typeof entry[1] === "number" && Number.isSafeInteger(entry[1]) && entry[1] > 0,
          ),
        )
      : {},
    modelCounts: isRow(value.modelCounts)
      ? Object.fromEntries(
          Object.entries(value.modelCounts).flatMap(([model, counts]) =>
            isRow(counts) && typeof counts.runningAgents === "number" && typeof counts.waitingAgents === "number"
              ? [[model, { runningAgents: counts.runningAgents, waitingAgents: counts.waitingAgents }]]
              : [],
          ),
        )
      : {},
    runningAgents: typeof value.runningAgents === "number" ? value.runningAgents : 0,
    ...(typeof value.waitingAgents === "number" ? { waitingAgents: value.waitingAgents } : {}),
    ...(typeof value.rateLimited === "boolean" ? { rateLimited: value.rateLimited } : {}),
    ...(typeof value.canMakePrivate === "boolean" ? { canMakePrivate: value.canMakePrivate } : {}),
    ...(typeof value.shareQuotaWithOrg === "boolean" ? { shareQuotaWithOrg: value.shareQuotaWithOrg } : {}),
  };
}

/**
 * `creds/list {org}`'s `{user: [...], orgs: [{id, credentials: [...]}]}`, reduced to the model accounts of the
 * viewer and of that one org. A row without the account fields (a hosting key, an older server) is not an account
 * and is left out; scope comes from where the row sits, never from the row itself.
 */
export function accountsFromList(
  payload: unknown,
  org: string,
): { accounts: ModelAccount[]; legacy: boolean; defaults?: AgentDefault[] } {
  const record = isRow(payload) ? payload : {};
  let legacy = false;
  const rows = (items: unknown, scope: AccountScope) =>
    (Array.isArray(items) ? items : [])
      .map((item) => {
        if (typeof item !== "object" || item === null) return null;
        const share = scope === "org" ? { shareQuotaWithOrg: undefined } : {};
        const account = parseAccount({ ...item, scope, borrowed: undefined, ...share });
        // A model credential without an id is a row from a server older than named accounts.
        if (!account && oneOf(ACCOUNT_KINDS, (item as { kind?: unknown }).kind) && !("id" in item)) legacy = true;
        return account;
      })
      .filter((row): row is ModelAccount => row !== null);
  const borrowed = (Array.isArray(record.borrowed) ? record.borrowed : [])
    .map((item) =>
      isRow(item) && parseBorrowedAccountMeta(item.borrowed)
        ? parseAccount({ ...item, scope: "user", isDefault: false, shareQuotaWithOrg: undefined })
        : null,
    )
    .filter((row): row is ModelAccount => row !== null);
  const orgs = Array.isArray(record.orgs) ? record.orgs : [];
  const mine = orgs.find((item) => isRow(item) && item.id === org);
  const accounts = [
    ...rows(record.user, "user"),
    ...rows(isRow(mine) ? mine.credentials : undefined, "org"),
    ...borrowed,
  ];
  const defaults = Array.isArray(record.defaults)
    ? record.defaults.filter(
        (row): row is AgentDefault =>
          isRow(row) &&
          HARNESSES.includes(row.harness as Harness) &&
          (row.credentialId === null || (typeof row.credentialId === "string" && UUID.test(row.credentialId))) &&
          (row.model === null || (typeof row.model === "string" && row.model.length > 0 && row.model.length <= 256)),
      )
    : undefined;
  return { accounts, legacy, ...(defaults ? { defaults } : {}) };
}

/** A name for an account: trimmed, one line, short enough to read in a select. */
export function checkAccountName(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const value = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!value) return { ok: false, error: "Give the account a name, such as Work or Personal." };
  if (value.length > MAX_ACCOUNT_NAME)
    return { ok: false, error: `Keep the name under ${MAX_ACCOUNT_NAME} characters.` };
  return { ok: true, value };
}

export const MAX_ACCOUNT_AGENTS = 2_147_483_647;

export function parseAccountAgentLimit(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return /^[1-9][0-9]*$/.test(trimmed) && value <= MAX_ACCOUNT_AGENTS ? value : undefined;
}

/** The kind's label when it adds something: a migrated account is often named after its kind already. */
export function kindNote(account: Pick<ModelAccount, "kind" | "name">): string | null {
  const label = KIND_INFO[account.kind].label;
  return account.name.toLowerCase() === label.toLowerCase() ? null : label;
}

/** The Harness page (#805): the coding harnesses and their subscriptions. It was `/credentials`, which redirects. */
export const HARNESS_PATH = "/harness";

/** The harness sections of the Harness page and the add dialog, in this order. */
export const HARNESS_ORDER: readonly Harness[] = HARNESSES;

export function accountsFor(accounts: readonly ModelAccount[], harness: Harness): ModelAccount[] {
  return accounts.filter((account) => harnessesForCredential(account.kind).includes(harness));
}

/** Why a launch cannot use an account now, in a word or two ("expired", "removed"), or null when it can. */
export function accountProblem(
  account: Pick<ModelAccount, "status" | "expiresAt" | "borrowed">,
  now: number,
): string | null {
  if (account.status !== "active") return ACCOUNT_PROBLEM_LABELS[account.status].toLowerCase();
  if (account.expiresAt !== null && Date.parse(account.expiresAt) <= now) return "expired";
  if (account.borrowed) {
    if (Date.parse(account.borrowed.expiresAt) <= now) return "expired";
    if (borrowRemainingPercent(account.borrowed) <= 0) return "exhausted";
  }
  return null;
}

type AccountState = {
  /** The state in plain words, as the row's state cell says it. */
  label: string;
  tone: "ok" | "warn" | "error";
  /** The account cannot run now: its row leads the list and offers Reconnect. */
  needsAction: boolean;
};

/** What an account's row says about it: ready to launch, or why not. */
export function accountState(
  account: Pick<ModelAccount, "status" | "expiresAt" | "borrowed">,
  now: number,
): AccountState {
  const problem = accountProblem(account, now);
  if (problem === null) return { label: "Ready", tone: "ok", needsAction: false };
  if (account.status === "unknown") return { label: ACCOUNT_PROBLEM_LABELS.unknown, tone: "warn", needsAction: true };
  return { label: problem.charAt(0).toUpperCase() + problem.slice(1), tone: "error", needsAction: true };
}

/**
 * The order of one harness's list (#805, the Build skeleton of #808): accounts that need action first, then the
 * default, then yours before the org's, then by name.
 */
export function orderAccounts(accounts: readonly ModelAccount[], now: number): ModelAccount[] {
  return [...accounts].sort(
    (a, b) =>
      Number(accountProblem(b, now) !== null) - Number(accountProblem(a, now) !== null) ||
      Number(Boolean(a.borrowed)) - Number(Boolean(b.borrowed)) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      (a.scope === b.scope ? 0 : a.scope === "user" ? -1 : 1) ||
      a.name.localeCompare(b.name),
  );
}

export function isUsable(account: ModelAccount, now: number): boolean {
  return accountProblem(account, now) === null;
}

/**
 * Whether an account may become the default. The server resolves an implicit launch to the default with no fallback
 * (#603), so a default that cannot run would refuse every launch that names no account: reconnect it first.
 */
export function checkDefaultChoice(
  accounts: readonly ModelAccount[],
  id: string,
  now: number,
): { ok: true } | { ok: false; error: string } {
  const account = accounts.find((candidate) => candidate.id === id);
  if (!account) return { ok: false, error: "That account no longer exists. Reload the page." };
  if (account.borrowed) return { ok: false, error: "Borrowed accounts cannot be set as the default." };
  const problem = accountProblem(account, now);
  if (problem !== null)
    return {
      ok: false,
      error: `${account.name} cannot run now (${problem}). Reconnect it before making it the default.`,
    };
  return { ok: true };
}

/**
 * The account the launch dialog preselects for a harness, in the order the server resolves it (#603): the
 * personal default, the only personal account, the org default, the only org account. Several candidates and no
 * default is `ambiguous`: the person chooses, so no billing account is ever picked for them.
 */
type LaunchWhy = "personal-default" | "personal-only" | "org-default" | "org-only";

type LaunchDefault =
  | { state: "resolved"; account: ModelAccount; why: LaunchWhy }
  | { state: "unusable"; account: ModelAccount; why: LaunchWhy }
  | { state: "ambiguous" }
  | { state: "none" };

export function launchDefault(accounts: readonly ModelAccount[], harness: Harness, now: number): LaunchDefault {
  const compatible = accountsFor(accounts, harness).filter((account) => !account.borrowed);
  for (const scope of ACCOUNT_SCOPES) {
    const rows = compatible.filter((account) => account.scope === scope);
    const marked = rows.find((account) => account.isDefault);
    const pick = marked ?? (rows.length === 1 ? rows[0] : undefined);
    if (pick) {
      const prefix = scope === "user" ? "personal" : "org";
      const why: LaunchWhy = marked ? `${prefix}-default` : `${prefix}-only`;
      return { state: isUsable(pick, now) ? "resolved" : "unusable", account: pick, why };
    }
    if (rows.length > 1) return { state: "ambiguous" };
  }
  return { state: "none" };
}

/**
 * The accounts the launch dialog offers, or why it offers none: a server older than named accounts launches with
 * its own resolution and no selection; a failed read blocks a launch rather than letting the server pick silently.
 */
export type LaunchAccounts =
  | {
      state: "ready";
      accounts: ModelAccount[];
      orgName: string /** When the list was read. */;
      now: number;
      defaults?: AgentDefault[];
    }
  | { state: "legacy" }
  | { state: "unavailable"; reason: string };

/**
 * The model accounts of the viewer and of the selected org. `legacy` is a server older than named accounts: its
 * keys still launch, but they cannot be listed by name here. A failed read is an error, never an empty list.
 */
export type AccountList =
  | { state: "ready"; orgId: string; orgName: string; accounts: ModelAccount[]; defaults?: AgentDefault[] }
  | { state: "legacy" }
  | { state: "no-org" }
  | { state: "not-configured" }
  | { state: "error"; message: string };

export function missingPlanModels(account: Pick<ModelAccount, "kind" | "models">) {
  if (account.models?.length) return null;
  if (account.kind === "morph") return "Morph models could not be loaded. Reload and try again.";
  if (account.kind === "zai") return "Z.ai Coding Plan models could not be loaded. Reload and try again.";
  return null;
}

/**
 * The account a launch request bills, as the server action decides it: `id` undefined only where no account is
 * sent (a server older than named accounts, or an agent with no account at all, which the server then refuses on
 * its own). Otherwise the request must name a listed, compatible, usable account: a blank, foreign or unusable choice
 * is refused, so the server never picks who is billed.
 */
export function checkAccountChoice(
  list: AccountList,
  harness: Harness,
  requested: string,
  now: number,
): { ok: true; id: string | undefined } | { ok: false; error: string } {
  if (requested && !UUID.test(requested)) return { ok: false, error: "That request is not valid." };
  if (list.state === "legacy") return { ok: true, id: undefined };
  if (list.state !== "ready")
    return {
      ok: false,
      error: "Model accounts could not be loaded. Reload Models and try again.",
    };
  const compatible = accountsFor(list.accounts, harness);
  if (compatible.length === 0) {
    return requested
      ? { ok: false, error: "That account is not available for this agent." }
      : { ok: true, id: undefined };
  }
  if (!requested) return { ok: false, error: "Choose which account the agent runs on." };
  const chosen = compatible.find((item) => item.id === requested);
  if (!chosen) return { ok: false, error: "That account is not available for this agent. Reload and choose again." };
  const problem = accountProblem(chosen, now);
  if (problem) return { ok: false, error: `${chosen.name} is ${problem}. Replace its token or choose another.` };
  const missingModels = missingPlanModels(chosen);
  if (missingModels) return { ok: false, error: missingModels };
  return { ok: true, id: chosen.id };
}

/* ---------------------------------------------------------------- usage (#604) */

/**
 * One account's usage, as `creds/accounts/usage` reports it from the harness's own rate-limit structures:
 * `fresh` or `stale` windows, or `unavailable` (the account reports none, such as a model-only token) or `error`
 * (the read failed). `version` is the secret version the report was observed under.
 */
const USAGE_STATUSES = ["fresh", "stale", "unavailable", "error"] as const;
/** A report the server sent but this dashboard cannot read (a newer shape): never a server status. */
type UsageReadStatus = (typeof USAGE_STATUSES)[number] | "unreadable";
/**
 * One allowance window, from #624's `Window {id, label, kind, usedPercent, resetsAt, sourceId?, observedAt?,
 * windowDurationMins?, ...}`. `id` is unique within a report; `usedPercent` null is a reading the provider reported
 * as unavailable, never zero. `sourceId` is the native meter the window belongs to (null when the source did not
 * identify itself) and `observedAt` when that window was last read: a sparse update keeps an older window with its
 * original time.
 */
type UsageWindow = {
  id: string;
  label: string;
  kind?: string;
  usedPercent: number | null;
  resetsAt: string | null;
  sourceId: string | null;
  observedAt: string | null;
  /** The window's length as the provider reports it, in minutes. */
  durationMins: number | null;
  active?: boolean;
};
/**
 * A native credit snapshot (#624 v3 `{hasCredits, unlimited, balance}`). `balance` is the provider's exact decimal
 * string: it is never turned into a number, summed or given a currency.
 */
type CreditBalance = { hasCredits: boolean; unlimited: boolean; balance: string | null };
/** One meter's credits: which native meter reported it, under what name, and when. */
type CreditMeter = CreditBalance & {
  key: string;
  sourceId: string | null;
  label: string;
  observedAt: string | null;
};
export interface AccountUsage {
  accountId: string;
  version: number;
  status: UsageReadStatus;
  observedAt: string | null;
  windows: UsageWindow[];
  extraUsage: { used: number; limit: number | null; currency: string } | null;
  /** Every distinct credit reading, one per meter view; balances are never added up. */
  credits: CreditMeter[];
  /** Windows in the report this dashboard could not read; the readable ones are still shown. */
  hiddenWindows: number;
  /** Credit snapshots in the report this dashboard could not read. */
  hiddenCredits: number;
}

/** A native meter id: the key of the provider's meter map, or null for a source that did not name itself. */
function sourceIdOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
}

/** #624's credit snapshot: undefined when absent, null when present but not in the published shape. */
function parseCredits(value: unknown): CreditBalance | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRow(value) || typeof value.hasCredits !== "boolean" || typeof value.unlimited !== "boolean") return null;
  const balance = value.balance;
  const exact = balance === null || (typeof balance === "string" && /^[+-]?\d{1,240}(?:\.\d{1,240})?$/.test(balance));
  return exact ? { hasCredits: value.hasCredits, unlimited: value.unlimited, balance: balance as string | null } : null;
}

const sameCredits = (a: CreditBalance, b: CreditBalance) =>
  a.hasCredits === b.hasCredits && a.unlimited === b.unlimited && a.balance === b.balance;

const sameReading = (a: UsageWindow, b: UsageWindow) =>
  a.usedPercent === b.usedPercent && a.resetsAt === b.resetsAt && a.observedAt === b.observedAt;

export function parseUsage(value: unknown): AccountUsage | null {
  if (!isRow(value) || typeof value.accountId !== "string" || !UUID.test(value.accountId)) return null;
  if (!oneOf(USAGE_STATUSES, value.status)) return null;
  if (typeof value.version !== "number" || !Number.isInteger(value.version)) return null;
  const observedAt = isoOrNull(value.observedAt);
  if (observedAt === undefined) return null;
  const rows: unknown[] = Array.isArray(value.windows) ? value.windows : [];
  const windows: UsageWindow[] = [];
  const kinds = new Map<UsageWindow, string>();
  const seen = new Map<string, number>();
  const add = (window: UsageWindow, kind: string) => {
    // Every readable window is shown; a repeated identity only gets a distinct key, never dropped or miscounted.
    const count = (seen.get(window.id) ?? 0) + 1;
    seen.set(window.id, count);
    const keyed = count > 1 ? { ...window, id: `${window.id}#${count}` } : window;
    windows.push(keyed);
    kinds.set(keyed, kind);
  };
  let hiddenWindows = 0;
  for (const row of rows) {
    const parsed = parseWindow(row);
    if (parsed) add(parsed.window, parsed.kind);
    else hiddenWindows++;
  }
  // Only a report none of whose windows can be read is unrecognized; readable siblings are kept otherwise.
  if (rows.length > 0 && windows.length === 0) return null;

  // #624 v3: `buckets` holds every native meter view; the flat windows above already show them, merged with the
  // summary (`compatibility`) view. A meter's own reading is added only where it differs from what is shown.
  const buckets = (Array.isArray(value.buckets) ? value.buckets : []).slice(0, 64).filter(isRow);
  const bucketLabel = (bucket: Row) => text(bucket.label, 120) ?? sourceIdOf(bucket.sourceId) ?? "Account";
  for (const bucket of buckets) {
    const sourceId = sourceIdOf(bucket.sourceId);
    for (const row of Array.isArray(bucket.windows) ? bucket.windows : []) {
      const parsed = parseWindow(row);
      if (!parsed) continue;
      const shown = windows.find((window) => window.sourceId === sourceId && kinds.get(window) === parsed.kind);
      if (shown && sameReading(shown, parsed.window)) continue;
      const label = `${bucketLabel(bucket)} · ${humanize(parsed.kind)}${shown ? " (meter view)" : ""}`;
      add({ ...parsed.window, id: `meter:${sourceId ?? ""}:${parsed.kind}`, label: label.slice(0, 140) }, parsed.kind);
    }
  }

  const credits: CreditMeter[] = [];
  let hiddenCredits = 0;
  // The top-level snapshot is the summary view of one meter (`creditsSourceId`); each bucket is its own meter.
  const summary = parseCredits(value.credits);
  const summarySource = sourceIdOf(value.creditsSourceId);
  if (summary === null) hiddenCredits++;
  if (summary) {
    const compatibility = isRow(value.compatibility) ? value.compatibility : null;
    const named =
      (compatibility && sourceIdOf(compatibility.sourceId) === summarySource ? compatibility : undefined) ??
      buckets.find((bucket) => sourceIdOf(bucket.sourceId) === summarySource);
    credits.push({
      key: "summary",
      sourceId: summarySource,
      label: named ? bucketLabel(named) : (summarySource ?? "Account"),
      ...summary,
      observedAt: isoOrNull(value.creditsObservedAt) ?? null,
    });
  }
  const keys = new Map<string, number>();
  for (const bucket of buckets) {
    const reading = parseCredits(bucket.credits);
    if (reading === null) hiddenCredits++;
    if (!reading) continue;
    const sourceId = sourceIdOf(bucket.sourceId);
    const bucketObserved = isoOrNull(bucket.creditsObservedAt) ?? null;
    const sameMeter = summary && summarySource === sourceId;
    // The summary already shows this exact reading of this meter: one meter, one line.
    if (sameMeter && sameCredits(summary, reading) && credits[0]?.observedAt === bucketObserved) continue;
    const base = `meter:${sourceId ?? ""}`;
    const count = (keys.get(base) ?? 0) + 1;
    keys.set(base, count);
    credits.push({
      key: count > 1 ? `${base}#${count}` : base,
      sourceId,
      label: `${bucketLabel(bucket)}${sameMeter ? " (meter view)" : ""}`,
      ...reading,
      observedAt: bucketObserved,
    });
  }

  return {
    accountId: value.accountId,
    version: value.version,
    status: value.status,
    observedAt,
    windows,
    extraUsage: extraUsage(value.extraUsage),
    credits,
    hiddenWindows,
    hiddenCredits,
  };
}

function parseAccountQuota(value: unknown, accountId: string, version: number) {
  if (!isRow(value)) return undefined;
  if (value.source !== undefined && typeof value.source !== "string") return undefined;
  const observedAt = isoOrNull(value.observedAt);
  if (!observedAt) return undefined;
  if (value.windows !== undefined && !Array.isArray(value.windows)) return undefined;
  if (value.buckets !== undefined && !Array.isArray(value.buckets)) return undefined;
  const parsed = parseUsage({
    accountId,
    version,
    status: value.unavailable === true ? "unavailable" : "fresh",
    observedAt,
    windows: value.windows ?? [],
    buckets: value.buckets,
    compatibility: value.compatibility,
    credits: value.credits,
    creditsObservedAt: value.creditsObservedAt,
    creditsSourceId: value.creditsSourceId,
    extraUsage: value.extraUsage,
  });
  if (!parsed) return undefined;
  if (parsed.status === "unavailable" || hasUsageReading(parsed)) return parsed;
  return undefined;
}

/** A `Window` this dashboard can read, or null. `usedPercent` is a number or an explicit null; anything else is not. */
function parseWindow(row: unknown): { window: UsageWindow; kind: string } | null {
  if (!isRow(row)) return null;
  const kind = text(row.kind, 60);
  const resetsAt = isoOrNull(row.resetsAt);
  const used = row.usedPercent;
  if (!kind || resetsAt === undefined) return null;
  if (used !== null && !(typeof used === "number" && Number.isFinite(used))) return null;
  const model = text(row.model, 60);
  const qualifiers = [model, text(row.surface, 40), text(row.group, 40)].filter(Boolean);
  const label = text(row.label, 60);
  const duration = row.windowDurationMins;
  return {
    kind,
    window: {
      // #624 v1 sends a stable `id` and a source-derived `label`; an older report is identified by its kind.
      id: text(row.id, 80) ?? [kind, ...qualifiers].join("/"),
      kind,
      // A label that is only the native kind ("primary") reads as the kind does elsewhere.
      label:
        label && label !== kind
          ? label
          : `${humanize(kind)}${qualifiers.length && !label ? ` (${qualifiers.join(", ")})` : ""}`,
      usedPercent: used === null ? null : Math.min(100, Math.max(0, used)),
      resetsAt,
      sourceId: sourceIdOf(row.sourceId),
      observedAt: isoOrNull(row.observedAt) ?? null,
      durationMins: typeof duration === "number" && Number.isSafeInteger(duration) && duration > 0 ? duration : null,
      ...(typeof row.active === "boolean" ? { active: row.active } : {}),
    },
  };
}

/** "five_hour" -> "Five hour": the provider's own kind, readable, with no name the contract does not define. */
function humanize(kind: string): string {
  const words = kind.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A window's reported length: "5 h", "7 days", "90 min". */
export function formatDuration(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "1 day" : `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60} h`;
  return minutes > 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}

/** A credit reading in words: the exact balance the provider sent, "Unlimited", or what is missing. */
export function creditText(credits: CreditBalance): string {
  if (credits.unlimited) return "Unlimited";
  if (credits.balance !== null) return `${credits.balance.replace(/^\+/, "")} credits`;
  return credits.hasCredits ? "Balance not reported" : "No credits";
}

/**
 * #604/#624 `extraUsage {enabled, currency, usedMinor, limitMinor}`, in the currency's minor units. Shown only when
 * enabled, with an ISO currency and a used amount; converted with that currency's own fraction digits.
 */
function extraUsage(extra: unknown): AccountUsage["extraUsage"] {
  if (!isRow(extra) || extra.enabled !== true) return null;
  const currency = typeof extra.currency === "string" ? extra.currency : "";
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  let digits: number;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return null;
  }
  const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
  // #624 v1 sends major units (`used`, `limit`) beside the canonical minor ones. A major field the producer sent wins,
  // and its explicit null means it could not tell: only a report without that field is converted from minor units.
  const major = (key: "used" | "limit", minor: unknown) => {
    if (key in extra) return amount(extra[key]);
    const units = amount(minor);
    return units === null ? null : units / 10 ** digits;
  };
  const used = major("used", extra.usedMinor);
  return used === null ? null : { used, limit: major("limit", extra.limitMinor), currency };
}

/** The report for an account the server answered but in a shape this dashboard cannot read. */
export function unreadableUsage(accountId: string): AccountUsage {
  return {
    accountId,
    version: 0,
    status: "unreadable",
    observedAt: null,
    windows: [],
    extraUsage: null,
    credits: [],
    hiddenWindows: 0,
    hiddenCredits: 0,
  };
}

/**
 * How an account's usage reads. Numbers are shown only for a report with windows, spend or credits: as current when fresh and
 * observed under the account's current secret, otherwise as last known. Everything else is said in words, never
 * as zero. `null` usage means this server does not report usage (or was not asked).
 */
export type UsageView =
  | {
      kind: "fresh" | "stale";
      windows: UsageWindow[];
      observedAt: string;
      extra: AccountUsage["extraUsage"];
      credits: CreditMeter[];
      hiddenWindows: number;
      hiddenCredits: number;
    }
  | { kind: "unknown" | "unavailable" | "error" | "unreadable"; reason: string };

const STALE_QUOTA_MS = 60_000;

function isTimestampStale(iso: string | null | undefined, now: number) {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && now - ms > STALE_QUOTA_MS;
}

function isUsageStale(usage: AccountUsage, now: number) {
  return (
    isTimestampStale(usage.observedAt, now) ||
    usage.windows.some((window) => isTimestampStale(window.observedAt, now)) ||
    usage.credits.some((meter) => isTimestampStale(meter.observedAt, now))
  );
}

function hasUsageReading(usage: AccountUsage | null | undefined) {
  return Boolean(
    usage &&
      (usage.status === "fresh" || usage.status === "stale") &&
      (usage.windows.length > 0 || usage.credits.length > 0 || usage.extraUsage !== null),
  );
}

export function accountLimitControls(account: Pick<ModelAccount, "kind" | "borrowed">) {
  const usd = !account.borrowed && API_BUDGET_KINDS.includes(account.kind);
  const percent = !account.borrowed && !METERED_CREDENTIAL_KINDS.includes(account.kind);
  return { usd, percent };
}

export function accountHasSubscriptionQuota(
  account: Pick<ModelAccount, "kind" | "status" | "quota">,
  usage?: AccountUsage | null,
) {
  if (account.status !== "active") return false;
  if (KIND_INFO[account.kind].billing === "subscription") return true;
  if (account.kind !== "antigravity") return false;
  return hasUsageReading(usage ?? account.quota);
}

export type CardQuotaTone = "normal" | "warn" | "danger";

export interface CardQuotaWindow {
  id: string;
  label: string;
  usedPercent: number | null;
  leftPercent: number | null;
  resetsAt: string | null;
  tone: CardQuotaTone;
}

export interface CardQuota {
  windows: CardQuotaWindow[];
  observedAt: string;
  stale: boolean;
}

function quotaTone(usedPercent: number | null) {
  if (usedPercent === null) return "normal" as const;
  if (usedPercent >= 90) return "danger" as const;
  if (usedPercent >= 70) return "warn" as const;
  return "normal" as const;
}

function usableCardUsage(usage: AccountUsage | null | undefined) {
  if (!usage || (usage.status !== "fresh" && usage.status !== "stale")) return null;
  if (!usage.observedAt || usage.windows.length === 0) return null;
  return usage;
}

function cardWindowLabel(window: QuotaWindow) {
  const lower = window.label.trim().toLowerCase();
  if (lower === "primary" || lower === "secondary") {
    if (window.windowDurationMins === 300) return "5h limit";
    if (window.windowDurationMins === 10080) return "7d limit";
  }
  return window.label;
}

export interface LowQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  leftPercent: number;
  resetsAt: string | null;
}

function toQuotaWindows(windows: readonly UsageWindow[]) {
  return windows.map(
    (window) =>
      ({
        id: window.id,
        label: window.label,
        kind: window.kind ?? window.id,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        ...(typeof window.durationMins === "number" ? { windowDurationMins: window.durationMins } : {}),
        ...(typeof window.observedAt === "string" ? { observedAt: window.observedAt } : {}),
        ...(typeof window.sourceId === "string" ? { sourceId: window.sourceId } : {}),
        ...(typeof window.active === "boolean" ? { active: window.active } : {}),
      }) satisfies QuotaWindow,
  );
}

export function accountCardQuota(
  account: Pick<ModelAccount, "status" | "version" | "quota">,
  usage: AccountUsage | null | undefined,
  now: number,
) {
  if (account.status !== "active") return null;
  const source = usableCardUsage(usage ?? account.quota);
  if (!source?.observedAt) return null;
  const picked = selectPrimaryQuotaWindows(toQuotaWindows(source.windows), now, 2);
  if (picked.length === 0) return null;
  const windows = picked.map((window) => {
    const usedPercent = window.usedPercent === null ? null : Math.min(100, Math.max(0, window.usedPercent));
    const leftPercent = usedPercent === null ? null : Math.round((100 - usedPercent) * 10) / 10;
    return {
      id: window.id,
      label: cardWindowLabel(window),
      usedPercent,
      leftPercent,
      resetsAt: window.resetsAt,
      tone: quotaTone(usedPercent),
    } satisfies CardQuotaWindow;
  });
  return {
    windows,
    observedAt: source.observedAt,
    stale: source.status === "stale" || source.version !== account.version || isTimestampStale(source.observedAt, now),
  } satisfies CardQuota;
}

export function accountLowQuotaWindow(
  account: Pick<ModelAccount, "status" | "version" | "quota"> | null | undefined,
  now: number,
) {
  if (!account || account.status !== "active") return null;
  const source = usableCardUsage(account.quota);
  if (!source || source.version !== account.version) return null;
  const blocking = findLowQuotaBlockingWindow(toQuotaWindows(source.windows), now);
  if (!blocking || blocking.usedPercent === null) return null;
  const usedPercent = Math.min(100, Math.max(0, blocking.usedPercent));
  return {
    id: blocking.id,
    label: cardWindowLabel(blocking),
    usedPercent,
    leftPercent: Math.round((100 - usedPercent) * 10) / 10,
    resetsAt: blocking.resetsAt,
  } satisfies LowQuotaWindow;
}

export function compactResetTime(iso: string | null, now: number) {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "resets <1m";
  if (minutes < 60) return `resets ${minutes}m`;
  if (minutes < 48 * 60) return `resets ${Math.round(minutes / 60)}h`;
  return `resets ${Math.round(minutes / 1440)}d`;
}

export function usageView(usage: AccountUsage | null, account: Pick<ModelAccount, "version">, now?: number): UsageView {
  if (!usage) return { kind: "unknown", reason: "Not reported by this server." };
  if (usage.status === "unreadable")
    return { kind: "unreadable", reason: "This server reports usage in a form this dashboard cannot read yet." };
  if (usage.status === "error") return { kind: "error", reason: "The last read failed. Reload the page to try again." };
  // Reported spend or credits alone are shown without windows: no window or zero allowance is invented for them.
  const reading = usage.windows.length > 0 || usage.extraUsage !== null || usage.credits.length > 0;
  if (usage.status === "unavailable" || !usage.observedAt || !reading)
    return { kind: "unavailable", reason: "No allowance reading is available for this account yet." };
  const stale =
    usage.status === "stale" || usage.version !== account.version || (now !== undefined && isUsageStale(usage, now));
  return {
    kind: stale ? "stale" : "fresh",
    windows: usage.windows,
    observedAt: usage.observedAt,
    extra: usage.extraUsage,
    credits: usage.credits,
    hiddenWindows: usage.hiddenWindows,
    hiddenCredits: usage.hiddenCredits,
  };
}

/** "in 3 h 20 min", "in 2 days", "now": a reset time relative to `now`, for a label next to the absolute time. */
export function relativeTime(iso: string, now: number): string {
  const ms = Date.parse(iso) - now;
  const past = ms < 0;
  const minutes = Math.round(Math.abs(ms) / 60_000);
  let span: string;
  if (minutes < 1) return "now";
  if (minutes < 60) span = `${minutes} min`;
  else if (minutes < 48 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    span = rest && hours < 10 ? `${hours} h ${rest} min` : `${hours} h`;
  } else span = `${Math.round(minutes / 1440)} days`;
  return past ? `${span} ago` : `in ${span}`;
}

export function formatMoney(amount: number, currency: string): string {
  return new Intl.NumberFormat("en", { style: "currency", currency }).format(amount);
}

const PRICE = /^(0|[1-9]\d{0,11})(\.\d{1,12})?$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,255}$/;

/**
 * `creds/accounts/models`' `{connections: [{id, models: [{model, input, output}]}]}`, by account id. Anything that
 * does not match is left out: a model is offered only when its ID and prices are well formed.
 */
export function connectionModelsFrom(payload: unknown): Map<string, ConnectionModelInfo[]> {
  const result = new Map<string, ConnectionModelInfo[]>();
  const rows = isRow(payload) && Array.isArray(payload.connections) ? payload.connections : [];
  const price = (value: unknown) => (typeof value === "string" && PRICE.test(value) ? value : null);
  for (const row of rows) {
    if (!isRow(row) || typeof row.id !== "string" || !UUID.test(row.id) || !Array.isArray(row.models)) continue;
    const models = row.models
      .filter((info): info is Row => isRow(info) && typeof info.model === "string" && MODEL.test(info.model))
      .slice(0, 64)
      .map((info) => ({ model: info.model as string, input: price(info.input), output: price(info.output) }));
    if (models.length) result.set(row.id, models);
  }
  return result;
}

/**
 * A subscription pasted by hand (#1483): the exact command to run on the person's own computer and what to paste
 * from it. Neither vendor documents a sign-in a third-party server may run for a subscription, so the token is
 * produced locally by the vendor's own CLI.
 */
export const PASTE_SIGN_IN: Partial<Record<AccountKind, { command: string; paste: string }>> = {
  claude_oauth: {
    command: "claude setup-token",
    paste: "Sign in when your browser opens, then paste the token it prints (it starts with sk-ant-oat01-).",
  },
  codex_auth: {
    command: "codex login && cat ~/.codex/auth.json",
    paste:
      "Sign in with ChatGPT when your browser opens, then paste the whole JSON it prints and clear your terminal. On a machine without a browser, use codex login --device-auth; with CODEX_HOME set, the file is $CODEX_HOME/auth.json.",
  },
};

/** Account mutations may be unconfirmed; never display an upstream credential service diagnostic. */
export function modelAccountFailure(status: number | undefined, code?: string): string {
  if (status === 409 || code === "conflict") return "This account changed elsewhere. Reload the page and try again.";
  if (status === 401) return "This session cannot manage model accounts. Sign in again, then reload Models.";
  if (status === 403)
    return "You no longer have permission to change this account. Reload Models and ask its owner or an organization admin for help.";
  if (status === 400)
    return "The account settings were not accepted. Check the form and account type before trying again.";
  if (status === 404) return "This account is no longer available. Reload Models to check its current state.";
  return "The account change could not be confirmed. Reload Models to check its current state before trying again.";
}

/** Pure launch-observation mapping: failed reads never become a named/default account or diagnostic text. */
export function launchAccounts(list: AccountList, now: number): LaunchAccounts {
  if (list.state === "ready")
    return {
      state: "ready",
      accounts: list.accounts,
      orgName: list.orgName,
      now,
      ...(list.defaults ? { defaults: list.defaults } : {}),
    };
  if (list.state === "legacy") return { state: "legacy" };
  return {
    state: "unavailable",
    reason:
      list.state === "error"
        ? "Model accounts could not be checked. Reload Models and try again."
        : list.state === "no-org"
          ? "Create or join an organization first."
          : "Account setup is not ready here. Ask an Armada administrator to finish setup, then reload Models.",
  };
}

export function visibilityChangeFailure(error: ControlError) {
  if (error.status === 404 && error.code === "unknown_route") {
    return "This Armada server does not support changing account visibility yet.";
  }
  const message = error.message.trim();
  if (message && (error.status === 409 || error.status === 403 || error.status === 404 || error.code === "conflict")) {
    return message;
  }
  return modelAccountFailure(error.status, error.code);
}

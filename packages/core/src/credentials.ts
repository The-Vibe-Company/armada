import { accountIneligibility } from "./account-pool.ts";
import {
  type AntigravityCredential,
  antigravitySecrets,
  parseAntigravityCredential,
  parseAntigravityValue,
} from "./antigravity-credential.ts";
import { CLAUDE_ENDPOINT_ENV, parseClaudeEndpoint } from "./claude-endpoint.ts";
import { CODEX_ENDPOINT_ENV, parseCodexEndpoint } from "./codex-endpoint.ts";
import type { Harness, Visibility } from "./contract.ts";
import { decryptSecret, EncryptionKeyError } from "./crypto.ts";
import type { CredentialKind, CredentialScope } from "./database.types.ts";
import type { GitHubAccess } from "./github.ts";
import { HARNESS_CATALOG, harnessesForCredential, mapHarnesses } from "./harnesses.ts";
import { LaunchError } from "./launch-error.ts";
import { type ModelPriceOverrides, parseModelPriceOverrides } from "./model-price-overrides.ts";
import {
  OPENCODE_CONNECTION_PROVIDER,
  OPENCODE_ENDPOINT_ENV,
  parseConnectionModels,
  parseOpenCodeEndpoint,
} from "./opencode-endpoint.ts";
import { MORPH_ENDPOINTS, MORPH_MODEL_IDS } from "./pricing/model-options.generated.ts";
import { SKILLPACK_TOKEN_PATTERN } from "./skillpack-token.ts";
import { redactKnownTokens } from "./token-redaction.ts";
import type { UsagePricingContext } from "./usage-pricing.ts";
import { VaultError } from "./vault-error.ts";
import { parseZaiAccount, ZAI_ENDPOINTS } from "./zai-coding-plan.ts";

/** The variable that carries the content of Codex's `auth.json` into the sandbox, where launch writes it to disk. */
export const CODEX_AUTH_ENV = "ARMADA_CODEX_AUTH_JSON";

/** What a launch hands to the sandbox: its environment, and every value in it that must never be printed. */
export interface CredentialBinding {
  credentialId: string;
  credentialVersion: number;
}

export interface HarnessCredentials {
  antigravityCredential?: AntigravityCredential;
  /** Server-only pricing metadata from the same sealed/bound account; never harness configuration. */
  modelPrices?: ModelPriceOverrides;
  morphModels?: readonly string[];
  zaiModels?: readonly string[];
  /** Server-generated, secret-free price catalog pinned for a new session, not sandbox environment. */
  usagePricing?: UsagePricingContext;
  binding?: CredentialBinding;
  env: Record<string, string>;
  secrets: string[];
  /** The harness reads its login from this file, which launch writes from {@link CODEX_AUTH_ENV}. */
  codexAuthJson: boolean;
  /**
   * The person's GitHub access, resolved beside the model credentials. Launch puts the token in the
   * sandbox environment and sets git up with it. Absent means GitHub was not looked up.
   */
  github?: GitHubAccess;
}

/**
 * Turns {@link resolveCredentials}'s result into what a launch forks with. A Codex `auth.json` rides
 * along as {@link CODEX_AUTH_ENV}; launch writes it to `~/.codex/auth.json` and never onto the command line.
 */
export function toHarnessCredentials(resolved: ResolvedCredentials, github?: GitHubAccess): HarnessCredentials {
  const env = { ...resolved.env };
  const secrets = Object.values(resolved.env);
  const antigravityCredential = resolved.antigravityCredential;
  if (antigravityCredential) secrets.push(...antigravitySecrets(antigravityCredential));
  const auth = resolved.files[0]?.content;
  if (auth !== undefined) {
    env[CODEX_AUTH_ENV] = auth;
    secrets.push(auth, ...authJsonSecrets(auth));
  }
  return {
    ...(resolved.binding ? { binding: resolved.binding } : {}),
    ...(resolved.modelPrices ? { modelPrices: resolved.modelPrices } : {}),
    ...(resolved.morphModels ? { morphModels: resolved.morphModels } : {}),
    ...(resolved.zaiModels ? { zaiModels: resolved.zaiModels } : {}),
    ...(antigravityCredential ? { antigravityCredential } : {}),
    env,
    secrets,
    codexAuthJson: auth !== undefined,
    ...(github ? { github } : {}),
  };
}

/** Replaces every secret in `text`, so command output and error messages are safe to show. */
export function redact(text: string, secrets: readonly string[]): string {
  return redactKnownTokens(text, secrets);
}

export function authJsonSecrets(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new LaunchError("credential_refused", "The stored Codex auth.json is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LaunchError("credential_refused", "The stored Codex auth.json is not a JSON object.");
  }
  const leaves: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") {
      if (node.length >= 8) leaves.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (typeof node === "object" && node !== null) {
      for (const item of Object.values(node)) walk(item);
    }
  };
  walk(parsed);
  return leaves;
}

export const MAX_SECRET_LENGTH = 8192;
const MAX_AUTH_FILE_LENGTH = 65536;

/** Where Codex reads its login file in a boat.dev sandbox. */
export const CODEX_AUTH_PATH = "/home/user/.codex/auth.json";

interface KindInfo {
  readonly singleton?: true;
  readonly orgStorage?: "org-boat-key";
  readonly normalizeValue?: (value: string) => string;
  /** The name `armada account add <name>` takes. */
  name?: string;
  label: string;
  /** What launch injects it as. A file kind has no variable. */
  env?: string;
}

/** Credential delivery metadata; supported model accounts are declared by the harness catalog. */
export const CREDENTIAL_KINDS: Readonly<Record<CredentialKind, KindInfo>> = {
  claude_oauth: { name: "claude-oauth", label: "Claude Code OAuth token", env: "CLAUDE_CODE_OAUTH_TOKEN" },
  morph: { name: "morph", label: "Morph API key", env: "MORPH_API_KEY" },
  zai: { name: "zai", label: "Z.ai Coding Plan key", env: "ZAI_API_KEY" },
  anthropic: { name: "anthropic", label: "Anthropic API key", env: "ANTHROPIC_API_KEY" },
  opencode: { name: "opencode", label: "OpenCode API key or custom endpoint", env: "OPENCODE_API_KEY" },
  openai: { name: "openai", label: "OpenAI API key for Codex", env: "OPENAI_API_KEY" },
  codex_auth: { name: "codex-auth", label: "Codex auth.json" },
  boat: { name: "boat", label: "boat.dev API key", singleton: true, orgStorage: "org-boat-key" },
  modal: {
    name: "modal",
    label: "Modal token pair (id and secret)",
    singleton: true,
    normalizeValue: (value) => JSON.stringify(modalPairJson(parseModalTokenPair(value))),
  },
  skillpack: { name: "skillpack", label: "Skillpack personal access token", singleton: true },
  antigravity: {
    name: "antigravity",
    label: "Antigravity",
    normalizeValue: (value) =>
      JSON.stringify(
        value.startsWith("{")
          ? parseAntigravityValue(value)
          : parseAntigravityCredential({ method: "gemini-api-key", apiKey: value }),
      ),
  },
};

/**
 * The credential kinds each harness runs on. Within one scope, the first kind a harness finds wins. The two Claude
 * kinds never reach the sandbox together. Published by `launch/options` so a client never keeps its own copy.
 */
export const HARNESS_KINDS: Readonly<Record<Harness, readonly CredentialKind[]>> = mapHarnesses(
  (descriptor) => descriptor.credentialKinds,
);

export function parseCredentialKind(name: string): CredentialKind {
  const wanted = name.trim().toLowerCase().replaceAll("_", "-");
  for (const [kind, info] of Object.entries(CREDENTIAL_KINDS)) {
    if (info.name === wanted) return kind as CredentialKind;
  }
  const known = Object.values(CREDENTIAL_KINDS)
    .flatMap((info) => (info.name === undefined ? [] : [info.name]))
    .join(", ");
  throw new VaultError("invalid", `Unknown credential '${name}'. Use one of: ${known}.`);
}

export function credentialName(kind: CredentialKind): string {
  const name = CREDENTIAL_KINDS[kind].name;
  if (name === undefined) throw new VaultError("invalid", `Unsupported credential kind: ${kind}.`);
  return name;
}

/**
 * Checks a value before it is encrypted. A token or key is trimmed and has no whitespace inside:
 * that is almost always a bad paste. An auth.json must be a JSON object. The error never repeats the value.
 */
export function parseCredentialValue(kind: CredentialKind, raw: string): string {
  const value = raw.trim();
  if (value === "") throw new VaultError("invalid", "The value is empty.");
  const normalizeValue = CREDENTIAL_KINDS[kind]?.normalizeValue;
  if (normalizeValue) return normalizeValue(value);
  if (kind === "skillpack" && !new RegExp(`^${SKILLPACK_TOKEN_PATTERN}$`).test(value)) {
    throw new VaultError(
      "invalid",
      "A Skillpack token starts with cmp_pat_ followed by 48 lowercase hexadecimal characters.",
    );
  }
  if (kind === "morph" && value.startsWith("{")) return JSON.stringify(parseMorphAccount(value));
  if (kind === "zai" && value.startsWith("{")) return JSON.stringify(parseZaiAccount(value));
  if (kind === "opencode" && value.startsWith("{")) {
    try {
      const { endpoint, apiKey, prices, ...extra } = JSON.parse(value);
      if (
        Object.keys(extra).length ||
        typeof apiKey !== "string" ||
        !apiKey ||
        apiKey.length > MAX_SECRET_LENGTH ||
        /\s/.test(apiKey)
      )
        throw Error();
      return JSON.stringify({
        endpoint: parseOpenCodeEndpoint(endpoint),
        apiKey,
        ...(prices === undefined ? {} : { prices: parseModelPriceOverrides(prices) }),
      });
    } catch {
      throw new VaultError("invalid", "An OpenCode connection needs endpoint {version:1,baseUrl,models} and apiKey.");
    }
  }
  if (kind === "anthropic" && value.startsWith("{")) {
    try {
      const { endpoint, apiKey, prices, ...extra } = JSON.parse(value);
      if (
        Object.keys(extra).length ||
        typeof apiKey !== "string" ||
        !apiKey ||
        apiKey.length > MAX_SECRET_LENGTH ||
        /\s/.test(apiKey)
      )
        throw Error();
      return JSON.stringify({
        endpoint: parseClaudeEndpoint(endpoint),
        apiKey,
        ...(prices === undefined ? {} : { prices: parseModelPriceOverrides(prices) }),
      });
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError(
        "invalid",
        "A Claude gateway connection needs endpoint {version:1,baseUrl,auth:api-key|bearer} and apiKey.",
      );
    }
  }
  if (kind === "openai" && value.startsWith("{")) {
    try {
      const { endpoint, apiKey, prices, models, ...extra } = JSON.parse(value);
      if (
        Object.keys(extra).length ||
        typeof apiKey !== "string" ||
        !apiKey ||
        apiKey.length > MAX_SECRET_LENGTH ||
        /\s/.test(apiKey)
      )
        throw Error();
      return JSON.stringify({
        endpoint: parseCodexEndpoint(endpoint),
        apiKey,
        // Server-side catalogue of the connection's deployments; never delivered to the sandbox.
        ...(models === undefined ? {} : { models: parseConnectionModels(models) }),
        ...(prices === undefined ? {} : { prices: parseModelPriceOverrides(prices) }),
      });
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError(
        "invalid",
        "A custom OpenAI connection needs endpoint {version:1,baseUrl,apiVersion?}, apiKey and optional models.",
      );
    }
  }
  if (kind === "codex_auth") {
    if (value.length > MAX_AUTH_FILE_LENGTH) throw new VaultError("invalid", "That auth.json is too large.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new VaultError("invalid", "A Codex auth.json is a JSON file.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
      throw new VaultError("invalid", "A Codex auth.json is a JSON object.");
    }
    return value;
  }
  if (value.length > MAX_SECRET_LENGTH) throw new VaultError("invalid", "That value is too long to be a key.");
  if (/\s/.test(value)) {
    throw new VaultError("invalid", "A key has no spaces or line breaks. Check what you pasted.");
  }
  return value;
}

export function parseMorphAccount(value: string) {
  if (!value.trimStart().startsWith("{")) {
    return { apiKey: parseCredentialValue("morph", value), models: [...MORPH_MODEL_IDS] };
  }
  try {
    const { apiKey, models, ...extra } = JSON.parse(value);
    if (Object.keys(extra).length || typeof apiKey !== "string" || apiKey.trimStart().startsWith("{")) throw Error();
    return { apiKey: parseCredentialValue("morph", apiKey), models: parseConnectionModels(models) };
  } catch {
    throw new VaultError("invalid", "A Morph connection requires an API key and 1–32 exact model IDs.");
  }
}

/** A Modal token: its id and its secret, which only work together. Stored as one row, so never mixed. */
export interface ModalTokenPair {
  tokenId: string;
  tokenSecret: string;
}

const MODAL_TOKEN_ID = /^ak-[A-Za-z0-9]{8,200}$/;
const MODAL_TOKEN_SECRET = /^as-[A-Za-z0-9]{8,200}$/;

/**
 * Reads a Modal token pair: `{"token_id": "ak-...", "token_secret": "as-..."}` (the keys of `modal.toml`) or
 * the id and the secret separated by whitespace. Both halves are required and checked together. The error
 * never repeats a value.
 */
export function parseModalTokenPair(raw: string): ModalTokenPair {
  const value = raw.trim();
  if (value.length > MAX_SECRET_LENGTH) throw new VaultError("invalid", "That value is too long to be a token pair.");
  let id: unknown;
  let secret: unknown;
  if (value.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new VaultError("invalid", "A Modal token pair in JSON is an object with token_id and token_secret.");
    }
    const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    id = record.token_id ?? record.tokenId;
    secret = record.token_secret ?? record.tokenSecret;
  } else {
    const parts = value.split(/\s+/);
    if (parts.length === 2) [id, secret] = parts;
  }
  if (typeof id !== "string" || typeof secret !== "string") {
    throw new VaultError(
      "invalid",
      "A Modal token pair needs both the token id (ak-...) and the token secret (as-...).",
    );
  }
  if (!MODAL_TOKEN_ID.test(id) || !MODAL_TOKEN_SECRET.test(secret)) {
    throw new VaultError("invalid", "That is not a Modal token pair: the id starts with ak- and the secret with as-.");
  }
  return { tokenId: id, tokenSecret: secret };
}

function modalPairJson(pair: ModalTokenPair): { token_id: string; token_secret: string } {
  return { token_id: pair.tokenId, token_secret: pair.tokenSecret };
}

/**
 * The Modal token that manages a golden's sandboxes, from one scope whole. A private golden uses its
 * owner's own pair when there is one; everything else, and the fallback, is the org's. It is a management
 * credential: it stays on the server and never reaches a sandbox or a model environment.
 */
export async function resolveModalTokens(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  input: { userId: string; orgId: string; visibility: Visibility },
): Promise<ModalTokenPair & { scope: CredentialScope }> {
  const scopes: [CredentialScope, string][] =
    input.visibility === "private"
      ? [
          ["user", input.userId],
          ["org", input.orgId],
        ]
      : [["org", input.orgId]];
  for (const [scope, ownerId] of scopes) {
    const row = await findStoredCredential(reader, scope, ownerId, "modal");
    if (!row) continue;
    const opened = await open(row.valueEnc, encryptionKey);
    let pair: ModalTokenPair;
    try {
      pair = parseModalTokenPair(opened);
    } catch {
      throw new VaultError("unavailable", `The stored ${scope} Modal token pair is not valid. Set it again.`);
    }
    return { ...pair, scope };
  }
  throw new VaultError(
    "missing_credential",
    input.visibility === "private"
      ? "No Modal token pair for you or your org. Run 'armada account add modal' or ask an org admin to set the org's."
      : "Your org has no Modal token pair. An org admin sets it with 'armada account add modal --org <name>'.",
  );
}

/**
 * Private registry access, resolved separately from model credentials. The caller must authorize org
 * membership first. User wins over org; absence means public-only registry access. Never inject this
 * key into a harness environment or use it with a custom registry origin.
 */
export async function resolveSkillpackCredential(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  input: { userId: string; orgId: string },
): Promise<{ key: string; scope: CredentialScope } | null> {
  for (const [scope, ownerId] of [
    ["user", input.userId],
    ["org", input.orgId],
  ] as const) {
    const row = await findStoredCredential(reader, scope, ownerId, "skillpack");
    if (!row) continue;
    if (
      (row.status !== undefined && row.status !== "active") ||
      (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())
    ) {
      throw new VaultError(
        "credential_refused",
        "The stored Skillpack credential is expired or revoked. Set it again.",
      );
    }
    const value = await open(row.valueEnc, encryptionKey);
    try {
      return { key: parseCredentialValue("skillpack", value), scope };
    } catch {
      throw new VaultError("unavailable", "The stored Skillpack credential is not valid. Set it again.");
    }
  }
  return null;
}

/** Ciphertext of the stored credentials. Only the server, as the service role, can read it. */
interface StoredCredential {
  id?: string;
  kind: CredentialKind;
  valueEnc: Uint8Array;
  isDefault?: boolean;
  status?: string;
  expiresAt?: string | null;
  version?: number;
}

export interface AgentDefault {
  harness: Harness;
  credentialId: string | null;
  model: string | null;
}

export interface CredentialReader {
  agentDefaults?(userId: string): Promise<AgentDefault[]>;
  credentials(scope: CredentialScope, ownerId: string): Promise<StoredCredential[]>;
  borrowedCredential?(userId: string, orgId: string, credentialId: string): Promise<StoredCredential | null>;
  orgBoatKey(orgId: string): Promise<Uint8Array | null>;
}

async function findStoredCredential(
  reader: CredentialReader,
  scope: CredentialScope,
  ownerId: string,
  kind: CredentialKind,
) {
  return (await reader.credentials(scope, ownerId)).find((candidate) => candidate.kind === kind);
}

export interface ResolvedCredentials {
  antigravityCredential?: AntigravityCredential;
  modelPrices?: ModelPriceOverrides;
  morphModels?: readonly string[];
  zaiModels?: readonly string[];
  binding?: CredentialBinding;
  /** Variables to put in the sandbox environment at launch. Never in the golden. */
  env: Record<string, string>;
  /** Files to write into the sandbox at launch. */
  files: { path: string; content: string; mode: number }[];
  /** Which kind came from which scope. No values. */
  sources: { kind: CredentialKind; scope: CredentialScope }[];
}

/**
 * Model credentials for a launch: the user's own, then the org's default. The first scope that
 * has a credential this harness can use wins, whole: user and org values are never mixed.
 */
export async function resolveCredentials(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  input: { userId: string; orgId: string; harness: Harness; credentialId?: string; credentialVersion?: number },
): Promise<ResolvedCredentials> {
  const explicitCredentialId = input.credentialId;
  if (input.credentialId === undefined) {
    const preference = (await reader.agentDefaults?.(input.userId))?.find((row) => row.harness === input.harness);
    if (preference?.credentialId) input = { ...input, credentialId: preference.credentialId };
  }
  const kinds = HARNESS_KINDS[input.harness];
  const scopes: readonly (readonly [CredentialScope, string, boolean])[] = [
    ["user", input.userId, false],
    ["org", input.orgId, false],
    ...(explicitCredentialId !== undefined && reader.borrowedCredential
      ? ([["user", input.userId, true]] as const)
      : []),
  ];
  for (const [scope, ownerId, borrowed] of scopes) {
    const rows = borrowed
      ? [await reader.borrowedCredential!(input.userId, input.orgId, explicitCredentialId!)].filter(
          (row): row is StoredCredential => row !== null,
        )
      : await reader.credentials(scope, ownerId);
    // Historical rows remain available for explicit binding refusal, not automatic selection.
    const compatible = rows.filter((row) => row.status !== "deleted" && kinds.includes(row.kind));
    const candidates =
      input.credentialId !== undefined ? rows.filter((row) => row.id === input.credentialId) : compatible;
    if (candidates.length === 0) continue;
    const defaults = candidates.filter((row) => row.isDefault);
    const row =
      input.credentialId !== undefined
        ? candidates[0]
        : defaults.length === 1
          ? defaults[0]
          : candidates.length === 1
            ? candidates[0]
            : undefined;
    if (!row) throw new VaultError("conflict", "Multiple compatible accounts: choose credentialId or set a default.");
    const harnesses = harnessesForCredential(row.kind);
    const reason = accountIneligibility(
      { scope, version: row.version ?? 1, status: row.status ?? "active", expiresAt: row.expiresAt, harnesses },
      input.harness,
      Date.now(),
      input.credentialVersion,
    );
    if (reason?.code === "incompatible_harness") {
      const supported = harnesses.map((id) => HARNESS_CATALOG[id].label);
      throw new VaultError(
        "invalid",
        `This account cannot drive ${HARNESS_CATALOG[input.harness].label}. This account works with ${supported.join(" and ") || "no coding harness"}; for ${HARNESS_CATALOG[input.harness].label} use ${kinds.map(credentialName).join(" or ")}.`,
      );
    }
    if (reason || (input.credentialVersion !== undefined && row.version === undefined)) {
      throw new VaultError(
        "credential_refused",
        "The selected credential is expired, revoked or changed. No fallback was used.",
      );
    }
    const result = deliver(row.kind, scope, await open(row.valueEnc, encryptionKey), input.harness);
    if (row.id) result.binding = { credentialId: row.id, credentialVersion: row.version ?? 1 };
    return result;
  }
  throw new VaultError(
    "missing_credential",
    `No ${HARNESS_CATALOG[input.harness].label} credential for you or your org. Run 'armada account add ${credentialName(kinds[0] ?? "claude_oauth")}'.`,
  );
}

/**
 * The boat.dev key that pays for a golden's sandboxes. A private golden uses its owner's personal
 * key when there is one; everything else, and the fallback, is the org key. Returns the key itself:
 * the caller uses it in memory for one provider call and never stores or prints it.
 */
export async function resolveBoatKey(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  input: { userId: string; orgId: string; visibility: Visibility },
): Promise<{ key: string; scope: CredentialScope }> {
  if (input.visibility === "private") {
    const personal = await findStoredCredential(reader, "user", input.userId, "boat");
    if (personal) return { key: await open(personal.valueEnc, encryptionKey), scope: "user" };
  }
  const org = await reader.orgBoatKey(input.orgId);
  if (org) return { key: await open(org, encryptionKey), scope: "org" };
  throw new VaultError(
    "missing_credential",
    input.visibility === "private"
      ? "No boat.dev key for you or your org. Run 'armada account add boat' or ask an org admin to set the org key."
      : "Your org has no boat.dev key. An org admin sets it with 'armada account add boat --org <name>'.",
  );
}

/** One model a custom connection declares, as the agent reports it, with its saved price when there is one. */
export interface ConnectionModelInfo {
  /** The exact model to launch with: `armada/<id>` for an OpenCode connection, the deployment ID for Codex. */
  model: string;
  /** USD per million tokens; null is unknown. */
  input: string | null;
  output: string | null;
}

/**
 * The models a stored custom connection declares (#1483), from its decrypted value: never the key, the address or
 * any other field. A plain key, a subscription or an unreadable value declares none.
 */
export function connectionModels(kind: CredentialKind, plaintext: string): ConnectionModelInfo[] {
  if (kind === "morph") {
    try {
      return parseMorphAccount(plaintext).models.map((model) => ({ model, input: null, output: null }));
    } catch {
      return [];
    }
  }
  if (kind === "zai") {
    try {
      return parseZaiAccount(plaintext).models.map((model) => ({ model, input: null, output: null }));
    } catch {
      return [];
    }
  }
  if ((kind !== "opencode" && kind !== "openai") || !plaintext.trimStart().startsWith("{")) return [];
  let parsed: { endpoint?: { models?: string[] }; models?: string[]; prices?: ModelPriceOverrides };
  try {
    parsed = JSON.parse(parseCredentialValue(kind, plaintext));
  } catch {
    return [];
  }
  const prices = parsed.prices ?? {};
  const declared =
    kind === "opencode"
      ? (parsed.endpoint?.models ?? []).map((id) => `${OPENCODE_CONNECTION_PROVIDER}/${id}`)
      : (parsed.models ?? Object.keys(prices));
  return declared.map((model) => {
    const price = Object.hasOwn(prices, model) ? prices[model] : undefined;
    return { model, input: price?.input ?? null, output: price?.output ?? null };
  });
}

/** One visible account's declared models; accounts that declare none are left out. */
export interface AccountConnectionModels {
  id: string;
  scope: CredentialScope;
  models: ConnectionModelInfo[];
}

/**
 * The declared models of the caller's own active custom connections and of one org's. The caller must already be
 * a member of `orgId`. A value that cannot be decrypted is left out rather than failing the whole list.
 */
export async function listConnectionModels(
  reader: CredentialReader,
  encryptionKey: string | undefined,
  input: { userId: string; orgId: string },
): Promise<AccountConnectionModels[]> {
  const groups = await Promise.all(
    (
      [
        ["user", input.userId],
        ["org", input.orgId],
      ] as const
    ).map(async ([scope, ownerId]) => {
      const rows = await reader.credentials(scope, ownerId);
      return Promise.all(
        rows.map(async (row) => {
          if (
            !row.id ||
            (row.kind !== "opencode" && row.kind !== "openai" && row.kind !== "morph" && row.kind !== "zai")
          )
            return;
          if (row.status !== undefined && row.status !== "active") return;
          if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) return;
          const plaintext = await open(row.valueEnc, encryptionKey).catch(() => undefined);
          if (plaintext === undefined) return;
          const models = connectionModels(row.kind, plaintext);
          if (models.length) return { id: row.id, scope, models } satisfies AccountConnectionModels;
        }),
      );
    }),
  );
  return groups.flat().filter((row) => row !== undefined);
}

function open(sealed: Uint8Array, encryptionKey: string | undefined): Promise<string> {
  return decryptSecret(new Uint8Array(sealed), encryptionKey).catch((error: unknown) => {
    if (error instanceof EncryptionKeyError) throw error;
    throw new VaultError("unavailable", "A stored credential could not be decrypted.");
  });
}

function deliver(kind: CredentialKind, scope: CredentialScope, value: string, harness: Harness): ResolvedCredentials {
  const source = { kind, scope };
  if (kind === "antigravity") {
    return { antigravityCredential: parseAntigravityValue(value), env: {}, files: [], sources: [source] };
  }
  if (kind === "morph") {
    const { apiKey, models } = parseMorphAccount(value);
    if (harness === "opencode") {
      return {
        env: {
          OPENCODE_API_KEY: apiKey,
          [OPENCODE_ENDPOINT_ENV]: JSON.stringify({
            version: 1,
            baseUrl: MORPH_ENDPOINTS.codex.baseUrl,
            models,
          }),
        },
        files: [],
        sources: [source],
        morphModels: models,
      };
    }
    const claude = harness === "claude";
    const aliases = Object.fromEntries(
      Object.entries(MORPH_ENDPOINTS.claude.aliases).filter(([, model]) => models.includes(model)),
    );
    return {
      env: {
        [claude ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"]: apiKey,
        [claude ? CLAUDE_ENDPOINT_ENV : CODEX_ENDPOINT_ENV]: JSON.stringify(
          claude ? { ...MORPH_ENDPOINTS.claude, aliases } : MORPH_ENDPOINTS.codex,
        ),
      },
      files: [],
      sources: [source],
      morphModels: models,
    };
  }
  if (kind === "zai") {
    const { apiKey, models } = parseZaiAccount(value);
    if (harness === "opencode") {
      return {
        env: {
          OPENCODE_API_KEY: apiKey,
          [OPENCODE_ENDPOINT_ENV]: JSON.stringify({
            version: 1,
            baseUrl: ZAI_ENDPOINTS.opencode.baseUrl,
            models,
          }),
        },
        files: [],
        sources: [source],
        zaiModels: models,
      };
    }
    return {
      env: {
        ANTHROPIC_API_KEY: apiKey,
        [CLAUDE_ENDPOINT_ENV]: JSON.stringify(ZAI_ENDPOINTS.claude),
      },
      files: [],
      sources: [source],
      zaiModels: models,
    };
  }
  if (kind === "opencode" && value.startsWith("{")) {
    const parsed = JSON.parse(parseCredentialValue(kind, value));
    return {
      env: { OPENCODE_API_KEY: parsed.apiKey, [OPENCODE_ENDPOINT_ENV]: JSON.stringify(parsed.endpoint) },
      files: [],
      sources: [source],
      ...(parsed.prices ? { modelPrices: parsed.prices as ModelPriceOverrides } : {}),
    };
  }
  if (kind === "anthropic" && value.startsWith("{")) {
    const parsed = JSON.parse(parseCredentialValue(kind, value));
    return {
      env: { ANTHROPIC_API_KEY: parsed.apiKey, [CLAUDE_ENDPOINT_ENV]: JSON.stringify(parsed.endpoint) },
      files: [],
      sources: [source],
      ...(parsed.prices ? { modelPrices: parsed.prices as ModelPriceOverrides } : {}),
    };
  }
  if (kind === "openai" && value.startsWith("{")) {
    const parsed = JSON.parse(parseCredentialValue(kind, value));
    return {
      env: { OPENAI_API_KEY: parsed.apiKey, [CODEX_ENDPOINT_ENV]: JSON.stringify(parsed.endpoint) },
      files: [],
      sources: [source],
      ...(parsed.prices ? { modelPrices: parsed.prices as ModelPriceOverrides } : {}),
    };
  }
  const env = CREDENTIAL_KINDS[kind].env;
  if (env) return { env: { [env]: value }, files: [], sources: [source] };
  return { env: {}, files: [{ path: CODEX_AUTH_PATH, content: value, mode: 0o600 }], sources: [source] };
}

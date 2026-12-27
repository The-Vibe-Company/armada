import {
  authJsonSecrets,
  CODEX_AUTH_ENV,
  decryptSecret,
  MORPH_ENDPOINTS,
  parseCredentialValue,
  parseMorphAccount,
  type Sql,
  VaultError,
} from "@armada/core/server";
import { parseZaiAccount, ZAI_ENDPOINTS } from "@armada/core/zai-coding-plan";

const keyNames = {
  claude_oauth: "CLAUDE_CODE_OAUTH_TOKEN",
  codex_auth: CODEX_AUTH_ENV,
  morph: "AO_MORPH_API_KEY",
  opencode: "OPENCODE_API_KEY",
  zai: "ZAI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  google: "GEMINI_API_KEY",
  xai: "XAI_API_KEY",
} as const;
const kinds = Object.keys(keyNames);
const eligible = `scope='org' and owner_id=$1 and kind::text=any($2::text[])
  and status='active' and (expires_at is null or expires_at>clock_timestamp())`;

export type DurableActorAccountPin = { id: string; version: number };
type Account = DurableActorAccountPin & {
  kind: keyof typeof keyNames;
  name: string;
  value_enc: Uint8Array;
};

function lockAccounts(tx: Sql, orgId: string, ids: readonly string[], nowait = false) {
  return tx.query<DurableActorAccountPin>(
    `select id,version from public.credentials where ${eligible}
     and id=any($3::uuid[]) order by id for share${nowait ? " nowait" : ""}`,
    [orgId, kinds, ids],
  );
}

export async function assertDurableAgentModelAccountIds(tx: Sql, orgId: string, ids: readonly string[]) {
  if (!ids.length) return;
  const { rows } = await lockAccounts(tx, orgId, ids);
  if (rows.length !== new Set(ids.map((id) => id.toLowerCase())).size)
    throw new VaultError("invalid", "Durable agents require active organization model accounts.");
}

// WARNING: A per-row lock_timeout alone would multiply the wait across contended accounts.
export async function lockEnrolmentAccounts(tx: Sql, orgId: string, ids: readonly string[]) {
  if (!ids.length) return;
  const { rows } = await tx.query<{ setting: string }>(
    `select setting, set_config('statement_timeout','750ms',true) from pg_settings
     where name='statement_timeout' and (setting='0' or setting::int>750)`,
  );
  await assertDurableAgentModelAccountIds(tx, orgId, ids);
  if (rows[0]) await tx.query("select set_config('statement_timeout',$1,true)", [rows[0].setting]);
}

export async function durableActorAccountPinsCurrent(
  tx: Sql,
  orgId: string,
  pins: readonly DurableActorAccountPin[],
  explicit: readonly string[] = [],
) {
  const { rows } = await lockAccounts(tx, orgId, [...explicit, ...pins.map(({ id }) => id)], true);
  const current = new Map(rows.map(({ id, version }) => [id, version]));
  return (
    explicit.every((id) => current.has(id.toLowerCase())) &&
    pins.every(({ id, version }) => current.get(id) === version)
  );
}

function accountEnvironment(kind: Account["kind"], value: string) {
  const keyName = keyNames[kind];
  const env: Record<string, string> = {};
  let secret = value;
  let models: string[] | undefined;
  if (kind === "morph") {
    ({ apiKey: secret, models } = parseMorphAccount(value));
    env.AO_MORPH_BASE_URL = MORPH_ENDPOINTS.codex.baseUrl;
    env.AO_MORPH_MODELS = JSON.stringify(models);
  } else if (kind === "zai") {
    ({ apiKey: secret, models } = parseZaiAccount(value));
    env.AO_ZAI_BASE_URL = ZAI_ENDPOINTS.opencode.baseUrl;
    env.AO_ZAI_MODELS = JSON.stringify(models);
  } else if (kind === "claude_oauth") {
    env.ANTHROPIC_OAUTH_TOKEN = secret;
  } else if ((kind === "opencode" || kind === "openai" || kind === "anthropic") && value.trimStart().startsWith("{")) {
    const parsed: { apiKey: string; endpoint: { models?: string[] }; models?: string[] } = JSON.parse(
      parseCredentialValue(kind, value),
    );
    secret = parsed.apiKey;
    models = parsed.models ?? parsed.endpoint.models;
    env[`AO_${kind.toUpperCase()}_ENDPOINT`] = JSON.stringify(parsed.endpoint);
  }
  env[keyName] = secret;
  return { env, models, secrets: kind === "codex_auth" ? [secret, ...authJsonSecrets(secret)] : [secret] };
}

export async function resolveDurableActorAccounts(
  sql: Sql,
  key: string,
  orgId: string,
  { enabled, accountIds }: { enabled: boolean; accountIds: readonly string[] },
) {
  const { rows } = await sql.query<Account>(
    `select * from (
       select distinct on (kind) id,version,kind,name,value_enc,array_position($3::uuid[],id) as priority
       from public.credentials where ${eligible} and ($4 or id=any($3::uuid[]))
       order by kind,priority nulls last,id
     ) accounts order by priority nulls last,id`,
    [orgId, kinds, accountIds, enabled],
  );
  const env: Record<string, string> = {};
  const secrets: string[] = [];
  const pins: DurableActorAccountPin[] = [];
  const metadata = [];
  for (const { id, version, kind, name, value_enc } of rows) {
    const account = await decryptSecret(new Uint8Array(value_enc), key)
      .then((value) => accountEnvironment(kind, value))
      .catch(() => {
        throw new VaultError("unavailable", "A durable agent model account could not be opened.");
      });
    const provider = kind === "claude_oauth" ? "anthropic" : kind === "codex_auth" ? "openai" : kind;
    metadata.push({ id, name, kind, provider, models: account.models });
    pins.push({ id, version });
    Object.assign(env, account.env);
    secrets.push(...account.secrets);
  }
  env.AO_ORG_SUBSCRIPTION_ACCOUNTS = JSON.stringify(metadata);
  return { env, secrets, pins };
}

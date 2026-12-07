import { MODEL_CREDENTIAL_KINDS } from "@armada/core";
import type { CreditBorrowWindowId } from "@armada/core/account-borrows";
import {
  type AccountQuotaPayload,
  type AccountQuotaSnapshot,
  type AccountQuotaSource,
  sanitizeAccountQuotaPayload,
} from "@armada/core/model-quota";
import {
  type AgentDefault,
  accountModelCountsSql,
  accountWaitingCountSql,
  accountWorkingCountSql,
  type CredentialInfo,
  listCredentials,
  type OrgSummary,
  type Sql,
  type VaultStore,
} from "@armada/core/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_KIND_SET: ReadonlySet<string> = new Set(MODEL_CREDENTIAL_KINDS);
const RATE_LIMITED_SQL = `exists(select 1 from public.sandboxes s join public.sandbox_turn_models t on t.sandbox_id=s.id where s.credential_id=c.id and s.deleted_at is null and s.stopped_at is null and s.status='running' and t.rate_limit_retry_at > now() and t.evidence->'terminalOutcome' is null)`;
type MonthlySpend = { periodStart: string; usd: string; unpricedTurns: number };
export type BorrowedCredentialMeta = {
  grantId: string;
  lenderEmail: string | null;
  windowId: CreditBorrowWindowId;
  grantedPercent: number;
  usedPercent: number;
  expiresAt: string;
};
type ListedCredential = CredentialInfo & {
  monthlySpend?: MonthlySpend;
  exhaustedUntil?: string;
  quota?: AccountQuotaSnapshot;
  borrowed?: BorrowedCredentialMeta;
};
type Row = {
  exhausted_until: string | null;
  quota_source: AccountQuotaSource | null;
  quota_observed_at: string | Date | null;
  quota_payload: AccountQuotaPayload | null;
  monthly_spend: MonthlySpend | null;
  borrowed_meta: BorrowedCredentialMeta | null;
  result_scope: "user" | "org" | "borrowed";
  org_id: string | null;
  org_name: string | null;
  org_role: OrgSummary["role"] | null;
  boat_present: boolean | null;
  id: string | null;
  name: string;
  max_agents: number | null;
  model_limits: Record<string, number>;
  model_counts: Record<string, { runningAgents: number; waitingAgents: number }>;
  running_agents: string;
  rate_limited: boolean;
  waiting_agents: string;
  is_default: boolean;
  created_by: string | null;
  share_quota_with_org: boolean | null;
  status: string;
  expires_at: string | Date | null;
  updated_at: string | Date;
  version: number;
  kind: CredentialInfo["kind"];
  created_at: string | Date;
};
const instant = (value: string | Date) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function quotaSnapshot(row: Row) {
  if (
    !row.quota_source ||
    !row.quota_observed_at ||
    !row.quota_payload ||
    typeof row.quota_payload !== "object" ||
    Array.isArray(row.quota_payload)
  )
    return undefined;
  const sanitized = sanitizeAccountQuotaPayload(row.quota_source, row.quota_payload);
  return {
    ...sanitized,
    source: row.quota_source,
    observedAt: instant(row.quota_observed_at),
  } satisfies AccountQuotaSnapshot;
}

/** Metadata only; caller identity and service-token org binding are supplied by the authenticated control route. */
export function createSqlCredentialList(sql: Sql, store: VaultStore) {
  return async (userId: string, ref: string | undefined) => {
    const wanted = ref?.trim().toLowerCase();
    const countsSql = `${accountModelCountsSql("c.id", "c.model_limits")} as model_counts,${accountWorkingCountSql("c.id")} as running_agents,${accountWaitingCountSql("c.id", "c.max_agents")} as waiting_agents,${RATE_LIMITED_SQL} as rate_limited`;
    const result = await sql.query<{ entries: Row[]; defaults: AgentDefault[] }>(
      `with memberships as materialized (
         select o.id as org_id, o.name as org_name, m.role::text as org_role,
           o.boat_api_key_enc is not null as boat_present
         from public.members m join public.orgs o on o.id=m.org_id
         where m.user_id=$1::uuid and ($2::uuid is null or m.org_id=$2::uuid)
       ), entries as (
         select 'user'::text as result_scope, null::uuid as org_id, null::text as org_name,
           null::text as org_role, null::boolean as boat_present,
           c.id,c.name,c.max_agents,c.model_limits,${countsSql},c.is_default,null::uuid as created_by,c.share_quota_with_org,c.status,c.expires_at,c.updated_at,c.version,c.kind::text as kind,c.created_at,null::jsonb as borrowed_meta
         from public.credentials c where c.scope='user' and c.owner_id=$1::uuid and c.status is distinct from 'deleted'
         union all
         select 'org'::text, m.org_id,m.org_name,m.org_role,m.boat_present,
           c.id,c.name,c.max_agents,c.model_limits,${countsSql},c.is_default,c.created_by,null::boolean,c.status,c.expires_at,c.updated_at,c.version,c.kind::text,c.created_at,null::jsonb
         from memberships m left join public.credentials c
           on c.scope='org' and c.owner_id=m.org_id and c.status is distinct from 'deleted'
         union all
         select 'borrowed'::text, b.org_id, m.org_name, m.org_role, null::boolean,
           c.id,c.name,c.max_agents,c.model_limits,${countsSql},false,null::uuid,null::boolean,c.status,c.expires_at,c.updated_at,c.version,c.kind::text,c.created_at,
           jsonb_build_object(
             'grantId', b.id,
             'lenderEmail', lu.email::text,
             'windowId', b.window_id,
             'grantedPercent', b.granted_percent::float8,
             'usedPercent', b.used_percent::float8,
             'expiresAt', to_char(b.expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           )
         from public.account_credit_requests b
         join memberships m on m.org_id=b.org_id
         join public.members lm on lm.org_id=b.org_id and lm.user_id=b.lender_id
         join public.credentials c on c.id=b.account_id and c.version=b.account_version
         left join auth.users lu on lu.id=b.lender_id
         where b.borrower_id=$1::uuid and b.status='approved' and b.revoked_at is null and b.expires_at>now()
           and b.granted_percent is not null and b.used_percent<b.granted_percent
           and c.scope='user' and c.owner_id=b.lender_id and c.status='active'
           and (c.expires_at is null or c.expires_at>now())
       ), with_account_status as (
         select e.*, x.resets_at as exhausted_until,
           q.source as quota_source, q.observed_at as quota_observed_at, q.payload as quota_payload,
           case when e.result_scope<>'borrowed' and s.account_id is not null then jsonb_build_object(
           'periodStart', to_char(s.period_start, 'YYYY-MM-DD'),
           'usd', trim_scale(s.usd)::text,
           'unpricedTurns', s.unpriced_turns
         ) end as monthly_spend
         from entries e left join public.account_spend s on s.account_id=e.id
           and s.period_start=date_trunc('month', statement_timestamp() at time zone 'UTC')::date
         left join public.account_exhaustion x on x.account_id=e.id and x.account_version=e.version
           and x.resets_at>statement_timestamp()
         left join public.account_quota q on q.account_id=e.id and q.account_version=e.version
       ) select coalesce((select jsonb_agg(e order by lower(e.org_name), e.org_id, e.kind) from with_account_status e),'[]'::jsonb) as entries,
         coalesce((select jsonb_agg(jsonb_build_object('harness',d.harness,'credentialId',d.credential_id,'model',d.model) order by d.harness) from public.agent_defaults d where d.user_id=$1::uuid),'[]'::jsonb) as defaults`,
      [userId, wanted && UUID.test(wanted) ? wanted : null],
    );
    const orgs = new Map<string, OrgSummary>();
    const keys = new Map<string, boolean>();
    const credentials = new Map<string, Row[]>();
    const user: Row[] = [];
    const borrowedRows: Row[] = [];
    for (const row of result.rows[0]?.entries ?? []) {
      if (row.result_scope === "org" && row.org_id !== null) {
        orgs.set(row.org_id, { id: row.org_id, name: row.org_name!, role: row.org_role! });
        keys.set(row.org_id, row.boat_present === true);
        if (!credentials.has(row.org_id)) credentials.set(row.org_id, []);
      }
      if (row.id === null) continue;
      if (row.result_scope === "user") user.push(row);
      else if (row.result_scope === "borrowed") borrowedRows.push(row);
      else credentials.get(row.org_id!)!.push(row);
    }
    // Keep core's exact name/UUID/empty-ref resolution, ordering, synthetic Boat entry and payload policy.
    let mapRow!: (row: Row, scope: "user" | "org" | "borrowed", viewerId?: string) => ListedCredential;
    const listed = await listCredentials(
      {
        ...store,
        agentDefaults: async () => result.rows[0]?.defaults ?? [],
        memberships: async () => [...orgs.values()],
        listCredentials: async (scope, ownerId, viewerId) => {
          const rows = scope === "user" ? (ownerId === userId ? user : []) : (credentials.get(ownerId) ?? []);
          // Core resolves authority first; format only the metadata it actually requests.
          mapRow = (row, rowScope, viewer): ListedCredential => {
            const canMakePrivate =
              rowScope === "org" && viewer !== undefined && row.org_role === "admin" && MODEL_KIND_SET.has(row.kind)
                ? row.created_by === null || row.created_by === viewer
                : undefined;
            const quota = quotaSnapshot(row);
            return {
              id: row.id!,
              ...(row.monthly_spend ? { monthlySpend: row.monthly_spend } : {}),
              ...(row.exhausted_until ? { exhaustedUntil: instant(row.exhausted_until) } : {}),
              ...(quota ? { quota } : {}),
              ...(rowScope === "borrowed" && row.borrowed_meta ? { borrowed: row.borrowed_meta } : {}),
              name: row.name,
              maxAgents: row.max_agents,
              modelLimits: row.model_limits ?? {},
              modelCounts: row.model_counts ?? {},
              runningAgents: Number(row.running_agents ?? 0),
              ...(row.rate_limited ? { rateLimited: true } : {}),
              waitingAgents: Number(row.waiting_agents ?? 0),
              isDefault: row.is_default,
              ...(canMakePrivate === undefined ? {} : { canMakePrivate }),
              ...(rowScope === "user" && MODEL_KIND_SET.has(row.kind) && typeof row.share_quota_with_org === "boolean"
                ? { shareQuotaWithOrg: row.share_quota_with_org }
                : {}),
              status: row.status,
              expiresAt: row.expires_at ? instant(row.expires_at) : null,
              updatedAt: instant(row.updated_at),
              version: row.version,
              kind: row.kind,
              createdAt: instant(row.created_at),
            };
          };
          return rows.map((row) => mapRow(row, scope, viewerId));
        },
        hasOrgBoatKey: async (id) => keys.get(id) ?? false,
      },
      userId,
      ref,
    );
    const orgIds = new Set(listed.orgs.map((org) => org.id));
    const borrowed = borrowedRows
      .filter((row) => row.org_id !== null && orgIds.has(row.org_id))
      .map((row) => mapRow(row, "borrowed"));
    return borrowed.length ? { ...listed, borrowed } : listed;
  };
}

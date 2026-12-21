import { MODEL_CREDENTIAL_KINDS } from "@armada/core";
import type { CreditBorrowWindowId } from "@armada/core/account-borrows";
import {
  type AccountQuotaPayload,
  type AccountQuotaSnapshot,
  type AccountQuotaSource,
  sanitizeAccountQuotaPayload,
} from "@armada/core/model-quota";
import {
  ACCOUNT_WORKING_PREDICATE,
  type AgentDefault,
  accountCapacityModelSql,
  type CredentialInfo,
  listCredentials,
  type OrgSummary,
  type Sql,
  type VaultStore,
} from "@armada/core/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_KIND_SET: ReadonlySet<string> = new Set(MODEL_CREDENTIAL_KINDS);
const RATE_LIMITED_SQL = `exists(select 1 from public.sandboxes s join public.sandbox_turn_models t on t.sandbox_id=s.id where s.credential_id=e.id and s.deleted_at is null and s.stopped_at is null and s.status='running' and t.rate_limit_retry_at > now() and t.evidence->'terminalOutcome' is null)`;
// Aggregate work once for the credentials selected by the visibility query. Model discovery is
// separate because the wire contract also includes historical models with zero current work.
const ACCOUNT_COUNTS_CTES = `visible_accounts as materialized (
  select distinct id, kind, max_agents, model_limits from entries where id is not null
), account_turns as materialized (
  select q.sandbox_id,q.account_id,${accountCapacityModelSql("a", "q.model")} as model,q.state,q.credential_version,q.dispatch_generation,q.queued_generation
  from public.account_turn_queue q join visible_accounts a on a.id=q.account_id
), working_sandboxes as materialized (
  select s.id,s.credential_id,s.model
  from visible_accounts a join public.sandboxes s on s.credential_id=a.id
  where ${ACCOUNT_WORKING_PREDICATE}
), work_sources as (
  select s.credential_id as account_id,s.id as sandbox_id,coalesce(turn.model,s.model) as model,
    coalesce(turn.all_models,false) as all_models
  from working_sandboxes s
  cross join lateral (
    select (array_agg(q.model order by q.sequence desc))[1] as model,bool_or(q.model is null) as all_models
    from public.account_turn_queue q where q.sandbox_id=s.id
      and (q.state in ('admitted','dispatching') or (q.state='failed' and q.dispatch_generation is not null))
  ) turn
  union all
  -- A terminal uncertain receipt retains its charge until physical stop or delete.
  select q.account_id,q.sandbox_id,q.model,q.model is null
  from account_turns q join public.sandboxes s on s.id=q.sandbox_id and s.credential_id=q.account_id
  where q.state='failed' and q.dispatch_generation is not null and s.stopped_at is null and s.deleted_at is null
  union all
  select r.account_id,r.sandbox_id,r.model,r.model is null
  from public.account_agent_reservations r join visible_accounts a on a.id=r.account_id
  where not exists (
    select 1 from public.sandboxes ended where ended.id=r.sandbox_id
      and (ended.deleted_at is not null or ended.stopped_at is not null)
      and not exists (
        select 1 from public.account_turn_queue q where q.sandbox_id=ended.id
          and q.state='dispatching' and q.dispatch_generation=ended.lifecycle_generation
      )
  )
), work_by_sandbox as materialized (
  select account_id,sandbox_id,bool_or(all_models) as all_models,
    array_agg(distinct model) filter (where model is not null) as models
  from (
    select w.account_id,w.sandbox_id,w.all_models,${accountCapacityModelSql("a", "w.model")} as model
    from work_sources w join visible_accounts a on a.id=w.account_id
  ) normalized group by account_id,sandbox_id
), running_by_account as (
  select account_id,count(*) as running,count(*) filter (where all_models) as wildcard
  from work_by_sandbox group by account_id
), running_by_model as (
  -- Wildcard work is added once to each model, even when the same sandbox has a specific charge.
  select account_id,model,count(*) as running
  from work_by_sandbox cross join lateral unnest(models) as model where not all_models
  group by account_id,model
), waiting_by_model as materialized (
  select q.account_id,q.model,count(*) as waiting
  from account_turns q
  join visible_accounts a on a.id=q.account_id
  join public.sandboxes s on s.id=q.sandbox_id and s.credential_id=q.account_id
    and s.credential_version=q.credential_version
  left join running_by_account ra on ra.account_id=q.account_id
  left join running_by_model rm on rm.account_id=q.account_id and rm.model=q.model
  left join working_sandboxes ws on ws.id=s.id
  where q.state='queued'
    and (coalesce(ra.running,0)>=a.max_agents
      or coalesce(ra.wildcard,0)+coalesce(rm.running,0)>=(a.model_limits->>q.model)::integer)
    and ws.id is null
    and not exists (
      select 1 from public.account_agent_reservations own_slot
      where own_slot.sandbox_id=s.id and own_slot.account_id=q.account_id
    )
    and not exists (
      select 1 from public.account_turn_queue active where active.sandbox_id=s.id and active.state='dispatching'
    )
    and s.deleted_at is null and s.expires_at>now() and s.stop_requested_at is null
    and s.status in ('ready','running','stopped')
    and (s.status<>'stopped' or s.lifecycle_generation=q.queued_generation)
  group by q.account_id,q.model
), waiting_by_account as (
  select account_id,sum(waiting)::bigint as waiting from waiting_by_model group by account_id
), raw_models as (
  select id as account_id,jsonb_object_keys(model_limits) as model from visible_accounts
  union select s.credential_id,s.model
    from public.sandboxes s join visible_accounts a on a.id=s.credential_id where s.model is not null
  union select account_id,model from account_turns where model is not null
  union select r.account_id,r.model
    from public.account_agent_reservations r join visible_accounts a on a.id=r.account_id where r.model is not null
), account_models as (
  select distinct m.account_id,${accountCapacityModelSql("a", "m.model")} as model
  from raw_models m join visible_accounts a on a.id=m.account_id
), model_counts as (
  select m.account_id,jsonb_object_agg(m.model,jsonb_build_object(
    'runningAgents',coalesce(ra.wildcard,0)+coalesce(rm.running,0),
    'waitingAgents',coalesce(wm.waiting,0)
  )) as counts
  from account_models m
  left join running_by_account ra on ra.account_id=m.account_id
  left join running_by_model rm on rm.account_id=m.account_id and rm.model=m.model
  left join waiting_by_model wm on wm.account_id=m.account_id and wm.model=m.model
  group by m.account_id
)`;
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
    const result = await sql.query<{ entries: Row[]; defaults: AgentDefault[] }>(
      `with memberships as materialized (
         select o.id as org_id, o.name as org_name, m.role::text as org_role,
           o.boat_api_key_enc is not null as boat_present
         from public.members m join public.orgs o on o.id=m.org_id
         where m.user_id=$1::uuid and ($2::uuid is null or m.org_id=$2::uuid)
       ), entries as (
         select 'user'::text as result_scope, null::uuid as org_id, null::text as org_name,
           null::text as org_role, null::boolean as boat_present,
           c.id,c.name,c.max_agents,c.model_limits,c.is_default,null::uuid as created_by,c.share_quota_with_org,c.status,c.expires_at,c.updated_at,c.version,c.kind::text as kind,c.created_at,null::jsonb as borrowed_meta
         from public.credentials c where c.scope='user' and c.owner_id=$1::uuid and c.status is distinct from 'deleted'
         union all
         select 'org'::text, m.org_id,m.org_name,m.org_role,m.boat_present,
           c.id,c.name,c.max_agents,c.model_limits,c.is_default,c.created_by,null::boolean,c.status,c.expires_at,c.updated_at,c.version,c.kind::text,c.created_at,null::jsonb
         from memberships m left join public.credentials c
           on c.scope='org' and c.owner_id=m.org_id and c.status is distinct from 'deleted'
         union all
         select 'borrowed'::text, b.org_id, m.org_name, m.org_role, null::boolean,
           c.id,c.name,c.max_agents,c.model_limits,false,null::uuid,null::boolean,c.status,c.expires_at,c.updated_at,c.version,c.kind::text,c.created_at,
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
       ), ${ACCOUNT_COUNTS_CTES}, with_account_status as (
         select e.*, mc.counts as model_counts, ra.running as running_agents, wa.waiting as waiting_agents,
           ${RATE_LIMITED_SQL} as rate_limited, x.resets_at as exhausted_until,
           q.source as quota_source, q.observed_at as quota_observed_at, q.payload as quota_payload,
           case when e.result_scope<>'borrowed' and s.account_id is not null then jsonb_build_object(
           'periodStart', to_char(s.period_start, 'YYYY-MM-DD'),
           'usd', trim_scale(s.usd)::text,
           'unpricedTurns', s.unpriced_turns
         ) end as monthly_spend
         from entries e
         left join model_counts mc on mc.account_id=e.id
         left join running_by_account ra on ra.account_id=e.id
         left join waiting_by_account wa on wa.account_id=e.id
         left join public.account_spend s on s.account_id=e.id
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
    let mapRow!: (row: Row, scope: "user" | "org" | "borrowed", viewerId?: string) => ListedCredential;
    const listed = await listCredentials(
      {
        ...store,
        agentDefaults: async () => result.rows[0]?.defaults ?? [],
        memberships: async () => [...orgs.values()],
        listCredentials: async (scope, ownerId, viewerId) => {
          const rows = scope === "user" ? (ownerId === userId ? user : []) : (credentials.get(ownerId) ?? []);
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

import type { Harness } from "@armada/core";
import {
  attributeQuotaDelta,
  borrowRemainingPercent,
  type CreditBorrowRecord,
  type CreditBorrowStatus,
  isBorrowGrantActive,
  type TeamSubscriptionSummary,
} from "@armada/core/account-borrows";
import type { creditBorrowDecide, creditBorrowList, creditBorrowRequest } from "@armada/core/contract";
import {
  type AccountQuotaPayload,
  type AccountQuotaSnapshot,
  type AccountQuotaSource,
  findLowQuotaBlockingWindow,
  formatLowQuotaLaunchRefusal,
  sanitizeAccountQuotaPayload,
} from "@armada/core/model-quota";
import { isRecord, type Sql, VaultError, type VaultStore } from "@armada/core/server";
import type { z } from "zod";
import { type ResendMailConfig, sendCreditBorrowEmail } from "./resend-mail.ts";

const WEEK_MS = 7 * 86_400_000;
const SUB_KINDS = "'claude_oauth','codex_auth','antigravity','zai'";
const LABEL_LIST =
  "five_hour:5-hour window,seven_day:7-day window,primary:primary window,secondary:secondary window,claude_oauth:Claude Code,codex_auth:Codex,antigravity:Antigravity,zai:Z.ai Coding Plan";
const LABELS = Object.fromEntries(LABEL_LIST.split(",").map((s) => s.split(":"))) as Record<string, string>;

type Actor = { userId: string; allowedOrgId?: string | undefined };
type CreateIn = Omit<z.output<typeof creditBorrowRequest.input>, "org"> & { orgId: string };
type DecideIn = z.output<typeof creditBorrowDecide.input>;
type ListIn = Omit<z.output<typeof creditBorrowList.input>, "org">;
export type AccountBorrowsOptions = {
  sql: Sql;
  store: VaultStore;
  mail?: ResendMailConfig | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
};
type BorrowRow = Omit<CreditBorrowRecord, "remainingPercent" | "accountName" | "accountKind"> & {
  accountName: string | null;
  accountKind: string | null;
};
type TeamRow = Pick<TeamSubscriptionSummary, "accountId" | "accountName" | "kind" | "ownerId" | "ownerEmail"> & {
  source: AccountQuotaSource | null;
  observedAt: string | null;
  payload: AccountQuotaPayload | null;
};

const ts = (c: string) => `to_char(${c} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const borrowSql = (status = "r.status") =>
  `select r.id,r.org_id as "orgId",r.account_id as "accountId",r.account_version as "accountVersion",c.name as "accountName",c.kind::text as "accountKind",r.lender_id as "lenderId",lu.email::text as "lenderEmail",r.borrower_id as "borrowerId",bu.email::text as "borrowerEmail",r.window_id as "windowId",r.requested_percent::float8 as "requestedPercent",r.granted_percent::float8 as "grantedPercent",r.baseline_used_percent::float8 as "baselineUsedPercent",r.used_percent::float8 as "usedPercent",r.last_observed_used_percent::float8 as "lastObservedUsedPercent",${ts("r.last_attributed_at")} as "lastAttributedAt",r.note,${status} as status,r.mail_delivery as "mailDelivery",${ts("r.expires_at")} as "expiresAt",${ts("r.created_at")} as "createdAt",${ts("r.decided_at")} as "decidedAt",${ts("r.revoked_at")} as "revokedAt",${ts("r.updated_at")} as "updatedAt" from public.account_credit_requests r left join public.credentials c on c.id=r.account_id left join auth.users lu on lu.id=r.lender_id left join auth.users bu on bu.id=r.borrower_id`;
const TEAM_SQL = `select c.id as "accountId",c.name as "accountName",c.kind::text as kind,c.owner_id as "ownerId",u.email::text as "ownerEmail",q.source,${ts("q.observed_at")} as "observedAt",q.payload from public.credentials c join public.members m on m.org_id=$1 and m.user_id=c.owner_id left join auth.users u on u.id=c.owner_id left join public.account_quota q on q.account_id=c.id and q.account_version=c.version where c.scope='user' and c.status='active' and c.share_quota_with_org=true and c.owner_id<>$2 and c.kind in (${SUB_KINDS}) order by lower(coalesce(u.email,'')),lower(c.name),c.id`;
const TARGET_SQL = `select c.id as "accountId",c.name as "accountName",c.kind::text as kind,c.owner_id as "ownerId",u.email::text as "ownerEmail",c.version,c.share_quota_with_org as shared from public.credentials c join public.members m on m.org_id=$1 and m.user_id=c.owner_id left join auth.users u on u.id=c.owner_id where c.id=$2 and c.scope='user' and c.status='active' and c.kind in (${SUB_KINDS})`;
const LOCK_SQL = `select id,org_id as "orgId",account_id as "accountId",account_version as "accountVersion",lender_id as "lenderId",borrower_id as "borrowerId",window_id as "windowId",requested_percent::float8 as "requestedPercent",status from public.account_credit_requests where id=$1 for update`;
const EXPIRE_SQL = `update public.account_credit_requests set status='expired',updated_at=$1::timestamptz where status in ('pending','approved') and expires_at<=$1::timestamptz and ($2::uuid is null or org_id=$2::uuid) and ($3::uuid is null or id=$3::uuid)`;
const EXPIRE_PREVIOUS_GRANT_SQL = `update public.account_credit_requests g set status='expired',updated_at=$2::timestamptz
  from public.account_credit_requests r where r.id=$1 and g.org_id=r.org_id and g.account_id=r.account_id
    and g.borrower_id=r.borrower_id and g.status='approved' and g.expires_at<=$2::timestamptz`;
const INSERT_SQL = `insert into public.account_credit_requests(org_id,account_id,account_version,lender_id,borrower_id,window_id,requested_percent,note,status,mail_delivery,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10::timestamptz) returning id`;
const APPROVE_SQL = `update public.account_credit_requests set status='approved',granted_percent=$2,baseline_used_percent=$3,last_observed_used_percent=$4,expires_at=$5::timestamptz,decided_at=$6::timestamptz,updated_at=$6::timestamptz where id=$1`;

const clampPct = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(100, v)) * 100) / 100 : null;
const posNum = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};
const findWin = (p: unknown, id: string) =>
  isRecord(p) && Array.isArray(p.windows)
    ? (p as unknown as AccountQuotaPayload).windows.find((w) => w.id === id || w.kind === id)
    : undefined;
const toMs = (v: string | Date | null | undefined) =>
  v == null ? Number.NaN : v instanceof Date ? v.getTime() : Date.parse(v);

const ALLOW_SQL = `select window_id as "windowId",granted_percent::float8 as "grantedPercent",baseline_used_percent::float8 as "baselineUsedPercent" from public.account_credit_requests where account_id=$1 and account_version=$2 and org_id=$3 and borrower_id=$4 and status='approved' and revoked_at is null and expires_at>$5::timestamptz and granted_percent is not null and used_percent<granted_percent for share`;
const METER_GRANTS_SQL = `select id,borrower_id as "borrowerId",window_id as "windowId",granted_percent::float8 as "grantedPercent",baseline_used_percent::float8 as "baselineUsedPercent",used_percent::float8 as "usedPercent",last_observed_used_percent::float8 as "lastObservedUsedPercent",coalesce(last_attributed_at,decided_at,created_at) as since from public.account_credit_requests where account_id=$1 and account_version=$2 and status='approved' and revoked_at is null and expires_at>$3::timestamptz and granted_percent is not null order by id for update`;
// A launch can be claimed repeatedly before readiness. Preserve fallback once a prompt
// could have been issued, even if its receipt or metering has not arrived yet.
const METER_SB_SQL = `select owner_id as "ownerId",harness::text as harness,created_at as "createdAt",stopped_at as "stoppedAt",deleted_at as "deletedAt",last_observed_at as "lastObservedAt",usage_turns as "usageTurns" from public.sandboxes s
  where credential_id=$1 and credential_version=$2
    and not (s.usage_turns is null and s.task_prompt_id is null
      and s.status not in ('ready','running')
      and coalesce((
        select t.from_status='starting' from public.sandbox_transitions t
        where t.sandbox_id=s.id order by t.id limit 1),
        s.status='starting' and s.lifecycle_generation=1 and exists(
          select 1 from public.jobs j where j.sandbox_id=s.id and j.generation=1 and j.kind='launch'))
      and not exists(
        select 1 from public.sandbox_transitions t where t.sandbox_id=s.id
          and t.to_status in ('ready','running')))
    and ((deleted_at is null and stopped_at is null) or stopped_at>=$3::timestamptz or deleted_at>=$3::timestamptz or last_observed_at>=$3::timestamptz or created_at>=$3::timestamptz)`;
const METER_UPD_SQL = `update public.account_credit_requests set used_percent=$2,baseline_used_percent=coalesce(baseline_used_percent,$3),last_observed_used_percent=$3,last_attributed_at=$4::timestamptz,status=case when $5::boolean then 'exhausted' else status end,updated_at=$4::timestamptz where id=$1 and status='approved'`;

export function activeBorrowGrantSql(credAlias: string, userParam: string, orgParam: string, nowExpr = "now()") {
  return `exists (select 1 from public.account_credit_requests b where b.account_id=${credAlias}.id and b.account_version=${credAlias}.version and ${credAlias}.scope='user' and b.lender_id=${credAlias}.owner_id and b.org_id=${orgParam} and b.borrower_id=${userParam} and b.status='approved' and b.revoked_at is null and b.expires_at>${nowExpr} and b.granted_percent is not null and b.used_percent<b.granted_percent and exists (select 1 from public.members lm where lm.org_id=b.org_id and lm.user_id=b.lender_id))`;
}

type GrantRow = Pick<
  CreditBorrowRecord,
  "id" | "borrowerId" | "windowId" | "baselineUsedPercent" | "usedPercent" | "lastObservedUsedPercent"
> & { grantedPercent: number; since: string | Date };
type SbRow = Record<"createdAt" | "stoppedAt" | "deletedAt" | "lastObservedAt", string | Date | null> & {
  ownerId: string;
  harness: Harness;
  usageTurns: unknown;
};

export async function assertActiveBorrowAllowance(
  tx: Sql,
  id: string,
  ver: number,
  borrowerId: string,
  orgId: string,
  name: string,
  quota: unknown,
  nowMs: number,
) {
  const params = [id, ver, orgId, borrowerId, new Date(nowMs).toISOString()];
  type Allowance = Pick<GrantRow, "windowId" | "grantedPercent" | "baselineUsedPercent">;
  const g = await one<Allowance>(tx, ALLOW_SQL, params);
  if (!g) throw new VaultError("credential_refused", "Borrowed credit grant is no longer active.");
  const cur = clampPct(findWin(quota, g.windowId)?.usedPercent);
  const cap = g.baselineUsedPercent !== null ? g.baselineUsedPercent + g.grantedPercent : null;
  if (cur !== null && cap !== null && Math.round(cur * 100) >= Math.round(cap * 100)) {
    const msg = `Borrowed credit cap (${g.grantedPercent}% on ${LABELS[g.windowId] ?? g.windowId}) for account ${name} has been reached.`;
    throw new VaultError("account_low_quota", msg);
  }
  const qp = isRecord(quota) ? quota : null;
  const wins =
    qp && qp.unavailable !== true && Array.isArray(qp.windows) ? (qp as unknown as AccountQuotaPayload).windows : null;
  const blocking = findLowQuotaBlockingWindow(wins, nowMs);
  if (blocking) throw new VaultError("account_low_quota", formatLowQuotaLaunchRefusal(name, blocking));
}

function ownerWeights(sandboxes: readonly SbRow[], sinceMs: number) {
  const byOwner = new Map<string, { usd: number; tokens: number }>();
  for (const sb of sandboxes) {
    if (
      !(sb.deletedAt == null && sb.stoppedAt == null) &&
      ![sb.stoppedAt, sb.deletedAt, sb.lastObservedAt, sb.createdAt].some((t) => toMs(t) >= sinceMs)
    )
      continue;
    const cur = byOwner.get(sb.ownerId) ?? { usd: 0, tokens: 0 };
    for (const raw of isRecord(sb.usageTurns) && Array.isArray(sb.usageTurns.turns) ? sb.usageTurns.turns : []) {
      if (!isRecord(raw)) continue;
      const pricing = isRecord(raw.pricing) ? raw.pricing : null;
      if (typeof pricing?.capturedAt === "string" && Date.parse(pricing.capturedAt) < sinceMs) continue;
      cur.usd += posNum(pricing?.usd) ?? 0;
      const inputTokens =
        (posNum(raw.inputTokens) ?? 0) +
        (sb.harness === "codex" ? 0 : (posNum(raw.cachedTokens) ?? 0) + (posNum(raw.cacheWriteTokens) ?? 0));
      cur.tokens += inputTokens + (posNum(raw.outputTokens) ?? 0);
    }
    byOwner.set(sb.ownerId, cur);
  }
  const rows = [...byOwner.entries()];
  const allUsd = rows.some(([, w]) => w.usd > 0) && rows.every(([, w]) => w.usd > 0 || w.tokens === 0);
  const anyTok = rows.some(([, w]) => w.tokens > 0);
  return new Map(rows.map(([id, w]) => [id, allUsd ? w.usd : anyTok ? w.tokens : w.usd]));
}

export async function attributeBorrowQuotaDelta(
  sql: Sql,
  input: { accountId: string; accountVersion: number; payload: AccountQuotaPayload; now?: Date },
) {
  const nowIso = (input.now ?? new Date()).toISOString();
  await withTx(sql, async (tx) => {
    const p = [input.accountId, input.accountVersion, nowIso];
    const { rows: grants } = await tx.query<GrantRow>(METER_GRANTS_SQL, p);
    if (!grants.length) return;
    const minMs = Math.min(...grants.map((g) => toMs(g.since)).filter(Number.isFinite));
    const minIso = Number.isFinite(minMs) ? new Date(minMs).toISOString() : nowIso;
    const { rows: sandboxes } = await tx.query<SbRow>(METER_SB_SQL, [input.accountId, input.accountVersion, minIso]);
    const byWindow = new Map<string, GrantRow[]>();
    for (const g of grants) byWindow.set(g.windowId, [...(byWindow.get(g.windowId) ?? []), g]);
    for (const [windowId, list] of byWindow) {
      const curPct = clampPct(findWin(input.payload, windowId)?.usedPercent);
      if (curPct === null) continue;
      const byPrev = new Map<string, { prev: number | null; sinceMs: number; list: GrantRow[] }>();
      for (const g of list) {
        const [prev, sinceMs] = [g.lastObservedUsedPercent ?? g.baselineUsedPercent, toMs(g.since)];
        const grp = byPrev.get(String(prev)) ?? { prev, sinceMs, list: [] };
        if (Number.isFinite(sinceMs) && sinceMs < grp.sinceMs) grp.sinceMs = sinceMs;
        grp.list.push(g);
        byPrev.set(String(prev), grp);
      }
      for (const grp of byPrev.values()) {
        const deltaIn = {
          previousUsedPercent: grp.prev,
          currentUsedPercent: curPct,
          grants: grp.list,
          activeWeightsByOwner: ownerWeights(sandboxes, grp.sinceMs),
        };
        for (const u of attributeQuotaDelta(deltaIn).updates)
          await tx.query(METER_UPD_SQL, [
            u.id,
            Math.min(999.99, Math.max(0, u.nextUsedPercent)),
            curPct,
            nowIso,
            u.exhausted,
          ]);
      }
    }
  });
}
const isDup = (e: unknown) => {
  const err = e as { code?: unknown; errno?: unknown } | null;
  return Boolean(err && (err.code === "ERR_POSTGRES_SERVER_ERROR" ? err.errno : (err.errno ?? err.code)) === "23505");
};
const withTx = <T>(sql: Sql, fn: (tx: Sql) => Promise<T>) => (sql.transaction ? sql.transaction(fn) : fn(sql));
const one = async <T>(sql: Sql, q: string, p: unknown[]) => (await sql.query<T>(q, p)).rows[0];
const toRecord = ({ accountName, accountKind, ...r }: BorrowRow) =>
  ({
    ...r,
    ...(accountName != null ? { accountName } : {}),
    ...(accountKind != null ? { accountKind } : {}),
    remainingPercent: borrowRemainingPercent(r),
  }) satisfies CreditBorrowRecord;

async function assertOrgMember(sql: Sql, orgId: string, userId: string) {
  if (!(await one(sql, "select 1 from public.members where org_id=$1 and user_id=$2", [orgId, userId])))
    throw new VaultError("not_found", "You are not a member of that org.");
}
async function readBorrow(sql: Sql, id: string) {
  const row = await one<BorrowRow>(sql, `${borrowSql()} where r.id=$1`, [id]);
  if (!row) throw new VaultError("not_found", "Credit request not found.");
  return toRecord(row);
}
async function lockReq(tx: Sql, a: Actor, id: string, nowIso: string, ok: readonly CreditBorrowStatus[], verb: string) {
  await tx.query(EXPIRE_SQL, [nowIso, null, id]);
  const row = await one<BorrowRow>(tx, LOCK_SQL, [id]);
  if (!row) throw new VaultError("not_found", "Credit request not found.");
  if (a.allowedOrgId && row.orgId !== a.allowedOrgId)
    throw new VaultError("forbidden", "Token is scoped to another org.");
  const isLender = row.lenderId === a.userId;
  const isBorrower = row.borrowerId === a.userId;
  if (verb === "revoke") {
    if (!isLender && !isBorrower)
      throw new VaultError("forbidden", "Only the account owner or requester can revoke this request.");
    if (!ok.includes(row.status)) throw new VaultError("conflict", `Credit request is already ${row.status}.`);
    if (!isLender && row.status !== "pending")
      throw new VaultError("forbidden", "Only the account owner can revoke an approved grant.");
    return row;
  }
  if (!isLender) throw new VaultError("forbidden", `Only the account owner can ${verb} this request.`);
  if (!ok.includes(row.status)) throw new VaultError("conflict", `Credit request is already ${row.status}.`);
  return row;
}
const setSt = (tx: Sql, id: string, st: string, col: "decided_at" | "revoked_at", at: string) =>
  tx.query(
    `update public.account_credit_requests set status=$2,${col}=$3::timestamptz,updated_at=$3::timestamptz where id=$1`,
    [id, st, at],
  );

export function createAccountBorrows(opts: AccountBorrowsOptions) {
  const { sql, store, mail, fetchImpl = fetch, now = () => new Date() } = opts;
  return {
    async listTeamSubscriptions(actor: Actor, orgId: string) {
      const cur = now();
      await assertOrgMember(sql, orgId, actor.userId);
      const bSql = `${borrowSql()} where r.org_id=$1 and r.borrower_id=$2 and r.status in ('pending','approved') and r.expires_at>$3::timestamptz`;
      const [{ rows: accounts }, { rows: borrows }] = await Promise.all([
        sql.query<TeamRow>(TEAM_SQL, [orgId, actor.userId]),
        sql.query<BorrowRow>(bSql, [orgId, actor.userId, cur.toISOString()]),
      ]);
      const active = new Map<string, CreditBorrowRecord>();
      const pending = new Map<string, CreditBorrowRecord>();
      for (const row of borrows) {
        const rec = toRecord(row);
        if (rec.status === "approved" && isBorrowGrantActive(rec, cur.getTime())) active.set(rec.accountId, rec);
        else if (rec.status === "pending") pending.set(rec.accountId, rec);
      }
      const subscriptions: TeamSubscriptionSummary[] = accounts.map(({ source, observedAt, payload, ...m }) => {
        const quota: AccountQuotaSnapshot | null =
          source && observedAt && payload && typeof payload === "object"
            ? { ...sanitizeAccountQuotaPayload(source, payload), source, observedAt }
            : null;
        const [activeGrant, pendingRequest] = [active.get(m.accountId) ?? null, pending.get(m.accountId) ?? null];
        return { ...m, ownerName: null, quota, activeGrant, pendingRequest };
      });
      return { orgId, subscriptions };
    },

    async setTeamVisibility(actor: Actor, accountId: string, shareQuotaWithOrg: boolean) {
      if (!store.setAccountTeamVisibility) throw new VaultError("unavailable", "Team visibility is unavailable.");
      return store.setAccountTeamVisibility(actor.userId, accountId, shareQuotaWithOrg);
    },

    async createCreditRequest(actor: Actor, input: CreateIn) {
      const cur = now();
      const { orgId, accountId, requestedPercent: pct } = input;
      const winId = input.windowId ?? "seven_day";
      await assertOrgMember(sql, orgId, actor.userId);
      await sql.query(EXPIRE_SQL, [cur.toISOString(), orgId, null]);
      const t = await one<TeamRow & { version: number; shared: boolean }>(sql, TARGET_SQL, [orgId, accountId]);
      if (!t || (!t.shared && t.ownerId !== actor.userId))
        throw new VaultError("not_found", "Visible team account not found.");
      if (t.ownerId === actor.userId)
        throw new VaultError("invalid", "You cannot borrow credits from your own account.");
      const [note, exp, init] = [
        input.note?.trim() || null,
        new Date(cur.getTime() + WEEK_MS).toISOString(),
        mail ? "pending" : "not_configured",
      ];
      let id: string;
      try {
        const p = [orgId, t.accountId, t.version, t.ownerId, actor.userId, winId, pct, note, init, exp];
        id = (await one<{ id: string }>(sql, INSERT_SQL, p))!.id;
      } catch (e) {
        if (isDup(e)) throw new VaultError("conflict", "A pending credit request already exists for this account.");
        throw e;
      }
      const reviewPath = `/harness?creditRequest=${id}`;
      if (mail) {
        const b = await one<{ email: string | null }>(sql, "select email::text as email from auth.users where id=$1", [
          actor.userId,
        ]);
        const reviewUrl = new URL(reviewPath, mail.dashboardUrl).href;
        const msg = {
          to: t.ownerEmail ?? "",
          borrowerEmail: b?.email ?? "A teammate",
          accountName: t.accountName,
          harnessLabel: LABELS[t.kind] ?? t.kind,
          requestedPercent: pct,
          windowLabel: LABELS[winId] ?? winId,
          note,
          reviewUrl,
        };
        const delivery = await sendCreditBorrowEmail(msg, mail, fetchImpl);
        const upd = "update public.account_credit_requests set mail_delivery=$2,updated_at=$3::timestamptz where id=$1";
        await sql.query(upd, [id, delivery, now().toISOString()]);
      }
      return { request: await readBorrow(sql, id), reviewPath };
    },

    async listCreditRequests(actor: Actor, orgId: string, f: Partial<ListIn> = {}) {
      const nowIso = now().toISOString();
      await assertOrgMember(sql, orgId, actor.userId);
      const status =
        "case when r.status in ('pending','approved') and r.expires_at<=$4::timestamptz then 'expired' else r.status end";
      const q = `${borrowSql(status)}
        where r.org_id=$1 and (r.lender_id=$2 or r.borrower_id=$2)
          and ($3::text is null or (${status})=$3)
        order by r.created_at desc,r.id desc`;
      const recs = (await sql.query<BorrowRow>(q, [orgId, actor.userId, f.status ?? null, nowIso])).rows.map(toRecord);
      return {
        incoming: f.role === "outgoing" ? [] : recs.filter((r) => r.lenderId === actor.userId),
        outgoing: f.role === "incoming" ? [] : recs.filter((r) => r.borrowerId === actor.userId),
      };
    },

    async decideCreditRequest(actor: Actor, input: DecideIn) {
      return withTx(sql, async (tx) => {
        const cur = now();
        const nowIso = cur.toISOString();
        const r = await lockReq(tx, actor, input.requestId, nowIso, ["pending"], "decide");
        if (input.decision === "decline") {
          await setSt(tx, r.id, "declined", "decided_at", nowIso);
        } else {
          const qSql = "select payload from public.account_quota where account_id=$1 and account_version=$2";
          const q = await one<{ payload: AccountQuotaPayload | null }>(tx, qSql, [r.accountId, r.accountVersion]);
          const win = q?.payload?.windows?.find((w) => w.id === r.windowId || w.kind === r.windowId);
          const base = clampPct(win?.usedPercent);
          const resetMs = win?.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
          const hrs = input.expiresInHours;
          const future = Number.isFinite(resetMs) && resetMs > cur.getTime();
          const expMs =
            hrs !== undefined ? cur.getTime() + hrs * 3_600_000 : future ? resetMs : cur.getTime() + WEEK_MS;
          const p = [
            r.id,
            input.grantedPercent ?? r.requestedPercent,
            base,
            base,
            new Date(expMs).toISOString(),
            nowIso,
          ];
          try {
            await tx.query(EXPIRE_PREVIOUS_GRANT_SQL, [r.id, nowIso]);
            await tx.query(APPROVE_SQL, p);
          } catch (e) {
            if (isDup(e)) throw new VaultError("conflict", "An approved credit grant already exists for this account.");
            throw e;
          }
        }
        return { request: await readBorrow(tx, r.id) };
      });
    },

    async revokeCreditGrant(actor: Actor, id: string) {
      return withTx(sql, async (tx) => {
        const nowIso = now().toISOString();
        const r = await lockReq(tx, actor, id, nowIso, ["pending", "approved"], "revoke");
        await setSt(tx, r.id, "revoked", "revoked_at", nowIso);
        return { request: await readBorrow(tx, r.id) };
      });
    },
  };
}

export type AccountBorrowsApi = ReturnType<typeof createAccountBorrows>;

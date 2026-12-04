import {
  borrowRemainingPercent,
  type CreditBorrowRecord,
  type CreditBorrowStatus,
  isBorrowGrantActive,
  type TeamSubscriptionSummary,
} from "@armada/core/account-borrows";
import type { creditBorrowDecide, creditBorrowList, creditBorrowRequest } from "@armada/core/contract";
import type { AccountQuotaPayload, AccountQuotaSnapshot, AccountQuotaSource } from "@armada/core/model-quota";
import { type Sql, VaultError, type VaultStore } from "@armada/core/server";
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
const BORROW_SQL = `select r.id,r.org_id as "orgId",r.account_id as "accountId",r.account_version as "accountVersion",c.name as "accountName",c.kind::text as "accountKind",r.lender_id as "lenderId",lu.email::text as "lenderEmail",r.borrower_id as "borrowerId",bu.email::text as "borrowerEmail",r.window_id as "windowId",r.requested_percent::float8 as "requestedPercent",r.granted_percent::float8 as "grantedPercent",r.baseline_used_percent::float8 as "baselineUsedPercent",r.used_percent::float8 as "usedPercent",r.last_observed_used_percent::float8 as "lastObservedUsedPercent",${ts("r.last_attributed_at")} as "lastAttributedAt",r.note,r.status,r.mail_delivery as "mailDelivery",${ts("r.expires_at")} as "expiresAt",${ts("r.created_at")} as "createdAt",${ts("r.decided_at")} as "decidedAt",${ts("r.revoked_at")} as "revokedAt",${ts("r.updated_at")} as "updatedAt" from public.account_credit_requests r left join public.credentials c on c.id=r.account_id left join auth.users lu on lu.id=r.lender_id left join auth.users bu on bu.id=r.borrower_id`;
const TEAM_SQL = `select c.id as "accountId",c.name as "accountName",c.kind::text as kind,c.owner_id as "ownerId",u.email::text as "ownerEmail",q.source,${ts("q.observed_at")} as "observedAt",q.payload from public.credentials c join public.members m on m.org_id=$1 and m.user_id=c.owner_id left join auth.users u on u.id=c.owner_id left join public.account_quota q on q.account_id=c.id and q.account_version=c.version where c.scope='user' and c.status='active' and c.share_quota_with_org=true and c.owner_id<>$2 and c.kind in (${SUB_KINDS}) order by lower(coalesce(u.email,'')),lower(c.name),c.id`;
const TARGET_SQL = `select c.id as "accountId",c.name as "accountName",c.kind::text as kind,c.owner_id as "ownerId",u.email::text as "ownerEmail",c.version,c.share_quota_with_org as shared from public.credentials c join public.members m on m.org_id=$1 and m.user_id=c.owner_id left join auth.users u on u.id=c.owner_id where c.id=$2 and c.scope='user' and c.status='active' and c.kind in (${SUB_KINDS})`;
const LOCK_SQL = `select id,org_id as "orgId",account_id as "accountId",account_version as "accountVersion",lender_id as "lenderId",window_id as "windowId",requested_percent::float8 as "requestedPercent",status from public.account_credit_requests where id=$1 for update`;
const EXPIRE_SQL = `update public.account_credit_requests set status='expired',updated_at=$1::timestamptz where status in ('pending','approved') and expires_at<=$1::timestamptz and ($2::uuid is null or org_id=$2::uuid) and ($3::uuid is null or id=$3::uuid)`;
const INSERT_SQL = `insert into public.account_credit_requests(org_id,account_id,account_version,lender_id,borrower_id,window_id,requested_percent,note,status,mail_delivery,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10::timestamptz) returning id`;
const APPROVE_SQL = `update public.account_credit_requests set status='approved',granted_percent=$2,baseline_used_percent=$3,last_observed_used_percent=$4,expires_at=$5::timestamptz,decided_at=$6::timestamptz,updated_at=$6::timestamptz where id=$1`;

const clampPct = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(100, v)) * 100) / 100 : null;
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

async function prepOrg(sql: Sql, orgId: string, userId: string, nowIso: string) {
  if (!(await one(sql, "select 1 from public.members where org_id=$1 and user_id=$2", [orgId, userId])))
    throw new VaultError("not_found", "You are not a member of that org.");
  await sql.query(EXPIRE_SQL, [nowIso, orgId, null]);
}
async function readBorrow(sql: Sql, id: string) {
  const row = await one<BorrowRow>(sql, `${BORROW_SQL} where r.id=$1`, [id]);
  if (!row) throw new VaultError("not_found", "Credit request not found.");
  return toRecord(row);
}
async function lockReq(tx: Sql, a: Actor, id: string, nowIso: string, ok: readonly CreditBorrowStatus[], verb: string) {
  await tx.query(EXPIRE_SQL, [nowIso, null, id]);
  const row = await one<BorrowRow>(tx, LOCK_SQL, [id]);
  if (!row) throw new VaultError("not_found", "Credit request not found.");
  if (a.allowedOrgId && row.orgId !== a.allowedOrgId)
    throw new VaultError("forbidden", "Token is scoped to another org.");
  if (row.lenderId !== a.userId) throw new VaultError("forbidden", `Only the account owner can ${verb} this request.`);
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
      await prepOrg(sql, orgId, actor.userId, cur.toISOString());
      const { rows: accounts } = await sql.query<TeamRow>(TEAM_SQL, [orgId, actor.userId]);
      const bSql = `${BORROW_SQL} where r.org_id=$1 and r.borrower_id=$2 and r.status in ('pending','approved')`;
      const { rows: borrows } = await sql.query<BorrowRow>(bSql, [orgId, actor.userId]);
      const active = new Map<string, CreditBorrowRecord>();
      const pending = new Map<string, CreditBorrowRecord>();
      for (const row of borrows) {
        const rec = toRecord(row);
        if (rec.status === "approved" && isBorrowGrantActive(rec, cur.getTime())) active.set(rec.accountId, rec);
        else if (rec.status === "pending") pending.set(rec.accountId, rec);
      }
      const subscriptions: TeamSubscriptionSummary[] = accounts.map(({ source, observedAt, payload, ...m }) => {
        const w = payload && typeof payload === "object" && Array.isArray(payload.windows) ? payload.windows : [];
        const quota: AccountQuotaSnapshot | null =
          source && observedAt && payload ? { ...payload, windows: w, source, observedAt } : null;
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
      await prepOrg(sql, orgId, actor.userId, cur.toISOString());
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
      await prepOrg(sql, orgId, actor.userId, now().toISOString());
      const q = `${BORROW_SQL} where r.org_id=$1 and (r.lender_id=$2 or r.borrower_id=$2) and ($3::text is null or r.status=$3) order by r.created_at desc,r.id desc`;
      const recs = (await sql.query<BorrowRow>(q, [orgId, actor.userId, f.status ?? null])).rows.map(toRecord);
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

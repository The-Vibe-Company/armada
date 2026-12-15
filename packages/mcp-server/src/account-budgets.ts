import { budgetPeriod } from "@armada/core/accounts";
import { type ApiBudgetSummary, type accountOperations, budgetResetSchema } from "@armada/core/contract";
import { METERED_CREDENTIAL_KINDS } from "@armada/core/harnesses";
import { type Sql, VaultError } from "@armada/core/server";
import type { z } from "zod";

type ListBudgets = z.output<typeof accountOperations.listApiBudgets.input.body>;
type SetBudget = z.output<typeof accountOperations.setApiBudget.input.body>;

export const BUDGET_COLUMNS = `b.account_id, b.template_id, trim_scale(b.cap_usd)::text as cap_usd,
  b.frequency, to_char(b.reset_anchor at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as anchor`;

export interface BudgetRow {
  account_id: string | null;
  template_id: string | null;
  cap_usd: string;
  frequency: string;
  anchor: string | null;
}

export async function measureBudgets(sql: Sql, rows: readonly BudgetRow[], now: number) {
  const periods = rows.map((row) => {
    const reset = budgetResetSchema.parse({
      frequency: row.frequency,
      ...(row.anchor === null ? {} : { anchor: row.anchor }),
    });
    return { reset, ...budgetPeriod(reset, now) };
  });
  const result: ApiBudgetSummary[] = [];
  if (!rows.length) return result;
  const usage = await sql.query<{ index: number; usd: string; unpriced: number; approximate: number }>(
    `select p.index,trim_scale(u.spent_usd)::text as usd,u.unpriced_turns::int as unpriced,
            u.approximate_turns::int as approximate
     from jsonb_to_recordset($1::text::jsonb) as p(index int, account_id uuid, template_id uuid, start_at timestamptz, end_at timestamptz)
     cross join lateral public.api_budget_usage(p.account_id,p.template_id,p.start_at,p.end_at) u order by p.index`,
    [
      JSON.stringify(
        rows.map(({ account_id, template_id }, index) => ({
          index,
          account_id,
          template_id,
          start_at: periods[index]!.startsAt,
          end_at: periods[index]!.resetsAt,
        })),
      ),
    ],
  );
  for (const [index, row] of rows.entries()) {
    const totals = usage.rows[index];
    if (!totals || totals.index !== index) throw new VaultError("unavailable", "API spending could not be calculated.");
    result.push({
      id: row.account_id ?? row.template_id!,
      capUsd: row.cap_usd,
      ...periods[index]!,
      spentUsd: totals.usd,
      unpricedTurns: totals.unpriced,
      approximateTurns: totals.approximate,
    });
  }
  return result;
}

const accountVisibility = `c.status <> 'deleted' and c.kind::text = any($3::text[])
  and ((c.scope='user' and c.owner_id=m.user_id) or (c.scope='org' and c.owner_id=m.org_id))`;
const templateVisibility = `t.status='active' and t.org_id=m.org_id and (t.scope='org' or t.owner_id=m.user_id)`;

export function createAccountBudgets(sql: Sql, clock: () => number = Date.now) {
  return {
    async list(user: string, input: ListBudgets) {
      const account = input.scope === "account";
      const { rows } = await sql.query<BudgetRow>(
        `select ${BUDGET_COLUMNS} from public.account_api_budgets b
         join public.members m on m.user_id=$1 and m.org_id=$2
         ${
           account
             ? `join public.credentials c on c.id=b.account_id where ${accountVisibility}`
             : `join public.launch_templates t on t.id=b.template_id where ${templateVisibility}`
         }
         order by b.id`,
        account ? [user, input.org, METERED_CREDENTIAL_KINDS] : [user, input.org],
      );
      return { budgets: await measureBudgets(sql, rows, clock()) };
    },

    async set(user: string, input: SetBudget) {
      if (!sql.transaction) throw new VaultError("unavailable", "Budget settings require a transaction.");
      return sql.transaction(async (tx) => {
        const account = input.scope === "account";
        const {
          rows: [target],
        } = await tx.query<{ shared: boolean; admin: boolean }>(
          account
            ? `select c.scope='org' as shared,m.role='admin' as admin from public.members m
               join public.credentials c on c.id=$4 where m.user_id=$1 and m.org_id=$2 and ${accountVisibility}
               for share of m for update of c`
            : `select t.scope='org' as shared,m.role='admin' as admin from public.members m
               join public.launch_templates t on t.id=$3 where m.user_id=$1 and m.org_id=$2 and ${templateVisibility}
               for share of m for update of t`,
          account ? [user, input.org, METERED_CREDENTIAL_KINDS, input.id] : [user, input.org, input.id],
        );
        if (!target) throw new VaultError("not_found", "API account or template not found.");
        if (target.shared && !target.admin)
          throw new VaultError("forbidden", "Only administrators can change a shared budget.");
        const column = account ? "account_id" : "template_id";
        if (!input.budget) {
          await tx.query(`delete from public.account_api_budgets where ${column}=$1`, [input.id]);
          return { budget: null };
        }
        const { capUsd, reset } = input.budget;
        const { rows } = await tx.query<BudgetRow>(
          `insert into public.account_api_budgets as b (${column},cap_usd,frequency,reset_anchor)
           values ($1,$2,$3,$4) on conflict (${column}) do update set cap_usd=excluded.cap_usd,
             frequency=excluded.frequency, reset_anchor=excluded.reset_anchor returning ${BUDGET_COLUMNS}`,
          [input.id, capUsd, reset.frequency, reset.frequency === "never" ? null : reset.anchor],
        );
        return { budget: (await measureBudgets(tx, rows, clock()))[0]! };
      });
    },
  };
}

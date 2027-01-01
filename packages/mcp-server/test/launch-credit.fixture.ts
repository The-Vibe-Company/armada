import { expect } from "bun:test";
import { API_FAILURE_HELP, LaunchError } from "@armada/core";
import { createSqlVaultStore, encryptSecret, type Sql } from "@armada/core/server";
import { createAccountBorrows } from "../src/account-borrows.ts";
import { recordAccountQuotaSnapshot } from "../src/account-quota.ts";
import { controlFailureResponse } from "../src/control-errors.ts";
import { JOBS_WAKE } from "../src/jobs/store.ts";
import { runMcpLaunch } from "../src/mcp-launch-tool.ts";
import { describeToolFailure } from "../src/tool-failure.ts";
import type { ToolContext } from "../src/tools.ts";
import { runtimeWakes } from "../src/wake-bus.ts";
import { publishedFailure } from "./published-response.ts";

export async function approveLaunchCredit(
  sql: Sql,
  orgId: string,
  lender: string,
  borrower: string,
  id: string,
  version: number,
) {
  const store = createSqlVaultStore(sql);
  const api = createAccountBorrows({ sql, store });
  const observed = Date.now() - 60000;
  const resetsAt = new Date(observed + 86400000).toISOString();
  await recordAccountQuotaSnapshot(sql, {
    id,
    version,
    source: "claude_rate_limit",
    observedAt: new Date(observed).toISOString(),
    eventAt: observed,
    payload: { windows: [{ id: "seven_day", label: "7d", kind: "seven_day", usedPercent: 20, resetsAt }] },
  });
  const terms = { orgId, accountId: id, requestedPercent: 15, windowId: "seven_day" as const };
  const { request } = await api.createCreditRequest({ userId: borrower }, terms);
  await api.decideCreditRequest({ userId: lender }, { requestId: request.id, decision: "approve" });
  return () => api.revokeCreditGrant({ userId: lender }, request.id);
}

export async function expectBorrowRefusal(
  sql: Sql,
  rest: () => Promise<unknown>,
  context: Pick<ToolContext, "caller" | "data" | "admitModalLaunch" | "launchDocker">,
  input: unknown,
) {
  const code = "borrowed_credit_unsupported";
  const error = { code, message: API_FAILURE_HELP[code] };
  const effects = async () =>
    (
      await sql.query(`select
    (select count(*) from sandboxes) as sandboxes,
    (select count(*) from jobs) as jobs,
    (select count(*) from docker_launch_manifests) as manifests,
    (select count(*) from docker_host_jobs) as mailbox,
    (select count(*) from runtime_commands) as commands,
    (select count(*) from account_turn_queue) as turns,
    (select count(*) from account_agent_reservations) as slots,
    (select count(*) from sandbox_account_usage_pricing) as pricing,
    (select sum(used_percent) from account_credit_requests) as usage`)
    ).rows;
  const before = await effects();
  let wakes = 0;
  const unsubscribe = runtimeWakes.subscribe(JOBS_WAKE, () => {
    wakes++;
  });
  try {
    const failure = await rest().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LaunchError);
    const response = controlFailureResponse(failure);
    expect(response.status).toBe(422);
    expect(publishedFailure().parse(await response.json())).toEqual({ error });
    const mcp = await runMcpLaunch(context as ToolContext, input).catch((e: unknown) => e);
    expect(describeToolFailure(mcp)).toEqual(error);
    expect(await effects()).toEqual(before);
    expect(wakes).toBe(0);
  } finally {
    unsubscribe();
  }
}

export const creditKinds = {
  claude_oauth: "claude",
  codex_auth: "codex",
  zai: "claude",
  antigravity: "antigravity",
} as const;
export async function seedCreditAccount(sql: Sql, key: string, owner: string, kind: keyof typeof creditKinds) {
  const id = crypto.randomUUID();
  const secret = "offline";
  const value = {
    codex_auth: JSON.stringify({ tokens: { account_id: "offline", access_token: secret, refresh_token: secret } }),
    claude_oauth: secret,
    zai: JSON.stringify({ apiKey: secret, models: ["glm-5"] }),
    antigravity: JSON.stringify({ method: "gemini-api-key", apiKey: secret }),
  }[kind];
  await sql.query(
    "insert into credentials(id,version,scope,owner_id,kind,value_enc,share_quota_with_org) values($1,2,'user',$2,$3,$4,true)",
    [id, owner, kind, await encryptSecret(value, key)],
  );
  return id;
}

export async function snapshotUsage(sql: Sql, id: string, version: number, usedPercent: number) {
  const eventAt = Date.now() + (usedPercent - 25) * 1000;
  await recordAccountQuotaSnapshot(sql, {
    id,
    version,
    source: "claude_rate_limit",
    eventAt,
    observedAt: new Date(eventAt).toISOString(),
    payload: {
      windows: [
        {
          id: "seven_day",
          label: "7d",
          kind: "seven_day",
          usedPercent,
          resetsAt: new Date(eventAt + 86400000).toISOString(),
        },
      ],
    },
  });
  return (
    await sql.query(
      "select used_percent::float8 as used from account_credit_requests where account_id=$1 and last_observed_used_percent=$2",
      [id, usedPercent],
    )
  ).rows;
}

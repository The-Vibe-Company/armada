import { expect, test } from "bun:test";
import type { Sql } from "@armada/core/server";
import { createSandboxListTurns } from "../src/sandbox-list-turns.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const fixture = rowOnlyDatabase();

test("list-turns queries only stopped sandboxes with queued or dispatching work", async () => {
  const { db, people, sharedGoldenId, openaiCredentialId } = await fixture();
  const historical = crypto.randomUUID();
  const queued = crypto.randomUUID();
  const dispatching = crypto.randomUUID();
  const stale = crypto.randomUUID();
  for (const id of [historical, queued, dispatching, stale]) {
    await db.query(
      `insert into public.sandboxes(id,boat_id,golden_id,org_id,owner_id,harness,status,stopped_at)
       values($1,$2,$3,$4,$5,'codex','stopped',now())`,
      [id, `bx_${id}`, sharedGoldenId, people.org, people.owner],
    );
  }
  for (const [id, state, offset] of [
    [historical, "failed", 0],
    [queued, "queued", 0],
    [dispatching, "dispatching", 0],
    [stale, "queued", 1],
  ] as const) {
    await db.query(
      `insert into public.account_turn_queue
       (sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,input_hash,input_enc,
        conversation_id,state,queued_generation,dispatch_generation)
       select s.id,$2,$3,s.owner_id,s.org_id,1,1,'fixture',decode('00','hex'),'test',$4,
         s.lifecycle_generation+$5::int,s.lifecycle_generation
       from public.sandboxes s where s.id=$1`,
      [id, crypto.randomUUID(), openaiCredentialId, state, offset],
    );
  }
  let selected: string[] = [];
  const sql: Sql = {
    async query<T>(statement: string, params?: unknown[]) {
      const result = await db.query<T & { id: string }>(statement, params);
      selected = result.rows.map(({ id }) => id);
      return result;
    },
  };
  const listTurns = createSandboxListTurns(sql, ENCRYPTION_KEY);
  const caller = {
    via: "supabase" as const,
    userId: people.owner,
    orgs: [{ orgId: people.org, role: "member" as const }],
  };
  expect(await listTurns(caller, people.org)).toEqual({ [queued]: "queued", [dispatching]: "queued" });
  expect(selected.sort()).toEqual([queued, dispatching, stale].sort());
});

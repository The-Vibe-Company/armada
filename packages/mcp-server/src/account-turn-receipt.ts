import type { SendResult } from "@armada/core/contract";
import { ACCOUNT_WORKING_PREDICATE, encryptSecret, type Sql } from "@armada/core/server";
import { CANCELLED_TURN_MESSAGE } from "./account-turn-recovery.ts";
import { releaseRefusedActivity, restoreFirstConversation } from "./sandbox-lifecycle.ts";

export type CommandEntry = {
  sandbox_id: string;
  request_id: string;
  dispatch_generation: string | null;
};

export async function publishCommand(
  tx: Sql,
  entry: CommandEntry,
  key: string,
  receipt: SendResult | "busy",
  late = false,
) {
  if (receipt === "busy") {
    if (!entry.dispatch_generation) throw new Error("Missing turn generation.");
    await releaseRefusedActivity(tx, entry.sandbox_id, entry.dispatch_generation, entry.request_id);
    await tx.query(
      `with refused as (update public.account_turn_queue set state='failed',dispatch_until=null,dispatch_generation=null,
         failure_reason=case when failure_reason='${CANCELLED_TURN_MESSAGE}' then failure_reason
           else 'Conversation busy. Wait for the current prompt to finish before resending.' end
         where sandbox_id=$1 and request_id=$2 and state=$4 and dispatch_generation=$3
         returning sandbox_id,account_id)
       delete from public.account_agent_reservations r using refused q
       where r.sandbox_id=q.sandbox_id and r.account_id=q.account_id
         and not exists(select 1 from public.account_turn_queue other where other.sandbox_id=q.sandbox_id
           and other.request_id<>$2 and other.state='dispatching')`,
      [entry.sandbox_id, entry.request_id, entry.dispatch_generation, late ? "failed" : "dispatching"],
    );
    return "failed";
  }
  const sealed = await encryptSecret(JSON.stringify(receipt), key);
  await publishAccountTurnReceipt(tx, entry.sandbox_id, entry.request_id, sealed, receipt, late);
  return "admitted";
}

export async function publishAccountTurnReceipt(
  tx: Sql,
  sandboxId: string,
  requestId: string,
  result: Uint8Array,
  receipt: SendResult,
  late = false,
) {
  await tx.query(
    `with admitted as (update public.account_turn_queue set state='admitted',result_enc=$3,failure_reason=null,
        native_prompt_id=case when state='failed' then $5 else native_prompt_id end
        where sandbox_id=$1 and request_id=$2 and state=$4 returning sandbox_id,account_id,native_prompt_id)
      delete from public.account_agent_reservations r using admitted a where r.sandbox_id=a.sandbox_id and r.account_id=a.account_id
        and not exists(select 1 from public.sandboxes s where s.id=a.sandbox_id and s.status='running'
          -- Ordinary runtime idle can settle without a status write when the task was never published.
          -- Once execution evidence owns the charge, a retained reservation would outlive that turn.
          and not ((s.boat_runtime is true or s.runtime_transport is not distinct from 'dialout')
            and ($4='failed' or (${ACCOUNT_WORKING_PREDICATE})))
          and s.activity_lease_id is null and a.native_prompt_id is not null and s.task_prompt_id is distinct from a.native_prompt_id
          and not exists(select 1 from public.runtime_idle_turns t where t.sandbox_id=s.id and t.prompt_id=a.native_prompt_id and t.settled))
        and not exists(select 1 from public.account_turn_queue other where other.sandbox_id=a.sandbox_id and other.request_id<>$2 and other.state='dispatching')`,
    [sandboxId, requestId, result, late ? "failed" : "dispatching", receipt.promptId],
  );
  const { runtime, promptId, conversationId } = receipt;
  if (runtime?.kind === "armada")
    await restoreFirstConversation(tx, sandboxId, requestId, runtime.epoch, promptId, conversationId);
}

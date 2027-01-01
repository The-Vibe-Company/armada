import { decryptSecret } from "@armada/core/server";
import { UNCERTAIN_DISPATCH_MESSAGE } from "./account-turn-recovery.ts";
import { type CommandEvidence, commandEvidence, readCommandOutcome } from "./runtime-commands.ts";

export type PromptMapping = CommandEvidence & {
  native_prompt_id: string | null;
  late_followup: boolean | null;
  result_enc: Uint8Array<ArrayBuffer> | null;
};

const LATE_FOLLOWUP = `q.state='failed' and q.failure_reason='${UNCERTAIN_DISPATCH_MESSAGE}' and q.result_enc is null and q.native_prompt_id is not null
  and exists(select 1 from public.runtime_commands c where c.sandbox_id=q.sandbox_id
    and c.request_id in ('follow_'||q.request_id::text,'docker_prompt_'||q.request_id::text))`;

export const LATE_PROOF = `left join lateral (
   select true as late_followup, evidence.* from (select 1 where ${LATE_FOLLOWUP}) candidate
   left join lateral (${commandEvidence("projection")}) evidence on true
 ) proof on true`;

export async function validatedNativeId(row: PromptMapping, key: string | undefined) {
  if (!row.native_prompt_id || !row.late_followup) return row.native_prompt_id;
  if (!key) return null;
  const receipt = await readCommandOutcome(row, key);
  return receipt && receipt !== "busy" && receipt.promptId === row.native_prompt_id ? receipt.promptId : null;
}

/** One public identity contract for API responses and outbound notifications. */
export async function queuedPromptAliases(
  rows: { request_id: string; result_enc: Uint8Array<ArrayBuffer> | null }[],
  key: string | undefined,
): Promise<Map<string, string>> {
  const aliases = new Map<string, string>();
  for (const row of rows) {
    if (!row.result_enc) continue;
    const receipt = JSON.parse(await decryptSecret(row.result_enc, key));
    if (typeof receipt.promptId === "string") aliases.set(receipt.promptId, row.request_id);
  }
  return aliases;
}

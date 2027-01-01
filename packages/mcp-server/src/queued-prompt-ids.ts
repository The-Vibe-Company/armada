import { decryptSecret } from "@armada/core/server";
import { FOLLOWUP_COMMAND, UNPUBLISHED_FOLLOWUP } from "./account-turn-recovery.ts";
import { type CommandEvidence, commandEvidence, readCommandOutcome } from "./runtime-commands.ts";

export type PromptMapping = CommandEvidence & {
  native_prompt_id: string | null;
  late_followup: boolean | null;
  result_enc: Uint8Array<ArrayBuffer> | null;
};

const LATE_FOLLOWUP = `${UNPUBLISHED_FOLLOWUP}
  and exists(select 1 from public.runtime_commands c where ${FOLLOWUP_COMMAND})`;

function lateProof(purpose: "projection" | "history") {
  return `left join lateral (
   select true as late_followup, evidence.* from (select 1 where ${LATE_FOLLOWUP}) candidate
   left join lateral (${commandEvidence(purpose)}) evidence on true
 ) proof on true`;
}

export const LATE_PROOF = lateProof("projection");
export const DELIVERY_PROOF = lateProof("history");

export async function validatedNativeId(
  row: PromptMapping,
  key: string | undefined,
  purpose: "read" | "prune" = "read",
) {
  if (!row.native_prompt_id || !row.late_followup) return row.native_prompt_id;
  if (!key) {
    if (purpose === "prune" && row.reply_enc) throw new Error("Prompt evidence key unavailable.");
    return null;
  }
  const receipt = await readCommandOutcome(row, key, purpose);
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

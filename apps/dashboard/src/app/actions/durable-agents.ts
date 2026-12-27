"use server";

import { revalidatePath } from "next/cache";
import { type ActionResult, done, fail, formString, isUuid } from "@/lib/action";
import { ControlError } from "@/lib/control";
import { viewerDurableAgents } from "@/lib/data/durable-agents";
import { selectedOrganization } from "@/lib/data/selected-org";
import { durableAgentFailure } from "@/lib/durable-agents";

export async function archiveDurableAgent(_previous: ActionResult | null, data: FormData) {
  const org = formString(data, "org"),
    id = formString(data, "id");
  if (!isUuid(org) || !isUuid(id) || (await selectedOrganization())?.org.id !== org)
    return fail("Switch to that organization before archiving its durable agent.");
  const control = await viewerDurableAgents();
  if (!control) return fail("The Armada server is not configured for this dashboard.");
  try {
    await control.archive(org, id);
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail(durableAgentFailure(error));
  }
  revalidatePath("/durable-agents");
  revalidatePath(`/durable-agents/${id}`);
  return done("Durable agent archived. Sandbox shutdown and permanent volume deletion are scheduled.");
}

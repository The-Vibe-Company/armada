"use server";

import { revalidatePath } from "next/cache";
import { budgetChange } from "@/lib/account-control";
import { type ActionResult, done, fail } from "@/lib/action";
import { ControlError } from "@/lib/control";
import { viewerAccountControl } from "@/lib/data/model-accounts";
import { selectedOrganization } from "@/lib/data/selected-org";
import { HARNESS_PATH } from "@/lib/model-accounts";

export async function changeApiBudget(_previous: ActionResult | null, data: FormData) {
  const parsed = budgetChange(data);
  if (!parsed.success) return fail("Enter a nonnegative amount in USD and a valid UTC reset schedule.");
  const selected = await selectedOrganization();
  if (selected?.org.id !== parsed.data.org) return fail("Switch to that organization first.");
  const control = await viewerAccountControl();
  if (!control) return fail("The Armada server is unavailable.");
  try {
    await control.setApiBudget(parsed.data);
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    if (error.status === 403) return fail("Only an administrator can edit this shared limit.");
    if (error.status === 404) return fail("This account or template is no longer available.");
    return fail("Could not confirm the change. Refresh to check the limit.");
  }
  revalidatePath(parsed.data.scope === "account" ? HARNESS_PATH : "/templates");
  return done(parsed.data.budget ? "API spending limit saved." : "API spending limit removed.");
}

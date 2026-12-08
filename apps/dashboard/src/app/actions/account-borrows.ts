"use server";

import { accountBorrowOperations } from "@armada/core/contract";
import { revalidatePath } from "next/cache";
import { creditBorrowFailure } from "@/lib/account-borrows";
import { type ActionResult, done, fail, formString } from "@/lib/action";
import { ControlError, controlPost } from "@/lib/control";
import { viewerBorrowControlOptions } from "@/lib/data/account-borrows";
import { selectedOrganization } from "@/lib/data/selected-org";

type SafeSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { message?: string }[] } };
};
const optionalNum = (raw: string) => (raw.trim() ? Number(raw.trim()) : undefined);

async function runBorrowAction<TInput extends object, TOutput>(
  data: FormData,
  operation: { route: { path: string }; input: { body: SafeSchema<TInput> }; output: SafeSchema<TOutput> },
  feature: string,
  buildInput: (orgId: string) => unknown,
  onSuccess: (output: TOutput, input: TInput) => string,
) {
  const selected = await selectedOrganization();
  if (!selected) return fail("Create an organization first.");
  const requestedOrg = formString(data, "org").trim();
  if (requestedOrg && requestedOrg !== selected.org.id) return fail("Switch to that organization first.");
  const controlOptions = await viewerBorrowControlOptions();
  if (!controlOptions) return fail("The Armada server is not configured for this dashboard.");
  const parsedInput = operation.input.body.safeParse(buildInput(selected.org.id));
  if (!parsedInput.success) return fail(parsedInput.error.issues[0]?.message ?? "That request is not valid.");
  try {
    const response = await controlPost(controlOptions, operation.route.path, parsedInput.data, feature);
    const parsedOutput = operation.output.safeParse(response);
    if (!parsedOutput.success) return fail("The Armada server sent an unexpected response.");
    revalidatePath("/harness");
    return done(onSuccess(parsedOutput.data, parsedInput.data));
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    return fail(creditBorrowFailure(error));
  }
}

const { requestCreditBorrow, decideCreditBorrow, revokeCreditBorrow, setTeamVisibility } = accountBorrowOperations;

export async function requestFriendCredits(_previous: ActionResult | null, data: FormData) {
  const [windowId, note] = [formString(data, "windowId").trim(), formString(data, "note").trim()];
  const build = (orgId: string) => ({
    org: orgId,
    accountId: formString(data, "accountId").trim(),
    requestedPercent: Number(formString(data, "requestedPercent")),
    ...(windowId ? { windowId } : {}),
    ...(note ? { note } : {}),
  });
  return runBorrowAction(data, requestCreditBorrow, "credit borrowing", build, ({ request }) =>
    request.mailDelivery === "sent"
      ? "Credit request sent. Your teammate was notified by email."
      : request.mailDelivery === "failed"
        ? "Credit request created, but email delivery failed. Share the Models page link directly."
        : "Credit request sent.",
  );
}

export async function decideFriendCreditRequest(_previous: ActionResult | null, data: FormData) {
  const [requestId, decision] = [formString(data, "requestId").trim(), formString(data, "decision").trim()];
  const [grantedPercent, expiresInHours] = [
    optionalNum(formString(data, "grantedPercent")),
    optionalNum(formString(data, "expiresInHours")),
  ];
  const build = () =>
    decision === "approve"
      ? {
          requestId,
          decision: "approve" as const,
          ...(grantedPercent !== undefined ? { grantedPercent } : {}),
          ...(expiresInHours !== undefined ? { expiresInHours } : {}),
        }
      : { requestId, decision };
  return runBorrowAction(data, decideCreditBorrow, "credit borrowing", build, (_, input) =>
    input.decision === "approve" ? "Credit request approved." : "Credit request declined.",
  );
}

export async function revokeFriendCreditGrant(_previous: ActionResult | null, data: FormData) {
  return runBorrowAction(
    data,
    revokeCreditBorrow,
    "credit borrowing",
    () => ({ requestId: formString(data, "requestId").trim() }),
    ({ request }) => (request.grantedPercent === null ? "Credit request withdrawn." : "Credit grant revoked."),
  );
}

export async function toggleAccountTeamVisibility(_previous: ActionResult | null, data: FormData) {
  const raw = formString(data, "shareQuotaWithOrg").trim();
  if (raw !== "true" && raw !== "false") return fail("That visibility request is not valid.");
  return runBorrowAction(
    data,
    setTeamVisibility,
    "team visibility",
    () => ({ accountId: formString(data, "accountId").trim(), shareQuotaWithOrg: raw === "true" }),
    ({ shareQuotaWithOrg }) =>
      shareQuotaWithOrg ? "Quota is now visible to your organization." : "Quota is now hidden from your organization.",
  );
}

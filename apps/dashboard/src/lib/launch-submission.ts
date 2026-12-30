import { type ActionResult, fail } from "./action.ts";
import { clientMutation, isUnconfirmedMutation } from "./client-mutation.ts";
import { type LaunchKey, snapshotSubmission } from "./launch-key.ts";

type LaunchAction = (previous: ActionResult | null, data: FormData) => Promise<ActionResult>;
type Submission = LaunchKey & { warning?: ActionResult };

export function createSnapshotAction(launch: LaunchAction, fresh?: () => string) {
  let last: Submission | null = null;
  const submit: LaunchAction = async (previous, data) => {
    const current: Submission = snapshotSubmission(last, data, fresh);
    last = current;
    const result = await clientMutation(() => launch(previous, data));
    if (result.ok) delete current.warning;
    else if (isUnconfirmedMutation(result))
      current.warning ??= fail("This launch could not be confirmed. Check Sandboxes before launching again.", {
        href: "/sandboxes",
        label: "Sandboxes",
      });
    else if (result.link?.href.startsWith("/sandboxes")) current.warning = result;
    return current.warning ?? result;
  };
  return submit;
}

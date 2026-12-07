import type { SandboxProviderId } from "@armada/core";
import { TemplateUsage } from "@/components/template-usage";

export function EnvironmentTemplates({
  orgId,
  goldenId,
  provider,
}: {
  orgId: string;
  goldenId: string;
  provider: SandboxProviderId;
}) {
  return (
    <TemplateUsage
      orgId={orgId}
      filter={{ kind: "snapshot", id: goldenId, provider }}
      empty="No visible templates use this snapshot."
      data-environment-templates
    />
  );
}

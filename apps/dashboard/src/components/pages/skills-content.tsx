import { CircleAlertIcon, InfoIcon } from "lucide-react";
import Link from "next/link";
import { Empty, PageHeader } from "@/components/page-header";
import { SkillpackKeyView } from "@/components/skillpack-key";
import { TemplateUsage } from "@/components/template-usage";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { selectedOrganization } from "@/lib/data/selected-org";
import { readSelectedSkillpackKeys } from "@/lib/data/skillpack-key";
import { SKILLS_PATH } from "@/lib/skillpack-key";

const TITLE = "Skills";
const DESCRIPTION = "Instruction packs an agent loads to do a kind of task well. They come from Skillpack.";

/**
 * Build > Skills (#957): where the Skillpack key is added, replaced and removed. Harness is about model
 * subscriptions and Variables about values delivered to agents; this key is never given to an agent, only used by
 * Armada to install skills, so it has its own entry.
 */
export default async function SkillsContent() {
  const [selected, list] = await Promise.all([selectedOrganization(), readSelectedSkillpackKeys()]);
  const header = <PageHeader title={TITLE} description={DESCRIPTION} />;

  if (!selected || list.state === "no-org")
    return (
      <div className="mx-auto w-full max-w-[920px] space-y-4">
        {header}
        <Empty
          title="No organization yet"
          action={
            <Button asChild>
              <Link href="/orgs">Choose an organization</Link>
            </Button>
          }
        >
          Create or join an organization before connecting a private-skill key.
        </Empty>
      </div>
    );
  if (list.state === "not-configured")
    return (
      <div className="mx-auto w-full max-w-[920px] space-y-4">
        {header}
        <Alert role="status">
          <InfoIcon />
          <AlertTitle>Skill setup is not ready here</AlertTitle>
          <AlertDescription>
            <p>Ask an Armada administrator to finish setup, then reload Skills.</p>
            <Button asChild variant="outline" size="sm" className="mt-2">
              <a href={SKILLS_PATH}>Reload Skills</a>
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  if (list.state === "error")
    return (
      <div className="mx-auto w-full max-w-[920px] space-y-4">
        {header}
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>The Skillpack key could not be loaded</AlertTitle>
          <AlertDescription>
            <p>
              Check your connection and reload Skills. If this continues, ask an Armada administrator to check Skillpack
              access.
            </p>
            <Button asChild variant="outline" size="sm" className="mt-2">
              <a href={SKILLS_PATH}>Reload Skills</a>
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );

  return (
    <div className="mx-auto w-full max-w-[920px] space-y-7">
      <SkillpackKeyView
        title={TITLE}
        description={DESCRIPTION}
        orgId={selected.org.id}
        orgName={selected.org.name}
        isAdmin={selected.role === "admin"}
        keys={list.keys}
      />
      <TemplateUsage
        orgId={selected.org.id}
        filter={{ kind: "skills" }}
        title="Templates using skills"
        empty="No visible templates include skills."
        note="You pick skills in a template or at launch, not here."
      />
    </div>
  );
}

"use client";

import { type ComponentProps, useEffect, useState } from "react";
import { readTemplateUsage, type TemplateUsageFilter } from "@/app/actions/template-usage";
import { Disclosure } from "@/components/disclosure";
import { IngredientLink } from "@/components/ingredient-link";
import { useResourceSelected } from "@/components/resource-browser";
import { PanelSection } from "@/components/state-cell";

type Props = ComponentProps<"div"> & {
  orgId: string;
  filter: TemplateUsageFilter;
  empty?: string;
  note?: string;
};

/** Usage is scoped to the viewer's current revisions. Unreadable revisions are reported as partial results. */
export function TemplateUsage(props: Props) {
  const { filter, orgId } = props;
  if (filter.kind === "skills") return <SkillsUsage key={orgId} {...props} />;
  const itemKey = filter.kind === "secret" || filter.kind === "variable" ? `${filter.kind}-${filter.id}` : filter.id;
  return <DrawerUsage key={`${orgId}:${itemKey}`} {...props} itemKey={itemKey} />;
}

function DrawerUsage({ itemKey, title = "Templates", ...props }: Props & { itemKey: string }) {
  const selected = useResourceSelected(itemKey);
  return selected ? (
    <PanelSection title={title}>
      <Usage {...props} />
    </PanelSection>
  ) : null;
}

function SkillsUsage({ title = "Templates using skills", ...props }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure summary={title} defaultOpen={false} open={open} onOpenChange={setOpen}>
      {open && <Usage {...props} />}
    </Disclosure>
  );
}

type Result = Awaited<ReturnType<typeof readTemplateUsage>>;

function Usage({ orgId, filter, empty = "No visible templates use this resource.", note, ...props }: Props) {
  const { kind } = filter;
  const id = "id" in filter ? filter.id : undefined;
  const provider = kind === "snapshot" ? filter.provider : undefined;
  const [result, setResult] = useState<Result | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void readTemplateUsage(orgId, kind, id, provider).then(
      (next) => {
        if (active) setResult(next);
      },
      () => {
        if (active) setResult(null);
      },
    );
    return () => {
      active = false;
    };
  }, [orgId, kind, id, provider]);

  if (result === undefined)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Loading template usage…
      </p>
    );
  if (result === null)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Template usage could not be read.
      </p>
    );

  const { matches, partial } = result;
  return (
    <div className="space-y-2" data-template-usage {...props}>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      <p className="text-xs text-muted-foreground">
        {matches.length
          ? `Used by ${partial ? "at least " : ""}${matches.length} visible ${matches.length === 1 ? "template" : "templates"}.`
          : partial
            ? "No matches in the revisions that could be read."
            : empty}
      </p>
      {matches.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {matches.map((item) => (
            <li key={item.id} className="min-w-0 max-w-full">
              <IngredientLink href={`/templates?item=${encodeURIComponent(item.id)}`}>{item.name}</IngredientLink>
            </li>
          ))}
        </ul>
      )}
      {partial && <p className="text-xs text-muted-foreground">Some template revisions could not be read.</p>}
    </div>
  );
}

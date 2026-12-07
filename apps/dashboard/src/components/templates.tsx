"use client";

import { LockKeyholeIcon, PencilIcon, RocketIcon, Trash2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { type ReactNode, useCallback, useState } from "react";
import { createTemplate } from "@/app/actions/templates";
import { CreateDialog } from "@/components/create-dialog";
import { LaunchDialogContent, LaunchDialogHeader } from "@/components/launch-dialog-shell";
import type { ModelCatalog } from "@/components/model-fields";
import type { Editing } from "@/components/template-forms";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import type { TemplateLaunchTarget } from "@/lib/template-launch";
import type { TemplateLookups } from "@/lib/templates";
import { cn } from "@/lib/utils";

const loadingForm = () => (
  <p role="status" className="text-sm text-muted-foreground">
    Loading form…
  </p>
);
const loadingLaunch = () => <LaunchDialogHeader title="Launch from template" description="Loading starting points…" />;
const TemplateForm = dynamic(() => import("@/components/template-forms").then((m) => m.TemplateForm), {
  ssr: false,
  loading: loadingForm,
});
const DirectTemplateLaunchStart = dynamic(
  () => import("@/components/template-forms").then((m) => m.DirectTemplateLaunchStart),
  { ssr: false, loading: loadingLaunch },
);
const TemplateManageDialog = dynamic(() => import("@/components/template-forms").then((m) => m.TemplateManageDialog), {
  ssr: false,
});

type FormBaseProps = { orgId: string; orgName: string; lookups: TemplateLookups; catalog: ModelCatalog };

export function NoSecretsNote({ className }: { className?: string }) {
  return (
    <p
      className={cn("flex gap-2 rounded-md border border-dashed p-2.5 text-xs text-muted-foreground", className)}
      data-no-secrets
    >
      <LockKeyholeIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <span className="font-medium text-foreground">Secret values are never shown here.</span> A template delivers
        chosen secrets to the agent environment; anyone who can launch it can use those values.
      </span>
    </p>
  );
}

export function CreateTemplateDialog(props: FormBaseProps & { isAdmin: boolean }) {
  const [open, setOpen] = useState(false);
  const [generation, setGeneration] = useState(0);
  const toast = useToast();
  const onDone = useCallback(
    (message: string) => {
      toast({ tone: "success", title: message });
      setOpen(false);
    },
    [toast],
  );
  return (
    <CreateDialog
      label="New template"
      title="New template"
      description="A saved launch you can start in a click or run on a routine."
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setGeneration((value) => value + 1);
      }}
      triggerAttrs={{ "data-new-template": "" }}
    >
      {open && <TemplateForm key={generation} {...props} action={createTemplate} onDone={onDone} />}
    </CreateDialog>
  );
}

export function TemplateLaunchDialog({
  target,
  size = "sm",
  dockerLimits,
}: {
  target: TemplateLaunchTarget;
  size?: "sm" | "default";
  dockerLimits?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size={size} aria-label={`Launch from ${target.name}`} data-launch-template={target.name}>
          <RocketIcon /> Launch
        </Button>
      </DialogTrigger>
      <LaunchDialogContent>
        {open && <DirectTemplateLaunchStart target={target} dockerLimits={dockerLimits} />}
      </LaunchDialogContent>
    </Dialog>
  );
}

export function TemplateManage(props: FormBaseProps & { editing: Editing }) {
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  const [mounted, setMounted] = useState(false);
  const onClose = useCallback(() => setDialog(null), []);
  const open = (next: "edit" | "delete") => {
    setMounted(true);
    setDialog(next);
  };
  return (
    <div className="flex flex-wrap gap-2 border-t pt-4">
      <Button variant="outline" size="sm" onClick={() => open("edit")} data-edit-template>
        <PencilIcon /> Change
      </Button>
      <Button variant="destructive-outline" size="sm" onClick={() => open("delete")}>
        <Trash2Icon /> Remove
      </Button>
      {mounted && <TemplateManageDialog {...props} dialog={dialog} onClose={onClose} />}
    </div>
  );
}

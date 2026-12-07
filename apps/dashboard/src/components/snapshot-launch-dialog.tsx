"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { readLaunchDialogOptions } from "@/app/actions/sandboxes";
import { LaunchDialogContent } from "@/components/launch-dialog-shell";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

const DiscoveredLaunchStart = dynamic(
  () => import("@/components/launch-dialog").then((module) => module.DiscoveredLaunchStart),
  { ssr: false, loading: () => <LaunchStatus message="Loading launch options…" /> },
);

type Props = { orgId: string; targetId: string };

export function SnapshotLaunchDialog(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Launch
        </Button>
      </DialogTrigger>
      <LaunchDialogContent>
        {open && <SnapshotLaunchContent key={`${props.orgId}:${props.targetId}`} {...props} />}
      </LaunchDialogContent>
    </Dialog>
  );
}

function SnapshotLaunchContent({ orgId, targetId }: Props) {
  const [options, setOptions] = useState<Awaited<ReturnType<typeof readLaunchDialogOptions>> | null>();
  useEffect(() => {
    let active = true;
    void readLaunchDialogOptions().then(
      (next) => {
        if (active) setOptions(next.orgId === orgId ? next : null);
      },
      () => {
        if (active) setOptions(null);
      },
    );
    return () => {
      active = false;
    };
  }, [orgId]);

  const target = options?.targets.find(({ id }) => id === targetId);
  if (options && target) return <DiscoveredLaunchStart target={target} options={options} />;
  return (
    <LaunchStatus
      message={
        options === undefined
          ? "Loading launch options…"
          : "This starting point could not be loaded. Close and reopen to try again."
      }
    />
  );
}

function LaunchStatus({ message }: { message: string }) {
  return (
    <DialogHeader className="p-6">
      <DialogTitle>Launch a sandbox</DialogTitle>
      <DialogDescription role="status">{message}</DialogDescription>
    </DialogHeader>
  );
}

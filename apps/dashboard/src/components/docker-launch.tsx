"use client";

import type { Harness } from "@armada/core";
import { RocketIcon } from "lucide-react";
import dynamic from "next/dynamic";
import { useState } from "react";
import { LaunchDialogContent, LaunchDialogHeader } from "@/components/launch-dialog-shell";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import type { LaunchAccounts } from "@/lib/model-accounts";

const LaunchStart = dynamic(() => import("@/components/launch-dialog").then((module) => module.LaunchStart), {
  ssr: false,
  loading: () => <LaunchDialogHeader title="Launch a sandbox" description="Loading launch options…" />,
});

export function DockerLaunchDialog(props: {
  orgId: string;
  hostId: string;
  hostName: string;
  accounts: LaunchAccounts;
  unavailable: { name: string; reason: string }[];
  harnesses: Harness[];
  initialHarness: Harness;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" data-docker-launch={props.hostId}>
          <RocketIcon /> Launch on this host
        </Button>
      </DialogTrigger>
      <LaunchDialogContent>{open && <LaunchStart {...props} autoFocusTask />}</LaunchDialogContent>
    </Dialog>
  );
}

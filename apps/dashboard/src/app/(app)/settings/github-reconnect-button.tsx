"use client";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

export const GITHUB_RECONNECT_WARNING =
  "Reconnecting replaces your GitHub session and invalidates GitHub credentials in currently running sandboxes until their next follow-up turn. To add another GitHub organization without disrupting running sandboxes, use Connect GitHub organization below.";

export function GitHubReconnectButton({ href = "/github/connect" }: { href?: string }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          Reconnect
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Reconnect GitHub?</AlertDialogTitle>
          <AlertDialogDescription>{GITHUB_RECONNECT_WARNING}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button asChild>
            <a href={href}>Reconnect GitHub</a>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

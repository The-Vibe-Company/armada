import { UserIcon, UsersIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { ActionResult } from "@/lib/action";
import { type ConnectionScope, type McpConnection, STATUS_INFO, scopeLabel, statusLabel } from "@/lib/connections";
import { cn } from "@/lib/utils";

const TONE: Record<string, string> = {
  ok: "border-success/40 bg-success/10 text-success",
  warn: "border-warning/40 bg-warning/10 text-warning",
  error: "border-destructive/40 bg-destructive/10 text-destructive",
  muted: "text-muted-foreground",
};

export function ConnectionStatusBadge({ connection }: { connection: Pick<McpConnection, "status" | "transport"> }) {
  const info = STATUS_INFO[connection.status];
  return (
    <Badge variant="outline" className={TONE[info.tone]} data-connection-status={connection.status}>
      {statusLabel(connection)}
    </Badge>
  );
}

export function ScopeBadge({ scope }: { scope: ConnectionScope }) {
  return (
    <Badge variant={scope === "personal" ? "secondary" : "outline"} className="gap-1">
      {scope === "personal" ? <UserIcon /> : <UsersIcon />}
      {scopeLabel(scope)}
    </Badge>
  );
}

export function ResultLine({ result, className }: { result: ActionResult | null; className?: string }) {
  if (!result) return null;
  return (
    <p
      role={result.ok ? "status" : "alert"}
      className={cn("text-sm", result.ok ? "text-success" : "text-destructive", className)}
    >
      {result.ok ? result.message : result.error}
    </p>
  );
}

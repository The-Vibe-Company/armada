"use client";

import { CREDIT_BORROW_NOTE_MAX_LENGTH, type CreditBorrowWindowId } from "@armada/core/account-borrows";
import { selectPrimaryQuotaWindows } from "@armada/core/model-quota";
import { CheckIcon, CopyIcon, HandCoinsIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import {
  decideFriendCreditRequest,
  requestFriendCredits,
  revokeFriendCreditGrant,
  toggleAccountTeamVisibility,
} from "@/app/actions/account-borrows";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  type BorrowLoadState,
  borrowWindowLabel,
  CREDIT_REQUEST_QUERY_PARAM,
  creditBorrowBadge,
  effectiveCreditBorrowStatus,
  formatBorrowPercent,
  type parseCreditBorrows,
  type parseTeamSubscriptions,
} from "@/lib/account-borrows";
import type { ActionResult } from "@/lib/action";
import { type AccountKind, compactResetTime, HARNESS_PATH, KIND_INFO, type ModelAccount } from "@/lib/model-accounts";
import { TONE_BADGE } from "@/lib/status-tone";
import { cn } from "@/lib/utils";

type ParsedTeamData = NonNullable<ReturnType<typeof parseTeamSubscriptions>>;
type ParsedBorrowsData = NonNullable<ReturnType<typeof parseCreditBorrows>>;
type TeamSubItem = ParsedTeamData["subscriptions"][number];
type BorrowItem = ParsedBorrowsData["incoming"][number];

export type LoadedTeamSubscriptions = BorrowLoadState<ParsedTeamData>;
export type LoadedCreditBorrows = BorrowLoadState<ParsedBorrowsData>;

const PRESETS = [10, 15, 25] as const;
const actionText = (r: ActionResult) => (r.ok ? (r.message ?? "") : r.error);
const barTone = (pct: number) => (pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-warning" : "bg-foreground/60");
const kindLabel = (kind: string) => KIND_INFO[kind as AccountKind]?.label ?? kind;

function toFormData(entries: Record<string, string | undefined>) {
  const data = new FormData();
  for (const [k, v] of Object.entries(entries)) if (v) data.set(k, v);
  return data;
}

function defaultWindowFor(sub: TeamSubItem) {
  const ids = sub.quota?.windows.map((w) => w.id) ?? [];
  for (const id of ["seven_day", "five_hour", "secondary", "primary"] as const) {
    if (ids.includes(id)) return id satisfies CreditBorrowWindowId;
  }
  return "seven_day" satisfies CreditBorrowWindowId;
}

function ProgressBar({ percent, className }: { percent: number; className?: string }) {
  return (
    <div aria-hidden className={cn("h-0.5 overflow-hidden rounded-full bg-muted", className)}>
      <div className={cn("h-full rounded-full", barTone(percent))} style={{ width: `${percent}%` }} />
    </div>
  );
}

function FeedbackLine({
  result,
  okClass = "text-success",
}: {
  result?: ActionResult | null | undefined;
  okClass?: string;
}) {
  if (!result) return null;
  return (
    <p role="status" className={cn("text-xs", result.ok ? okClass : "text-destructive")}>
      {actionText(result)}
    </p>
  );
}

export function TeamQuotaVisibilityToggle({
  account,
  orgId,
}: {
  account: Pick<ModelAccount, "id" | "shareQuotaWithOrg">;
  orgId: string;
}) {
  const router = useRouter();
  const [shared, setShared] = useState(account.shareQuotaWithOrg !== false);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => setShared(account.shareQuotaWithOrg !== false), [account.shareQuotaWithOrg]);

  const onCheckedChange = (next: boolean) => {
    setShared(next);
    setResult(null);
    startTransition(async () => {
      const outcome = await toggleAccountTeamVisibility(
        null,
        toFormData({ org: orgId, accountId: account.id, shareQuotaWithOrg: String(next) }),
      );
      setResult(outcome);
      if (outcome.ok) router.refresh();
      else setShared(!next);
    });
  };

  return (
    <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor={`team-share-${account.id}`} className="text-xs font-medium">
            {shared ? "Visible to teammates" : "Hidden from teammates"}
          </Label>
          <p className="text-[11px] text-muted-foreground">
            {shared
              ? "Teammates see live quota bars and can ask to borrow credits."
              : "Hidden from team subscriptions."}
          </p>
        </div>
        <Switch
          id={`team-share-${account.id}`}
          checked={shared}
          disabled={pending}
          onCheckedChange={onCheckedChange}
          aria-label="Share subscription quota with teammates"
        />
      </div>
      <FeedbackLine result={result} okClass="text-muted-foreground" />
    </div>
  );
}

export function IncomingCreditRequestsBanner({
  orgId,
  borrowsState,
  highlightRequestId,
  now,
}: {
  orgId: string;
  borrowsState?: LoadedCreditBorrows | undefined;
  highlightRequestId?: string | null | undefined;
  now: number;
}) {
  const router = useRouter();
  const [grants, setGrants] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<Record<string, ActionResult>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const highlightedRef = useRef<HTMLDivElement>(null);

  const visible =
    borrowsState?.state === "ready"
      ? borrowsState.incoming.filter((r) => r.status === "pending" || r.id === highlightRequestId)
      : [];

  useEffect(() => {
    if (highlightRequestId) highlightedRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightRequestId]);

  if (visible.length === 0) return null;

  const decide = (record: BorrowItem, decision: "approve" | "decline") => {
    const grantedPercent =
      decision === "approve" ? (grants[record.id] ?? String(record.requestedPercent)).trim() : undefined;
    setPendingId(record.id);
    startTransition(async () => {
      const outcome = await decideFriendCreditRequest(
        null,
        toFormData({ org: orgId, requestId: record.id, decision, grantedPercent }),
      );
      setFeedback((prev) => ({ ...prev, [record.id]: outcome }));
      setPendingId(null);
      if (outcome.ok) router.refresh();
    });
  };

  return (
    <section
      aria-labelledby="incoming-credit-requests"
      className="space-y-2.5 rounded-[10px] border border-warning/35 bg-warning/5 p-4"
      data-incoming-credit-requests
    >
      <div className="flex items-center gap-2">
        <HandCoinsIcon className="size-4 text-warning" aria-hidden />
        <h2 id="incoming-credit-requests" className="text-sm font-medium">
          Incoming credit requests
        </h2>
        <Badge variant="outline" className={TONE_BADGE.warning}>
          {visible.filter((r) => r.status === "pending").length} pending
        </Badge>
      </div>
      <div className="space-y-2">
        {visible.map((record) => {
          const isHighlighted = record.id === highlightRequestId;
          const badge = creditBorrowBadge(record, now);
          const busy = pendingId === record.id;
          return (
            <div
              key={record.id}
              ref={isHighlighted ? highlightedRef : undefined}
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3.5 py-2.5 text-xs",
                isHighlighted && "ring-2 ring-ring",
              )}
              data-credit-request={record.id}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{record.borrowerEmail ?? "A teammate"}</span>
                  <span className="text-muted-foreground">requested</span>
                  <span className="font-mono font-medium">{formatBorrowPercent(record.requestedPercent)}</span>
                  <span className="text-muted-foreground">
                    of <strong className="font-medium text-foreground">{record.accountName ?? "account"}</strong> (
                    {borrowWindowLabel(record.windowId)})
                  </span>
                  {record.status !== "pending" && (
                    <Badge variant="outline" className={TONE_BADGE[badge.tone]}>
                      {badge.label}
                    </Badge>
                  )}
                </div>
                {record.note && <p className="text-muted-foreground">“{record.note}”</p>}
                <FeedbackLine result={feedback[record.id]} />
              </div>
              {record.status === "pending" && (
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor={`grant-${record.id}`} className="text-[11px] text-muted-foreground">
                    Grant %
                  </Label>
                  <Input
                    id={`grant-${record.id}`}
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    value={grants[record.id] ?? String(record.requestedPercent)}
                    disabled={busy}
                    onChange={(e) => setGrants((p) => ({ ...p, [record.id]: e.target.value }))}
                    className="h-7 w-16 px-2 text-xs tabular-nums"
                  />
                  <Button size="sm" disabled={busy} onClick={() => decide(record, "approve")}>
                    Approve
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(record, "decline")}>
                    Decline
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function TeamSubscriptions({
  orgId,
  teamState,
  borrowsState,
  now,
}: {
  orgId: string;
  teamState?: LoadedTeamSubscriptions | undefined;
  borrowsState?: LoadedCreditBorrows | undefined;
  now: number;
}) {
  const router = useRouter();
  const [askTarget, setAskTarget] = useState<TeamSubItem | null>(null);
  const [percent, setPercent] = useState("15");
  const [windowId, setWindowId] = useState<CreditBorrowWindowId>("seven_day");
  const [note, setNote] = useState("");
  const [askResult, setAskResult] = useState<ActionResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [askPending, startAsk] = useTransition();
  const [revokeFeedback, setRevokeFeedback] = useState<Record<string, ActionResult>>({});
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [, startRevoke] = useTransition();

  if (!teamState || ["unsupported", "no-org", "not-configured"].includes(teamState.state)) return null;

  const subscriptions = teamState.state === "ready" ? teamState.subscriptions : [];
  const incoming = borrowsState?.state === "ready" ? borrowsState.incoming : [];
  const outgoing = borrowsState?.state === "ready" ? borrowsState.outgoing : [];
  const grants = [
    ...incoming.filter((r) => r.status !== "pending").map((r) => ({ role: "lent" as const, record: r })),
    ...outgoing.map((r) => ({ role: "borrowed" as const, record: r })),
  ];

  if (teamState.state === "ready" && subscriptions.length === 0 && grants.length === 0) return null;

  const openAsk = (sub: TeamSubItem) => {
    setAskTarget(sub);
    setPercent("15");
    setWindowId(defaultWindowFor(sub));
    setNote("");
    setAskResult(null);
    setCopied(false);
  };

  const submitAsk = () => {
    if (!askTarget) return;
    startAsk(async () => {
      const outcome = await requestFriendCredits(
        null,
        toFormData({
          org: orgId,
          accountId: askTarget.accountId,
          requestedPercent: percent.trim(),
          windowId,
          note: note.trim(),
        }),
      );
      setAskResult(outcome);
      if (outcome.ok) router.refresh();
    });
  };

  const copyReviewLink = async () => {
    const url = `${window.location.origin}${HARNESS_PATH}?${CREDIT_REQUEST_QUERY_PARAM}=pending`;
    await navigator.clipboard.writeText(url).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  const revokeGrant = (requestId: string) => {
    setRevokingId(requestId);
    startRevoke(async () => {
      const outcome = await revokeFriendCreditGrant(null, toFormData({ org: orgId, requestId }));
      setRevokeFeedback((prev) => ({ ...prev, [requestId]: outcome }));
      setRevokingId(null);
      if (outcome.ok) router.refresh();
    });
  };

  return (
    <section aria-labelledby="team-subscriptions-heading" className="space-y-4 pt-2" data-team-subscriptions>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <UsersIcon className="size-4 text-muted-foreground" aria-hidden />
          <h2 id="team-subscriptions-heading" className="text-sm font-medium">
            Team subscriptions
          </h2>
          {subscriptions.length > 0 && (
            <span className="font-mono text-xs text-muted-foreground">{subscriptions.length}</span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          View teammates’ shared quota levels and ask to borrow a capped percentage.
        </p>
      </div>

      {teamState.state === "error" && (
        <p role="alert" className="text-xs text-destructive">
          {teamState.message}
        </p>
      )}

      {subscriptions.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,310px),1fr))] gap-3">
          {subscriptions.map((sub) => {
            const windows = sub.quota ? selectPrimaryQuotaWindows(sub.quota.windows, now, 2) : [];
            const pendingRequest =
              sub.pendingRequest && effectiveCreditBorrowStatus(sub.pendingRequest, now) === "pending"
                ? sub.pendingRequest
                : null;
            const existing = sub.activeGrant ?? pendingRequest;
            const badge = existing ? creditBorrowBadge(existing, now) : null;
            return (
              <div
                key={sub.accountId}
                className="flex min-w-0 flex-col justify-between rounded-[10px] border bg-card p-4"
                data-team-subscription={sub.accountId}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-medium" title={sub.accountName}>
                        {sub.accountName}
                      </h3>
                      <p className="truncate text-xs text-muted-foreground">
                        {sub.ownerEmail ?? sub.ownerName ?? "Teammate"} · {kindLabel(sub.kind)}
                      </p>
                    </div>
                    {badge && (
                      <Badge variant="outline" className={TONE_BADGE[badge.tone]}>
                        {badge.label}
                      </Badge>
                    )}
                  </div>
                  {windows.length > 0 ? (
                    <div className="space-y-1.5 text-xs">
                      {windows.map((w) => {
                        const used = w.usedPercent === null ? null : Math.min(100, Math.max(0, w.usedPercent));
                        const reset = compactResetTime(w.resetsAt, now);
                        return (
                          <div key={w.id} className="space-y-1">
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="truncate text-muted-foreground">{w.label}</span>
                              <span className="shrink-0 tabular-nums">
                                {used === null ? "—" : `${Math.round(used)}% used`}
                                {reset && <span className="text-muted-foreground"> · {reset}</span>}
                              </span>
                            </div>
                            {used !== null && <ProgressBar percent={used} />}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">No recent quota reading yet.</p>
                  )}
                </div>
                <div className="mt-3 space-y-1.5 border-t pt-2.5">
                  {pendingRequest && <FeedbackLine result={revokeFeedback[pendingRequest.id]} />}
                  <div className="flex justify-end">
                    {pendingRequest ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={revokingId === pendingRequest.id}
                        onClick={() => revokeGrant(pendingRequest.id)}
                      >
                        {revokingId === pendingRequest.id ? "Withdrawing…" : "Withdraw request"}
                      </Button>
                    ) : (
                      <Button type="button" size="sm" variant="outline" onClick={() => openAsk(sub)}>
                        <HandCoinsIcon className="mr-1.5 size-3.5" aria-hidden />
                        Ask for credits
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {grants.length > 0 && (
        <div className="space-y-2 rounded-[10px] border bg-card p-4" data-credit-grants>
          <h3 className="text-xs font-medium text-muted-foreground">Lent & borrowed credits</h3>
          <div className="divide-y">
            {grants.map(({ role, record }) => {
              const effectiveStatus = effectiveCreditBorrowStatus(record, now);
              const badge = creditBorrowBadge(record, now);
              const granted = record.grantedPercent ?? record.requestedPercent;
              const ratio = granted > 0 ? Math.min(100, (record.usedPercent / granted) * 100) : 0;
              return (
                <div key={record.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary">{role === "lent" ? "Lent" : "Borrowed"}</Badge>
                      <span className="font-medium">{record.accountName ?? "account"}</span>
                      <span className="text-muted-foreground">
                        {role === "lent"
                          ? `to ${record.borrowerEmail ?? "teammate"}`
                          : `from ${record.lenderEmail ?? "teammate"}`}
                      </span>
                      <Badge variant="outline" className={TONE_BADGE[badge.tone]}>
                        {badge.label}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-2">
                      <ProgressBar percent={ratio} className="h-1 w-28" />
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {formatBorrowPercent(record.usedPercent)} / {formatBorrowPercent(granted)} used ·{" "}
                        {borrowWindowLabel(record.windowId)}
                      </span>
                    </div>
                    <FeedbackLine result={revokeFeedback[record.id]} />
                  </div>
                  {role === "lent" && effectiveStatus === "approved" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revokingId === record.id}
                      onClick={() => revokeGrant(record.id)}
                    >
                      {revokingId === record.id ? "Revoking…" : "Revoke"}
                    </Button>
                  )}
                  {role === "borrowed" && effectiveStatus === "pending" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revokingId === record.id}
                      onClick={() => revokeGrant(record.id)}
                    >
                      {revokingId === record.id ? "Withdrawing…" : "Withdraw"}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <Dialog open={askTarget !== null} onOpenChange={(open) => !open && setAskTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Ask a friend for some credits</DialogTitle>
            <DialogDescription>
              {askTarget
                ? `Request a capped percentage of ${askTarget.ownerEmail ?? askTarget.ownerName ?? "your teammate"}’s ${askTarget.accountName} quota.`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {PRESETS.map((p) => (
                <Button
                  key={p}
                  type="button"
                  size="sm"
                  variant={percent === String(p) ? "default" : "outline"}
                  onClick={() => setPercent(String(p))}
                >
                  {p}%
                </Button>
              ))}
              <Input
                id="borrow-percent"
                type="number"
                min={1}
                max={100}
                step={1}
                value={percent}
                onChange={(e) => setPercent(e.target.value)}
                className="h-8 w-24 text-xs tabular-nums"
                aria-label="Share to request (%)"
              />
              <NativeSelect
                id="borrow-window"
                aria-label="Quota window"
                value={windowId}
                onChange={(e) => setWindowId(e.target.value as CreditBorrowWindowId)}
                className="h-8 w-auto text-xs"
              >
                <option value="seven_day">7d limit</option>
                <option value="five_hour">5h limit</option>
                <option value="primary">Primary limit</option>
                <option value="secondary">Secondary limit</option>
              </NativeSelect>
            </div>
            <Textarea
              id="borrow-note"
              rows={2}
              maxLength={CREDIT_BORROW_NOTE_MAX_LENGTH}
              placeholder="Optional note (e.g. Finishing a PR before the reset window…)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            {askResult && (
              <div
                role="status"
                className={cn(
                  "space-y-2 rounded-md border p-2.5 text-xs",
                  askResult.ok ? "border-success/30 bg-success/5" : "border-destructive/30 bg-destructive/5",
                )}
              >
                <p className={askResult.ok ? "text-foreground" : "text-destructive"}>{actionText(askResult)}</p>
                {askResult.ok && !actionText(askResult).includes("notified by email") && (
                  <Button type="button" size="sm" variant="outline" onClick={copyReviewLink}>
                    {copied ? <CheckIcon className="mr-1.5 size-3.5" /> : <CopyIcon className="mr-1.5 size-3.5" />}
                    {copied ? "Review link copied" : "Copy review link"}
                  </Button>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setAskTarget(null)}>
                Close
              </Button>
              <Button type="button" disabled={askPending} onClick={submitAsk}>
                {askPending ? "Sending…" : "Send request"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

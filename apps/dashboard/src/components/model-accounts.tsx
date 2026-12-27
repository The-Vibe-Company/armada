"use client";

import {
  type AgentDefault,
  CONNECTION_PRESETS,
  type ConnectionPreset,
  type ConnectionPresetId,
  connectionPreset,
  type Harness,
  MODEL_CATALOG,
  shellQuote,
} from "@armada/core";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CopyIcon,
  EllipsisIcon,
  KeyRoundIcon,
  PencilIcon,
  RefreshCwIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { type ReactNode, Suspense, use, useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import {
  addAccount,
  cancelGoogleSignIn,
  changeModelAccountVisibility,
  loadConnectionTestChoices,
  makeDefaultAccount,
  pollModelAccounts,
  removeAccount,
  renameAccount,
  replaceAccountSecret,
  setPersonalAgentDefault,
  startGoogleSignIn,
  testAccountConnection,
  updateAccountLimits,
} from "@/app/actions/model-accounts";
import { SubmitButton } from "@/components/action-form";
import { ApiBudgetPanel } from "@/components/api-budget";
import { CatalogDrawer } from "@/components/catalog-drawer";
import { ResultLine } from "@/components/connection-badges";
import { PresetConnectionFields } from "@/components/connection-preset-fields";
import { CreateDialog, CreateDialogBody, CreateDialogFooter } from "@/components/create-dialog";
import { Disclosure } from "@/components/disclosure";
import { Empty } from "@/components/page-header";
import { AnthropicIcon, ClaudeAI, OpenAI } from "@/components/provider-marks";
import {
  IncomingCreditRequestsBanner,
  type LoadedCreditBorrows,
  type LoadedTeamSubscriptions,
  TeamQuotaVisibilityToggle,
  TeamSubscriptions,
} from "@/components/team-subscriptions";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { useMutationState } from "@/components/use-mutation-state";
import { usePreservedActionForm } from "@/components/use-preserved-action-form";
import { useHydrated } from "@/hooks/use-hydrated";
import { formatBorrowPercent } from "@/lib/account-borrows";
import type { ActionResult } from "@/lib/action";
import { ANTIGRAVITY_METHODS, antigravityMethod } from "@/lib/antigravity-account";
import type { BudgetRead } from "@/lib/api-budgets";
import { clientMutation } from "@/lib/client-mutation";
import { HARNESS_LABELS } from "@/lib/labels";
import {
  ACCOUNT_KINDS,
  type AccountKind,
  type AccountUsage,
  accountCardQuota,
  accountHasSubscriptionQuota,
  accountLimitControls,
  accountProblem,
  accountsFor,
  compactResetTime,
  creditText,
  formatDuration,
  formatMoney,
  HARNESS_ORDER,
  KIND_INFO,
  kindNote,
  MAX_ACCOUNT_AGENTS,
  MAX_ACCOUNT_NAME,
  type ModelAccount,
  monthlyApiSpendLabel,
  orderAccounts,
  PASTE_SIGN_IN,
  relativeTime,
  type UsageView,
  usageView,
} from "@/lib/model-accounts";
import type { ConnectionTestChoices } from "@/lib/model-connection-check";
import { modelsPageDefault, modelsPageExhaustion, modelsPageModel, modelsPageStatus } from "@/lib/models-page";
import { cn } from "@/lib/utils";

type Action = (previous: ActionResult | null, data: FormData) => Promise<ActionResult>;

function day(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Hidden fields naming one account the way every account action addresses it. */
function TargetFields({ account, orgId }: { account: ModelAccount; orgId: string }) {
  return (
    <>
      <input type="hidden" name="scope" value={account.scope} />
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="id" value={account.id} />
      <input type="hidden" name="version" value={account.version} />
    </>
  );
}

/** Testing uses only a bound running sandbox; account secrets/endpoint details never enter this form. */
function ConnectionTestDialog({
  account,
  orgId,
  choices,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  account: ModelAccount;
  orgId: string;
  choices: Promise<ConnectionTestChoices> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Test {account.name}</DialogTitle>
          <DialogDescription>
            Use an idle, running cloud sandbox (Modal or Boat with the Armada runtime) using this API-key account. This
            sends one tiny billable request through the sandbox without starting or resuming a machine.
          </DialogDescription>
        </DialogHeader>
        {choices && (
          <Suspense
            fallback={
              <p role="status" className="text-sm text-muted-foreground">
                Loading running sandboxes…
              </p>
            }
          >
            <ConnectionTestForm
              key={`${account.id}:${account.version}:${orgId}`}
              account={account}
              orgId={orgId}
              choices={choices}
            />
          </Suspense>
        )}
      </DialogContent>
    </Dialog>
  );
}
function ConnectionTestForm({
  account,
  orgId,
  choices,
}: {
  account: ModelAccount;
  orgId: string;
  choices: Promise<ConnectionTestChoices>;
}) {
  const available = use(choices);
  const [state, action, pending] = useMutationState(testAccountConnection);
  const candidates =
    available.state === "ready"
      ? available.sandboxes.filter((sandbox) => sandbox.accountId === account.id && sandbox.version === account.version)
      : [];

  const [edited, setEdited] = useState(false);
  const formRef = usePreservedActionForm();
  const id = useId();
  return (
    <form
      ref={formRef}
      action={action}
      onChange={() => setEdited(true)}
      onSubmit={() => setEdited(false)}
      className="space-y-4"
    >
      <TargetFields account={account} orgId={orgId} />
      {candidates.length > 0 ? (
        <div className="space-y-2">
          <Label htmlFor={`${id}-sandbox`}>Running sandbox</Label>
          <NativeSelect id={`${id}-sandbox`} name="sandboxId" required defaultValue={candidates[0]?.id}>
            {candidates.map((sandbox) => (
              <option key={sandbox.id} value={sandbox.id}>
                {HARNESS_LABELS[sandbox.harness]} · {sandbox.provider === "boat" ? "Boat" : "Modal"} —{" "}
                {new Date(sandbox.createdAt).toLocaleString("en", {
                  dateStyle: "medium",
                  timeStyle: "short",
                  timeZone: "UTC",
                })}{" "}
                UTC
              </option>
            ))}
          </NativeSelect>
        </div>
      ) : (
        <div className="space-y-2 rounded-md border p-3 text-sm" role="status">
          <p>
            {available.state === "unavailable"
              ? "Available sandboxes could not be loaded. Reopen this dialog to check again."
              : "No matching sandbox is running. Launch a cloud sandbox on Modal or Boat with this account, then reopen this dialog."}
          </p>
          {available.state === "ready" && (
            <Button asChild variant="outline" size="sm">
              <a href="/snapshots">Choose a snapshot</a>
            </Button>
          )}
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor={`${id}-model`}>Deployment or model name</Label>
        <Input
          id={`${id}-model`}
          name="model"
          required
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          // The connection's declared models are offered; any other deployment can still be typed.
          defaultValue={account.models?.[0]?.model ?? ""}
          list={account.models?.length ? `${id}-models` : undefined}
          placeholder="Your endpoint's deployment/model"
        />
        {account.models?.length ? (
          <datalist id={`${id}-models`}>
            {account.models.map((info) => (
              <option key={info.model} value={info.model} />
            ))}
          </datalist>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        Only your recent running cloud sandboxes (Modal, or Boat running the Armada runtime) using this account are
        listed. Legacy Boat sandboxes and Docker hosts are not supported for connection checks. No machine is started or
        resumed. A successful check does not prove streaming or tool compatibility.
      </p>
      {pending ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking the runtime connection…
        </p>
      ) : (
        !edited && <ResultLine result={state} />
      )}
      <SubmitButton {...(candidates.length === 0 ? { disabled: true } : {})}>
        {pending ? "Checking…" : "Send tiny check"}
      </SubmitButton>
    </form>
  );
}

/* ---------------------------------------------------------------- usage */

type UsageReports = Promise<Record<string, AccountUsage | null>>;

function useAccountUsage(account: ModelAccount, reports: UsageReports) {
  if (account.quota !== undefined) return account.quota;
  // Only active subscriptions without inline quota make a separate usage request.
  return account.status === "active" && KIND_INFO[account.kind].billing === "subscription"
    ? (use(reports)[account.id] ?? null)
    : null;
}

/**
 * When one part of a report was read, when that differs from the report itself: a sparse update keeps an older
 * window or balance with its own time, and it is never shown as read with the rest.
 */
function ReadAt({ at, report, now, lead }: { at: string | null; report: string; now: number; lead?: boolean }) {
  if (at === null || at === report) return null;
  return (
    <span data-read-at={at}>
      {lead ? "Read " : ", read "}
      <time dateTime={at}>{relativeTime(at, now)}</time>
    </span>
  );
}

/**
 * An account's allowance windows. Each window says what share is left, what was used, and when it resets. A
 * stale report keeps its numbers but says how old they are; nothing reported is said in words, never as zero.
 */
function UsagePanel({ usage, account, now }: { usage: UsageReports; account: ModelAccount; now: number }) {
  const view: UsageView = usageView(useAccountUsage(account, usage), account, now);
  if ("reason" in view) {
    const label = {
      unknown: "Not reported",
      unavailable: "Usage unavailable",
      error: "Usage not read",
      unreadable: "Usage not shown",
    }[view.kind];
    return (
      <p
        className={cn("text-xs", view.kind === "error" ? "text-warning" : "text-muted-foreground")}
        data-usage={view.kind}
      >
        <span className="font-medium text-foreground/80">{label}.</span> {view.reason}
      </p>
    );
  }
  return (
    <div className="space-y-2" data-usage={view.kind}>
      {view.windows.length > 0 && (
        <ul className="grid gap-3">
          {view.windows.map((window) => {
            const left = window.usedPercent === null ? null : Math.round(100 - window.usedPercent);
            return (
              <li key={window.id} className="min-w-0 space-y-1" data-window={window.id}>
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate font-medium" title={window.label}>
                    {window.label}
                    {window.durationMins !== null && (
                      <span className="font-normal text-muted-foreground">
                        {" "}
                        · {formatDuration(window.durationMins)}
                      </span>
                    )}
                  </span>
                  <span className={cn("shrink-0 tabular-nums", view.kind === "stale" && "text-muted-foreground")}>
                    {left === null ? "Unavailable" : `${left}% left`}
                  </span>
                </div>
                {/* No track for an unavailable reading: an empty bar would read as 0% used. */}
                {window.usedPercent !== null && (
                  <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        view.kind === "stale"
                          ? "bg-muted-foreground/40"
                          : window.usedPercent >= 90
                            ? "bg-destructive"
                            : window.usedPercent >= 70
                              ? "bg-warning"
                              : "bg-foreground/70",
                      )}
                      style={{ width: `${window.usedPercent}%` }}
                    />
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  {window.usedPercent === null ? "Reading unavailable" : `${Math.round(window.usedPercent)}% used`}
                  {window.resetsAt ? (
                    <>
                      , resets <time dateTime={window.resetsAt}>{relativeTime(window.resetsAt, now)}</time>
                    </>
                  ) : null}
                  <ReadAt at={window.observedAt} report={view.observedAt} now={now} />
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {view.credits.length > 0 && (
        <div className="space-y-1" data-credits>
          <p className="text-xs font-medium">Credits</p>
          <ul className="grid gap-x-3 gap-y-1 sm:grid-cols-2">
            {view.credits.map((meter) => (
              <li key={meter.key} className="min-w-0 text-xs" data-credit-source={meter.sourceId ?? ""}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate text-muted-foreground" title={meter.label}>
                    {meter.label}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 break-all text-right tabular-nums",
                      view.kind === "stale" && "text-muted-foreground",
                    )}
                  >
                    {creditText(meter)}
                  </span>
                </div>
                {meter.observedAt !== view.observedAt && meter.observedAt !== null && (
                  <p className="text-muted-foreground">
                    <ReadAt at={meter.observedAt} report={view.observedAt} now={now} lead />
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {view.hiddenWindows > 0 && (
        <p className="text-xs text-muted-foreground">
          {view.hiddenWindows === 1 ? "1 window" : `${view.hiddenWindows} windows`} in a form this dashboard cannot read
          yet.
        </p>
      )}
      {view.hiddenCredits > 0 && (
        <p className="text-xs text-muted-foreground">
          {view.hiddenCredits === 1 ? "1 credit balance" : `${view.hiddenCredits} credit balances`} in a form this
          dashboard cannot read yet.
        </p>
      )}
      {view.extra && (
        <p className="text-xs text-muted-foreground">
          Extra usage: {formatMoney(view.extra.used, view.extra.currency)}
          {view.extra.limit !== null ? ` of ${formatMoney(view.extra.limit, view.extra.currency)}` : ""}
        </p>
      )}
      <p className={cn("text-xs", view.kind === "stale" ? "text-warning" : "text-muted-foreground")}>
        {view.kind === "stale" ? "Last known, " : "Reported "}
        <time dateTime={view.observedAt}>{relativeTime(view.observedAt, now)}</time>.
      </p>
    </div>
  );
}

/* ---------------------------------------------------------------- one account */

type RowDialog = "limits" | "rename" | "replace" | "remove" | "test" | "visibility" | null;

const STATE_ICON = { ok: CircleCheckIcon, warn: CircleHelpIcon, error: CircleAlertIcon } as const;
const QUOTA_BAR_TONE = { normal: "bg-foreground/70", warn: "bg-warning", danger: "bg-destructive" } as const;

function drawerKindLabel(account: Pick<ModelAccount, "kind" | "name">, isAntigravityGoogle: boolean) {
  const note = kindNote(account);
  if (isAntigravityGoogle) return note ? `${note} · Google account` : "Google account";
  if (note) return note;
  return KIND_INFO[account.kind].billing === "subscription" ? "Subscription" : "API key";
}

function AccountQuotaSummary({ account, usage, now }: { account: ModelAccount; usage: UsageReports; now: number }) {
  const cardQuota = accountCardQuota(account, useAccountUsage(account, usage), now);
  if (!cardQuota) return null;
  return (
    <div
      className={cn("space-y-1.5 pt-1.5", cardQuota.stale && "opacity-60")}
      data-card-quota={cardQuota.stale ? "stale" : "fresh"}
    >
      {cardQuota.windows.map((window) => {
        const reset = compactResetTime(window.resetsAt, now);
        return (
          <div key={window.id} className="min-w-0 space-y-1" data-card-quota-window={window.id}>
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-muted-foreground" title={window.label}>
                {window.label}
              </span>
              <span className="shrink-0 tabular-nums text-foreground">
                {window.usedPercent === null ? "—" : `${Math.round(window.usedPercent)}% used`}
                {reset && <span className="text-muted-foreground"> · {reset}</span>}
              </span>
            </div>
            {window.usedPercent !== null && (
              <div aria-hidden className="h-0.5 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn("h-full rounded-full", QUOTA_BAR_TONE[window.tone])}
                  style={{ width: `${window.usedPercent}%` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The card opens account details, where management controls remain available. */
export function AccountRow({
  account,
  previousDefault,
  orgId,
  orgName,
  isAdmin,
  canManage,
  usage,
  budgets,
  now,
}: {
  account: ModelAccount;
  previousDefault?: ModelAccount | undefined;
  orgId: string;
  orgName: string;
  isAdmin: boolean;
  canManage: boolean;
  usage: UsageReports;
  budgets: BudgetRead;
  now: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailTrigger = useRef<HTMLButtonElement>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [dialog, setDialog] = useState<RowDialog>(null);
  const [testChoices, setTestChoices] = useState<Promise<ConnectionTestChoices> | null>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const rowAction = useRef<HTMLButtonElement>(null);
  const visibilityAction = useRef<HTMLButtonElement>(null);
  const defaultActions = useRef<HTMLDivElement>(null);
  /** Which control opened the dialog, so closing it gives focus back there. */
  const opener = useRef<"menu" | "row" | "visibility">("menu");
  const canShare = account.scope === "user" && isAdmin;
  const canMakePrivate = account.scope === "org" && isAdmin && account.canMakePrivate !== false;
  const canChangeVisibility = canShare || canMakePrivate;
  const info = KIND_INFO[account.kind];
  const showQuotaPanel = accountHasSubscriptionQuota(account, account.quota ?? null);
  const limits = accountLimitControls(account);
  const isAntigravityGoogle = account.kind === "antigravity" && showQuotaPanel;
  const spendLabel = monthlyApiSpendLabel(account);
  const spokenSpendLabel = spendLabel?.replace("—", "unknown");
  const state = modelsPageStatus(account, now);
  const exhaustion = modelsPageExhaustion(account, now);
  const StateIcon = STATE_ICON[state.tone];
  const headingId = `account-${account.id}`;
  const running = account.runningAgents ?? 0;
  const limit = account.maxAgents;
  const expiry = account.expiresAt
    ? Date.parse(account.expiresAt) <= now
      ? `Expired ${day(account.expiresAt)}`
      : `Expires ${day(account.expiresAt)}`
    : null;
  const secretWord = info.billing === "api" ? "key" : "token";
  // Stable, so a dialog's success effect runs once per result rather than on every render of the row.
  const closeDialog = useCallback((next: boolean) => {
    if (!next) setDialog(null);
  }, []);
  const restoreFocus = useCallback((event: Event) => {
    event.preventDefault();
    // A successful reconnect or visibility change may remove its trigger: fall back to the menu.
    let focusTarget = menuTrigger.current;
    if (opener.current === "row" && rowAction.current?.isConnected) focusTarget = rowAction.current;
    else if (opener.current === "visibility" && visibilityAction.current?.isConnected)
      focusTarget = visibilityAction.current;
    focusTarget?.focus();
    opener.current = "menu";
  }, []);

  return (
    <section
      className="relative flex min-w-0 flex-col rounded-[10px] border bg-card hover:border-foreground/25"
      data-account={account.name}
      aria-labelledby={headingId}
    >
      <div className="flex items-start gap-3 px-4 pt-4">
        <ProviderMark kind={account.kind} />
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="truncate text-sm font-medium" title={account.name}>
            {account.name}
          </h3>
          <p className="text-xs text-muted-foreground">{info.label}</p>
        </div>
        <Badge variant="secondary" className="max-w-[40%] min-w-0">
          <span className="truncate">
            {account.borrowed
              ? `Borrowed · ${formatBorrowPercent(account.borrowed.usedPercent)} / ${formatBorrowPercent(account.borrowed.grantedPercent)} used`
              : account.scope === "user"
                ? "Personal"
                : orgName}
          </span>
        </Badge>
      </div>
      <div className="flex-1 space-y-1.5 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-muted-foreground">Agents running</span>
          <span className="font-mono tabular-nums">{limit == null ? running : `${running} / ${limit}`}</span>
        </div>
        {limit != null && limit > 0 && (
          <div aria-hidden className="h-1 overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full", running >= limit ? "bg-warning" : "bg-foreground/60")}
              style={{ width: `${Math.min(100, (running / limit) * 100)}%` }}
            />
          </div>
        )}
        {showQuotaPanel && (
          <Suspense fallback={null}>
            <AccountQuotaSummary account={account} usage={usage} now={now} />
          </Suspense>
        )}
        {spendLabel && (
          <p className="break-words text-muted-foreground tabular-nums">
            {spokenSpendLabel === spendLabel ? (
              spendLabel
            ) : (
              <>
                <span aria-hidden="true">{spendLabel}</span>
                <span className="sr-only">{spokenSpendLabel}</span>
              </>
            )}
          </p>
        )}
        {exhaustion && <p>{exhaustion}</p>}
      </div>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-xs">
        <span className={STATE_TONE[state.tone]}>{state.label === "Ready" ? "Connected" : state.label}</span>
        <button
          ref={detailTrigger}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={expanded}
          aria-controls={expanded ? `${headingId}-detail` : undefined}
          aria-label={`${account.name} Details`}
          onClick={() => setExpanded(true)}
          className="inline-flex items-center gap-1 font-medium after:absolute after:inset-0 after:rounded-[10px] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring"
        >
          Details <ChevronRightIcon aria-hidden className="size-3.5" />
        </button>
      </div>
      <CatalogDrawer
        open={expanded}
        onOpenChange={setExpanded}
        title={account.name}
        subtitle={info.label}
        mark={<ProviderMark kind={account.kind} />}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          detailTrigger.current?.focus();
        }}
      >
        <div id={`${headingId}-detail`} className="space-y-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium break-all">{account.name}</h3>
              <Badge variant="secondary" className="gap-1" data-account-scope={account.scope}>
                {account.scope === "user" ? <UserIcon /> : <UsersIcon />}
                {account.scope === "user" ? "Personal" : orgName}
              </Badge>
              {account.isDefault && (
                <Badge variant="outline" className="gap-1" data-default>
                  <StarIcon className="fill-current" />{" "}
                  {account.scope === "org" ? "Organization default" : "Personal default"}
                </Badge>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span>{drawerKindLabel(account, isAntigravityGoogle)}</span>
              {expiry && <span className={cn(expiry.startsWith("Expired") && "text-destructive")}>{expiry}</span>}
            </p>
          </div>

          <div>
            <p className="mb-1 text-xs text-muted-foreground">Status</p>
            <p
              className={cn("flex items-center gap-1.5 text-sm", STATE_TONE[state.tone])}
              data-account-status={account.status}
              data-account-state={state.label.toLowerCase()}
            >
              <StateIcon className="size-4 shrink-0" aria-hidden />
              {state.label === "Ready" ? "Connected" : state.label === "Expired" ? "Sign-in expired" : state.label}
            </p>
          </div>
          {exhaustion && <p className="text-sm text-foreground">{exhaustion}</p>}
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">Visibility</p>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {account.scope === "user" ? (
                  <UserIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <UsersIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 break-words">{account.scope === "user" ? "Personal" : orgName}</span>
              </span>
              {canManage && canChangeVisibility && (
                <Button
                  ref={visibilityAction}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-w-full"
                  onClick={() => {
                    opener.current = "visibility";
                    setDialog("visibility");
                  }}
                >
                  <span className="truncate">{canShare ? `Share with ${orgName}` : "Make personal"}</span>
                </Button>
              )}
            </div>
            {canManage && !account.borrowed && account.scope === "user" && showQuotaPanel && (
              <TeamQuotaVisibilityToggle account={account} orgId={orgId} />
            )}
          </div>
          {canManage && <InlineDisplayName account={account} orgId={orgId} onResult={setResult} />}
          <div className="text-sm">
            <span className="text-muted-foreground">Works with: </span>
            {info.harnessLabel}
          </div>
          <div className="tabular-nums">
            <span className="text-muted-foreground">Agents running: </span>
            {account.runningAgents ?? 0}
            {account.maxAgents == null ? (
              <span className="block text-xs text-muted-foreground">no limit</span>
            ) : (
              ` of ${account.maxAgents}`
            )}
            {account.waitingAgents !== undefined && account.waitingAgents > 0 && (
              <span className="block text-xs text-muted-foreground">
                {account.waitingAgents} {account.waitingAgents === 1 ? "message" : "messages"} waiting
              </span>
            )}
          </div>
          <div>
            {showQuotaPanel ? (
              <Suspense
                fallback={
                  <p role="status" className="text-xs text-muted-foreground">
                    Loading usage…
                  </p>
                }
              >
                <UsagePanel usage={usage} account={account} now={now} />
              </Suspense>
            ) : !limits.usd ? (
              <span className="text-xs text-muted-foreground">Not reported</span>
            ) : null}
          </div>
          {limits.usd && (
            <ApiBudgetPanel
              gemini={limits.percent}
              budgets={budgets}
              id={account.id}
              org={orgId}
              scope="account"
              manage={canManage}
              now={now}
            />
          )}
          <div>
            {canManage ? (
              <div className="flex flex-wrap items-center gap-1">
                {/* A default that cannot run would refuse launches that name no account: Reconnect leads instead. */}
                {state.needsAction ? (
                  <Button
                    ref={rowAction}
                    size="sm"
                    onClick={() => {
                      opener.current = "row";
                      setDialog("replace");
                    }}
                    aria-label={`${info.billing === "subscription" && account.kind !== "zai" ? "Reconnect" : "Replace key"}, ${account.name}`}
                  >
                    {info.billing === "subscription" && account.kind !== "zai" ? "Reconnect" : "Replace key"}
                  </Button>
                ) : null}

                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button
                      ref={menuTrigger}
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`More actions for ${account.name}`}
                    >
                      <EllipsisIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-44">
                    {!state.needsAction && !account.isDefault && (
                      <DropdownMenuItem
                        onSelect={() =>
                          defaultActions.current
                            ?.querySelector<HTMLButtonElement>('button[aria-label^="Make default"]')
                            ?.click()
                        }
                      >
                        Make {account.scope === "org" ? "organization" : "personal"} default
                      </DropdownMenuItem>
                    )}
                    {info.billing === "api" &&
                      (account.kind !== "opencode" || !!account.models?.length) &&
                      account.status === "active" && (
                        <DropdownMenuItem
                          onSelect={() => {
                            setTestChoices(
                              loadConnectionTestChoices(orgId, account.id, account.version).catch(() => ({
                                state: "unavailable",
                              })),
                            );
                            setDialog("test");
                          }}
                        >
                          Test connection
                        </DropdownMenuItem>
                      )}
                    <DropdownMenuItem onSelect={() => setDialog("limits")}>
                      <PencilIcon /> Agent limit
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setDialog("rename")}>
                      <PencilIcon /> Rename
                    </DropdownMenuItem>
                    {canChangeVisibility && (
                      <DropdownMenuItem
                        onSelect={() => {
                          opener.current = "menu";
                          setDialog("visibility");
                        }}
                      >
                        {canShare ? <UsersIcon /> : <UserIcon />}
                        {canShare ? "Share with organization" : "Make personal"}
                      </DropdownMenuItem>
                    )}
                    {!state.needsAction && (
                      <DropdownMenuItem onSelect={() => setDialog("replace")}>
                        <KeyRoundIcon />{" "}
                        {account.kind === "morph" || account.kind === "zai"
                          ? "Replace key or edit model list"
                          : info.billing === "subscription"
                            ? "Reconnect"
                            : `Replace ${secretWord}`}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => setDialog("remove")}>
                      <Trash2Icon /> Remove
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : (
              <p className="text-right text-xs text-muted-foreground">Managed by the organization&apos;s admins.</p>
            )}
            <ResultLine result={result} />

            {canManage && (
              <>
                <div ref={defaultActions} className={cn(!account.isDefault && "[&>div>form:first-child]:hidden")}>
                  <DefaultAccountAction
                    account={account}
                    previous={previousDefault}
                    orgId={orgId}
                    onResult={setResult}
                  />
                </div>
                <ConnectionTestDialog
                  account={account}
                  orgId={orgId}
                  choices={testChoices}
                  open={dialog === "test"}
                  onOpenChange={closeDialog}
                  onCloseAutoFocus={restoreFocus}
                />
                {(["limits", "rename", "replace"] as const).map((mode) => (
                  <AccountEditDialog
                    key={mode}
                    mode={mode}
                    account={account}
                    orgId={orgId}
                    reconnect={state.needsAction}
                    onResult={setResult}
                    open={dialog === mode}
                    onOpenChange={closeDialog}
                    onCloseAutoFocus={restoreFocus}
                  />
                ))}
                <RemoveDialog
                  account={account}
                  orgId={orgId}
                  open={dialog === "remove"}
                  onOpenChange={closeDialog}
                  onCloseAutoFocus={restoreFocus}
                />
                <VisibilityDialog
                  account={account}
                  orgId={orgId}
                  orgName={orgName}
                  onResult={setResult}
                  open={dialog === "visibility" && canChangeVisibility}
                  onOpenChange={closeDialog}
                  onCloseAutoFocus={restoreFocus}
                />
              </>
            )}
          </div>
        </div>
      </CatalogDrawer>
    </section>
  );
}

/** Compact provider identity, without claiming a binary version Armada does not track. */
function ProviderMark({ kind }: { kind: AccountKind }) {
  const mark =
    kind === "claude_oauth" || kind === "anthropic"
      ? "A"
      : kind === "codex_auth" || kind === "openai"
        ? "O"
        : kind === "morph"
          ? "M"
          : kind === "zai"
            ? "Z"
            : "OC";
  return (
    <span
      aria-hidden
      className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background font-mono text-sm font-semibold"
    >
      {kind === "claude_oauth" ? (
        <ClaudeAI className="size-5" />
      ) : kind === "anthropic" ? (
        <AnthropicIcon className="size-5" />
      ) : kind === "openai" || kind === "codex_auth" ? (
        <OpenAI className="size-5" />
      ) : kind === "antigravity" ? (
        <SparklesIcon className="size-5" />
      ) : (
        mark
      )}
    </span>
  );
}

function InlineDisplayName({
  account,
  orgId,
  onResult,
}: {
  account: ModelAccount;
  orgId: string;
  onResult: (result: ActionResult) => void;
}) {
  const preserve = usePreservedActionForm();
  const [state, action] = useMutationState(async (previous: ActionResult | null, data: FormData) => {
    const result = await clientMutation(() => renameAccount(previous, data));
    onResult(result);
    return result;
  });
  const id = useId();
  return (
    <form ref={preserve} action={action} className="max-w-md space-y-2">
      <TargetFields account={account} orgId={orgId} />
      <Label htmlFor={id}>Display name</Label>
      <div className="flex gap-2">
        <Input
          key={`${account.id}:${account.version}`}
          id={id}
          name="name"
          defaultValue={account.name}
          required
          maxLength={MAX_ACCOUNT_NAME}
        />
        <SubmitButton>Save name</SubmitButton>
      </div>
      {state && !state.ok && <ResultLine result={state} />}
    </form>
  );
}

const STATE_TONE = { ok: "text-success", warn: "text-warning", error: "text-destructive" } as const;

function DefaultAccountAction({
  account,
  previous,
  orgId,
  onResult,
}: {
  account: ModelAccount;
  previous?: ModelAccount | undefined;
  orgId: string;
  onResult: (result: ActionResult) => void;
}) {
  const [undo, setUndo] = useState<ModelAccount | null>(null);
  const change = async (_: ActionResult | null, data: FormData) => {
    const result = await clientMutation(() => makeDefaultAccount(null, data));
    if (result.ok && previous) {
      try {
        const list = await pollModelAccounts(orgId);
        const current = list?.find((item) => item.id === previous.id);
        if (current) setUndo({ ...previous, version: current.version });
      } catch {
        // The default was saved; a failed follow-up read must not turn that success into an action error.
      }
    }
    onResult(result);
    return result;
  };
  return (
    <div className="space-y-1">
      {!account.isDefault && (
        <InlineAction
          action={change}
          fields={<TargetFields account={account} orgId={orgId} />}
          onResult={ignoreResult}
          label={`Make default (${account.scope === "org" ? "organization" : "personal"}), ${account.name}`}
        >
          Make {account.scope === "org" ? "organization" : "personal"} default
        </InlineAction>
      )}
      {undo && (
        <InlineAction
          action={makeDefaultAccount}
          fields={<TargetFields account={undo} orgId={orgId} />}
          onResult={(result) => {
            onResult(result);
            if (result.ok) setUndo(null);
          }}
          label="Undo default change"
        >
          Undo
        </InlineAction>
      )}
    </div>
  );
}

function InlineAction({
  action,
  fields,
  onResult,
  label,
  children,
}: {
  action: Action;
  fields: ReactNode;
  onResult: (result: ActionResult) => void;
  label: string;
  children: ReactNode;
}) {
  const [state, formAction] = useMutationState(action);
  useEffect(() => {
    if (state) onResult(state);
  }, [state, onResult]);
  return (
    <form action={formAction}>
      {fields}
      <SubmitButton variant="outline" size="sm" aria-label={label}>
        {children}
      </SubmitButton>
    </form>
  );
}

function ignoreResult() {}

/** The row owns which dialog is open; the menu and the row's action open them, and closing gives focus back. */
type Controlled = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
};

/** A dialog whose form closes it on success and keeps a refusal inside it, next to the fields. */
function useDialogAction(
  action: Action,
  onResult: (result: ActionResult) => void,
  onOpenChange: (open: boolean) => void,
) {
  const [generation, setGeneration] = useState(0);
  const [state, formAction] = useMutationState(action);
  useEffect(() => {
    if (!state) return;
    if (state.ok) {
      onResult(state);
      onOpenChange(false);
      setGeneration((value) => value + 1);
    }
  }, [state, onResult, onOpenChange]);
  return { state, formAction, generation };
}

function AccountEditDialog({
  account,
  orgId,
  onResult,
  open,
  onOpenChange,
  onCloseAutoFocus,
  mode,
  reconnect,
}: {
  account: ModelAccount;
  orgId: string;
  onResult: (result: ActionResult) => void;
  mode: "limits" | "rename" | "replace";
  reconnect: boolean;
} & Controlled) {
  const action = mode === "limits" ? updateAccountLimits : mode === "rename" ? renameAccount : replaceAccountSecret;
  const { state, formAction, generation } = useDialogAction(action, onResult, onOpenChange);
  const preserve = usePreservedActionForm();
  const id = useId();
  const info = KIND_INFO[account.kind];
  const replacing = mode === "replace";
  const title =
    mode === "limits"
      ? `Agent limit for ${account.name}`
      : mode === "rename"
        ? `Rename ${account.name}`
        : reconnect
          ? `Reconnect ${account.name}`
          : `Replace the ${info.valueLabel} of ${account.name}`;
  const submit =
    mode === "limits"
      ? "Save limit"
      : mode === "rename"
        ? "Save name"
        : (account.kind === "morph" || account.kind === "zai") && account.models?.length
          ? "Save account"
          : `Save ${info.valueLabel}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={replacing ? "max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg" : "sm:max-w-md"}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {replacing ? (
            <>
              {/* Both sentences describe the dialog, so screen readers announce the effect along with the hint. */}
              <DialogDescription asChild>
                <div className="space-y-2">
                  <p>{info.hint}</p>
                  {account.kind === "openai" && (
                    <p>
                      Choose the destination again: existing endpoint details are not returned. To keep a custom
                      endpoint, re-enter its URL and key. Choosing OpenAI default changes routing to OpenAI.
                    </p>
                  )}
                  {account.kind === "opencode" && (
                    <p>
                      Choose the destination again: an existing provider address and models are not returned. To keep a
                      DeepSeek, OpenRouter or other connection, choose it and tick its models again.
                    </p>
                  )}
                  {account.kind === "anthropic" && (
                    <p>
                      Choose the destination again: existing gateway details are not returned. To keep a custom gateway,
                      re-enter its URL, authentication and key. Choosing Anthropic default changes routing to Anthropic.
                    </p>
                  )}
                  <p data-replace-effect>
                    Saving a new {info.valueLabel} creates a new version of {account.name}. Sandboxes launched with the
                    current version keep their files and conversations, but new messages to them are refused. Launch a
                    new sandbox to use the new version.
                  </p>
                </div>
              </DialogDescription>
            </>
          ) : (
            <DialogDescription>
              {mode === "limits"
                ? "Turns wait when an account or model limit is full. Existing agents are not stopped."
                : "Only the name changes. Its token and running sandboxes are untouched."}
            </DialogDescription>
          )}
        </DialogHeader>
        <form
          ref={preserve}
          key={replacing ? `${generation}:${account.version}` : generation}
          action={formAction}
          className="space-y-4"
        >
          <TargetFields account={account} orgId={orgId} />
          {mode === "limits" ? (
            <>
              <AgentLimitField id={id} defaultValue={account.maxAgents ?? ""} />
              <div className="space-y-2">
                <Label htmlFor={`${id}-model`}>Model ID (optional)</Label>
                <Input id={`${id}-model`} name="model" placeholder="Leave empty to change the account limit" />
                <p className="text-xs text-muted-foreground">
                  Enter the exact launch model ID to change its limit instead. Empty maximum clears that model limit.
                </p>
              </div>
              {Object.entries(account.modelCounts ?? {}).map(([model, counts]) => (
                <p key={model} className="text-xs wrap-anywhere text-muted-foreground">
                  {model}: {counts.runningAgents} working / {counts.waitingAgents} waiting /{" "}
                  {account.modelLimits?.[model] ?? "unlimited"} max
                </p>
              ))}
            </>
          ) : mode === "rename" ? (
            <div className="space-y-2">
              <Label htmlFor={`${id}-name`}>Name</Label>
              <Input
                id={`${id}-name`}
                name="name"
                defaultValue={account.name}
                required
                maxLength={MAX_ACCOUNT_NAME}
                autoComplete="off"
              />
            </div>
          ) : (
            <>
              <input type="hidden" name="kind" value={account.kind} />
              <input type="hidden" name="name" value={account.name} />
              {account.kind === "openai" ? (
                <CustomEndpointFields idPrefix={id} kind="openai" requireChoice />
              ) : account.kind === "anthropic" ? (
                <ClaudeReplacementFields idPrefix={id} />
              ) : account.kind === "opencode" ? (
                <OpenCodeReplacementFields idPrefix={id} />
              ) : (
                <SecretField idPrefix={id} kind={account.kind} />
              )}
              {(account.kind === "morph" || account.kind === "zai") &&
                (account.models?.length ? (
                  <PlanModelField kind={account.kind} idPrefix={id} models={account.models.map(({ model }) => model)} />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    The model list could not be loaded. Reload Models to edit it. Saving here replaces only the key.
                  </p>
                ))}
            </>
          )}
          {state && !state.ok && <ResultLine result={state} />}
          <SubmitButton>{submit}</SubmitButton>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AgentLimitField({
  id,
  defaultValue,
  value,
  onChange,
}: {
  id: string;
  defaultValue?: number | string;
  value?: string;
  onChange?: (value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={`${id}-max-agents`}>Maximum agents running at the same time</Label>
      <Input
        id={`${id}-max-agents`}
        name="maxAgents"
        type="number"
        min="1"
        max={MAX_ACCOUNT_AGENTS}
        step="1"
        defaultValue={defaultValue}
        value={value}
        onChange={onChange ? (event) => onChange(event.target.value) : undefined}
        placeholder="Unlimited"
        aria-describedby={`${id}-max-agents-hint`}
      />
      <p id={`${id}-max-agents-hint`} className="text-xs text-muted-foreground">
        Leave empty for unlimited. Shared across all sandbox providers.
      </p>
    </div>
  );
}

/** A successful removal takes the account's row, and its result line, off the page: a toast names what went. */
function RemoveDialog({
  account,
  orgId,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: { account: ModelAccount; orgId: string } & Controlled) {
  const toast = useToast();
  const remove = useCallback(
    async (previous: ActionResult | null, data: FormData) => {
      const result = await clientMutation(() => removeAccount(previous, data));
      if (result.ok) toast({ tone: "success", title: `Removed ${account.name}.` });
      return result;
    },
    [toast, account.name],
  );
  const { state, formAction } = useDialogAction(remove, ignoreResult, onOpenChange);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {account.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            New launches can no longer use it. Sandboxes launched with it keep their files and conversations, but new
            messages to them are refused; a new launch needs another usable account.
            {account.isDefault
              ? " It is the default: until you choose another, launches without an explicit account fail rather than bill a different one."
              : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {state && !state.ok && <ResultLine result={state} />}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <form action={formAction}>
            <TargetFields account={account} orgId={orgId} />
            <SubmitButton variant="destructive">Remove account</SubmitButton>
          </form>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function VisibilityDialog({
  account,
  orgId,
  orgName,
  onResult,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  account: ModelAccount;
  orgId: string;
  orgName: string;
  onResult: (result: ActionResult) => void;
} & Controlled) {
  const { state, formAction } = useDialogAction(changeModelAccountVisibility, onResult, onOpenChange);
  const [dismissed, setDismissed] = useState<ActionResult | null>(null);
  const sharing = account.scope === "user";
  const error = state && !state.ok && state !== dismissed ? state : null;
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) setDismissed(state);
      onOpenChange(next);
    },
    [onOpenChange, state],
  );
  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {sharing ? `Share ${account.name} with ${orgName}?` : `Make ${account.name} personal?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {sharing
              ? `Every member of ${orgName} will be able to launch sandboxes with this account. Default selections for it will be cleared.`
              : "Only you will be able to use this account. Default selections and organization templates referencing it will stop using it. Idle or stopped sandboxes owned by other members will no longer be able to use it. This is blocked while another member has a running agent or pending launch using it."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <ResultLine result={error} />}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <form action={formAction} className="w-full sm:w-auto">
            <input type="hidden" name="id" value={account.id} />
            <input type="hidden" name="org" value={orgId} />
            <input type="hidden" name="visibility" value={sharing ? "org" : "personal"} />
            <SubmitButton className="w-full sm:w-auto">
              {sharing ? "Share with organization" : "Make personal"}
            </SubmitButton>
          </form>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The pasted value: a password field for a token or key, a text area for a Codex auth.json. Never prefilled. */
export function PlanModelField({
  kind,
  idPrefix,
  models,
}: {
  kind: "morph" | "zai";
  idPrefix: string;
  models: readonly string[];
}) {
  const id = `${idPrefix}-${kind}-models`;
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{kind === "zai" ? "Z.ai Coding Plan model IDs" : "Morph model IDs"}</Label>
      <Textarea
        id={id}
        name={kind === "zai" ? "zaiModels" : "morphModels"}
        defaultValue={models.join("\n")}
        aria-describedby={`${id}-hint`}
        rows={4}
        spellCheck={false}
        autoComplete="off"
        required
      />
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        Enter 1–32 model IDs, one per line. The first is used when no model is selected.
      </p>
    </div>
  );
}

function SecretField({ idPrefix, kind }: { idPrefix: string; kind: AccountKind }) {
  const info = KIND_INFO[kind];
  return (
    <div className="space-y-2">
      <Label htmlFor={`${idPrefix}-value`}>{info.valueLabel}</Label>
      {kind === "codex_auth" ? (
        <Textarea
          data-secret-value
          id={`${idPrefix}-value`}
          name="value"
          rows={4}
          required
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs [-webkit-text-security:disc]"
          placeholder='{"tokens": …}'
        />
      ) : (
        <Input
          id={`${idPrefix}-value`}
          name="value"
          type="password"
          required
          spellCheck={false}
          autoComplete="off"
          placeholder="Paste the value"
        />
      )}
      <p className="text-xs text-muted-foreground">Stored encrypted. Never shown again.</p>
    </div>
  );
}

/** Gateway rotation requires a conscious destination; no sealed metadata or key is prefilled. */
function ClaudeReplacementFields({ idPrefix }: { idPrefix: string }) {
  const [mode, setMode] = useState("");
  const [auth, setAuth] = useState("bearer");
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-connection-mode`}>Connection type</Label>
        <NativeSelect
          id={`${idPrefix}-connection-mode`}
          name="connectionMode"
          required
          value={mode}
          onChange={(event) => setMode(event.target.value)}
        >
          <option value="" disabled>
            Choose a destination
          </option>
          <option value="anthropic">Anthropic default endpoint</option>
          <option value="custom">Custom gateway</option>
        </NativeSelect>
      </div>
      {mode === "custom" && (
        <fieldset className="min-w-0 space-y-3 rounded-lg border bg-muted/30 p-4">
          <legend className="px-1 text-sm font-medium">Claude gateway</legend>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-gateway-url`}>Base URL</Label>
            <Input
              id={`${idPrefix}-gateway-url`}
              name="baseUrl"
              type="url"
              required
              spellCheck={false}
              autoComplete="off"
              aria-describedby={`${idPrefix}-gateway-hint`}
              placeholder="https://gateway.example.com/anthropic"
            />
          </div>
          <p id={`${idPrefix}-gateway-hint`} className="text-xs text-muted-foreground">
            Available on Modal, Docker hosts and runtime-backed Boat. Claude Code supports Claude models only. Use the
            gateway base URL, not /v1/messages; it must support Anthropic Messages, streaming and tool use.
          </p>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-gateway-auth`}>Gateway authentication</Label>
            <NativeSelect
              id={`${idPrefix}-gateway-auth`}
              name="endpointAuth"
              value={auth}
              onChange={(event) => setAuth(event.target.value)}
            >
              <option value="bearer">Bearer token (Authorization)</option>
              <option value="api-key">API key (x-api-key)</option>
            </NativeSelect>
          </div>
          <ModelPriceFields idPrefix={idPrefix} />
        </fieldset>
      )}
      {mode && <SecretField key={`${mode}:${auth}`} idPrefix={idPrefix} kind="anthropic" />}
    </div>
  );
}

/** Optional prices are non-secret; saved only as part of the server-composed connection. */
function ModelPriceFields({ idPrefix }: { idPrefix: string }) {
  const [enabled, setEnabled] = useState(false);
  return (
    <div className="space-y-3">
      <Label htmlFor={`${idPrefix}-prices`} className="flex items-center gap-2 text-sm font-normal">
        <Checkbox id={`${idPrefix}-prices`} checked={enabled} onCheckedChange={(value) => setEnabled(value === true)} />
        Set model prices (optional)
      </Label>
      {enabled && (
        <fieldset className="space-y-3" aria-describedby={`${idPrefix}-prices-hint`}>
          <legend className="sr-only">Model prices</legend>
          <p id={`${idPrefix}-prices-hint`} className="text-xs text-muted-foreground">
            USD per million tokens for the exact model ID reported by the agent. Missing prices mean unknown, not zero.
            Replacement does not keep old prices: re-enter them to retain them.
          </p>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-price-model`}>Priced model ID</Label>
            <Input
              id={`${idPrefix}-price-model`}
              name="priceModel"
              required
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              placeholder="Your deployment/model ID"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {(
              [
                ["priceInput", "Input"],
                ["priceCachedInput", "Cached input (optional)"],
                ["priceOutput", "Output"],
              ] as const
            ).map(([name, label]) => (
              <div className="space-y-2" key={name}>
                <Label htmlFor={`${idPrefix}-${name}`}>{label}</Label>
                <Input
                  id={`${idPrefix}-${name}`}
                  name={name}
                  inputMode="decimal"
                  required={name !== "priceCachedInput"}
                  autoComplete="off"
                  placeholder="USD / million"
                />
              </div>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  );
}

/** Non-secret endpoint fields are opt-in; the key remains an uncontrolled password input. */
function CustomEndpointFields({
  idPrefix,
  kind,
  requireChoice = false,
  defaultCustom = false,
}: {
  idPrefix: string;
  kind: "openai" | "anthropic";
  requireChoice?: boolean;
  defaultCustom?: boolean;
}) {
  const codex = kind === "openai";
  const [mode, setMode] = useState(requireChoice ? "" : defaultCustom ? "custom" : kind);
  const custom = mode === "custom";
  const preset = requireChoice ? replacementPreset(kind, mode) : null;
  return (
    <div className="space-y-4">
      {requireChoice ? (
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-mode`}>Connection type</Label>
          <NativeSelect
            id={`${idPrefix}-mode`}
            name="connectionMode"
            required
            value={mode}
            onChange={(event) => setMode(event.target.value)}
          >
            <option value="" disabled>
              Choose a destination
            </option>
            <option value="openai">OpenAI default endpoint</option>
            <option value="custom">Custom endpoint</option>
            {replacementPresets(kind).map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </div>
      ) : defaultCustom ? (
        <input type="hidden" name="customEndpoint" value="on" />
      ) : (
        <Label htmlFor={`${idPrefix}-custom`} className="flex items-center gap-2 text-sm font-normal">
          <Checkbox
            id={`${idPrefix}-custom`}
            name="customEndpoint"
            value="on"
            checked={custom}
            onCheckedChange={(value) => setMode(value === true ? "custom" : kind)}
          />
          Use a custom endpoint
        </Label>
      )}
      {custom && (
        <fieldset className="min-w-0 space-y-3 rounded-lg border bg-muted/30 p-4">
          <legend className="px-1 text-sm font-medium">{codex ? "Codex connection" : "Claude gateway"}</legend>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-base-url`}>Base URL</Label>
            <Input
              id={`${idPrefix}-base-url`}
              name="baseUrl"
              type="url"
              required
              spellCheck={false}
              autoComplete="off"
              aria-describedby={`${idPrefix}-endpoint-hint`}
              placeholder={
                codex ? "https://resource.services.ai.azure.com/…/openai/v1" : "https://gateway.example.com/anthropic"
              }
            />
          </div>
          <p id={`${idPrefix}-endpoint-hint`} className="text-xs text-muted-foreground">
            {codex
              ? "Available on Modal, Docker hosts and runtime-backed Boat. Use Azure AI Foundry or a Responses-compatible gateway. A pasted URL ending in /responses is accepted. Codex cannot use chat-completions-only endpoints such as DeepSeek."
              : "Available on Modal, Docker hosts and runtime-backed Boat. Claude Code supports Claude models only. Use the gateway base URL, not /v1/messages. The gateway must support Anthropic Messages, streaming and tool use."}
          </p>
          {codex ? (
            <p className="text-xs text-muted-foreground">Sent as Bearer (Authorization). This endpoint serves Codex.</p>
          ) : (
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-endpoint-auth`}>Sent as</Label>
              <NativeSelect id={`${idPrefix}-endpoint-auth`} name="endpointAuth" defaultValue="bearer">
                <option value="bearer">Bearer (Authorization)</option>
                <option value="api-key">x-api-key</option>
              </NativeSelect>
            </div>
          )}
          {codex && (
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-custom-models`}>Models it serves</Label>
              <Textarea
                id={`${idPrefix}-custom-models`}
                name="customModels"
                required
                rows={2}
                spellCheck={false}
                autoComplete="off"
                className="font-mono text-xs"
                placeholder="your-deployment-name, another-model-id"
              />
              <p className="text-xs text-muted-foreground">
                List the exact models this endpoint serves. For Azure, use actual resource deployment names, not
                underlying model names. Official Azure addresses receive a tiny billable test request per deployment
                before saving; nothing is saved if a check fails. Other custom endpoints are not tested on save.
              </p>
            </div>
          )}
          <Disclosure summary="Prices and API version" defaultOpen={false}>
            <div className="space-y-3">
              {codex && (
                <div className="space-y-2">
                  <Label htmlFor={`${idPrefix}-api-version`}>API version (optional)</Label>
                  <Input
                    id={`${idPrefix}-api-version`}
                    name="apiVersion"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Not needed for Foundry v1"
                  />
                </div>
              )}
              <ModelPriceFields idPrefix={idPrefix} />
            </div>
          </Disclosure>
        </fieldset>
      )}
      {preset ? (
        <>
          <input type="hidden" name="preset" value={preset.id} />
          <PresetConnectionFields
            key={preset.id}
            preset={preset}
            secretField={<SecretField idPrefix={idPrefix} kind={kind} />}
          />
        </>
      ) : (
        mode && <SecretField key={`${kind}:${custom}`} idPrefix={idPrefix} kind={kind} />
      )}
    </div>
  );
}

/** The provider presets that save this kind with chosen models: what a replacement may re-enter. */
function replacementPresets(kind: AccountKind): ConnectionPreset[] {
  return CONNECTION_PRESETS.filter((option) => option.kind === kind && option.models === "choose");
}

function replacementPreset(kind: AccountKind, value: string): ConnectionPreset | null {
  return replacementPresets(kind).find((option) => option.id === value) ?? null;
}

/** OpenCode rotation names its destination: a plan key, or a provider connection re-entered with its models. */
function OpenCodeReplacementFields({ idPrefix }: { idPrefix: string }) {
  const [mode, setMode] = useState("");
  const preset = replacementPreset("opencode", mode);
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-connection-mode`}>Connection type</Label>
        <NativeSelect
          id={`${idPrefix}-connection-mode`}
          name="connectionMode"
          required
          value={mode}
          onChange={(event) => setMode(event.target.value)}
        >
          <option value="" disabled>
            Choose a destination
          </option>
          <option value="opencode">OpenCode plan key</option>
          {replacementPresets("opencode").map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </NativeSelect>
      </div>
      {preset ? (
        <>
          <input type="hidden" name="preset" value={preset.id} />
          <PresetConnectionFields
            key={preset.id}
            preset={preset}
            secretField={<SecretField idPrefix={idPrefix} kind="opencode" />}
          />
        </>
      ) : (
        mode && <SecretField idPrefix={idPrefix} kind="opencode" />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- add an account */

const AddAccountPlanModels = dynamic(
  () => import("@/components/add-account-plan-models").then((module) => module.AddAccountPlanModels),
  { ssr: false },
);

/** Subscriptions sign in; every other connection starts from a provider preset (#1483). */
const SUBSCRIPTION_KINDS = ACCOUNT_KINDS.filter(
  (value) => KIND_INFO[value].billing === "subscription" && !connectionPreset(value),
);
const PRIMARY_ADD_CHOICES = [
  "claude_oauth",
  "anthropic",
  "codex_auth",
  "openai",
  "morph",
  "zai",
  "antigravity",
] as const;
/** A subscription kind, or a provider preset; a plain-key kind's id is also its preset's id. */
type AddChoice = AccountKind | ConnectionPresetId | "your-endpoint" | "your-endpoint-claude";

/** One provider choice leads to the existing sign-in or key form, without a wall of connection cards. */
export function AddAccountDialog({
  orgId,
  orgName,
  isAdmin,
  triggerLabel = "Add an account",
  triggerVariant = "default",
}: {
  orgId: string;
  orgName: string;
  isAdmin: boolean;
  triggerLabel?: string;
  triggerVariant?: "default" | "outline";
}) {
  const formRef = usePreservedActionForm();
  const wizardRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [state, formAction, saving] = useMutationState(addAccount);
  const [dismissedSaveResult, setDismissedSaveResult] = useState<typeof state>(null);
  const [method, setMethod] = useState<(typeof ANTIGRAVITY_METHODS)[number]["id"]>("google");
  const [login, setLogin] = useState<{ loginId: string; authorizationUrl: string } | null>(null);
  const [code, setCode] = useState("");
  const [signInError, setSignInError] = useState<string | null>(null);
  const [signInPending, runSignIn] = useTransition();
  const [choice, setChoice] = useState<AddChoice>("claude_oauth");
  const preset = connectionPreset(choice);
  const kind: AccountKind =
    choice === "your-endpoint-claude"
      ? "anthropic"
      : choice === "your-endpoint"
        ? "openai"
        : preset
          ? preset.kind
          : (choice as AccountKind);
  const [scope, setScope] = useState<"user" | "org">("user");
  const [name, setName] = useState("");
  const [maxAgents, setMaxAgents] = useState("");
  const router = useRouter();
  const toast = useToast();
  const id = useId();
  const info = KIND_INFO[kind];
  const google = kind === "antigravity" && method === "google";
  const saveError =
    !signInError && !saving && state && state !== dismissedSaveResult && !state.ok && !("accountSaved" in state)
      ? state
      : null;
  const recoveryLink = "text-sm underline underline-offset-2 disabled:text-muted-foreground";
  const changeMethod = (next: typeof method) => {
    setMethod(next);
    setCode("");
    setSignInError(null);
    setDismissedSaveResult(state);
  };

  const cancelPendingGoogleSignIn = (id: string) => {
    const data = new FormData();
    data.set("loginId", id);
    data.set("scope", scope);
    data.set("org", orgId);
    return clientMutation(() => cancelGoogleSignIn(data));
  };

  const openGoogleSignIn = () => {
    const form = wizardRef.current;
    if (!form || (!login && !form.reportValidity())) return;
    const data = new FormData(form);
    data.delete("code");
    setDismissedSaveResult(state);
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setSignInError(null);
    runSignIn(async () => {
      if (login) {
        const cancelled = await cancelPendingGoogleSignIn(login.loginId);
        if (!cancelled.ok) {
          tab?.close();
          setSignInError(cancelled.error);
          return;
        }
        setLogin(null);
        setCode("");
      }
      const result = await clientMutation(() => startGoogleSignIn(data));
      if (!result.ok) {
        tab?.close();
        setSignInError(result.error);
        return;
      }
      if (tab && !tab.closed) tab.location.replace(result.authorizationUrl);
      setLogin(result);
    });
  };

  const resetGoogleSignIn = (close: boolean, nextMethod?: typeof method) => {
    if (!login) {
      if (close) setOpen(false);
      return;
    }
    setSignInError(null);
    runSignIn(async () => {
      const result = await cancelPendingGoogleSignIn(login.loginId);
      if (!result.ok && !close) {
        setSignInError(result.error);
        return;
      }
      setLogin(null);
      setCode("");
      setDismissedSaveResult(state);
      if (nextMethod) changeMethod(nextMethod);
      if (close) setOpen(false);
    });
  };
  const pasteSignIn = PASTE_SIGN_IN[kind];
  const terminalSignIn = Boolean(pasteSignIn);
  const command = terminalSignIn
    ? `${kind === "claude_oauth" ? "claude setup-token && armada account import claude" : "armada account login codex"} --name ${shellQuote(name.trim() || info.label)}${scope === "org" ? ` --org ${shellQuote(orgId)}` : ""}${maxAgents ? ` --max-agents ${Number(maxAgents)}` : " --unlimited"}`
    : null;

  useEffect(() => {
    if (!state) return;
    if (!state.ok) {
      if (!("accountSaved" in state)) return;
      toast({ tone: "destructive", title: state.error });
    }
    setOpen(false);
    setLogin(null);
    setCode("");
    setGeneration((value) => value + 1);
  }, [state, toast]);

  // Read only safe metadata. Capture a baseline so an existing namesake cannot close the dialog.
  useEffect(() => {
    if (!open || !terminalSignIn) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let baseline: Set<string> | null = null;
    const poll = async () => {
      try {
        const accounts = await pollModelAccounts(orgId);
        if (stopped) return;
        if (accounts) {
          if (!baseline) baseline = new Set(accounts.map((account) => `${account.id}:${account.version}`));
          else if (
            accounts.some(
              (account) =>
                account.kind === kind &&
                account.name === (name.trim() || info.label) &&
                account.scope === scope &&
                !baseline?.has(`${account.id}:${account.version}`),
            )
          ) {
            setOpen(false);
            router.refresh();
            return;
          }
        }
      } catch {
        // Keep the paste fallback and manual refresh available when the list cannot be read.
      }
      if (!stopped) timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [open, terminalSignIn, orgId, kind, name, scope, info.label, router]);

  useEffect(() => {
    if (open)
      wizardRef.current
        ?.querySelector<HTMLElement>(
          `[data-wizard-panel="2"] button, [data-wizard-panel="2"] input:not([type="hidden"]), [data-wizard-panel="2"] textarea`,
        )
        ?.focus();
  }, [open]);

  const endpoint = choice === "your-endpoint" || choice === "your-endpoint-claude";
  const secretFields = endpoint ? (
    <CustomEndpointFields
      key={choice}
      idPrefix={id}
      kind={kind === "anthropic" ? "anthropic" : "openai"}
      defaultCustom
    />
  ) : preset?.models === "choose" ? (
    <PresetConnectionFields key={preset.id} preset={preset} secretField={<SecretField idPrefix={id} kind={kind} />} />
  ) : kind === "openai" || kind === "anthropic" ? (
    <CustomEndpointFields key={kind} idPrefix={id} kind={kind} />
  ) : (
    <SecretField key={kind} idPrefix={id} kind={kind} />
  );
  const saveFields = (
    <>
      {kind === "antigravity" && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-method`}>Connection method</Label>
          <NativeSelect
            id={`${id}-method`}
            name="antigravityMethod"
            value={method}
            disabled={signInPending || saving}
            onChange={(event) => {
              const next = antigravityMethod(event.target.value);
              if (!next || next === method) return;
              if (login) resetGoogleSignIn(false, next);
              else changeMethod(next);
            }}
          >
            {ANTIGRAVITY_METHODS.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </div>
      )}
      {google
        ? login && (
            <div className="space-y-2">
              <input type="hidden" name="loginId" value={login.loginId} />
              <Label htmlFor={`${id}-code`}>Paste the code Google shows</Label>
              <Input
                id={`${id}-code`}
                name="code"
                type="password"
                required
                maxLength={8192}
                autoComplete="off"
                data-preserve-on-action-error
                aria-invalid={!!saveError}
                aria-describedby={`${id}-code-help${saveError ? ` ${id}-code-error` : ""}`}
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  setDismissedSaveResult(state);
                }}
              />
              <p id={`${id}-code-help`} className="text-xs text-muted-foreground">
                Google shows a code after you approve access. Paste it here.
              </p>
              {saveError && (
                <div id={`${id}-code-error`}>
                  <ResultLine result={saveError} />
                </div>
              )}
              <div className="flex flex-wrap items-center gap-4 pt-2">
                <a href={login.authorizationUrl} target="_blank" rel="noreferrer" className={recoveryLink}>
                  Reopen Google page
                </a>
                <button
                  type="button"
                  className={recoveryLink}
                  disabled={signInPending || saving}
                  onClick={openGoogleSignIn}
                >
                  Get a new code
                </button>
              </div>
            </div>
          )
        : secretFields}
      {kind === "zai" && <p className="text-xs text-muted-foreground">{info.hint}</p>}
      {(kind === "morph" || kind === "zai") && open && <AddAccountPlanModels kind={kind} idPrefix={id} />}
      <Label htmlFor={`${id}-default-account`} className="flex items-center gap-2 text-sm font-normal">
        <Checkbox id={`${id}-default-account`} name="default" value="on" />
        Make it the default for {info.harnessLabel}
      </Label>
      {google && !login && signInPending && (
        <p role="status" className="text-sm text-muted-foreground">
          Opening Google sign-in…
        </p>
      )}
      {signInError && <ResultLine result={{ ok: false, error: signInError }} />}
      {!login && saveError && <ResultLine result={saveError} />}
    </>
  );
  const choose = (next: AddChoice) => {
    const nextPreset = connectionPreset(next);
    const nextKind =
      next === "your-endpoint-claude"
        ? "anthropic"
        : next === "your-endpoint"
          ? "openai"
          : (nextPreset?.kind ?? (next as AccountKind));
    setChoice(next);
    setMethod("google");
    setSignInError(null);
    setDismissedSaveResult(state);
    setName("");
    setMaxAgents(nextKind === "morph" ? "2" : "");
  };
  return (
    <CreateDialog
      fixedActions
      triggerVariant={triggerVariant}
      label={triggerLabel}
      title="Add an account"
      description="Agents run on this account. Credentials are encrypted and never shown again."
      open={open}
      onOpenChange={(next) => {
        if (signInPending || saving) return;
        if (!next) {
          resetGoogleSignIn(true);
        } else {
          setOpen(true);
          choose("claude_oauth");
          setScope("user");
          setGeneration((value) => value + 1);
        }
      }}
    >
      <form
        ref={(node) => {
          formRef(node);
          wizardRef.current = node;
        }}
        key={generation}
        action={formAction}
        onSubmit={(event) => {
          if (!google || login) {
            setSignInError(null);
            return;
          }
          event.preventDefault();
          if (!signInPending) openGoogleSignIn();
        }}
        className="min-w-0 gap-4"
      >
        <input type="hidden" name="org" value={orgId} />
        <input type="hidden" name="kind" value={kind} />
        {preset?.models === "choose" && <input type="hidden" name="preset" value={preset.id} />}
        <input type="hidden" name="scope" value={scope} />
        <CreateDialogBody className="space-y-4">
          <fieldset className="space-y-2" disabled={signInPending || !!login || saving}>
            <legend className="mb-2 text-sm font-medium">Kind</legend>
            <div className="overflow-hidden rounded-lg border divide-y">
              {PRIMARY_ADD_CHOICES.map((value) => (
                <label
                  key={value}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm",
                    choice === value && "bg-primary/15",
                  )}
                >
                  <input
                    type="radio"
                    name="account-kind-choice"
                    aria-label={KIND_INFO[value].label}
                    value={value}
                    checked={choice === value}
                    onChange={() => choose(value)}
                    className="accent-primary"
                  />
                  <ProviderMark kind={value} />
                  <span>
                    <span className="block font-medium">{KIND_INFO[value].label}</span>
                    <span className="block text-xs text-muted-foreground">
                      {value === "claude_oauth"
                        ? "The token from claude setup-token"
                        : value === "codex_auth"
                          ? "The contents of ~/.codex/auth.json"
                          : value === "morph" || value === "zai"
                            ? connectionPreset(value)?.hint
                            : value === "antigravity"
                              ? "Google account or Gemini API key"
                              : "Billed per token"}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <Disclosure summary="Other providers and custom endpoints" defaultOpen={false}>
              <Label htmlFor={`${id}-kind`}>Provider</Label>
              <NativeSelect
                id={`${id}-kind`}
                value={choice}
                onChange={(event) => choose(event.target.value as AddChoice)}
              >
                <option value="antigravity">Antigravity</option>
                {SUBSCRIPTION_KINDS.map((value) => (
                  <option key={value} value={value}>
                    {KIND_INFO[value].label}
                  </option>
                ))}
                {CONNECTION_PRESETS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
                <option value="your-endpoint">Custom endpoint for Codex</option>
                <option value="your-endpoint-claude">Custom endpoint for Claude Code</option>
              </NativeSelect>
            </Disclosure>
          </fieldset>
          <div
            key={choice}
            className="space-y-4 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-150"
          >
            <div data-wizard-panel="1" className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor={`${id}-name`}>Name</Label>
                <Input
                  id={`${id}-name`}
                  name="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  readOnly={signInPending || !!login || saving}
                  maxLength={MAX_ACCOUNT_NAME}
                  autoComplete="off"
                />
              </div>
            </div>
            <div data-wizard-panel="2" className="space-y-4">
              {saveFields}
              {command && (
                <Disclosure
                  summary="Sign-in instructions and terminal login"
                  defaultOpen={kind === "claude_oauth" || kind === "codex_auth"}
                >
                  {pasteSignIn && <PasteSignIn key={kind} command={pasteSignIn.command} paste={pasteSignIn.paste} />}
                  <TerminalSignIn
                    command={command}
                    onDone={() => {
                      setOpen(false);
                      router.refresh();
                    }}
                  />
                </Disclosure>
              )}
              <div className="space-y-4">
                {isAdmin && (
                  <div className="space-y-2">
                    <p className="text-sm font-medium">Shared with</p>
                    <fieldset aria-label="Shared with" className="inline-flex gap-0.5 rounded-lg bg-muted p-[3px]">
                      {[
                        { value: "user", label: "Only you" },
                        { value: "org", label: orgName },
                      ].map((option) => (
                        <Button
                          key={option.value}
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-pressed={scope === option.value}
                          className={scope === option.value ? "h-7 bg-card shadow-xs" : "h-7"}
                          disabled={signInPending || !!login || saving}
                          onClick={() => setScope(option.value as "user" | "org")}
                        >
                          {option.label}
                        </Button>
                      ))}
                    </fieldset>
                  </div>
                )}
                <AgentLimitField id={id} value={maxAgents} onChange={setMaxAgents} />
              </div>
            </div>
          </div>
        </CreateDialogBody>
        <CreateDialogFooter className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={signInPending || saving}
            onClick={() => resetGoogleSignIn(true)}
          >
            Cancel
          </Button>
          <div className="flex flex-wrap gap-2">
            <SubmitButton disabled={signInPending || saving || (google && !!login && !code.trim())}>
              {google
                ? login
                  ? "Connect"
                  : "Open Google sign-in"
                : preset?.deploymentNames
                  ? "Test and add account"
                  : "Add account"}
            </SubmitButton>
          </div>
        </CreateDialogFooter>
      </form>
    </CreateDialog>
  );
}

/** Polling belongs to the dialog; a manual refresh remains available if its list read fails. */
function TerminalSignIn({ command, onDone }: { command: string; onDone: () => void }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing the command invalidates copy feedback.
  useEffect(() => setCopied("idle"), [command]);
  return (
    <div className="min-w-0 space-y-3 rounded-md border p-3" data-terminal-login>
      <p className="text-sm font-medium">Sign in from your terminal</p>
      <CommandLine command={command} onCopied={setCopied} />
      <p className="text-xs text-muted-foreground">
        It opens the official sign-in and saves the account here. This dialog closes when the account arrives.
      </p>
      <p className="text-xs text-muted-foreground">
        Needs the Armada CLI: <code className="break-all">npm i -g @the-vibe-company/armada</code>
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="text-xs text-muted-foreground">
          {copied === "copied"
            ? "Copied. Waiting for the sign-in…"
            : copied === "failed"
              ? "Copy failed: select the command instead."
              : "Waiting for the sign-in…"}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onDone}>
          I signed in
        </Button>
      </div>
    </div>
  );
}

/** One step for a pasted subscription (#1483): the exact command to run locally, then what to paste. */
function PasteSignIn({ command, paste }: { command: string; paste: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <div className="min-w-0 space-y-2" data-paste-sign-in>
      <p className="text-sm text-muted-foreground">Run this on your computer:</p>
      <CommandLine command={command} onCopied={setCopied} />
      <p className="text-xs text-muted-foreground">
        {paste}{" "}
        <span role="status">
          {copied === "copied" ? "Copied." : copied === "failed" ? "Copy failed: select the command instead." : ""}
        </span>
      </p>
    </div>
  );
}

/** A command shown whole, with a Copy button. */
function CommandLine({ command, onCopied }: { command: string; onCopied: (state: "copied" | "failed") => void }) {
  return (
    /* The command wraps rather than scrolls: on a phone the quoted --name must stay on screen. */
    <div className="flex items-start gap-2 rounded-md bg-muted px-3 py-2">
      <code className="min-w-0 flex-1 self-center font-mono text-xs break-words whitespace-pre-wrap">{command}</code>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => {
          // No clipboard outside a secure context: say so rather than throw.
          if (!navigator.clipboard) return onCopied("failed");
          navigator.clipboard.writeText(command).then(
            () => onCopied("copied"),
            () => onCopied("failed"),
          );
        }}
      >
        <CopyIcon /> Copy
      </Button>
    </div>
  );
}

/* ---------------------------------------------------------------- the page's groups */

/** One account appears once, even when it serves more than one agent. */
export function ModelsOverview({
  accounts,
  orgId,
  orgName,
  isAdmin,
  usage,
  budgets,
  now,
  emptyAction,
  defaults,
  teamSubscriptions,
  creditBorrows,
  highlightRequestId,
}: {
  defaults?: AgentDefault[] | undefined;
  accounts: ModelAccount[];
  orgId: string;
  orgName: string;
  isAdmin: boolean;
  usage: UsageReports;
  budgets: BudgetRead;
  now: number;
  emptyAction: ReactNode;
  teamSubscriptions?: LoadedTeamSubscriptions | undefined;
  creditBorrows?: LoadedCreditBorrows | undefined;
  highlightRequestId?: string | null | undefined;
}) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const hydrated = useHydrated();
  const shown = orderAccounts(accounts, now).filter(
    (account) =>
      (filter === "all" || accountsFor([account], filter as Harness).length > 0) &&
      `${account.name} ${KIND_INFO[account.kind].label}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <div className="space-y-[18px]">
      <IncomingCreditRequestsBanner
        orgId={orgId}
        borrowsState={creditBorrows}
        highlightRequestId={highlightRequestId}
        now={now}
      />
      <section
        aria-labelledby="launch-defaults"
        className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-[10px] border bg-card px-4 py-3 [&>div]:border-0 [&>div]:py-0 [&_p]:text-[13px]"
      >
        <h2 id="launch-defaults" className="sr-only">
          When you launch
        </h2>
        {HARNESS_ORDER.map((harness) => (
          <PersonalDefaultSentence
            key={harness}
            harness={harness}
            accounts={accounts}
            defaults={defaults}
            now={now}
            orgId={orgId}
            isAdmin={isAdmin}
            emptyAction={emptyAction}
          />
        ))}
      </section>
      <section aria-labelledby="all-accounts" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <fieldset aria-label="Filter accounts" className="inline-flex flex-wrap gap-0.5 rounded-lg bg-muted p-[3px]">
            {[{ key: "all", label: "All" }, ...HARNESS_ORDER.map((key) => ({ key, label: HARNESS_LABELS[key] }))].map(
              (item) => (
                <Button
                  key={item.key}
                  variant="ghost"
                  size="sm"
                  aria-pressed={filter === item.key}
                  onClick={() => setFilter(item.key)}
                  className={cn("h-7 gap-1.5 px-2.5 text-[13px]", filter === item.key && "bg-card shadow-xs")}
                >
                  {item.label}
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {
                      accounts.filter(
                        (account) => item.key === "all" || accountsFor([account], item.key as Harness).length > 0,
                      ).length
                    }
                  </span>
                </Button>
              ),
            )}
          </fieldset>
          <div className="ml-auto">
            <Input
              type="search"
              value={query}
              disabled={!hydrated}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search accounts"
              aria-label="Search accounts"
              className="h-[34px] w-[260px] max-w-full text-[13px]"
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={refreshing}
            onClick={() => startRefresh(() => router.refresh())}
            aria-label="Refresh accounts"
          >
            <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")} />
            <span className="text-xs text-muted-foreground">{refreshing ? "Refreshing…" : "Refresh accounts"}</span>
          </Button>
        </div>
        <h2 id="all-accounts" className="sr-only">
          Accounts
        </h2>
        {accounts.length ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,310px),1fr))] gap-3">
            {shown.length === 0 && (
              <p className="col-span-full rounded-[10px] border border-dashed p-12 text-center text-sm text-muted-foreground">
                Nothing matches
              </p>
            )}
            {shown.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                previousDefault={accounts.find(
                  (other) =>
                    other.id !== account.id &&
                    other.scope === account.scope &&
                    other.isDefault &&
                    accountsFor([other], KIND_INFO[account.kind].harness).length > 0,
                )}
                orgId={orgId}
                orgName={orgName}
                isAdmin={isAdmin}
                canManage={!account.borrowed && (account.scope === "user" || isAdmin)}
                usage={usage}
                budgets={budgets}
                now={now}
              />
            ))}
          </div>
        ) : (
          <Empty title="Connect what your agents run on" action={emptyAction}>
            A subscription you already pay for, an API key, or your own endpoint. One is enough to launch.
          </Empty>
        )}
      </section>
      <TeamSubscriptions orgId={orgId} teamState={teamSubscriptions} borrowsState={creditBorrows} now={now} />
    </div>
  );
}

/** These controls store personal per-agent choices, not the account-wide legacy default. */
function PersonalDefaultSentence({
  harness,
  accounts,
  defaults,
  now,
  orgId,
  isAdmin,
  emptyAction,
}: {
  harness: Harness;
  accounts: ModelAccount[];
  defaults: AgentDefault[] | undefined;
  now: number;
  orgId: string;
  isAdmin: boolean;
  emptyAction: ReactNode;
}) {
  const router = useRouter();
  const original = defaults?.find((row) => row.harness === harness) ?? { harness, credentialId: null, model: null };
  const [local, setLocal] = useState<AgentDefault | null>(null);
  const current = local ?? original;
  const [undo, setUndo] = useState<AgentDefault | null>(null);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = modelsPageDefault(accounts, harness, now, [current]);
  const account = resolved.state === "resolved" || resolved.state === "unusable" ? resolved.account : null;
  const model = account ? (current.model ?? modelsPageModel(account, harness)) : undefined;
  const catalogModel = MODEL_CATALOG[harness].models.find((entry) => entry.id === model);
  const modelLabel = catalogModel?.label ?? model;
  const id = useId();
  const save = async (next: AgentDefault, restoring = false) => {
    setPending(true);
    setError(null);
    const data = new FormData();
    data.set("org", orgId);
    data.set("harness", harness);
    data.set("credentialId", next.credentialId ?? "");
    data.set("model", next.model ?? "");
    try {
      const result = await setPersonalAgentDefault(null, data);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setUndo(restoring ? null : current);
      setLocal(next);
      setOpen(false);
      router.refresh();
    } catch {
      setError("The default could not be confirmed. Reload Models before trying again.");
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b py-4 last:border-0">
      <div className="min-w-0">
        <p className="flex flex-col gap-0.5 text-[13px]">
          <span className="text-xs text-muted-foreground">{HARNESS_LABELS[harness]}</span>
          {account ? (
            <button
              type="button"
              className={cn(
                "inline-flex min-h-8 max-w-full items-center gap-1.5 self-start rounded-[6px] border bg-background px-2.5 py-1 text-left text-[13px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
                !catalogModel && "font-mono",
              )}
              onClick={(event) => {
                opener.current = event.currentTarget;
                setOpen(true);
              }}
              aria-label={`Change default model for ${HARNESS_LABELS[harness]}`}
              aria-description={modelLabel}
            >
              <span className="min-w-0 wrap-anywhere">{modelLabel}</span>
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          ) : resolved.state === "missing" ? (
            "has an unavailable default account"
          ) : resolved.state === "ambiguous" ? (
            "needs a default account"
          ) : (
            "has no account yet"
          )}
        </p>
        {account && accountProblem(account, now) && (
          <p className="text-sm text-destructive">
            ● {account.name}: {accountProblem(account, now)}. Repair this account below before launching.
          </p>
        )}
        {resolved.state === "missing" && (
          <p className="text-sm text-destructive">
            ● Choose another account or clear your personal selection before launching.
          </p>
        )}
        {account && modelsPageStatus(account, now).label === "At its limit" && (
          <p className="text-sm text-warning">
            {account.runningAgents} of {account.maxAgents} agents running. New launches are refused until one finishes.
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {undo && (
          <Button variant="link" size="sm" disabled={pending} onClick={() => void save(undo, true)}>
            Undo default change
          </Button>
        )}
      </div>
      {account && accountProblem(account, now) && (account.scope === "user" || isAdmin) && (
        <Button
          size="sm"
          onClick={() => {
            const row = document.getElementById(`account-${account.id}`)?.closest("[data-account]");
            const summary = row?.querySelector<HTMLButtonElement>("button[aria-expanded]");
            if (summary?.getAttribute("aria-expanded") === "false") summary.click();
            requestAnimationFrame(() => {
              const repair = document
                .getElementById(`account-${account.id}-detail`)
                ?.querySelector<HTMLButtonElement>(
                  'button[aria-label^="Reconnect"], button[aria-label^="Replace key"]',
                );
              repair?.focus();
              repair?.click();
            });
          }}
        >
          {KIND_INFO[account.kind].billing === "subscription" && account.kind !== "zai" ? "Reconnect" : "Replace key"}
        </Button>
      )}
      {!account &&
        (resolved.state === "missing" || accountsFor(accounts, harness).length ? (
          <Button
            variant="outline"
            size="sm"
            onClick={(event) => {
              opener.current = event.currentTarget;
              setOpen(true);
            }}
          >
            Choose default
          </Button>
        ) : (
          emptyAction
        ))}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="sm:max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{HARNESS_LABELS[harness]} launch default</DialogTitle>
            <DialogDescription>
              Only your launches change. Other agents and default fallbacks stay unchanged.
            </DialogDescription>
          </DialogHeader>
          <form
            key={`${open}:${current.credentialId}:${current.model}`}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void save({
                harness,
                credentialId: String(data.get("credentialId") || "") || null,
                model: String(data.get("model") || "").trim() || null,
              });
            }}
          >
            <div className="space-y-2">
              <Label htmlFor={`${id}-account`}>Account</Label>
              <NativeSelect
                id={`${id}-account`}
                name="credentialId"
                defaultValue={current.credentialId ?? account?.id ?? ""}
              >
                <option value="">Use default fallback</option>
                {accountsFor(accounts, harness).map((choice) => (
                  <option key={choice.id} value={choice.id} disabled={!!accountProblem(choice, now)}>
                    {choice.name}
                    {accountProblem(choice, now) ? ` — ${accountProblem(choice, now)}` : ""}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${id}-model`}>Model ID</Label>
              <Input
                id={`${id}-model`}
                name="model"
                defaultValue={current.model ?? ""}
                placeholder="Use the agent's default model"
                maxLength={256}
              />
              <p className="text-xs text-muted-foreground">
                Use the exact catalog or endpoint model ID. Leave empty to use its default.
              </p>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() => void save({ harness, credentialId: null, model: null })}
              >
                Clear selection
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? "Saving…" : "Save default"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

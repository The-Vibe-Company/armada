"use client";

import type { BudgetScope } from "@armada/core/accounts";
import type { ApiBudgetSummary } from "@armada/core/contract";
import { Suspense, use, useEffect, useId, useState } from "react";
import { changeApiBudget } from "@/app/actions/api-budgets";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { useToast } from "@/components/ui/toast";
import { useMutationState } from "@/components/use-mutation-state";
import { usePreservedActionForm } from "@/components/use-preserved-action-form";
import { type BudgetRead, budgetStatus, nextReset } from "@/lib/api-budgets";

type Target = {
  gemini?: boolean;
  org: string;
  scope: BudgetScope;
  id: string;
  manage: boolean;
  now: number;
  budgets: BudgetRead;
};
const labels = { daily: "Daily", weekly: "Weekly", monthly: "Monthly", once: "Once", never: "Never" };

function timestamp(iso: string) {
  return `${iso
    .replace("T", " ")
    .replace(/(:00)?\.000Z$/, "")
    .replace(/Z$/, "")} UTC`;
}

export function ApiBudgetPanel(props: Target) {
  return (
    <section className="min-w-0 space-y-2 border-t pt-4 text-sm" aria-label="API spending limit">
      <h3 className="font-medium">API spending limit</h3>
      <Suspense fallback={<p role="status">Loading limit…</p>}>
        <BudgetDetails key={props.id} {...props} />
      </Suspense>
    </section>
  );
}

function BudgetDetails(props: Target) {
  const budgets = use(props.budgets);
  const [editing, setEditing] = useState(false);
  if (!budgets)
    return (
      <p role="status" className="text-sm text-warning">
        Limit unavailable. Refresh to check API spending.
      </p>
    );
  const budget = budgets[props.id];
  const warning = budget && budgetStatus(props.scope, budget, props.now);
  return (
    <>
      {budget ? (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <p className="tabular-nums [overflow-wrap:anywhere]">
              <strong>${budget.spentUsd}</strong> of ${budget.capUsd} estimated
            </p>
            <span className="text-xs text-muted-foreground">
              {budget.reset.frequency === "never" ? "No reset" : labels[budget.reset.frequency]}
            </span>
          </div>
          {budget.resetsAt && (
            <p className="text-xs text-muted-foreground">
              Next reset <time dateTime={budget.resetsAt}>{timestamp(budget.resetsAt)}</time>
            </p>
          )}
          {warning && (
            <p role="status" className="text-warning">
              {warning}
            </p>
          )}
          {budget.approximateTurns > 0 && (
            <p className="text-xs text-warning">Includes older usage that may overlap this period.</p>
          )}
        </>
      ) : (
        <p>No limit on this {props.scope}.</p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {props.scope === "template"
          ? "Counts all API keys across versions of this template."
          : props.gemini
            ? "Counts Gemini API key usage only. Google sign-in uses subscription quota."
            : "Counts API usage on this key across all templates and direct launches."}{" "}
        The first limit reached blocks new API work. Running work may exceed the limit.
      </p>
      {props.manage &&
        (editing ? (
          <BudgetForm target={props} budget={budget} onEditing={setEditing} />
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
            {budget ? "Edit limit" : "Set limit"}
          </Button>
        ))}
    </>
  );
}

function BudgetForm({
  target,
  budget,
  onEditing,
}: {
  target: Target;
  budget: ApiBudgetSummary | undefined;
  onEditing: (editing: boolean) => void;
}) {
  const id = useId();
  const preserve = usePreservedActionForm();
  const [frequency, setFrequency] = useState<ApiBudgetSummary["reset"]["frequency"]>(
    budget?.reset.frequency ?? "monthly",
  );
  const [anchor, setAnchor] = useState(() =>
    budget && budget.reset.frequency !== "never"
      ? budget.reset.anchor.slice(0, -1)
      : new Date(target.now).toISOString().slice(0, 8) + "01T00:00",
  );
  const [remove, setRemove] = useState(false);
  const [result, action, pending] = useMutationState(changeApiBudget);
  const toast = useToast();
  const reset = nextReset(frequency, anchor, target.now);
  useEffect(() => {
    if (result?.ok) {
      toast({ tone: "success", title: result.message });
      onEditing(false);
    }
  }, [result, toast, onEditing]);
  return (
    <form ref={preserve} action={action} className="space-y-3">
      <input type="hidden" name="scope" value={target.scope} />
      <input type="hidden" name="org" value={target.org} />
      <input type="hidden" name="id" value={target.id} />
      <input type="hidden" name="intent" value={remove ? "remove" : "save"} />
      <fieldset className="min-w-0 space-y-3" disabled={pending || remove} hidden={remove}>
        <div className="flex flex-wrap gap-3">
          <div className="min-w-0 flex-[1_1_8rem] space-y-1.5">
            <Label htmlFor={id}>Limit in USD</Label>
            <Input
              id={id}
              name="cap"
              inputMode="decimal"
              defaultValue={budget?.capUsd}
              required
              placeholder="1000"
              maxLength={34}
              aria-describedby={id + "-hint"}
            />
          </div>
          <div className="min-w-0 flex-[1_1_8rem] space-y-1.5">
            <Label htmlFor={id + "-frequency"}>Reset</Label>
            <NativeSelect
              id={id + "-frequency"}
              name="frequency"
              value={frequency}
              onChange={(e) => setFrequency(e.target.value as typeof frequency)}
            >
              {Object.entries(labels).map(([value, label]) => (
                <option value={value} key={value}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>
        <p className="text-xs text-muted-foreground" id={id + "-hint"}>
          Set 0 to block new API work. Changing a limit keeps recorded usage.
        </p>
        {frequency !== "never" && (
          <div className="space-y-1.5">
            <Label htmlFor={id + "-anchor"}>Reference date and time (UTC)</Label>
            <Input
              type="datetime-local"
              id={id + "-anchor"}
              name="anchor"
              value={anchor}
              required
              step="0.001"
              onChange={(e) => setAnchor(e.target.value)}
            />
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {frequency === "monthly" && "Shorter months use their last day. "}
              {frequency === "weekly" && "Repeats on the selected weekday. "}
              {frequency === "daily" && "Repeats at this time each day. "}
              {reset
                ? `Next reset ${timestamp(reset)}.`
                : reset === null
                  ? "One-time reset already passed."
                  : "Choose a valid UTC date."}
            </p>
          </div>
        )}
      </fieldset>
      {remove && <p>Remove the limit for this {target.scope}? Other limits still apply.</p>}
      {result && !result.ok && (
        <p role="alert" className="text-sm text-destructive">
          {result.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending} type="submit" variant={remove ? "destructive" : "default"}>
          {pending ? "Saving…" : remove ? "Confirm removal" : "Save limit"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={() => (remove ? setRemove(false) : onEditing(false))}
        >
          Cancel
        </Button>
        {budget && !remove && (
          <Button
            type="button"
            variant="ghost"
            className="text-destructive"
            disabled={pending}
            onClick={() => setRemove(true)}
          >
            Remove limit
          </Button>
        )}
      </div>
    </form>
  );
}

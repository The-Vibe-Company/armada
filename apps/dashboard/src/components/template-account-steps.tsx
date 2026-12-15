"use client";

import type { Harness } from "@armada/core";
import { HARNESS_CAPABILITIES } from "@armada/core/harnesses";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { ModelCatalog } from "@/components/model-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { accountLimitControls, accountProblem, accountsFor, type LaunchAccounts } from "@/lib/model-accounts";
import type { TemplateDefinition, TemplateScope } from "@/lib/templates";

type Steps = NonNullable<TemplateDefinition["accountSteps"]>;

function draft(key: number, step?: Steps[number]) {
  return {
    key,
    account: step ? `${step.credentialId}:${step.credentialVersion}` : "",
    model: step?.model ?? "",
    threshold: String(step?.thresholdPercent ?? 90),
  };
}

export function TemplateAccountSteps({
  accounts,
  harness,
  scope,
  model,
  catalog,
  initial,
}: {
  accounts: LaunchAccounts | undefined;
  harness: Harness;
  scope: TemplateScope;
  model: string;
  catalog: ModelCatalog;
  initial: Steps | undefined;
}) {
  const id = useId();
  const [rows, setRows] = useState(() => initial?.map((step, i) => draft(i, step)) ?? [draft(0)]);
  const serial = useRef(rows.length);
  const choices =
    accounts?.state === "ready"
      ? accountsFor(accounts.accounts, harness)
          .filter((a) => !a.borrowed && (scope === "personal" || a.scope === "org"))
          .map((a) => ({
            value: `${a.id}:${a.version}`,
            name: a.name,
            scope: a.scope,
            ...accountLimitControls(a),
            problem: accountProblem(a, accounts.now),
          }))
      : [];
  const steps = rows.map((row) => {
    const [credentialId, version] = row.account.split(":");
    const account = choices.find((a) => a.value === row.account);
    return {
      credentialId,
      credentialVersion: Number(version),
      ...(row.model.trim() && { model: row.model.trim() }),
      ...(account?.percent && { thresholdPercent: Number(row.threshold) }),
    };
  });

  function move(from: number, to: number) {
    const next = [...rows];
    next.splice(to, 0, ...next.splice(from, 1));
    setRows(next);
  }
  return (
    <div className="space-y-3">
      <input type="hidden" name="account_steps" value={JSON.stringify(steps)} />
      <p className="text-sm text-muted-foreground">
        At launch and before each new message, Armada picks the first available account from the top. A subscription
        becomes eligible again when usage resets. Work in progress finishes first.
      </p>
      {!HARNESS_CAPABILITIES[harness].resume && (
        <p role="status" className="text-sm text-warning">
          This agent cannot resume on a different account. If the selection changes, start a new sandbox.
        </p>
      )}
      {accounts?.state === "ready" && !choices.some((a) => !a.problem) && (
        <p role="status" className="text-sm text-warning">
          No eligible accounts. Connect a model account in Models or change the template’s visibility.
        </p>
      )}
      <datalist id={id}>
        {catalog[harness].models.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.label}
          </option>
        ))}
      </datalist>
      <ol className="divide-y rounded-lg border px-3" aria-label="Account order">
        {rows.map((row, i) => {
          const number = i + 1;
          const selected = choices.find((a) => a.value === row.account);
          const missing = row.account && !selected;
          const change = (patch: Partial<typeof row>) =>
            setRows(rows.map((r) => (r.key === row.key ? { ...r, ...patch } : r)));
          const field = `${id}-${row.key}`;
          return (
            <li className="space-y-2 py-3" key={row.key}>
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={field}>Step {number}</Label>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Move step ${number} up`}
                    disabled={i === 0}
                    onClick={() => move(i, i - 1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Move step ${number} down`}
                    disabled={number === rows.length}
                    onClick={() => move(i, i + 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove step ${number}`}
                    disabled={rows.length === 1}
                    onClick={() => setRows(rows.filter((r) => r.key !== row.key))}
                  >
                    <XIcon />
                  </Button>
                </div>
              </div>
              <NativeSelect
                id={field}
                required
                value={row.account}
                onChange={(e) => change({ account: e.target.value })}
              >
                <option value="" disabled>
                  Choose an account
                </option>
                {missing && (
                  <option value={row.account} disabled>
                    Account or version unavailable
                  </option>
                )}
                {choices.map((a) => (
                  <option key={a.value} value={a.value} disabled={!!a.problem}>
                    {a.name} · {a.scope === "org" ? "Organization" : "Personal"} ·{" "}
                    {a.usd ? (a.percent ? "Google or Gemini" : "API") : "Subscription"}
                    {a.problem && ` · ${a.problem}`}
                  </option>
                ))}
              </NativeSelect>
              {(missing || selected?.problem) && (
                <p className="text-xs text-warning">Choose an available account to publish this step.</p>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-0 flex-[2_1_10rem] space-y-1.5">
                  <Label htmlFor={`${field}-model`}>Model override</Label>
                  <Input
                    id={`${field}-model`}
                    value={row.model}
                    list={id}
                    placeholder={model || "Template model"}
                    maxLength={200}
                    onChange={(e) => change({ model: e.target.value })}
                  />
                </div>
                {selected?.percent && (
                  <div className="min-w-0 flex-[1_1_7rem] space-y-1.5">
                    <Label htmlFor={`${field}-limit`}>Skip at % used</Label>
                    <Input
                      id={`${field}-limit`}
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={100}
                      step="any"
                      required
                      value={row.threshold}
                      onChange={(e) => change({ threshold: e.target.value })}
                    />
                  </div>
                )}
              </div>
              {selected?.usd && (
                <p className="text-xs text-muted-foreground">
                  {selected.percent
                    ? "The percentage applies to Google sign-in. Gemini keys use the USD limits."
                    : "Either the account or template USD limit can block this step."}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={rows.length >= 32 || !choices.length}
        onClick={() => setRows([...rows, draft(serial.current++)])}
      >
        <PlusIcon /> Add step
      </Button>
    </div>
  );
}

export function AccountOrder({
  definition,
  accounts,
}: {
  definition: TemplateDefinition;
  accounts: LaunchAccounts | undefined;
}) {
  return (
    <ol aria-label="Account order" className="list-decimal space-y-1 pl-4 text-sm">
      {definition.accountSteps?.map((step) => {
        const account =
          accounts?.state === "ready" &&
          accounts.accounts.find((a) => a.id === step.credentialId && a.version === step.credentialVersion);
        const model = step.model ?? definition.model;
        const limits = account && accountLimitControls(account);
        return (
          <li className="break-words" key={`${step.credentialId}:${model}`}>
            {account ? account.name : "Unavailable account"} · {model}
            {limits &&
              limits.percent &&
              ` · ${limits.usd ? "Google, skip" : "Skip"} at ${step.thresholdPercent ?? 90}% used`}
            {limits && limits.usd && (limits.percent ? " · Gemini API" : " · API")}
          </li>
        );
      })}
    </ol>
  );
}

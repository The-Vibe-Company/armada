"use client";

import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import type { Facet, FacetOption, SandboxFilters } from "@/lib/sandbox-filters";
import { cn } from "@/lib/utils";

type Props = {
  facetsOrder: readonly Facet[];
  labels: Record<Facet, string>;
  current: SandboxFilters;
  options: Record<Facet, FacetOption[]>;
  deletedCount: number;
  deletedOn: boolean;
  showScopeToggle: boolean;
  onToggleFacet: (key: Facet, value: string) => void;
};

const checkBox = (checked: boolean) => (
  <span
    aria-hidden="true"
    className={cn(
      "flex size-4 shrink-0 items-center justify-center rounded-sm border",
      checked && "border-foreground bg-foreground text-background",
    )}
  >
    {checked && <CheckIcon className="size-3" />}
  </span>
);

export function SandboxFilterMenu(props: Props) {
  const { facetsOrder, labels, current, options, deletedCount, deletedOn, showScopeToggle, onToggleFacet } = props;
  const [facet, setFacet] = useState<Facet | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const showOpt = (k: Facet, v: string) =>
    !(k === "status" && v === "deleted") && !(k === "owner" && showScopeToggle && v === "me");
  const needle = filterQuery.trim().toLocaleLowerCase();
  const match = (o: FacetOption) =>
    !needle || o.label.toLocaleLowerCase().includes(needle) || o.value.toLocaleLowerCase().includes(needle);
  const groups = facet
    ? [
        {
          key: facet,
          heading: facet === "owner" ? "Everyone in this organization" : labels[facet],
          items: options[facet].filter((o) => showOpt(facet, o.value) && match(o)),
        },
      ]
    : needle
      ? facetsOrder
          .map((k) => ({
            key: k,
            heading: labels[k],
            items: options[k].filter(
              (o) => showOpt(k, o.value) && (labels[k].toLocaleLowerCase().includes(needle) || match(o)),
            ),
          }))
          .filter((g) => g.items.length > 0)
      : [];
  const showDeletedSearch = !facet && Boolean(needle) && "deleted sandboxes".includes(needle);
  const deletedItem = (
    <CommandItem
      value="Deleted sandboxes"
      onSelect={() => onToggleFacet("status", "deleted")}
      className="cursor-pointer"
    >
      {checkBox(deletedOn)}
      <Trash2Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">Deleted sandboxes</span>
      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">({deletedCount})</span>
    </CommandItem>
  );
  const reset = () => {
    setFacet(null);
    setFilterQuery("");
  };

  return (
    <Command label="Filter sandboxes" shouldFilter={false}>
      {facet && (
        <div className="flex items-center gap-1 border-b px-2 py-1.5">
          <button
            type="button"
            onClick={reset}
            className="inline-flex items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs font-medium text-muted-foreground outline-none fine-hover:bg-accent fine-hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
            Back
          </button>
          <span className="ml-auto pr-1 text-xs font-medium text-foreground">{labels[facet]}</span>
        </div>
      )}
      <CommandInput
        autoFocus
        placeholder={facet ? `Find ${labels[facet].toLowerCase()}…` : "Filter by facet or value…"}
        value={filterQuery}
        onValueChange={setFilterQuery}
        onKeyDown={(e) => {
          if (e.key === "Backspace" && !filterQuery && facet) {
            e.preventDefault();
            setFacet(null);
          }
        }}
        className="h-9"
      />
      <CommandList>
        {facet || needle ? (
          groups.some((g) => g.items.length > 0) || showDeletedSearch ? (
            <>
              {groups.map(({ key, heading, items }) =>
                items.length ? (
                  <CommandGroup key={key} heading={heading}>
                    {items.map((opt) => {
                      const checked = current[key].includes(opt.value);
                      return (
                        <CommandItem
                          key={`${key}:${opt.value}`}
                          value={`${key}:${opt.value} ${opt.label}`}
                          onSelect={() => onToggleFacet(key, opt.value)}
                          className="cursor-pointer"
                        >
                          {checkBox(checked)}
                          <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                          <span className="sr-only">{checked ? "Filter applied" : "Filter not applied"}</span>
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{opt.count}</span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null,
              )}
              {showDeletedSearch && <CommandGroup heading="Archive">{deletedItem}</CommandGroup>}
            </>
          ) : (
            <CommandEmpty>No options found.</CommandEmpty>
          )
        ) : (
          <>
            <CommandGroup>
              {facetsOrder.map((k) => {
                const n = current[k].filter((v) => showOpt(k, v)).length;
                return (
                  <CommandItem
                    key={k}
                    value={labels[k]}
                    onSelect={() => {
                      setFacet(k);
                      setFilterQuery("");
                    }}
                    className="cursor-pointer justify-between"
                  >
                    <span>{labels[k]}</span>
                    <span className="flex items-center gap-1.5">
                      {n > 0 && (
                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-secondary px-1 font-mono text-[11px] tabular-nums">
                          {n}
                        </span>
                      )}
                      <ChevronRightIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    </span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
            <hr className="my-1 border-0 border-t border-border" />
            <CommandGroup>{deletedItem}</CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  );
}

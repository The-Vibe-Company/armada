"use client";

import { type Harness, MODEL_CATALOG } from "@armada/core";
import { RocketIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { launchOnDockerHost, readDockerLaunchBindings } from "@/app/actions/docker-hosts";
import { ActionForm } from "@/components/action-form";
import { GitHubRepoPickerContent } from "@/components/github-repo-picker";
import { ComposerLocation, ComposerStop, DockerLimits, LaunchChip, LaunchComposer } from "@/components/launch-composer";
import { type LaunchConnections, LaunchStart } from "@/components/launch-dialog";
import { LaunchRepositoryContext } from "@/components/launch-repositories";
import { LaunchAccountNotice, LaunchSentence } from "@/components/launch-sentence";
import { LaunchDialogContent } from "@/components/launch-surface";
import { LaunchTools, useLaunchAccess } from "@/components/launch-tools";
import { SkillPicker } from "@/components/skill-picker";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ActionResult } from "@/lib/action";
import { CONNECTION_CHOICE_FIELD } from "@/lib/connections";
import {
  createDockerLaunchKey,
  dockerLaunchKeyStorage,
  isDockerLaunchKey,
  PREVIOUS_DOCKER_LAUNCH,
  preferredHarness,
  UNKNOWN_DOCKER_LAUNCH,
} from "@/lib/docker-launch";
import { repoKey } from "@/lib/github-repos";
import { listGitHubRepos } from "@/lib/github-repos-action";
import { launchHoldIds } from "@/lib/launch-composer";
import { LAUNCH_KEY_FIELD, type LaunchKey, launchKeyFor } from "@/lib/launch-key";
import { initialLaunchSelection, type LaunchStartTarget } from "@/lib/launch-picker";
import {
  accountLowQuotaWindow,
  accountProblem,
  accountsFor,
  compactResetTime,
  type LaunchAccounts,
} from "@/lib/model-accounts";

/**
 * Launch a sandbox on one Docker host (#1380): an agent the server runs on Docker, from Armada's image, which the person never chooses (#1507,
 * #1528), with a model account and an optional task. A Docker host has no environment (golden) yet, so this launch starts from the host, not from an
 * environment. What Docker cannot do yet is listed with the server's own reasons. A successful launch navigates to
 * the new sandbox.
 */
export function DockerLaunchDialog({
  orgId,
  hostId,
  hostName,
  accounts,
  unavailable,
  harnesses,
  initialHarness,
}: {
  orgId: string;
  hostId: string;
  hostName: string;
  accounts: LaunchAccounts;
  unavailable: { name: string; reason: string }[];
  /** The agents the server launches on Docker; at least one (the launch is blocked otherwise). */
  harnesses: Harness[];
  initialHarness: Harness;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" data-docker-launch={hostId}>
          <RocketIcon /> Launch on this host
        </Button>
      </DialogTrigger>
      <LaunchDialogContent>
        <LaunchStart
          orgId={orgId}
          hostId={hostId}
          hostName={hostName}
          accounts={accounts}
          unavailable={unavailable}
          harnesses={harnesses}
          initialHarness={initialHarness}
        />
      </LaunchDialogContent>
    </Dialog>
  );
}

export function DockerLaunchForm({
  connections,
  orgId,
  hostId,
  hostName,
  accounts,
  unavailable,
  dockerLimits,
  harnesses,
  initialHarness,
  starts,
  selectedStart,
  onStart,
  idleDelaySeconds,
  task,
  onTask,
  launchBlockedReason,
  loadingError,
  templateChooser,
}: {
  connections: LaunchConnections;
  orgId: string;
  hostId: string;
  hostName: string;
  accounts: LaunchAccounts;
  unavailable?: readonly { name: string; reason: string }[] | undefined;
  dockerLimits?: ReactNode;
  harnesses: Harness[];
  initialHarness: Harness;
  starts?: readonly LaunchStartTarget[];
  selectedStart?: string;
  onStart?: (id: string) => void;
  idleDelaySeconds?: number | undefined;
  launchBlockedReason?: string | undefined;
  loadingError?: string;
  templateChooser?: ReactNode;
  task?: string;
  onTask?: (value: string) => void;
}) {
  const id = useId();
  const access = useLaunchAccess(connections);
  const [skills, setSkills] = useState<string[]>([]);
  const hasUsableAccount = (agent: Harness) =>
    accounts.state === "ready" &&
    accountsFor(accounts.accounts, agent).some((account) => accountProblem(account, accounts.now) === null);
  const [chosenHarness, setHarness] = useState<Harness>(() =>
    preferredHarness(harnesses, initialHarness, hasUsableAccount),
  );
  // A refresh can take the chosen agent off the server's list: the dialog then shows, and launches, an offered one.
  const harness = harnesses.includes(chosenHarness)
    ? chosenHarness
    : preferredHarness(harnesses, initialHarness, hasUsableAccount);
  const root = useRef<HTMLDivElement>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [localTask, setLocalTask] = useState("");
  const storage = dockerLaunchKeyStorage(hostId);
  const router = useRouter();
  const [credential, setCredential] = useState(
    () => initialLaunchSelection(accounts, MODEL_CATALOG, harness).credentialId,
  );
  if (harness !== chosenHarness) {
    setHarness(harness);
    setCredential(initialLaunchSelection(accounts, MODEL_CATALOG, harness).credentialId);
  }
  const [blocked, setBlocked] = useState(false);
  const [forceLaunch, setForceLaunch] = useState(false);
  const [forceSelection, setForceSelection] = useState(`${harness}:${credential}`);
  const currentSelection = `${harness}:${credential}`;
  if (forceSelection !== currentSelection) {
    setForceSelection(currentSelection);
    if (forceLaunch) setForceLaunch(false);
  }
  const selectedAccount =
    accounts.state === "ready"
      ? accountsFor(accounts.accounts, harness).find((account) => account.id === credential)
      : undefined;
  const lowQuotaWindow =
    accounts.state === "ready" && selectedAccount && accountProblem(selectedAccount, accounts.now) === null
      ? accountLowQuotaWindow(selectedAccount, accounts.now)
      : null;
  const lowQuotaReset =
    lowQuotaWindow && accounts.state === "ready" ? compactResetTime(lowQuotaWindow.resetsAt, accounts.now) : null;
  const lowQuotaAlertId = `${id}-low-quota`;
  const usable = hasUsableAccount(harness) && !blocked;

  useEffect(() => {
    const node = root.current;
    if (!node) return;
    // A refused launch keeps what was typed, so the person fixes the cause and launches again.
    const keep = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    // The request key is the server's `idempotencyKey`. It is reused only after a launch with no definite answer, only
    // with the same choices and within KEY_TTL_MS, even if the dialog was closed in between: the server then
    // reconciles it instead of starting a second sandbox. A refusal makes the next launch a new request.
    const keyed = (event: Event) => {
      if (!(event instanceof FormDataEvent)) return;
      const previous = readKey(storage);
      const key = launchKeyFor(previous, event.formData.entries(), createDockerLaunchKey);
      // Kept from now until a definite answer: a reload, a lost connection or a closed tab mid-launch keeps it too.
      if (key !== previous || isDockerLaunchKey(key.key)) writeKey(storage, key);
      event.formData.set(LAUNCH_KEY_FIELD, key.key);
    };
    node.addEventListener("reset", keep, true);
    node.addEventListener("formdata", keyed, true);
    return () => {
      node.removeEventListener("reset", keep, true);
      node.removeEventListener("formdata", keyed, true);
    };
  }, [storage]);

  const launch = useCallback(
    async (previous: ActionResult | null, data: FormData) => {
      // A thrown call (connection lost) is no answer: the stored key stays for the retry.
      const result = await launchOnDockerHost(previous, data);
      // A definite answer: the next launch is a new request.
      if (result.ok || (result.error !== UNKNOWN_DOCKER_LAUNCH && result.error !== PREVIOUS_DOCKER_LAUNCH))
        writeKey(storage, null);
      if (result.ok && result.sandboxId) router.push(`/sandboxes/${result.sandboxId}`);
      return result;
    },
    [storage, router],
  );

  const holds = [
    ...launchHoldIds(id, {
      source: Boolean(launchBlockedReason),
      account: !usable || accounts.state === "unavailable",
      tools: access.held,
    }),
    ...(lowQuotaWindow && !forceLaunch ? [lowQuotaAlertId] : []),
  ];
  const content = (
    <div ref={root}>
      <ActionForm
        action={launch}
        focusError
        renderContent={(result) => (
          <>
            <input type="hidden" name="org" value={orgId} />
            <input type="hidden" name="hostId" value={hostId} />
            <input type="hidden" name={CONNECTION_CHOICE_FIELD} value={access.explicit ? "explicit" : "defaults"} />
            {lowQuotaWindow && forceLaunch && <input type="hidden" name="force" value="on" />}
            <LaunchComposer
              id={id}
              headline={`What should we build on ${hostName}?`}
              subline="Environment: Base Armada image (fetched by your host the first time)"
              loadingError={loadingError}
              docker
              dockerHost
              task={task ?? localTask}
              onTask={onTask ?? setLocalTask}
              holds={holds}
              chooser={templateChooser}
              tools={<LaunchTools access={access} idPrefix={id} />}
              skills={
                <LaunchChip title="Skills" label={`Skills · ${skills.length}`}>
                  <SkillPicker inline orgId={orgId} value={skills} onChange={setSkills} />
                </LaunchChip>
              }
              agent={
                <LaunchSentence
                  harness={harness}
                  onHarness={setHarness}
                  account={credential}
                  onAccount={setCredential}
                  onBlocked={setBlocked}
                  accounts={accounts}
                  catalog={MODEL_CATALOG}
                  boatOpenCodeDisabled={false}
                  allowedHarnesses={harnesses}
                  open={modelOpen}
                  onOpenChange={setModelOpen}
                />
              }
              alerts={
                <>
                  {launchBlockedReason && (
                    <p id={`${id}-source-blocked`} role="alert" tabIndex={-1} className="text-sm text-warning">
                      {launchBlockedReason}
                    </p>
                  )}
                  <LaunchAccountNotice
                    idPrefix={id}
                    harness={harness}
                    account={credential}
                    accounts={accounts}
                    requireNamedAccount
                    onPick={() => setModelOpen(true)}
                  />
                  {lowQuotaWindow && selectedAccount && (
                    <div id={lowQuotaAlertId} role="alert" tabIndex={-1} className="space-y-2 border-warning text-sm">
                      <p className="text-warning">
                        {selectedAccount.name} has {lowQuotaWindow.leftPercent}% quota remaining on{" "}
                        {lowQuotaWindow.label}
                        {lowQuotaReset ? ` (${lowQuotaReset})` : ""}. New launches are paused at or below 10% so running
                        sandboxes can finish cleanly.
                      </p>
                      <Label className="flex min-h-9 cursor-pointer items-center gap-2 font-normal text-foreground">
                        <Checkbox
                          checked={forceLaunch}
                          onCheckedChange={(checked) => setForceLaunch(checked === true)}
                        />
                        Force launch anyway (override 10% quota reserve)
                      </Label>
                    </div>
                  )}
                  {access.alerts(() => {}, id)}
                  {result}
                </>
              }
              location={
                <>
                  <ComposerLocation
                    name={hostName}
                    starts={starts}
                    selectedStart={selectedStart}
                    onStart={onStart}
                    folder={false}
                    repositories={[]}
                    project=""
                    onProject={() => {}}
                  />
                  <DockerRepositories />
                </>
              }
              options={
                <>
                  <DockerEnvironment key={orgId} orgId={orgId} />
                  <ComposerStop provider="docker" idleDelaySeconds={idleDelaySeconds} />
                  <DockerLimits unavailable={unavailable} details={dockerLimits} />
                </>
              }
            />
            {skills.map((exact) => (
              <input key={exact} type="hidden" name="skills" value={exact} />
            ))}
            {access.inputs}
          </>
        )}
      />
    </div>
  );
  return <LaunchRepositoryContext.Provider value={null}>{content}</LaunchRepositoryContext.Provider>;
}

function DockerRepositories() {
  const [open, setOpen] = useState(false);
  const [repos, setRepos] = useState<{ name: string; branch: string }[]>([]);
  const defaultBranches = useRef(new Map<string, string>());
  const load = useCallback(async (input?: Parameters<typeof listGitHubRepos>[0]) => {
    const result = await listGitHubRepos(input);
    if (result.ok) {
      for (const repo of result.data.repositories)
        defaultBranches.current.set(repoKey(repo.fullName), repo.defaultBranch);
    }
    return result;
  }, []);
  function toggle(repository: string) {
    const name = repoKey(repository);
    setRepos(
      repos.some((repo) => repo.name === name)
        ? repos.filter((repo) => repo.name !== name)
        : [...repos, { name, branch: defaultBranches.current.get(name) ?? "" }],
    );
  }
  return (
    <>
      <LaunchChip title="Repositories" label={`Repositories · ${repos.length}`} open={open} onOpenChange={setOpen}>
        <div className="space-y-2">
          {repos.map(({ name, branch }) => (
            <div key={name} className="space-y-1 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="break-all font-mono text-xs">{name}</span>
                <Button
                  type="button"
                  aria-label={`Remove ${name}`}
                  variant="ghost"
                  size="sm"
                  onClick={() => toggle(name)}
                >
                  Remove
                </Button>
              </div>
              <Input
                aria-label={`Branch for ${name}`}
                placeholder="main"
                value={branch}
                onChange={(event) =>
                  setRepos(repos.map((repo) => (repo.name === name ? { name, branch: event.target.value } : repo)))
                }
              />
            </div>
          ))}
          <GitHubRepoPickerContent
            open={open}
            selected={repos.map(({ name }) => name)}
            maxSelected={16}
            loader={load}
            onSelect={toggle}
            onDone={() => setOpen(false)}
          />
        </div>
      </LaunchChip>
      {repos.map(({ name, branch }) => (
        <input key={name} type="hidden" name="repos" value={`${name}@${branch.trim() || "main"}`} />
      ))}
    </>
  );
}

type DockerLaunchBindings = Awaited<ReturnType<typeof readDockerLaunchBindings>>;
type DockerLaunchBinding = NonNullable<DockerLaunchBindings>[number];

function DockerEnvironment({ orgId }: { orgId: string }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<DockerLaunchBindings | undefined>();
  const [selected, setSelected] = useState<DockerLaunchBinding[]>([]);
  const loading = useRef(false);
  function load(refresh = false) {
    if (loading.current) return;
    loading.current = true;
    if (refresh) setSelected([]);
    setOptions(undefined);
    void readDockerLaunchBindings(orgId)
      .then(setOptions, () => setOptions(null))
      .finally(() => {
        loading.current = false;
      });
  }
  return (
    <>
      <LaunchChip
        title="Variables and secrets"
        label={`Variables and secrets · ${selected.length}`}
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next && options === undefined) load();
        }}
      >
        {options === undefined ? (
          <p role="status" className="p-2 text-sm">
            Loading variables and secrets…
          </p>
        ) : options === null ? (
          <div className="space-y-2 p-2 text-sm">
            <p role="status">Variables and secrets could not be loaded.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => load(selected.length > 0)}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="max-h-60 space-y-3 overflow-y-auto p-2">
            <Button type="button" variant="outline" size="sm" onClick={() => load(true)}>
              {selected.length ? "Refresh and clear selections" : "Refresh"}
            </Button>
            {options.length === 0 && <p className="text-sm">Add variables or secrets on the Variables page.</p>}
            {(["variable", "secret"] as const).map((kind) => (
              <fieldset key={kind} className="space-y-2">
                <legend className="text-sm font-medium">{kind === "variable" ? "Variables" : "Secrets"}</legend>
                {options
                  .filter((item) => item.kind === kind)
                  .map((item) => {
                    const checked = selected.some(({ id }) => id === item.id);
                    return (
                      <Label key={item.id} className="flex items-center gap-2 text-sm font-normal">
                        <Checkbox
                          checked={checked}
                          disabled={
                            !checked && (selected.length >= 64 || selected.some(({ name }) => name === item.name))
                          }
                          onCheckedChange={(on) =>
                            setSelected((current) =>
                              on === true ? [...current, item] : current.filter(({ id }) => id !== item.id),
                            )
                          }
                        />
                        <span className="break-all font-mono">{item.name}</span>
                        <span className="text-muted-foreground">{item.scope === "org" ? "Org" : "Personal"}</span>
                      </Label>
                    );
                  })}
              </fieldset>
            ))}
          </div>
        )}
      </LaunchChip>
      {selected
        .toSorted((a, b) => a.id.localeCompare(b.id))
        .map(({ id, kind, name, version }) => (
          <input
            key={id}
            type="hidden"
            name={kind === "variable" ? "variables" : "secrets"}
            value={JSON.stringify(
              kind === "variable" ? { key: name, variableId: id, version } : { key: name, secretId: id, version },
            )}
          />
        ))}
    </>
  );
}

/** Longer than a launch's own deadline; after it, the same choices start a new sandbox. */
const KEY_TTL_MS = 15 * 60_000;

function readKey(name: string): LaunchKey | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(name) ?? "null");
    if (
      typeof value === "object" &&
      value !== null &&
      "key" in value &&
      "fingerprint" in value &&
      "at" in value &&
      typeof value.key === "string" &&
      typeof value.fingerprint === "string" &&
      typeof value.at === "number" &&
      Date.now() - value.at < KEY_TTL_MS
    )
      return { key: value.key, fingerprint: value.fingerprint };
  } catch {
    // Storage refused or unreadable: the launch is a new request.
  }
  return null;
}

function writeKey(name: string, key: LaunchKey | null): void {
  try {
    if (key) sessionStorage.setItem(name, JSON.stringify({ ...key, at: Date.now() }));
    else sessionStorage.removeItem(name);
  } catch {
    // Storage refused: a later retry is a new request, as without this dialog's memory.
  }
}

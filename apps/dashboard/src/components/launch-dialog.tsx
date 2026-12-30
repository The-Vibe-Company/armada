"use client";

import type { Harness, MachineSizePolicy, SandboxPlacementProviderId } from "@armada/core";
import { HARNESSES, isSandboxProvider, MODEL_CATALOG, SANDBOX_PLACEMENT_LABELS as PROVIDER_LABELS } from "@armada/core";
import { runtimeHarnessSupported } from "@armada/core/harnesses";
import { capabilities, openCodeRequiresRuntimeDiscovery } from "@armada/core/machine-capabilities";
import { RocketIcon } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { launchFromDockerSnapshot } from "@/app/actions/docker-snapshots";
import { launchFromGolden, readLaunchDialogOptions } from "@/app/actions/sandboxes";
import { ActionForm } from "@/components/action-form";
import {
  ComposerLocation,
  ComposerStop,
  DockerLimitList,
  DockerLimits,
  LaunchChip,
  LaunchComposer,
} from "@/components/launch-composer";
import { LaunchDialogContent, LaunchDialogHeader } from "@/components/launch-dialog-shell";
import { LaunchRepositoryContext, RepositoryPicker, WithoutRepository } from "@/components/launch-repositories";
import { LaunchAccountNotice, LaunchSentence } from "@/components/launch-sentence";
import { LaunchTools, useLaunchAccess } from "@/components/launch-tools";
import { MachineSizeField } from "@/components/machine-size-field";
import type { ModelCatalog } from "@/components/model-fields";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { CONNECTION_CHOICE_FIELD, type McpConnection } from "@/lib/connections";
import { createDockerLaunchKey } from "@/lib/docker-launch";
import { DOCKER_HOST_LABEL, dockerHostGroup, sandboxProviderLabel } from "@/lib/labels";
import { composerChips, launchHoldIds, MISSING_LAUNCH_START } from "@/lib/launch-composer";
import { LAUNCH_KEY_FIELD, type LaunchKey, launchKeyFor, snapshotSubmission } from "@/lib/launch-key";
import { initialLaunchSelection, type LaunchStartTarget, launchHarnessForSource } from "@/lib/launch-picker";
import {
  embeddedSnapshotParams,
  launchRepositoryChoices,
  launchRepositoryFolder,
  launchRepositoryStarts,
  launchRepositoryTemplates,
} from "@/lib/launch-repositories";
import { policyHasDefaults } from "@/lib/machine-size";
import {
  accountLowQuotaWindow,
  accountProblem,
  accountsFor,
  compactResetTime,
  type LaunchAccounts,
} from "@/lib/model-accounts";
import { templatePlacementId } from "@/lib/template-fields";
import type { TemplateLaunchTarget } from "@/lib/template-launch";

function LaunchFormLoading() {
  return <LaunchDialogHeader title="Launch a sandbox" description="Loading launch options…" />;
}

const DockerLaunchForm = dynamic(
  () => import("@/components/docker-launch-form").then((module) => module.DockerLaunchForm),
  { ssr: false, loading: LaunchFormLoading },
);

const LaunchSnapshotBuild = dynamic(
  () => import("@/components/launch-snapshot-build").then((module) => module.LaunchSnapshotBuild),
  { ssr: false },
);

const TemplateLaunchForm = dynamic(
  () => import("@/components/template-forms").then((module) => module.TemplateLaunchForm),
  { ssr: false, loading: LaunchFormLoading },
);

const SkillPicker = dynamic(() => import("@/components/skill-picker").then((module) => module.SkillPicker), {
  ssr: false,
});

/** The selected org's connections for the launch dialog, or why they are not listed. */
export type LaunchConnections = { connections: McpConnection[] } | { unavailable: string };

/**
 * The golden's machine size policy (`@armada/core` contract version 1), `null` when none is set. Absent while the
 * server cannot take a size for this launch: the dialog then shows no size and launches as before.
 */
type LaunchSizing = { policy: MachineSizePolicy | null };

export type LaunchProps = {
  golden: string;
  provider: SandboxPlacementProviderId;
  snapshotId?: string;
  hostName?: string;
  unavailable?: readonly { name: string; reason: string }[] | undefined;
  dockerLimits?: ReactNode;
  harnesses?: readonly Harness[] | undefined;
  boatOpenCodeAvailable?: boolean;
  orgId: string;
  catalog: ModelCatalog;
  connections: LaunchConnections;
  /** The model accounts the viewer may launch with, or why none are listed. */
  accounts: LaunchAccounts;
  /** The golden config's `repos[].dir`, in order. */
  repositories: readonly string[];
  repositoryFolder?: string | undefined;
  useDefaultFolder?: boolean;
  snapshotRepositories?: LaunchStartTarget["repositories"] | undefined;
  sizing?: LaunchSizing;
  /** The templates that start from this environment: choosing one preselects everything but the run (#949). */
  templates?: readonly TemplateLaunchTarget[];
  starts?: readonly LaunchStartTarget[];
  selectedStart?: string;
  onStart?: (id: string) => void;
  idleDelaySeconds?: number | undefined;
  templateChooser?: ReactNode;
  launchBlockedReason?: string | undefined;
  loadingError?: string;
  task?: string;
  onTask?: (value: string) => void;
};

/**
 * Launches an agent from a golden. The task comes first, then the agent and, for a golden with several
 * repositories, the project. Account and model choices stay visible; optional skills and infrastructure overrides
 * stay in Advanced. Who may open the sandbox is not a choice: its owner and the org's
 * admins (#680).
 */
export function LaunchDialog(props: LaunchProps) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" aria-label={`Launch from ${props.golden} on ${PROVIDER_LABELS[props.provider]}`}>
          <RocketIcon /> Launch
        </Button>
      </DialogTrigger>
      <LaunchDialogContent>{open && <LaunchStart {...props} />}</LaunchDialogContent>
    </Dialog>
  );
}

/**
 * With templates for this environment, the dialog starts with a choice: everything chosen here, or a template's
 * preset (its agent, model, tools and variables), where only the task and the run remain to choose.
 */
type HostLaunchStart = {
  orgId: string;
  hostId: string;
  hostName: string;
  accounts: LaunchAccounts;
  unavailable?: readonly { name: string; reason: string }[] | undefined;
  dockerLimits?: ReactNode;
  harnesses: Harness[];
  initialHarness: Harness;
  launchBlockedReason?: string | undefined;
};

/** Start with the same discovered source when entering from Sandboxes or removing a direct template. */
export function DiscoveredLaunchStart({
  target,
  options,
  dockerLimits,
  initialTask,
  initialTemplate,
}: {
  target: LaunchStartTarget;
  options: Awaited<ReturnType<typeof readLaunchDialogOptions>>;
  dockerLimits?: ReactNode;
  initialTask?: string | undefined;
  initialTemplate?: TemplateLaunchTarget | undefined;
}) {
  const common = {
    initialOptions: options,
    initialTargetId: target.id,
    orgId: options.orgId,
    accounts: options.accounts,
    dockerLimits: dockerLimits ?? <DockerLimitList unavailable={options.dockerLimits} />,
    initialTask,
    initialTemplate,
    launchBlockedReason: target.reason,
  };
  return target.hostId ? (
    <LaunchStart
      {...common}
      hostId={target.hostId}
      hostName={target.hostName ?? DOCKER_HOST_LABEL}
      harnesses={target.harnesses ?? []}
      initialHarness={target.initialHarness ?? "codex"}
    />
  ) : (
    <LaunchStart
      {...common}
      golden={target.golden}
      provider={target.provider}
      harnesses={target.harnesses}
      {...(target.snapshotId ? { snapshotId: target.snapshotId } : {})}
      {...(target.hostName ? { hostName: target.hostName } : {})}
      repositories={target.repositories.map((repo) => repo.dir)}
      snapshotRepositories={target.repositories}
      {...(target.sizing ? { sizing: target.sizing } : {})}
      catalog={options.catalog}
      connections={options.connections}
      boatOpenCodeAvailable={options.boatOpenCodeAvailable}
    />
  );
}

function observeFocus(root: HTMLElement | null, apply: () => boolean) {
  if (!root || apply()) return;
  const observer = new MutationObserver(() => {
    if (apply()) observer.disconnect();
  });
  observer.observe(root, { childList: true, subtree: true });
  return () => observer.disconnect();
}

export function LaunchStart(
  props: (LaunchProps | HostLaunchStart) & {
    initialOptions?: Awaited<ReturnType<typeof readLaunchDialogOptions>>;
    initialTargetId?: string;
    initialTask?: string | undefined;
    initialTemplate?: TemplateLaunchTarget | undefined;
    autoFocusTask?: boolean | undefined;
  },
) {
  const [options, setOptions] = useState<Awaited<ReturnType<typeof readLaunchDialogOptions>> | null>(
    () => props.initialOptions ?? null,
  );
  const optionsRevision = useRef(0);
  const [loadingError, setLoadingError] = useState("");
  const host = "hostId" in props;
  const group = host ? dockerHostGroup(props.hostName) : sandboxProviderLabel(props.provider);
  const fallback: LaunchStartTarget = host
    ? {
        id: props.initialTargetId ?? `host:${props.hostId}`,
        label: `Base Armada image · ${props.hostName}`,
        group,
        hostName: props.hostName,
        golden: "",
        provider: "docker",
        hostId: props.hostId,
        repositories: [],
        harnesses: props.harnesses,
        initialHarness: props.initialHarness,
        ...(props.launchBlockedReason ? { reason: props.launchBlockedReason } : {}),
      }
    : {
        id:
          props.initialTargetId ??
          (props.snapshotId ? `snapshot:${props.snapshotId}` : `${props.provider}:${props.golden}`),
        label: `${props.golden} · ${group}`,
        group,
        golden: props.golden,
        provider: props.provider,
        repositories: props.snapshotRepositories ?? [],
        ...(props.launchBlockedReason ? { reason: props.launchBlockedReason } : {}),
        ...(props.snapshotId ? { snapshotId: props.snapshotId } : {}),
        ...(props.hostName ? { hostName: props.hostName } : {}),
        ...(props.harnesses ? { harnesses: [...props.harnesses] } : {}),
        ...(props.sizing ? { sizing: props.sizing } : {}),
      };
  const fallbackId = fallback.id;
  const [selected, setSelected] = useState(fallbackId);
  const snapshotKey = useRef<LaunchKey | null>(null);
  const [formKey, setFormKey] = useState(fallbackId);
  const selectedTarget = useRef(fallback);
  const startRoot = useRef<HTMLDivElement>(null);
  const focusStart = useRef(false);
  const focusedTask = useRef<HTMLTextAreaElement | null>(null);
  const focusTaskOnMount = Boolean(props.initialOptions || props.autoFocusTask);
  useLayoutEffect(
    () =>
      focusTaskOnMount
        ? observeFocus(startRoot.current, () => {
            const prompt = startRoot.current?.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]');
            prompt?.focus();
            return Boolean(prompt);
          })
        : undefined,
    [focusTaskOnMount],
  );
  useLayoutEffect(() =>
    observeFocus(startRoot.current, () => {
      const previousTask = focusedTask.current;
      const nextTask = previousTask
        ? startRoot.current?.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]')
        : null;
      if (previousTask && nextTask) {
        focusedTask.current = null;
        if (nextTask !== previousTask) {
          nextTask.focus({ preventScroll: true });
          nextTask.setSelectionRange(
            previousTask.selectionStart,
            previousTask.selectionEnd,
            previousTask.selectionDirection,
          );
        }
      }
      const chip = focusStart.current
        ? startRoot.current?.querySelector<HTMLButtonElement>('[data-launch-chip="From"]')
        : null;
      if (chip) {
        focusStart.current = false;
        chip.focus();
      }
      return (!previousTask || Boolean(nextTask)) && (!focusStart.current || Boolean(chip));
    }),
  );
  const [templateId, setTemplateId] = useState(props.initialTemplate?.id ?? "");
  const [repository, setRepository] = useState("");
  const [useDefaultFolder, setUseDefaultFolder] = useState(true);
  const [fromOpen, setFromOpen] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false);
  const [showBuild, setShowBuild] = useState(false);
  const [building, setBuilding] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const onSaved = useCallback(
    (source: LaunchStartTarget, next: Awaited<ReturnType<typeof readLaunchDialogOptions>>) => {
      const task = startRoot.current?.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]');
      if (task && document.activeElement === task) focusedTask.current = task;
      optionsRevision.current++;
      setOptions(next);
      selectedTarget.current = source;
      setSelected(source.id);
      setRepository((current) => (launchRepositoryFolder(source, current) === undefined ? "" : current));
      setBuilding("");
      setShowBuild(false);
      setAnnouncement(`${source.golden} is ready and selected.`);
    },
    [],
  );
  const [task, setTask] = useState(props.initialTask ?? "");
  useEffect(() => {
    if (props.initialOptions) return;
    let active = true;
    const revision = optionsRevision.current;
    readLaunchDialogOptions()
      .then((next) => {
        if (!active || optionsRevision.current !== revision) return;
        if (next.orgId !== props.orgId) {
          setLoadingError("Switch to this organization before launching.");
          return;
        }
        const initial = next.targets.find((item) =>
          props.initialTargetId
            ? item.id === props.initialTargetId
            : host
              ? item.hostId === props.hostId
              : props.snapshotId
                ? item.snapshotId === props.snapshotId
                : item.provider === props.provider && item.golden === props.golden,
        );
        // Discovery enriches the initial source without remounting a form the person may already be editing.
        const initialId = fallbackId;
        setOptions({
          ...next,
          targets: next.targets.map((item) =>
            item.id === initial?.id ? { ...item, id: initialId, sourceId: item.id } : item,
          ),
        });
      })
      .catch(() => {
        if (active)
          setLoadingError("Other snapshots and Docker hosts could not be loaded. Close and reopen to try again.");
      });
    return () => {
      active = false;
    };
  }, [props, host, fallbackId]);
  const freshSelection = options?.targets.find((item) => item.id === selected);
  const missing = {
    ...selectedTarget.current,
    reason: selectedTarget.current.reason ?? MISSING_LAUNCH_START,
  };
  const starts = options ? (freshSelection ? options.targets : [missing, ...options.targets]) : [fallback];
  const pinnedTarget = freshSelection ?? (options ? missing : fallback);
  const { matches, others, preferred } = launchRepositoryStarts(starts, repository);
  const target = preferred && !matches.includes(pinnedTarget) ? preferred : pinnedTarget;
  const noSnapshot = Boolean(repository && !preferred);
  function chooseRepository(value: string) {
    if (!value) setUseDefaultFolder(false);
    if (value === repository) return;
    setRepository(value);
    setTemplateId("");
    const params = new URLSearchParams(window.location.search);
    const recovery = value ? embeddedSnapshotParams(props.orgId, value) : null;
    const receipt = recovery && (params.get(recovery.dockerReceipt) ?? params.get(recovery.dockerKey));
    const recovered = receipt ? starts.find((source) => source.snapshotId === receipt) : undefined;
    setBuilding(recovered?.building ? recovered.golden : "");
    setShowBuild(Boolean(recovery && (receipt || params.has(recovery.cloudJob) || params.has(recovery.cloudKey))));
    setOthersOpen(false);
    const next = recovered && !recovered.failed ? recovered : launchRepositoryStarts(starts, value).preferred;
    if (next) {
      selectedTarget.current = next;
      setSelected(next.id);
      setFormKey(next.id);
    }
  }
  const discoveredTemplates = options?.templates ?? (!host ? (props.templates ?? []) : []);
  const launchableTemplates = options
    ? launchRepositoryTemplates(discoveredTemplates, starts, repository, target)
    : discoveredTemplates;
  const templates =
    props.initialTemplate &&
    templateId === props.initialTemplate.id &&
    !launchableTemplates.some((item) => item.id === props.initialTemplate?.id)
      ? [...launchableTemplates, props.initialTemplate]
      : launchableTemplates;
  const template = templates.find((item) => item.id === templateId);
  const templateSource =
    template && starts.find((source) => (source.sourceId ?? source.id) === templatePlacementId(template.definition));
  const chooser = templates.length > 0 && (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-launch-start>
      <span>Or start from a template</span>
      {templates.map((item) => (
        <Button
          key={item.id}
          type="button"
          variant={templateId === item.id ? "secondary" : "outline"}
          size="xs"
          className="max-w-full rounded-full"
          onClick={() => setTemplateId(templateId === item.id ? "" : item.id)}
        >
          <span className="truncate">{item.name}</span>
          {templateId === item.id ? " ×" : ""}
        </Button>
      ))}
    </div>
  );
  const common = {
    starts: matches,
    selectedStart: target.id,
    onStart: (id: string) => {
      const next = starts.find((item) => item.id === id);
      if (!next || building || (id === target.id && !noSnapshot)) return;
      if (repository && launchRepositoryFolder(next, repository) === undefined) {
        setRepository("");
        setUseDefaultFolder(false);
      }
      setShowBuild(false);
      setOthersOpen(false);
      selectedTarget.current = next;
      focusStart.current = true;
      setSelected(id);
      setFormKey(id);
      setTemplateId("");
    },
    idleDelaySeconds: options?.idleDelaySeconds,
    launchBlockedReason: noSnapshot ? undefined : target.reason,
    loadingError,
    task,
    onTask: setTask,
  };
  const repositoryContext = {
    headline: (
      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {repository ? (
          <>
            What should we build in
            <RepositoryPicker
              current={repository}
              choices={launchRepositoryChoices(starts)}
              onChange={chooseRepository}
              disabled={Boolean(building)}
            />
            <span className="-ml-1">?</span>
          </>
        ) : (
          <>
            What should we build?
            <RepositoryPicker
              current={repository}
              choices={launchRepositoryChoices(starts)}
              onChange={chooseRepository}
              disabled={Boolean(building)}
            />
          </>
        )}
      </span>
    ),
    withoutRepository: repository && !building ? <WithoutRepository onClick={() => chooseRepository("")} /> : null,
    repository,
    building: Boolean(building),
    fromOpen,
    setFromOpen: (open: boolean) => {
      setFromOpen(open);
      if (!open) setOthersOpen(false);
    },
    otherStarts: building ? [] : others,
    othersOpen,
    setOthersOpen,
    fromLabel: building ? `Building ${building}…` : noSnapshot ? "From · No snapshot" : undefined,
    hold: building ? (
      <p>Building {building}…</p>
    ) : noSnapshot ? (
      <div className="space-y-2 text-sm">
        <p>No snapshot has {repository} yet.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={!options} onClick={() => setShowBuild(true)}>
            Create a snapshot
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setOthersOpen(true);
              setFromOpen(true);
            }}
          >
            Use another starting point
          </Button>
        </div>
      </div>
    ) : null,
  };
  return (
    <LaunchRepositoryContext.Provider value={repositoryContext}>
      <div ref={startRoot} className="flex min-h-0 flex-1 flex-col">
        {template ? (
          <TemplateLaunchForm
            key={template.id}
            target={template}
            task={task}
            onTask={setTask}
            repositoryFolder={templateSource && launchRepositoryFolder(templateSource, repository)}
            useDefaultFolder={useDefaultFolder}
            loadingError={loadingError}
            idleDelaySeconds={options?.idleDelaySeconds}
            dockerLimits={props.dockerLimits}
            onRemove={() => setTemplateId("")}
          />
        ) : target.hostId ? (
          <DockerLaunchForm
            key={formKey}
            orgId={props.orgId}
            hostId={target.hostId}
            hostName={target.hostName ?? DOCKER_HOST_LABEL}
            accounts={options?.accounts ?? props.accounts}
            connections={
              options?.connections ?? (!host ? props.connections : { unavailable: "Still loading connections." })
            }
            unavailable={props.unavailable}
            dockerLimits={props.dockerLimits}
            harnesses={target.harnesses ?? ["codex"]}
            initialHarness={target.initialHarness ?? "codex"}
            templateChooser={chooser}
            {...common}
          />
        ) : (
          <LaunchForm
            key={formKey}
            snapshotKey={snapshotKey}
            viewer={options?.viewerId}
            goldenId={target.sourceId ?? target.id}
            golden={target.golden}
            provider={target.provider}
            hostName={target.hostName ?? DOCKER_HOST_LABEL}
            unavailable={props.unavailable}
            dockerLimits={props.dockerLimits}
            harnesses={target.harnesses}
            orgId={props.orgId}
            {...(target.snapshotId ? { snapshotId: target.snapshotId } : {})}
            repositories={
              target.repositories.length
                ? target.repositories.map((repo) => repo.dir)
                : !options && !host
                  ? props.repositories
                  : []
            }
            repositoryFolder={launchRepositoryFolder(target, repository)}
            useDefaultFolder={useDefaultFolder}
            {...(target.sizing ? { sizing: target.sizing } : {})}
            accounts={options?.accounts ?? props.accounts}
            catalog={options?.catalog ?? (!host ? props.catalog : MODEL_CATALOG)}
            connections={
              options?.connections ?? (!host ? props.connections : { unavailable: "Still loading connections." })
            }
            boatOpenCodeAvailable={options?.boatOpenCodeAvailable ?? (!host && props.boatOpenCodeAvailable === true)}
            templateChooser={chooser}
            {...common}
          />
        )}
        <p role="status" className="sr-only">
          {announcement}
        </p>
        {showBuild && options && (
          <LaunchSnapshotBuild
            key={repository}
            repository={repository}
            options={options}
            onBuilding={setBuilding}
            onSaved={onSaved}
          />
        )}
      </div>
    </LaunchRepositoryContext.Provider>
  );
}

/** Mounted with the dialog, so every opening starts from the defaults. */
function LaunchForm({
  snapshotKey,
  viewer,
  goldenId,
  golden,
  provider,
  snapshotId,
  hostName,
  unavailable,
  dockerLimits,
  harnesses,
  boatOpenCodeAvailable = false,
  orgId,
  catalog,
  connections,
  accounts,
  repositories,
  repositoryFolder,
  useDefaultFolder = true,
  sizing,
  starts,
  selectedStart,
  onStart,
  idleDelaySeconds,
  templateChooser,
  task,
  onTask,
  launchBlockedReason,
  loadingError,
}: LaunchProps & { snapshotKey: React.RefObject<LaunchKey | null>; viewer: string | undefined; goldenId: string }) {
  const id = useId();
  const offeredHarnesses = (harnesses ?? HARNESSES).filter((id) => runtimeHarnessSupported(provider, id));
  const [harness, setHarness] = useState<Harness>(
    offeredHarnesses.includes("claude") ? "claude" : (offeredHarnesses[0] ?? "claude"),
  );
  const [credential, setCredential] = useState(() => initialLaunchSelection(accounts, catalog, harness).credentialId);
  const [accountBlocked, setAccountBlocked] = useState(false);
  // Late discovery can rule out the initial snapshot agent. Preserve the form and its retry key.
  const boatOpenCodeDisabled = openCodeRequiresRuntimeDiscovery(provider) && !boatOpenCodeAvailable;
  const nextHarness = launchHarnessForSource(harness, offeredHarnesses, boatOpenCodeDisabled);
  if (nextHarness !== harness) {
    setHarness(nextHarness);
    setCredential(initialLaunchSelection(accounts, catalog, nextHarness).credentialId);
  }
  const [armadaAccess, setArmadaAccess] = useState(false);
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
  const usableCodexAccount = (value: string) =>
    accounts.state === "ready" &&
    accountsFor(accounts.accounts, "codex").some(
      (account) => account.id === value && accountProblem(account, accounts.now) === null,
    );
  const fromHost = capabilities(provider).launchSource === "host";
  const canDelegate = !fromHost && harness === "codex" && usableCodexAccount(credential);
  const access = useLaunchAccess(connections);
  const root = useRef<HTMLDivElement>(null);
  const launchKey = useRef<LaunchKey | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [localTask, setLocalTask] = useState("");
  const [skills, setSkills] = useState<string[]>([]);

  useEffect(() => {
    const node = root.current;
    if (!node) return;
    // React resets a form after its action returns. A failed launch must keep the task and the choices that were
    // made, so the person fixes the cause and launches again; a successful one navigates away.
    const keep = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    // Docker snapshot submissions keep their host-specific key format and formdata hook.
    const keyed = (event: Event) => {
      if (!fromHost || !(event instanceof FormDataEvent)) return;
      launchKey.current = launchKeyFor(launchKey.current, event.formData.entries(), createDockerLaunchKey);
      event.formData.set(LAUNCH_KEY_FIELD, launchKey.current.key);
    };
    node.addEventListener("reset", keep, true);
    node.addEventListener("formdata", keyed, true);
    return () => {
      node.removeEventListener("reset", keep, true);
      node.removeEventListener("formdata", keyed, true);
    };
  }, [fromHost]);

  // Going on without an unready default enables Launch: that is the next step, so focus follows.
  const focusLaunch = useRef(false);
  useEffect(() => {
    if (!focusLaunch.current || access.held) return;
    focusLaunch.current = false;
    root.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
  }, [access.held]);

  const [manualProject, setProject] = useState("");
  const defaultProject = useDefaultFolder && repositories.length === 1 ? repositories[0] : "";
  const project = repositoryFolder ?? (repositories.includes(manualProject) ? manualProject : (defaultProject ?? ""));
  const chips = composerChips(provider, repositories.length, Boolean(sizing));
  const sourceHold = launchBlockedReason ?? (!fromHost && !viewer ? "Waiting for snapshot details." : undefined);
  const holds = [
    ...launchHoldIds(id, {
      source: Boolean(sourceHold),
      account: accountBlocked || accounts.state === "unavailable",
      tools: access.held,
    }),
    ...(lowQuotaWindow && !forceLaunch ? [lowQuotaAlertId] : []),
  ];

  return (
    <div ref={root}>
      <ActionForm
        action={
          fromHost
            ? launchFromDockerSnapshot
            : (previous, data) => {
                // Only a submission can advance identity. Reading FormData while editing must not discard a retry key.
                snapshotKey.current = snapshotSubmission(snapshotKey.current, data);
                return launchFromGolden(previous, data);
              }
        }
        focusError
        renderContent={(result) => (
          <>
            <input type="hidden" name="golden" value={golden} />
            {fromHost && <input type="hidden" name="snapshotId" value={snapshotId ?? ""} />}
            <input type="hidden" name="provider" value={provider} />
            <input type="hidden" name="org" value={orgId} />
            {!fromHost && (
              <>
                <input type="hidden" name="viewer" value={viewer ?? ""} />
                <input type="hidden" name="goldenId" value={goldenId} />
                <input type="hidden" name="sizePolicy" value={policyHasDefaults(sizing?.policy) ? "1" : ""} />
                <input type="hidden" name="repo" value={project} />
              </>
            )}
            <input type="hidden" name={CONNECTION_CHOICE_FIELD} value={access.explicit ? "explicit" : "defaults"} />
            {access.inputs}
            {skills.map((exact) => (
              <input key={exact} type="hidden" name="skills" value={exact} />
            ))}
            {armadaAccess && canDelegate && <input type="hidden" name="armada_access" value="on" />}
            {lowQuotaWindow && forceLaunch && <input type="hidden" name="force" value="on" />}
            <LaunchComposer
              id={id}
              headline={
                fromHost
                  ? `What should we build on ${hostName ?? DOCKER_HOST_LABEL}?`
                  : `What should we build in ${project || golden}?`
              }
              docker={chips.docker}
              loadingError={loadingError}
              task={task ?? localTask}
              onTask={onTask ?? setLocalTask}
              chooser={templateChooser}
              holds={holds}
              tools={<LaunchTools idPrefix={id} access={access} />}
              skills={
                <LaunchChip title="Skills" label={`Skills · ${skills.length}`}>
                  <SkillPicker inline orgId={orgId} value={skills} onChange={setSkills} />
                </LaunchChip>
              }
              agent={
                <LaunchSentence
                  onBlocked={setAccountBlocked}
                  harness={harness}
                  onHarness={(next) => {
                    setHarness(next);
                    setArmadaAccess(false);
                  }}
                  account={credential}
                  onAccount={(next) => {
                    setCredential(next);
                    setArmadaAccess(false);
                  }}
                  accounts={accounts}
                  catalog={catalog}
                  allowedHarnesses={offeredHarnesses}
                  boatOpenCodeDisabled={boatOpenCodeDisabled}
                  open={modelOpen}
                  onOpenChange={setModelOpen}
                />
              }
              alerts={
                <>
                  {sourceHold && (
                    <p id={`${id}-source-blocked`} tabIndex={-1} role="alert" className="text-sm text-warning">
                      {sourceHold}{" "}
                      <Link className="underline" href="/snapshots">
                        Open Snapshots
                      </Link>
                    </p>
                  )}
                  <LaunchAccountNotice
                    idPrefix={id}
                    harness={harness}
                    account={credential}
                    accounts={accounts}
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
                  {access.alerts(() => {
                    focusLaunch.current = true;
                  }, id)}
                  {result}
                </>
              }
              location={
                <>
                  <ComposerLocation
                    name={golden}
                    starts={starts}
                    selectedStart={selectedStart}
                    onStart={onStart}
                    folder={chips.folder}
                    repositories={repositories}
                    project={project}
                    onProject={setProject}
                  />
                  {chips.machine && sizing && isSandboxProvider(provider) && (
                    <MachineSizeField
                      key={provider}
                      provider={provider}
                      policy={sizing.policy}
                      repositoryDir={project}
                    />
                  )}
                </>
              }
              options={
                <>
                  <ComposerStop provider={provider} idleDelaySeconds={idleDelaySeconds} />
                  {chips.access && (
                    <LaunchChip
                      title="Access"
                      label={`Access · ${armadaAccess && canDelegate ? "Can launch sandboxes" : "Private"}`}
                    >
                      <Label className="flex min-h-11 items-center gap-2 p-2">
                        <Checkbox
                          checked={armadaAccess && canDelegate}
                          onCheckedChange={(checked) => setArmadaAccess(checked === true)}
                          disabled={!canDelegate}
                        />
                        Let this agent launch other sandboxes
                      </Label>
                      <p className="px-2 pb-2 text-sm text-muted-foreground">
                        {canDelegate
                          ? "Manage up to 3 child sandboxes in this organization using the selected snapshot and account."
                          : "Choose Codex and an active account to enable."}
                      </p>
                    </LaunchChip>
                  )}
                  {chips.docker && <DockerLimits unavailable={unavailable} details={dockerLimits} />}
                </>
              }
            />
          </>
        )}
      />
    </div>
  );
}

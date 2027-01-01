import { type DurableActorConfiguration, parseDurableActorConfiguration } from "@armada/agent-runtime";
import { sha256Hex } from "@armada/auth";
import type { AccountPool, AccountSkip, CredentialKind, UsagePricingContext } from "@armada/core";
import {
  EncryptionKeyError,
  type GoldenActor,
  type GoldenRecord,
  HARNESS_KINDS,
  type Harness,
  isSandboxPlacementProvider,
  MACHINE_SIZES,
  type MemberRole,
  type ModalBinding,
  ProviderError,
  parseApplicationSecretBindings,
  parseGoldenConfig,
  type SandboxStatus,
  validateSkillPins,
} from "@armada/core";
import { durableAgentModelAccountIds, type ModalLaunchReceipt } from "@armada/core/contract";
import {
  assertLaunchSecretBindings,
  createSqlSandboxStore,
  createSqlVaultStore,
  decryptSecret,
  failureDiagnostic,
  GOLDEN_ROOT,
  GoldenError,
  isNonMutatingProviderRefusal,
  LaunchError,
  type Machine,
  type MachineIdentity,
  type MachineIncarnation,
  PrivateSkillError,
  type Sql,
  VaultError,
} from "@armada/core/server";
import {
  createModalMachine,
  type ModalMachineOptions,
  modalAllocationIntent,
  modalError,
  scopeKey,
} from "@armada/provider-modal";
import { z } from "zod";
import { checkApiBudget, supportsApiBudget } from "../account-budget-admission.ts";
import { lockAndCheckStartingLaunchAccount, refuseBorrowedLaunch } from "../account-capacity.ts";
import type { AccountTurnQueue } from "../account-turn-queue.ts";
import type { Caller } from "../caller.ts";
import { durableActorAccountPinsCurrent } from "../durable-agents-accounts.ts";
import { hash, recordVolumeHold, token, VOLUME_DIAGNOSTIC, VOLUME_HOLD, volumeHold } from "../durable-agents-store.ts";
import type { createGoldenRuntimeEnvironment } from "../golden-runtime-environment.ts";
import { admitAccount } from "../launch-account-pool.ts";
import { launchCredentials } from "../launch-credentials.ts";
import { ownedLaunchAccount } from "../launch-credit.ts";
import {
  type ModalLaunchHandoff,
  type ModalLaunchPlacement,
  modalPhysicalKey,
  prepareModalLaunchHandoff,
} from "../modal-launch-handoff.ts";
import {
  freshBoatAdmission,
  type OrdinaryLaunchFailure,
  ordinaryLaunchFingerprint,
  replayOrdinaryLaunchFailure,
} from "../ordinary-launch-receipts.ts";
import { runtimeBridgeProfile } from "../provider-runtime-admission.ts";
import { isRepositoryAccessRefusal, storedRepositoryAccessMessage } from "../repository-access-refusal.ts";
import { recordOperatorDiagnostic, recordOperatorFailure } from "../request-observability.ts";
import { recordModalLaunchAdmission } from "../request-timing.ts";
import { runtimeAgentFor, workspaceCommandId } from "../runtime-agent.ts";
import { RuntimeCommandRefused } from "../runtime-commands.ts";
import type { RuntimeConfigurationTarget } from "../runtime-configuration.ts";
import {
  createRuntimeEnrolments,
  RuntimeEnrolmentDenied,
  type RuntimeTicketGuard,
  scopedRuntimeSql,
} from "../runtime-enrolment.ts";
import { type RuntimeGitHub, RuntimeGitHubDeliveryError } from "../runtime-github.ts";
import { prepareDurableActorRuntime } from "../runtime-launch-environment.ts";
import { pinnedMcpConnections, type RuntimeMcp } from "../runtime-mcp.ts";
import { readRuntimeTemplateEnvironment } from "../runtime-readable-variables.ts";
import { runtimeWorkspace } from "../runtime-workspace.ts";
import { SCOPED_REFERENCE_STEP, sandboxAccessReferenceCommand } from "../sandbox-access-bootstrap.ts";
import {
  ChildLaunchNotAllocated,
  childLaunchLockBudget,
  completeChildLaunchAdmission,
  lockChildLaunchAdmission,
} from "../sandbox-access-child-launch.ts";
import type { ChildOperation } from "../sandbox-access-children.ts";
import {
  type RestoreScopedRuntimeAccess,
  registerSandboxArmadaParent,
  type SandboxArmadaAccessOptions,
} from "../sandbox-armada-access.ts";
import {
  bindModalLaunchMachine,
  clearStartingModalStop,
  failRepositoryAccessLaunch,
  insertStartingModalSandbox,
  type ModalLaunchSandbox,
  recordFailedModalLaunchExit,
  taintStartingModalSandbox,
  transitionSandbox,
} from "../sandbox-lifecycle.ts";
import { publicSandboxStatusSql } from "../sandbox-readiness.ts";
import { MODAL_LAUNCH_FAILURE } from "../turns.ts";
import { enqueueLaunch, LAUNCH_RECONCILE_DELAY_MS } from "./launch.ts";
import { modalLaunchSetupTimer, parseModalLaunchWorkspace } from "./modal-launch-setup.ts";
import { type Job, type JobContext, type JobKind, type JobResult, MODAL_INITIAL_TURN } from "./runner.ts";
import {
  adoptObservedModalAllocation,
  ConflictingJobRequest,
  clearUnboundCreatingModalMachine,
  createJobsStore,
  jobRequestKey,
  queryWithJobLease,
  recordModalBootstrapTicket,
  wakeEnrolledSandboxJobs,
  wakeSandboxJobs,
  withJobLease,
} from "./store.ts";
import { launchAuthorityCurrent } from "./template-launch-authority.ts";

export type ModalLaunchAllocation = Omit<
  Parameters<ReturnType<typeof createModalMachine>["create"]>[0],
  "sandboxId" | "generation" | "signal"
>;
const durableActorOrgSubscriptions = z.strictObject({ enabled: z.boolean(), accountIds: durableAgentModelAccountIds });

export interface ModalLaunchAdmission {
  boat?: BoatAuthority;
  orgId: string;
  ownerId: string;
  request?: { key: string; payload: unknown };
  templateReceiptId?: string;
  thresholdPercent?: number;
  child?: ChildOperation;
  revalidateTemplate?(tx: Sql): Promise<void>;
  sandbox: ModalLaunchSandbox;
  usagePricing?: UsagePricingContext;
  accountPool?: {
    pool: AccountPool;
    allowOrgScope?: boolean;
    prepared: ReadonlyMap<
      string,
      { credentialVersion: number; model: string; reasoningEffort: string; usagePricing?: UsagePricingContext }
    >;
  };
  allocation: Omit<ModalLaunchAllocation, "size"> & { source: { kind: "snapshot" } };
  durableActor?: DurableActorConfiguration;
  durableActorSecretBindings?: ReturnType<typeof parseApplicationSecretBindings>;
  durableActorOrgSubscriptions?: z.infer<typeof durableActorOrgSubscriptions>;
  initialPrompt?: string;
  armadaAccess?: SandboxArmadaAccessOptions;
  connections?: string[];
  resolvedSkills?: string[];
  force?: boolean;
  deadline: Date;
  maxAttempts: number;
}

export const boatAuthority = z.object({
  scope: z.enum(["org", "user"]),
  backendId: z.string().min(1),
});
export type BoatAuthority = z.infer<typeof boatAuthority>;

type ArchivedLaunchReceipt =
  | { receipt: "accepted" | "unknown" }
  | { receipt: "refused"; failure: OrdinaryLaunchFailure };

type LaunchReceiptRow = {
  sandbox_id: string;
  status: SandboxStatus | null;
  status_reason: string | null;
  golden_id: string | null;
  outcome: ArchivedLaunchReceipt | null;
};

function ordinaryModalKey(key: string) {
  return JSON.stringify(["ordinary", Buffer.from(key, "utf8").toString("utf8")]);
}

function replayLaunchReceipt(receipt: LaunchReceiptRow, goldenId: string) {
  if (receipt.golden_id && receipt.golden_id !== goldenId)
    throw new GoldenError("conflict", "Launch key conflicts with an existing receipt.");
  if (receipt.outcome?.receipt === "refused") throw replayOrdinaryLaunchFailure(receipt.outcome.failure);
  if (receipt.outcome?.receipt === "unknown")
    throw new LaunchError(
      "outcome_unknown",
      `Launch outcome unknown; receipt ${receipt.sandbox_id}. Do not use a new key.`,
    );
  const refused = receipt.status === "failed" ? storedRepositoryAccessMessage(receipt.status_reason) : undefined;
  if (refused) throw new LaunchError("no_credentials", refused);
  return { sandbox: { id: receipt.sandbox_id, status: receipt.status ?? "deleted" } } satisfies ModalLaunchReceipt;
}

export async function replayModalLaunch(
  sql: Sql,
  actor: GoldenActor,
  goldenId: string,
  request: NonNullable<ModalLaunchAdmission["request"]>,
  provider = "modal",
) {
  const { orgId, userId } = actor;
  const {
    rows: [receipt],
  } = await sql.query<LaunchReceiptRow & { request_digest: string }>(
    `select j.sandbox_id,${publicSandboxStatusSql} as status,s.status_reason,s.golden_id,j.outcome,j.request_digest
     from public.jobs j
     join public.members m on m.org_id=j.org_id and m.user_id=j.request_owner_id
     join public.goldens g on g.id=$4 and g.org_id=j.org_id and g.provider::text=$5 and g.removed_at is null
       and (g.visibility='org' or g.owner_id=j.request_owner_id)
     left join public.sandboxes s on s.id=j.sandbox_id and s.org_id=j.org_id and s.owner_id=j.request_owner_id
     where j.idem_key=$1 and j.kind='launch' and j.org_id=$2 and j.request_owner_id=$3`,
    [jobRequestKey(orgId, "launch", userId, ordinaryModalKey(request.key)), orgId, userId, goldenId, provider],
  );
  if (!receipt) return;
  if (receipt.request_digest !== ordinaryLaunchFingerprint(request.payload))
    throw new GoldenError("conflict", "Launch key conflicts with an existing receipt.");
  return replayLaunchReceipt(receipt, goldenId);
}

async function lockPinnedModalReservation(sql: Sql, orgId: string, ownerId: string, receiptId: string) {
  const {
    rows: [reservation],
  } = await sql.query<{
    id: string;
    sandbox_id: string;
    digest: string;
    available: boolean;
    template_scope: string;
    frozen_golden: Pick<
      GoldenRecord,
      "id" | "provider" | "providerSandboxId" | "providerSnapshotId" | "modal" | "config"
    > | null;
    frozen_connections: unknown;
    frozen_skills: unknown;
  }>(
    `select r.id,r.sandbox_id,r.digest,t.scope as template_scope,r.manifest->'golden' as frozen_golden,
            r.manifest->'connections' as frozen_connections,r.manifest->'resolvedSkills' as frozen_skills,
            r.state='claimed' and r.result is null
              and not exists(select 1 from public.sandboxes s where s.id=r.sandbox_id) as available
     from public.template_launch_requests r
     join public.launch_templates t on t.id=r.template_id and t.org_id=r.org_id
     join public.members m on m.org_id=r.org_id and m.user_id=r.actor_id
     where r.id=$1 and r.org_id=$2 and r.actor_id=$3
     for update of r,t for share of m`,
    [receiptId, orgId, ownerId],
  );
  if (!reservation) throw new GoldenError("not_found", "Modal template launch reservation not found.");
  return reservation;
}

export async function admitModalLaunch(
  sql: Sql,
  encryptionKey: string,
  input: ModalLaunchAdmission,
  { bindLaunch }: Pick<RuntimeMcp, "bindLaunch">,
) {
  if (!sql.transaction) throw new Error("Modal admission requires a transaction.");
  const {
    orgId,
    ownerId,
    sandbox: plannedSandbox,
    allocation,
    request,
    templateReceiptId,
    armadaAccess,
    child,
  } = input;
  const provider = input.boat ? "boat" : "modal";
  const { durableActorOrgSubscriptions: subscriptions } = input;
  if (
    input.boat &&
    (allocation.durableVolume || input.durableActor || input.durableActorSecretBindings || subscriptions)
  )
    throw new Error("Launch provider does not support durable volumes.");
  if (
    (input.durableActor &&
      (allocation.durableVolume?.mountPath !== input.durableActor.stateDir ||
        plannedSandbox.credentialId != null ||
        plannedSandbox.credentialVersion != null ||
        input.accountPool ||
        input.initialPrompt ||
        templateReceiptId ||
        armadaAccess ||
        child)) ||
    ((input.durableActorSecretBindings || subscriptions) && !input.durableActor)
  )
    throw new Error("Invalid Modal durable actor launch admission.");
  if (Number(Boolean(request)) + Number(Boolean(templateReceiptId)) + Number(Boolean(child)) > 1)
    throw new Error("Modal launch admission requires one receipt identity.");
  if (child && (armadaAccess || input.accountPool || child.orgId !== orgId || child.ownerId !== ownerId))
    throw new Error("Invalid child launch admission.");
  const fingerprint = request && ordinaryLaunchFingerprint(request.payload);
  const generation = 1;
  const store = createJobsStore(sql, encryptionKey);

  let admissionCallbackCompleted = false;
  let childAdmissionPhase = "launch_admission";
  try {
    const receipt: ModalLaunchReceipt = await sql.transaction(async (tx) => {
      if (child) {
        await tx.query(childLaunchLockBudget);
        const { rows } = await tx.query("select 1 from public.members where org_id=$1 and user_id=$2 for share", [
          orgId,
          ownerId,
        ]);
        if (!rows.length) throw new ChildLaunchNotAllocated("preallocation_rejected", "parent_authority");
      }
      const reservation = templateReceiptId
        ? await lockPinnedModalReservation(tx, orgId, ownerId, templateReceiptId)
        : undefined;
      const sandboxId = child?.sandboxId ?? reservation?.sandbox_id ?? crypto.randomUUID();
      const key = child
        ? JSON.stringify(["child", child.id])
        : reservation
          ? JSON.stringify(["template", reservation.id])
          : request
            ? ordinaryModalKey(request.key)
            : JSON.stringify(["unkeyed", sandboxId]);
      if (reservation) {
        const {
          rows: [existing],
        } = await tx.query<{
          sandbox_id: string;
          request_digest: string;
          status: SandboxStatus | null;
        }>(
          `select j.sandbox_id,j.request_digest,${publicSandboxStatusSql} as status
           from public.jobs j left join public.sandboxes s
             on s.id=j.sandbox_id and s.org_id=j.org_id and s.owner_id=j.request_owner_id
           where j.idem_key=$1 and j.kind='launch' and j.org_id=$2 and j.request_owner_id=$3`,
          [jobRequestKey(orgId, "launch", ownerId, key), orgId, ownerId],
        );
        if (existing) {
          if (existing.sandbox_id !== sandboxId || existing.request_digest !== reservation.digest)
            throw new GoldenError("conflict", "Modal template launch reservation conflicts with an existing job.");
          return { sandbox: { id: sandboxId, status: existing.status ?? "deleted" } };
        }
        if (!reservation.available)
          throw new GoldenError("conflict", "Modal template launch reservation is no longer available.");
      }
      const {
        rows: [golden],
      } = await tx.query<{
        visibility: "org" | "private";
        config: unknown;
        provider_snapshot_id: string | null;
        provider_sandbox_id: string;
        modal: { workspace: string; environment: string; appId: string };
      }>(
        `with golden as materialized (
           select g.visibility,g.config,g.provider_snapshot_id,g.provider_sandbox_id,
                  jsonb_build_object('workspace',g.modal_workspace,'environment',g.modal_environment,'appId',g.modal_app_id) as modal
           from public.goldens g join public.members m on m.org_id=g.org_id and m.user_id=$3
           where g.id=$1 and g.org_id=$2 and g.provider::text=$4 and g.removed_at is null
             and (g.visibility='org' or g.owner_id=$3)
           for update of g for share of m
         )
         select golden.*, case when provider_snapshot_id=$5 then public.lock_golden_snapshot($4,$5) end
         from golden`,
        [plannedSandbox.goldenId, orgId, ownerId, provider, allocation.source.ref],
      );
      if (!golden) throw new GoldenError("not_found", "Modal golden not found.");

      const snapshot = allocation.source.ref;
      const { modal } = golden;
      if (reservation) {
        const frozen = reservation.frozen_golden;
        if (
          frozen?.id !== plannedSandbox.goldenId ||
          frozen.provider !== provider ||
          frozen.providerSnapshotId !== snapshot ||
          (input.boat
            ? frozen.providerSandboxId !== golden.provider_sandbox_id
            : frozen.modal?.workspace !== modal.workspace ||
              frozen.modal?.environment !== modal.environment ||
              frozen.modal?.appId !== modal.appId)
        ) {
          throw new GoldenError("conflict", "Frozen template snapshot or provider binding changed.");
        }
      }
      // WARNING: Read the retirement seal with a fresh snapshot after acquiring the advisory lock.
      const {
        rows: [snapshotState],
      } = await tx.query<{ image_id: string | null; sealed: boolean }>(
        `select (select record->>'imageId' from public.modal_images
                   where scope=$3 and name=$1 and record #>> '{info,status}'='ready'
                     and record->>'deleted' is distinct from 'true' and nullif(record->>'imageId','') is not null
                ) as image_id,
                exists(select 1 from public.golden_snapshot_retirements
                       where provider::text=$2 and old_snapshot=$1 and sealed) as sealed`,
        [
          snapshot,
          provider,
          input.boat ? null : scopeKey({ orgId, userId: ownerId, visibility: golden.visibility, binding: modal }),
        ],
      );
      const imageId = input.boat ? snapshot : snapshotState?.image_id;
      const { credentialId: plannedAccount, credentialVersion: plannedVersion } = plannedSandbox;
      // WARNING: Parent turn workers lock the account before the parent sandbox.
      let pinnedKind: CredentialKind | undefined;
      if (child && plannedAccount != null && plannedVersion != null)
        pinnedKind = await lockAndCheckStartingLaunchAccount(
          tx,
          { credentialId: plannedAccount, credentialVersion: plannedVersion },
          sandboxId,
          plannedSandbox.model,
          { ownerId, orgId },
          undefined,
          input.force,
        );
      childAdmissionPhase = "parent_authority_lock";
      const childDigest = child && (await lockChildLaunchAdmission(tx, child));
      childAdmissionPhase = "launch_admission";
      const digest = childDigest ?? reservation?.digest ?? fingerprint ?? sandboxId;
      const { id: jobId, inserted } = await enqueueLaunch(
        store,
        sandboxId,
        generation,
        key,
        {
          allocation: {
            ...allocation,
            size: plannedSandbox.machineSize.effective,
            source: { kind: "snapshot", ref: imageId ?? undefined },
          },
          snapshot,
          ...(input.durableActor ? { durableActor: input.durableActor } : {}),
          ...(input.durableActorSecretBindings ? { durableActorSecretBindings: input.durableActorSecretBindings } : {}),
          ...(subscriptions ? { durableActorOrgSubscriptions: subscriptions } : {}),
          ...(child ? { childOperationId: child.id } : {}),
          ...(reservation ? { templateReceiptId: reservation.id } : {}),
          ...(input.boat ? { boat: input.boat } : { modal }),
        },
        {
          orgId,
          deadline: input.deadline,
          maxAttempts: input.maxAttempts,
          request: { ownerId, digest },
        },
        tx,
      );
      if (!inserted) {
        const {
          rows: [receipt],
        } = await tx.query<LaunchReceiptRow>(
          `select j.sandbox_id, ${publicSandboxStatusSql} as status, s.status_reason, s.golden_id, j.outcome from public.jobs j
         left join public.sandboxes s on s.id=j.sandbox_id and s.org_id=j.org_id and s.owner_id=j.request_owner_id
         where j.id=$1 and j.kind='launch' and j.org_id=$2 and j.request_owner_id=$3`,
          [jobId, orgId, ownerId],
        );
        if (!receipt) throw new Error("Modal launch receipt is missing.");
        if (receipt.sandbox_id !== sandboxId) return replayLaunchReceipt(receipt, plannedSandbox.goldenId);
      }

      if (golden.provider_snapshot_id !== snapshot)
        throw new GoldenError("conflict", "Golden snapshot changed during launch preparation.");
      if (snapshotState?.sealed) throw new GoldenError("conflict", "Golden snapshot is being retired.");
      if (!imageId) throw new GoldenError("conflict", "Modal golden snapshot image is unavailable.");

      let sandbox = plannedSandbox;
      let usagePricing = input.usagePricing;
      let accountSkips: AccountSkip[] = [];
      if (input.accountPool) {
        const { pool, prepared, allowOrgScope } = input.accountPool;
        const { credentialId, candidate, skips } = await admitAccount(
          tx,
          ownerId,
          pool,
          sandboxId,
          prepared,
          input.force,
          undefined,
          allowOrgScope ? orgId : undefined,
        );
        const { usagePricing: candidateUsagePricing, ...selectedCandidate } = candidate;
        sandbox = { ...sandbox, ...selectedCandidate, credentialId };
        usagePricing = candidateUsagePricing;
        accountSkips = skips;
      }
      const visibility = child || armadaAccess || sandbox.visibility === "private" ? "private" : golden.visibility;
      const scopedCredential = sandbox.credentialId;
      if (armadaAccess) {
        const limit = armadaAccess.maxActiveChildren;
        if (reservation || sandbox.harness !== "codex" || !scopedCredential || !sandbox.credentialVersion)
          throw new VaultError(
            "invalid",
            "Scoped Armada access requires an ordinary Modal launch with a bound Codex account.",
          );
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))
          throw new VaultError("invalid", "Scoped Armada access requires a child limit between 1 and 100.");
      }
      const actor = { userId: ownerId, orgId };
      const { credentialId, credentialVersion } = sandbox;
      if (!child && !input.accountPool && credentialId != null && credentialVersion != null)
        pinnedKind = await lockAndCheckStartingLaunchAccount(
          tx,
          { credentialId, credentialVersion },
          sandboxId,
          sandbox.model,
          {
            ownerId,
            orgId,
            thresholdPercent: input.thresholdPercent,
            onBorrow: refuseBorrowedLaunch,
          },
          undefined,
          input.force,
        );
      await input.revalidateTemplate?.(tx);
      const capped = await insertStartingModalSandbox(
        tx,
        {
          sandboxId,
          orgId,
          ownerId,
          generation,
          snapshot,
          provider,
          visibility,
        },
        sandbox,
      );
      if (
        (capped || reservation) &&
        pinnedKind &&
        supportsApiBudget(pinnedKind) &&
        credentialId != null &&
        credentialVersion != null
      )
        await checkApiBudget(tx, { credentialId, credentialVersion }, sandboxId, sandbox.model, {
          harness: sandbox.harness,
          book: usagePricing,
        });
      if (usagePricing)
        await createSqlSandboxStore(scopedRuntimeSql(tx), { turnModels: true }).recordUsagePricingContext!(
          sandboxId,
          usagePricing,
        );
      if (input.durableActor) {
        if (input.durableActorSecretBindings?.length) await taintStartingModalSandbox(tx, sandboxId, generation);
        admissionCallbackCompleted = true;
        return { sandbox: { id: sandboxId, status: "starting" as const } };
      }
      if (child) await completeChildLaunchAdmission(tx, child);
      if (armadaAccess && scopedCredential)
        await registerSandboxArmadaParent(tx, actor, sandboxId, sandbox.goldenId, scopedCredential, armadaAccess);
      if (reservation) {
        const { bindings } = await readRuntimeTemplateEnvironment(tx, actor, sandboxId, provider);
        await assertLaunchSecretBindings(tx, actor, bindings, reservation.template_scope === "org");
        if (bindings.length) await taintStartingModalSandbox(tx, sandboxId, generation);
        const pins = pinnedMcpConnections.safeParse(reservation.frozen_connections);
        if (!pins.success) throw new GoldenError("conflict", "Frozen Modal template MCP connections are invalid.");
        await bindLaunch(tx, actor, sandboxId, visibility, {
          pins: pins.data,
          orgTemplate: reservation.template_scope === "org",
        });
      } else {
        await bindLaunch(tx, actor, sandboxId, visibility, { requested: input.connections });
      }
      const skills = reservation ? reservation.frozen_skills : (input.resolvedSkills ?? []);
      try {
        validateSkillPins(skills);
      } catch {
        throw new GoldenError(reservation ? "conflict" : "invalid_config", "Modal launch skill pins are invalid.");
      }
      const workspace = parseGoldenConfig(reservation ? reservation.frozen_golden?.config : golden.config);
      await store.enqueue(
        MODAL_INITIAL_TURN,
        sandboxId,
        generation,
        sandboxId,
        {
          launchJobId: jobId,
          ...(child ? { childOperationId: child.id } : {}),
          ...(reservation ? { templateReceiptId: reservation.id } : {}),
          ...(accountSkips.length ? { accountSkips } : {}),
          prompt: input.initialPrompt,
          workspace,
          skills,
          ...(armadaAccess ? { scopedAccess: true } : {}),
        },
        { orgId, maxAttempts: 3, runAfter: input.deadline },
        tx,
      );
      const envelope = { sandbox: { id: sandboxId, status: "starting" as const } };
      if (reservation) {
        const result = {
          requestId: reservation.id,
          state: "succeeded",
          id: sandboxId,
          provider,
          ...(sandbox.externalRef === undefined ? {} : { externalRef: sandbox.externalRef }),
          status: envelope.sandbox.status,
          envelope,
        };
        await tx.query(
          `update public.template_launch_requests
           set state='succeeded', result=$2::jsonb || jsonb_build_object('manifest',manifest), updated_at=now()
           where id=$1`,
          [reservation.id, JSON.stringify(result)],
        );
      }
      admissionCallbackCompleted = true;
      return envelope;
    });
    if (admissionCallbackCompleted) {
      recordModalLaunchAdmission(receipt.sandbox.id);
      if (input.boat) Object.defineProperty(receipt, freshBoatAdmission, { value: true });
    }
    return receipt;
  } catch (error) {
    const databaseError = error as { errno?: string; code?: string } | null;
    if (child && !admissionCallbackCompleted && (databaseError?.errno ?? databaseError?.code) === "55P03")
      throw new ChildLaunchNotAllocated("admission_lock_contended", childAdmissionPhase, error);
    if (error instanceof ConflictingJobRequest)
      throw new GoldenError("conflict", "Launch key conflicts with an existing receipt.");
    throw error;
  }
}

function isLockContended(error: unknown) {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const db = current as { errno?: unknown; code?: unknown; cause?: unknown };
    if ((db.errno ?? db.code) === "55P03") return true;
    current = db.cause;
  }
  return false;
}

export function createModalInitialTurnJob(
  sql: Sql,
  encryptionKey: string,
  queue: Pick<AccountTurnQueue, "acceptInitialLaunch">,
  environment: Pick<ReturnType<typeof createGoldenRuntimeEnvironment>, "deliver">,
  commands: Parameters<typeof runtimeAgentFor>[0],
  prepareMcp: RuntimeMcp["prepare"],
  github?: Pick<RuntimeGitHub, "prepareLaunch" | "launchAccess">,
  restoreScopedAccess?: RestoreScopedRuntimeAccess,
) {
  const runtime = createRuntimeEnrolments(sql, encryptionKey);
  return {
    concurrency: 4,
    async run(job, context) {
      const sandboxId = job.sandbox_id;
      const generation = job.generation;
      const payload = z
        .object({
          launchJobId: z.string().uuid(),
          childOperationId: z.string().uuid().optional(),
          templateReceiptId: z.string().uuid().optional(),
          prompt: z.string().optional(),
          workspace: z.unknown(),
          skills: z.array(z.string()),
          scopedAccess: z.literal(true).optional(),
        })
        .safeParse(job.payload);
      if (!sandboxId || !generation || !payload.success)
        return { status: "fail", reason: "invalid_modal_initial_turn" };

      const timePhase = modalLaunchSetupTimer({ sandboxId, jobId: job.id, generation, attempt: job.attempts });

      const endLoad = timePhase("load_target");
      const {
        rows: [target],
      } = await sql
        .query<{
          org_id: string;
          owner_id: string;
          provider: "boat" | "modal";
          role: MemberRole;
          provider_sandbox_id: string;
          repository_dir: string | null;
          harness: Harness;
          state: string;
          epoch: string | null;
          accepted: boolean;
        }>(
          `select s.org_id, s.owner_id, s.provider, m.role, s.provider_sandbox_id, s.repository_dir, s.harness, launch.state, runtime.epoch::text as epoch,
                exists(select 1 from public.account_turn_queue q
                       where q.sandbox_id=s.id and q.request_id=intent.id
                         and q.queued_generation=intent.generation and q.owner_id=s.owner_id and q.org_id=s.org_id
                ) as accepted
         from public.jobs intent
         join public.sandboxes s on s.id=intent.sandbox_id and s.lifecycle_generation=intent.generation
           and s.org_id=intent.org_id and (s.runtime_transport='dialout' or s.boat_runtime)
         join public.jobs launch on launch.sandbox_id=s.id and launch.generation=intent.generation
           and launch.org_id=s.org_id and launch.request_owner_id=s.owner_id and launch.kind='launch'
           and launch.id=$2
         join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
         left join public.runtime_enrolments runtime on runtime.sandbox_id=s.id
           and runtime.lifecycle_generation=s.lifecycle_generation and runtime.runtime_hash is not null
           and s.status in ('ready','running') and s.stop_requested_at is null and s.deleted_at is null
         where intent.id=$1`,
          [job.id, payload.data.launchJobId],
        )
        .finally(endLoad);
      if (target?.accepted) return { status: "done" };
      if (!target || target.state === "failed") return { status: "fail", reason: "modal_initial_turn_unavailable" };
      if (!(await context.canDispatch())) return { status: "fail", reason: "modal_initial_turn_budget_exhausted" };
      if (target.state !== "done") return { status: "retry", after: new Date(Date.now() + 10_000), unattempted: true };

      const { epoch } = target;
      const actor = { userId: target.owner_id, orgId: target.org_id, role: target.role };
      let lockContendedError: unknown;
      let lastCommandError: unknown;
      const trackLockContention = <T>(work: () => Promise<T>) =>
        work().catch((error: unknown) => {
          if (isLockContended(error)) lockContendedError = error;
          throw error;
        });
      const retryLockContended = (phase: string, error: unknown) => {
        if (context.signal.aborted) return null;
        const contended =
          lockContendedError ??
          (isLockContended(lastCommandError) ? lastCommandError : undefined) ??
          (isLockContended(error) ? error : undefined);
        if (!contended) return null;
        recordOperatorDiagnostic(`modal.launch_setup.${phase}`, failureDiagnostic(contended), {
          sandboxId,
          code: "lock_contended",
        });
        return {
          status: "retry",
          after: new Date(Date.now() + ENROLMENT_RETRY_DELAY_MS),
          unattempted: true,
        } satisfies JobResult;
      };
      const canDispatch = (tx: Sql) =>
        trackLockContention(
          async () => (await context.canDispatch(tx)) && launchAuthorityCurrent(tx, sandboxId, payload.data),
        );
      const assertClaim = async (tx: Sql) => {
        if (!(await canDispatch(tx))) throw new VaultError("conflict", "Launch setup authority is unavailable.");
      };
      if (epoch === null) return { status: "fail", reason: "modal_initial_turn_unavailable" };
      const assertRuntimeClaim = async (tx: Sql) => {
        await assertClaim(tx);
        const { rows } = await tx.query(
          `select 1 from public.runtime_enrolments
           where sandbox_id=$1 and lifecycle_generation=$2 and epoch=$3 and runtime_hash is not null`,
          [sandboxId, generation, epoch],
        );
        if (!rows.length) throw new GoldenError("conflict", "Modal setup runtime changed.");
      };
      const endEnvironment = timePhase("environment");
      try {
        await environment.deliver(target.provider, actor, sandboxId, epoch, context.signal, async (tx) => {
          await assertClaim(tx);
          const { rows } = await tx.query(
            "select 1 from public.sandboxes where id=$1 and lifecycle_generation=$2 and application_secret_tainted",
            [sandboxId, generation],
          );
          if (!rows.length) throw new VaultError("conflict", "Application-secret restrictions are missing.");
        });
      } catch (error) {
        const retry = retryLockContended("environment", error);
        if (retry) return retry;
        if (error instanceof RuntimeCommandRefused || (error instanceof VaultError && error.code === "conflict"))
          return { status: "fail", reason: "modal_initial_turn_environment_refused" };
        recordOperatorFailure("modal.launch_setup.environment", error, { sandboxId });
        throw error;
      } finally {
        endEnvironment();
      }

      const { skills } = payload.data;
      const needsSkillpackKey = skills.some((reference) => !reference.includes("/"));
      const resolveSkillpackKey = async (tx: Sql) => {
        const reader = {
          ...createSqlVaultStore(tx),
          async credentials(scope: "user" | "org", ownerId: string) {
            const { rows } = await tx.query<{
              status: string;
              expiresAt: string | null;
              valueEnc: Uint8Array<ArrayBuffer>;
            }>(
              `select status,expires_at as "expiresAt",value_enc as "valueEnc"
               from public.credentials where scope=$1 and owner_id=$2 and kind='skillpack' for share`,
              [scope, ownerId],
            );
            return rows.map((row) => ({ ...row, kind: "skillpack" as const }));
          },
        };
        const key = await launchCredentials(reader, encryptionKey).skillpackKey?.(actor);
        if (!key) throw new PrivateSkillError("skillpack_credential_missing", "credential");
        return key;
      };
      const agent = runtimeAgentFor(
        {
          call: (owner, command, options) => {
            lastCommandError = undefined;
            return commands
              .call(owner, command, {
                ...options,
                assertClaim,
                ...(needsSkillpackKey && command.op === "installSkills" ? { resolveSkillpackKey } : {}),
              })
              .catch((error: unknown) => {
                lastCommandError = error;
                throw error;
              });
          },
        },
        actor.userId,
        {
          id: sandboxId,
          provider: target.provider,
          harness: target.harness,
          repositoryDir: target.repository_dir,
          providerSandboxId: target.provider_sandbox_id,
        },
        { model: "", reasoningEffort: "" },
      );
      const endWorkspace = timePhase("workspace");
      try {
        const config = parseModalLaunchWorkspace(payload.data);
        let workspaceStarted = false;
        if (github) {
          const endLookup = timePhase("workspace", { step: "receipt_lookup" });
          try {
            const { rows } = await sql.query(
              "select 1 from public.runtime_commands where sandbox_id=$1 and epoch=$2 and request_id=$3",
              [sandboxId, epoch, workspaceCommandId(epoch, { phase: "repository", index: 0, attempt: 0 })],
            );
            workspaceStarted = rows.length > 0;
          } finally {
            endLookup();
          }
        }
        const workspace = runtimeWorkspace(
          {
            actor,
            host: { id: target.provider },
            sandbox: { id: sandboxId, providerSandboxId: target.provider_sandbox_id },
            credentials: { secrets: [] },
            signal: context.signal,
          },
          agent,
          epoch,
          github && workspaceStarted ? { prepareLaunch: github.launchAccess } : github,
          {
            trackPushes: true,
            healthRequestId: `workspace_health_${job.id}_${epoch}`,
            timeStep: (step) => timePhase("workspace", step),
            assertClaim: assertRuntimeClaim,
          },
        );
        await workspace.prepareWorkspace({ config }, () => {});
      } catch (error) {
        const retry = retryLockContended("workspace", error);
        if (retry) return retry;
        if (isRepositoryAccessRefusal(error))
          return {
            status: "fail",
            reason: "modal_initial_turn_workspace_refused",
            commit: async (tx) => {
              await failRepositoryAccessLaunch(tx, sandboxId, generation, error.message);
            },
          };
        if (
          error instanceof LaunchError ||
          error instanceof GoldenError ||
          (error instanceof ProviderError && !error.details?.runtimeRequestId)
        )
          return { status: "fail", reason: "modal_initial_turn_workspace_refused" };
        recordOperatorDiagnostic("modal.launch_setup.workspace", failureDiagnostic(lastCommandError ?? error), {
          sandboxId,
          code:
            error instanceof RuntimeGitHubDeliveryError
              ? "github_configuration_unacknowledged"
              : "modal_initial_turn_workspace_error",
          ...(error instanceof ProviderError ? { causeCode: error.code } : {}),
        });
        throw error;
      } finally {
        endWorkspace();
      }

      if (skills.length) {
        const endPhase = timePhase("skills");
        try {
          const receipts = await agent.installSkills(skills, null, epoch, context.signal, `skills_${job.id}_${epoch}`);
          await runtime.withOwner(
            sandboxId,
            actor.userId,
            async (tx, scope) => {
              if (scope.epoch !== epoch) throw new GoldenError("conflict", "Modal setup runtime changed.");
              await assertClaim(tx);
              await createSqlSandboxStore(scopedRuntimeSql(tx)).recordSkills!(sandboxId, receipts);
            },
            generation,
          );
        } catch (error) {
          const retry = retryLockContended("skills", error);
          if (retry) return retry;
          if (
            error instanceof PrivateSkillError ||
            (error instanceof ProviderError && !error.details?.runtimeRequestId)
          )
            return { status: "fail", reason: "modal_initial_turn_skills_refused" };
          recordOperatorFailure("modal.launch_setup.skills", error, { sandboxId });
          throw error;
        } finally {
          endPhase();
        }
      }

      const caller: Caller = {
        userId: target.owner_id,
        orgs: [{ orgId: target.org_id, role: target.role }],
        via: "service",
      };
      const endMcp = timePhase("mcp");
      try {
        await prepareMcp(caller, sandboxId, context.signal, assertRuntimeClaim, `mcp_health_${job.id}_${epoch}`);
      } catch (error) {
        const retry = retryLockContended("mcp", error);
        if (retry) return retry;
        if (error instanceof VaultError || error instanceof RuntimeCommandRefused || error instanceof GoldenError)
          return { status: "fail", reason: "modal_initial_turn_mcp_refused" };
        recordOperatorFailure("modal.launch_setup.mcp", error, { sandboxId });
        throw error;
      } finally {
        endMcp();
      }

      if (payload.data.scopedAccess) {
        if (!restoreScopedAccess) return { status: "fail", reason: "modal_initial_turn_scoped_access_unavailable" };
        const projectDir = target.repository_dir ? `${GOLDEN_ROOT}/${target.repository_dir}` : GOLDEN_ROOT;
        const endPhase = timePhase("scoped_access");
        try {
          const installed = await agent.workspaceExec(
            {
              sandboxId: target.provider_sandbox_id,
              cwd: projectDir,
              command: sandboxAccessReferenceCommand(projectDir, target.harness),
              timeoutSeconds: 300,
            },
            SCOPED_REFERENCE_STEP,
            epoch,
            context.signal,
          );
          if (installed.detached || installed.timedOut || installed.truncated || installed.exitCode !== 0)
            return { status: "fail", reason: "modal_initial_turn_scoped_reference_refused" };
          await restoreScopedAccess(
            actor.userId,
            sandboxId,
            epoch,
            String(generation),
            context.signal,
            assertRuntimeClaim,
            true,
          );
        } catch (error) {
          const retry = retryLockContended("scoped_access", error);
          if (retry) return retry;
          recordOperatorFailure("modal.launch_setup.scoped_access", error, { sandboxId });
          throw error;
        } finally {
          endPhase();
        }
      }

      const { prompt } = payload.data;
      if (prompt === undefined) return { status: "done" };

      const endFirstPrompt = timePhase("first_prompt");
      try {
        const accepted = await queue.acceptInitialLaunch(
          caller,
          { id: sandboxId, request_id: job.id, prompt },
          generation,
          async (tx) => {
            if (!tx) return false;
            const { rows } = await tx.query(
              `select 1 from public.runtime_enrolments
               where sandbox_id=$1 and lifecycle_generation=$2 and epoch=$3 and runtime_hash is not null`,
              [sandboxId, generation, epoch],
            );
            return rows.length > 0 && canDispatch(tx);
          },
          { childOperationId: payload.data.childOperationId, templateReceiptId: payload.data.templateReceiptId },
        );
        if (accepted) return { status: "done" };
      } catch (error) {
        const retry = retryLockContended("first_prompt", error);
        if (retry) return retry;
        if (!(error instanceof VaultError) || !["conflict", "not_found", "invalid"].includes(error.code)) {
          recordOperatorFailure("modal.launch_setup.first_prompt", error, { sandboxId });
          throw error;
        }
      } finally {
        endFirstPrompt();
      }
      return { status: "fail", reason: "modal_initial_turn_refused" };
    },
  } satisfies JobKind;
}

type DispatchContext = Pick<JobContext, "canDispatch" | "signal">;

type ModalMachineRuntime = Omit<ModalMachineOptions, "journal">;
type PrepareModalTicket = ModalMachineRuntime["resolveRuntimeTicket"];
type ModalTicket = NonNullable<Awaited<ReturnType<PrepareModalTicket>>>;
type IssueRuntimeTicket = Parameters<ReturnType<typeof createRuntimeEnrolments>["issue"]>[0];

interface ModalPlacementPlan {
  placement: ModalLaunchPlacement;
  computeExpiresAt: Date;
  allocation: ModalLaunchAllocation;
  bindingRef: string;
  machine: Omit<ModalMachineRuntime, "resolveRuntimeTicket">;
  modalCredential(): Promise<{ id: string; version: number }>;
}
type BoatLaunchPlan = {
  boat: string;
  allocation: Omit<ModalLaunchAllocation, "durableVolume">;
  bindingRef: string;
  machine(
    ticket: (request: MachineIdentity, expiresAt: number) => Promise<ModalTicket | null>,
    authorize: () => Promise<void>,
  ): Machine;
  canUseModalCredential(tx: Sql): Promise<boolean>;
};
type ModalLaunchPlan = (ModalPlacementPlan | BoatLaunchPlan) & {
  prepareRuntimeTicket(request: Parameters<PrepareModalTicket>[0]): Promise<
    Omit<ModalTicket, "enrolmentToken"> &
      Pick<IssueRuntimeTicket, "ownerId"> & {
        configuration: IssueRuntimeTicket["configuration"] & { grant: { expiresAt: number } };
      } & Pick<RuntimeTicketGuard, "lockPrerequisites"> & {
        accountPin: Pick<RuntimeConfigurationTarget, "credentialId" | "credentialVersion">;
      }
  >;
};

type OpenModalMachine = (
  app: { binding: ModalBinding; appName: string; credentialScope: "org" | "user"; credentialOwnerId: string },
  signal: AbortSignal,
) => Promise<ModalMachineRuntime & { close(): void }>;

class ModalBootstrapRefused extends Error {}

export function modalLaunchTicketGuard(sandbox: RuntimeConfigurationTarget, credentialFree = false) {
  return {
    async lockPrerequisites(tx: Sql) {
      const {
        rows: [authority],
      } = await tx.query<{ member: boolean; credential: boolean }>(
        `with member as materialized (
           select user_id from public.members where org_id=$1 and user_id=$2 for update
         ), credential as materialized (
           select version, kind, status, expires_at, scope, owner_id
           from public.credentials where id=$3 and (select user_id from member) is not null for share
         )
         select exists(select 1 from member) as member,
           exists(select 1 from credential where version=$4 and kind=any($5::public.credential_kind[])
             and status='active' and (expires_at is null or expires_at>clock_timestamp())
             and ((scope='user' and owner_id=$2) or (scope='org' and owner_id=$1))) as credential`,
        [
          sandbox.orgId,
          sandbox.ownerId,
          sandbox.credentialId,
          sandbox.credentialVersion,
          HARNESS_KINDS[sandbox.harness],
        ],
      );
      if (!authority?.member) throw new ModalBootstrapRefused("Modal launch owner membership is unavailable.");
      if (!credentialFree && !authority.credential)
        throw new ModalBootstrapRefused("Modal launch account is unavailable.");
    },
    accountPin: {
      credentialId: sandbox.credentialId ?? null,
      credentialVersion: sandbox.credentialVersion ?? null,
    },
  };
}

const launchAllocation = z.object({
  allocation: z.object({
    source: z.object({ kind: z.literal("snapshot"), ref: z.string().min(1) }),
    size: z.enum(MACHINE_SIZES).nullable(),
    computeTtlSeconds: z.number().int().positive(),
  }),
  snapshot: z.string().min(1),
  childOperationId: z.string().uuid().optional(),
  templateReceiptId: z.string().uuid().optional(),
});
export const boatLaunchPayload = launchAllocation.extend({
  boat: boatAuthority,
  allocation: launchAllocation.shape.allocation.extend({ durableVolume: z.never().optional() }),
  durableActor: z.never().optional(),
  durableActorSecretBindings: z.never().optional(),
  durableActorOrgSubscriptions: z.never().optional(),
});
function boatAuthorityPayload(payload: unknown) {
  return typeof payload === "object" && payload !== null && "boat" in payload
    ? { boat: boatLaunchPayload.parse(payload).boat }
    : {};
}
export const modalLaunchPayload = launchAllocation.extend({
  allocation: launchAllocation.shape.allocation.extend({
    durableVolume: z.strictObject({ name: z.string().min(1), mountPath: z.string().min(1) }).optional(),
  }),
  durableActor: z
    .transform((value, ctx) => {
      try {
        return parseDurableActorConfiguration(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "Invalid durable actor configuration." });
        return z.NEVER;
      }
    })
    .optional(),
  durableActorSecretBindings: z
    .array(z.unknown())
    .transform((value, ctx) => {
      try {
        return parseApplicationSecretBindings(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "Invalid durable actor secret bindings." });
        return z.NEVER;
      }
    })
    .optional(),
  durableActorOrgSubscriptions: durableActorOrgSubscriptions.optional(),
  modal: z.object({ workspace: z.string().min(1), environment: z.string().min(1), appId: z.string().min(1) }),
});

const attachedActor = `a.active_sandbox_id=s.id and a.generation-case when a.status='archived' then 1 else 0 end=d.generation
  and not exists(select 1 from public.durable_agent_sandboxes newer
    where newer.actor_id=a.id and newer.generation>d.generation)
  and (a.golden_id=s.golden_id or (a.golden_id is null and exists(
    select 1 from public.launch_template_revisions r join public.launch_templates t on t.id=r.template_id
    where t.org_id=s.org_id and t.id=a.template_id and r.revision=a.template_revision
      and r.definition->>'goldenId'=s.golden_id::text)))`;

// WARNING: Archive rotates the token. The retained attachment proves cleanup ownership only.
export async function durableModalLaunchTarget(
  tx: Sql,
  job: Job,
  payload: z.infer<typeof modalLaunchPayload>,
  settling?: "failed" | { checkpoint: string },
) {
  const {
    durableActor: actor,
    allocation: { durableVolume: volume },
    snapshot,
    modal,
  } = payload;
  if (!actor || !volume || actor.stateDir !== volume.mountPath) return;
  const { rows } = await tx.query<{
    archived: boolean;
    org_id: string;
    generation: number;
    machine_id: string | null;
    provisioning: boolean;
    exhausted: boolean;
    can_retry_preparation: boolean;
    retained: boolean;
    checkpoint: {
      key: string;
      entry: { volumeBaseline?: string; volumeEpoch?: string; revision: number; intent: string };
    } | null;
  }>(
    `select a.status='archived' as archived,a.org_id,d.generation,entry->>'machineId' as machine_id,
            j.attempts>=j.max_attempts or j.deadline_at<=clock_timestamp() as exhausted,
            s.status='starting' and s.stop_requested_at is null and s.expires_at>clock_timestamp()
              and s.provider_sandbox_id is null and a.status<>'archived'
              and j.attempts<=j.max_attempts and j.deadline_at>clock_timestamp()
              and j.outcome->>'result' is distinct from '${RECONCILING_ALLOCATION}' as can_retry_preparation,
            entry->>'durableVolume'='provisioning' as provisioning, evidence->'modal_machine' as checkpoint,
            exists(select 1 from public.durable_agent_sandboxes prior
              join public.jobs launch on launch.sandbox_id=prior.sandbox_id and launch.org_id=prior.org_id
              where prior.actor_id=a.id and prior.org_id=a.org_id and prior.generation<d.generation
                and launch.kind='launch' and launch.request_owner_id=a.owner_id
                and coalesce(launch.outcome->'evidence', launch.outcome)#>>'{modal_machine,entry,durableVolume}'='ready'
            ) as retained
     from public.jobs j join public.sandboxes s on s.id=j.sandbox_id and s.lifecycle_generation=j.generation
       and s.org_id=j.org_id and s.owner_id=j.request_owner_id
     join public.durable_agent_sandboxes d on d.sandbox_id=s.id and d.org_id=s.org_id
     join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.owner_id=s.owner_id
       and a.provider=s.provider::text and ${attachedActor}
     join public.sandbox_source_snapshots snap on snap.sandbox_id=s.id and snap.snapshot_id=$10
     join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id and g.provider=s.provider
       and g.modal_workspace=$11 and g.modal_environment=$12 and g.modal_app_id=$13
     cross join lateral (select case when j.state='failed' then j.outcome->'evidence' else j.outcome end as evidence) source
     cross join lateral (select evidence #> '{modal_machine,entry}' as entry) journal
     where j.id=$1 and j.kind='launch' and j.sandbox_id=$2 and j.generation=$3 and j.lease_epoch=$4
       and (case when $15::jsonb is not null then j.state='queued' and j.outcome->'modal_machine'=$15::jsonb
           and s.status='starting' and s.provider_sandbox_id is null
         when $14 then j.state='failed' else
         j.state='leased' and j.lease_owner=$5 and j.lease_until>clock_timestamp() end)
       and s.deleted_at is null and s.provider='modal' and s.runtime_transport='dialout' and not s.boat_runtime
       and s.credential_id is null and s.credential_version is null and ${uniqueLaunch}
       and a.id=$6 and a.volume_name=$7 and a.state_dir=$8
       and ((a.status<>'archived' and a.actor_token_hash=$9) or (a.status='archived' and a.actor_token_hash<>$9))
       and (s.provider_sandbox_id is null or s.provider_sandbox_id=entry->>'machineId')
       and (evidence->'modal_machine' is null or
         (evidence#>>'{modal_machine,key}'<>'' and entry->>'operation'='create'
          and entry->>'durableVolumeMountPath'=a.state_dir and (
            (entry->>'phase'='creating' and entry->>'machineId' is null and entry->>'durableVolume' in ('provisioning','ready'))
            or (entry->>'phase'='allocated' and entry->>'machineId'<>'' and entry->>'durableVolume'='ready'))))`,
    [
      job.id,
      job.sandbox_id,
      job.generation,
      job.lease_epoch,
      job.lease_owner,
      actor.actorId,
      volume.name,
      volume.mountPath,
      hash(actor.actorToken),
      snapshot,
      modal.workspace,
      modal.environment,
      modal.appId,
      settling === "failed",
      typeof settling === "object" ? settling.checkpoint : null,
    ],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

export function createModalLaunchJob(
  sql: Sql,
  encryptionKey: string,
  openMachine: (
    ...args: Parameters<OpenModalMachine>
  ) => Promise<Awaited<ReturnType<OpenModalMachine>> & Pick<ModalPlacementPlan, "modalCredential">>,
  prepareRuntimeTicket: (sandbox: RuntimeConfigurationTarget) => ReturnType<ModalLaunchPlan["prepareRuntimeTicket"]>,
  runtime?: { manifest: unknown; serverUrl: string },
) {
  return {
    concurrency: 4,
    async run(job, context) {
      let machine: Awaited<ReturnType<typeof openMachine>> | undefined;
      try {
        return await runModalLaunch(sql, encryptionKey, job, context, async () => {
          const payload = modalLaunchPayload.safeParse(job.payload);
          if (!payload.success) throw new Error("Invalid Modal launch payload.");
          const {
            allocation: { durableVolume, ...allocation },
            snapshot,
            durableActor,
            durableActorSecretBindings,
            durableActorOrgSubscriptions: subscriptions,
            modal: binding,
          } = payload.data;
          if (
            (durableActor && (!runtime || durableVolume?.mountPath !== durableActor.stateDir)) ||
            ((durableActorSecretBindings || subscriptions) && !durableActor)
          )
            throw new Error("Invalid Modal durable actor launch.");
          const target = await withJobLease(sql, job, async (tx) => {
            const {
              rows: [row],
            } = await tx.query<
              RuntimeConfigurationTarget & {
                jobCreatedAt: Date;
                appName: string;
                sourceVisibility: ModalLaunchPlacement["sourceVisibility"];
                visibility: ModalLaunchPlacement["scope"]["visibility"];
                credentialScope: "org" | "user";
                credentialOwnerId: string;
              }
            >(
              `select s.id, s.org_id as "orgId", s.owner_id as "ownerId", s.provider, s.harness, s.status,
                      s.deleted_at as "deletedAt", s.stop_requested_at as "stopRequestedAt",
                      s.expires_at as "expiresAt", s.credential_id as "credentialId",
                      s.credential_version as "credentialVersion", s.repository_dir as "repositoryDir",
                      j.created_at as "jobCreatedAt", s.visibility, s.source_golden_visibility as "sourceVisibility", a.app_name as "appName", a.authority_scope as "credentialScope",
                      a.authority_owner_id as "credentialOwnerId"
               from public.sandboxes s
               join public.jobs j on j.id=$2 and j.sandbox_id=s.id and j.generation=s.lifecycle_generation
                 and j.org_id=s.org_id and j.request_owner_id=s.owner_id
               join public.sandbox_source_snapshots snap on snap.sandbox_id=s.id and snap.snapshot_id=$3
               join public.modal_server_apps a on a.org_id=s.org_id and a.environment=$4 and a.app_id=$5
               join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id
                 and g.modal_workspace=$6 and g.modal_environment=a.environment and g.modal_app_id=a.app_id
               where s.id=$1 and s.provider='modal' and s.runtime_transport='dialout'
                 and ((a.authority_scope='org' and a.authority_owner_id=s.org_id)
                   or (a.authority_scope='user' and a.authority_owner_id=s.owner_id))`,
              [job.sandbox_id, job.id, snapshot, binding.environment, binding.appId, binding.workspace],
            );
            if (!row) throw new Error("Modal launch App or snapshot authority is unavailable.");
            return row;
          });
          if (!target) return;
          context.signal.throwIfAborted();
          const { appName, credentialScope, credentialOwnerId, sourceVisibility, jobCreatedAt, ...sandbox } = target;
          if (durableActor && (sandbox.credentialId != null || sandbox.credentialVersion != null))
            throw new Error("Durable actor launch must be credential-free.");
          const computeExpiresAt = new Date(new Date(jobCreatedAt).getTime() + allocation.computeTtlSeconds * 1000);
          machine = await openMachine({ binding, appName, credentialScope, credentialOwnerId }, context.signal);
          return {
            allocation: { ...allocation, ...(durableVolume && { durableVolume }) },
            computeExpiresAt,
            placement: {
              scope: { orgId: sandbox.orgId, userId: sandbox.ownerId, visibility: sandbox.visibility, binding },
              sourceVisibility,
              snapshot,
              imageId: allocation.source.ref,
              managementAuthority: { credentialScope, credentialOwnerId },
            },
            bindingRef: job.id,
            machine,
            modalCredential: machine.modalCredential,
            async prepareRuntimeTicket() {
              if (!durableActor || !runtime) return prepareRuntimeTicket(sandbox);
              const bindings = durableActorSecretBindings ?? [];
              const guard = modalLaunchTicketGuard(sandbox, true);
              const prepared = await prepareDurableActorRuntime(
                sql,
                encryptionKey,
                sandbox,
                runtime.manifest,
                durableActor,
                bindings,
                subscriptions,
              );
              const pins = prepared.configuration.durableActorAccountPins;
              return {
                ...prepared,
                ownerId: sandbox.ownerId,
                serverUrl: runtime.serverUrl,
                ...guard,
                async lockPrerequisites(tx) {
                  await guard.lockPrerequisites(tx);
                  await assertLaunchSecretBindings(tx, { userId: sandbox.ownerId, orgId: sandbox.orgId }, bindings);
                  if (pins && !(await durableActorAccountPinsCurrent(tx, sandbox.orgId, pins)))
                    throw new ModalBootstrapRefused("Durable actor model accounts changed before bootstrap.");
                },
              };
            },
          };
        });
      } finally {
        machine?.close();
      }
    },
  } satisfies JobKind;
}

export const CREATE_ABSENCE_GRACE_MS = 15 * 60_000;
const RECONCILING_ALLOCATION = "modal_launch_reconciling";
const ENROLMENT_RETRY_DELAY_MS = 1_000;
const DELETE_DISPATCH_BUDGET_MS = 5 * 60_000;

type VolumeCheckpoint = NonNullable<Awaited<ReturnType<typeof durableModalLaunchTarget>>>["checkpoint"];

function retainedProvisioning(checkpoint: NonNullable<VolumeCheckpoint>, job: Job, allocation: ModalLaunchAllocation) {
  const { entry } = checkpoint;
  return (
    entry.volumeBaseline === "present" &&
    entry.revision === 1 &&
    typeof entry.volumeEpoch === "string" &&
    /^[1-9][0-9]*$/.test(entry.volumeEpoch) &&
    BigInt(entry.volumeEpoch) <= BigInt(job.lease_epoch) &&
    entry.intent === modalAllocationIntent("create", allocation)
  );
}

function hasModalMachineJournal(job: Job) {
  return typeof job.outcome === "object" && job.outcome !== null && "modal_machine" in job.outcome;
}

async function beforeProviderMutation<T>(context: DispatchContext, canDefer: boolean, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    context.signal.throwIfAborted();
    if (
      (canDefer || isLockContended(error)) &&
      !(
        error instanceof ModalBootstrapRefused ||
        error instanceof RuntimeEnrolmentDenied ||
        error instanceof EncryptionKeyError ||
        error instanceof DOMException ||
        error instanceof SyntaxError
      ) &&
      (!(error instanceof ProviderError) || error.retryable) &&
      (await context.canDispatch())
    )
      return "deferred" as const;
    throw error;
  }
}

export async function runModalLaunch(
  sql: Sql,
  encryptionKey: string,
  job: Job,
  context: DispatchContext,
  preparePlan: () => ModalLaunchPlan | undefined | Promise<ModalLaunchPlan | undefined>,
  provider = "modal",
  now: () => number = Date.now,
) {
  const sandboxId = job.sandbox_id;
  const generation = Number(job.generation);
  if (job.kind !== "launch" || !sandboxId || !Number.isSafeInteger(generation) || generation < 1)
    throw new Error("Invalid Modal launch claim.");

  const authority = launchAllocation.pick({ childOperationId: true, templateReceiptId: true }).parse(job.payload ?? {});
  const durable =
    job.payload && typeof job.payload === "object" && "durableActor" in job.payload
      ? modalLaunchPayload.parse(job.payload)
      : undefined;
  const actorTarget = async (tx: Sql, settling?: "failed" | { checkpoint: string }) => {
    if (!durable?.durableActor) return;
    const target = await durableModalLaunchTarget(tx, job, durable, settling);
    if (
      target?.archived &&
      token(encryptionKey, { id: durable.durableActor.actorId, orgId: target.org_id }, target.generation) !==
        durable.durableActor.actorToken
    )
      return;
    return target;
  };
  const launchAuthorized = async (tx: Sql) =>
    (await launchAuthorityCurrent(tx, sandboxId, authority)) &&
    (!durable || (await actorTarget(tx))?.archived === false);
  const retryPlacement = () => ({ status: "retry", after: new Date(now() + LAUNCH_RECONCILE_DELAY_MS) }) as const;

  const readEnrolment = async (tx: Sql) => {
    const {
      rows: [receipt],
    } = await tx.query<{
      org_id: string;
      credential_id: string | null;
      credential_version: number | null;
      provider_sandbox_id: string | null;
      journaled_id: string | null;
      has_intent: boolean;
      intent_operation: string | null;
      intent_phase: string | null;
      dispatch_ended_at: Date;
      stop_requested: boolean;
      starting: boolean;
      enrolled: boolean;
      check_after: string | null;
      cancel_without_provider: boolean;
      bootstrap_ticket_enc: string | null;
      handoff_staged: boolean;
      ticket_issued: boolean;
    }>(
      `select s.org_id, s.provider_sandbox_id, s.credential_id, s.credential_version,
              j.outcome #>> '{modal_machine,entry,machineId}' as journaled_id,
              j.outcome #> '{modal_machine,entry}' is not null as has_intent,
              j.outcome #>> '{modal_machine,entry,operation}' as intent_operation,
              j.outcome #>> '{modal_machine,entry,phase}' as intent_phase,
              least(j.deadline_at, s.expires_at, coalesce(s.stop_requested_at, j.deadline_at)) as dispatch_ended_at,
              s.stop_requested_at is not null as stop_requested,
              s.status='starting' as starting,
              s.stop_requested_at is null and e.runtime_hash is not null as enrolled,
              s.stop_requested_at is not null and (
                j.outcome #> '{modal_machine,entry}' is null or s.provider_sandbox_id is not null
                or j.outcome #>> '{modal_machine,entry,machineId}' is not null
              ) as cancel_without_provider,
              case when s.stop_requested_at is null and e.enrolment_hash is not null
                     and e.enrolment_expires_at>clock_timestamp()
                     and j.deadline_at>clock_timestamp() and s.expires_at>clock_timestamp()
                then least(e.enrolment_expires_at,j.deadline_at,s.expires_at,clock_timestamp()+interval '10 seconds')::text
              end as check_after,
              j.outcome->>'bootstrap_ticket_enc' as bootstrap_ticket_enc,
              j.outcome->'modal_handoff' is not null as handoff_staged,
              e.enrolment_hash is not null as ticket_issued
       from public.sandboxes s
       join public.jobs j on j.id=$2 and j.sandbox_id=s.id and j.generation=s.lifecycle_generation
         and j.org_id=s.org_id and j.request_owner_id=s.owner_id
       left join public.runtime_enrolments e on e.sandbox_id=s.id and e.lifecycle_generation=s.lifecycle_generation
         and s.provider_sandbox_id is not null
       where s.id=$1 and s.provider::text=$3 and (s.runtime_transport='dialout' or s.boat_runtime)
         and s.status in ('starting','ready','running') and s.deleted_at is null`,
      [sandboxId, job.id, provider],
    );
    return receipt;
  };
  const readPinnedEnrolment = async (
    tx: Sql,
    pin: Pick<RuntimeConfigurationTarget, "credentialId" | "credentialVersion">,
  ) => {
    const receipt = await readEnrolment(tx);
    if (
      !receipt ||
      receipt.credential_id !== (pin.credentialId ?? null) ||
      receipt.credential_version !== (pin.credentialVersion ?? null)
    )
      throw new ModalBootstrapRefused("Modal launch account pin changed.");
    return receipt;
  };
  const done = {
    status: "done",
    commit: (tx) => wakeSandboxJobs(tx, sandboxId, [MODAL_INITIAL_TURN], generation),
  } satisfies JobResult;
  const retryUnattempted = (after = new Date(Date.now() + ENROLMENT_RETRY_DELAY_MS)) =>
    ({ status: "retry", after, unattempted: true }) satisfies JobResult;
  const hasJournal = hasModalMachineJournal(job);
  const initial = await beforeProviderMutation(context, hasJournal, async () => {
    const pending = await withJobLease(sql, job, readEnrolment);
    context.signal.throwIfAborted();
    if (!pending || pending.enrolled) return;
    const waitForEnrolment = pending.check_after && (!pending.bootstrap_ticket_enc || !(await context.canDispatch()));
    return { pending, waitForEnrolment };
  });
  if (initial === "deferred") return retryUnattempted();
  if (!initial) return done;
  const { pending, waitForEnrolment } = initial;
  const attachment = await actorTarget(sql);
  if (durable && !attachment) return retryPlacement();
  const unresolvedVolume = (target: NonNullable<typeof attachment>) => {
    const actor = durable?.durableActor;
    if (!target.exhausted || !actor || !target.checkpoint)
      return { ...retryPlacement(), outcome: RECONCILING_ALLOCATION } satisfies JobResult;
    const checkpoint = JSON.stringify(target.checkpoint);
    return {
      ...volumeHold(),
      outcome: VOLUME_HOLD,
      // WARNING: Owner stop locks the actor first. Taking the sandbox first here can deadlock it.
      async confirmLaunch(tx) {
        const { rows } = await tx.query("select id from public.durable_agents where id=$1 and org_id=$2 for update", [
          actor.actorId,
          target.org_id,
        ]);
        return rows.length === 1;
      },
      async commit(tx) {
        await recordVolumeHold(tx, { id: actor.actorId, orgId: target.org_id }, sandboxId, target.generation);
        const held = await actorTarget(tx, { checkpoint });
        if (!held?.provisioning || !held.exhausted || held.generation !== target.generation)
          throw new Error("Durable volume attachment changed before operator handoff.");
        recordOperatorDiagnostic(
          "modal.volume",
          { errorClass: "LaunchError", message: VOLUME_DIAGNOSTIC, stack: [] },
          { sandboxId, operationId: job.id, operationSequence: job.lease_epoch, code: VOLUME_HOLD },
        );
      },
    } satisfies JobResult;
  };
  // WARNING: Only a retained baseline rules out a pending create. A later lookup cannot identify its writer.
  if (attachment?.provisioning && attachment.checkpoint?.entry.volumeBaseline !== "present")
    return unresolvedVolume(attachment);
  if (waitForEnrolment && pending.check_after)
    return {
      ...retryUnattempted(new Date(pending.check_after)),
      commit: (tx) => wakeEnrolledSandboxJobs(tx, sandboxId, generation, ["launch"]),
    } satisfies JobResult;

  const startingTarget = async (tx: Sql) => {
    const row = await readEnrolment(tx);
    if (row?.starting) return row;
  };
  let skipProvider =
    (attachment?.archived && (!pending.has_intent || !!pending.journaled_id)) ||
    pending.cancel_without_provider ||
    (!hasJournal && !(await context.canDispatch()));
  let plan: ModalLaunchPlan | undefined;
  if (!skipProvider) {
    try {
      plan = await preparePlan();
    } catch (error) {
      context.signal.throwIfAborted();
      if (attachment?.provisioning) {
        const current = await actorTarget(sql);
        const volume = durable?.allocation.durableVolume;
        if (
          volume &&
          current?.can_retry_preparation &&
          current.provisioning &&
          current.checkpoint &&
          retainedProvisioning(current.checkpoint, job, { ...durable.allocation, durableVolume: volume }) &&
          (await context.canDispatch()) &&
          (await launchAuthorityCurrent(sql, sandboxId, authority))
        )
          return retryUnattempted();
        return unresolvedVolume(attachment);
      }
      if (await context.canDispatch()) {
        if (!hasJournal) throw error;
        return retryUnattempted();
      }
      const target = await withJobLease(sql, job, startingTarget);
      if (!target) return done;
      if (target.has_intent && !target.provider_sandbox_id && !target.journaled_id) throw error;
      skipProvider = true;
    }
  }
  context.signal.throwIfAborted();
  if (!plan && !skipProvider) return done;

  const enrolmentInProgress = new Error("Modal launch enrolment already issued.");
  const enrolments = createRuntimeEnrolments(sql, encryptionKey);
  const creatingAbsenceEligible = now() >= new Date(pending.dispatch_ended_at).getTime() + CREATE_ABSENCE_GRACE_MS;
  const targetIncarnation = {
    sandboxId,
    generation,
    awaitingEnrolment: Boolean(pending.check_after),
    handoffStaged: pending.handoff_staged,
    ticketIssued: pending.ticket_issued,
    replayingTicket: Boolean(pending.check_after && pending.bootstrap_ticket_enc),
    creatingAbsenceEligible,
  };
  const applyPlan = (plan: ModalLaunchPlan, resolve: Parameters<typeof dispatchModalLaunch>[5]) =>
    dispatchModalLaunch(sql, job, context, plan, targetIncarnation, resolve, launchAuthorized, actorTarget);
  const dispatch = plan
    ? await applyPlan(plan, async (request, preparation, handoff, physicalExpiry, lockExtra) => {
        const { ownerId, configuration, lockPrerequisites, accountPin, ...prepared } = preparation;
        if (pending.check_after && pending.bootstrap_ticket_enc) {
          const enrolmentToken = await decryptSecret(
            Uint8Array.from(Buffer.from(pending.bootstrap_ticket_enc, "base64")),
            encryptionKey,
          );
          const hash = await sha256Hex(enrolmentToken);
          if (!sql.transaction) throw new Error("Modal bootstrap replay requires a transaction.");
          const current = await sql.transaction(async (tx) => {
            await lockPrerequisites(tx);
            return withJobLease(scopedRuntimeSql(tx), job, async (locked) => {
              const receipt = await readPinnedEnrolment(locked, accountPin);
              if (!receipt.check_after || !(await context.canDispatch(locked)) || !(await launchAuthorized(locked)))
                return false;
              if (!("boat" in plan) && !receipt.handoff_staged)
                throw new ModalBootstrapRefused("Modal bootstrap replay lacks a prepared handoff.");
              const refreshed = await enrolments.refreshModalBootstrapManifest(
                locked,
                sandboxId,
                generation,
                hash,
                configuration.artifactManifest,
              );
              if (!(await context.canDispatch(locked)) || !(await launchAuthorized(locked)))
                throw new ModalBootstrapRefused("Modal bootstrap dispatch is no longer authorized.");
              return refreshed;
            });
          });
          return current ? { ...prepared, enrolmentToken } : null;
        }
        if (!("boat" in plan) && !handoff && !pending.handoff_staged) return null;
        const commandGrantExpiresAt = physicalExpiry ?? ("boat" in plan ? NaN : plan.computeExpiresAt.getTime());
        if (!Number.isFinite(commandGrantExpiresAt) || commandGrantExpiresAt < configuration.grant.expiresAt)
          throw new Error("Modal compute deadline does not cover the initial runtime grant.");
        try {
          const ticket = await enrolments.issue({
            sandboxId,
            ownerId,
            configuration: {
              ...configuration,
              grant: { ...configuration.grant, expiresAt: commandGrantExpiresAt },
            },
            commandGrantExpiresAt,
            expectedGeneration: generation,
            expectedProviderSandboxId: request.machineId,
            async assertClaim(tx) {
              if (!(await context.canDispatch(tx)) || !(await launchAuthorized(tx)))
                throw new ModalBootstrapRefused("Modal bootstrap dispatch is no longer authorized.");
            },
            async recordIssued(tx, enrolmentToken) {
              if (configuration.durableActorAccountPins) await taintStartingModalSandbox(tx, sandboxId, generation);
              if (
                !(await recordModalBootstrapTicket(
                  tx,
                  job,
                  enrolmentToken,
                  encryptionKey,
                  request.machineId,
                  handoff,
                  "boat" in plan ? plan.boat : undefined,
                  "boat" in plan ? boatLaunchPayload.parse(job.payload).boat : undefined,
                ))
              )
                throw new ModalBootstrapRefused("Modal launch changed before handoff.");
            },
            ticketGuard: {
              async lockPrerequisites(tx) {
                await lockPrerequisites(tx);
                await lockExtra?.(tx);
              },
              async check(tx) {
                const receipt = await readPinnedEnrolment(tx, accountPin);
                if (receipt.enrolled || receipt.check_after) throw enrolmentInProgress;
              },
            },
          });
          return { ...prepared, enrolmentToken: ticket.enrolmentToken };
        } catch (error) {
          if (error === enrolmentInProgress) return null;
          throw error;
        }
      })
    : undefined;
  const settlement = await beforeProviderMutation(context, dispatch?.kind === "dispatch_deferred", async () => {
    const afterDispatch = await withJobLease(sql, job, readEnrolment);
    context.signal.throwIfAborted();
    if (afterDispatch?.starting && !afterDispatch.enrolled) return afterDispatch;
  });
  if (settlement === "deferred") return retryUnattempted();
  if (!settlement) return done;
  const target = settlement;
  const finalAttachment = await actorTarget(sql);
  if (durable && !finalAttachment) return retryPlacement();
  if (finalAttachment?.provisioning) return unresolvedVolume(finalAttachment);
  if (dispatch?.kind === "dispatch_deferred" && !target.stop_requested) return retryUnattempted();
  if (dispatch?.kind === "bootstrapped" && !target.stop_requested) {
    return {
      status: "retry",
      after: target.check_after ? new Date(target.check_after) : new Date(Date.now() + ENROLMENT_RETRY_DELAY_MS),
      ...(target.check_after ? { outcome: "modal_bootstrap_acknowledged" } : {}),
      commit: (tx) => wakeEnrolledSandboxJobs(tx, sandboxId, generation, ["launch"]),
    } satisfies JobResult;
  }

  const observation = dispatch?.kind === "reconcile" ? dispatch.observation : undefined;
  const observed = observation?.kind === "present" ? observation.machine.machineId : null;
  const known = target.provider_sandbox_id ?? target.journaled_id;
  const creatingAbsent =
    !known &&
    target.has_intent &&
    target.intent_operation === "create" &&
    target.intent_phase === "creating" &&
    !finalAttachment?.provisioning &&
    observation?.kind === "absent" &&
    now() >= new Date(target.dispatch_ended_at).getTime() + CREATE_ABSENCE_GRACE_MS;
  if (
    (target.provider_sandbox_id && target.journaled_id && target.provider_sandbox_id !== target.journaled_id) ||
    (known && observed && known !== observed) ||
    (!known &&
      (target.has_intent
        ? !creatingAbsent &&
          (!observed || observation?.kind !== "present" || observation.receipt?.operation !== "create")
        : observed !== null))
  ) {
    return {
      status: "retry",
      after: new Date(now() + LAUNCH_RECONCILE_DELAY_MS),
      outcome: RECONCILING_ALLOCATION,
    } satisfies JobResult;
  }

  if (creatingAbsent) {
    const cleared = await withJobLease(sql, job, (tx) => clearUnboundCreatingModalMachine(tx, job));
    if (!cleared) throw new Error("Modal launch intent changed before absence settlement.");
  }

  if (!known && observed) {
    const adopted = await withJobLease(sql, job, (tx) => adoptObservedModalAllocation(tx, job, observed));
    if (!adopted) throw new Error("Modal launch observation could not be adopted before cleanup.");
  }

  return {
    status: "fail",
    reason: MODAL_LAUNCH_FAILURE,
    async commit(tx) {
      const current = await readEnrolment(tx);
      if (durable && (await actorTarget(tx, "failed"))?.machine_id !== (known ?? observed))
        throw new Error("Durable launch attachment changed before settlement.");
      if (!current?.starting || current.enrolled) throw new Error("Modal launch settlement target changed.");
      const transition = await transitionSandbox(tx, {
        sandboxId,
        expectedGeneration: generation,
        fromStates: ["starting"],
        toState: "failed",
        actor: "lifecycle_runner",
        code: MODAL_LAUNCH_FAILURE,
        effects: [],
      });
      if (transition.kind !== "applied") throw new Error("Modal launch failure lost its generation.");
      await clearStartingModalStop(tx, sandboxId, generation);
      await createJobsStore(sql, encryptionKey).enqueue(
        "delete",
        sandboxId,
        generation,
        "modal-launch-failure",
        {
          launchJobId: job.id,
          machineId: known ?? observed,
          ...boatAuthorityPayload(job.payload),
        },
        {
          orgId: target.org_id,
          deadline: new Date(Date.now() + DELETE_DISPATCH_BUDGET_MS),
          maxAttempts: job.max_attempts,
        },
        tx,
      );
      await wakeSandboxJobs(tx, sandboxId, [MODAL_INITIAL_TURN], generation);
    },
  } satisfies JobResult;
}

async function dispatchModalLaunch(
  sql: Sql,
  job: Job,
  context: DispatchContext,
  plan: ModalLaunchPlan,
  {
    sandboxId,
    generation,
    awaitingEnrolment,
    handoffStaged,
    ticketIssued,
    replayingTicket,
    creatingAbsenceEligible,
  }: Pick<MachineIncarnation, "sandboxId" | "generation"> & {
    awaitingEnrolment: boolean;
    handoffStaged: boolean;
    ticketIssued: boolean;
    replayingTicket: boolean;
    creatingAbsenceEligible: boolean;
  },
  resolveRuntimeTicket: (
    request: Parameters<PrepareModalTicket>[0],
    preparation: Awaited<ReturnType<ModalLaunchPlan["prepareRuntimeTicket"]>>,
    handoff: ModalLaunchHandoff | undefined,
    physicalExpiry?: number,
    lockExtra?: (tx: Sql) => Promise<void>,
  ) => ReturnType<PrepareModalTicket>,
  launchAuthorized: (tx: Sql) => Promise<boolean>,
  actorTarget: (tx: Sql) => ReturnType<typeof durableModalLaunchTarget>,
) {
  const { signal, canDispatch } = context;
  const incarnation = { sandboxId, generation, signal };
  const reconciliationOnly =
    typeof job.outcome === "object" &&
    job.outcome !== null &&
    "result" in job.outcome &&
    job.outcome.result === RECONCILING_ALLOCATION;
  const boat = "boat" in plan;
  type Target = { provider_sandbox_id: string | null; owned: boolean };
  const ownership = "j.sandbox_id=s.id and j.org_id=s.org_id and j.request_owner_id=s.owner_id";
  const eligible = `s.stop_requested_at is null and s.deleted_at is null and s.expires_at>clock_timestamp()
    and s.status='starting' and (s.runtime_transport='dialout' or s.boat_runtime)`;
  const boatTarget = async (tx: Sql) => {
    if (!boat) return;
    const {
      rows: [row],
    } = await tx.query<Target>(
      `select s.provider_sandbox_id,${ownedLaunchAccount} as owned from public.sandboxes s
       join public.jobs j on j.id=$2 and ${ownership}
       join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
       where s.id=$1 and s.provider='boat' and ${eligible}
         for share of m`,
      [sandboxId, job.id],
    );
    if (
      row &&
      row.owned &&
      (await plan.canUseModalCredential(tx)) &&
      (await canDispatch(tx)) &&
      (await launchAuthorized(tx))
    )
      return row;
  };
  const modalTarget = async (tx: Sql) => {
    if (boat || signal.aborted) return;
    const { id, version } = await plan.modalCredential();
    const { credentialScope, credentialOwnerId } = plan.placement.managementAuthority;
    const readTarget = async () =>
      (
        await queryWithJobLease<Target & { owner_member: boolean; dispatchable: boolean }>(
          tx,
          job,
          `, member as materialized (
         select s.provider_sandbox_id, (s.credential_id is null or ${ownedLaunchAccount}) as owned, exists (
           select 1 from public.members m where m.org_id=j.org_id and m.user_id=j.request_owner_id for share of m
         ) as owner_member
         from locked_sandbox s join locked_job j on ${ownership}
         where ${eligible} and s.provider='modal' and j.lease_until>clock_timestamp()
       ), credential as materialized (
         select expires_at from public.credentials
         where id=$6 and version=$7 and kind='modal' and scope=$8 and owner_id=$9 and status='active'
           and (select owner_member from member)
         for share
       )
       select member.*, case when exists (
         select 1 from credential where expires_at is null or expires_at>clock_timestamp()
       ) then exists (
         select 1 from locked_job j
         where j.lease_owner=$10 and j.lease_until>clock_timestamp() and j.attempts<=j.max_attempts
           and (j.deadline_at is null or j.deadline_at>clock_timestamp())
       ) else false end as dispatchable from member`,
          [id, version, credentialScope, credentialOwnerId, job.lease_owner ?? null],
        )
      ).rows[0];
    let row = await readTarget();
    // WARNING: The membership snapshot may predate acquisition of the sandbox lock.
    if (row && !row.owner_member) row = await readTarget();
    if (row?.dispatchable && row.owned && !signal.aborted && (await launchAuthorized(tx))) return row;
  };
  const withDispatchTarget = <T>(work: (tx: Sql, row: Target | undefined) => T | Promise<T>) => {
    if (boat) return withJobLease(sql, job, async (tx) => work(tx, await boatTarget(tx)));
    if (!sql.transaction) throw new Error("Job checkpoint requires a transaction.");
    return sql.transaction(async (tx) => work(tx, await modalTarget(tx)));
  };
  const target = () => withDispatchTarget((_tx, row) => row);
  const recovering = hasModalMachineJournal(job);
  const deferred = { kind: "dispatch_deferred" } as const;
  async function canDeferPreparation(machineId: string) {
    const current = await beforeProviderMutation(context, true, target);
    return current === "deferred" || current?.provider_sandbox_id === machineId;
  }
  let recoveredAllocation = false;
  let ticketResolutionStarted = false;
  const preparationDeferred = new Error("Modal runtime ticket preparation deferred.");
  const storeJournal = createJobsStore(sql).modalLaunchJournal(job, (write) =>
    withDispatchTarget(async (tx, row) => row?.provider_sandbox_id === null && write(tx)),
  );
  const durable = !boat && !!plan.allocation.durableVolume;
  const dispatchRevoked = new Error("Durable allocation is no longer authorized.");
  const unknown = { kind: "reconcile", observation: { kind: "unknown" } } as const;
  const absent = { kind: "reconcile", observation: { kind: "absent" } } as const;
  const volume = !boat && plan.allocation.durableVolume;
  const service = !boat && plan.machine.client.volumes;
  type Volume = Awaited<ReturnType<NonNullable<ModalMachineOptions["client"]["volumes"]>["fromName"]>>;
  let existing: Volume | undefined;
  let volumeIssued = false;
  let volumeReady = false;
  let freshVolume: VolumeCheckpoint = null;
  const authorizeVolume = (checkpoint: NonNullable<VolumeCheckpoint>) =>
    withDispatchTarget(async (tx, row) => {
      if (row?.provider_sandbox_id !== null) return false;
      const { rows } = await tx.query(
        `select id from public.jobs where id=$1 and lease_epoch=$2 and lease_until>clock_timestamp()
          and deadline_at>clock_timestamp() and outcome->'modal_machine'=$3::jsonb`,
        [job.id, job.lease_epoch, JSON.stringify(checkpoint)],
      );
      return rows.length === 1 && !signal.aborted;
    });
  const lookupVolume = async () => {
    if (boat || !volume || !service) throw new Error("Durable volume service unavailable.");
    signal.throwIfAborted();
    try {
      return await service.fromName(volume.name, {
        environment: plan.machine.binding.environment,
        createIfMissing: false,
      });
    } catch (error) {
      if (modalError(error).code !== "not_found") throw error;
    }
  };
  // WARNING: The adapter requests create-if-missing even for retained storage and replay.
  const launchClient = (client: ModalMachineOptions["client"]) => {
    if (!volume || !service) return client;
    const fromName: typeof service.fromName = async (name, options) => {
      if (!options?.createIfMissing) return service.fromName(name, options);
      const checkpoint = freshVolume ?? pendingVolume?.checkpoint;
      if (name !== volume.name || !checkpoint || !(await authorizeVolume(checkpoint))) throw dispatchRevoked;
      signal.throwIfAborted();
      if (existing) return existing;
      if (!freshVolume || volumeIssued) throw dispatchRevoked;
      volumeIssued = true;
      const created = await service.fromName(name, options);
      signal.throwIfAborted();
      if (!(await authorizeVolume(checkpoint))) throw dispatchRevoked;
      return created;
    };
    return {
      ...client,
      volumes: new Proxy(service, {
        get: (source, key) => (key === "fromName" ? fromName : Reflect.get(source, key)),
      }),
    };
  };
  const retireVolume = async (checkpoint: NonNullable<VolumeCheckpoint>) => {
    const cleared = await withJobLease(
      sql,
      job,
      async (tx) => (await actorTarget(tx))?.provisioning && clearUnboundCreatingModalMachine(tx, job, checkpoint),
    );
    return cleared ? absent : unknown;
  };
  const journal: typeof storeJournal = durable
    ? {
        read: storeJournal.read,
        async compareAndSet(key, revision, next) {
          if (next.phase !== "creating") return storeJournal.compareAndSet(key, revision, next);
          if (next.durableVolume === "provisioning") {
            if (revision !== undefined || recovering || !(await target())) throw dispatchRevoked;
            existing = await lookupVolume();
            signal.throwIfAborted();
            if (!existing && (await actorTarget(sql))?.retained !== false) throw dispatchRevoked;
            const entry = { ...next, volumeBaseline: existing ? "present" : "absent", volumeEpoch: job.lease_epoch };
            // WARNING: A lost commit reply still needs the exact proposal to prove non-dispatch.
            freshVolume = { key, entry };
            if (!(await storeJournal.compareAndSet(key, revision, entry))) {
              freshVolume = null;
              return false;
            }
            return true;
          }
          if (!(await target())) throw dispatchRevoked;
          if (!(await storeJournal.compareAndSet(key, revision, next))) return false;
          if ((await target())?.provider_sandbox_id !== null) throw dispatchRevoked;
          volumeReady = true;
          return true;
        },
      }
    : storeJournal;
  const modalTicket = {
    async resolveRuntimeTicket(request: Parameters<PrepareModalTicket>[0]) {
      if ("boat" in plan) throw new Error("Modal ticket preparation requires Modal placement.");
      ticketResolutionStarted = true;
      if (ticketIssued && !handoffStaged)
        throw new ModalBootstrapRefused("Modal bootstrap ticket lacks a prepared handoff.");
      if (awaitingEnrolment && !replayingTicket) return null;
      const { preparation, handoff } = await (async () => {
        const preparation = await plan.prepareRuntimeTicket(request);
        const handoff =
          !handoffStaged && (await target())?.provider_sandbox_id === request.machineId
            ? await prepareModalLaunchHandoff(
                request,
                plan.machine,
                plan.placement,
                plan.allocation,
                plan.computeExpiresAt,
                signal,
              )
            : undefined;
        return { preparation, handoff };
      })().catch(async (error: unknown) => {
        if (recoveredAllocation && (await canDeferPreparation(request.machineId))) throw preparationDeferred;
        throw error;
      });
      const canDeferReplay = recoveredAllocation && replayingTicket;
      const ticket = await beforeProviderMutation(context, canDeferReplay, async () => {
        const modalCred = !replayingTicket ? await plan.modalCredential() : undefined;
        const lockModalCredential = modalCred
          ? async (tx: Sql) => {
              const { credentialScope, credentialOwnerId } = plan.placement.managementAuthority;
              const { rows } = await tx.query(
                `select 1 from public.credentials
                 where id=$1 and version=$2 and kind='modal' and scope=$3 and owner_id=$4
                   and status='active' and (expires_at is null or expires_at>clock_timestamp())
                 for share`,
                [modalCred.id, modalCred.version, credentialScope, credentialOwnerId],
              );
              if (!rows.length) throw new ModalBootstrapRefused("Modal bootstrap dispatch is no longer authorized.");
            }
          : undefined;
        return resolveRuntimeTicket(request, preparation, handoff, undefined, lockModalCredential);
      });
      if (ticket === "deferred") throw preparationDeferred;
      if (!ticket) return null;
      if (replayingTicket || durable) {
        const authorized = await beforeProviderMutation(context, canDeferReplay, target);
        if (authorized === "deferred") throw preparationDeferred;
        if (authorized?.provider_sandbox_id !== request.machineId)
          throw new ModalBootstrapRefused("Modal bootstrap dispatch is no longer authorized.");
      }
      return ticket;
    },
  };
  const machine = boat
    ? plan.machine(
        async (request, expiry) => {
          ticketResolutionStarted = true;
          if (awaitingEnrolment && !replayingTicket) return null;
          const preparation = await plan.prepareRuntimeTicket({ ...request, bindingRef: plan.bindingRef });
          return resolveRuntimeTicket({ ...request, bindingRef: plan.bindingRef }, preparation, undefined, expiry);
        },
        async () => {
          if (!(await target())) throw new ModalBootstrapRefused("Boat launch dispatch is no longer authorized.");
        },
      )
    : createModalMachine({
        ...plan.machine,
        client: launchClient(plan.machine.client),
        journal,
        ...modalTicket,
        creatingAbsenceEligible,
        fallbackDurableVolumeMountPath: plan.allocation.durableVolume?.mountPath,
      });
  const reconcile = async () => {
    if (durable) {
      const attachment = await actorTarget(sql);
      if (!attachment || attachment.provisioning || (attachment.archived && (attachment.machine_id || !recovering)))
        return unknown;
    }
    return { kind: "reconcile", observation: await machine.observe(incarnation) } as const;
  };

  const current = reconciliationOnly ? undefined : await beforeProviderMutation(context, recovering, target);
  if (current === "deferred") return deferred;
  const pendingVolume = durable && recovering ? await actorTarget(sql) : undefined;
  if (pendingVolume?.provisioning && !boat) {
    const { checkpoint } = pendingVolume;
    const { client, binding, appName, deploymentId } = plan.machine;
    // WARNING: A legacy intent can have multiple outstanding writers even when the volume exists.
    if (
      !checkpoint ||
      !retainedProvisioning(checkpoint, job, plan.allocation) ||
      checkpoint.key !== modalPhysicalKey(binding.appId, deploymentId, sandboxId, generation)
    )
      return unknown;
    if (!current) return retireVolume(checkpoint);
    signal.throwIfAborted();
    const app = await client.apps.fromName(appName, { environment: binding.environment, createIfMissing: false });
    if (app.appId !== binding.appId || !(await actorTarget(sql))?.provisioning) return unknown;
    existing = await lookupVolume();
    if (!existing) return unknown;
    if (!(await target())) return retireVolume(checkpoint);
  }
  if (!current) return reconcile();

  const machineId = current.provider_sandbox_id;
  let authorizedMachineId = machineId;
  const observed =
    job.attempts > 1 && !pendingVolume?.provisioning
      ? await machine.observe({ ...incarnation, ...(machineId ? { machineId } : {}) })
      : undefined;
  if (observed) {
    const confirmed = await beforeProviderMutation(context, recovering, target);
    if (confirmed === "deferred") return deferred;
    if (!confirmed) return { kind: "reconcile", observation: observed } as const;
    authorizedMachineId = confirmed.provider_sandbox_id;
    if (observed.kind === "unknown" || (machineId && observed.kind === "absent"))
      return { kind: "dispatch_deferred" } as const;
  }

  let allocated: MachineIdentity;
  if (machineId) {
    allocated = { sandboxId, generation, machineId };
  } else {
    signal.throwIfAborted();
    if (observed?.kind === "present" && observed.receipt?.operation !== "create")
      return { kind: "dispatch_deferred" } as const;
    let freshCreateIntent = !boat && observed?.kind !== "present" && !hasModalMachineJournal(job);
    if (boat && observed?.kind !== "present") {
      const entry = await journal.read(plan.bindingRef);
      if (
        !entry &&
        !(await journal.compareAndSet(plan.bindingRef, undefined, {
          revision: 1,
          operation: "create",
          phase: "creating",
          intent: plan.bindingRef,
        }))
      )
        return deferred;
      freshCreateIntent = !entry;
    }
    try {
      allocated =
        observed?.kind === "present" ? observed.machine : await machine.create({ ...plan.allocation, ...incarnation });
    } catch (error) {
      const refused = freshCreateIntent && isNonMutatingProviderRefusal(boat ? error : modalError(error));
      if (freshVolume && !volumeReady) {
        if (!volumeIssued || error === dispatchRevoked || (refused && modalError(error).code !== "not_found"))
          return retireVolume(freshVolume);
        throw error;
      }
      if (error === dispatchRevoked) return reconcile();
      if (!refused || !(await withJobLease(sql, job, (tx) => clearUnboundCreatingModalMachine(tx, job)))) throw error;
      return { kind: "reconcile", observation: { kind: "absent" } } as const;
    }
    if (allocated.sandboxId !== sandboxId || allocated.generation !== generation)
      throw new Error("Modal launch changed the machine incarnation.");
    const bound = await beforeProviderMutation(context, observed?.kind === "present", () =>
      withDispatchTarget(async (tx, row) => {
        if (row?.provider_sandbox_id !== null) return false;
        if (
          (boat || observed?.kind === "present") &&
          !(await adoptObservedModalAllocation(tx, job, allocated.machineId))
        )
          return false;
        return bindModalLaunchMachine(tx, allocated, boat ? "boat" : "modal");
      }),
    );
    if (bound === "deferred") return deferred;
    if (!bound) return observed?.kind === "present" ? { kind: "reconcile", observation: observed } : reconcile();
    authorizedMachineId = allocated.machineId;
  }

  if (observed?.kind === "present" && observed.phase === "stopped")
    return { kind: "reconcile", observation: observed } as const;
  recoveredAllocation = machineId !== null || observed?.kind === "present";
  if (
    authorizedMachineId !== allocated.machineId ||
    (durable && (await target())?.provider_sandbox_id !== allocated.machineId)
  )
    return reconcile();
  signal.throwIfAborted();
  try {
    await machine.bootstrap({ ...allocated, signal, bindingRef: plan.bindingRef });
  } catch (error) {
    if (error === preparationDeferred) return { kind: "dispatch_deferred" } as const;
    if (
      recoveredAllocation &&
      !ticketResolutionStarted &&
      (!(error instanceof ProviderError) || error.retryable) &&
      (await canDeferPreparation(allocated.machineId))
    ) {
      return { kind: "dispatch_deferred" } as const;
    }
    throw error;
  }
  return { kind: "bootstrapped" } as const;
}

export function createModalLaunchCleanupJob(sql: Sql, openMachine: OpenModalMachine) {
  return {
    concurrency: 4,
    async run(job, context) {
      let machine: Awaited<ReturnType<typeof openMachine>> | undefined;
      try {
        return await runFailedModalLaunchDelete(sql, job, context, async () => {
          const {
            rows: [app],
          } = await sql.query<{
            workspace: string;
            environment: string;
            app_id: string;
            app_name: string;
            authority_scope: "org" | "user";
            authority_owner_id: string;
          }>(
            `select g.modal_workspace as workspace, a.environment, a.app_id, a.app_name,
                    a.authority_scope, a.authority_owner_id
             from public.sandboxes s
             join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id and g.provider='modal'
             join public.modal_server_apps a on a.org_id=s.org_id
               and a.app_id=g.modal_app_id and a.environment=g.modal_environment
             where s.id=$1 and s.lifecycle_generation=$2 and (
               (a.authority_scope='org' and a.authority_owner_id=s.org_id)
               or (a.authority_scope='user' and a.authority_owner_id=s.owner_id)
             )`,
            [job.sandbox_id, job.generation],
          );
          if (!app) throw new Error("Modal cleanup App authority is unavailable.");
          context.signal.throwIfAborted();
          machine = await openMachine(
            {
              binding: { workspace: app.workspace, environment: app.environment, appId: app.app_id },
              appName: app.app_name,
              credentialScope: app.authority_scope,
              credentialOwnerId: app.authority_owner_id,
            },
            context.signal,
          );
          return machine;
        });
      } finally {
        machine?.close();
      }
    },
  } satisfies JobKind;
}

const uniqueLaunch = `not exists (
  select 1 from public.jobs other where other.kind='launch' and other.sandbox_id=s.id
    and other.generation=s.lifecycle_generation and other.id<>j.id
)`;

export async function settleEnrolledBoatLaunchFailure(
  tx: Sql,
  encryptionKey: string,
  sandboxId: string,
  generation: string,
) {
  const {
    rows: [target],
  } = await tx.query<{ id: string; org_id: string; machine_id: string; boat: BoatAuthority }>(
    `select j.id,s.org_id,s.provider_sandbox_id as machine_id,j.outcome->'boat_authority' as boat
     from public.sandboxes s join public.jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation
       and j.org_id=s.org_id and j.request_owner_id=s.owner_id and j.kind='launch'
     where s.id=$1 and s.lifecycle_generation=$2 and s.boat_runtime and s.status in ('ready','running')
       and j.state in ('queued','leased','done') and ${uniqueLaunch}
       and j.outcome ? 'boat_authority' and j.outcome #>> '{modal_machine,entry,machineId}'=s.provider_sandbox_id
     for update of s,j`,
    [sandboxId, generation],
  );
  if (!target) return false;
  const failed = await transitionSandbox(tx, {
    sandboxId,
    expectedGeneration: Number(generation),
    fromStates: ["ready", "running"],
    toState: "failed",
    actor: "lifecycle_runner",
    code: MODAL_LAUNCH_FAILURE,
    effects: [],
  });
  if (failed.kind !== "applied") throw new RuntimeEnrolmentDenied();
  await createJobsStore(tx, encryptionKey).enqueue(
    "delete",
    sandboxId,
    Number(generation),
    "modal-launch-failure",
    { launchJobId: target.id, machineId: target.machine_id, boat: target.boat },
    { orgId: target.org_id, deadline: new Date(Date.now() + DELETE_DISPATCH_BUDGET_MS), maxAttempts: 3 },
    tx,
  );
  return true;
}

const cleanupPayload = z.strictObject({
  launchJobId: z.uuid(),
  machineId: z.string().min(1).nullable(),
  boat: boatAuthority.optional(),
});

// WARNING: Only the commit callback runs after complete_job clears the locked delete lease in this transaction.
export async function lockLaunchCleanupBinding(tx: Sql, job: Job, settling = false) {
  const parsed = cleanupPayload.safeParse(job.payload);
  if (job.kind !== "delete" || !job.lease_owner || !parsed.success) return;
  const { launchJobId, machineId, boat } = parsed.data;
  const { rows } = await tx.query<{
    provider: string;
    boat_runtime: boolean;
    runtime_transport: string | null;
    authority: BoatAuthority | null;
    ownership: string;
    key: string | null;
    source: string | null;
    deleted: boolean;
  }>(
    `select s.provider,s.boat_runtime,s.runtime_transport,
            jsonb_build_array(s.org_id,s.owner_id,d.actor_id,d.generation,s.provider_sandbox_id,
              g.modal_workspace,app.environment,app.app_id,app.authority_scope,app.authority_owner_id)::text as ownership,
            source.evidence #>> '{modal_machine,key}' as key,source.evidence->'boat_authority' as authority,
            case when s.boat_runtime and source.evidence->'boat_authority' is null then encode(j.payload_enc,'hex') end as source,
            s.stopped_at is not null or coalesce(entry->>'phase'='deleted',false) as deleted
     from public.sandboxes s
     join public.jobs cleanup on cleanup.id=$2 and cleanup.org_id=s.org_id and cleanup.kind='delete'
       and cleanup.sandbox_id=s.id and cleanup.generation=s.lifecycle_generation and cleanup.request_owner_id is null
       and cleanup.idem_key=replace(json_build_array('internal',s.org_id,'delete',s.id,s.lifecycle_generation,'modal-launch-failure')::text,', ',',')
     join public.jobs j on j.id=$3 and j.kind='launch' and j.sandbox_id=s.id and j.generation=s.lifecycle_generation
       and j.org_id=s.org_id and j.request_owner_id=s.owner_id
     left join public.durable_agent_sandboxes d on d.sandbox_id=s.id
     left join public.durable_agents a on a.id=d.actor_id and a.org_id=d.org_id and a.org_id=s.org_id
       and a.owner_id=s.owner_id and a.provider=s.provider::text
     left join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id and g.provider=s.provider
     left join public.modal_server_apps app on app.org_id=s.org_id and app.app_id=g.modal_app_id
       and app.environment=g.modal_environment
     cross join lateral (select case when j.state='failed' then j.outcome->'evidence' else j.outcome end as evidence) source
     cross join lateral (select source.evidence #> '{modal_machine,entry}' as entry) journal
     where s.id=$1 and s.lifecycle_generation=$6 and s.deleted_at is null and s.stop_requested_at is null
       and s.status='failed' and s.status_reason=$5 and ${uniqueLaunch}
       and (d.actor_id is null or (a.id is not null and ${attachedActor}))
       and (not coalesce(entry ? 'durableVolume',false) or a.id is not null)
       and cleanup.lease_epoch=$7 and (case when $9 then cleanup.state='done' else
          cleanup.state='leased' and cleanup.lease_owner=$8 and cleanup.lease_until>clock_timestamp() end)
       and ((j.state='failed' and j.outcome->>'reason'=$5 and j.outcome ? 'evidence' and not j.outcome ? 'modal_machine')
         or (s.boat_runtime and j.state in ('queued','done') and s.provider_sandbox_id=$4 and j.outcome ? 'boat_authority'))
       and (s.provider_sandbox_id is null or s.provider_sandbox_id=$4)
       and (($4::text is null and source.evidence->'modal_machine' is null)
         or (source.evidence #>> '{modal_machine,key}'<>'' and entry->>'operation'='create' and entry->>'machineId'=$4
           and (entry->>'phase'='allocated' or (not s.boat_runtime and entry->>'phase' in ('deleting','deleted')
             and entry->>'deleteScope'='physical-only'))))
     for update of j`,
    [
      job.sandbox_id,
      job.id,
      launchJobId,
      machineId,
      MODAL_LAUNCH_FAILURE,
      job.generation,
      job.lease_epoch,
      job.lease_owner,
      settling,
    ],
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || !isSandboxPlacementProvider(row.provider)) return;
  const placement = runtimeBridgeProfile(row.provider)?.placement;
  if (placement === "boat-runtime") {
    if (!row.boat_runtime || !boat || (machineId && (row.key !== launchJobId || (!row.authority && !row.source))))
      return;
    if (row.authority && (boat.scope !== row.authority.scope || boat.backendId !== row.authority.backendId)) return;
  } else if (
    placement !== "dialout" ||
    row.boat_runtime ||
    row.runtime_transport !== "dialout" ||
    row.authority ||
    boat
  )
    return;
  return {
    provider: row.provider,
    placement,
    launchJobId,
    machineId,
    deleted: row.deleted,
    ownership: row.ownership,
    key: row.key,
    source: row.source,
    boat,
  };
}

export async function runFailedModalLaunchDelete(
  sql: Sql,
  job: Job,
  context: DispatchContext,
  prepareMachine: (() => Promise<ModalMachineRuntime>) | undefined,
  boat?: {
    encryptionKey: string;
    open: (authorize: () => Promise<void>, authority: BoatAuthority) => Promise<Machine>;
  },
) {
  const sandboxId = job.sandbox_id;
  const generation = Number(job.generation);
  if (
    job.kind !== "delete" ||
    !sandboxId ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !cleanupPayload.safeParse(job.payload).success
  )
    return { status: "fail", reason: "invalid_modal_launch_cleanup" } satisfies JobResult;

  const current = await withJobLease(sql, job, (tx) => lockLaunchCleanupBinding(tx, job));
  if (!current || current.placement !== (boat ? "boat-runtime" : "dialout"))
    return { status: "fail", reason: "modal_launch_cleanup_target_changed" } satisfies JobResult;
  context.signal.throwIfAborted();
  const { provider, launchJobId, machineId } = current;
  const isCurrent = async (tx: Sql, settling = false) => {
    const target = await lockLaunchCleanupBinding(tx, job, settling);
    return (
      target?.provider === provider &&
      target.launchJobId === launchJobId &&
      target.machineId === machineId &&
      target.ownership === current.ownership &&
      target.key === current.key &&
      target.source === current.source &&
      (settling ? !current.deleted || target.deleted : !target.deleted)
    );
  };
  const confirmed = {
    status: "done",
    async commit(tx) {
      if (!(await isCurrent(tx, true))) throw new Error("Launch cleanup source changed before settlement.");
      await recordFailedModalLaunchExit(tx, sandboxId, generation, provider);
    },
  } satisfies JobResult;
  if (machineId === null || current.deleted) return confirmed;

  const mayDispatch = () => withJobLease(sql, job, async (tx) => (await isCurrent(tx)) && context.canDispatch(tx));
  const dispatchRevoked = new Error("Modal cleanup dispatch is no longer authorized.");
  const unconfirmed = { status: "fail", reason: "modal_launch_cleanup_unconfirmed" } satisfies JobResult;
  const target = { sandboxId, generation, machineId, signal: context.signal };
  if (boat) {
    if (!current.boat) return unconfirmed;
    const retryObservation = async () => {
      context.signal.throwIfAborted();
      const dispatch = await mayDispatch();
      context.signal.throwIfAborted();
      if (dispatch === undefined) throw dispatchRevoked;
      if (!dispatch || job.attempts >= job.max_attempts) return unconfirmed;
      return { status: "retry", after: new Date(Date.now() + LAUNCH_RECONCILE_DELAY_MS) } satisfies JobResult;
    };
    let machine: Machine;
    try {
      if (current.source) {
        const source = await decryptSecret(Uint8Array.from(Buffer.from(current.source, "hex")), boat.encryptionKey);
        const admitted = boatLaunchPayload.safeParse(JSON.parse(source));
        if (
          !admitted.success ||
          admitted.data.boat.scope !== current.boat.scope ||
          admitted.data.boat.backendId !== current.boat.backendId
        )
          return unconfirmed;
      }
      context.signal.throwIfAborted();
      machine = await boat.open(async () => {
        if (!(await mayDispatch())) throw dispatchRevoked;
      }, current.boat);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      return retryObservation();
    }
    context.signal.throwIfAborted();
    const observed = await machine.observe(target);
    context.signal.throwIfAborted();
    if (observed.kind === "absent") return confirmed;
    if (observed.kind === "unknown") return retryObservation();
    if (
      observed.machine.sandboxId !== sandboxId ||
      observed.machine.generation !== generation ||
      observed.machine.machineId !== machineId
    )
      return unconfirmed;
    if (observed.phase === "stopped") return confirmed;
    if (!(await mayDispatch())) return unconfirmed;
    await machine.delete({ ...target, scope: "physical-only" });
    return confirmed;
  }
  if (!prepareMachine) throw new Error("Launch cleanup has no Machine placement.");
  let options: ModalMachineRuntime;
  try {
    options = await prepareMachine();
  } catch (error) {
    if (await mayDispatch()) throw error;
    context.signal.throwIfAborted();
    return unconfirmed;
  }
  const machine = createModalMachine({
    ...options,
    client: {
      apps: options.client.apps,
      images: options.client.images,
      cpClient: options.client.cpClient,
      sandboxes: guardModalTermination(options.client.sandboxes, async () => {
        if (!(await mayDispatch())) throw dispatchRevoked;
        context.signal.throwIfAborted();
      }),
    },
    journal: createJobsStore(sql).modalFailedLaunchJournal(job, launchJobId, isCurrent, context.canDispatch),
  });
  const dispatch = await mayDispatch();
  context.signal.throwIfAborted();
  if (dispatch) {
    try {
      await machine.delete({ ...target, scope: "physical-only" });
      return confirmed;
    } catch (error) {
      if (error !== dispatchRevoked) throw error;
    }
  }

  const observed = await machine.observe(target);
  if (
    (observed.kind === "absent" && observed.receipt?.operation === "delete") ||
    (observed.kind === "present" && observed.phase === "stopped")
  )
    return confirmed;
  return unconfirmed;
}

function guardModalTermination(sandboxes: ModalMachineRuntime["client"]["sandboxes"], authorize: () => Promise<void>) {
  return new Proxy(sandboxes, {
    get(service, key) {
      if (key === "fromId") {
        return async (...args: Parameters<typeof service.fromId>) => {
          const sandbox = await service.fromId(...args);
          return new Proxy(sandbox, {
            get(instance, property) {
              if (property === "terminate") {
                return async (...params: Parameters<typeof instance.terminate>) => {
                  await authorize();
                  return instance.terminate(...params);
                };
              }
              const value = Reflect.get(instance, property, instance);
              return typeof value === "function" ? value.bind(instance) : value;
            },
          });
        };
      }
      const value = Reflect.get(service, key, service);
      return typeof value === "function" ? value.bind(service) : value;
    },
  });
}

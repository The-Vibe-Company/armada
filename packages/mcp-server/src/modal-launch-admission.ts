import type { GoldenActor, GoldenRecord, LaunchOptions, Sql } from "@armada/core";
import {
  GoldenError,
  LaunchError,
  type LaunchRequest,
  type LaunchStores,
  ProviderError,
  prepareGoldenLaunch,
  VaultError,
} from "@armada/core/server";
import { type ModalLaunchAdmission, replayModalLaunch } from "./jobs/modal-launch.ts";
import { requireLaunchAccountBinding } from "./launch-account-admission.ts";
import { preparePoolCandidates, readLaunchAccountDefault, readOrgFailoverPool } from "./launch-account-pool.ts";

import { checkpointGoldenLaunch } from "./request-timing.ts";
import { ChildLaunchNotAllocated } from "./sandbox-access-child-launch.ts";

export type AdmitModalLaunch = (
  actor: GoldenActor,
  golden: GoldenRecord,
  stores: Pick<LaunchStores, "goldens" | "sandboxes" | "skillDefaults">,
  request: LaunchRequest,
  admission?: {
    request?: ModalLaunchAdmission["request"];
    armadaAccess?: ModalLaunchAdmission["armadaAccess"];
    child?: { operation: NonNullable<ModalLaunchAdmission["child"]>; credentialVersion: number };
    pin?: {
      id: string;
      credentialVersion: number;
      thresholdPercent?: number;
      revalidate: NonNullable<ModalLaunchAdmission["revalidateTemplate"]>;
    };
  },
) => Promise<import("@armada/core/contract").ModalLaunchReceipt>;

const launchAuthority = {
  modal: async (_provider: import("@armada/core").Provider) => ({}),
  boat: async (provider: import("@armada/core").Provider) => {
    const management = await provider.managementIdentity?.();
    const backendId = (await provider.backendIdentity?.())?.id;
    if (!management || !backendId) throw new VaultError("unavailable", "Boat launch authority is unavailable.");
    return { boat: { scope: management.scope, backendId } };
  },
};

export function createModalLaunchAdmission(
  sql: Sql,
  placement: NonNullable<LaunchOptions["modalRuntimeDefault"]>,
  options: Pick<LaunchOptions, "extensionHeadroomSeconds">,
  admit: (input: ModalLaunchAdmission) => ReturnType<AdmitModalLaunch>,
) {
  const launch: AdmitModalLaunch = async (actor, golden, stores, request, admission) => {
    if (admission?.request) {
      const receipt = await replayModalLaunch(sql, actor, golden.id, admission.request, golden.provider);
      if (receipt) return receipt;
    }
    const { child, pin, armadaAccess } = admission ?? {};
    const provider = await placement.provider(actor, golden).catch((error: unknown) => {
      if (child) throw new ChildLaunchNotAllocated("preallocation_rejected", "provider_placement", error);
      throw error;
    });
    checkpointGoldenLaunch("provider_resolution");
    const credentials = placement.credentials;
    let repositories: Promise<void> | undefined;
    const prepare = async (candidate: LaunchRequest, version?: number) =>
      await prepareGoldenLaunch(
        provider,
        {
          ...stores,
          goldens: { ...stores.goldens, findByName: async () => [golden] },
          credentials: {
            ...credentials,
            async authorizeRepositories(...args) {
              repositories ??= credentials.authorizeRepositories?.(...args);
              await repositories;
            },
          },
          connections: placement.connections,
        },
        actor,
        candidate,
        {
          ...options,

          ...(armadaAccess || child ? { privateVisibility: true } : {}),
          ...(version !== undefined ? { credentialVersion: version } : {}),
        },
      );
    const preference =
      request.credentialId === undefined && !pin
        ? await readLaunchAccountDefault(sql, actor.userId, request.harness)
        : undefined;
    const orgPoolIds =
      request.credentialId === undefined && !pin && !preference?.credentialIds.length
        ? await readOrgFailoverPool(sql, actor.userId, actor.orgId, request.harness, preference?.credentialId)
        : undefined;
    const pool = preference?.credentialIds.length
      ? { harness: request.harness, credentialIds: preference.credentialIds, model: request.model ?? preference.model }
      : orgPoolIds?.length
        ? { harness: request.harness, credentialIds: orgPoolIds, model: request.model ?? preference?.model }
        : undefined;
    const allowOrgScope = Boolean(orgPoolIds?.length);
    const candidates = pool
      ? await preparePoolCandidates(
          sql,
          actor.userId,
          pool,
          async (credentialId, model) => prepare({ ...request, credentialId, model }),
          request.force,
          undefined,
          allowOrgScope ? actor.orgId : undefined,
        )
      : undefined;
    const plan = candidates
      ? candidates.values().next().value!
      : await prepare(request, pin?.credentialVersion ?? child?.credentialVersion);
    const prepared =
      candidates &&
      new Map(
        [...candidates].map(([id, candidate]) => [
          id,
          {
            ...candidate.choice,
            ...requireLaunchAccountBinding(candidate.credentials.binding),
            ...(candidate.credentials.usagePricing ? { usagePricing: candidate.credentials.usagePricing } : {}),
          },
        ]),
      );
    if (plan.golden.id !== golden.id) throw new VaultError("conflict", "Modal launch golden changed.");
    const binding = requireLaunchAccountBinding(plan.credentials.binding);
    if (
      child &&
      (binding.credentialId !== request.credentialId || binding.credentialVersion !== child.credentialVersion)
    )
      throw new ChildLaunchNotAllocated("preallocation_rejected", "named_account");
    const project = plan.resourceProject;
    checkpointGoldenLaunch("account_resolution");
    const management = await launchAuthority[golden.provider](provider);
    return admit({
      ...management,
      ...(pool && prepared
        ? { accountPool: { pool, prepared, ...(allowOrgScope ? { allowOrgScope: true } : {}) } }
        : {}),
      ...(plan.credentials.usagePricing ? { usagePricing: plan.credentials.usagePricing } : {}),
      ...(request.force ? { force: true } : {}),
      orgId: actor.orgId,
      ownerId: actor.userId,
      sandbox: {
        ...binding,
        goldenId: golden.id,
        harness: plan.harness,
        ...plan.choice,
        repositoryDir: plan.repositoryDir,
        machineSize: plan.machineSize,
        effectiveTtlSeconds: plan.ttlSeconds,
        visibility: plan.visibility,
        ...(project
          ? { resourceProject: { version: 1, url: project.url, branch: project.branch, dir: project.dir } }
          : {}),
        ...(request.ttlSeconds === undefined ? {} : { requestedTtlSeconds: request.ttlSeconds }),
        ...(request.stopWhenWorkMerged === undefined ? {} : { stopWhenWorkMerged: request.stopWhenWorkMerged }),
        ...(request.stopOnIdleSeconds === undefined ? {} : { stopOnIdleSeconds: request.stopOnIdleSeconds }),
        ...(request.externalRef === undefined ? {} : { externalRef: request.externalRef }),
      },
      allocation: {
        source: { kind: "snapshot", ref: plan.snapshot },
        computeTtlSeconds: plan.allocationTtlSeconds,
      },
      ...(admission?.request ? { request: admission.request } : {}),
      ...(armadaAccess ? { armadaAccess } : {}),
      ...(child ? { child: child.operation } : {}),
      ...(pin ? { templateReceiptId: pin.id, revalidateTemplate: pin.revalidate } : {}),
      ...(pin?.thresholdPercent !== undefined ? { thresholdPercent: pin.thresholdPercent } : {}),
      ...(plan.prompt === undefined ? {} : { initialPrompt: plan.prompt }),
      ...(request.connections === undefined ? {} : { connections: request.connections }),
      ...(plan.request.skills ? { resolvedSkills: plan.request.skills } : {}),
      deadline: new Date(Date.now() + 15 * 60_000),
      maxAttempts: 3,
    });
  };
  const admitLaunch: AdmitModalLaunch = async (...args) => {
    try {
      return await launch(...args);
    } catch (error) {
      if (
        args[4]?.child &&
        (error instanceof GoldenError ||
          error instanceof LaunchError ||
          error instanceof ProviderError ||
          error instanceof VaultError)
      )
        throw new ChildLaunchNotAllocated("preallocation_rejected", "launch_admission", error);
      throw error;
    }
  };
  return admitLaunch;
}

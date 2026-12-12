import type { ProviderResourceObservation, Sql } from "@armada/core";
import { type Machine, scopeKey } from "@armada/provider-modal";
import { validateProviderResourceObservation } from "../../core/src/resource-validation.ts";
import type { Caller } from "./caller.ts";
import type { SandboxView } from "./data.ts";
import { unresolvedModalLaunch, unresolvedResume } from "./modal-launch-handoff.ts";
import { supportsResourceSampling } from "./provider-runtime-admission.ts";
import { resourceSql } from "./resource-sql.ts";
import { createRuntimeCommands, RuntimeCommandRefused, readRuntimeCommandSuccess } from "./runtime-commands.ts";
import { createRuntimeEnrolments } from "./runtime-enrolment.ts";
import { consumeRuntimeRead } from "./runtime-reads.ts";
import { RESOURCE_SAMPLING_VISIBLE } from "./sandbox-lifecycle.ts";

export function createRuntimeResourceSampler(
  sql: Sql,
  key: string,
  clock?: Parameters<typeof createRuntimeCommands>[2] & { timeout(ms: number): AbortSignal },
) {
  return async (caller: Caller, sandbox: SandboxView, admission: string, request?: AbortSignal) => {
    const { modal, lifecycleGeneration, id, ownerId, providerSandboxId, orgId, visibility } = sandbox;
    if (
      !supportsResourceSampling(sandbox.provider) ||
      sandbox.modalTransport !== "dialout" ||
      !modal ||
      lifecycleGeneration === undefined
    )
      return null;
    request?.throwIfAborted();
    const now = clock ? () => clock.now() : Date.now;
    const deadline = now() + 5000;
    const timeout = clock?.timeout(5000) ?? AbortSignal.timeout(5000);
    const signal = request ? AbortSignal.any([request, timeout]) : timeout;
    const budget = { signal, expired: () => now() >= deadline };
    const limited = resourceSql(sql, budget);
    const authority = createRuntimeEnrolments(limited, key);
    const commands = createRuntimeCommands(authority, key, clock);
    const scope = { orgId, userId: ownerId, visibility, binding: modal };
    const source = scopeKey({ ...scope, visibility: sandbox.sourceGoldenVisibility });
    const check = () => {
      signal.throwIfAborted();
      if (now() >= deadline) throw new RuntimeCommandRefused();
    };
    const identity = async (tx: Sql, epoch: string) => {
      if (signal.aborted || now() >= deadline) return null;
      const bound = (
        await tx.query<{ record: Machine; authority_scope: "org" | "user"; authority_owner_id: string }>(
          `select vm.record,a.authority_scope,a.authority_owner_id
         from public.sandboxes s
         join public.runtime_enrolments r on r.sandbox_id=s.id and r.lifecycle_generation=s.lifecycle_generation
         join public.modal_machines vm on vm.id=s.provider_sandbox_id and vm.org_id=s.org_id
           and vm.owner_id=s.owner_id and vm.visibility=s.visibility and vm.scope=$7
         join public.goldens g on g.id=s.golden_id and g.org_id=s.org_id
         join public.modal_server_apps a on a.org_id=s.org_id and a.app_id=g.modal_app_id and a.environment=g.modal_environment
         where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3 and s.owner_id=$4 and s.provider_sandbox_id=$5
           and s.lifecycle_generation=$6 and s.runtime_transport='dialout' and s.status in ('ready','running')
           and s.stop_requested_at is null and s.deleted_at is null and s.expires_at>now()
           and not s.application_secret_tainted and not ${unresolvedModalLaunch("s")} and not ${unresolvedResume("s")}
           and s.resource_sampling_generation=s.lifecycle_generation and s.resource_sampling_claim_id=$8
           and s.resource_sampling_after>$9::timestamptz and (s.activity_until is null or s.activity_until<=$9::timestamptz)
           and (s.reconcile_lease_until is null or s.reconcile_lease_until<=$9::timestamptz)
           and r.runtime_hash is not null and r.epoch=$10
           and not exists(select 1 from public.runtime_checkpoints p where p.sandbox_id=s.id and p.epoch=r.epoch)
           and g.modal_app_id=$11 and g.modal_workspace=$12 and g.modal_environment=$13
           and s.source_golden_visibility=$14
         for share of vm,r,a skip locked`,
          [
            caller.orgs.map((org) => org.orgId),
            caller.userId,
            id,
            ownerId,
            providerSandboxId,
            lifecycleGeneration,
            scopeKey(scope),
            admission,
            new Date(now()).toISOString(),
            epoch,
            modal.appId,
            modal.workspace,
            modal.environment,
            sandbox.sourceGoldenVisibility,
          ],
        )
      ).rows[0];
      if (signal.aborted || now() >= deadline) return null;
      const vm = bound?.record;
      const evidence = vm?.runtimeEvidence;
      if (
        !bound ||
        !vm ||
        vm.golden !== false ||
        vm.commonRuntime !== true ||
        vm.phase !== "active" ||
        vm.quiesced ||
        vm.info?.id !== providerSandboxId ||
        vm.info.name !== id ||
        vm.launchUserId !== ownerId ||
        vm.runtimePolicy !== "explicit-vm-v1" ||
        evidence?.version !== 1 ||
        evidence.runtime !== "vm" ||
        !vm.physicalId ||
        evidence.physicalId !== vm.physicalId ||
        evidence.generation !== vm.generation ||
        !Number.isSafeInteger(vm.generation) ||
        vm.generation < 1 ||
        vm.sourceImage?.scopeKey !== source ||
        vm.managementAuthority?.credentialScope !== bound.authority_scope ||
        vm.managementAuthority.credentialOwnerId !== bound.authority_owner_id ||
        (bound.authority_scope === "org"
          ? bound.authority_owner_id !== orgId
          : bound.authority_owner_id !== caller.userId ||
            caller.userId !== ownerId ||
            sandbox.sourceGoldenVisibility !== "private")
      )
        return null;
      return { physicalId: vm.physicalId, generation: String(vm.generation), epoch };
    };
    check();
    const initial = await authority.withOwner(
      id,
      ownerId,
      (tx, session) => identity(tx, session.epoch),
      String(lifecycleGeneration),
    );
    if (!initial) return null;
    const { epoch, physicalId, generation } = initial;
    const current = async (tx: Sql) => {
      const vm = await identity(tx, epoch);
      return vm?.physicalId === physicalId && vm.generation === generation;
    };
    const requestId = `resources_${deadline}_${crypto.randomUUID()}`;
    const decode = (reply: Parameters<typeof readRuntimeCommandSuccess>[0]) => {
      const observation = {
        version: 1,
        providerSandboxId,
        physicalId,
        generation,
        scope: "dedicated-vm",
        runtimeProvenance: "modal-explicit-vm-v1",
        limitations: ["sampled-memory-not-peak", "hypervisor-throttling-unavailable"],
        reading: readRuntimeCommandSuccess(reply, epoch, requestId),
      };
      return validateProviderResourceObservation(observation) &&
        observation.reading.cpuLogicalCpus !== null &&
        observation.reading.memoryTotalBytes !== null
        ? observation
        : null;
    };
    check();
    const reply = await commands.call(
      ownerId,
      { version: 1, sandboxId: id, requestId, op: "resourceObservation" },
      {
        expectedEpoch: epoch,
        timeoutMs: deadline - now(),
        strictDeadline: true,
        signal,
        async assertClaim(tx) {
          if (!(await current(tx))) throw new RuntimeCommandRefused();
        },
        accept: (candidate) => decode(candidate) !== null,
      },
    );
    const observation = decode(reply);
    await consumeRuntimeRead(limited, key, id, reply, "resource_consumed");
    check();
    if (!observation) return null;
    const captured = JSON.stringify(observation);
    return {
      observation,
      current: {
        ...budget,
        async verify(tx: Sql, target: string, token: string, value: ProviderResourceObservation) {
          return target === id && token === admission && JSON.stringify(value) === captured && (await current(tx));
        },
      },
    };
  };
}

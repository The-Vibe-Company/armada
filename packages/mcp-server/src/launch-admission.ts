import type { GoldenLaunchInput } from "@armada/core/contract";
import {
  type GoldenActor,
  type GoldenRecord,
  type LaunchRequest,
  type LaunchStores,
  requireRuntimeHarness,
  resolveRepositoryDir,
} from "@armada/core/server";
import type { AdmitModalLaunch } from "./modal-launch-admission.ts";
import { checkpointGoldenLaunch } from "./request-timing.ts";

type Admission = NonNullable<Parameters<AdmitModalLaunch>[4]>;

interface OrdinaryLaunch {
  actor: GoldenActor;
  golden: GoldenRecord;
  stores: Pick<LaunchStores, "goldens" | "sandboxes">;
  skillDefaults: LaunchStores["skillDefaults"];
  input: GoldenLaunchInput;
  admission: Pick<Admission, "request" | "armadaAccess"> | undefined;
}

export function validateLaunchTarget(golden: GoldenRecord, input: GoldenLaunchInput) {
  requireRuntimeHarness(golden.provider, input.harness);
  resolveRepositoryDir(golden, input.repo);
}

export function admitOrdinaryLaunch(
  admit: AdmitModalLaunch,
  { actor, golden, stores, skillDefaults, input, admission }: OrdinaryLaunch,
) {
  const request: LaunchRequest = {
    golden: input.golden,
    provider: golden.provider,
    harness: input.harness,
    ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
    ...(input.size === undefined ? {} : { size: input.size }),
    ...(input.repo === undefined ? {} : { repo: input.repo }),
    ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
    ...(input.skipSkillDefaults === undefined ? {} : { skipSkillDefaults: input.skipSkillDefaults }),
    ...(input.skills === undefined ? {} : { skills: input.skills }),
    ...(input.helperCapabilities === undefined ? {} : { helperCapabilities: input.helperCapabilities }),
    ...(input.connections === undefined ? {} : { connections: input.connections }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
    ...(input.stopWhenWorkMerged === undefined ? {} : { stopWhenWorkMerged: input.stopWhenWorkMerged }),
    ...(input.stopOnIdleSeconds === undefined ? {} : { stopOnIdleSeconds: input.stopOnIdleSeconds }),
    ...(input.externalRef === undefined ? {} : { externalRef: input.externalRef }),
    ...(input.force === undefined ? {} : { force: input.force }),
  };
  checkpointGoldenLaunch("admission");
  return admit(actor, golden, { ...stores, ...(skillDefaults ? { skillDefaults } : {}) }, request, admission);
}

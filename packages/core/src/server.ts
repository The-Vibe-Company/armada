/**
 * `@armada/core/server`: everything in the root entrypoint, plus the pieces that reach a node
 * builtin (a child process, the filesystem, `node:crypto`'s signing) and so can never be part of a
 * browser bundle. Only `packages/mcp-server` and `packages/cli` — both server-only — import this.
 * The dashboard (and anything else that ships to a browser) must import `@armada/core` instead.
 */

export {
  ACCOUNT_ACTIVE_WORK_PREDICATE,
  ACCOUNT_WORKING_PREDICATE,
  accountCapacityModelSql,
  accountModelCountsSql,
  accountWaitingCountSql,
  accountWorkingCountSql,
  modalLaunchSetupKeySql,
} from "./account-work-sql.ts";
export { type ApplicationVault, type ApplicationVaultActor, createApplicationVault } from "./application-vault.ts";
export { boatSnapshotName } from "./boat-snapshot-name.ts";
export { authJsonSecrets, parseMorphAccount } from "./credentials.ts";
export {
  type AuthorizeDelegatedAccount,
  DelegatedAuthority,
  DelegatedAuthorityDenied,
  type DelegatedAuthorityTransport,
  type DelegatedPrincipal,
  type DelegatedRequest,
  newDelegatedEpochSecret,
} from "./delegated-authority.ts";
export {
  type DockerSnapshotTokenEntry,
  encodeDockerSnapshotTokens,
  type ParsedDockerSnapshotTokens,
  parseDockerSnapshotTokens,
} from "./docker-snapshot-build.ts";
export { decodeGitWork, expandWorkRecovery } from "./git-work-archive.ts";
export {
  type FetchGitHubInstallationRepositoriesOptions,
  fetchGitHubInstallationRepositories,
  GITHUB_SLUG_PATTERN,
  type GitHubInstallationRepositoriesResult,
  type GitHubInstallationRepository,
  isGitHubRateLimited,
  isGitHubSlug,
  type StoredGitHubInstallation,
  serializeGitHubInstallations,
} from "./github.ts";
export {
  githubAppJwt,
  type InstallationToken,
  mintInstallationToken,
  revokeInstallationToken,
} from "./github-installation.ts";
export { createGoldenAdoption, type GoldenAdoption } from "./golden-adoption.ts";
export { GoldenBuildJobs, type GoldenBuildJobsOptions } from "./golden-build-jobs.ts";
export { isLegacySnapshotRef, snapshotMissingRefMessage } from "./golden-config.ts";
export {
  assertGoldenBackendBinding,
  createGoldenCreateService,
  type GoldenCreateOptions,
  reserveGoldenBuild,
} from "./golden-create.ts";
export {
  type AuthorizedRepo,
  type GoldenCreateDeps,
  GoldenCreateService,
  goldenCheckoutScript,
  goldenScript,
  type PreparedRepo,
  withGoldenDirs,
} from "./golden-create-service.ts";
export { type GoldenGitHubAdapterOptions, goldenGitHubAdapter } from "./golden-github.ts";
export { prepareGoldenLaunch, requireRuntimeHarness } from "./golden-launch-admission.ts";
export { snapshotGolden } from "./golden-runtime.ts";
export { GITHUB_TOKEN_PATTERN, goldenScanScript, scanGoldenSandbox } from "./golden-scan.ts";
export * from "./golden-snapshot-retirement.ts";
export { assertSqlGoldenMutation, beginSnapshotLaunch } from "./golden-store.ts";
export * from "./index.ts";
export {
  admitLaunchPlan,
  applyLaunchAccountDefaults,
  type LaunchPlacement,
  prepareLaunchPlan,
  resolveLaunchConnections,
  resolveLaunchSkills,
} from "./launch-plan.ts";
export { assertLaunchSecretBindings, resolveLaunchSecrets } from "./launch-secrets.ts";
export { isLaunchTtlSeconds, validateLaunchSkillPins } from "./launch-validation.ts";
export { resolveLaunchVariables } from "./launch-variables.ts";
export { prepareLaunchWorkspace } from "./launch-workspace.ts";
export * from "./machine.ts";
export { type FailureDiagnostic, failureDiagnostic, retainFailureDiagnostic } from "./operator-failure.ts";
export { MORPH_ENDPOINTS } from "./pricing/model-options.generated.ts";
export {
  installPrivateSkill,
  PRIVATE_SKILL_FAILURES,
  PRIVATE_SKILL_PATTERN,
  PrivateSkillError,
} from "./private-skill.ts";
export { isNonMutatingProviderRefusal, isProviderStartRateLimit } from "./provider.ts";
export {
  advanceRoutineSchedule,
  nextRoutineDates,
  parseRoutineSchedule,
  type RoutineSchedule,
} from "./routine-schedule.ts";
export {
  createRoutineScheduler,
  type RoutineLaunchAdmission,
  type RoutineSchedulerRuntime,
  type RoutineTaskState,
} from "./routine-scheduler.ts";
export { createRoutineService, type RoutineService } from "./routine-service.ts";
export { runtimeBootstrapScript } from "./runtime-bootstrap.ts";
export { sandboxActivity } from "./sandbox-activity.ts";
export { readOutputArchive } from "./sandbox-output-archive.ts";
export {
  admitOutputs,
  OUTPUT_COLLECTOR,
  OUTPUT_COLLECTOR_BUN_VERSION,
  OUTPUT_COLLECTOR_MANAGED_PROBE,
  OUTPUT_COLLECTOR_PROBE,
  OUTPUT_COLLECTOR_PROBE_MARKER,
  OUTPUT_DIRECTORY,
  OUTPUT_MAX_BYTES,
  OUTPUT_MAX_FILES,
  OutputCollectionError,
  type OutputFailureReason,
  type OutputFile,
  outputEntryCollector,
  parseCollectorOutput,
  parseOutputChunk,
  parseOutputEntries,
  parseOutputFiles,
  readCollectorChunk,
  readCollectorEntries,
  readCollectorProbeResult,
  readCollectorResult,
} from "./sandbox-outputs.ts";
export {
  createUsagePricingContext,
  isPriceProviderForHarness,
  type PriceContext,
  type PricedTurn,
  type PriceProvider,
  type PriceSnapshot,
  priceTurn,
  resolvePrice,
  type TokenRates,
} from "./server-pricing.ts";
export { SHARED_ARTIFACT_CACHE_PATH } from "./shared-artifact-cache.ts";
export { createSkillCatalog } from "./skill-catalog.ts";
export * from "./skill-defaults.ts";
export { mergeSkillPins } from "./skill-merge.ts";
export * from "./skillpack.ts";
export {
  isSnapshotBaselineTool,
  SNAPSHOT_BASELINE_VERSION,
  type SnapshotBaselineTool,
  snapshotBaselineFailureMessage,
  snapshotBaselineInstall,
} from "./snapshot-baseline.ts";
export { shellQuote, sshStdinCheckout } from "./ssh-executor.ts";
export {
  createTemplateService,
  DockerTemplateAdmissionRefused,
  TEMPLATE_LAUNCH_FIELDS,
  type TemplateRuntime,
  type TemplateService,
} from "./template-service.ts";
export {
  type AccountVisibility,
  type AccountVisibilityInput,
  type AccountVisibilityResult,
  setCredentialAccountVisibility,
} from "./vault.ts";
export { createSqlVaultStore } from "./vault-store.ts";
export {
  preserveWork,
  WORK_PRESERVATION_GIT_TIMEOUT_OPERATIONS,
  type WorkPreservation,
  type WorkPreservationGitTimeoutOperation,
  workPreservationError,
  workPreservationGitTimeoutOperation,
} from "./work-preservation.ts";

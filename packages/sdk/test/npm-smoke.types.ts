import {
  type ArchiveDurableAgentResponse,
  Armada,
  ArmadaClient,
  type ArmadaError,
  type CreateDurableAgentRequest,
  type CreateDurableAgentResponse,
  type DeleteDockerSnapshotResult,
  type EnqueueDurableAgentEventResponse,
  type FailureCode,
  type GetDurableAgentResponse,
  type GoldenLaunchInput,
  type LaunchEnvelope,
  type LaunchResult,
  type ListDurableAgentsResponse,
  type ModalLaunchReceipt,
  type PinnedModalLaunchReceipt,
  type RecoverWorkInput,
  type RecoverWorkResult,
  type SandboxEvent,
  type SaveWorkInput,
  type SaveWorkResult,
  type SendInput,
  type SendResult,
  type SteerResult,
  type StopInput,
  type StopResult,
  type UpdateDurableAgentImageRequest,
  type UpdateDurableAgentImageResponse,
  type WaitResult,
} from "@the-vibe-company/armada-sdk";

type BudgetFailures = "budget_exhausted" | "budget_unavailable" | "pricing_unknown";
export type BudgetFailureCodes = Assert<Equal<Extract<FailureCode, BudgetFailures>, BudgetFailures>>;
const code: FailureCode = "outcome_unknown";
export type ContractFailureCode = Assert<Equal<Extract<FailureCode, "provider_mismatch">, "provider_mismatch">>;
export type BorrowedCreditFailure = Assert<
  Equal<Extract<FailureCode, "borrowed_credit_unsupported">, "borrowed_credit_unsupported">
>;
export type UnknownCodesExcluded = Assert<Equal<Extract<"arbitrary_failure", FailureCode>, never>>;

const client = new Armada({ token: code });
export const listByPrefix = () => client.list({ org: "team", idPrefix: "1a2b3c4d", limit: 2 });
const boat = () => client.launch({ provider: "boat", golden: "worker", harness: "codex" });
const modal = () => client.launch({ provider: "modal", golden: "worker", harness: "antigravity", model: "default" });
const pinnedModal = () =>
  client.launch({
    provider: "modal",
    runtimeVersion: 1,
    modalTransport: "dialout",
    harness: "codex",
    id: "revision-owner-template-id",
    revision: 1,
    idempotencyKey: "pinned-modal-smoke",
    externalRef: "test:modal",
  });
const docker = () =>
  client.launch({
    org: "o",
    provider: "docker",
    hostId: "h",
    harness: "codex",
    idempotencyKey: "saved-launch-key-0001",
  });

const invalidBoatRuntime = () =>
  // @ts-expect-error A launch with runtimeVersion requires the complete explicit runtime variant.
  client.launch({ provider: "boat", golden: "worker", harness: "codex", runtimeVersion: 1 });
void invalidBoatRuntime;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type SaveWorkContract = Assert<Equal<Parameters<Armada["work"]["save"]>[0], SaveWorkInput>>;
export type SaveReceipt = Assert<Equal<Awaited<ReturnType<Armada["work"]["save"]>>, SaveWorkResult>>;
export type SaveReceiptStatus = Assert<Equal<SaveWorkResult["status"], "clean" | "saved">>;
export type WorkReadContract = Assert<Equal<Parameters<Armada["work"]["get"]>[0], RecoverWorkInput>>;
export type WorkArchive = Assert<Equal<Awaited<ReturnType<Armada["work"]["get"]>>, RecoverWorkResult>>;
export type PrivateWorkData = Assert<Equal<RecoverWorkResult["archive"], string | null>>;

export type LogsInputContract = Assert<
  Equal<Extract<"conversationId" | "conversation_id", keyof Parameters<Armada["logs"]>[0]>, never>
>;

export type LogsOutputContract = Assert<Equal<Awaited<ReturnType<Armada["logs"]>>["queuedPrompt"], unknown>>;

export type SendInputContract = Assert<Equal<Extract<"conversationId" | "conversation_id", keyof SendInput>, never>>;
export type SendReceipt = Assert<Equal<Awaited<ReturnType<Armada["send"]>>, SendResult>>;
export type SteerReceipt = Assert<Equal<Awaited<ReturnType<Armada["steer"]>>, SteerResult>>;
export type HttpRequestId = Assert<Equal<Pick<ArmadaError, "requestId">, { readonly requestId?: string }>>;

type FullLaunchResult = Exclude<LaunchResult, ModalLaunchReceipt>;
export type BoatReceiptContract = Assert<Equal<Awaited<ReturnType<typeof boat>>, FullLaunchResult>>;
export type OrderedLaunchModel = Assert<
  Equal<PinnedModalLaunchReceipt["sandbox"]["templateManifest"]["account"]["model"], string | undefined>
>;
export type PinnedModalReceiptContract = Assert<
  Equal<Awaited<ReturnType<typeof pinnedModal>>, PinnedModalLaunchReceipt>
>;
export type ModalReceiptContract = Assert<Equal<Awaited<ReturnType<typeof modal>>, ModalLaunchReceipt>>;
export type DockerReceiptContract = Assert<Equal<Awaited<ReturnType<typeof docker>>, ModalLaunchReceipt>>;
export type LaunchFields = Assert<
  Equal<
    Pick<FullLaunchResult, "promptId" | "conversationId" | "expiresAt" | "runtime">,
    {
      promptId: string | null;
      conversationId: string | null;
      expiresAt: string | null;
      runtime: { kind: "armada"; epoch: string } | null;
    }
  >
>;
export type LaunchSandboxIdentity = Assert<Equal<FullLaunchResult["sandbox"]["providerSandboxId"], string>>;

export type GoldenProviderIsRequired = Assert<Equal<GoldenLaunchInput["provider"], "boat" | "modal">>;

type SandboxListItem = Awaited<ReturnType<Armada["list"]>>["sandboxes"][number];
export type ListSandboxIdentity = Assert<Equal<SandboxListItem["providerSandboxId"], string | null>>;
export type ListBoatAliasRemoved = Assert<Equal<Extract<"boatId", keyof SandboxListItem>, never>>;

export type DockerStatusSnapshot = Assert<
  Equal<Awaited<ReturnType<Armada["status"]>>["snapshotId"], string | undefined>
>;
export type StatusProviderIsRequired = Assert<
  Equal<Awaited<ReturnType<Armada["status"]>>["provider"], "boat" | "modal" | "docker">
>;

export type ModalReceiptFields = Assert<Equal<keyof ModalLaunchReceipt, "sandbox">>;

type TransitionStreamEvent = Extract<SandboxEvent, { kind: "transition" }>;
type RuntimeStreamEvent = Extract<SandboxEvent, { kind: "runtime_event" }>;
export type TransitionEventStatus = Assert<Equal<TransitionStreamEvent["statusReason"], string | null | undefined>>;
export type RuntimeEventInlinePayload = Assert<
  Equal<NonNullable<RuntimeStreamEvent["event"]>["kind"], "prompt" | "message" | "steer" | "other">
>;

export type LaunchEnvelopeExport = Assert<Equal<Awaited<ReturnType<typeof boat>>, LaunchEnvelope>>;
export type StopInputExport = Assert<Equal<Parameters<Armada["stop"]>[0], StopInput>>;
export type StopResultExport = Assert<Equal<Awaited<ReturnType<Armada["stop"]>>, StopResult>>;
export type WaitResultExport = Assert<Equal<Awaited<ReturnType<Armada["wait"]>>, WaitResult>>;

const retireDockerSnapshot = () => client.deleteDockerSnapshot({ org: "org", id: "snapshot" });
export type DockerSnapshotDeleteContract = Assert<
  Equal<Awaited<ReturnType<typeof retireDockerSnapshot>>, DeleteDockerSnapshotResult>
>;

const durable = new ArmadaClient({ token: code }).durableAgents;
const createDurable = () =>
  durable.create({
    externalRef: "scheduled-worker",
    provider: "modal",
    templateId: "template-id",
    entrypoint: ["/usr/bin/node", "/app/worker.mjs"],
  });
export const createDurableHost = () =>
  durable.create({
    externalRef: "counter",
    provider: "docker",
    templateId: "template-id",
    templateRevision: 1,
    entrypoint: ["node", "/home/user/counter/actor.mjs"],
  });
export type DurableProviders = Assert<Equal<CreateDurableAgentRequest["provider"], "modal" | "docker">>;
export type DurableGoldenProvider = Assert<
  Equal<Extract<CreateDurableAgentRequest, { goldenId: string }>["provider"], "modal">
>;
type HostAgent = Extract<CreateDurableAgentResponse, { provider: "docker" }>;
export type DurableHostTemplate = Assert<Equal<HostAgent["templateId"], string>>;
export type DurableHostGolden = Assert<Equal<HostAgent["goldenId"], null>>;
const listDurable = () => durable.list({ org: "team" });
const getDurable = () => durable.get({ id: "agent-id" });
const configureDurable = () =>
  durable.updateAccounts({ id: "agent-id", orgSubscriptionAccess: true, modelAccountIds: ["account-id"] });
const updateDurableImage = () =>
  durable.updateImage({
    id: "agent-id",
    expectedGeneration: 1,
    expected: { templateId: "template-id", templateRevision: 1 },
    target: { templateId: "template-id", templateRevision: 2 },
    allowDefinitionChange: true,
  });
const updateDurableGolden = (input: UpdateDurableAgentImageRequest) =>
  durable.updateImage({ id: "agent-id", ...input });
void updateDurableGolden;
const sendDurable = () =>
  durable.send({
    id: "agent-id",
    type: "work",
    payload: { jobs: [1, null, { priority: true }] },
    idempotencyKey: "saved-event-key-0001",
  });
const archiveDurable = () => durable.archive({ id: "agent-id" });
const invalidDurableEvent = () =>
  // @ts-expect-error Payload must be JSON-compatible.
  durable.send({ id: "agent-id", type: "work", payload: { value: undefined }, idempotencyKey: "saved-event-key-0001" });
void invalidDurableEvent;

export type DurableCreateContract = Assert<
  Equal<Awaited<ReturnType<typeof createDurable>>, CreateDurableAgentResponse>
>;
export type DurableListContract = Assert<Equal<Awaited<ReturnType<typeof listDurable>>, ListDurableAgentsResponse>>;
export type DurableGetContract = Assert<Equal<Awaited<ReturnType<typeof getDurable>>, GetDurableAgentResponse>>;
export type DurableAccountsContract = Assert<
  Equal<Awaited<ReturnType<typeof configureDurable>>, GetDurableAgentResponse>
>;
export type DurableUpdateImageContract = Assert<
  Equal<Awaited<ReturnType<typeof updateDurableImage>>, UpdateDurableAgentImageResponse>
>;
export type DurableSendContract = Assert<
  Equal<Awaited<ReturnType<typeof sendDurable>>, EnqueueDurableAgentEventResponse>
>;
export type DurableArchiveContract = Assert<
  Equal<Awaited<ReturnType<typeof archiveDurable>>, ArchiveDurableAgentResponse>
>;

import { AuthError } from "@armada/auth";
import {
  createDurableAgentRequest,
  type DurableAgent,
  enqueueDurableAgentEventRequest,
  durableAgentOperations as operations,
  updateDurableAgentImageRequest,
} from "@armada/core/contract/durable-agents";
import { ArmadaApiError } from "../api-responses.ts";
import { type Args, acceptedOptions, flag, parseArgs, single, values } from "../args.ts";
import type { Deps } from "../run.ts";
import { createSdkCommandClient } from "../sdk-session.ts";
import { formatTable } from "../table.ts";
import type { Command } from "./command.ts";

const commonUsage = "[--org NAME|UUID] [--json]";
const usage = {
  create: `armada durable create --external-ref REF (--provider modal --golden-id UUID | --provider modal|docker --template-id UUID [--template-revision N]) --entrypoint EXECUTABLE [--entrypoint-arg ARG] [--state-dir PATH] [--idle-timeout-seconds N] [--allow-child-template UUID] ${commonUsage}`,
  ls: `armada durable ls ${commonUsage}`,
  get: `armada durable get ID ${commonUsage}`,
  image: `armada durable image ID (--template-revision N [--allow-definition-change] | --golden GOLDEN_ID) --expected-generation G ${commonUsage}`,
  send: `armada durable send ID --type TYPE --payload JSON|- --idempotency-key KEY ${commonUsage}`,
  archive: `armada durable archive ID --yes ${commonUsage}`,
};

const createFlags = [
  "--external-ref",
  "--provider",
  "--golden-id",
  "--template-id",
  "--template-revision",
  "--entrypoint",
  "--entrypoint-arg",
  "--state-dir",
  "--idle-timeout-seconds",
  "--allow-child-template",
];

const imageFlags = ["--template-revision", "--golden", "--expected-generation", "--allow-definition-change"];

function usageError(message: string): never {
  throw new AuthError(message, "usage");
}

function integerOption(args: Args, name: string, { allowZero = false } = {}) {
  const value = single(args, name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) usageError(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 0x7fffffff || (!allowZero && parsed < 1))
    usageError(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  return parsed;
}

function imageInput(args: Args) {
  const expectedGeneration = integerOption(args, "--expected-generation", { allowZero: true });
  if (expectedGeneration === undefined) usageError(`--expected-generation is required.\nUsage: ${usage.image}`);
  const templateRevision = integerOption(args, "--template-revision");
  const goldenId = single(args, "--golden");
  if ((templateRevision === undefined) === (goldenId === undefined))
    usageError(`Choose exactly one of --template-revision or --golden.\nUsage: ${usage.image}`);
  if (goldenId !== undefined && !operations.get.input.path.id.safeParse(goldenId).success)
    usageError("--golden must be a snapshot UUID.");
  const allowDefinitionChange = flag(args, "--allow-definition-change");
  if (allowDefinitionChange && goldenId !== undefined)
    usageError(`--allow-definition-change requires --template-revision.\nUsage: ${usage.image}`);
  return goldenId !== undefined
    ? ({ kind: "golden", expectedGeneration, goldenId } as const)
    : ({ kind: "template", expectedGeneration, templateRevision: templateRevision!, allowDefinitionChange } as const);
}

function imageRequestBody(current: DurableAgent, choice: ReturnType<typeof imageInput>) {
  const isTemplate = current.templateId !== null && current.templateRevision !== null && current.goldenId === null;
  const isGolden = current.goldenId !== null && current.templateId === null && current.templateRevision === null;
  if (!isTemplate && !isGolden)
    throw new ArmadaApiError("unknown_response", 200, "Armada returned a durable agent with an invalid image source.");

  if (isTemplate && choice.kind !== "template")
    usageError("This durable agent uses a template; pass --template-revision instead of --golden.");
  if (isGolden && choice.kind !== "golden")
    usageError("This durable agent uses a snapshot; pass --golden instead of --template-revision.");
  if (current.generation !== choice.expectedGeneration)
    throw new ArmadaApiError(
      "conflict",
      409,
      `Durable agent generation is ${current.generation}, expected ${choice.expectedGeneration}. Inspect the agent before retrying.`,
    );

  if (isTemplate) {
    const parsed = updateDurableAgentImageRequest.safeParse({
      expectedGeneration: choice.expectedGeneration,
      expected: { templateId: current.templateId, templateRevision: current.templateRevision },
      target: { templateId: current.templateId, templateRevision: choice.templateRevision },
      ...(choice.allowDefinitionChange && { allowDefinitionChange: true }),
    });
    if (!parsed.success) usageError(`Invalid durable agent image update.\nUsage: ${usage.image}`);
    return parsed.data;
  }

  const parsed = updateDurableAgentImageRequest.safeParse({
    expectedGeneration: choice.expectedGeneration,
    expected: { goldenId: current.goldenId },
    target: { goldenId: choice.goldenId },
  });
  if (!parsed.success) usageError(`Invalid durable agent image update.\nUsage: ${usage.image}`);
  return parsed.data;
}

function createInput(args: Args) {
  const goldenId = single(args, "--golden-id");
  const templateId = single(args, "--template-id");
  const templateRevision = integerOption(args, "--template-revision");
  if ((goldenId === undefined) === (templateId === undefined) || (templateRevision !== undefined && !templateId))
    usageError("Choose exactly one of --golden-id or --template-id. --template-revision requires --template-id.");

  const parsed = createDurableAgentRequest.safeParse({
    ...(goldenId === undefined ? { templateId, templateRevision } : { goldenId }),
    externalRef: single(args, "--external-ref"),
    provider: single(args, "--provider"),
    entrypoint: [single(args, "--entrypoint"), ...values(args, "--entrypoint-arg")],
    stateDir: single(args, "--state-dir"),
    idleTimeoutSeconds: integerOption(args, "--idle-timeout-seconds"),
    allowedChildTemplates: values(args, "--allow-child-template"),
  });
  if (!parsed.success) usageError(`Invalid durable agent configuration.\nUsage: ${usage.create}`);
  return parsed.data;
}

async function eventInput(args: Args, readStdin: Deps["readStdin"]) {
  let raw = single(args, "--payload");
  if (raw === undefined) usageError("Pass --payload with a JSON value.");
  if (raw === "-") {
    if (!readStdin && process.stdin.isTTY) usageError("Pipe or redirect a JSON payload to stdin.");
    raw = readStdin ? await readStdin() : await Bun.stdin.text();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    usageError("--payload must be valid JSON.");
  }
  const parsed = enqueueDurableAgentEventRequest.safeParse({
    type: single(args, "--type"),
    idempotencyKey: single(args, "--idempotency-key"),
    payload,
  });
  if (!parsed.success)
    usageError(
      "Specify --type (1–128 characters) and --idempotency-key (16–128 letters, digits, underscores or hyphens).",
    );
  return parsed.data;
}

function checked<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
) {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ArmadaApiError("unknown_response", 200, "Armada returned an invalid durable agent receipt.");
  return result.data;
}

function agentTable(agents: DurableAgent[]) {
  return formatTable(
    ["ID", "EXTERNAL REF", "STATUS", "PROVIDER", "ACTIVE SANDBOX"],
    agents.map(({ id, externalRef, status, provider, activeSandboxId }) => [
      id,
      externalRef,
      status,
      provider,
      activeSandboxId ?? "-",
    ]),
  );
}

export default {
  name: "durable",
  summary: "Manage durable agents",
  usage: {
    sandboxes: `${Object.values(usage)
      .map((line) => `  ${line}`)
      .join("\n")}`,
  },
  help: `Usage: armada durable <command> [arguments]
Manage durable agents on the direct Armada server.

  create   Register an agent from a Modal snapshot or a Modal or Docker template.
  ls       List agents in the selected organization.
  get      Read an agent by UUID.
  image    Change a sleeping or failed agent's template revision or snapshot.
  send     Queue an event for an agent.
  archive  Archive an agent and schedule deletion of its state volume.

Run armada durable <command> --help for options.
`,
  subcommandHelp: {
    "durable create": `Usage: ${usage.create}
Create a sleeping agent. Docker requires a template pinned to a trusted host
with durable volume support. Only Modal accepts --golden-id.
Use --entrypoint for the executable and repeat --entrypoint-arg for each
argument in order. For a Docker snapshot, a repository file is under
/home/user/<dir>. Keep secrets out of arguments. Use --entrypoint-arg='' for an empty argument.
You may repeat --allow-child-template.
Omit --template-revision to use the current published revision.
`,
    "durable ls": `Usage: ${usage.ls}
List agents in the selected organization. JSON output contains an agents array.
`,
    "durable get": `Usage: ${usage.get}
Read metadata for the given durable agent UUID. Use --json for all fields.
`,
    "durable image": `Usage: ${usage.image}
Move a fully detached, idle durable agent (sleeping, or in error after a failed
startup) to another revision of its template (--template-revision) or another
Modal snapshot (--golden). Keep the original Docker host installation or Modal
workspace, app and environment. The agent keeps its status, state volume and
identity. Owner-only. --expected-generation is required for compare-and-set.
Pass --allow-definition-change to accept a template revision whose secrets,
variables, model or reasoning effort differ; the next wake applies them. The
owner must be able to use the target's secrets and variables. Roll back with
the previous revision and the same flag.
`,
    "durable send": `Usage: ${usage.send}
Queue an event and return its ID and delivery status. Pass a JSON value in
--payload or use --payload - to read JSON from stdin. Save the key before
sending. If delivery is uncertain, replay the
same agent ID, organization, key and body to recover the original receipt.
`,
    "durable archive": `Usage: ${usage.archive}
Archive an agent and schedule removal of its state volume. --yes confirms
permanent state deletion.
`,
  },
  automaticJson: true,
  helpWhenBare: true,
  requireKnownSubcommand: true,
  useSelectedOrg: true,
  async run([verb, ...argv], { auth, deps, io }) {
    if (
      verb !== "create" &&
      verb !== "ls" &&
      verb !== "get" &&
      verb !== "image" &&
      verb !== "send" &&
      verb !== "archive"
    )
      usageError("Run armada durable --help.");
    const args = parseArgs(
      argv,
      [...createFlags, "--type", "--payload", "--golden", "--expected-generation"],
      ["--yes", "--allow-definition-change"],
    );
    acceptedOptions(args, `durable ${verb}`, [
      "--org",
      "--json",
      ...(verb === "create" ? createFlags : []),
      ...(verb === "image" ? imageFlags : []),
      ...(verb === "send" ? ["--type", "--payload", "--idempotency-key"] : []),
      ...(verb === "archive" ? ["--yes"] : []),
    ]);
    const org = single(args, "--org");
    if (!operations.list.input.query.safeParse({ org }).success)
      usageError("--org must be an organization slug or UUID.");
    const json = flag(args, "--json");
    const write = <T>(value: T, human: (value: T) => string) =>
      io.out(json ? `${JSON.stringify(value)}\n` : human(value));
    const client = async () => (await createSdkCommandClient(auth, { preserveServerErrors: true })).durableAgents;
    const [id] = args.positionals;

    if (verb === "create" || verb === "ls") {
      if (args.positionals.length !== 0) usageError(`Usage: ${usage[verb]}`);
      if (verb === "create") {
        const body = createInput(args);
        const agent = checked(operations.create.output, await (await client()).create({ org, ...body }));
        write(agent, (value) => agentTable([value]));
      } else {
        const result = checked(operations.list.output, await (await client()).list({ org }));
        write(result, (value) => agentTable(value.agents));
      }
      return 0;
    }

    const parsed = operations.get.input.path.id.safeParse(id);
    if (!parsed.success || args.positionals.length !== 1)
      usageError(`Give exactly one durable agent UUID.\nUsage: ${usage[verb]}`);
    const target = { id: parsed.data, org };
    if (verb === "get") {
      const agent = checked(operations.get.output, await (await client()).get(target));
      write(agent, (value) => agentTable([value]));
    } else if (verb === "image") {
      const choice = imageInput(args);
      const durable = await client();
      const current = checked(operations.get.output, await durable.get(target));
      const body = imageRequestBody(current, choice);
      const updated = checked(operations.updateImage.output, await durable.updateImage({ ...target, ...body }));
      write(updated, (value) => agentTable([value]));
    } else if (verb === "send") {
      const body = await eventInput(args, deps.readStdin);
      const receipt = checked(operations.enqueueEvent.output, await (await client()).send({ ...target, ...body }));
      write(receipt, (value) => `Event ${value.id}: ${value.status}\n`);
    } else {
      if (!flag(args, "--yes")) usageError("Pass --yes to confirm removal of the durable agent's state volume.");
      const receipt = checked(operations.archive.output, await (await client()).archive(target));
      write(receipt, (value) => `Agent ${value.id}: ${value.status}\n`);
    }
    return 0;
  },
} satisfies Command;

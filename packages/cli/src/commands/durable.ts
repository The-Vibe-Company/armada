import { AuthError } from "@armada/auth";
import {
  createDurableAgentRequest,
  type DurableAgent,
  enqueueDurableAgentEventRequest,
  durableAgentOperations as operations,
} from "@armada/core/contract/durable-agents";
import { ArmadaApiError } from "../api-responses.ts";
import { type Args, acceptedOptions, flag, parseArgs, single, values } from "../args.ts";
import type { Deps } from "../run.ts";
import { createSdkCommandClient } from "../sdk-session.ts";
import { formatTable } from "../table.ts";
import type { Command } from "./command.ts";

const commonUsage = "[--org NAME|UUID] [--json]";
const usage = {
  create: `armada durable create --external-ref REF --provider modal (--golden-id UUID | --template-id UUID [--template-revision N]) --entrypoint EXECUTABLE [--entrypoint-arg ARG] [--state-dir PATH] [--idle-timeout-seconds N] [--allow-child-template UUID] ${commonUsage}`,
  ls: `armada durable ls ${commonUsage}`,
  get: `armada durable get ID ${commonUsage}`,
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

function usageError(message: string): never {
  throw new AuthError(message, "usage");
}

function integerOption(args: Args, name: string) {
  const value = single(args, name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) usageError(`${name} must be a positive integer.`);
  return Number(value);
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

  create   Register an agent from a snapshot or launch template.
  ls       List agents in the selected organization.
  get      Read an agent by UUID.
  send     Queue an event for an agent.
  archive  Archive an agent and remove its state volume.

Run armada durable <command> --help for options.
`,
  subcommandHelp: {
    "durable create": `Usage: ${usage.create}
Create a sleeping agent on a provider with durable volumes (currently Modal).
Use --entrypoint for the executable and repeat --entrypoint-arg for each
argument in order. For an empty argument, use --entrypoint-arg=''.
You may repeat --allow-child-template.
Omit --template-revision to use the current published revision.
`,
    "durable ls": `Usage: ${usage.ls}
List agents in the selected organization. JSON output contains an agents array.
`,
    "durable get": `Usage: ${usage.get}
Read metadata for the given durable agent UUID. Use --json for all fields.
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
    if (verb !== "create" && verb !== "ls" && verb !== "get" && verb !== "send" && verb !== "archive")
      usageError("Run armada durable --help.");
    const args = parseArgs(argv, [...createFlags, "--type", "--payload"], ["--yes"]);
    acceptedOptions(args, `durable ${verb}`, [
      "--org",
      "--json",
      ...(verb === "create" ? createFlags : []),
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

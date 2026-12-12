import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { AuthError } from "@armada/auth";
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "@armada/core/contract/sandbox";
import { sandboxRestOperations } from "@armada/core/contract/sandbox-rest";
import { RECOVERY_LIMIT } from "@armada/core/work-recovery";
import { ArmadaError } from "@armada/sdk";
import { ArmadaApiError } from "../api-responses.ts";
import { acceptedOptions, flag, parseArgs, single, uuid } from "../args.ts";
import { resolveSandboxId } from "../current-sandbox.ts";
import { publishDownload } from "../private-download.ts";
import { createArmadaSdkReader } from "../sdk-session.ts";
import type { Command } from "./command.ts";

async function savedReceipt(file: string) {
  const invalid = () => new AuthError("Pass a JSON receipt from a successful work save.", "usage");
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 1 || info.size > 4096) throw invalid();
      const raw = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(raw, 0, raw.length, 0);
      if (bytesRead !== info.size) throw invalid();
      const { id, ...rest } = JSON.parse(raw.toString("utf8", 0, bytesRead));
      uuid(id, "sandbox id");
      const result = sandboxRestOperations.saveSandboxWork.output.safeParse(rest);
      if (!result.success || result.data.status !== "saved") throw invalid();
      return { id: id.toLowerCase(), ...result.data };
    } finally {
      await handle.close();
    }
  } catch {
    throw invalid();
  }
}

const save = "armada work save [sandbox-id] [--after [--timeout S]] [--org UUID] [--json]";
const download = "armada work download [sandbox-id] -o FILE [--receipt JSON_FILE] [--org UUID] [--json]";
const help = `Usage: ${save}
       ${download}
Save Git changes from the owner's idle Docker sandbox without stopping compute.
--after waits once for the current turn (1–600 seconds, default 60).
Requires declared repositories and a launch without application secrets.
The tar must fit 2 MiB and compress to at most 720 KiB. Ignored files are excluded.
A new save replaces the previous Docker copy. A clean result keeps the old one.
Keep each JSON receipt in a new file outside the disposable host.
Download writes a private tar to a new file without extracting it. By default
it reads the latest archive. Use the JSON receipt to select and verify a save.
The receipt supplies the sandbox ID. Otherwise the current sandbox is used
when no ID is given. Download before deleting the sandbox.

Save after a turn, then download if the receipt says "saved".
  armada work save SANDBOX_UUID --after --json > receipt.json
  armada work download --receipt receipt.json -o work.tar
`;

export default {
  name: "work",
  summary: "Save Git work or download a private recovery archive",
  usage: {
    interactive: `  ${save}
                                           Save Git changes from an idle Docker sandbox
  ${download}
                                           Download a private archive and optionally verify it`,
  },
  help,
  helpWhenBare: true,
  subcommandHelp: { "work save": help, "work download": help },
  requireKnownSubcommand: true,
  automaticJson: true,
  useSelectedOrg: true,
  async run(argv, { io, deps, auth }) {
    const args = parseArgs(argv, ["-o", "--receipt"], ["--after"]);
    const [verb, explicit] = args.positionals;
    if ((verb !== "save" && verb !== "download") || args.positionals.length > 2)
      throw new AuthError("Use armada work save or armada work download.", "usage");
    acceptedOptions(args, "work " + verb, [
      "--org",
      "--json",
      ...(verb === "save" ? ["--after", "--timeout"] : ["-o", "--receipt"]),
    ]);
    const org = single(args, "--org");
    const file = single(args, "-o");
    if (verb === "download" && (!file || file === "-"))
      throw new AuthError("Choose a new private archive file with -o FILE.", "usage");
    const after = flag(args, "--after");
    const value = single(args, "--timeout");
    const seconds = value === undefined ? DEFAULT_WAIT_SECONDS : Number(value);
    if (value !== undefined && (!after || !/^[0-9]+$/.test(value) || seconds < 1 || seconds > MAX_WAIT_SECONDS))
      throw new AuthError(`Use --after with --timeout from 1 to ${MAX_WAIT_SECONDS} seconds.`, "usage");
    const receiptFile = single(args, "--receipt");
    const receipt = receiptFile === undefined ? undefined : await savedReceipt(receiptFile);
    const call = await createArmadaSdkReader({ ...auth, fetch: deps.fetch ?? auth.fetch });
    const id = await resolveSandboxId(explicit ?? receipt?.id, auth.env, deps.sandboxFile, org, (input) =>
      call((sdk) => sdk.list(input)),
    );
    uuid(id, "sandbox id");
    if (receipt && receipt.id !== id) throw new AuthError("The receipt belongs to a different sandbox.", "usage");
    const json = flag(args, "--json");
    if (verb === "save") {
      if (after) {
        const result = await call((sdk) => sdk.wait({ id, org, timeout_seconds: seconds }));
        if (
          result.id !== id ||
          result.timedOut !== false ||
          result.settled !== true ||
          !["ready", "running"].includes(result.status)
        )
          throw new AuthError("The sandbox did not confirm an idle turn. No save requested.", "conflict");
      }
      const result = await call(async (sdk) => {
        try {
          return await sdk.work.save({ id, org });
        } catch (error) {
          if (error instanceof ArmadaError && error.outcomeUnknown)
            throw new ArmadaApiError(
              "outcome_unknown",
              error.status,
              `Save unconfirmed. Run armada work download ${id} -o latest.tar with the same organization before retrying. The latest copy may predate this attempt.`,
            );
          if (error instanceof ArmadaError && error.code === "conflict")
            throw new ArmadaApiError(
              error.code,
              error.status,
              "Save refused. Check the idle state, repository scope and size limits. Run armada work save --help.",
            );
          throw error;
        }
      });
      if (json) io.out(JSON.stringify({ id, ...result }) + "\n");
      else if (result.status === "saved")
        io.out(`Saved ${result.bytes} bytes. Recovery ID ${result.recovery_id}. SHA-256 ${result.sha256}\n`);
      else
        io.out(
          result.previous_recovery_id
            ? `Clean. Keeping recovery ${result.previous_recovery_id}.\n`
            : "Clean. No saved archive.\n",
        );
      return 0;
    }
    const { archive } = await call((sdk) => sdk.work.get({ id, org, recovery_id: receipt?.recovery_id }));
    if (archive === null) throw new AuthError("No matching archive is available.", "conflict");
    const invalid = () => new AuthError("Archive verification failed. No file was written.", "unavailable");
    if (archive.length > 4 * Math.ceil(RECOVERY_LIMIT / 3)) throw invalid();
    const data = Buffer.from(archive, "base64");
    if (data.length > RECOVERY_LIMIT || data.length < 2048 || data.length % 512 || data.toString("base64") !== archive)
      throw invalid();
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (receipt && (receipt.sha256 !== sha256 || receipt.bytes !== data.length)) throw invalid();
    const path = resolve(file!);
    await publishDownload(path, data);
    io.out(
      json
        ? JSON.stringify({ id, path, bytes: data.length, sha256, verified: Boolean(receipt) }) + "\n"
        : `${receipt ? "Verified and saved" : "Saved without a receipt"} ${JSON.stringify(path)}. SHA-256 ${sha256}\n`,
    );
    return 0;
  },
} satisfies Command;

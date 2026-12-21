import { sandboxOperation } from "./sandbox-operation.ts";

const usage =
  "armada exec [sandbox-id] [--cwd PATH] [--timeout SECONDS] [--request-id UUID] [--org UUID] [--json] -- COMMAND";

export default sandboxOperation({
  name: "exec",
  summary: "Run a shell command",
  usage: {
    interactive: `  ${usage}
                                           Run a shell command in a sandbox`,
  },
  help: `Usage: ${usage}
Run a shell command after Armada login and server authorization; not an agent prompt.
Default cwd is /home/user. Timeout is integer seconds 1–600 (default 120).
On a runtime sandbox, use --request-id UUID to recover a command after a lost response.
Reuse that ID with the identical command, cwd and timeout on the same sandbox.
If the command was never admitted, this can start it. Native sandboxes reject request IDs.
Output is JSON with command exitCode, stdout/stderr and timeout/truncation information.
Inspect exitCode and timedOut; a successful CLI request is not proof the shell command succeeded.
Put options before -- so command flags are passed literally, not parsed as Armada options.
Example: armada exec SANDBOX_UUID --org ORG_UUID -- "git status --short"
`,
});

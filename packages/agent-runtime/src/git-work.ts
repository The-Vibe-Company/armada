import { gitWorkCollector } from "@armada/core/work-recovery";
import type { ChildOwner } from "./children.ts";
import { MAX_COMMAND_RESPONSE_BYTES } from "./protocol.ts";

export function gitWorkInterpreter(signal: AbortSignal) {
  return [
    process.execPath,
    ["--no-install", "--no-env-file", "--config=/dev/null", "-"],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", HOME: "/home/user", BUN_BE_BUN: "1" },
      signal,
    },
  ] satisfies Parameters<ChildOwner["spawn"]>;
}

export async function readGitWork(owner: ChildOwner, directories: unknown, signal: AbortSignal) {
  const program = gitWorkCollector(directories);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const child = owner.spawn(...gitWorkInterpreter(deadline));
  try {
    const data = await new Promise<Buffer>((resolve, reject) => {
      let total = 0;
      const chunks: Buffer[] = [];
      child.once("error", reject);
      child.stdout.once("error", reject);
      child.stderr.resume();
      child.stdout.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_COMMAND_RESPONSE_BYTES - 512) reject(Error("size_limit"));
        else chunks.push(chunk);
      });
      child.once("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(Error("collector_exit"))));
      child.stdin.end(program);
    });
    deadline.throwIfAborted();
    return JSON.parse(data.toString()) as unknown;
  } catch {
    return { status: "failed", reason: deadline.aborted ? "timeout" : "collector_failed" };
  } finally {
    await owner.release(child);
  }
}

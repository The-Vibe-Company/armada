import { availableParallelism, totalmem } from "node:os";
import {
  type DockerHostResources,
  type DockerResourceOverrides,
  dockerResourceLimits,
} from "./docker-resource-policy.ts";

export {
  type DockerHostResources,
  type DockerResourceOverrides,
  type DockerSandboxLimits,
  dockerResourceLimits,
  dockerResourcePolicy,
  GIB,
} from "./docker-resource-policy.ts";
export function dockerHostResources(): DockerHostResources {
  return { cpus: availableParallelism(), memoryBytes: totalmem() };
}
export function dockerResourceArgs(
  resources: DockerHostResources,
  overrides: DockerResourceOverrides = {},
  operation: "create" | "update" = "update",
): string[] {
  const limits = dockerResourceLimits(resources, overrides);
  const args = [
    "--cpus",
    String(limits.cpus),
    "--memory",
    String(limits.memoryBytes),
    "--memory-swap",
    String(limits.memoryBytes),
    "--pids-limit",
    String(limits.pids),
  ];
  if (operation === "create") {
    const mib = 1024 ** 2;
    const quarter = Math.floor(limits.memoryBytes / 4);
    const shm = Math.min(512 * mib, Math.max(64 * mib, quarter), Math.floor(limits.memoryBytes / 2));
    const tmp = Math.min(512 * mib, quarter);
    args.push("--shm-size", String(shm), "--tmpfs", `/tmp:rw,nosuid,nodev,size=${tmp},mode=1777`);
  }
  return args;
}

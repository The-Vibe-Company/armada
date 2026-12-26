import { createHash } from "node:crypto";
import { parseDockerDurableVolume } from "./docker-durable-volume.ts";
import { type DockerSnapshotBinding, isDockerImageReference, parseDockerSnapshotBinding } from "./docker-image.ts";
import type { DockerMachineRequest } from "./docker-machine.ts";
import { type GoldenConfig, parseGoldenConfig } from "./golden-config.ts";

export type BootstrapDescriptor = {
  serverUrl: string;
  artifact: { sha256: string; bytes: number };
  enrolmentToken: string;
};
export type DockerSnapshotBuildDescriptor = DockerSnapshotBinding & {
  config: GoldenConfig;
  token: string;
  armadaVersion: string;
};
export type DockerHostJob = { requestId: string; request: DockerMachineRequest } & (
  | { operation: "create" | "stop" | "delete" }
  | { operation: "deleteDurableVolume"; request: Required<Pick<DockerMachineRequest, "durableVolume">> }
  | { operation: "deletePhysical"; machineId: string }
  | { operation: "restore"; predecessor: { request: DockerMachineRequest; machineId: string } }
  | { operation: "bootstrap" | "resume"; bootstrap: BootstrapDescriptor }
  | { operation: "buildSnapshot"; build: DockerSnapshotBuildDescriptor }
);
export function dockerMachineJobId(
  generation: string,
  operation: "bootstrap" | "stop" | "delete" | "deletePhysical" | "deleteDurableVolume",
) {
  const digest = createHash("sha256").update(`docker-machine:${generation}:${operation}`).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function invalid(): never {
  throw new Error("Invalid host job");
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) invalid();
}
function id(value: unknown): asserts value is string {
  if (typeof value !== "string" || !uuid.test(value)) invalid();
}
function parseMachineRequest(r: unknown) {
  const absolute = r !== null && typeof r === "object" && Object.hasOwn(r, "expiresAt");
  const durable = r !== null && typeof r === "object" && "durableVolume" in r;
  exact(r, [
    "sandboxId",
    "generation",
    "image",
    "ttlSeconds",
    ...(absolute ? ["expiresAt"] : []),
    ...(r !== null && typeof r === "object" && Object.hasOwn(r, "snapshot") ? ["snapshot"] : []),
    ...(durable ? ["durableVolume"] : []),
  ]);
  id(r.sandboxId);
  id(r.generation);
  if (
    !isDockerImageReference(r.image) ||
    typeof r.ttlSeconds !== "number" ||
    !Number.isInteger(r.ttlSeconds) ||
    r.ttlSeconds < 1 ||
    r.ttlSeconds > 86_400
  )
    invalid();
  const request: DockerMachineRequest = {
    sandboxId: r.sandboxId,
    generation: r.generation,
    image: r.image,
    ttlSeconds: r.ttlSeconds,
  };
  if (r.snapshot !== undefined) {
    request.snapshot = parseDockerSnapshotBinding(r.snapshot);
    if (request.image.includes("@")) invalid();
  }
  if (absolute) {
    const end = r.expiresAt;
    if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= 0 || end > 8_640_000_000_000_000) invalid();
    request.expiresAt = end;
  }
  if (durable) request.durableVolume = parseDockerDurableVolume(r.durableVolume) ?? invalid();
  return request;
}
/** Shared strict mailbox admission, with no network, cryptography or filesystem dependencies. */
export function parseDockerHostJob(value: unknown): DockerHostJob {
  if (!value || typeof value !== "object") invalid();
  const bootstrap = "operation" in value && (value.operation === "bootstrap" || value.operation === "resume");
  const build = "operation" in value && value.operation === "buildSnapshot";
  const physical = "operation" in value && value.operation === "deletePhysical";
  const restore = "operation" in value && value.operation === "restore";
  exact(value, [
    "requestId",
    "operation",
    "request",
    ...(bootstrap ? ["bootstrap"] : []),
    ...(build ? ["build"] : []),
    ...(physical ? ["machineId"] : []),
    ...(restore ? ["predecessor"] : []),
  ]);
  id(value.requestId);
  const request = parseMachineRequest(value.request);
  if (value.operation === "deleteDurableVolume") {
    if (!request.durableVolume) invalid();
    return {
      requestId: value.requestId,
      operation: value.operation,
      request: { ...request, durableVolume: request.durableVolume },
    };
  }
  if (
    typeof value.operation !== "string" ||
    !["create", "stop", "delete", "deletePhysical", "restore", "bootstrap", "resume", "buildSnapshot"].includes(
      value.operation,
    )
  )
    invalid();
  if (request.durableVolume && (restore || build || value.operation === "resume")) invalid();
  if (restore) {
    const predecessor = value.predecessor;
    exact(predecessor, ["request", "machineId"]);
    const source = parseMachineRequest(predecessor.request);
    if (
      source.durableVolume ||
      request.expiresAt === undefined ||
      request.sandboxId !== source.sandboxId ||
      request.generation === source.generation ||
      typeof predecessor.machineId !== "string" ||
      !/^[a-f0-9]{64}$/.test(predecessor.machineId)
    )
      invalid();
    return {
      requestId: value.requestId,
      operation: "restore",
      request,
      predecessor: { request: source, machineId: predecessor.machineId },
    };
  }
  if (physical) {
    if (typeof value.machineId !== "string" || !/^[a-f0-9]{64}$/.test(value.machineId)) invalid();
    return { requestId: value.requestId, operation: "deletePhysical", request, machineId: value.machineId };
  }
  if (build) {
    const b = value.build;
    exact(b, ["id", "ownerId", "visibility", "config", "token", "armadaVersion"]);
    if (
      typeof b.armadaVersion !== "string" ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(b.armadaVersion)
    )
      invalid();
    const binding = parseDockerSnapshotBinding({ id: b.id, ownerId: b.ownerId, visibility: b.visibility });
    if (binding.id !== request.sandboxId || typeof b.token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(b.token))
      invalid();
    return {
      requestId: value.requestId,
      operation: "buildSnapshot",
      request,
      build: { ...binding, config: parseGoldenConfig(b.config), token: b.token, armadaVersion: b.armadaVersion },
    };
  }
  if (!bootstrap)
    return { requestId: value.requestId, operation: value.operation as "create" | "stop" | "delete", request };
  const b = value.bootstrap;
  exact(b, ["serverUrl", "artifact", "enrolmentToken"]);
  exact(b.artifact, ["sha256", "bytes"]);
  if (
    typeof b.serverUrl !== "string" ||
    !/^https:\/\/[^\\/?#]+\/?$/i.test(b.serverUrl) ||
    typeof b.enrolmentToken !== "string" ||
    !/^armada_enrol_[0-9a-f]{64}$/.test(b.enrolmentToken) ||
    typeof b.artifact.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(b.artifact.sha256) ||
    typeof b.artifact.bytes !== "number" ||
    !Number.isInteger(b.artifact.bytes) ||
    b.artifact.bytes < 1 ||
    b.artifact.bytes > 512 * 1024 * 1024
  )
    invalid();
  let url: URL;
  try {
    url = new URL(b.serverUrl);
  } catch {
    return invalid();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    invalid();
  return {
    requestId: value.requestId,
    operation: value.operation as "bootstrap" | "resume",
    request,
    bootstrap: {
      serverUrl: url.origin,
      artifact: { sha256: b.artifact.sha256, bytes: b.artifact.bytes },
      enrolmentToken: b.enrolmentToken,
    },
  };
}
/** Preserve the pre-bootstrap stored machine-job bytes, including property order. */
export function canonicalDockerHostJob(value: unknown): string {
  const job = parseDockerHostJob(value);
  return JSON.stringify({
    operation: job.operation,
    request: job.request,
    ...(job.operation === "bootstrap" || job.operation === "resume" ? { bootstrap: job.bootstrap } : {}),
    ...(job.operation === "buildSnapshot" ? { build: job.build } : {}),
    ...(job.operation === "deletePhysical" ? { machineId: job.machineId } : {}),
    ...(job.operation === "restore" ? { predecessor: job.predecessor } : {}),
  });
}

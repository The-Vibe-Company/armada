import type { ProviderInventoryMachine } from "@armada/core";
import {
  type DockerEngineClient,
  DockerEngineError,
  dockerContainerPath,
} from "../../core/src/docker-engine-client.ts";
import { machineLabelQuery } from "./availability.ts";
import { type State, validId } from "./daemon.ts";

const labelPrefix = "dev.armada.machine.";
const containerId = /^[a-f0-9]{64}$/;
const inspectBatchSize = 32;
const maxInventoryContainers = 4096;
type Inspection = {
  Id?: unknown;
  Created?: unknown;
  Name?: unknown;
  Config?: { Labels?: Record<string, unknown> | null };
};

export function installationLabelFilters(
  state: Pick<State, "hostId" | "installationId">,
  kind: "machine" | "durable",
): string[] {
  if (!validId(state.hostId) || !validId(state.installationId)) throw new Error("Invalid Docker host registration");
  const prefix = kind === "machine" ? labelPrefix : "dev.armada.durable.";
  return [
    "--filter",
    `label=${prefix}installation=${state.installationId}`,
    "--filter",
    `label=${prefix}host=${state.hostId}`,
  ];
}

export function createDockerContainerInventory(
  engine: DockerEngineClient,
  state: Pick<State, "hostId" | "installationId">,
  deploymentId: string,
) {
  return {
    async *listInventory(signal?: AbortSignal): AsyncIterable<ProviderInventoryMachine & { containerName: string }> {
      signal?.throwIfAborted();
      if (!validId(state.hostId) || !validId(state.installationId)) throw new Error("Invalid Docker host registration");
      const init = () => ({
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
      });

      const rows = await engine.json<{ Id?: unknown }[]>(`/containers/json?all=1&${machineLabelQuery(state)}`, init());
      signal?.throwIfAborted();
      if (!Array.isArray(rows)) throw new Error("Invalid Docker container inventory");
      const ids = rows.map((row) => row?.Id);
      if (
        ids.length > maxInventoryContainers ||
        ids.some((id) => typeof id !== "string" || !containerId.test(id)) ||
        new Set(ids).size !== ids.length
      )
        throw new Error("Invalid Docker container inventory");

      for (let offset = 0; offset < ids.length; offset += inspectBatchSize) {
        const batch = ids.slice(offset, offset + inspectBatchSize) as string[];
        const inspected = await Promise.all(
          batch.map((id) =>
            engine.json<Inspection | null>(`${dockerContainerPath(id)}/json`, init()).catch((error) => {
              if (error instanceof DockerEngineError && error.status === 404)
                throw new Error("Incomplete Docker container inspection");
              throw error;
            }),
          ),
        );
        signal?.throwIfAborted();
        for (const [index, row] of inspected.entries()) {
          const machineId = batch[index]!;
          if (!row || row.Id !== machineId) throw new Error("Unexpected Docker container inspection");
          const labels = row.Config?.Labels ?? {};
          const [installationId, hostId, sandboxId, generation] = ["installation", "host", "sandbox", "generation"].map(
            (key) => labels[`${labelPrefix}${key}`],
          );
          if (installationId !== state.installationId || hostId !== state.hostId) continue;
          if (!validId(sandboxId) || !validId(generation)) continue;
          const createdAt = new Date(typeof row.Created === "string" ? row.Created : NaN);
          if (!Number.isFinite(createdAt.getTime())) throw new Error("Invalid Docker container creation time");
          const containerName = typeof row.Name === "string" ? row.Name.replace(/^\//, "") : "";
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(containerName))
            throw new Error("Invalid Docker container name");
          signal?.throwIfAborted();
          yield { machineId, sandboxId, generation, deploymentId, createdAt, containerName };
        }
      }
    },
  };
}

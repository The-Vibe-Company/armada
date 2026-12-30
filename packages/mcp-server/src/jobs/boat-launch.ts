import { sha256Hex } from "@armada/auth";
import { createSqlVaultStore, resolveBoatKey, type Sql } from "@armada/core/server";
import { createBoatMachine } from "@armada/provider-boat";
import { createObservedBoatProvider } from "../observed-boat.ts";
import type { RuntimeConfigurationTarget } from "../runtime-configuration.ts";
import { type BoatAuthority, boatLaunchPayload, runFailedModalLaunchDelete, runModalLaunch } from "./modal-launch.ts";
import type { Job, JobContext } from "./runner.ts";

export const boatLaunchBinding = `select l.generation,l.outcome->'boat_authority' as authority from public.jobs l
  where l.sandbox_id=s.id and l.org_id=s.org_id and l.kind='launch'
    and l.outcome #>> '{modal_machine,entry,machineId}'=s.provider_sandbox_id
  order by l.generation limit 1`;

export function boatLaunchJobs(options: {
  sql: Sql;
  encryptionKey: string;
  deploymentId: string;
  fetch?: typeof fetch;
  prepareTicket: Parameters<typeof import("./modal-launch.ts").createModalLaunchJob>[3];
}) {
  const { sql, encryptionKey, deploymentId, prepareTicket } = options;
  async function target(job: Job) {
    const {
      rows: [row],
    } = await sql.query<RuntimeConfigurationTarget & { sourceVisibility: "org" | "private" }>(
      `select s.id, s.org_id as "orgId", s.owner_id as "ownerId", s.provider, s.harness, s.status,
              s.deleted_at as "deletedAt", s.stop_requested_at as "stopRequestedAt",
              s.expires_at as "expiresAt", s.credential_id as "credentialId",
              s.credential_version as "credentialVersion", s.repository_dir as "repositoryDir",
              s.source_golden_visibility as "sourceVisibility"
       from public.sandboxes s join public.members m on m.org_id=s.org_id and m.user_id=s.owner_id
       where s.id=$1 and s.lifecycle_generation=$2 and exists(select 1 from public.jobs j where j.id=$3 and j.org_id=s.org_id and j.sandbox_id=s.id and j.generation=s.lifecycle_generation) and s.provider='boat' and s.boat_runtime
         and s.deleted_at is null`,
      [job.sandbox_id, job.generation, job.id],
    );
    if (!row) throw new Error("Boat launch target is unavailable.");
    return row;
  }
  async function placement(job: Job, authority: BoatAuthority) {
    const sandbox = await target(job);
    const resolve = (tx?: Sql) =>
      resolveBoatKey(createSqlVaultStore(tx ?? sql), encryptionKey, {
        userId: sandbox.ownerId,
        orgId: sandbox.orgId,
        visibility: sandbox.sourceVisibility,
      });
    const { key, scope } = await resolve();
    const provider = { apiKey: key, deploymentId, ...(options.fetch && { fetch: options.fetch }) };
    const host = createObservedBoatProvider(provider, sandbox.id);
    if (scope !== authority.scope || (await host.backendIdentity?.())?.id !== authority.backendId)
      throw new Error("Boat launch authority changed.");
    const machine = (ticket: Parameters<typeof createBoatMachine>[2], authorize: () => Promise<void>) =>
      createBoatMachine(provider, host, ticket, authorize);
    return {
      sandbox,
      machine,
      keyDigest: await sha256Hex(JSON.stringify([scope, key])),
      async current(tx?: Sql) {
        const current = await resolve(tx);
        return current.scope === scope && current.key === key;
      },
    };
  }
  return {
    launch(job: Job, context: JobContext) {
      const prepare = async () => {
        const { allocation, boat } = boatLaunchPayload.parse(job.payload);
        const binding = await placement(job, boat);
        return {
          boat: binding.keyDigest,
          allocation,
          bindingRef: job.id,
          machine: binding.machine,
          canUseModalCredential: binding.current,
          prepareRuntimeTicket: () => prepareTicket(binding.sandbox),
        };
      };
      return runModalLaunch(sql, encryptionKey, job, context, prepare, "boat");
    },
    cleanup(job: Job, context: JobContext) {
      return runFailedModalLaunchDelete(sql, job, context, undefined, {
        encryptionKey,
        open: async (authorize, authority) => {
          const binding = await placement(job, authority);
          return binding.machine(
            async () => null,
            async () => {
              const current = await target(job);
              if (
                current.ownerId !== binding.sandbox.ownerId ||
                current.orgId !== binding.sandbox.orgId ||
                !(await binding.current())
              )
                throw new Error("Boat cleanup authority changed.");
              await authorize();
            },
          );
        },
      });
    },
  };
}

import type { Sql } from "@armada/core";
import { expireDurableDockerLaunch } from "./jobs/store.ts";

export const bootstrapIdSql =
  "left(encode(sha256(convert_to('docker-machine:' || b.daemon_generation::text || ':bootstrap', 'UTF8')), 'hex'),32)::uuid";
export const machineStartupMailbox = `(j.bound_operation='create' and j.request_id=b.daemon_generation
  or j.bound_operation='bootstrap' and j.request_id=${bootstrapIdSql})`;

export async function cancelDockerLaunchMailbox(tx: Sql, sandboxId: string, generation: string) {
  await expireDurableDockerLaunch(tx, sandboxId, generation);
  await tx.query(
    `update public.docker_host_jobs j set outcome='failed',completed_at=now(),cancelled_at=now()
     from public.docker_machine_bindings b where b.sandbox_id=$1 and b.machine_generation=$2
       and j.bound_sandbox_id=b.sandbox_id and j.host_id=b.host_id and j.outcome is null
       and ${machineStartupMailbox}`,
    [sandboxId, generation],
  );
}

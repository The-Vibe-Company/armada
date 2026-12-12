import {
  GoldenError,
  isSandboxPlacementProvider,
  LaunchError,
  mapSandboxRow,
  type ProviderResourceObservation,
  type SandboxRecord,
  type SandboxRow,
  type Sql,
} from "@armada/core";
import { capabilities } from "@armada/core/machine-capabilities";
import { validateProviderResourceObservation } from "../../core/src/resource-validation.ts";
import type { Caller } from "./caller.ts";
import { runtimeBridgeProfile } from "./provider-runtime-admission.ts";
import { type ResourceBudget, resourceSql } from "./resource-sql.ts";
import { claimSandboxResourceSample, RESOURCE_SAMPLING_VISIBLE } from "./sandbox-lifecycle.ts";

const resourceProvenance = {
  boat: "boat-dedicated-vm",
  modal: "modal-explicit-vm-v1",
  docker: null,
} satisfies Record<SandboxRow["provider"], ProviderResourceObservation["runtimeProvenance"] | null>;

export interface ResourceHistory {
  target: SandboxRecord;
  targetObservation: { at: string; observation: ProviderResourceObservation } | null;
  sessions: {
    sandbox: SandboxRecord;
    observations: { at: string; activity: "unknown"; observation: ProviderResourceObservation }[];
  }[];
}
export interface ResourceStore {
  /** One atomic ten-second admission per sandbox, bound to its lifecycle generation. */
  claim(sandboxId: string, now: Date): Promise<string | null>;
  append(
    sandboxId: string,
    observation: ProviderResourceObservation,
    now: Date,
    admissionToken: string,
    current?: ResourceBudget & {
      verify(tx: Sql, target: string, token: string, value: ProviderResourceObservation): Promise<boolean>;
    },
  ): Promise<void>;
  history(sandboxId: string, now: Date): Promise<ResourceHistory>;
}
interface ResourceRow extends SandboxRow {
  resource_sampling_claim_id: string | null;
  resource_sampling_after: string | Date | null;
  resource_sampling_generation: string | number | bigint | null;
  activity_until: string | Date | null;
  reconcile_lease_until: string | Date | null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validNow(now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new LaunchError("invalid_request", "Invalid observation time.");
  return now.toISOString();
}
const notFound = () => new GoldenError("not_found", "No such sandbox.");
const conflict = () => new GoldenError("conflict", "Observation does not match this physical session.");
/** Privileged SQL must recheck live visibility; scope is never accepted from observation payloads. */
export function createResourceStore(sql: Sql, caller: Caller): ResourceStore {
  const orgIds = caller.orgs.map((org) => org.orgId);
  const userId = caller.userId;
  const scope = [orgIds, userId];
  async function target(db: Sql, id: string, lock = false): Promise<ResourceRow> {
    if (!UUID.test(id)) throw notFound();
    const result = await db.query<ResourceRow>(
      `select s.*,s.lifecycle_generation::text as lifecycle_generation,
        s.resource_sampling_generation::text as resource_sampling_generation from public.sandboxes s where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid${lock ? " for update of s skip locked" : ""}`,
      [...scope, id],
    );
    const row = result.rows[0];
    if (!row && lock) {
      await target(db, id);
      throw conflict();
    }
    if (!row) throw notFound();
    return row;
  }
  return {
    async claim(id, now) {
      const at = validNow(now);
      if (!UUID.test(id)) throw notFound();
      const token = crypto.randomUUID();
      const admitted = await claimSandboxResourceSample(sql, orgIds, userId, id, token, at);
      if (admitted.rows[0]) return admitted.rows[0].token;
      await target(sql, id);
      return null;
    },
    async append(id, observation, now, admissionToken, current) {
      const at = validNow(now);
      if (!UUID.test(admissionToken)) throw conflict();
      if (
        !validateProviderResourceObservation(observation) ||
        observation.reading.cpuLogicalCpus === null ||
        observation.reading.memoryTotalBytes === null ||
        Buffer.byteLength(JSON.stringify(observation)) > 16384
      )
        throw new LaunchError("invalid_request", "Invalid resource observation.");
      await resourceSql(sql, current).transaction(async (db) => {
        const row = await target(db, id, true);
        const replay = await db.query<{ same: boolean }>(
          `select o.observation=$5::text::jsonb as same from public.resource_observations o
           join public.sandboxes s on s.id=o.sandbox_id where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid and o.admission_claim_id=$4::uuid`,
          [...scope, id, admissionToken, JSON.stringify(observation)],
        );
        if (replay.rows[0]) {
          if (!replay.rows[0].same) throw conflict();
          return;
        }
        if (
          row.resource_sampling_claim_id !== admissionToken ||
          row.resource_sampling_generation === null ||
          row.lifecycle_generation === undefined ||
          String(row.resource_sampling_generation) !== String(row.lifecycle_generation) ||
          !row.resource_sampling_after ||
          now.getTime() >= new Date(row.resource_sampling_after).getTime() ||
          now.getTime() < new Date(row.resource_sampling_after).getTime() - 10000 ||
          (row.activity_until !== null && now.getTime() < new Date(row.activity_until).getTime()) ||
          (row.reconcile_lease_until !== null && now.getTime() < new Date(row.reconcile_lease_until).getTime())
        )
          throw conflict();
        if (
          observation.providerSandboxId !== row.provider_sandbox_id ||
          !isSandboxPlacementProvider(row.provider) ||
          !capabilities(row.provider).resourceSampler ||
          observation.runtimeProvenance !== resourceProvenance[row.provider]
        )
          throw conflict();
        if (
          row.stop_requested_at ||
          row.deleted_at ||
          (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) ||
          !["ready", "running"].includes(row.status)
        )
          throw conflict();
        const previous = await db.query<{ observation: ProviderResourceObservation; observed_at: string | Date }>(
          `select o.observation,o.observed_at from public.resource_observations o join public.sandboxes s on s.id=o.sandbox_id
           where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid order by o.id desc limit 1`,
          [...scope, id],
        );
        const last = previous.rows[0];
        const existing = await db.query<{ id: string }>(
          `select o.id from public.resource_observations o join public.sandboxes s on s.id=o.sandbox_id
           where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid and o.physical_id=$4 and o.generation=$5 and o.boot_id=$6::uuid and o.uptime_ms=$7`,
          [
            ...scope,
            id,
            observation.physicalId,
            observation.generation,
            observation.reading.bootId,
            observation.reading.uptimeMs,
          ],
        );
        if (existing.rows.length) throw conflict();
        if (last) {
          if (now.getTime() < new Date(last.observed_at).getTime()) throw conflict();
          const prior = last.observation;
          const sameIncarnation =
            prior.physicalId === observation.physicalId &&
            prior.generation === observation.generation &&
            prior.reading.bootId === observation.reading.bootId;
          if (
            sameIncarnation &&
            (observation.reading.uptimeMs <= prior.reading.uptimeMs ||
              prior.reading.cpuLogicalCpus !== observation.reading.cpuLogicalCpus ||
              prior.reading.memoryTotalBytes !== observation.reading.memoryTotalBytes)
          )
            throw conflict();
          if (!sameIncarnation) {
            if (prior.generation === observation.generation) throw conflict();
            const seen = await db.query<{ id: string }>(
              `select o.id from public.resource_observations o join public.sandboxes s on s.id=o.sandbox_id
               where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid and o.physical_id=$4 and o.generation=$5 and o.boot_id=$6::uuid limit 1`,
              [...scope, id, observation.physicalId, observation.generation, observation.reading.bootId],
            );
            if (seen.rows.length) throw conflict();
          }
        }
        if (
          !runtimeBridgeProfile(row.provider)?.hostPorts &&
          (!current || !(await current.verify(db, id, admissionToken, observation)))
        )
          throw conflict();
        await db.query(
          `insert into public.resource_observations(sandbox_id,physical_id,generation,boot_id,uptime_ms,observed_at,observation,admission_claim_id)
           select s.id,$4,$5,$6::uuid,$7,$8::timestamptz,$9::text::jsonb,$10::uuid from public.sandboxes s
           where ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid`,
          [
            ...scope,
            id,
            observation.physicalId,
            observation.generation,
            observation.reading.bootId,
            observation.reading.uptimeMs,
            at,
            JSON.stringify(observation),
            admissionToken,
          ],
        );
        await db.query(
          `delete from public.resource_observations o using public.sandboxes s where o.sandbox_id=s.id and ${RESOURCE_SAMPLING_VISIBLE} and s.id=$3::uuid
           and (o.observed_at < $4::timestamptz-interval '14 days' or o.id not in (
             select r.id from public.resource_observations r where r.sandbox_id=s.id
             and r.observed_at >= $4::timestamptz-interval '14 days' order by r.id desc limit 720))`,
          [...scope, id, at],
        );
      });
    },
    async history(id, now) {
      const at = validNow(now);
      const selected = await target(sql, id);
      const selectedRecord = mapSandboxRow(selected);
      const capacity = selected.machine_size?.capacity;
      const comparable = !!selected.resource_project && !!capacity;
      const rows = comparable
        ? (
            await sql.query<SandboxRow>(
              `select s.* from public.sandboxes s where ${RESOURCE_SAMPLING_VISIBLE} and s.owner_id=$3::uuid and s.org_id=$4::uuid
         and s.golden_id=$5::uuid and s.provider=$6::public.sandbox_provider and s.harness=$7::public.harness
         and s.model is not distinct from $8::text and s.reasoning_effort is not distinct from $9::text
         and s.resource_project=$10::text::jsonb and s.machine_size->'capacity'=$11::text::jsonb
         order by s.created_at desc,s.id desc limit 10`,
              [
                ...scope,
                selected.owner_id,
                selected.org_id,
                selected.golden_id,
                selected.provider,
                selected.harness,
                selected.model,
                selected.reasoning_effort,
                JSON.stringify(selected.resource_project),
                JSON.stringify(capacity),
              ],
            )
          ).rows
        : [selected];
      const readings = await sql.query<{
        sandbox_id: string;
        observed_at: string | Date;
        observation: ProviderResourceObservation;
      }>(
        `select s.id as sandbox_id,r.observed_at,r.observation
         from public.sandboxes s cross join lateral (
           select o.id,o.observed_at,o.observation from public.resource_observations o
           where o.sandbox_id=s.id and o.observed_at >= $4::timestamptz-interval '14 days'
             and o.observed_at <= $4::timestamptz
           order by o.id desc limit (case when s.id=any($3::uuid[]) then 720 else 1 end)
         ) r where ${RESOURCE_SAMPLING_VISIBLE} and (s.id=any($3::uuid[]) or s.id=$5::uuid)
         order by s.id,r.id`,
        [...scope, rows.map((row) => row.id), at, selected.id],
      );
      const bySandbox = new Map<string, ResourceHistory["sessions"][number]["observations"]>();
      for (const reading of readings.rows) {
        const points = bySandbox.get(reading.sandbox_id) ?? [];
        points.push({
          at: new Date(reading.observed_at).toISOString(),
          activity: "unknown",
          observation: reading.observation,
        });
        bySandbox.set(reading.sandbox_id, points);
      }
      const latest = bySandbox
        .get(selected.id)
        ?.findLast((point) => Date.parse(point.at) >= now.getTime() - 7 * 86400000);
      const targetObservation = latest ? { at: latest.at, observation: latest.observation } : null;
      const sessions =
        !comparable && !targetObservation
          ? []
          : rows.map((row) => ({
              sandbox: mapSandboxRow(row),
              observations: bySandbox.get(row.id) ?? [],
            }));
      return { target: selectedRecord, targetObservation, sessions };
    },
  };
}

/** Server maintenance only: permanently delete expired evidence even for inactive sandboxes.
 * The table is service-role-only; this operation never returns observations or user data.
 */
export async function pruneResourceObservations(sql: Sql, now: Date): Promise<void> {
  await sql.query("delete from public.resource_observations where observed_at < $1::timestamptz-interval '14 days'", [
    validNow(now),
  ]);
}

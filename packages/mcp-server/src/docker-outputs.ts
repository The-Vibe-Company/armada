import { randomUUID } from "node:crypto";
import { OUTPUT_MAX_READ_BYTES, type OutputChunkRequest } from "@armada/core";
import {
  OutputCollectionError,
  type OutputFile,
  type Provider,
  parseOutputChunk,
  parseOutputEntries,
  parseOutputFiles,
  type Sql,
} from "@armada/core/server";
import { createRuntimeCommands } from "./runtime-commands.ts";
import { createRuntimeEnrolments } from "./runtime-enrolment.ts";
import { consumeRuntimeRead, runtimeReadQueueBusy } from "./runtime-reads.ts";
import { captureFinalOutputs, recordOutputFailure } from "./sandbox-outputs.ts";

type Clock = Parameters<typeof createRuntimeCommands>[2];
type OutputReader = Pick<Provider, "readOutputs" | "listOutputEntries" | "readOutputChunk" | "outputReadBytes">;

/** Docker sandboxes have no provider exec: the machine channel is the host daemon, and the only
 * server-to-sandbox channel is the enrolled runtime. Outputs use its fixed, read-only
 * `readOutputs` operation (never caller commands), under the owner's live runtime fence. */
const READ_TIMEOUT_MS = 25_000;

/** The runtime's readOutputs result as output files, or null when Armada rejects it. */
function parsed(result: unknown): OutputFile[] | null {
  if (!result) return null;
  try {
    return parseOutputFiles((result as { files?: unknown }).files);
  } catch {
    return null;
  }
}

export function createDockerOutputReader(sql: Sql, key: string, clock?: Clock) {
  const commands = createRuntimeCommands(createRuntimeEnrolments(sql, key), key, clock);
  const now = clock ? () => clock.now() : () => Date.now();
  /** `expectedEpoch` fences the read to an already validated runtime authority. */
  return (id: string, expectedEpoch?: string): OutputReader => {
    async function read<T>(
      request: { signal?: AbortSignal },
      decode: (result: unknown) => T | null,
      part?: OutputChunkRequest | null,
    ): Promise<T | null> {
      const row = (
        await sql.query<{ owner_id: string }>(
          `select owner_id from public.sandboxes where id=$1 and provider='docker' and not application_secret_tainted`,
          [id],
        )
      ).rows[0];
      if (!row) return null;
      // A cancelled read (deadline or worker shutdown) never cleans up or enqueues after this.
      request.signal?.throwIfAborted();
      // The deadline is part of the request id: once it passes, the read is never dispatched and
      // never counts as pending (`expiredRuntimeRead`), even if this process never returns here.
      const deadline = now() + READ_TIMEOUT_MS;
      // The runtime answers its queue in order: never wait behind an unanswered command (a long
      // exec, a prompt a stop is about to cancel) or pile reads up. The previous snapshot stays.
      // One in-flight read is not busy: reads are fast and read-only, so a pre-stop capture queues
      // behind a periodic sample and takes its own fresh read before the stop is admitted (after
      // admission the runtime fence refuses the sample's reply, which would otherwise be lost).
      if (await runtimeReadQueueBusy(sql, id, now(), 1)) return null;
      const requestId = `outputs_${deadline}_${randomUUID().replaceAll("-", "")}`;
      // Parsed once: under a request the boundary's check parses this same reply.
      let files: T | null | undefined;
      try {
        const reply = await commands.call(
          row.owner_id,
          { version: 1, requestId, sandboxId: id, op: "readOutputs", ...(part !== undefined ? { part } : {}) },
          {
            timeoutMs: READ_TIMEOUT_MS,
            ...(request.signal ? { signal: request.signal } : {}),
            ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
            // Same parse as the snapshot below, so a reply whose files Armada rejects is not `ok`.
            accept: (candidate) => {
              files = decode(candidate.body.result);
              return files !== null;
            },
          },
        );
        if (reply.requestId === requestId && reply.status === 409 && reply.body.error === "output_limit")
          throw new OutputCollectionError("output_limit");
        if (part === null && reply.body.error === "invalid_request")
          throw new OutputCollectionError("output_protocol_unsupported");
        if (reply.status !== 200 || reply.body.requestId !== requestId) return null;
        const decoded = files === undefined ? decode(reply.body.result) : files;
        if (part && decoded) await consumeRuntimeRead(sql, key, id, reply, "output_consumed");
        return decoded;
      } catch (error) {
        if (error instanceof OutputCollectionError) throw error;
        // Not live (stop requested, no enrolment, other epoch), refused or timed out: keep the
        // previous snapshot. A read left unanswered expires at its deadline.
        return null;
      }
    }
    const values = (result: unknown) => (result as { values?: unknown } | null)?.values;
    return {
      outputReadBytes: OUTPUT_MAX_READ_BYTES,
      readOutputs: (request) => read(request, parsed),
      listOutputEntries: (request) =>
        read(
          request,
          (result) => {
            try {
              return parseOutputEntries(values(result));
            } catch {
              return null;
            }
          },
          null,
        ),
      readOutputChunk: (request) =>
        read(
          request,
          (result) => {
            try {
              return parseOutputChunk(values(result), request.chunk);
            } catch {
              return null;
            }
          },
          request.chunk,
        ),
    };
  };
}

/** Final capture before an Armada-initiated Docker stop is enqueued: the runtime refuses commands
 * once a stop is requested, so this must precede the stop admission. Bounded; failure keeps the
 * last sample and never blocks the stop. */
export async function captureDockerStopOutputs(
  sql: Sql,
  key: string,
  id: string,
  options: { timeoutMs?: number; reader?: (id: string, expectedEpoch?: string) => OutputReader; epoch?: string } = {},
): Promise<void> {
  try {
    const target = (
      await sql.query(
        `select 1 from public.sandboxes s where s.id=$1 and s.provider='docker' and s.status in ('ready','running')
         and s.stop_requested_at is null and not exists(select 1 from public.docker_host_jobs j
           where j.bound_sandbox_id=s.id and j.bound_operation in ('stop','delete') and j.outcome is null)`,
        [id],
      )
    ).rows[0];
    if (!target) return;
    const reader = (options.reader ?? createDockerOutputReader(sql, key))(id, options.epoch);
    await captureFinalOutputs(sql, reader, id, { key, signal: AbortSignal.timeout(options.timeoutMs ?? 12_000) }).catch(
      () => {},
    );
  } catch {
    void recordOutputFailure(sql, id, "sandbox_output_final_capture_failed", "collector_failed").catch(() => {});
  }
}

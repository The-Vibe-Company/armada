import { describe, expect, spyOn, test } from "bun:test";
import { createMemoryAuthStore, sha256Hex } from "@armada/auth";
import { createSqlVaultStore, encryptSecret, type Harness, type Provider } from "@armada/core/server";
import { admitClaimedAccountTurn, createTurnDispatchJob } from "../src/account-turn-dispatch.ts";
import { createTurnExecutor } from "../src/account-turn-execute.ts";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { dispatchControlCommand } from "../src/control.ts";
import { createSqlData } from "../src/data.ts";
import { providerRegistry } from "../src/http.ts";
import { createResumeJob } from "../src/jobs/resume.ts";
import { createJobsRunner } from "../src/jobs/runner.ts";
import { createJobsStore, JOBS_WAKE, mergeStopOutcome } from "../src/jobs/store.ts";
import { controlRoutes } from "../src/modules.ts";
import { continueRequest } from "../src/request-observability.ts";
import { createRuntimeCheckpoint, createRuntimeStopCheckpoint } from "../src/runtime-checkpoint.ts";
import { createRuntimeFollowup } from "../src/runtime-followup.ts";
import { createRuntimeProgress } from "../src/runtime-progress.ts";
import { createRuntimeResume, type RuntimeResumeReceipt, type RuntimeTurnClaim } from "../src/runtime-resume.ts";
import { createRuntimeServing } from "../src/runtime-serving.ts";
import { changeStoppedSandboxCredential, createSandboxLifecycle } from "../src/sandbox-lifecycle.ts";
import { ResumeTurnDeferred } from "../src/tool-error.ts";
import { runtimeWakes, SANDBOX_ADMISSION_WAKE } from "../src/wake-bus.ts";
import { archivedBoat, runBoatStop } from "./boat-stop.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import {
  configureRuntimeFixture,
  deliveryIds,
  persistDrainingAck,
  restoredModalInfo,
  retainedModalFixture,
  runtimeFixture,
  scopedRuntimeFixture,
} from "./runtime.fixture.ts";
import { runClaimedStop } from "./stop-job.fixture.ts";
import { ENCRYPTION_KEY, fakeBoat, PUBLIC_URL } from "./support.ts";

const sharedDatabase = rowOnlyDatabase();

async function stopped(harness: Harness = "codex", provider: "boat" | "modal" = "boat", idle = false) {
  const f = await runtimeFixture(await sharedDatabase(), provider, harness, idle);
  return configureRuntimeFixture(f, async () => {
    const cp = await createRuntimeCheckpoint(
      f.sql,
      ENCRYPTION_KEY,
      f.bridge,
    )(f.caller, { id: f.row.id, request_id: crypto.randomUUID(), runtimeVersion: 1 });
    await f.db.query("update sandboxes set stop_requested_at=now(),status='stopping' where id=$1", [f.row.id]);
    await f.db.query("update sandboxes set stop_requested_at=null,status='stopped',stopped_at=now() where id=$1", [
      f.row.id,
    ]);
    return Object.assign(f, { cp });
  });
}
const input = (id: string) => ({
  id,
  request_id: crypto.randomUUID(),
  runtimeVersion: 1 as const,
  prompt: "continue the previous conversation",
});

test("a stopped Antigravity Modal sandbox refuses resume before activation", async () => {
  const f = await stopped("antigravity", "modal", true);
  const resume = createRuntimeResume(f.sql, async () => {
    throw Error("Antigravity must not activate retained compute");
  });
  await expect(resume(f.caller, input(f.row.id))).rejects.toMatchObject({
    code: "unavailable",
    message: "This harness cannot resume a stopped conversation.",
  });
  const turns = createAccountTurnQueue(f.sql, ENCRYPTION_KEY);
  const service = createResumeJob({
    sql: f.sql,
    key: ENCRYPTION_KEY,
    commands: f.bridge,
    turns,
    async provider() {
      throw Error("Unsupported harness must not allocate.");
    },
    async prepare() {
      throw Error("Unsupported harness must not prepare a ticket.");
    },
    async prepareMcp() {
      return undefined;
    },
    async restoreScopedAccess() {},
  });
  const send = createRuntimeFollowup(f.sql, ENCRYPTION_KEY, f.bridge, undefined, undefined, service.wake);
  await expect(send(f.caller, input(f.row.id), undefined, { fromQueue: true })).rejects.toMatchObject({
    code: "unavailable",
    message: "This harness cannot resume a stopped conversation.",
  });
  expect((await f.db.query("select 1 from jobs where sandbox_id=$1 and kind='resume'", [f.row.id])).rows).toEqual([]);
  expect((await f.db.query("select 1 from runtime_resumes where sandbox_id=$1", [f.row.id])).rows).toEqual([]);
});

describe.each(["boat", "modal"] as const)("historical %s resume receipt", (provider) => {
  const fixture = scopedRuntimeFixture(() => stopped("codex", provider), { perTest: true });
  test("replays the original durable receipt through the new route", async () => {
    const f = await fixture();
    const request = input(f.row.id);
    const conversation = f.first.conversationId!;
    const hash = await sha256Hex(
      JSON.stringify({
        id: request.id,
        requestId: request.request_id,
        conversation,
        prompt: request.prompt,
      }),
    );
    const receipt = {
      id: request.id,
      requestId: request.request_id,
      promptId: "accepted",
      conversationId: conversation,
      status: "running",
      resumed: true,
      runtime: { kind: "armada", epoch: "2" },
      sourceCheckpoint: { epoch: "1", watermark: f.cp.checkpoint.watermark },
    } satisfies RuntimeResumeReceipt;
    await f.sql.query(
      `insert into public.runtime_resumes(sandbox_id,request_id,source_epoch,target_epoch,watermark,request_hash,
        conversation_id,model,reasoning_effort,phase,receipt,verified_at)
        values($1,$2,1,2,$3,$4,$5,'gpt-5.4','high','complete',$6::jsonb,now())`,
      [request.id, request.request_id, f.cp.checkpoint.watermark, hash, conversation, JSON.stringify(receipt)],
    );
    await rotateAccount(f);
    const resume = createRuntimeResume(f.sql, async () => {
      throw Error("Historical receipts never admit another resume.");
    });
    expect(await resume(f.caller, request)).toEqual(receipt);
    const turns = createAccountTurnQueue(f.sql, ENCRYPTION_KEY);
    expect(await turns.accept(f.caller, request)).toEqual(receipt);
    await expect(turns.accept(f.caller, { ...request, model: "changed" })).rejects.toMatchObject({ code: "invalid" });

    await expect(resume(f.caller, { ...request, prompt: "changed" })).rejects.toMatchObject({ code: "conflict" });
    expect((await f.sql.query("select 1 from jobs where sandbox_id=$1", [request.id])).rows).toEqual([]);
    expect(
      (await f.sql.query("select 1 from account_agent_reservations where sandbox_id=$1", [request.id])).rows,
    ).toEqual([]);
  });
});

async function rotateAccount(f: Awaited<ReturnType<typeof stopped>>) {
  const { rows } = await f.sql.query<{ version: number }>(
    "update credentials set value_enc=$2,max_agents=1 where id=$1 returning version",
    [f.account.id, await encryptSecret("rotated", ENCRYPTION_KEY)],
  );
  expect(rows[0]!.version).toBe(f.account.version + 1);
  await changeStoppedSandboxCredential(f.sql, f.row.id, f.account.id, rows[0]!.version);
}

async function claimedResume(placement: "boat" | "modal") {
  const f = await stopped("codex", placement);
  return configureRuntimeFixture(f, async () => {
    await rotateAccount(f);
    const { sql, caller } = f;
    const request = input(f.row.id);
    const turns = createAccountTurnQueue(sql, ENCRYPTION_KEY);
    const jobs = createJobsStore(sql, ENCRYPTION_KEY);
    const unavailable = async () => {
      throw Error("Admission cannot execute the restore.");
    };
    const service = createResumeJob({
      sql,
      key: ENCRYPTION_KEY,
      commands: f.bridge,
      turns,
      provider: unavailable,
      boat: unavailable,
      prepare: unavailable,
      prepareMcp: unavailable,
      restoreScopedAccess: unavailable,
    });
    const found = (await createSqlData(sql)(caller).sandboxes.get(request.id))!;
    await turns.accept(caller, request, { resumeOnly: true });
    const worker = crypto.randomUUID();
    const job = (await jobs.claim("turn_dispatch", worker, 30, 1))!;
    const claim: RuntimeTurnClaim = {
      canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
      handoffGeneration: (handoff) => jobs.handoffGeneration(job, worker, handoff),
    };
    expect(await admitClaimedAccountTurn(sql, { job, ...claim })).toHaveProperty("entry");
    const wake = (target = found, lease = claim) => service.wake(caller, target, request.request_id, lease);
    const state = async () =>
      (
        await sql.query(
          `select s.status,s.lifecycle_generation::int as generation,t.generation::int as turn,
             (select count(*)::int from account_agent_reservations r where r.sandbox_id=s.id) as slots,
             (select count(*)::int from jobs j where j.sandbox_id=s.id and j.kind='resume') as resumes
           from sandboxes s join jobs t on t.sandbox_id=s.id and t.id=$2 where s.id=$1`,
          [request.id, job.id],
        )
      ).rows[0];
    return Object.assign(f, { found, claim, jobs, turns, request, service, wake, state });
  });
}

describe.each(["boat", "modal"] as const)("%s retained admission", (placement) => {
  const fixture = scopedRuntimeFixture(() => claimedResume(placement), { perTest: true });
  test("competing requests share one rotated account slot and one claimed successor", async () => {
    const f = await fixture();
    const { caller, request, turns, found } = f;
    const generation = found.lifecycleGeneration!;
    expect(await f.state()).toEqual({ status: "stopped", generation, turn: generation, slots: 1, resumes: 0 });
    await expect(f.wake()).rejects.toBeInstanceOf(ResumeTurnDeferred);
    expect(await turns.accept(caller, request)).toMatchObject({ status: "queued" });
    await expect(
      createRuntimeResume(f.sql, f.service.resume)(caller, { ...request, prompt: "changed" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await turns.accept(caller, input(request.id), { resumeOnly: true })).toMatchObject({ status: "queued" });
    await expect(f.wake()).rejects.toThrow("Job cannot admit another generation");
    expect(await f.state()).toEqual({
      status: "starting",
      generation: generation + 1,
      turn: generation + 1,
      slots: 1,
      resumes: 1,
    });
    const { rows } = await f.sql.query(
      "select generation::int, outcome from jobs where kind='resume' and sandbox_id=$1",
      [request.id],
    );
    expect(rows).toMatchObject([
      {
        generation: generation + 1,
        outcome: {
          requestId: request.request_id,
          accountId: found.credentialId,
          accountVersion: found.credentialVersion,
          checkpoint: {
            epoch: f.cp.runtime.epoch,
            target: String(Number(f.cp.runtime.epoch) + 1),
            watermark: f.cp.checkpoint.watermark,
          },
          ...(placement === "boat" ? { boatMachineId: found.providerSandboxId } : {}),
        },
      },
    ]);
  });

  test("an unrelated host field cannot reroute a golden resume", async () => {
    const f = await fixture();
    const decorated = { ...f.found, hostId: crypto.randomUUID() };
    await expect(f.wake(decorated)).rejects.toBeInstanceOf(ResumeTurnDeferred);
    expect(await f.state()).toMatchObject({ resumes: 1, slots: 1 });
  });

  test("an unclaimed wake cannot take over a dispatching turn", async () => {
    const f = await fixture();
    const before = await f.state();
    await expect(f.service.wake(f.caller, f.found, f.request.request_id)).rejects.toMatchObject({ code: "conflict" });
    expect(await f.state()).toEqual(before);
  });

  test("a competing stop wins before the generation handoff", async () => {
    const f = await fixture();
    const { id, lifecycleGeneration, orgId } = f.found;
    const stop = await f.jobs.enqueue("stop", id, lifecycleGeneration!, placement, null, {
      orgId,
      maxAttempts: 1,
      deadline: new Date("2099-01-01"),
    });
    if (placement === "modal") await mergeStopOutcome(f.sql, stop, { output: { inline: [] } });
    const before = await f.state();
    await expect(f.wake()).rejects.toMatchObject({ code: "conflict" });
    expect(await f.state()).toEqual(before);
  });

  test("losing the turn after recording authority rolls back the entire handoff", async () => {
    const f = await fixture();
    const before = await f.state();
    await expect(
      f.wake(f.found, {
        ...f.claim,
        handoffGeneration: (handoff) =>
          f.claim.handoffGeneration({
            ...handoff,
            async advance(tx, job) {
              await handoff.advance(tx, job);
              const pending = await tx.query(
                `select r.outcome->>'requestId' as request,s.task_prompt_id,t.generation::text as turn
                   from jobs t join sandboxes s on s.id=t.sandbox_id and s.lifecycle_generation=t.generation+1
                   join jobs r on r.sandbox_id=s.id and r.kind='resume' and r.generation=s.lifecycle_generation
                   where t.id=$1 and s.status='starting'`,
                [job.id],
              );
              expect(pending.rows).toEqual([
                { request: f.request.request_id, task_prompt_id: null, turn: job.generation },
              ]);
              await tx.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
            },
          }),
      }),
    ).rejects.toThrow("Turn admission did not advance");
    expect(await f.state()).toEqual(before);
    await expect(f.wake()).rejects.toBeInstanceOf(ResumeTurnDeferred);
    expect(await f.state()).toMatchObject({ resumes: 1, slots: 1 });
  });

  test.each(["account", "actor", "predecessor", "successor", "turn"] as const)(
    "refuses a changed %s before advancing",
    async (changed) => {
      const f = await fixture();
      const { id, orgId, ownerId, credentialId, lifecycleGeneration } = f.found;
      if (changed === "account")
        await f.sql.query("update credentials set status='revoked' where id=$1", [credentialId]);
      if (changed === "actor")
        await f.sql.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1 and org_id=$2", [ownerId, orgId]);
      if (changed === "successor")
        await f.jobs.enqueue(
          "resume",
          id,
          lifecycleGeneration! + 1,
          placement,
          {},
          { orgId, maxAttempts: 1, deadline: new Date("2099-01-01") },
        );
      if (changed === "turn")
        await f.sql.query("update account_turn_queue set credential_version=credential_version+1 where sandbox_id=$1", [
          id,
        ]);
      const before = await f.state();
      await expect(
        f.wake(changed === "predecessor" ? { ...f.found, providerSandboxId: "other" } : f.found),
      ).rejects.toMatchObject({ code: changed === "account" ? "not_found" : "conflict" });
      expect(await f.state()).toEqual(before);
    },
  );
});

describe("Modal retained stop", () => {
  const fixture = scopedRuntimeFixture(async () => runtimeFixture(await sharedDatabase(), "modal"), {
    perTest: true,
  });

  test.each([false, true])(
    "retained stop publishes the checkpoint and captures output once (recover=%s)",
    async (recover) => {
      const f = await fixture();
      let needsRetry = recover;
      let captures = 0;
      let state: "ready" | "stopped" = "ready";
      let retained: { epoch: string; watermark: number } | undefined;
      const host = {
        id: "modal",
        async get() {
          return { id: f.row.providerSandboxId, state, providerState: state, physicalGeneration: "1" };
        },
        async readOutputs() {
          captures++;
          return [{ name: "last.txt", bytes: new Uint8Array([42]) }];
        },
        async runtimeStopMachine({ checkpoint }: { checkpoint: typeof retained }) {
          return {
            physical: { machineId: f.row.providerSandboxId, generation: 1 },
            machine: {
              async stop({ sandboxId, generation }: { sandboxId: string; generation: number }) {
                if (needsRetry) {
                  needsRetry = false;
                  throw Error("Worker interrupted after final output capture");
                }
                retained = checkpoint;
                state = "stopped";
                return { sandboxId, generation, kind: "image", ref: "image" };
              },
            },
          };
        },
      };
      const serve = createRuntimeServing(f.sql, ENCRYPTION_KEY);
      const store = createSqlVaultStore(f.sql);
      const providers = providerRegistry({
        vault: store,
        encryptionKey: ENCRYPTION_KEY,
        providerFor: () => {
          throw Error("Unexpected Boat fallback");
        },
        modalTokensFor: async () => ({ tokenId: "id", tokenSecret: "secret", scope: "org" }),
        modalProviderFor: () => ({
          provider: host as unknown as Provider,
          captureRuntimeWork: async () => ({ status: "clean" }),
        }),
        runtimeProviderFor: serve,
      });
      const controls = {
        authStore: createMemoryAuthStore(),
        supabase: { supabaseUrl: "https://unused.test", anonKey: "fixture" },
        store,
        encryptionKey: ENCRYPTION_KEY,
        data: createSqlData(f.sql),
        providers,
        runtimeStopCheckpoint: createRuntimeStopCheckpoint(
          f.sql,
          createRuntimeCheckpoint(f.sql, ENCRYPTION_KEY, f.bridge),
        ),
      };
      const stop = () => dispatchControlCommand(controlRoutes, "sandbox/stop", f.caller, { id: f.row.id }, controls);
      expect(await stop()).toMatchObject({ status: "stopping" });
      const resolve = async () => providers.resolve((await controls.data(f.caller).sandboxes.get(f.row.id))!, f.caller);
      if (recover) {
        const first = await runClaimedStop(f.sql, resolve, false);
        expect(first.result.status).toBe("retry");
        expect(first.job.outcome).toBeNull();
        expect(
          (await f.db.query("select outcome->'output' as output from jobs where id=$1", [first.job.id])).rows,
        ).toMatchObject([{ output: { inline: [{ name: "last.txt" }] } }]);
        await f.db.query("update jobs set lease_until=now()-interval '1 second' where id=$1", [first.job.id]);
      }
      expect((await runClaimedStop(f.sql, resolve)).result.status).toBe("done");
      expect(captures).toBe(1);
      expect((await controls.data(f.caller).sandboxes.get(f.row.id))?.status).toBe("stopped");
      expect(retained).toMatchObject({ epoch: "1", watermark: expect.any(Number) });
    },
  );
});

async function reportStartupFailure(f: Awaited<ReturnType<typeof stopped>>, ticket: string, reason?: string) {
  const session = await f.authority.enrol(ticket);
  const response = await createRuntimeProgress(
    f.authority,
    ENCRYPTION_KEY,
  )(
    new Request(PUBLIC_URL + "/api/runtime/progress", {
      method: "POST",
      headers: { authorization: `Bearer ${session.runtimeToken}`, "x-armada-runtime-epoch": session.epoch },
      body: JSON.stringify({ stage: "runtime_failed", reason }),
    }),
  );
  expect(response?.status).toBe(200);
  const { rows } = await f.sql.query(
    `select t.actor,t.code,t.from_status,r.epoch::text,r.runtime_hash is null as revoked
     from sandbox_transitions t join runtime_enrolments r on r.sandbox_id=t.sandbox_id
       and r.lifecycle_generation=t.generation
     where t.sandbox_id=$1 and t.to_status='failed'`,
    [f.row.id],
  );
  expect(rows).toEqual([
    { actor: "lifecycle_runner", code: reason ?? "runtime_failed", from_status: "ready", epoch: "2", revoked: true },
  ]);
}

describe.each(["boat", "modal"] as const)("%s resume job", (placement) => {
  const fixture = scopedRuntimeFixture(() => stopped("codex", placement), { perTest: true });
  const scenarios = [
    "startup failure",
    "expired startup failure",
    "turn retired before startup failure settlement",
    "recovered",
    "draining exit",
    "expired",
    "exhausted",
    "lock refusal",
    "replaced lease",
  ];
  if (placement === "boat") scenarios.push("owner stop", "credential retry");
  if (placement === "modal") scenarios.push("startup failure with contradictory physical ID");
  test.each([...scenarios])("reconciles resume across %s", async (scenario) => {
    const f = await fixture();
    const expired = scenario === "expired";
    const lockRefused = scenario === "lock refusal" || scenario === "replaced lease";
    const refused = scenario === "exhausted" || lockRefused;
    if (refused) await f.sql.query("update credentials set max_agents=1 where id=$1", [f.account.id]);
    if (scenario === "exhausted")
      await f.sql.query("update public.sandboxes set lifecycle_generation=$2::bigint where id=$1", [
        f.row.id,
        String(Number.MAX_SAFE_INTEGER - (placement === "boat" ? 1 : 0)),
      ]);

    const jobs = createJobsStore(f.sql, ENCRYPTION_KEY);
    const firstGeneration = (await createSqlData(f.sql)(f.caller).sandboxes.get(f.row.id))!.lifecycleGeneration!;
    const adopt = placement === "modal" ? await retainedModalFixture(f.sql, f.row.id) : undefined;
    let allocated = false;
    let allocations = 0;
    let bootstraps = 0;
    let credentialFailure = scenario === "credential retry";
    let ticketToken: string | undefined;
    const restore = {
      epoch: f.cp.runtime.epoch,
      watermark: f.cp.checkpoint.watermark,
      conversationId: f.first.conversationId!,
    };
    const turns = createAccountTurnQueue(f.sql, ENCRYPTION_KEY);
    const explicitAdmission = Promise.withResolvers<void>();
    const service = createResumeJob({
      turns: {
        ...turns,
        async accept(...args) {
          const result = await turns.accept(...args);
          explicitAdmission.resolve();
          return result;
        },
      },
      sql: f.sql,
      key: ENCRYPTION_KEY,
      commands: f.bridge,
      async provider() {
        return {
          async get() {
            return restoredModalInfo(f.row.providerSandboxId);
          },
          async runtimeResumeMachine({ sandboxId, generation, checkpoint, ticket }) {
            expect(checkpoint).toMatchObject(restore);
            return {
              predecessor: { sandboxId, generation: generation - 1, kind: "image", ref: "retained" },
              async resume() {
                if (!allocated) {
                  allocated = true;
                  allocations++;
                  await adopt!(generation);
                  if (scenario.includes("contradictory"))
                    await f.sql.query(
                      `update modal_machines set record=record ||
                      '{"runtimeEvidence":{"version":1,"runtime":"vm","generation":8,"physicalId":"replacement"}}'
                      where request_key=$1`,
                      [f.row.id],
                    );
                  throw Error("Allocation reply lost");
                }
                return { sandboxId, generation, machineId: "replacement" };
              },
              async bootstrap(request) {
                const descriptor = await ticket(request);
                expect(descriptor?.artifact).toEqual({ sha256: "b".repeat(64), bytes: 5 });
                ticketToken = descriptor?.enrolmentToken;
                bootstraps++;
              },
            };
          },
        } as Pick<
          import("@armada/provider-modal").ModalProvider,
          "runtimeResumeMachine"
        > as import("@armada/provider-modal").ModalProvider;
      },
      async boat() {
        return {
          host: {
            async get(id: string) {
              expect(id).toBe(f.row.providerSandboxId);
              return {
                id,
                name: "retained",
                labels: {},
                providerState: allocated ? "ready" : "archived",
                state: allocated ? ("ready" as const) : ("stopped" as const),
                retainedSnapshot: "usable" as const,
                expiresAt: new Date(Date.now() + 86_400_000),
              };
            },
            async resumeRuntime(id: string) {
              expect(id).toBe(f.row.providerSandboxId);
              allocated = true;
              allocations++;
              throw Error("Activation reply lost");
            },
          } as unknown as ReturnType<typeof import("../src/observed-boat.ts").createObservedBoatProvider>,
          providerAuthority: "fixture",
          async authorize() {
            if (credentialFailure) {
              credentialFailure = false;
              throw Error("Credential lookup was interrupted");
            }
          },
          async bootstrap(_host, descriptor) {
            expect(descriptor.sandboxId).toBe(f.row.providerSandboxId);
            expect(descriptor.artifact).toEqual({ sha256: "b".repeat(64), bytes: 5 });
            ticketToken = descriptor.enrolmentToken;
            bootstraps++;
          },
        };
      },
      async prepare() {
        return {
          serverUrl: PUBLIC_URL,
          artifact: { sha256: "b".repeat(64), bytes: 5 },
          cacheDir: "/tmp/runtime",
          configuration: {},
        };
      },
      async prepareMcp() {
        return undefined;
      },
      async restoreScopedAccess() {},
    });
    const explicit = createRuntimeResume(f.sql, service.resume);
    const send = createRuntimeFollowup(f.sql, ENCRYPTION_KEY, f.bridge, undefined, undefined, service.wake);
    const execute = createTurnExecutor(createSqlData(f.sql), { runtimeSend: send });
    let injected = false;
    const turnRunner = createJobsRunner(jobs, {
      turn_dispatch: createTurnDispatchJob(f.sql, ENCRYPTION_KEY, (actor, turn, claim) => {
        if (!lockRefused) return execute(actor, turn, claim);
        return execute(actor, turn, {
          ...claim,
          async handoffGeneration(handoff) {
            try {
              return await claim.handoffGeneration({
                ...handoff,
                async advance(tx, job) {
                  await handoff.advance(tx, job);
                  injected = true;
                  throw Object.assign(new Error("lock unavailable"), { code: "55P03" });
                },
              });
            } finally {
              if (scenario === "replaced lease")
                await f.sql.query(
                  "update jobs set lease_epoch=lease_epoch+1,lease_owner=$2 where sandbox_id=$1 and kind='turn_dispatch'",
                  [f.row.id, crypto.randomUUID()],
                );
            }
          },
        });
      }),
    });
    const request = input(f.row.id);
    const joined = input(f.row.id);
    const runTurn = async (requestId = request.request_id) => {
      await f.sql.query(
        `update public.jobs set run_after=case when idem_key::jsonb->>5=$2 then '-infinity'::timestamptz
           else 'infinity'::timestamptz end where sandbox_id=$1 and kind='turn_dispatch' and state='queued'`,
        [f.row.id, requestId],
      );
      expect(await turnRunner.reconcileOne(new AbortController().signal)).toBe(true);
      await turnRunner.drain();
    };
    const wake = Promise.withResolvers<void>();
    const unsubscribe = runtimeWakes.subscribe(JOBS_WAKE, wake.resolve);
    const dispatchFailures = spyOn(console, "error");
    try {
      const readReceipt = () =>
        explicit(f.caller, request).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      const explicitFirst = placement === "boat" && scenario === "recovered";
      const waiting = explicitFirst ? readReceipt() : undefined;
      if (waiting) {
        const admitted = await Promise.race([explicitAdmission.promise, waiting]);
        if (admitted) throw Error("The explicit request resolved before durable admission.");
      } else {
        expect(await turns.accept(f.caller, request)).toMatchObject({ status: "queued" });
      }
      await runTurn();

      if (!waiting && !refused) {
        expect(dispatchFailures).not.toHaveBeenCalledWith(
          expect.stringContaining('"phase":"account_turn.dispatch.send"'),
        );
        const deferred = await f.sql.query(
          "select state, failure_reason, result_enc from account_turn_queue where sandbox_id=$1 and request_id=$2",
          [request.id, request.request_id],
        );
        expect(deferred.rows).toEqual([{ state: "dispatching", failure_reason: null, result_enc: null }]);
      }
      dispatchFailures.mockRestore();
      if (refused) {
        expect(injected).toBe(lockRefused);
        const receipt = await f.sql.query(
          `select q.state,q.dispatch_generation::text,j.state as job,
            (select count(*)::int from account_agent_reservations where sandbox_id=q.sandbox_id) as slots
            from account_turn_queue q join jobs j on j.sandbox_id=q.sandbox_id and j.kind='turn_dispatch'
            where q.sandbox_id=$1 and q.request_id=$2`,
          [request.id, request.request_id],
        );
        if (scenario === "replaced lease") {
          expect(receipt.rows).toEqual([
            { state: "dispatching", dispatch_generation: String(firstGeneration), job: "leased", slots: 1 },
          ]);
          return;
        }
        expect(receipt.rows).toEqual([{ state: "failed", dispatch_generation: null, job: "done", slots: 0 }]);
        await expect(turns.accept(f.caller, request)).rejects.toMatchObject({ code: "conflict" });
        await f.sql.query("update jobs set run_after='-infinity' where sandbox_id=$1", [request.id]);
        expect(await turnRunner.reconcileOne(new AbortController().signal)).toBe(false);
        expect(await createSqlData(f.sql)(f.caller).sandboxes.get(f.row.id)).toMatchObject({
          status: "stopped",
          lifecycleGeneration: firstGeneration,
        });
        expect(
          (await f.sql.query("select id from jobs where sandbox_id=$1 and kind='resume'", [f.row.id])).rows,
        ).toEqual([]);
        expect(allocations).toBe(0);
        return;
      }
      await wake.promise;
      const startupFailure = scenario.includes("startup failure");
      const receipt = waiting ?? (startupFailure || scenario === "draining exit" ? undefined : readReceipt());
      if (scenario === "recovered" || scenario === "credential retry")
        expect(await turns.accept(f.caller, joined, { resumeOnly: true })).toMatchObject({ status: "queued" });
      const owner = crypto.randomUUID();
      const attempt = async (owner: string) => {
        const job = (await jobs.claim("resume", owner, 30, 8))!;
        expect(job.generation).toBe(String(firstGeneration + 1));
        const result = await service.handler.run(job, {
          signal: new AbortController().signal,
          canDispatch: async (tx) => (await jobs.inspect(job, owner, tx)) === "dispatch",
          async handoffGeneration() {
            throw Error("Resume already owns the target generation");
          },
        });
        return { job, result };
      };
      const take = async () => {
        const { job, result } = await attempt(owner);
        expect(await jobs.complete(job, owner, result)).toBeTrue();
        return result.status;
      };
      const expectLoggedRetry = async () => {
        const logs: string[] = [];
        expect(await continueRequest(crypto.randomUUID(), take, (line) => logs.push(line))).toBe("retry");
        expect(logs.map((line) => JSON.parse(line))).toMatchObject([
          {
            event: "operator_failure",
            phase: "jobs.resume.run",
            sandboxId: f.row.id,
            operationId: expect.any(String),
            code: "retry",
            message: "Exception message withheld",
          },
        ]);
      };
      if (scenario === "credential retry") {
        await expectLoggedRetry();
        expect(allocations).toBe(0);
        await f.sql.query("update public.jobs set run_after=now() where sandbox_id=$1 and kind='resume'", [f.row.id]);
      }
      await expectLoggedRetry();
      await f.sql.query("update public.jobs set run_after=now() where sandbox_id=$1 and kind='resume'", [f.row.id]);
      if (expired) {
        await f.sql.query("update public.jobs set deadline_at=now() where sandbox_id=$1 and kind='resume'", [f.row.id]);
        expect(await take()).toBe("fail");
        expect(await receipt).toMatchObject({ error: { code: "conflict" } });
        expect((await jobs.claim("stop", owner, 30, 8))?.generation).toBe(String(firstGeneration + 1));
        expect(f.starts).toEqual([undefined]);
        return;
      }
      if (startupFailure) {
        const previousOwner = crypto.randomUUID();
        const { job: stale, result } = await attempt(previousOwner);
        expect(result.status).toBe("retry");
        expect(ticketToken).toBeDefined();
        await reportStartupFailure(f, ticketToken!, placement === "boat" ? "runtime_configuration" : undefined);
        await f.sql.query(
          `update jobs set lease_until=now(),deadline_at=case when $2 then now() else deadline_at end where id=$1`,
          [stale.id, scenario.startsWith("expired")],
        );
        if (scenario.startsWith("turn retired")) {
          await runTurn();
          expect(
            (await f.sql.query("select state from account_turn_queue where request_id=$1", [request.request_id])).rows,
          ).toEqual([{ state: "failed" }]);
        }
        expect(await take()).toBe("fail");
        expect(await jobs.complete(stale, previousOwner, result)).toBeFalse();
        expect(await jobs.claim("resume", owner, 30, 8)).toBeUndefined();
        expect(
          (
            await f.sql.query(
              `select j.state,q.state as receipt,q.result_enc is null as unpublished,s.status
           from jobs j join sandboxes s on s.id=j.sandbox_id
           join account_turn_queue q on q.sandbox_id=s.id and q.request_id=$2::uuid
           where j.id=$1 and j.lease_epoch=$3::bigint+1 and j.outcome#>>'{evidence,requestId}'=$2::text`,
              [stale.id, request.request_id, stale.lease_epoch],
            )
          ).rows,
        ).toEqual([{ state: "failed", receipt: "failed", unpublished: true, status: "failed" }]);
        await f.sql.query("update sandboxes set reconcile_after=now(),expires_at=now() where id=$1", [f.row.id]);
        const lifecycle = createSandboxLifecycle(
          f.sql,
          async () =>
            ({
              id: placement,
              get: async () => restoredModalInfo(f.row.providerSandboxId),
            }) as unknown as Provider,
        );
        expect(await lifecycle.reconcileOne()).toBeTrue();
        if (placement === "modal") {
          const replaced = scenario.includes("contradictory");
          if (replaced)
            await f.sql.query(
              `update modal_machines set record=record||'{"physicalId":"other"}' where request_key=$1`,
              [f.row.id],
            );
          await f.sql.query("update sandboxes set preservation_stop_generation=stop_generation where id=$1", [
            f.row.id,
          ]);
          const stops: string[] = [];
          const host = {
            id: "modal",
            async runtimeStopMachine() {
              const target = await f.sql.query<{ id: string }>(
                "select record->>'physicalId' as id from modal_machines where request_key=$1",
                [f.row.id],
              );
              const physical = { machineId: target.rows[0]!.id, generation: 8 };
              const stop = async () => {
                stops.push(physical.machineId);
                return null;
              };
              return { physical, machine: { stop } };
            },
          };
          const { job } = await runClaimedStop(f.sql, async () => host as unknown as Provider);
          expect(job.generation).toBe(stale.generation);
          expect(stops).toEqual(replaced ? [] : ["replacement"]);
        } else expect((await jobs.claim("stop", owner, 30, 8))?.generation).toBe(stale.generation);
        expect(await jobs.claim("stop", owner, 30, 8)).toBeUndefined();
        expect([allocations, bootstraps]).toEqual([1, 1]);
        expect(f.starts).toEqual([undefined]);
        return;
      }
      expect(await take()).toBe("retry");
      expect(ticketToken).toBeDefined();
      await f.reboot(restore, true, ticketToken);
      if (scenario === "owner stop") {
        const sandboxes = createSqlData(f.sql)(f.caller).sandboxes;
        await sandboxes.update(f.row.id, {
          ownerStop: true,
          status: "stopping",
          stoppedAt: null,
          stopRequested: true,
          expectedGeneration: firstGeneration + 1,
          advanceGeneration: true,
          activityToken: crypto.randomUUID(),
        });
        runtimeWakes.notify(SANDBOX_ADMISSION_WAKE);
        expect(await receipt).toMatchObject({ error: { code: "conflict" } });
        await f.sql.query("update public.jobs set run_after=now() where sandbox_id=$1 and kind='resume'", [f.row.id]);
        expect(await runBoatStop(f.sql, archivedBoat())).toBe("done");
        expect(await sandboxes.get(f.row.id)).toMatchObject({
          status: "stopped",
          lifecycleGeneration: firstGeneration + 2,
        });
        const next = input(f.row.id);
        expect(await turns.accept(f.caller, next)).toMatchObject({ status: "queued" });
        await runTurn(next.request_id);
        expect(await sandboxes.get(f.row.id)).toMatchObject({
          status: "starting",
          lifecycleGeneration: firstGeneration + 3,
        });
        expect(f.starts).toEqual([undefined]);
        return;
      }
      await f.sql.query("update public.jobs set run_after=now() where sandbox_id=$1 and kind='resume'", [f.row.id]);
      expect(await take()).toBe("done");
      expect(f.starts).toEqual([undefined]);
      if (scenario === "draining exit") {
        const {
          sql,
          caller,
          people: { org, owner },
        } = f;
        const { id, request_id } = request;
        await sql.query(
          "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
          [org, new Uint8Array([1])],
        );
        f.dropReplyOnce("prompt");
        await runTurn();
        await sql.query("update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1", [id]);
        await sql.query("update sandboxes set activity_until='-infinity' where id=$1", [id]);
        await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [id]);
        await runTurn();
        const native = f.journal.prompts().at(-1)!.promptId;
        await persistDrainingAck(f, request, native);
        await f.runner.flushOutbox();
        const identity = async () => {
          expect(await turns.status(caller, id, request_id)).toEqual({ nativePromptId: native });
          expect(await turns.publicPromptIds(caller, id, [native])).toEqual(new Map([[native, request_id]]));
          expect(await deliveryIds(sql, org, owner)).toContain(request_id);
        };
        await identity();
        await sql.query("update sandboxes set reconcile_after='-infinity' where id=$1", [id]);
        const lifecycle = createSandboxLifecycle(sql, async () => ({
          ...fakeBoat().provider,
          id: placement,
          async get(physicalId) {
            return {
              id: physicalId,
              name: "test",
              state: "stopped",
              providerState: "stopped",
              physicalExitConfirmed: true,
              labels: {},
            };
          },
        }));
        expect(await lifecycle.reconcileOne()).toBeTrue();
        expect(
          (
            await sql.query(
              `select q.queued_generation::text,q.dispatch_generation,q.state,q.result_enc is null as unpublished,s.lifecycle_generation::text,s.stopped_at is not null as exited
        from account_turn_queue q join sandboxes s on s.id=q.sandbox_id where q.request_id=$1`,
              [request_id],
            )
          ).rows,
        ).toEqual([
          {
            queued_generation: "1",
            dispatch_generation: null,
            state: "failed",
            unpublished: true,
            lifecycle_generation: "2",
            exited: true,
          },
        ]);
        await identity();
        return;
      }
      f.lose();
      await runTurn();
      await f.sql.query(
        "update public.account_turn_queue set dispatch_until=now() where sandbox_id=$1 and request_id=$2 and state='dispatching'",
        [f.row.id, request.request_id],
      );
      await runTurn();
      expect(await turns.status(f.caller, request.id, request.request_id)).toHaveProperty("nativePromptId");
      const accepted = await receipt!;
      if (!("value" in accepted)) throw accepted.error;
      expect(await turns.status(f.caller, request.id, request.request_id)).toMatchObject({
        nativePromptId: accepted.value.promptId,
      });
      if (placement === "boat") {
        expect((await createSqlData(f.sql)(f.caller).sandboxes.get(f.row.id))?.providerSandboxId).toBe(
          f.row.providerSandboxId,
        );
        expect(
          (
            await f.db.query("select observed_generation::text from boat_runtime_extension_state where sandbox_id=$1", [
              f.row.id,
            ])
          ).rows,
        ).toEqual([{ observed_generation: String(firstGeneration + 1) }]);
      }
      expect(allocations).toBe(1);
      expect(bootstraps).toBe(1);
      expect(f.starts).toEqual([undefined, "native-thread"]);
      expect(
        (
          await f.sql.query("select state from public.account_turn_queue where sandbox_id=$1 and request_id=$2", [
            joined.id,
            joined.request_id,
          ])
        ).rows,
      ).toEqual([{ state: "queued" }]);
      const { rows } = await f.sql.query(
        "select generation::text from public.jobs where sandbox_id=$1 and kind='resume'",
        [f.row.id],
      );
      expect(rows).toEqual([{ generation: String(firstGeneration + 1) }]);
      await f.sql.query("update public.sandboxes set expires_at=now() where id=$1", [f.row.id]);
      expect(await turns.accept(f.caller, request)).toMatchObject({ promptId: accepted.value.promptId });
      expect(await explicit(f.caller, request)).toEqual(accepted.value);
    } finally {
      unsubscribe();
      dispatchFailures.mockRestore();
    }
  });
});

const interruptedRestore = ["lost lease", "generation", "rotation", "cancel", "unknown restore", "unknown owner"];
const failureCuts = [
  "missing failure event",
  "unrelated failure",
  "missing ticket",
  "wrong actor",
  "conflicting restore failure",
  "contradictory live hash",
  "pending epoch",
  "newer epoch",
  "replaced machine",
  "expired ACK replacement",
  "lease during failure settlement",
  "machine during failure settlement",
  "event during failure settlement",
  "epoch during failure settlement",
  "generation during failure settlement",
];
const interruptions = [
  ...failureCuts,
  "enrolment",
  "expired ACK",
  "exhausted conflict",
  "exhausted missing proof",
  "exhausted missing record",
  "replacement at settlement",
  "rotation at settlement",
  ...interruptedRestore,
  "lost bootstrap reply",
  "replacement before enrolment",
];
test.each(interruptions)("Modal resume reconciles %s against the bound machine", async (cut) => {
  const f = await stopped("codex", "modal");
  await using resources = new AsyncDisposableStack();
  resources.defer(f.close);
  const jobs = createJobsStore(f.sql, ENCRYPTION_KEY);
  const turns = createAccountTurnQueue(f.sql, ENCRYPTION_KEY);
  const restore = {
    epoch: f.cp.runtime.epoch,
    watermark: f.cp.checkpoint.watermark,
    conversationId: f.first.conversationId!,
  };
  const adopt = await retainedModalFixture(f.sql, f.row.id);
  const replace = () =>
    f.sql.query(`update modal_machines set record=record||'{"physicalId":"other"}' where request_key=$1`, [f.row.id]);
  const rotate = async () =>
    f.sql.query("update credentials set value_enc=$2 where id=$1", [
      f.account.id,
      await encryptSecret("rotated", ENCRYPTION_KEY),
    ]);
  let providerCalls = 0,
    resumeCalls = 0,
    bootstrapCalls = 0;
  let ticketToken: string | undefined;
  const service = createResumeJob({
    turns,
    sql: f.sql,
    key: ENCRYPTION_KEY,
    commands: f.bridge,
    async provider() {
      providerCalls++;
      return {
        get: async () => restoredModalInfo(f.row.providerSandboxId),
        async runtimeResumeMachine({ sandboxId, generation, ticket }) {
          return {
            predecessor: { sandboxId, generation: generation - 1, kind: "image", ref: "retained" },
            async resume() {
              resumeCalls++;
              if (cut === "unknown restore") throw Error("Restore ownership unknown");
              if (resumeCalls > 1) return { sandboxId, generation, machineId: "replacement" };
              const identity = await adopt(generation);
              if (cut === "lost lease")
                await f.sql.query("update jobs set lease_owner=$2 where sandbox_id=$1 and kind='resume'", [
                  sandboxId,
                  crypto.randomUUID(),
                ]);
              if (cut === "rotation") await rotate();
              if (cut === "cancel")
                await f.sql.query("update sandboxes set status='stopping',stop_requested_at=now() where id=$1", [
                  sandboxId,
                ]);
              if (cut === "generation")
                await f.sql.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [
                  sandboxId,
                ]);
              return identity;
            },
            async bootstrap(request) {
              const token = (await ticket(request))?.enrolmentToken;
              if (ticketToken) expect(token === ticketToken).toBeTrue();
              ticketToken = token;
              bootstrapCalls++;
              if (cut === "lost bootstrap reply" && bootstrapCalls === 1) throw Error("Lost bootstrap reply");
            },
          };
        },
      } as Pick<
        import("@armada/provider-modal").ModalProvider,
        "runtimeResumeMachine"
      > as import("@armada/provider-modal").ModalProvider;
    },
    prepare: async () => ({
      serverUrl: PUBLIC_URL,
      artifact: { sha256: "b".repeat(64), bytes: 5 },
      cacheDir: "/tmp/runtime",
      configuration: {},
    }),
    prepareMcp: async () => undefined,
    restoreScopedAccess: async () => {},
  });
  await f.sql.query(
    "insert into public.sandbox_launch_stages(sandbox_id,activation,stage,at) values($1,1,'accepted',now())",
    [f.row.id],
  );
  const turnRunner = createJobsRunner(jobs, {
    turn_dispatch: createTurnDispatchJob(
      f.sql,
      ENCRYPTION_KEY,
      createTurnExecutor(createSqlData(f.sql), {
        runtimeSend: createRuntimeFollowup(f.sql, ENCRYPTION_KEY, f.bridge, undefined, undefined, service.wake),
      }),
    ),
  });
  expect(await turns.accept(f.caller, input(f.row.id))).toMatchObject({ status: "queued" });
  expect(await turnRunner.reconcileOne(new AbortController().signal)).toBe(true);
  await turnRunner.drain();

  const owner = crypto.randomUUID();
  const take = async () => {
    const job = (await jobs.claim("resume", owner, 30, 8))!;
    const result = await service.handler.run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => cut === "lost lease" || (await jobs.inspect(job, owner, tx)) === "dispatch",
      handoffGeneration: async () => {
        throw Error("unused");
      },
    });
    if (result.status === "fail" && cut.endsWith("during failure settlement")) {
      if (cut.startsWith("lease")) {
        await f.sql.query("update jobs set lease_until=now() where id=$1", [job.id]);
        expect((await jobs.claim("resume", crypto.randomUUID(), 30, 8))?.id).toBe(job.id);
        expect(await jobs.complete(job, owner, result)).toBeFalse();
      } else if (cut.startsWith("generation")) {
        await f.sql.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [f.row.id]);
        expect(await jobs.complete(job, owner, result)).toBeFalse();
      } else {
        if (cut.startsWith("event")) await f.sql.query("delete from sandbox_transitions where code='runtime_failed'");
        if (cut.startsWith("machine")) await replace();
        if (cut.startsWith("epoch")) await f.sql.query("update runtime_enrolments set epoch=epoch+1");
        await expect(jobs.complete(job, owner, result)).rejects.toThrow();
      }
    } else if (result.status === "done" && cut.endsWith("at settlement")) {
      if (cut === "replacement at settlement") await replace();
      else await rotate();
      await expect(jobs.complete(job, owner, result)).rejects.toThrow();
      expect((await f.sql.query("select state from jobs where id=$1", [job.id])).rows).toEqual([{ state: "leased" }]);
    } else expect(await jobs.complete(job, owner, result)).toBe(!["lost lease", "generation"].includes(cut));
    return result.status;
  };

  if (cut.startsWith("exhausted")) {
    if (cut.endsWith("record")) await f.sql.query("delete from modal_machines");
    await f.sql.query(
      `update jobs set attempts=max_attempts,deadline_at=now(),
      outcome=case $1::text when 'exhausted conflict' then jsonb_set(outcome,'{checkpoint,target}','"99"')
        when 'exhausted missing proof' then outcome-'checkpoint' else outcome end where kind='resume'`,
      [cut],
    );
    expect(await take()).toBe("retry");
    const proof = cut.endsWith("conflict") ? "99" : cut.endsWith("record") ? "2" : null;
    const { rows } =
      await f.sql.query(`select state, attempts>max_attempts as spent, outcome#>>'{checkpoint,target}' as proof,
      run_after>=deadline_at+interval '30 seconds' as delayed from jobs where kind='resume'`);
    expect(rows).toEqual([{ state: "queued", spent: true, proof, delayed: true }]);
    expect(providerCalls).toBe(0);
    return;
  }
  if (cut === "unknown owner") await f.sql.query("update modal_machines set owner_id=$1", [f.people.member]);
  const due = () =>
    f.sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and kind='resume'", [f.row.id]);
  expect(await take()).toBe("retry");
  if (interruptedRestore.includes(cut)) {
    expect(bootstrapCalls).toBe(0);
    expect(resumeCalls).toBe(cut === "unknown owner" ? 0 : 1);
    const { rows } = await f.sql.query(
      `select record->>'recoveryImageId' as image,record#>>'{runtimeCheckpoint,physicalId}' as source,
       state,outcome ? 'bootstrap_ticket_enc' as ticket from modal_machines cross join jobs where kind='resume'`,
    );
    const state = ["lost lease", "generation"].includes(cut) ? "leased" : "queued";
    expect(rows).toEqual([{ image: "retained", source: "source", state, ticket: false }]);
    return;
  }
  if (cut === "lost bootstrap reply") {
    await due();
    expect(await take()).toBe("retry");
  }
  const calls = cut === "lost bootstrap reply" ? 2 : 1;
  expect([providerCalls, resumeCalls, bootstrapCalls]).toEqual([calls, calls, calls]);
  expect(
    (
      await f.sql.query(
        "select outcome->>'bootstrap_acknowledged' as ack from public.jobs where sandbox_id=$1 and kind='resume'",
        [f.row.id],
      )
    ).rows,
  ).toEqual([{ ack: "true" }]);

  if (failureCuts.includes(cut)) {
    if (cut !== "expired ACK replacement") await reportStartupFailure(f, ticketToken!);
    if (cut === "missing failure event")
      await f.sql.query("delete from sandbox_transitions where code='runtime_failed'");
    if (cut === "unrelated failure")
      await f.sql.query("update sandbox_transitions set code='repository_access_refused' where code='runtime_failed'");
    if (cut === "missing ticket")
      await f.sql.query("update jobs set outcome=outcome-'bootstrap_ticket_enc' where kind='resume'");
    if (cut === "conflicting restore failure")
      await f.sql.query(`update jobs set outcome=outcome||'{"restoreFailure":"restore_failed"}' where kind='resume'`);
    if (cut === "contradictory live hash")
      await f.sql.query("update runtime_enrolments set runtime_hash=repeat('a',64)");
    if (cut === "wrong actor")
      await f.sql.query(`update jobs set outcome=jsonb_set(outcome,'{actorEpoch}','"999"') where kind='resume'`);
    if (cut === "pending epoch") await f.sql.query("update runtime_enrolments set epoch=epoch-1");
    if (cut === "newer epoch") await f.sql.query("update runtime_enrolments set epoch=epoch+1");
    if (cut === "replaced machine" || cut === "expired ACK replacement") await replace();
    await f.sql.query("update jobs set deadline_at=now(),run_after=now() where kind='resume'");
    const delayed = cut.endsWith("during failure settlement");
    expect(await take()).toBe(delayed ? "fail" : "retry");
    expect([providerCalls, resumeCalls, bootstrapCalls]).toEqual([1, 1, 1]);
    const { rows } = await f.sql.query(
      `select j.state,j.outcome ? 'bootstrap_acknowledged' as journal,q.state as receipt,
        exists(select 1 from jobs where kind='stop' and sandbox_id=j.sandbox_id) as cleanup
       from jobs j join account_turn_queue q on q.sandbox_id=j.sandbox_id and q.request_id::text=j.outcome->>'requestId'
       where j.kind='resume' and j.sandbox_id=$1`,
      [f.row.id],
    );
    expect(rows).toEqual([
      { state: delayed ? "leased" : "queued", journal: true, receipt: "dispatching", cleanup: false },
    ]);
    return;
  }
  if (cut === "expired ACK")
    await f.sql.query("update runtime_enrolments set enrolment_expires_at=now() where sandbox_id=$1", [f.row.id]);
  await due();
  expect(await take()).toBe("retry");
  expect([providerCalls, resumeCalls, bootstrapCalls]).toEqual([calls, calls, calls]);

  if (cut === "expired ACK") return;
  if (cut === "replacement before enrolment") {
    await replace();
    await expect(f.authority.enrol(ticketToken!)).rejects.toThrow("runtime_enrolment_denied");
    expect((await f.sql.query("select status from sandboxes where id=$1", [f.row.id])).rows).toEqual([
      { status: "starting" },
    ]);
    return;
  }
  let wakes = 0;
  const unsubscribe = runtimeWakes.subscribe(JOBS_WAKE, () => void wakes++);
  try {
    await f.reboot(restore, true, ticketToken);
    expect(wakes).toBeGreaterThan(0);
    expect(
      (
        await f.sql.query("select stage from public.sandbox_launch_stages where sandbox_id=$1 and stage='enrolled'", [
          f.row.id,
        ])
      ).rows,
    ).toEqual([{ stage: "enrolled" }]);
    expect(await take()).toBe("done");
    expect([resumeCalls, bootstrapCalls]).toEqual([calls, calls]);
  } finally {
    unsubscribe();
  }
});

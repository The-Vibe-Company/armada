import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSqlAuthStore } from "@armada/auth";
import {
  type AgentEvent,
  type DockerSandboxStatus,
  isSandboxPlacementProvider,
  ProviderError,
  type SandboxListMetadata,
  type Sql,
} from "@armada/core";
import {
  createSqlSandboxStore,
  createSqlVaultStore,
  createUsagePricingContext,
  encryptSecret,
} from "@armada/core/server";
import { parseSandboxListMetadata } from "../../../apps/dashboard/src/lib/sandbox-access.ts";
import { sandboxListText } from "../../cli/src/sandbox-list.ts";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import type { Caller } from "../src/caller.ts";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { controlFailureResponse } from "../src/control-errors.ts";
import { createSqlData } from "../src/data.ts";
import { createDockerBootstrapService } from "../src/docker-bootstrap-service.ts";
import { createDockerHostStore } from "../src/docker-host-store.ts";
import { createDockerRuntimeLifecycle } from "../src/docker-runtime-lifecycle.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { createResumeJob } from "../src/jobs/resume.ts";
import { createStopJob } from "../src/jobs/stop.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { observeRequest } from "../src/request-observability.ts";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { createSandboxBillingAccount } from "../src/sandbox-billing-account.ts";
import { callSharedTool } from "../src/tool-api.ts";
import { describeToolFailure } from "../src/tool-failure.ts";
import type { ToolContext } from "../src/tools.ts";
import {
  fixtureMachineId,
  pollMachineBootstrap,
  queueMachineAllocation,
  queueMachineCreate,
} from "./docker-create.fixture.ts";
import { bindDockerStopFixture, queueMailboxStop, runDockerStop, stopFixtureMachineId } from "./docker-stop.fixture.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { publishedFailure, publishedResponse } from "./published-response.ts";

const database = useMigratedDatabase();
const sql: Sql = {
  query: (q, v) => database().query(q, v),
  transaction: (work) => database().transaction((tx) => work({ query: (q, v) => tx.query(q, v) })),
};
const controls = createDockerSandboxControls(sql, Buffer.alloc(32, 13).toString("base64"));
const key = Buffer.alloc(32, 13).toString("base64");
const service = createDockerRuntimeLifecycle(sql, key);
const hosts = createDockerHostStore(sql, key);
const authority = createRuntimeEnrolments(sql, key);
const commands = createRuntimeCommands(authority, key);
const bootstrap = createDockerBootstrapService(sql, key, {
  serverUrl: "https://armada.example",
  architecture: "x64",
  manifest: {
    protocol: 1,
    platform: "linux",
    architecture: "x64",
    libc: "glibc",
    runtime: { sha256: "b".repeat(64), bytes: 42 },
    harnesses: { codex: { files: [{ path: "bin/codex" }] } },
  },
  credentials: launchCredentials(createSqlVaultStore(sql), key),
});
async function fixture(pendingCreate = false) {
  const db = database();
  const orgId = randomUUID(),
    userId = randomUUID(),
    adminId = randomUUID(),
    credentialId = randomUUID(),
    secret = `offline-lifecycle-${randomUUID()}`;
  await db.query(`insert into auth.users(id) values($1),($2)`, [userId, adminId]);
  await db.query(`insert into public.orgs(id,name) values($1,$2)`, [orgId, `lifecycle-${orgId}`]);
  await db.query(`insert into public.members(org_id,user_id,role) values($1,$2,'member'),($1,$3,'admin')`, [
    orgId,
    userId,
    adminId,
  ]);
  const actor = { userId, orgId },
    admin = { userId: adminId, orgId };
  const registration = await hosts.issueRegistration(admin),
    installationId = randomUUID();
  const host = await hosts.exchangeRegistration(registration.registrationToken, installationId);
  await db.query(`insert into public.credentials(id,scope,owner_id,kind,value_enc) values($1,'user',$2,'openai',$3)`, [
    credentialId,
    userId,
    await encryptSecret(secret, key),
  ]);
  const { sandbox, target, context } = await queueMachineCreate(
    sql,
    key,
    actor,
    {
      requestId: randomUUID(),
      hostId: host.hostId,
      image: `worker@sha256:${"a".repeat(64)}`,
      credentialId,
      credentialVersion: 1,
    },
    installationId,
  );
  if (pendingCreate)
    return { actor, admin, credentialId, secret, sandbox, installationId, ...host, enrol: () => deny() };
  await hosts.complete(host.hostToken, installationId, {
    requestId: sandbox.generation,
    outcome: "completed",
    machineId: fixtureMachineId,
  });
  await createSqlSandboxStore(sql, { turnModels: true }).recordUsagePricingContext?.(
    sandbox.id,
    createUsagePricingContext({
      harness: "codex",
      credentialKind: "openai",
      customEndpoint: false,
      credentialId: sandbox.credentialId,
      credentialVersion: sandbox.credentialVersion,
    }),
  );
  await bootstrap.bootstrapMachine(actor, target, context);
  const job = await pollMachineBootstrap(hosts, host.hostToken, installationId);
  if (job?.operation !== "bootstrap") throw Error("missing bootstrap");
  await hosts.complete(host.hostToken, installationId, { requestId: job.requestId, outcome: "completed" });
  const enrol = () => authority.enrol(job.bootstrap.enrolmentToken);
  return { actor, admin, credentialId, secret, sandbox, installationId, ...host, enrol };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function complete(session: Awaited<ReturnType<Fixture["enrol"]>>, payload: unknown, status = 200) {
  const next = await commands.next(session.runtimeToken, session.epoch);
  if (!next.command) throw Error("missing queued command");
  await commands.complete(session.runtimeToken, session.epoch, {
    epoch: session.epoch,
    requestId: next.command.requestId,
    status,
    body: { version: 1, requestId: next.command.requestId, result: payload },
  });
  return next.command;
}
async function ready(f: Fixture) {
  const session = await f.enrol(),
    requestId = randomUUID();
  expect(await service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "pending" });
  await complete(session, { ready: true, generation: session.epoch });
  expect(await service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "ready", epoch: session.epoch });
  return session;
}

async function lifecycleStatus(id: string) {
  return (await sql.query<{ status: string }>("select status from sandboxes where id=$1", [id])).rows[0]?.status;
}
function deny(): never {
  throw Error("A pending create has no bootstrap.");
}
function caller(actor: { userId: string; orgId: string }, role: "member" | "admin" = "member"): Caller {
  return { userId: actor.userId, orgs: [{ orgId: actor.orgId, role }], via: "supabase" };
}
async function invoke<T = Record<string, unknown>>(
  who: Caller,
  name: string,
  args: Record<string, unknown>,
  controller = controls,
): Promise<NoInfer<T>> {
  const reply = await controller.invoke(who, name, args, name === "send" ? {} : undefined);
  if (!reply.handled) throw Error("Docker request not handled");
  return reply.result as T;
}
async function publish(f: Fixture, session: Awaited<ReturnType<typeof ready>>, events: AgentEvent[], start = 1) {
  const response = await createRuntimeEvents(authority, key).route(
    new Request("https://armada.example/api/runtime/events", {
      method: "POST",
      headers: { authorization: `Bearer ${session.runtimeToken}`, "x-armada-runtime-epoch": session.epoch },
      body: JSON.stringify({
        sandboxId: f.sandbox.id,
        generation: session.epoch,
        events: events.map((event, index) => ({ sequence: start + index, event })),
      }),
    }),
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({ acknowledgedSequence: start + events.length - 1 });
}
async function rejected(work: Promise<unknown>, code: string) {
  try {
    await work;
    throw Error("request unexpectedly allowed");
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ provider: "docker", code });
  }
}

// The SQL boundary owns visibility, archive paging and machine acknowledgement;
// transport/schema coverage below can reuse this same real allocation fixture.
test("normal Docker reads authorize owner/admin with live membership, preserve native outcomes/usage, and retain archives", async () => {
  const db = database();
  const f = await fixture(),
    session = await ready(f),
    who = caller(f.actor),
    admin = caller(f.admin, "admin");
  const promptId = randomUUID(),
    conversationId = randomUUID();
  const input = { requestId: randomUUID(), text: "begin" };
  await service.prompt(f.actor, f.sandbox.id, input);
  await complete(session, { promptId, conversationId, status: "queued" });
  await service.prompt(f.actor, f.sandbox.id, input);
  const pending = await invoke<DockerSandboxStatus>(who, "status", { id: f.sandbox.id });
  expect(pending).toMatchObject({
    provider: "docker",
    hostId: f.hostId,
    image: f.sandbox.image,
    golden: null,
    model: f.sandbox.model,
    harness: "codex",
    visibility: "private",
    conversationIds: [conversationId],
    status: "running",
    prompt: { promptId, conversationId, state: "running" },
    settled: false,
  });
  await publish(f, session, [
    { id: "p-start", at: 1, kind: "prompt", promptId, conversationId, text: "begin", status: "running" },
    { id: "p-done", at: 2, kind: "prompt", promptId, conversationId, text: "begin", status: "finished" },
    {
      id: "tokens",
      at: 3,
      kind: "other",
      promptId,
      type: "armada/turnUsage",
      data: {
        model: f.sandbox.model,
        inputTokens: 50,
        outputTokens: 8,
        cachedTokens: 5,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    },
  ]);
  const settled = await invoke<DockerSandboxStatus>(admin, "status", { id: f.sandbox.id, prompt_id: promptId });
  expect(settled).toMatchObject({
    status: "ready",
    settled: true,
    prompt: { promptId, conversationId, state: "finished", reason: null },
    usage: {
      computeSeconds: expect.any(Number),
      turnCount: 1,
      turns: [{ promptId, inputTokens: 50, outputTokens: 8, cachedTokens: 5 }],
      tokenTotals: { inputTokens: 50, outputTokens: 8 },
    },
  });
  expect(settled.usage?.cost).toMatchObject({ usd: expect.any(String), unknown: null, unpricedTurns: 0 });
  const busy = { requestId: randomUUID(), text: "busy", conversationId };
  await service.prompt(f.actor, f.sandbox.id, busy);
  const busyCommand = (await commands.next(session.runtimeToken, session.epoch)).command;
  if (!busyCommand) throw Error("missing busy command");
  await commands.complete(session.runtimeToken, session.epoch, {
    epoch: session.epoch,
    requestId: busyCommand.requestId,
    status: 409,
    body: { version: 1, requestId: busyCommand.requestId, error: "conversation_busy" },
  });
  expect(await invoke(who, "status", { id: f.sandbox.id })).toMatchObject({ settled: true });
  const following = { requestId: randomUUID(), text: "continue", conversationId },
    nextPrompt = randomUUID();
  await service.prompt(f.actor, f.sandbox.id, following);
  await complete(session, { promptId: nextPrompt, conversationId, status: "queued" });
  await service.prompt(f.actor, f.sandbox.id, following);
  expect(await invoke(who, "status", { id: f.sandbox.id })).toMatchObject({
    settled: false,
    prompt: { promptId: nextPrompt, state: "running" },
  });
  await publish(
    f,
    session,
    [
      {
        id: "next-done",
        at: 4,
        kind: "prompt",
        promptId: nextPrompt,
        conversationId,
        text: "continue",
        status: "finished",
      },
    ],
    4,
  );
  expect(await invoke(who, "status", { id: f.sandbox.id })).toMatchObject({
    settled: true,
    prompt: { promptId: nextPrompt, state: "finished" },
  });

  const metadataOnly = randomUUID();
  await db.query(`insert into auth.users(id) values($1)`, [metadataOnly]);
  await db.query(`insert into public.members(org_id,user_id,role) values($1,$2,'member')`, [
    f.actor.orgId,
    metadataOnly,
  ]);
  await rejected(
    invoke(caller({ ...f.actor, userId: metadataOnly }, "admin"), "status", { id: f.sandbox.id }),
    "not_found",
  );
  const foreign = await fixture();
  await rejected(invoke(caller(foreign.admin, "admin"), "logs", { id: f.sandbox.id }), "not_found");
  await rejected(invoke({ ...who, orgs: [] }, "status", { id: f.sandbox.id }), "not_found");
  const stopId = randomUUID(),
    deleteId = randomUUID();
  await queueMailboxStop(sql, key, f.actor, f.sandbox.id, stopId);
  await hosts.complete(f.hostToken, f.installationId, { requestId: stopId, outcome: "completed" });
  await hosts.enqueueCleanup(f.actor, f.sandbox.id, { operation: "delete", requestId: deleteId });
  await hosts.complete(f.hostToken, f.installationId, { requestId: deleteId, outcome: "completed" });
  await hosts.revoke(f.admin, f.hostId);
  expect(await invoke(who, "status", { id: f.sandbox.id })).toMatchObject({ status: "deleted", settled: true });
  expect(await invoke(admin, "logs", { id: f.sandbox.id })).toMatchObject({
    source: "armada-runtime",
    events: [{ id: "p-start" }, { id: "p-done" }, { id: "tokens" }, { id: "next-done" }],
  });
  expect(await invoke(admin, "delete", { id: f.sandbox.id })).toEqual({ id: f.sandbox.id, status: "deleted" });
  await db.query(`delete from public.members where org_id=$1 and user_id=$2`, [f.actor.orgId, f.actor.userId]);
  await rejected(invoke(who, "status", { id: f.sandbox.id }), "not_found");
});

test("latest status uses ingest projection without reading history and exposes a stale watermark", async () => {
  const f = await fixture(),
    session = await ready(f),
    who = caller(f.actor);
  const promptId = randomUUID(),
    conversationId = randomUUID();
  await service.prompt(f.actor, f.sandbox.id, { requestId: randomUUID(), text: "begin" });
  await complete(session, { promptId, conversationId, status: "queued" });
  await publish(f, session, [
    { id: "projection_done", at: 1, kind: "prompt", promptId, conversationId, text: "begin", status: "finished" },
    {
      id: "projection_output",
      at: 2,
      kind: "message",
      promptId,
      conversationId,
      text: "output",
      tools: [],
      partial: false,
    },
  ]);
  const withoutArchive = createDockerSandboxControls(
    {
      async query(query, values) {
        if (query.includes("select sequence::text,event_enc")) throw Error("Journal unavailable");
        return sql.query(query, values);
      },
    },
    key,
  );
  expect(await invoke(who, "status", { id: f.sandbox.id }, withoutArchive)).toMatchObject({
    settled: true,
    prompt: { promptId, state: "finished" },
    statusMessage: null,
  });
  await database().query("update public.runtime_idle_evidence set prompt_projection_sequence=1 where sandbox_id=$1", [
    f.sandbox.id,
  ]);
  expect(await invoke(who, "status", { id: f.sandbox.id }, withoutArchive)).toMatchObject({
    settled: false,
    statusMessage: "Stored prompt state is incomplete; live data may be stale.",
  });
});

test("logs remain available without reading the launch manifest", async () => {
  const f = await fixture();
  const controller = createDockerSandboxControls(
    {
      async query(query, values) {
        if (query.includes("select request_enc from public.docker_launch_manifests")) {
          throw new Error("Launch manifest is unavailable");
        }
        return sql.query(query, values);
      },
    },
    key,
  );
  expect(await invoke(caller(f.actor), "logs", { id: f.sandbox.id }, controller)).toMatchObject({
    events: [],
    hasMore: false,
    source: "armada-runtime",
  });
});

test("normal logs preserve raw cursors through private diagnostics and historical events, backward paging and all", async () => {
  const f = await fixture(),
    session = await ready(f),
    who = caller(f.actor),
    conversationId = randomUUID();
  await publish(f, session, [
    { id: "private", at: 1, kind: "other", type: "account/updated", data: { secret: "not public" }, conversationId },
    { id: "historical", at: 2, kind: "other", type: "notice", data: null, conversationId: randomUUID() },
    { id: "visible", at: 3, kind: "message", text: "hello", partial: false, tools: [], conversationId },
    { id: "visible2", at: 4, kind: "message", text: "world", partial: false, tools: [], conversationId },
  ]);
  const prefix = `ar1_${f.sandbox.id}_`;
  expect(await invoke(who, "logs", { id: f.sandbox.id, limit: 1 })).toMatchObject({
    events: [],
    cursor: `${prefix}1`,
    hasMore: true,
    source: "armada-runtime",
  });
  expect(
    await invoke(who, "logs", {
      id: f.sandbox.id,
      limit: 1,
      since_cursor: `${prefix}1`,
    }),
  ).toMatchObject({
    events: [{ id: "historical" }],
    cursor: `${prefix}2`,
    hasMore: true,
  });
  expect(await invoke(who, "logs", { id: f.sandbox.id, limit: 1, all: true })).toMatchObject({
    events: [{ id: "historical" }, { id: "visible" }, { id: "visible2" }],
    cursor: `${prefix}4`,
    hasMore: false,
  });
  expect(await invoke(who, "logs", { id: f.sandbox.id, limit: 1, direction: "backward" })).toMatchObject({
    events: [{ id: "visible2" }],
    cursor: `${prefix}4`,
    olderCursor: `${prefix}4`,
    hasMore: true,
  });
  expect(
    await invoke(who, "logs", { id: f.sandbox.id, limit: 1, direction: "backward", since_cursor: `${prefix}4` }),
  ).toMatchObject({
    events: [{ id: "visible" }],
    olderCursor: `${prefix}3`,
  });
  await publish(
    f,
    session,
    Array.from(
      { length: 105 },
      (_, index): AgentEvent => ({
        id: `tail-${index}`,
        at: index + 5,
        kind: "other",
        type: "notice",
        data: null,
      }),
    ),
    5,
  );
  expect(await invoke(who, "logs", { id: f.sandbox.id, limit: 1, all: true })).toMatchObject({
    cursor: `${prefix}100`,
    hasMore: true,
  });
  for (const args of [{ all: true, direction: "backward" }, { since_cursor: `ar1_${randomUUID()}_1` }, { maxBytes: 1 }])
    await rejected(invoke(who, "logs", { id: f.sandbox.id, ...args }), "invalid_request");
});

test("owner stop waits for the shared job and concurrent requests reuse its intent", async () => {
  const f = await fixture();
  const who = caller(f.actor);
  const request = { id: f.sandbox.id, request_id: randomUUID() };
  const pending = createDockerSandboxControls(sql, key, { timeoutMs: 0 });
  await rejected(invoke(who, "stop", request, pending), "conflict");
  await rejected(invoke(who, "stop", request, pending), "conflict");
  await rejected(invoke(caller(f.admin, "admin"), "stop", { id: f.sandbox.id }, pending), "conflict");
  expect(
    (await sql.query("select id from jobs where sandbox_id=$1 and kind='stop'", [f.sandbox.id])).rows,
  ).toHaveLength(1);
  expect(await pollMachineBootstrap(hosts, f.hostToken, f.installationId)).toBeNull();
  await ready(f);
  await bindDockerStopFixture(sql, f.sandbox.id);
  expect((await runDockerStop(sql, key, f.sandbox.id)).status).toBe("retry");
  const stop = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
  expect(stop?.operation).toBe("stop");
  expect(await runDockerStop(sql, key, f.sandbox.id)).toMatchObject({ status: "retry", unattempted: true });
  await sql.query("update jobs set deadline_at=now()-interval '1 second' where sandbox_id=$1 and kind='stop'", [
    f.sandbox.id,
  ]);
  expect(await runDockerStop(sql, key, f.sandbox.id)).toMatchObject({ status: "retry" });
  await hosts.complete(f.hostToken, f.installationId, {
    requestId: stop!.requestId,
    outcome: "completed",
    machineId: stopFixtureMachineId,
  });
  expect((await runDockerStop(sql, key, f.sandbox.id)).status).toBe("done");
  expect(await invoke(who, "stop", { id: f.sandbox.id })).toEqual({ id: f.sandbox.id, status: "stopped" });
  expect(await pollMachineBootstrap(hosts, f.hostToken, f.installationId)).toBeNull();
});

test("Docker stop during an in-flight create spends its deadline, not attempts, then fails instead of polling", async () => {
  const f = await fixture(true);
  expect(await hosts.enqueueStop(f.actor, f.sandbox.id, randomUUID())).toBeString();
  const stopJob = () =>
    sql.query<{ state: string; attempts: number }>(
      "select state,attempts from jobs where sandbox_id=$1 and kind='stop'",
      [f.sandbox.id],
    );
  for (let run = 0; run < 10; run++)
    expect(await runDockerStop(sql, key, f.sandbox.id)).toMatchObject({ status: "retry", unattempted: true });
  expect((await stopJob()).rows).toEqual([{ state: "queued", attempts: 0 }]);
  await sql.query("update jobs set deadline_at=now()-interval '1 second' where sandbox_id=$1 and kind='stop'", [
    f.sandbox.id,
  ]);
  expect(await runDockerStop(sql, key, f.sandbox.id)).toMatchObject({
    status: "fail",
    reason: "stop_dispatch_deadline",
  });
  expect((await stopJob()).rows).toMatchObject([{ state: "failed" }]);
});

async function failExitPendingStop(beforeComplete?: (f: Fixture) => Promise<void>) {
  const f = await fixture();
  await ready(f);
  await bindDockerStopFixture(sql, f.sandbox.id);
  const lost = randomUUID();
  await queueMailboxStop(sql, key, f.actor, f.sandbox.id, lost);
  await hosts.complete(f.hostToken, f.installationId, { requestId: lost, outcome: "failed" });
  expect(await hosts.enqueueStop(f.actor, f.sandbox.id, randomUUID())).toBeString();
  for (let run = 0; run < 10; run++)
    expect(await runDockerStop(sql, key, f.sandbox.id)).toMatchObject({ status: "retry", unattempted: true });
  expect(
    (
      await sql.query("select attempts from jobs where sandbox_id=$1 and kind='stop' and state='queued'", [
        f.sandbox.id,
      ])
    ).rows,
  ).toEqual([{ attempts: 0 }]);
  await sql.query("update jobs set deadline_at=now()-interval '1 second' where sandbox_id=$1 and kind='stop'", [
    f.sandbox.id,
  ]);
  expect(
    beforeComplete ? await runStopRacingAck(f, beforeComplete) : await runDockerStop(sql, key, f.sandbox.id),
  ).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  if (!beforeComplete) expect(await lifecycleStatus(f.sandbox.id)).toBe("stopping");
  return f;
}

async function runStopRacingAck(f: Fixture, ack: (f: Fixture) => Promise<void>) {
  await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and kind='stop' and state='queued'", [
    f.sandbox.id,
  ]);
  const jobs = createJobsStore(sql, key);
  const owner = randomUUID();
  const job = await jobs.claim("stop", owner, 30, 8);
  if (job?.sandbox_id !== f.sandbox.id) throw new Error("No Docker stop job to run for this sandbox.");
  const result = await createStopJob(sql, key, () => ({})).run(job, {
    signal: new AbortController().signal,
    canDispatch: async (tx) => (await jobs.inspect(job, owner, tx)) === "dispatch",
    handoffGeneration: (handoff) => jobs.handoffGeneration(job, owner, handoff),
  });
  await ack(f);
  expect(await jobs.complete(job, owner, result)).toBe(true);
  return result;
}

async function stopTransitions(id: string) {
  return (
    await sql.query<{ to_status: string; code: string }>(
      "select to_status::text,code from sandbox_transitions where sandbox_id=$1 and to_status in ('stopped','failed') order by id",
      [id],
    )
  ).rows;
}

test("an exit-pending Docker stop waits on its deadline, not attempts, then fails instead of polling every 30 seconds", async () => {
  await failExitPendingStop();
});

test("a late Machine stop ACK settles an exit-pending stop whose job failed at its deadline, once", async () => {
  const f = await failExitPendingStop();
  const stop = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
  expect(stop?.operation).toBe("stop");
  const ack = { requestId: stop!.requestId, outcome: "completed" as const, machineId: stopFixtureMachineId };
  await hosts.complete(f.hostToken, f.installationId, ack);
  expect(await lifecycleStatus(f.sandbox.id)).toBe("stopped");
  expect(await stopTransitions(f.sandbox.id)).toEqual([{ to_status: "stopped", code: "docker_stop_completed" }]);
  await hosts.complete(f.hostToken, f.installationId, ack);
  expect(await stopTransitions(f.sandbox.id)).toEqual([{ to_status: "stopped", code: "docker_stop_completed" }]);
});

test("a Machine stop ACK landing while the exit-pending stop job is failing at its deadline still settles", async () => {
  const f = await failExitPendingStop(async (f) => {
    const stop = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
    await hosts.complete(f.hostToken, f.installationId, {
      requestId: stop!.requestId,
      outcome: "completed",
      machineId: stopFixtureMachineId,
    });
    expect(await lifecycleStatus(f.sandbox.id)).toBe("stopping");
  });
  expect(await lifecycleStatus(f.sandbox.id)).toBe("stopped");
  expect(await stopTransitions(f.sandbox.id)).toEqual([{ to_status: "stopped", code: "docker_stop_completed" }]);
});

test("a late Machine stop ACK for a superseded generation settles nothing", async () => {
  const f = await failExitPendingStop();
  const stop = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
  await sql.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [f.sandbox.id]);
  await hosts.complete(f.hostToken, f.installationId, {
    requestId: stop!.requestId,
    outcome: "completed",
    machineId: stopFixtureMachineId,
  });
  expect(await lifecycleStatus(f.sandbox.id)).toBe("stopping");
  expect(await stopTransitions(f.sandbox.id)).toEqual([]);
});

test("failed/expired cleanup preserves failure facts and unfinished prompt outcome, with confirmed stop of failed compute", async () => {
  const db = database();
  const f = await fixture(),
    session = await ready(f),
    who = caller(f.actor),
    promptId = randomUUID();
  await publish(f, session, [{ id: "running", at: 1, kind: "prompt", text: "running", status: "running", promptId }]);
  await db.query(
    `update public.sandboxes set status='failed',status_reason='expired',expires_at=now()-interval '1 second' where id=$1`,
    [f.sandbox.id],
  );
  expect(await invoke(who, "status", { id: f.sandbox.id })).toMatchObject({
    status: "failed",
    providerState: null,
    statusReason: "expired",
    settled: true,
    prompt: { state: "failed", reason: "Agent failed. Check the agent configuration before retrying." },
  });
  await bindDockerStopFixture(sql, f.sandbox.id);
  let now = 0;
  let refused = true;
  let refusedMailboxId: string | undefined;
  const controller = createDockerSandboxControls(sql, key, {
    clock: {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        const stopping = !(
          await sql.query("select 1 from sandboxes where id=$1 and stopped_at is not null", [f.sandbox.id])
        ).rows.length;
        if (stopping) await runDockerStop(sql, key, f.sandbox.id);
        const job = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
        if (!job) throw Error("missing cleanup");
        await hosts.complete(f.hostToken, f.installationId, {
          requestId: job.requestId,
          outcome: refused ? "failed" : "completed",
          ...(stopping && !refused ? { machineId: stopFixtureMachineId } : {}),
        });
        if (stopping) {
          if (refused) refusedMailboxId = job.requestId;
          else expect(job.requestId).not.toBe(refusedMailboxId);
          await runDockerStop(sql, key, f.sandbox.id);
        }
      },
    },
  });
  const failedRequest = { id: f.sandbox.id, request_id: randomUUID() };
  await rejected(invoke(who, "stop", failedRequest, controller), "conflict");
  refused = false;
  await rejected(invoke(who, "stop", failedRequest, controller), "conflict");
  expect(await invoke(who, "stop", { id: f.sandbox.id }, controller)).toEqual({
    id: f.sandbox.id,
    status: "failed",
  });
  const row = (
    await db.query<{ status_reason: string; stopped_at: unknown }>(
      `select status_reason,stopped_at from public.sandboxes where id=$1`,
      [f.sandbox.id],
    )
  ).rows[0];
  expect(row).toMatchObject({ status_reason: "expired" });
  expect(row?.stopped_at).not.toBeNull();
  await hosts.revoke(f.admin, f.hostId);
  expect(await invoke(who, "stop", { id: f.sandbox.id })).toEqual({ id: f.sandbox.id, status: "failed" });
  // Revocation fences new work, not authorized physical cleanup of a bound allocation.
  expect(await invoke(who, "delete", { id: f.sandbox.id }, controller)).toEqual({
    id: f.sandbox.id,
    status: "deleted",
  });
});

// Actual producer -> MCP output validator -> dashboard parser/CLI formatter. No duplicated DTO fixture.
test("normal API and MCP accept Docker list/status/logs rows and acknowledge cleanup without a golden or provider fallback", async () => {
  const f = await fixture(),
    session = await ready(f),
    who = caller(f.actor);
  const promptId = randomUUID(),
    conversationId = randomUUID();
  const input = { requestId: randomUUID(), text: "Say Hello" };
  await service.prompt(f.actor, f.sandbox.id, input);
  await complete(session, { promptId, conversationId, status: "queued" });
  await service.prompt(f.actor, f.sandbox.id, input);
  await publish(f, session, [
    { id: randomUUID(), at: 1, kind: "prompt", promptId, conversationId, text: "Say Hello", status: "running" },
    {
      id: randomUUID(),
      at: 2,
      kind: "message",
      promptId,
      conversationId,
      text: "Hello Docker",
      partial: false,
      tools: [],
    },
    { id: randomUUID(), at: 3, kind: "prompt", promptId, conversationId, text: "Say Hello", status: "finished" },
    {
      id: randomUUID(),
      at: 4,
      kind: "other",
      type: "auth_status",
      data: { canary: "private-diagnostic-not-for-clients" },
    },
  ]);
  await bindDockerStopFixture(sql, f.sandbox.id);
  let stopPending = true;
  let now = 0;
  let acknowledgeCleanup = true;
  const cleanup = createDockerSandboxControls(sql, key, {
    timeoutMs: 1,
    clock: {
      now: () => now,
      async wait(ms) {
        now += ms;
        if (!acknowledgeCleanup) return;
        if (stopPending) await runDockerStop(sql, key, f.sandbox.id);
        const job = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
        if (!job || !["stop", "delete"].includes(job.operation)) throw Error("Expected bound cleanup job");
        await hosts.complete(f.hostToken, f.installationId, {
          requestId: job.requestId,
          outcome: "completed",
          ...(stopPending ? { machineId: stopFixtureMachineId } : {}),
        });
        if (stopPending) await runDockerStop(sql, key, f.sandbox.id);
        stopPending = false;
      },
    },
  });
  const store = createSqlVaultStore(sql);
  const billing = createSandboxBillingAccount(sql);
  const context: ToolContext = {
    sandboxBillingAccount: (id) => billing(who, id),
    caller: who,
    data: createSqlData(sql)(who),
    dockerControls: cleanup,
    launchCredentials: launchCredentials(store, key),
    exposedSecrets: async () => {
      throw Error("Read/cleanup must not resolve model secrets");
    },
    provider: async () => {
      throw Error("Docker must not fall back to Boat or Modal");
    },
    now: () => new Date(),
    sleep: async () => {
      throw Error("Unexpected legacy wait");
    },
  };
  const taskOutcome = { state: "ready" };
  await invoke(who, "report", { id: f.sandbox.id, prompt_id: promptId, outcome: taskOutcome });
  const listed = (await callSharedTool(context, "list", {})) as { sandboxes: SandboxListMetadata[] };
  expect(listed.sandboxes).toHaveLength(1);
  expect(isSandboxPlacementProvider(listed.sandboxes[0]?.provider)).toBe(true);
  expect(listed.sandboxes[0]).toMatchObject({ id: f.sandbox.id, provider: "docker", taskOutcome });
  const parsed = parseSandboxListMetadata(listed.sandboxes);
  expect(parsed.skipped).toEqual([]);
  expect(parsed.rows[0]?.provider).toBe("docker");
  expect(sandboxListText(listed.sandboxes, new Date())).toContain("Docker");
  const options: ControlOptions = {
    sandboxBillingAccount: billing,
    store,
    providers: {
      resolve: async () => {
        throw Error("Docker must not resolve legacy provider credentials");
      },
    },
    encryptionKey: key,
    authStore: createSqlAuthStore(sql),
    data: createSqlData(sql),
    dockerControls: cleanup,
    docker: { hosts: true, placement: false, normalApi: true, normalLaunch: false },
    supabase: {
      supabaseUrl: "https://project.supabase.co",
      anonKey: "fixture-anon",
      fetch: async () => Response.json({ id: f.actor.userId }),
    },
  };
  const bearer = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: f.actor.userId })).toString("base64url")}.sig`;
  const post = async (path: string, body: Record<string, unknown>, expectedStatus = 200) => {
    const reply = await handleControlRequest(
      new Request(`https://armada.example/api/v1/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ org: f.actor.orgId, ...body }),
      }),
      options,
    );
    if (!reply) throw Error("Missing normal API route");
    expect(reply.status).toBe(expectedStatus);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    return reply.json();
  };
  const apiList = (await post("sandbox/list", {})) as { sandboxes: SandboxListMetadata[] };
  expect(parseSandboxListMetadata(apiList.sandboxes).skipped).toEqual([]);
  expect(apiList.sandboxes[0]?.provider).toBe("docker");
  const status = (await post("sandbox/status", { id: f.sandbox.id })) as DockerSandboxStatus;
  expect(status).toMatchObject({
    provider: "docker",
    golden: null,
    taskOutcome,
    usage: { computeSeconds: expect.any(Number) },
    settled: true,
    prompt: { promptId, state: "finished" },
  });
  expect(await callSharedTool(context, "status", { id: f.sandbox.id })).toEqual({
    ...status,
    usage: { ...status.usage, computeSeconds: expect.any(Number) },
  });
  const logs = (await post("logs/read", { id: f.sandbox.id, follow: true, conversationId: randomUUID() })) as {
    events: AgentEvent[];
    cursor: string;
  };
  expect(logs.events).toHaveLength(3);
  expect(JSON.stringify(logs)).not.toContain("private-diagnostic-not-for-clients");
  const mcpLogs = (await callSharedTool(context, "logs", { id: f.sandbox.id })) as { events: AgentEvent[] };
  expect(mcpLogs.events).toEqual(logs.events);
  for (const id of [randomUUID(), (await fixture()).sandbox.id]) {
    expect(await post("logs/read", { id }, 404)).toEqual({
      error: { code: "not_found", message: "Sandbox not found." },
    });
  }
  const discovery = (await post("launch/options", {})) as {
    providers: { id: string; capabilities: Record<string, boolean> }[];
  };
  expect(discovery.providers.find((p) => p.id === "docker")?.capabilities).toMatchObject({
    status: true,
    logs: true,
    stop: true,
    delete: true,
    launch: false,
    followupPrompts: false,
    resume: false,
  });
  expect(await post("sandbox/stop", { id: f.sandbox.id })).toEqual({ id: f.sandbox.id, status: "stopped" });
  const requestId = `a${randomUUID().slice(1)}`;
  const remove = () =>
    handleControlRequest(
      new Request(
        `https://armada.example/api/v1/sandboxes/${f.sandbox.id.toUpperCase()}?org=${f.actor.orgId}&requestId=${requestId.toUpperCase()}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${bearer}` },
        },
      ),
      options,
    );
  acknowledgeCleanup = false;
  const pending = await remove();
  expect(pending?.status).toBe(409);
  expect(await pending?.json()).toMatchObject({ error: { code: "conflict" } });
  acknowledgeCleanup = true;
  const response = await remove();
  expect(response?.status).toBe(200);
  expect(publishedResponse("sandboxes/{id}", "delete").parse(await response?.json())).toEqual({
    id: f.sandbox.id,
    status: "deleted",
  });
  expect(
    (
      await sql.query(
        "select request_id from docker_host_jobs where bound_sandbox_id=$1 and bound_operation='delete'",
        [f.sandbox.id],
      )
    ).rows,
  ).toEqual([{ request_id: requestId }]);
  expect(((await callSharedTool(context, "logs", { id: f.sandbox.id })) as { events: unknown[] }).events).toHaveLength(
    3,
  );
});

// Merge integration: normal Docker cleanup obeys the shared delegated-child fence too.
test("Docker child deletion requires permanent delegated parent deletion before mailbox admission", async () => {
  const db = database();
  const f = await fixture(),
    who = caller(f.actor);
  const parent = await queueMachineAllocation(sql, key, f.actor, {
    requestId: randomUUID(),
    hostId: f.hostId,
    image: f.sandbox.image,
    credentialId: f.credentialId,
    credentialVersion: 1,
  });
  await hosts.complete(f.hostToken, f.installationId, { requestId: parent.generation, outcome: "completed" });
  for (const id of [parent.id, f.sandbox.id]) {
    const requestId = randomUUID();
    await queueMailboxStop(sql, key, f.actor, id, requestId);
    await hosts.complete(f.hostToken, f.installationId, { requestId, outcome: "completed" });
  }
  await db.query(
    `insert into armada_access_parents(id,kind,org_id,owner_id,sandbox_id,state)
    values($1,'sandbox',$2,$3,$1,'stopped')`,
    [parent.id, f.actor.orgId, f.actor.userId],
  );
  await db.query(
    `insert into orchestrator_children(sandbox_id,orchestrator_id,org_id,owner_id)
    values($1,$2,$3,$4)`,
    [f.sandbox.id, parent.id, f.actor.orgId, f.actor.userId],
  );
  let now = 0;
  const controller = createDockerSandboxControls(sql, key, {
    clock: {
      now: () => now,
      async wait(ms) {
        const job = await pollMachineBootstrap(hosts, f.hostToken, f.installationId);
        if (!job || job.operation !== "delete") throw Error("Expected authorized delete job");
        await hosts.complete(f.hostToken, f.installationId, { requestId: job.requestId, outcome: "completed" });
        now += ms;
      },
    },
  });
  await rejected(invoke(who, "delete", { id: f.sandbox.id }, controller), "conflict");
  expect(
    (
      await db.query(
        `select request_id from docker_host_jobs where bound_sandbox_id=$1
    and bound_operation='delete'`,
        [f.sandbox.id],
      )
    ).rows,
  ).toHaveLength(0);
  expect(await invoke(who, "delete", { id: parent.id }, controller)).toEqual({ id: parent.id, status: "deleted" });
  expect(await invoke(who, "delete", { id: f.sandbox.id }, controller)).toEqual({
    id: f.sandbox.id,
    status: "deleted",
  });
  expect(
    (await db.query(`select sandbox_id from orchestrator_children where sandbox_id=$1`, [f.sandbox.id])).rows,
  ).toEqual([{ sandbox_id: f.sandbox.id }]);
});

// Admission is exercised through the real SQL/runtime boundary, not a receipt mock.
test("normal Docker send continues the saved native conversation and retries exactly once", async () => {
  const f = await fixture(),
    session = await ready(f);
  const conversationId = randomUUID(),
    firstPrompt = randomUUID();
  const first = { requestId: randomUUID(), text: "first" };
  await service.prompt(f.actor, f.sandbox.id, first);
  await complete(session, { promptId: firstPrompt, conversationId, status: "finished" });
  await service.prompt(f.actor, f.sandbox.id, first);
  const promptId = randomUUID();
  let deliveries = 0;
  const controller = createDockerSandboxControls(sql, key, {
    sendEnabled: true,
    clock: {
      now: () => 0,
      async wait() {
        const command = await complete(session, { promptId, conversationId, status: "queued" });
        expect(command).toMatchObject({ op: "prompt", input: { text: "continue", conversationId } });
        deliveries++;
      },
    },
  });
  const args = { id: f.sandbox.id, request_id: randomUUID(), prompt: "continue" };
  const result = await invoke(caller(f.actor), "send", args, controller);
  expect(result).toMatchObject({ id: f.sandbox.id, promptId, conversationId, status: "queued" });
  expect(await invoke(caller(f.actor), "send", args, controller)).toEqual(result);
  expect(deliveries).toBe(1);
  await rejected(invoke(caller(f.actor), "send", { ...args, prompt: "changed" }, controller), "conflict");
  await rejected(invoke(caller(f.admin, "admin"), "send", args, controller), "conflict");
});

test("a transient lock timeout in a queued Docker send stays retryable instead of becoming a refusal", async () => {
  const f = await fixture(),
    session = await ready(f);
  let contended = true;
  const lockTimeout = (text: string) => {
    if (!contended || !text.includes("kind = any($5::public.credential_kind[])")) return;
    contended = false;
    throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  };
  const contendedSql: Sql = {
    query: (q, v) => sql.query(q, v),
    transaction: (work) =>
      sql.transaction!((tx) =>
        work({
          query: async (q, v) => {
            lockTimeout(q);
            return tx.query(q, v);
          },
        }),
      ),
  };
  const promptId = randomUUID();
  const controller = createDockerSandboxControls(contendedSql, key, {
    sendEnabled: true,
    clock: {
      now: () => 0,
      async wait() {
        await complete(session, { promptId, conversationId: randomUUID(), status: "queued" });
      },
    },
  });
  const args = { id: f.sandbox.id, request_id: randomUUID(), prompt: "continue" };
  await rejected(invoke(caller(f.actor), "send", args, controller), "conflict");
  contended = true;
  const claim = {
    canDispatch: async () => true,
    handoffGeneration: async () => {
      throw Error("A ready sandbox needs no handoff.");
    },
  };
  await expect(controller.invoke(caller(f.actor), "send", args, { claim })).rejects.toMatchObject({ code: "55P03" });
  expect(await controller.invoke(caller(f.actor), "send", args, { claim })).toMatchObject({
    handled: true,
    result: { id: f.sandbox.id, promptId },
  });
});

test("Docker steer distinguishes invalid text from a missing conversation before enqueueing", async () => {
  const f = await fixture();
  const session = await ready(f);
  const steer = (text: string) =>
    invoke(caller(f.actor), "steer", { id: f.sandbox.id, request_id: randomUUID(), text });
  await rejected(steer(" "), "invalid_request");
  await rejected(steer("redirect"), "no_running_turn");
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
});

test("an admitted steer stays uncertain until the runtime reports that the recorded turn ended", async () => {
  const f = await fixture();
  const session = await ready(f);
  const id = f.sandbox.id,
    requestId = randomUUID(),
    conversationId = randomUUID();
  await sql.query("update sandboxes set conversation_ids=array[$2]::text[] where id=$1", [id, conversationId]);
  let now = 0;
  const controller = createDockerSandboxControls(sql, key, {
    clock: {
      now: () => now,
      async wait() {
        now += 60_000;
      },
    },
  });
  const steer = () => invoke(caller(f.actor), "steer", { id, request_id: requestId, text: "redirect" }, controller);
  const lost = await steer().then((result) => Response.json(result), controlFailureResponse);
  expect(lost.status).toBe(503);
  expect(publishedFailure().parse(await lost.json())).toMatchObject({ error: { code: "outcome_unknown" } });
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toMatchObject({
    op: "steer",
    requestId,
    conversationId,
  });
  await commands.complete(session.runtimeToken, session.epoch, {
    epoch: session.epoch,
    requestId,
    status: 400,
    body: { version: 1, requestId, error: "no_running_turn" },
  });
  expect(await steer().catch(describeToolFailure)).toEqual({
    code: "no_running_turn",
    message: "No turn is running. Use send to start one.",
  });
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
});

test("Docker mutations reuse the fenced runtime mailbox and reconcile identical request IDs", async () => {
  const db = database();
  const f = await fixture();
  const session = await ready(f);
  const conversationId = randomUUID(),
    promptId = randomUUID();
  await db.query("update public.sandboxes set conversation_ids=array[$2]::text[] where id=$1", [
    f.sandbox.id,
    conversationId,
  ]);
  let now = 0,
    delivered = 0;
  const controller = createDockerSandboxControls(sql, key, {
    clock: {
      now: () => now,
      async wait(ms) {
        now += ms;
        const next = await commands.next(session.runtimeToken, session.epoch);
        if (!next.command) throw Error("missing runtime command");
        delivered++;
        const command = next.command;
        const result =
          command.op === "steer"
            ? { conversationId, promptId }
            : command.op === "exec"
              ? {
                  detached: false,
                  exitCode: 0,
                  stdout: `runtime-output ${f.secret}`,
                  stderr: `head${"e".repeat(20_000)}`,
                  timedOut: false,
                  truncated: false,
                }
              : {};
        expect(["steer", "interrupt", "exec"]).toContain(command.op);
        if (command.op === "exec")
          expect(command.input).toEqual({
            sandboxId: f.sandbox.id,
            command: "printf runtime-output",
            cwd: "/home/user",
            timeoutSeconds: 120,
          });
        await complete(session, result);
      },
    },
  });
  for (const [name, input, expected] of [
    ["steer", { text: "redirect" }, { id: f.sandbox.id, promptId, conversationId, delivery: "restart", mode: null }],
    ["interrupt", {}, { id: f.sandbox.id, interrupted: true }],
    [
      "exec",
      { command: "printf runtime-output" },
      {
        id: f.sandbox.id,
        exitCode: 0,
        stdout: expect.not.stringContaining(f.secret),
        stderr: `...${"e".repeat(20_000)}`,
        timedOut: false,
        truncated: true,
      },
    ],
  ] as const) {
    const args = { id: f.sandbox.id, request_id: randomUUID(), ...input };
    expect(await invoke(caller(f.actor), name, args, controller)).toEqual(expected);
    expect(await invoke(caller(f.actor), name, args, controller)).toEqual(expected);
  }
  expect(delivered).toBe(3);
  expect(await invoke(caller(f.actor), "interrupt", { id: f.sandbox.id }, controller)).toEqual({
    id: f.sandbox.id,
    interrupted: true,
  });
  expect(delivered).toBe(4);
  await expect(
    invoke(
      caller(f.actor),
      "exec",
      { id: f.sandbox.id, request_id: randomUUID(), command: "true", timeout_seconds: 601 },
      controller,
    ),
  ).rejects.toMatchObject({ code: "invalid_request" });
  await expect(
    invoke(caller(f.admin, "admin"), "interrupt", { id: f.sandbox.id, request_id: randomUUID() }, controller),
  ).rejects.toMatchObject({ code: "not_found" });
  const refusing = createDockerSandboxControls(sql, key, {
    clock: {
      now: () => now,
      async wait(ms) {
        now += ms;
        const next = await commands.next(session.runtimeToken, session.epoch);
        if (!next.command) throw Error("missing steer request");
        await commands.complete(session.runtimeToken, session.epoch, {
          epoch: session.epoch,
          requestId: next.command.requestId,
          status: 400,
          body: { version: 1, requestId: next.command.requestId, error: "no_running_turn" },
        });
      },
    },
  });
  // Under an HTTP request a runtime refusal is one runtime record (no duplicate control record),
  // and a status read, which only reads Armada's database, is not a provider call.
  const lines: string[] = [];
  let refusal: unknown;
  const refused = await observeRequest(
    async () => {
      await invoke(
        caller(f.actor),
        "steer",
        { id: f.sandbox.id, request_id: randomUUID(), text: "late" },
        refusing,
      ).catch((error: unknown) => {
        refusal = error;
      });
      await invoke(caller(f.actor), "status", { id: f.sandbox.id }, refusing);
      return new Response(null, { status: 409 });
    },
    (line) => lines.push(line),
  );
  expect(refusal).toMatchObject({ provider: "docker", code: "no_running_turn" });
  expect(lines.map((line) => JSON.parse(line)).filter((event) => event.event === "provider_call")).toEqual([
    expect.objectContaining({
      requestId: refused?.headers.get("x-request-id"),
      provider: "docker",
      operation: "runtime.steer",
      outcome: "error",
    }),
  ]);
  await db.query("update public.sandboxes set application_secret_tainted=true where id=$1", [f.sandbox.id]);
  await expect(
    invoke(caller(f.actor), "exec", { id: f.sandbox.id, request_id: randomUUID(), command: "true" }, controller),
  ).rejects.toMatchObject({ code: "conflict" });
  await db.query("update public.credentials set status='revoked' where id=$1", [f.credentialId]);
  await expect(
    invoke(caller(f.actor), "interrupt", { id: f.sandbox.id, request_id: randomUUID() }, controller),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(delivered).toBe(4);
});

test("cancelled account dispatch cannot admit a Docker prompt or resume", async () => {
  const f = await fixture();
  const session = await ready(f);
  const requestId = randomUUID();
  const queue = createAccountTurnQueue(sql, key);
  await queue.accept(caller(f.actor), { id: f.sandbox.id, request_id: requestId, prompt: "old work" });
  await database().query("update account_turn_queue set state='dispatching' where sandbox_id=$1", [f.sandbox.id]);
  await queue.cancelQueued(caller(f.actor), f.sandbox.id);
  await expect(service.prompt(f.actor, f.sandbox.id, { requestId, text: "old work" })).rejects.toThrow();
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
  const stopId = randomUUID();
  await queueMailboxStop(sql, key, f.actor, f.sandbox.id, stopId);
  await hosts.complete(f.hostToken, f.installationId, { requestId: stopId, outcome: "completed" });
  expect(await pollMachineBootstrap(hosts, f.hostToken, f.installationId)).toBeNull();
});

test("Docker status preserves safe native prompt diagnoses instead of replacing them", async () => {
  const f = await fixture(),
    session = await ready(f),
    promptId = randomUUID();
  await publish(f, session, [
    { id: "failed", at: 1, kind: "prompt", text: "begin", status: "failed", promptId, reason: "model_unavailable" },
  ]);
  expect(await invoke(caller(f.actor), "status", { id: f.sandbox.id })).toMatchObject({
    prompt: {
      state: "failed",
      reason: "Model unavailable. Choose a model available to this account, then send the prompt again.",
    },
  });
});

test("Docker status retains the agent finish reason after physical stop", async () => {
  const f = await fixture();
  await database().query(
    "update sandboxes set status='stopped',status_reason='agent_finished',stopped_at=now() where id=$1",
    [f.sandbox.id],
  );
  expect(await invoke(caller(f.actor), "status", { id: f.sandbox.id })).toMatchObject({
    status: "stopped",
    statusReason: "agent_finished",
  });
});

test("reclaimed workspace status and resume report the durable disk cause", async () => {
  const f = await fixture();
  await ready(f);
  await database().query(
    "update public.sandboxes set status='deleted',deleted_at=now(),status_reason='disk_pressure' where id=$1",
    [f.sandbox.id],
  );
  const unavailable = async () => {
    throw Error("Resume must be refused before provider work.");
  };
  const resume = createResumeJob({
    sql,
    key,
    commands: commands,
    turns: createAccountTurnQueue(sql, key),
    provider: unavailable,
    prepare: unavailable,
    prepareMcp: unavailable,
    restoreScopedAccess: unavailable,
  });
  const controller = createDockerSandboxControls(sql, key, { resume: resume.resumeDocker });
  const status = await invoke(caller(f.actor), "status", { id: f.sandbox.id }, controller);
  expect(status).toMatchObject({ status: "deleted", statusReason: "disk_pressure" });
  expect(status).toHaveProperty("statusMessage", expect.stringContaining("low on disk space"));
  await expect(
    invoke(caller(f.actor), "resume", { id: f.sandbox.id, request_id: randomUUID() }, controller),
  ).rejects.toThrow("low on disk space");
});

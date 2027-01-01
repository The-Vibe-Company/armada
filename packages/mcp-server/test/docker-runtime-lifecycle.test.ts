import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { DOCKER_HOST_PROTOCOL, type Sql } from "@armada/core";
import {
  accountWorkingCountSql,
  createSqlMcpRegistry,
  createSqlVaultStore,
  encryptSecret,
  failureDiagnostic,
} from "@armada/core/server";
import { AccountCapacityRefusal, admitAccountCapacity, checkAccountLimits } from "../src/account-capacity.ts";
import { admitClaimedAccountTurn, createTurnDispatchJob } from "../src/account-turn-dispatch.ts";
import { createTurnExecutor } from "../src/account-turn-execute.ts";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { UNCERTAIN_DISPATCH_MESSAGE } from "../src/account-turn-recovery.ts";
import type { Caller } from "../src/caller.ts";
import { createSqlCredentialList } from "../src/credential-list-sql.ts";
import { createSqlData } from "../src/data.ts";
import { createDockerBootstrapService } from "../src/docker-bootstrap-service.ts";
import { createDockerHostStore } from "../src/docker-host-store.ts";
import { createDockerRuntimeLifecycle } from "../src/docker-runtime-lifecycle.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { createDockerSandboxService } from "../src/docker-sandbox-service.ts";
import { createResumeJob } from "../src/jobs/resume.ts";
import { createJobsRunner } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createOutboundWebhooks } from "../src/outbound-webhooks.ts";
import {
  pruneExpiredSandboxHistory,
  retentionMaintenanceJob,
  seedRetentionMaintenance,
} from "../src/retention-maintenance.ts";
import {
  createRuntimeCheckpoint,
  createRuntimeStopCheckpoint,
  RuntimeCheckpointRejected,
} from "../src/runtime-checkpoint.ts";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments, scopedRuntimeSql } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { pruneRuntimeCommandsBatch } from "../src/runtime-history-prune.ts";
import { createRuntimeMcp } from "../src/runtime-mcp.ts";
import type { RuntimeTurnClaim } from "../src/runtime-resume.ts";
import { createSandboxAccountChange } from "../src/sandbox-account-change.ts";
import { createSandboxLifecycle } from "../src/sandbox-lifecycle.ts";
import { callSharedTool } from "../src/tool-api.ts";
import { ResumeTurnDeferred } from "../src/tool-error.ts";
import { archivedBoat, runBoatStop } from "./boat-stop.fixture.ts";
import { fixtureMachineId, pollMachineBootstrap, queueMachineCreate } from "./docker-create.fixture.ts";
import { queueMailboxStop, runDockerStop } from "./docker-stop.fixture.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { deliveryIds, persistDrainingAck, runtimeFixture, runtimeFixtureGolden } from "./runtime.fixture.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat } from "./support.ts";
import { configureTemplateTurn } from "./template-turn.fixture.ts";

const database = useMigratedDatabase();

test("migrated Docker job history has sandbox and host-scoped indexes", async () => {
  const { rows } = await database().query<{ indexdef: string }>(`
    select indexdef from pg_indexes
    where schemaname = 'public' and tablename = 'docker_host_jobs'
    and indexname in ('docker_host_jobs_bound_sandbox', 'docker_host_jobs_host_bound_sandbox_position')
    order by indexname
  `);
  expect(rows.map(({ indexdef }) => indexdef.split(" USING ")[1])).toEqual([
    "btree (bound_sandbox_id) WHERE (bound_sandbox_id IS NOT NULL)",
    'btree (host_id, bound_sandbox_id, "position") WHERE (bound_sandbox_id IS NOT NULL)',
  ]);
});

const sql: Sql = {
  query: (q, v) => database().query(q, v),
  transaction: (work) => database().transaction((tx) => work({ query: (q, v) => tx.query(q, v) })),
};
const key = Buffer.alloc(32, 13).toString("base64");
const service = createDockerRuntimeLifecycle(sql, key);
const hosts = createDockerHostStore(sql, key);
const reservations = createDockerSandboxService(sql);
const authority = createRuntimeEnrolments(sql, key);
const commands = createRuntimeCommands(authority, key);
const bootstrapOptions = {
  serverUrl: "https://armada.example",
  architecture: "x64" as const,
  manifest: {
    protocol: 1,
    platform: "linux",
    architecture: "x64",
    libc: "glibc",
    runtime: { sha256: "b".repeat(64), bytes: 42 },
    harnesses: { codex: { files: [{ path: "bin/codex" }] } },
  },
  credentials: launchCredentials(createSqlVaultStore(sql), key),
};
const bootstrap = createDockerBootstrapService(sql, key, bootstrapOptions);
async function fixture() {
  const db = database();
  const orgId = randomUUID(),
    userId = randomUUID(),
    adminId = randomUUID(),
    credentialId = randomUUID();
  await db.query(`insert into auth.users(id) values($1),($2)`, [userId, adminId]);
  await db.query(`insert into public.orgs(id,name) values($1,$2)`, [orgId, `lifecycle-${orgId}`]);
  await db.query(`insert into public.members(org_id,user_id,role) values($1,$2,'member'),($1,$3,'admin')`, [
    orgId,
    userId,
    adminId,
  ]);
  const actor = { userId, orgId },
    admin = { userId: adminId, orgId };
  await db.query(`insert into public.credentials(id,scope,owner_id,kind,value_enc) values($1,'user',$2,'openai',$3)`, [
    credentialId,
    userId,
    await encryptSecret(`offline-lifecycle-${randomUUID()}`, key),
  ]);
  return hostedSandbox(actor, admin, credentialId);
}

type HostActor = { userId: string; orgId: string };
async function hostedSandbox(actor: HostActor, admin: HostActor, credentialId: string) {
  const registration = await hosts.issueRegistration(admin),
    installationId = randomUUID();
  const host = await hosts.exchangeRegistration(registration.registrationToken, installationId);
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
  await hosts.complete(host.hostToken, installationId, {
    requestId: sandbox.generation,
    outcome: "completed",
    machineId: fixtureMachineId,
  });
  await bootstrap.bootstrapMachine(actor, target, context);
  const job = await pollMachineBootstrap(hosts, host.hostToken, installationId);
  if (job?.operation !== "bootstrap") throw Error("missing bootstrap");
  await hosts.complete(host.hostToken, installationId, { requestId: job.requestId, outcome: "completed" });
  const enrol = (target: Sql = sql) => createRuntimeEnrolments(target, key).enrol(job.bootstrap.enrolmentToken);
  return { actor, admin, credentialId, sandbox, installationId, ...host, enrol };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function denied(work: Promise<unknown>) {
  await expect(work).rejects.toThrow("Docker runtime denied");
}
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
async function readinessJournal(sandboxId: string) {
  return (
    await database().query(
      `select from_status,to_status,actor,code from public.sandbox_transitions
       where sandbox_id=$1 and to_status='ready' order by id`,
      [sandboxId],
    )
  ).rows;
}

async function ready(f: Fixture) {
  const session = await f.enrol(),
    requestId = randomUUID();
  expect(await service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "pending" });
  await complete(session, { ready: true, generation: session.epoch });
  expect(await service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "ready", epoch: session.epoch });
  return session;
}

// These integration tests own the Docker lifecycle composition: concrete host ACK,
// credential admission, enrolment, encrypted command replay and archive authorization.
test.each(["prompt", "readable variables", "MCP health", "MCP configuration", "MCP acknowledgement"] as const)(
  "a queued Docker send rolls back %s admission when its claim expires before commit",
  async (operation) => {
    const f = await fixture();
    const session = await ready(f);
    const input = { id: f.sandbox.id, request_id: randomUUID(), prompt: "queued turn" };
    const commandId =
      operation === "prompt" ? `docker_prompt_${input.request_id}` : `docker_variables_${input.id}_${session.epoch}`;
    if (operation === "readable variables") {
      const manifest = await encryptSecret(JSON.stringify({ request: {}, variables: { TEST_VALUE: "test" } }), key);
      await database().query(
        `insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,state,deadline_at,max_attempts,payload_enc,outcome)
         select 'launch',$1::uuid,e.org_id,1,format('["request","%s","launch","%s",%s]',e.org_id,e.user_id,to_json(format('["docker","%s"]',$1::uuid))),
           e.user_id,$2,'done',now()+interval '1 hour',1,$3,
           jsonb_build_object('docker_actor_epoch',e.epoch::text,'docker_receipt',encode($4::bytea,'hex'))
         from public.mcp_actor_epochs e where e.user_id=$5 and e.org_id=$6`,
        [input.id, "a".repeat(64), manifest, await encryptSecret("{}", key), f.actor.userId, f.actor.orgId],
      );
    }
    const isMcp = operation.startsWith("MCP");
    const commandCount = async (tx: Sql) =>
      (
        await tx.query<{ count: number }>(
          "select count(*)::int as count from public.runtime_commands where sandbox_id=$1",
          [input.id],
        )
      ).rows[0]!.count;
    const initialCount = await commandCount(sql);
    let now = 0;
    const promptId = randomUUID();
    const clock = {
      now: () => now,
      wait: async (ms: number) => {
        now += ms;
        const next = await commands.next(session.runtimeToken, session.epoch);
        const command = next.command;
        if (!command) throw new Error("No command to acknowledge");
        let result: object = { acknowledged: true };
        switch (command.op) {
          case "prompt":
            result = { promptId, conversationId: randomUUID(), status: "running" };
            break;
          case "health":
            result = { ready: true, generation: session.epoch, mcpVersion: 1 };
            break;
          case "configureMcp":
            result = { revision: command.configuration.revision };
            break;
        }
        await commands.complete(session.runtimeToken, session.epoch, {
          epoch: session.epoch,
          requestId: command.requestId,
          status: 200,
          body: { version: 1, requestId: command.requestId, result },
        });
      },
    };
    const mcp = createRuntimeMcp({
      sql,
      key,
      origin: "https://armada.example",
      commands: createRuntimeCommands(authority, key, clock),
    });
    if (isMcp) {
      const connection = await createSqlMcpRegistry(sql, key).save(f.actor.userId, f.actor.orgId, {
        name: "Fixture MCP",
        scope: "personal",
        transport: "http",
        url: "https://mcp.example",
        authType: "bearer",
        authentication: "fixture",
      });
      await database().query("update public.mcp_grants set status='connected' where connection_id=$1", [connection.id]);
      await mcp.connections.bind(input.id, [connection.id]);
    }
    const configured = async (tx: Sql) =>
      (
        await tx.query<{ configured: boolean }>("select configured from public.mcp_bootstraps where sandbox_id=$1", [
          input.id,
        ])
      ).rows[0]?.configured;
    const dispatch = createTurnExecutor(createSqlData(sql), {
      dockerControls: createDockerSandboxControls(sql, key, {
        sendEnabled: true,
        clock,
        ...(isMcp ? { prepareMcp: mcp.prepare } : {}),
      }),
    });
    const caller = {
      userId: f.actor.userId,
      via: "service" as const,
      orgs: [{ orgId: f.actor.orgId, role: "member" as const }],
    };
    const handoffGeneration = async () => {
      throw new Error("Running send must not hand off generation.");
    };
    let expired = false;
    const mcpCommandsBeforeCommit = {
      "MCP health": 1,
      "MCP configuration": 2,
      "MCP acknowledgement": 2,
    };
    await expect(
      dispatch(caller, input, {
        handoffGeneration,
        async canDispatch(tx) {
          if (!tx) return true;
          if (operation in mcpCommandsBeforeCommit) {
            expired ||=
              operation === "MCP acknowledgement"
                ? (await configured(tx)) === true
                : (await commandCount(tx)) >=
                  initialCount + mcpCommandsBeforeCommit[operation as keyof typeof mcpCommandsBeforeCommit];
            return !expired;
          }
          const command = await tx.query(
            "select 1 from public.runtime_commands where sandbox_id=$1 and request_id=$2",
            [input.id, commandId],
          );
          expired = command.rows.length > 0;
          return !expired;
        },
      }),
    ).rejects.toThrow();
    expect(expired).toBe(true);
    if (isMcp) {
      const committedCommands =
        mcpCommandsBeforeCommit[operation as keyof typeof mcpCommandsBeforeCommit] -
        (operation === "MCP acknowledgement" ? 0 : 1);
      expect(await commandCount(sql)).toBe(initialCount + committedCommands);
      expect(await configured(sql)).toBe(operation === "MCP acknowledgement" ? false : undefined);
      expect(
        (await database().query("select 1 from public.mcp_leases where sandbox_id=$1", [input.id])).rows.length,
      ).toBe(operation === "MCP acknowledgement" ? 1 : 0);
    }
    expect(
      (
        await database().query("select 1 from public.runtime_commands where sandbox_id=$1 and request_id=$2", [
          input.id,
          commandId,
        ])
      ).rows,
    ).toEqual([]);

    await expect(dispatch(caller, input, { handoffGeneration, canDispatch: async () => true })).resolves.toMatchObject({
      promptId,
      requestId: input.request_id,
    });
    if (isMcp) expect(await configured(sql)).toBe(true);
  },
);

test("Docker readiness rejects an ACK read against an older lifecycle generation", async () => {
  const f = await fixture();
  const session = await f.enrol();
  const row = (
    await database().query<{ older_generation: string }>(
      "select (lifecycle_generation-1)::text as older_generation from public.sandboxes where id=$1",
      [f.sandbox.id],
    )
  ).rows[0]!;
  await denied(service.ready(f.actor, f.sandbox.id, randomUUID(), row.older_generation));
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
  expect((await readinessJournal(f.sandbox.id)).length).toBe(1);
});

test("Docker health independently validates the reply from the enrolled epoch", async () => {
  const f = await fixture(),
    id = randomUUID();
  expect(await service.ready(f.actor, f.sandbox.id, id)).toEqual({ state: "pending" });
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("starting");
  const session = await f.enrol();
  expect(await service.ready(f.actor, f.sandbox.id, id)).toEqual({ state: "pending" });
  await complete(session, { ready: false, generation: session.epoch });
  await denied(service.ready(f.actor, f.sandbox.id, id));
  for (const bad of ["generation", "version", "request", "status"] as const) {
    const requestId = randomUUID();
    await service.ready(f.actor, f.sandbox.id, requestId);
    const next = await commands.next(session.runtimeToken, session.epoch);
    if (!next.command) throw Error("missing health");
    await commands.complete(session.runtimeToken, session.epoch, {
      epoch: session.epoch,
      requestId: next.command.requestId,
      status: bad === "status" ? 503 : 200,
      body: {
        version: bad === "version" ? 2 : 1,
        ...(bad === "request" ? {} : { requestId: next.command.requestId }),
        result: { ready: true, generation: bad === "generation" ? "999" : session.epoch },
      },
    });
    await denied(service.ready(f.actor, f.sandbox.id, requestId));
  }
  const healthId = randomUUID();
  await service.ready(f.actor, f.sandbox.id, healthId);
  await complete(session, { ready: true, generation: session.epoch });
  expect(await service.ready(f.actor, f.sandbox.id, healthId)).toEqual({ state: "ready", epoch: session.epoch });
  await service.ready(f.actor, f.sandbox.id, healthId);
  expect(await readinessJournal(f.sandbox.id)).toEqual([
    { from_status: "starting", to_status: "ready", actor: "runtime_enrolment", code: "runtime_enrolled" },
  ]);
  // The concrete authority still accepts the same live epoch after publication.
  expect(await authority.withSession(session.runtimeToken, session.epoch, async (_tx, scope) => scope.epoch)).toBe(
    session.epoch,
  );
  await queueMailboxStop(sql, key, f.actor, f.sandbox.id, randomUUID());
  await denied(service.ready(f.actor, f.sandbox.id, healthId));
});

test("normal launch preparation cannot be bypassed by private readiness or an unrelated first prompt", async () => {
  const db = database();
  const f = await fixture(),
    session = await f.enrol(),
    healthId = randomUUID();
  const input = { requestId: randomUUID(), text: "Original admitted prompt" };
  await db.query(
    `insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,state,deadline_at,max_attempts,payload_enc,outcome)
     select 'launch',$1::uuid,e.org_id,1,format('["request","%s","launch","%s",%s]',e.org_id,e.user_id,to_json(format('["docker","%s"]',$1::uuid))),
       e.user_id,$2,'queued',now()+interval '1 hour',1,$3,
       jsonb_build_object('docker_actor_epoch',e.epoch::text)
     from public.mcp_actor_epochs e where e.user_id=$4 and e.org_id=$5`,
    [
      f.sandbox.id,
      "a".repeat(64),
      await encryptSecret(JSON.stringify({ promptId: input.requestId, request: { prompt: input.text } }), key),
      f.actor.userId,
      f.actor.orgId,
    ],
  );
  await service.ready(f.actor, f.sandbox.id, healthId);
  await complete(session, { ready: true, generation: session.epoch });
  await service.ready(f.actor, f.sandbox.id, healthId);
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  const controls = createDockerSandboxControls(sql, key);
  const caller = {
    userId: f.actor.userId,
    orgs: [{ orgId: f.actor.orgId, role: "member" as const }],
    via: "service" as const,
  };
  expect(await controls.invoke(caller, "status", { id: f.sandbox.id })).toMatchObject({
    result: { status: "starting" },
  });
  await expect(controls.invoke(caller, "exec", { id: f.sandbox.id, command: "pwd" })).rejects.toThrow(
    "Docker sandbox must be running.",
  );
  await denied(service.prompt(f.actor, f.sandbox.id, input));
  await denied(service.prompt(f.actor, f.sandbox.id, input, String(BigInt(session.epoch) + 1n)));
  await denied(service.prompt(f.actor, f.sandbox.id, { ...input, requestId: randomUUID() }, session.epoch));
  expect(await service.prompt(f.actor, f.sandbox.id, input, session.epoch)).toEqual({ state: "pending" });
});

test("health replies from before stop or an epoch replacement are refused", async () => {
  for (const change of ["stop", "epoch"] as const) {
    const f = await fixture(),
      session = await f.enrol(),
      requestId = randomUUID();
    await service.ready(f.actor, f.sandbox.id, requestId);
    await complete(session, { ready: true, generation: session.epoch });
    if (change === "stop") await queueMailboxStop(sql, key, f.actor, f.sandbox.id, randomUUID());
    else {
      const next = await createRuntimeEnrolments(sql, key, { allowDockerIssue: true }).issue({
        sandboxId: f.sandbox.id,
        ownerId: f.actor.userId,
        configuration: {},
      });
      await authority.enrol(next.enrolmentToken);
    }
    await denied(service.ready(f.actor, f.sandbox.id, requestId));
    expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe(change === "stop" ? "stopping" : "ready");
  }
});

test("one durable conversation survives lost responses and admits only exact retries or explicit same-conversation follow-ups", async () => {
  const db = database();
  const f = await fixture(),
    session = await ready(f),
    input = { requestId: randomUUID(), text: "Report the current directory" };
  let lost = true;
  const lostSql: Sql = {
    ...sql,
    transaction: async (work) => {
      if (!sql.transaction) throw Error("transaction required");
      const result = await sql.transaction(work);
      if (lost) {
        lost = false;
        throw Error("private lost commit response");
      }
      return result;
    },
  };
  await denied(createDockerRuntimeLifecycle(lostSql, key).prompt(f.actor, f.sandbox.id, input));
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual({ state: "pending" });
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  const receipt = { promptId: randomUUID(), conversationId: randomUUID(), status: "queued" as const };
  await db.exec(
    "alter table sandbox_transitions add constraint test_reject_acceptance check (code <> 'docker_prompt_accepted') not valid",
  );
  try {
    await expect(complete(session, receipt)).rejects.toThrow();
    expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual({ state: "pending" });
    expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  } finally {
    await db.exec("alter table sandbox_transitions drop constraint test_reject_acceptance");
  }
  const command = await complete(session, { ...receipt, privateField: "never expose reply extras" });
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("running");
  expect(
    (await db.query("select code from sandbox_transitions where sandbox_id=$1 and to_status='running'", [f.sandbox.id]))
      .rows,
  ).toEqual([{ code: "docker_prompt_accepted" }]);
  expect(command).toEqual({
    version: 1,
    requestId: `docker_prompt_${input.requestId}`,
    sandboxId: f.sandbox.id,
    op: "prompt",
    input: {
      sandboxId: f.sandbox.id,
      harness: "codex",
      text: input.text,
      model: f.sandbox.model,
      reasoningEffort: f.sandbox.reasoningEffort,
      cwd: "/home/user",
    },
  });
  const expected = { state: "admitted" as const, epoch: session.epoch, receipt };
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual(expected);
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual(expected);
  await denied(service.prompt(f.actor, f.sandbox.id, { ...input, text: "Different text" }));
  await denied(service.prompt(f.actor, f.sandbox.id, { ...input, requestId: randomUUID() }));
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
  const projection = await db.query<{
    task_prompt_id: string;
    conversation_ids: string[];
    lifecycle_generation: string;
  }>(`select task_prompt_id,conversation_ids,lifecycle_generation::text from public.sandboxes where id=$1`, [
    f.sandbox.id,
  ]);
  expect(projection.rows[0]).toEqual({
    task_prompt_id: receipt.promptId,
    conversation_ids: [receipt.conversationId],
    lifecycle_generation: session.epoch,
  });

  const followup = {
    requestId: randomUUID(),
    text: "Continue in that directory",
    conversationId: receipt.conversationId,
  };
  expect(await service.prompt(f.actor, f.sandbox.id, followup)).toEqual({ state: "pending" });
  await denied(service.prompt(f.actor, f.sandbox.id, { ...followup, requestId: randomUUID() }));
  await denied(service.prompt(f.actor, f.sandbox.id, { ...followup, text: "Changed text" }));
  await denied(service.prompt(f.actor, f.sandbox.id, { ...followup, conversationId: randomUUID() }));
  const nextReceipt = { ...receipt, promptId: randomUUID() };
  const nextCommand = await complete(session, nextReceipt);
  expect(nextCommand).toMatchObject({
    input: {
      conversationId: receipt.conversationId,
      model: f.sandbox.model,
      reasoningEffort: f.sandbox.reasoningEffort,
      cwd: "/home/user",
    },
  });
  const nextExpected = { state: "admitted" as const, epoch: session.epoch, receipt: nextReceipt };
  expect(await service.prompt(f.actor, f.sandbox.id, followup)).toEqual(nextExpected);
  expect(await service.prompt(f.actor, f.sandbox.id, followup)).toEqual(nextExpected);
  // Initial request replay still omits the now-persisted conversation in its payload.
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual(expected);
  expect(
    (
      await db.query<{ task_prompt_id: string }>("select task_prompt_id from public.sandboxes where id=$1", [
        f.sandbox.id,
      ])
    ).rows[0]?.task_prompt_id,
  ).toBe(nextReceipt.promptId);

  const foreign = await fixture(),
    foreignSession = await ready(foreign);
  const foreignInput = { requestId: randomUUID(), text: "Another allocation" };
  await service.prompt(foreign.actor, foreign.sandbox.id, foreignInput);
  const foreignReceipt = { ...receipt, promptId: randomUUID(), conversationId: randomUUID() };
  await complete(foreignSession, foreignReceipt);
  await service.prompt(foreign.actor, foreign.sandbox.id, foreignInput);
  await denied(
    service.prompt(f.actor, f.sandbox.id, {
      ...followup,
      requestId: randomUUID(),
      conversationId: foreignReceipt.conversationId,
    }),
  );

  // A completed native busy/error RPC is reconcilable but does not lock the
  // allocation: only an unresolved RPC blocks a fresh same-conversation request.
  const busy = { ...followup, requestId: randomUUID() };
  await service.prompt(f.actor, f.sandbox.id, busy);
  const busyCommand = (await commands.next(session.runtimeToken, session.epoch)).command;
  if (!busyCommand) throw Error("missing follow-up");
  await commands.complete(session.runtimeToken, session.epoch, {
    epoch: session.epoch,
    requestId: busyCommand.requestId,
    status: 409,
    body: { version: 1, requestId: busyCommand.requestId, error: "conversation_busy" },
  });
  await denied(service.prompt(f.actor, f.sandbox.id, busy));
  const recovered = { ...followup, requestId: randomUUID() };
  expect(await service.prompt(f.actor, f.sandbox.id, recovered)).toEqual({ state: "pending" });
  const finalReceipt = { ...receipt, promptId: randomUUID() };
  await complete(session, finalReceipt);
  expect(await service.prompt(f.actor, f.sandbox.id, recovered)).toEqual({
    state: "admitted",
    epoch: session.epoch,
    receipt: finalReceipt,
  });
  expect((await commands.next(session.runtimeToken, session.epoch)).command).toBeNull();
});

async function finishPrompt(
  f: Fixture,
  session: Awaited<ReturnType<typeof ready>>,
  promptId: string,
  text: string,
  sequence = 1,
) {
  const response = await createRuntimeEvents(authority, key).route(
    new Request("https://armada.example/api/runtime/events", {
      method: "POST",
      headers: { authorization: `Bearer ${session.runtimeToken}`, "x-armada-runtime-epoch": session.epoch },
      body: JSON.stringify({
        sandboxId: f.sandbox.id,
        generation: session.epoch,
        events: [
          {
            sequence,
            event: {
              id: `final-${sequence}`,
              at: 1,
              kind: "prompt",
              promptId,
              text,
              status: "finished",
            },
          },
        ],
      }),
    }),
  );
  expect(response?.status).toBe(200);
}

test.each([
  { mode: "wake", cancel: true },
  { mode: "wake", cancel: false },
  { mode: "rebind", cancel: true },
  { mode: "rebind", cancel: false },
  { mode: "direct", cancel: false },
  { mode: "stopped running", cancel: false },
  { mode: "stopped finished", cancel: false },
  { mode: "wrong watermark", cancel: false },
  { mode: "wrong target", cancel: false },
] as const)(
  "Docker retained resume checks retry and retention via $mode, cancelled before stop=$cancel",
  async ({ mode, cancel }) => {
    const rebind = mode === "rebind" || mode === "wrong watermark";
    const stopped = mode === "stopped running" || mode === "stopped finished";
    const event = stopped ? "sandbox.stopped" : "turn.finished";
    const direct = stopped || mode === "direct" || mode === "wrong target";
    const f = await fixture();
    const session = await ready(f);
    const { id } = f.sandbox;
    await using resources = new AsyncDisposableStack();
    resources.defer(async () => {
      await sql.query("delete from jobs where sandbox_id=$1", [id]);
    });
    const { orgId, userId } = f.actor;
    const caller = { userId, via: "service" as const, orgs: [{ orgId, role: "member" as const }] };
    const queue = createAccountTurnQueue(sql, key);
    const jobs = createJobsStore(sql, key);
    const worker = randomUUID();
    const claimTurn = async (prompt: string) => {
      const request_id = randomUUID();
      await queue.accept(caller, { id, request_id, prompt });
      const job = (await jobs.claim("turn_dispatch", worker, 30, 1))!;
      const claim: RuntimeTurnClaim = {
        canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
        handoffGeneration: (handoff) => jobs.handoffGeneration(job, worker, handoff),
      };
      return { job, claim, request_id };
    };
    const admit = async (prompt: string) => {
      const turn = await claimTurn(prompt);
      expect(await admitClaimedAccountTurn(sql, { job: turn.job, ...turn.claim })).toHaveProperty("entry");
      return turn;
    };
    const { attempt, sent, cleanup } = await webhookRetry(sql, orgId, userId, key, event);
    resources.defer(cleanup);
    const release = Promise.withResolvers<void>();
    let dispatch: Promise<unknown> | undefined;
    const send = async () => {
      const native = randomUUID();
      if (stopped) {
        const { job, request_id, claim } = await claimTurn("continue");
        const execute = createTurnExecutor(createSqlData(sql), {
          dockerControls: createDockerSandboxControls(sql, key, {
            sendEnabled: true,
            clock: {
              now: Date.now,
              async wait() {
                await complete(session, { promptId: native, conversationId: randomUUID(), status: "running" });
              },
            },
          }),
        });
        const acknowledged = Promise.withResolvers<void>();
        const handler = createTurnDispatchJob(sql, key, async (actor, input, authority) => {
          const receipt = await execute(actor, input, authority);
          acknowledged.resolve();
          await release.promise;
          return receipt;
        });
        dispatch = handler.run(job, { ...claim, signal: new AbortController().signal });
        resources.defer(async () => {
          release.resolve();
          await dispatch;
        });
        await Promise.race([
          acknowledged.promise,
          dispatch.then(() => {
            throw Error("Dispatch ended before ACK");
          }),
        ]);
        if (mode === "stopped finished") await finishPrompt(f, session, native, "continue");
        return { job, promptId: request_id, native, delivery: undefined };
      }
      const { job, request_id } = await admit("continue");
      await service.prompt(f.actor, id, { requestId: request_id, text: "continue" });
      await complete(session, { promptId: native, conversationId: randomUUID(), status: "running" });
      await finishPrompt(f, session, native, "continue");
      expect(await deliveryIds(sql, orgId, userId, key)).toEqual([request_id]);
      const delivery = await attempt();
      if (rebind) {
        const bridge = createRuntimeCommands(authority, key, {
          now: Date.now,
          async wait() {
            await complete(session, { generation: session.epoch, watermark: 1, acknowledgedSequence: 1 });
          },
        });
        await createRuntimeCheckpoint(sql, key, bridge, { docker: true })(caller, {
          id,
          request_id: randomUUID(),
          runtimeVersion: 1,
        });
      }
      return { job, promptId: request_id, delivery, native };
    };
    let turn = cancel ? await send() : undefined;
    const unavailable = async () => {
      throw Error("Unexpected operation");
    };
    const dockerControls = createDockerSandboxControls(sql, key, {
      clock: {
        now: Date.now,
        async wait() {
          await runDockerStop(sql, key, id);
          const stop = await hosts.poll(f.hostToken, f.installationId);
          if (stop?.operation !== "stop") throw Error("Expected retained stop");
          await hosts.complete(f.hostToken, f.installationId, {
            requestId: stop.requestId,
            outcome: "completed",
            machineId: fixtureMachineId,
          });
          expect(await runDockerStop(sql, key, id)).toMatchObject({ status: "done" });
        },
      },
    });
    await callSharedTool(
      {
        caller,
        data: createSqlData(sql)(caller),
        dockerControls,
        accountTurns: {
          ...queue,
          async cancelQueued(actor, sandbox) {
            await queue.cancelQueued(actor, sandbox);
            if (!cancel) turn = await send();
          },
        },
        provider: unavailable,
        launchCredentials: bootstrapOptions.credentials,
        exposedSecrets: unavailable,
        now: () => new Date(),
        sleep: unavailable,
      },
      "stop",
      { id },
    );
    const { job, promptId, native } = turn!;
    const delivery = turn!.delivery ?? (await attempt());
    if (stopped) {
      expect(
        (
          await sql.query(
            `select c.accepted_prompt_id,q.native_prompt_id,q.result_enc is null as unpublished,
        c.result_enc is not null as acknowledged,coalesce(t.settled,false) as settled
        from account_turn_queue q join runtime_commands c on c.sandbox_id=q.sandbox_id
          and c.request_id='docker_prompt_'||q.request_id::text
        left join runtime_idle_turns t on t.sandbox_id=q.sandbox_id and t.prompt_id=q.native_prompt_id
        where q.sandbox_id=$1 and q.request_id=$2`,
            [id, promptId],
          )
        ).rows,
      ).toEqual([
        {
          accepted_prompt_id: native,
          native_prompt_id: native,
          unpublished: true,
          acknowledged: true,
          settled: mode === "stopped finished",
        },
      ]);
    }
    if (!direct) await jobs.retireStale(job, worker, undefined);
    if (rebind) await rotateAccount(sql, caller, id, f.credentialId, 1, key);
    expect(await deliveryIds(sql, orgId, userId, key)).toEqual([promptId]);
    expect(
      (
        await sql.query("select state,dispatch_generation,failure_reason from account_turn_queue where request_id=$1", [
          promptId,
        ])
      ).rows,
    ).toEqual([
      {
        state: direct ? "dispatching" : "failed",
        dispatch_generation: null,
        failure_reason: direct
          ? null
          : cancel
            ? "Queued prompt was cancelled."
            : "Dispatch cancelled by confirmed stop.",
      },
    ]);
    await sql.query("update docker_hosts set daemon_protocol=$2,restore_recovery_supported=true where id=$1", [
      f.hostId,
      DOCKER_HOST_PROTOCOL,
    ]);
    const admitted = new Error("Resume committed");
    const resume = createResumeJob({
      sql: direct
        ? {
            ...sql,
            async transaction(work) {
              const result = await sql.transaction!(work);
              if ((await sql.query("select 1 from jobs where sandbox_id=$1 and kind='resume'", [id])).rows.length)
                throw admitted;
              return result;
            },
          }
        : sql,
      key,
      commands,
      turns: queue,
      provider: unavailable,
      prepare: unavailable,
      docker: { prepareResume: unavailable },
      prepareMcp: unavailable,
      restoreScopedAccess: unavailable,
    });
    const found = await reservations.get(f.actor, id);
    if (direct) {
      await expect(
        resume.resumeDocker(
          caller,
          {
            id,
            owner_id: userId,
            org_id: orgId,
            harness: found.harness,
            status: "stopped",
            status_reason: null,
            docker_host_id: f.hostId,
          },
          randomUUID(),
        ),
      ).rejects.toBe(admitted);
      release.resolve();
      await dispatch;
      await jobs.retireStale(job, worker, undefined);
      expect(
        (await sql.query("select state,dispatch_generation from account_turn_queue where request_id=$1", [promptId]))
          .rows,
      ).toEqual([{ state: "dispatching", dispatch_generation: null }]);
    } else {
      const { request_id, claim } = await admit("successor");
      await expect(resume.wake(caller, found, request_id, claim)).rejects.toBeInstanceOf(ResumeTurnDeferred);
    }
    expect(
      (
        await sql.query(
          "select status,stopped_at,lifecycle_generation::int as generation,exists(select 1 from runtime_checkpoints where sandbox_id=$1 and completed_at is not null) as checkpoint from sandboxes where id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "starting", stopped_at: null, generation: rebind ? 4 : 3, checkpoint: rebind }]);
    const invalid = mode === "wrong watermark" || mode === "wrong target";
    if (invalid) {
      await sql.query(
        `update jobs set outcome=jsonb_set(outcome,array['checkpoint',$2::text],'0')
         where kind='resume' and sandbox_id=$1`,
        [id, rebind ? "watermark" : "target"],
      );
    }
    const expected = invalid ? native : promptId;
    expect(await attempt()).toBe(delivery);
    const listing = await deliveryIds(sql, orgId, userId, key);
    expect(await pruneRuntimeCommandsBatch(sql, [id], 5000, key)).toBeGreaterThan(0);
    expect({ sent, listing, pruned: await deliveryIds(sql, orgId, userId, key) }).toMatchObject({
      sent: [
        { id: delivery, promptId, type: event },
        { id: delivery, promptId: expected, type: event },
      ],
      listing: [expected],
      pruned: [expected],
    });
  },
);

test("Docker host acceptance keeps its unpublished identity during owner stop", async () => {
  const f = await fixture();
  const session = await ready(f);
  const { id } = f.sandbox;
  const { orgId, userId } = f.actor;
  const caller = { userId, via: "service" as const, orgs: [{ orgId, role: "member" as const }] };
  const queue = createAccountTurnQueue(sql, key);
  const request_id = randomUUID(),
    promptId = randomUUID(),
    prompt = "continue";
  await queue.accept(caller, { id, request_id, prompt });
  const retired = await sql.query(
    "delete from jobs where sandbox_id=$1 and kind='turn_dispatch' and state='queued' and idem_key::jsonb->>5=$2 returning id",
    [id, request_id],
  );
  expect(retired.rows).toHaveLength(1);
  await sql.query(
    "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
    [orgId, new Uint8Array([1])],
  );
  await sql.query(
    "update account_turn_queue set state='dispatching',dispatch_generation=queued_generation,dispatch_until='infinity' where sandbox_id=$1",
    [id],
  );
  await service.prompt(f.actor, id, { requestId: request_id, text: prompt });
  await complete(session, { promptId, conversationId: randomUUID(), status: "running" });
  await sql.query(
    "update account_turn_queue set state='failed',failure_reason=$2,dispatch_until=null where sandbox_id=$1 and result_enc is null",
    [id, UNCERTAIN_DISPATCH_MESSAGE],
  );
  await finishPrompt(f, session, promptId, prompt);
  const check = async () => {
    expect(await queue.status(caller, id, request_id)).toEqual({ nativePromptId: promptId });
    expect(await queue.publicPromptIds(caller, id, [promptId])).toEqual(new Map([[promptId, request_id]]));
    expect(await deliveryIds(sql, orgId, userId, key)).toContain(request_id);
  };
  await check();
  await queueMailboxStop(sql, key, f.actor, id, randomUUID());
  expect((await reservations.get(f.actor, id)).status).toBe("stopping");
  await check();
});

test.each(["current", "revoked", "installation", "issuer", "contended"] as const)(
  "cross-sandbox FIFO Docker issuer is %s",
  async (mode) => {
    const f = await fixture(),
      session = await ready(f);
    const b = await hostedSandbox(f.actor, f.admin, f.credentialId);
    await ready(b);
    const { userId, orgId } = f.actor;
    expect(userId).not.toBe(f.admin.userId);
    const caller = { userId, via: "service" as const, orgs: [{ orgId, role: "member" as const }] };
    const queue = createAccountTurnQueue(sql, key);
    const id = f.sandbox.id,
      request_id = randomUUID(),
      prompt = "predecessor",
      promptId = randomUUID();
    await sql.query("update credentials set max_agents=1 where id=$1", [f.credentialId]);
    await queue.accept(caller, { id, request_id, prompt });
    const store = createJobsStore(sql, key);
    const worker = randomUUID();
    const first = (await store.claim("turn_dispatch", worker, 30, 1))!;
    const claim = (job: typeof first) => ({
      job,
      canDispatch: async (tx?: Sql) => (await store.inspect(job, worker, tx)) === "dispatch",
    });
    const options = { key, signal: new AbortController().signal };
    expect(await admitClaimedAccountTurn(sql, claim(first), Date.now, options)).toBeTruthy();
    await service.prompt(f.actor, id, { requestId: request_id, text: prompt });
    await complete(session, { promptId, conversationId: randomUUID(), status: "running" });
    await queue.cancelQueued(caller, id);
    await store.complete(first, worker, { status: "done" });
    await finishPrompt(f, session, promptId, prompt);
    await queue.accept(caller, { id: b.sandbox.id, request_id: randomUUID(), prompt: "waiter" });
    const waiter = (await store.claim("turn_dispatch", worker, 30, 1))!;
    if (mode === "revoked") await hosts.revoke(f.admin, f.hostId);
    if (mode === "installation")
      await sql.query("update docker_hosts set installation_id=$2 where id=$1", [f.hostId, randomUUID()]);
    if (mode === "issuer")
      await sql.query("update mcp_actor_epochs set epoch=epoch+1 where org_id=$1 and user_id=$2", [
        orgId,
        f.admin.userId,
      ]);
    let contended = false;
    const raced = bunLikeSql(database(), (statement) => {
      if (mode === "contended" && statement.includes("for share of h,hm,e nowait")) {
        contended = true;
        throw Object.assign(Error("issuer locked"), { code: "55P03" });
      }
    });
    const result = await admitClaimedAccountTurn(raced, claim(waiter), Date.now, options);
    await queue.cancelQueued(caller, b.sandbox.id);
    await store.complete(waiter, worker, { status: "done" });
    expect(!!result).toBe(mode === "current");
    expect(contended).toBe(mode === "contended");
    expect(
      (
        await sql.query("select dispatch_generation is null as released from account_turn_queue where sandbox_id=$1", [
          id,
        ])
      ).rows,
    ).toEqual([{ released: mode === "current" }]);
  },
);

const takeoverModes = [
  "changed role",
  "last attempt",
  "pending",
  "contended",
  "contended pending",
  "window crossing",
  "ack at completion",
  "lost lease",
];
test.each(takeoverModes)("Docker takeover charges through idle with %s", async (mode) => {
  const f = await fixture(),
    session = await ready(f);
  const { id, model } = f.sandbox,
    { orgId, userId } = f.actor;
  const request_id = randomUUID(),
    promptId = randomUUID(),
    prompt = "continue";
  const limits = { max_agents: 1, name: "account", model_limits: {} };
  await sql.query("update credentials set max_agents=1 where id=$1", [f.credentialId]);
  await createAccountTurnQueue(sql, key).accept(
    { userId, via: "service", orgs: [{ orgId, role: "member" }] },
    { id, request_id, prompt },
  );
  if (mode !== "changed role")
    await sql.query("update jobs set attempts=7 where sandbox_id=$1 and kind='turn_dispatch'", [id]);
  let sends = 0;
  let contend = false;
  const dispatchSql = bunLikeSql(database(), (query) => {
    if (contend && query.includes("for share of m")) {
      contend = false;
      throw Object.assign(Error("membership lock unavailable"), { code: "55P03" });
    }
  });
  const acknowledge = () => complete(session, { promptId, conversationId: randomUUID(), status: "running" });
  const lateAck = mode === "ack at completion" || mode === "lost lease";
  let crossing = false;
  const store = createJobsStore(
    {
      ...sql,
      transaction: (work) =>
        sql.transaction!((tx) =>
          work({
            query: (query, params) =>
              tx.query(
                crossing
                  ? query.replaceAll(
                      "q.dispatch_until>clock_timestamp()",
                      "q.dispatch_until>(clock_timestamp()+interval '16 minutes')",
                    )
                  : query,
                params,
              ),
          }),
        ),
    },
    key,
  );
  const runner = createJobsRunner(
    {
      ...store,
      async complete(job, owner, result) {
        if (job.attempts === 9) {
          crossing = mode === "window crossing";
          if (lateAck) await acknowledge();
          if (mode === "lost lease") await sql.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
        }
        return store.complete(job, owner, result);
      },
    },
    {
      turn_dispatch: createTurnDispatchJob(dispatchSql, key, async () => {
        sends++;
        await service.prompt(f.actor, id, { requestId: request_id, text: prompt });
        if (!mode.endsWith("pending") && !lateAck) await acknowledge();
        await sql.query("update jobs set lease_until='-infinity' where sandbox_id=$1", [id]);
        throw Error("lost worker");
      }),
    },
  );
  const run = async () => {
    expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
    await runner.drain();
  };
  const counts = async () =>
    (
      await sql.query(
        `select q.state,s.status,s.task_prompt_id,s.activity_lease_id,j.state as job,j.attempts,q.failure_reason,
   (select count(*)::int from account_agent_reservations where sandbox_id=s.id) as slots,
   ${accountWorkingCountSql("$2")}::int as working,${accountWorkingCountSql("$2", "null::uuid", "$3")}::int as model
   from account_turn_queue q join sandboxes s on s.id=q.sandbox_id join jobs j on j.sandbox_id=s.id and j.kind='turn_dispatch' where s.id=$1`,
        [id, f.credentialId, model],
      )
    ).rows[0];
  const compete = () => checkAccountLimits(sql, limits, f.credentialId, null, model);
  await run();
  const charge = { slots: 1, working: 1, model: 1, task_prompt_id: null, activity_lease_id: null };
  expect(await counts()).toMatchObject({ ...charge, state: "dispatching" });
  await sql.query("update members set role='admin' where org_id=$1 and user_id=$2", [orgId, userId]);
  if (mode !== "window crossing")
    await sql.query("update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1", [id]);
  const contended = mode.startsWith("contended");
  if (contended) {
    contend = true;
    await run();
    expect(contend).toBe(false);
    expect(await counts()).toMatchObject({
      ...charge,
      state: "dispatching",
      job: "leased",
      attempts: 9,
      failure_reason: null,
    });
    expect(sends).toBe(1);
    await sql.query("update jobs set lease_until='-infinity' where sandbox_id=$1 and kind='turn_dispatch'", [id]);
  }
  await run();
  expect(sends).toBe(1);
  if (mode.endsWith("pending")) {
    expect(await counts()).toMatchObject({
      ...charge,
      state: "failed",
      attempts: contended ? 10 : 9,
      failure_reason: expect.stringContaining("uncertain"),
    });
    await expect(compete()).rejects.toMatchObject({ reason: "account_full" });
    await acknowledge();
    expect(await counts()).toMatchObject({ state: "admitted", working: 1, model: 1, task_prompt_id: null });
    await finishPrompt(f, session, promptId, prompt);
    expect(await counts()).toMatchObject({ slots: 0, working: 0, model: 0 });
    await compete();
    return;
  }
  if (mode === "lost lease") {
    expect(await counts()).toMatchObject({ ...charge, state: "dispatching", job: "leased" });
    await run();
  }
  const completed = {
    job: "done",
    attempts: contended || mode === "lost lease" ? 10 : mode === "changed role" ? 2 : 9,
    failure_reason: null,
  };
  expect(await counts()).toEqual({ ...charge, ...completed, state: "admitted", status: "running" });
  await expect(compete()).rejects.toMatchObject({ code: "conflict" });
  await finishPrompt(f, session, promptId, prompt);
  expect(await counts()).toMatchObject({ slots: 0, working: 0, model: 0, status: "ready" });
  await compete();
});

test.each([
  { reason: "account_full", pending: true },
  { reason: "model_full", pending: true },
  { reason: "account_full", pending: false },
  { reason: "model_full", pending: false },
])(
  "Docker successor preserves capacity across predecessor idle with $reason, pending=$pending",
  async ({ reason, pending }) => {
    const f = await fixture();
    const session = await ready(f);
    const { id, model } = f.sandbox;
    const { orgId, userId } = f.actor;
    const caller = { userId, via: "service" as const, orgs: [{ orgId, role: "member" as const }] };
    const queue = createAccountTurnQueue(sql, key);
    const conversationId = randomUUID();
    const initial = { requestId: randomUUID(), text: "start" };
    const first = { promptId: randomUUID(), conversationId, status: "running" as const };
    await service.prompt(f.actor, id, initial);
    await complete(session, first);
    expect(await service.prompt(f.actor, id, initial)).toMatchObject({ state: "admitted" });
    await finishPrompt(f, session, first.promptId, initial.text);
    const a = { id, request_id: randomUUID(), prompt: "predecessor" };
    const b = { id, request_id: randomUUID(), prompt: "successor" };
    const predecessor = { ...first, promptId: randomUUID() };
    const successor = { ...first, promptId: randomUUID() };
    const counts = async () =>
      (
        await sql.query(
          `select
    (select count(*)::int from account_agent_reservations where sandbox_id=$1) as slots,
    ${accountWorkingCountSql("$2")}::int as working,
    ${accountWorkingCountSql("$2", "null::uuid", "$3")}::int as model`,
          [id, f.credentialId, model],
        )
      ).rows[0];
    const evidence: unknown[] = [];
    const dispatches: string[] = [];
    const runner = createJobsRunner(createJobsStore(sql, key), {
      turn_dispatch: createTurnDispatchJob(sql, key, async (_caller, turn) => {
        const input = { requestId: turn.request_id!, text: turn.prompt, conversationId };
        dispatches.push(input.requestId);
        const pending = await service.prompt(f.actor, id, input);
        if (input.requestId === a.request_id) {
          await complete(session, predecessor);
          await sql.query("update jobs set lease_until='-infinity' where sandbox_id=$1 and kind='turn_dispatch'", [id]);
          throw Error("lost final attempt");
        }
        evidence.push(pending, await counts());
        await finishPrompt(f, session, predecessor.promptId, a.prompt, 2);
        evidence.push(await counts());
        try {
          await sql.transaction!((tx) => admitAccountCapacity(tx, f.credentialId, randomUUID(), model));
          evidence.push("admitted");
        } catch (error) {
          if (!(error instanceof AccountCapacityRefusal)) throw error;
          evidence.push(error.reason);
        }
        const command = await complete(session, successor);
        evidence.push(command.requestId, await counts());
        const published = await service.prompt(f.actor, id, input);
        if (published.state !== "admitted") throw Error("Expected successor receipt");
        return { id, requestId: input.requestId, ...published.receipt };
      }),
    });
    const run = async () => {
      expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
      await runner.drain();
    };
    await queue.accept(caller, a);
    await sql.query("update jobs set attempts=max_attempts-1 where sandbox_id=$1 and kind='turn_dispatch'", [id]);
    await run();
    await sql.query("update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1", [id]);
    await run();
    expect(await queue.status(caller, id, a.request_id)).toEqual({ nativePromptId: predecessor.promptId });
    expect((await sql.query("select task_prompt_id from sandboxes where id=$1", [id])).rows).toEqual([
      { task_prompt_id: null },
    ]);
    expect(await counts()).toEqual({ slots: 0, working: 1, model: 1 });
    await sql.query("update credentials set max_agents=$2,model_limits=$3 where id=$1", [
      f.credentialId,
      reason === "account_full" ? 1 : null,
      JSON.stringify(reason === "model_full" ? { [model]: 1 } : {}),
    ]);
    await queue.accept(caller, b);
    if (pending) {
      // WARNING: A draining worker may already have dispatched the successor before takeover.
      await sql.transaction!(async (tx) => {
        await admitAccountCapacity(tx, f.credentialId, id, model);
        await tx.query(
          `update account_turn_queue q set state='dispatching',dispatch_generation=s.lifecycle_generation,
          dispatch_until='-infinity' from sandboxes s where q.sandbox_id=s.id and s.id=$1 and q.request_id=$2`,
          [id, b.request_id],
        );
      });
      await service.prompt(f.actor, id, { requestId: b.request_id, text: b.prompt, conversationId });
    } else {
      await run();
      expect(dispatches).toEqual([a.request_id]);
      expect(await counts()).toEqual({ slots: 0, working: 1, model: 1 });
      await finishPrompt(f, session, predecessor.promptId, a.prompt, 2);
      await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [id]);
    }
    await run();
    const held = { slots: 1, working: 1, model: 1 };
    expect(dispatches).toEqual([a.request_id, b.request_id]);
    expect(evidence).toEqual([{ state: "pending" }, held, held, reason, `docker_prompt_${b.request_id}`, held]);
    expect(await queue.status(caller, id, b.request_id)).toEqual({ nativePromptId: successor.promptId });
    expect(await counts()).toEqual({ slots: 0, working: 1, model: 1 });
    await finishPrompt(f, session, successor.promptId, b.prompt, 3);
    expect(await counts()).toEqual({ slots: 0, working: 0, model: 0 });
  },
);

test("a Docker receipt arriving after its terminal event does not reopen the turn", async () => {
  const f = await fixture();
  const session = await ready(f);
  const input = { requestId: randomUUID(), text: "Finish before returning the receipt" };
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toEqual({ state: "pending" });
  const receipt = { promptId: randomUUID(), conversationId: randomUUID(), status: "queued" };
  await finishPrompt(f, session, receipt.promptId, input.text);
  await complete(session, receipt);
  expect(await service.prompt(f.actor, f.sandbox.id, input)).toMatchObject({ state: "admitted", receipt });
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  expect(
    (
      await database().query("select id from sandbox_transitions where sandbox_id=$1 and to_status='running'", [
        f.sandbox.id,
      ])
    ).rows,
  ).toEqual([]);
});

test("a reported outcome clears with its turn at the next prompt and keeps the report history", async () => {
  const db = database();
  const f = await fixture(),
    session = await ready(f),
    input = { requestId: randomUUID(), text: "Open a pull request" };
  await service.prompt(f.actor, f.sandbox.id, input);
  const receipt = { promptId: randomUUID(), conversationId: randomUUID(), status: "queued" as const };
  await complete(session, receipt);
  await service.prompt(f.actor, f.sandbox.id, input);
  const outcome = { state: "ready" as const, prNumber: 42 };
  // The turn finished: the report route's own writer persists the outcome and its history.
  await db.query("update public.sandboxes set status='ready' where id=$1", [f.sandbox.id]);
  const generation = (
    await db.query<{ g: string }>("select lifecycle_generation::text as g from public.sandboxes where id=$1", [
      f.sandbox.id,
    ])
  ).rows[0]?.g;
  await createSqlData(sql)({
    userId: f.actor.userId,
    orgs: [{ orgId: f.actor.orgId, role: "member" }],
    via: "mcp",
  }).sandboxes.reportTaskOutcome!(f.sandbox.id, receipt.promptId, outcome, Number(generation));
  const reportKey = `${generation}:${receipt.promptId}`;
  const next = { requestId: randomUUID(), text: "Address review", conversationId: receipt.conversationId };
  expect(await service.prompt(f.actor, f.sandbox.id, next)).toEqual({ state: "pending" });
  const row = await db.query<{ task_outcome: unknown; task_prompt_id: string | null; pull_request_reports: unknown }>(
    "select task_outcome,task_prompt_id,pull_request_reports from public.sandboxes where id=$1",
    [f.sandbox.id],
  );
  expect(row.rows[0]).toEqual({
    task_outcome: null,
    task_prompt_id: null,
    pull_request_reports: { [reportKey]: outcome },
  });
});

test("prompt receipts cannot replace the allocation conversation and invalid replies remain redacted", async () => {
  const db = database();
  const f = await fixture(),
    session = await ready(f);
  const input = { requestId: randomUUID(), text: "Begin" };
  await service.prompt(f.actor, f.sandbox.id, input);
  const receipt = { promptId: randomUUID(), conversationId: randomUUID(), status: "queued" };
  await complete(session, receipt);
  await service.prompt(f.actor, f.sandbox.id, input);
  await db.query("update public.sandboxes set status='ready' where id=$1", [f.sandbox.id]);
  for (const bad of [
    { ...receipt, conversationId: randomUUID() },
    { ...receipt, conversationId: "not-a-uuid" },
    { ...receipt, promptId: "not-a-uuid" },
    { ...receipt, status: "not-a-status" },
  ]) {
    const followup = { requestId: randomUUID(), text: "Continue", conversationId: receipt.conversationId };
    await service.prompt(f.actor, f.sandbox.id, followup);
    await complete(session, bad);
    await denied(service.prompt(f.actor, f.sandbox.id, followup));
    expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  }
  expect(
    (
      await db.query<{ conversation_ids: string[] }>(`select conversation_ids from public.sandboxes where id=$1`, [
        f.sandbox.id,
      ])
    ).rows[0]?.conversation_ids,
  ).toEqual([receipt.conversationId]);
});

test.each(["admin", "pin", "credential", "owner", "issuer", "rejoin", "host", "stop"] as const)(
  "new ready/prompt operations fail closed after authority change: %s",
  async (change) => {
    const db = database();
    const f = await fixture();
    await ready(f);
    let actor = f.actor;
    if (change === "admin") actor = f.admin;
    if (change === "pin")
      await db.query(`update public.credentials set value_enc=$2 where id=$1`, [
        f.credentialId,
        await encryptSecret("offline-replacement", key),
      ]);
    if (change === "credential")
      await db.query(`update public.credentials set status='revoked' where id=$1`, [f.credentialId]);
    if (["owner", "issuer", "rejoin"].includes(change)) {
      const user = change === "issuer" ? f.admin.userId : f.actor.userId;
      if (change === "issuer")
        await db.query(`update public.members set role='admin' where org_id=$1 and user_id=$2`, [
          actor.orgId,
          actor.userId,
        ]);
      await db.query(`delete from public.members where org_id=$1 and user_id=$2`, [actor.orgId, user]);
      if (change === "rejoin")
        await db.query(`insert into public.members(org_id,user_id,role) values($1,$2,'member')`, [actor.orgId, user]);
    }
    if (change === "host") await hosts.revoke(f.admin, f.hostId);
    if (change === "stop") await queueMailboxStop(sql, key, f.actor, f.sandbox.id, randomUUID());
    await denied(service.ready(actor, f.sandbox.id, randomUUID()));
    await denied(service.prompt(actor, f.sandbox.id, { requestId: randomUUID(), text: "Never admitted" }));
  },
);

function raceAfterSnapshot(onSnapshot: (tx: Sql) => Promise<void>) {
  let triggered = false;
  const racedSql: Sql = {
    ...sql,
    transaction: (work) =>
      sql.transaction!((tx) =>
        work({
          async query<T>(q: string, v?: unknown[]) {
            const result = await tx.query<T>(q, v);
            if (!triggered && q.includes("from public.sandboxes s join public.members m")) {
              triggered = true;
              await onSnapshot(tx);
            }
            return result;
          },
        }),
      ),
  };
  return { service: createDockerRuntimeLifecycle(racedSql, key), triggered: () => triggered };
}

test("Docker readiness admits a starting-to-ready enrolment transition between snapshot and lock", async () => {
  const f = await fixture();
  const requestId = randomUUID();
  let session: Awaited<ReturnType<Fixture["enrol"]>> | undefined;
  const raced = raceAfterSnapshot(async (tx) => {
    session = await f.enrol(scopedRuntimeSql(tx));
  });
  expect(await raced.service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "pending" });
  expect(raced.triggered()).toBe(true);
  if (!session) throw Error("missing enrolled session");
  expect((await reservations.get(f.actor, f.sandbox.id)).status).toBe("ready");
  await complete(session, { ready: true, generation: session.epoch });
  expect(await service.ready(f.actor, f.sandbox.id, requestId)).toEqual({ state: "ready", epoch: session.epoch });
  expect(await readinessJournal(f.sandbox.id)).toEqual([
    { from_status: "starting", to_status: "ready", actor: "runtime_enrolment", code: "runtime_enrolled" },
  ]);
});

test.each(["expires_at", "running", "prompt"] as const)(
  "snapshot stability still denies %s across the snapshot-to-lock window",
  async (mutation) => {
    const f = await fixture();
    const raced = raceAfterSnapshot(async (tx) => {
      await f.enrol(scopedRuntimeSql(tx));
      if (mutation === "expires_at")
        await tx.query("update public.sandboxes set expires_at=expires_at+interval '1 hour' where id=$1", [
          f.sandbox.id,
        ]);
      if (mutation === "running")
        await tx.query("update public.sandboxes set status='running' where id=$1", [f.sandbox.id]);
    });
    if (mutation === "prompt")
      await denied(raced.service.prompt(f.actor, f.sandbox.id, { requestId: randomUUID(), text: "Must still deny" }));
    else await denied(raced.service.ready(f.actor, f.sandbox.id, randomUUID()));
    expect(raced.triggered()).toBe(true);
    expect(
      (await database().query("select 1 from public.runtime_commands where sandbox_id=$1", [f.sandbox.id])).rows,
    ).toEqual([]);
  },
);

test("Docker startup refusals keep their hidden cause for operators only", async () => {
  const failing: Sql = {
    query: async () => {
      throw Object.assign(new Error("private_value"), { name: "PostgresError", errno: "57014" });
    },
    transaction: (work) => work(failing),
  };
  const actor = { userId: randomUUID(), orgId: randomUUID() };
  const target = { sandboxId: randomUUID(), generation: 1, machineId: fixtureMachineId };
  const context = {
    signal: new AbortController().signal,
    canDispatch: async () => true,
    handoffGeneration: async () => {
      throw Error("Unexpected generation handoff.");
    },
  };
  const refusals = await Promise.all(
    [
      createDockerRuntimeLifecycle(failing, key).ready(actor, target.sandboxId, randomUUID()),
      createDockerBootstrapService(failing, key, bootstrapOptions).bootstrapMachine(actor, target, context),
    ].map((work) => (work as Promise<unknown>).catch((error: Error) => error)),
  );
  expect(refusals.map((error) => (error as Error).message)).toEqual([
    "Docker runtime denied",
    "Docker bootstrap denied",
  ]);
  for (const refusal of refusals)
    expect(failureDiagnostic(refusal)).toMatchObject({ errorClass: "PostgresError", message: "SQLSTATE 57014" });
});

const runtimeDatabase = rowOnlyDatabase();
type RuntimeFixture = Awaited<ReturnType<typeof runtimeFixture>>;
async function failedStop(f: RuntimeFixture, queue: ReturnType<typeof createAccountTurnQueue>) {
  let checkpointFailed = false;
  const runtimeStopCheckpoint = async () => {
    checkpointFailed = true;
    throw Error("Checkpoint admission failed");
  };
  const context = { ...f.context, accountTurns: queue, runtimeStopCheckpoint };
  await expect(callSharedTool(context, "stop", { id: f.row.id })).rejects.toThrow();
  expect(checkpointFailed).toBe(true);
}

async function lostRuntimeTurn(
  resources: AsyncDisposableStack,
  provider: "boat" | "modal",
  initial: boolean,
  terminalFirst = false,
  late = false,
  cancel = false,
  secondOwner = false,
) {
  const seeded = await runtimeDatabase();

  const goldenId = await runtimeFixtureGolden(seeded.db, seeded.people, provider);
  const open = (idle: boolean, owner = seeded.people.owner) =>
    runtimeFixture({ ...seeded, people: { ...seeded.people, owner } }, provider, "codex", idle, undefined, {
      goldenId,
      providerSandboxId: randomUUID(),
    });
  let inspections = 0,
    searches = 0;
  const sql = bunLikeSql(seeded.db, (query) => {
    if (query.includes("proof.* from public.account_turn_queue")) inspections++;
    if (query.includes("with holds as (")) searches++;
  });
  const f = await open(initial);
  resources.defer(() => f.close());
  const other = await open(true, secondOwner ? seeded.people.member : seeded.people.owner);
  resources.defer(() => other.close());
  const done = Promise.withResolvers<"finished">();
  resources.defer(() => done.resolve("finished"));
  const { id } = f.row;
  const { owner, org } = f.people;
  const model = "gpt-5.4";
  const limits = { max_agents: 1, name: "shared", model_limits: { [model]: 1, other: 1 } };
  await sql.query("update credentials set max_agents=1,model_limits=$2::jsonb where id=$1", [
    f.account.id,
    JSON.stringify(limits.model_limits),
  ]);
  const queue = createAccountTurnQueue(sql, ENCRYPTION_KEY);
  const list = createSqlCredentialList(sql, createSqlVaultStore(sql));
  const counts = async (runningAgents: number, waitingAgents = 0) => {
    const result = await list(owner, org);
    expect(result.orgs[0]!.credentials.find((c) => c.id === f.account.id)).toMatchObject({
      runningAgents,
      waitingAgents,
      modelCounts: { [model]: { runningAgents, waitingAgents }, other: { runningAgents: 0, waitingAgents: 0 } },
    });
    expect(
      (
        await sql.query(
          `select ${accountWorkingCountSql("$1")}::int as total,
      ${accountWorkingCountSql("$1", "null::uuid", "$2")}::int as model,
      ${accountWorkingCountSql("$1", "$3")}::int as others`,
          [f.account.id, model, id],
        )
      ).rows,
    ).toEqual([{ total: runningAgents, model: runningAgents, others: 0 }]);
  };
  const blocked = async () => {
    await expect(checkAccountLimits(sql, limits, f.account.id, other.row.id, model)).rejects.toMatchObject({
      reason: "account_full",
    });
    const perModel = { ...limits, max_agents: null };
    await expect(checkAccountLimits(sql, perModel, f.account.id, other.row.id, model)).rejects.toMatchObject({
      reason: "model_full",
    });
    await checkAccountLimits(sql, perModel, f.account.id, other.row.id, "other");
    await checkAccountLimits(sql, limits, f.account.id, id, model);
  };
  const input = f.input();
  const next = other.input();
  let stopRejected = false;
  let calls = 0;
  const execute = createTurnExecutor(createSqlData(sql), { runtimeSend: f.send });
  const worker = createJobsRunner(createJobsStore(sql, ENCRYPTION_KEY), {
    turn_dispatch: createTurnDispatchJob(sql, ENCRYPTION_KEY, async (caller, turn, claim) => {
      if (turn.id === next.id) return other.send(caller, turn, claim, { fromQueue: true });
      calls++;
      if (cancel && calls === 1) {
        const result = await execute(caller, turn, claim);
        await failedStop(f, queue);
        stopRejected = true;
        return result;
      }
      try {
        return await execute(caller, turn, claim);
      } finally {
        if (calls === 1)
          await sql.query("update jobs set lease_until='-infinity' where sandbox_id=$1 and kind='turn_dispatch'", [id]);
      }
    }),
  });
  const run = async () => {
    expect(await worker.reconcileOne(new AbortController().signal)).toBe(true);
    await worker.drain();
  };
  const observe = async (exit = false) => {
    await sql.query("update sandboxes set reconcile_after='-infinity' where id=$1", [id]);
    const observed: string[] = [];
    const lifecycle = createSandboxLifecycle(sql, async (sandboxId) => ({
      ...fakeBoat().provider,
      id: provider,
      async get(physicalId) {
        observed.push(sandboxId);
        return {
          id: physicalId,
          name: "test",
          state: exit ? "stopped" : "ready",
          providerState: exit ? "stopped" : "ready",
          physicalExitConfirmed: exit,
          labels: {},
        };
      },
    }));
    expect(await lifecycle.reconcileOne()).toBe(true);
    expect(observed).toEqual([id]);
    expect((await sql.query("select activity_lease_id,lifecycle_error from sandboxes where id=$1", [id])).rows).toEqual(
      [{ activity_lease_id: null, lifecycle_error: null }],
    );
  };
  if (!initial) await sql.query("update sandboxes set status='running' where id=$1", [id]);
  await counts(0);
  if (terminalFirst) f.deliverPromptEventsBeforeReply();
  else f.hold(done.promise);
  if (late) f.dropReplyOnce("prompt");
  else if (!cancel) f.lose();
  await queue.accept(f.caller, input);
  await run();
  const prompt = f.journal.prompts().find((p) => p.request.text === input.prompt)!;
  expect(prompt.status).toBe(terminalFirst ? "finished" : "running");
  const receipt = async () =>
    (
      await sql.query(
        `select q.state,q.native_prompt_id,q.result_enc is not null as published,s.task_prompt_id,c.accepted_prompt_id
    from account_turn_queue q join sandboxes s on s.id=q.sandbox_id join runtime_commands c on c.sandbox_id=q.sandbox_id and c.request_id='follow_'||q.request_id::text
    where s.id=$1`,
        [id],
      )
    ).rows;
  if (cancel) expect(stopRejected).toBe(true);
  const accepted = {
    native_prompt_id: prompt.promptId,
    accepted_prompt_id: prompt.promptId,
    task_prompt_id: cancel ? prompt.promptId : null,
  };
  expect(await receipt()).toEqual([
    {
      ...accepted,
      ...(late ? { native_prompt_id: null, accepted_prompt_id: null } : {}),
      state: cancel ? "failed" : "dispatching",
      published: false,
    },
  ]);
  await counts(1);
  const expire = async (changed: boolean) => {
    if (changed) await sql.query("update members set role='admin' where org_id=$1 and user_id=$2", [org, owner]);
    await sql.query("update sandboxes set activity_until='-infinity' where id=$1", [id]);
    await sql.query("update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1", [id]);
  };
  const finish = async () => {
    if (!terminalFirst) {
      const idle = Promise.withResolvers<void>();
      f.journal.onAppend = () => idle.resolve();
      done.resolve("finished");
      await idle.promise;
      f.journal.onAppend = undefined;
    }
    await f.runner.flushOutbox();
  };
  return {
    sql,
    f,
    other,
    queue,
    input,
    next,
    run,
    counts,
    blocked,
    observe,
    receipt,
    accepted,
    expire,
    finish,
    calls: () => calls,
    open,
    inspections: () => inspections,
    searches: () => searches,
  };
}

test.each([
  { provider: "modal", observeFirst: true, changed: true, initial: true },
  { provider: "modal", observeFirst: false, changed: true, initial: true },
  { provider: "modal", observeFirst: true, changed: true, initial: false },
  { provider: "boat", observeFirst: true, changed: true, initial: false },
  { provider: "boat", observeFirst: true, changed: false, initial: false },
  { provider: "boat", observeFirst: false, changed: false, initial: true },
] as const)(
  "unpublished $provider turn, observe first=$observeFirst, role change=$changed, initial=$initial",
  async ({ provider, observeFirst, changed, initial }) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, provider, initial);
    const { sql, f, other, queue, input, next, accepted } = turn;
    await turn.expire(changed);
    if (observeFirst) await turn.observe();
    await turn.counts(1);
    await turn.blocked();
    await turn.run();
    const admitted = {
      ...accepted,
      state: "admitted",
      published: true,
      task_prompt_id: !changed && !observeFirst ? accepted.native_prompt_id : null,
    };
    expect(await turn.receipt()).toEqual([admitted]);
    if (changed) await expect(queue.accept(f.caller, input)).rejects.toMatchObject({ code: "conflict" });
    else expect(await queue.accept(f.caller, input)).toMatchObject({ promptId: accepted.native_prompt_id });
    if (!observeFirst) await turn.observe();
    await turn.counts(1);
    await turn.blocked();
    await queue.accept(other.caller, next);
    await turn.run();
    expect(other.starts).toHaveLength(0);
    await turn.counts(1, 1);
    await turn.finish();
    await turn.counts(0);
    await turn.observe();
    await turn.counts(0);
    expect(await turn.receipt()).toEqual([admitted]);
    expect(f.starts).toHaveLength(initial ? 1 : 2);
    expect(turn.calls()).toBe(changed ? 1 : 2);
    await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and kind='turn_dispatch'", [next.id]);
    await turn.run();
    expect(other.starts).toHaveLength(1);
    expect(await queue.status(other.caller, next.id, next.request_id)).toMatchObject({
      nativePromptId: other.journal.prompts()[0]!.promptId,
    });
  },
);

test.each([
  { provider: "boat", initial: true, changed: true, late: false },
  { provider: "modal", initial: true, changed: true, late: false },
  { provider: "boat", initial: true, changed: false, late: false },
  { provider: "modal", initial: true, changed: false, late: false },
  { provider: "modal", initial: false, changed: true, late: false },
  { provider: "modal", initial: true, changed: false, late: true },
  { provider: "boat", initial: true, changed: false, late: true },
] as const)(
  "queued $provider successor after lost publication, initial=$initial changed=$changed late=$late",
  async ({ provider, initial, changed, late }) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, provider, initial, false, late);
    const { sql, f, queue, other, next, input } = turn;
    const successor = f.input("second");
    const conversation = initial ? `first_${input.request_id}` : f.first.conversationId;
    await turn.expire(changed);
    await turn.observe();
    if (!changed && !late) expect(await queue.accept(f.caller, successor)).toMatchObject({ status: "queued" });
    if (late) await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
    await turn.run();
    if (late) {
      expect(await turn.receipt()).toMatchObject([{ state: "failed", native_prompt_id: null }]);
      await f.deliverDroppedReply();
      expect(await queue.accept(f.caller, input)).toMatchObject({
        promptId: turn.accepted.native_prompt_id,
        conversationId: conversation,
      });
      expect(await queue.status(f.caller, input.id, input.request_id)).toEqual({
        nativePromptId: turn.accepted.native_prompt_id,
      });
    }
    expect(await queue.accept(f.caller, successor)).toMatchObject({ status: "queued" });
    await turn.run();
    await f.runner.flushOutbox();
    await queue.accept(other.caller, next);
    await turn.run();
    expect(other.starts).toHaveLength(0);
    expect(f.starts).toHaveLength(initial ? 1 : 2);
    await turn.counts(1, 1);
    await turn.blocked();
    expect(
      (
        await sql.query(
          `select q.state,q.dispatch_generation,s.conversation_ids,s.activity_lease_id,
       exists(select 1 from account_agent_reservations r where r.sandbox_id=s.id) as reserved
     from account_turn_queue q join sandboxes s on s.id=q.sandbox_id where q.sandbox_id=$1 and q.request_id=$2`,
          [successor.id, successor.request_id],
        )
      ).rows,
    ).toEqual([
      {
        state: "queued",
        dispatch_generation: null,
        conversation_ids: [conversation],
        activity_lease_id: null,
        reserved: false,
      },
    ]);
    await turn.finish();
    await turn.counts(0);
    const resume = async (id: string) => {
      await sql.query(
        "update jobs set run_after='-infinity' where sandbox_id=$1 and kind='turn_dispatch' and state='queued'",
        [id],
      );
      await turn.run();
    };
    await resume(next.id);
    expect(other.starts).toHaveLength(0);
    const hold = Promise.withResolvers<"finished">();
    resources.defer(() => hold.resolve("finished"));
    f.hold(hold.promise);
    await resume(input.id);
    const delivered = f.journal.prompts().filter((p) => p.request.text === successor.prompt);
    expect(delivered).toMatchObject([{ conversationId: conversation }]);
    expect(await queue.accept(f.caller, successor)).toMatchObject({
      promptId: delivered[0]!.promptId,
      conversationId: conversation,
    });
    expect(f.starts).toHaveLength(initial ? 2 : 3);
    await turn.blocked();
    hold.resolve("finished");
    await f.runner.close();
    await f.runner.flushOutbox();
    await resume(next.id);
    expect(other.starts).toHaveLength(1);
  },
);

type LostTurn = Awaited<ReturnType<typeof lostRuntimeTurn>>;

async function abortOwnerCheckpoint({ f, queue, input, sql }: LostTurn) {
  const cancel = new AbortController();
  const interrupted: Sql = {
    ...sql,
    transaction: (work) =>
      sql.transaction!((tx) =>
        work({
          ...tx,
          async query<T>(statement: string, params?: unknown[]) {
            const result = await tx.query<T>(statement, params);
            if (statement.includes("s.lifecycle_generation=$4 and s.status in ('ready','running')")) cancel.abort();
            return result;
          },
        }),
      ),
  };
  const checkpoint = createRuntimeCheckpoint(interrupted, ENCRYPTION_KEY, f.bridge);
  const context = {
    ...f.context,
    accountTurns: queue,
    runtimeStopCheckpoint: createRuntimeStopCheckpoint(interrupted, checkpoint),
    stopSignal: cancel.signal,
  };
  await expect(callSharedTool(context, "stop", { id: input.id })).rejects.toMatchObject({
    code: "dependency_unavailable",
  });
  expect(cancel.signal.aborted).toBe(true);
  expect((await sql.query("select 1 from runtime_checkpoints where sandbox_id=$1", [input.id])).rows).toEqual([]);
}

async function expectBlockedAdmission({ sql, next }: LostTurn) {
  const store = createJobsStore(sql, ENCRYPTION_KEY);
  const owner = randomUUID();
  const job = await store.claim("turn_dispatch", owner, 30, 32);
  if (!job) throw Error("Expected a waiting job");
  expect(job.sandbox_id).toBe(next.id);
  const canDispatch = async (tx?: Sql) => (await store.inspect(job, owner, tx)) === "dispatch";
  const admitted = await admitClaimedAccountTurn(sql, { job, canDispatch }, Date.now, {
    key: ENCRYPTION_KEY,
    signal: new AbortController().signal,
  });
  expect(admitted).toBeNull();
  expect(await store.complete(job, owner, { status: "retry", unattempted: true, after: new Date(0) })).toBeTrue();
}

async function onlyOtherWaiting(
  resources: AsyncDisposableStack,
  cancelled: boolean,
  committed: boolean,
  maxAgents: 1 | 2 | null,
  template = false,
  admissionOnly = false,
) {
  const turn = await lostRuntimeTurn(resources, "modal", true, false, !committed, false, maxAgents === null);
  const { sql, f, input, queue, next, other } = turn;
  await turn.expire(false);
  await turn.observe();
  if (cancelled) await abortOwnerCheckpoint(turn);
  else await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
  await turn.run();
  expect(await turn.receipt()).toMatchObject([{ state: "failed", published: false }]);
  if (template) await configureTemplateTurn(other, "single");
  await sql.query("update credentials set max_agents=$2,model_limits=$3::jsonb where id=$1", [
    f.account.id,
    maxAgents,
    JSON.stringify(maxAgents === 1 ? { other: 1 } : { "gpt-5.4": 1, other: 1 }),
  ]);
  await queue.accept(other.caller, next);
  if (admissionOnly) await expectBlockedAdmission(turn);
  else await turn.run();
  expect(other.starts).toHaveLength(0);
  await turn.counts(1, 1);
  const retry = async () => {
    await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [next.id]);
    await turn.run();
  };
  return { ...turn, retry };
}

const ordinaryReleases = [
  { mode: "cancelled", idleFirst: false, maxAgents: null },
  { mode: "exhausted", idleFirst: false, maxAgents: null },
  { mode: "cancelled", idleFirst: false, maxAgents: 1 },
  { mode: "cancelled", idleFirst: true, maxAgents: 2 },
  { mode: "committed then cancelled", idleFirst: false, maxAgents: 2 },
  { mode: "exhausted", idleFirst: false, maxAgents: 1 },
  { mode: "exhausted", idleFirst: true, maxAgents: 2 },
] as const;
test.each([
  ...ordinaryReleases.map((entry) => ({ ...entry, template: false })),
  { mode: "cancelled", idleFirst: false, maxAgents: 1, template: true },
  { mode: "exhausted", idleFirst: true, maxAgents: null, template: true },
  { mode: "exhausted", idleFirst: false, maxAgents: 2, template: true },
] as const)(
  "cross-sandbox FIFO releases $mode, idle first=$idleFirst, max agents=$maxAgents, template=$template",
  async ({ mode, idleFirst, maxAgents, template }) => {
    await using resources = new AsyncDisposableStack();
    const modelOnly = maxAgents === null && !template;
    const turn = await onlyOtherWaiting(
      resources,
      mode !== "exhausted",
      mode === "committed then cancelled",
      maxAgents,
      template,
      modelOnly,
    );
    const { sql, f, input, other, accepted, next, queue } = turn;
    const acknowledge = async () => {
      if (mode === "exhausted") await persistDrainingAck(f, input, accepted.native_prompt_id);
      if (mode === "cancelled") await f.deliverDroppedReply();
    };
    if (idleFirst) await turn.finish();
    else await acknowledge();
    if (modelOnly) await expectBlockedAdmission(turn);
    else await turn.retry();
    expect(other.starts).toHaveLength(0);
    await turn.counts(1, 1);
    if (idleFirst) await acknowledge();
    else await turn.finish();
    expect(await turn.receipt()).toEqual([{ ...accepted, state: "failed", published: false }]);
    expect(f.journal.prompts()[0]!.status).toBe("finished");
    expect(
      (
        await sql.query(
          `select t.settled,s.activity_lease_id from runtime_idle_turns t join sandboxes s on s.id=t.sandbox_id
    where s.id=$1 and t.prompt_id=$2`,
          [input.id, accepted.native_prompt_id],
        )
      ).rows,
    ).toEqual([{ settled: true, activity_lease_id: null }]);
    await turn.observe();
    await turn.retry();
    expect(other.starts).toHaveLength(1);
    expect(f.starts).toHaveLength(1);
    expect(await queue.status(other.caller, next.id, next.request_id)).toMatchObject({
      nativePromptId: other.journal.prompts()[0]!.promptId,
    });
    expect(
      (
        await sql.query(`select ${accountWorkingCountSql("$1", "$2")}::int as without_b from credentials where id=$1`, [
          f.account.id,
          next.id,
        ])
      ).rows,
    ).toEqual([{ without_b: 0 }]);
    await turn.observe();
    await other.runner.close();
    await other.runner.flushOutbox();
    expect(other.starts).toHaveLength(1);
    expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject(
      mode === "exhausted" ? { nativePromptId: accepted.native_prompt_id } : { failed: true },
    );
    await turn.counts(0);
  },
);

test.each([
  ["actor epoch", "update account_turn_queue set actor_epoch=actor_epoch+1 where sandbox_id=$1"],
  ["owner", "update account_turn_queue set owner_id=$2 where sandbox_id=$1"],
  ["generation", "update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1"],
  ["rebind", "update sandboxes set credential_version=credential_version+1 where id=$1"],
  ["different model", "update sandboxes set model='other' where id=$1"],
  ["identity", "update account_turn_queue set native_prompt_id='other' where sandbox_id=$1"],
  ["conversation", "update sandboxes set conversation_ids=array['other'] where id=$1"],
  ["unreadable ACK", "update runtime_commands set result_enc=request_enc where sandbox_id=$1"],
  ["new activity", "insert into runtime_idle_turns values($1,'other',false)"],
] as const)("cross-sandbox FIFO retains a claim with changed %s", async (_, mutation) => {
  await using resources = new AsyncDisposableStack();
  const turn = await onlyOtherWaiting(resources, false, false, 2);
  const { sql, f, input, other, accepted } = turn;
  await persistDrainingAck(f, input, accepted.native_prompt_id);
  await turn.finish();
  await sql.query(mutation, mutation.includes("$2") ? [input.id, f.people.member] : [input.id]);
  await turn.retry();
  expect(other.starts).toHaveLength(0);
  await turn.counts(1, 1);
});

test("cross-sandbox FIFO retains unknown work until confirmed exit", async () => {
  await using resources = new AsyncDisposableStack();
  const turn = await onlyOtherWaiting(resources, true, false, 1);
  await turn.finish();
  await turn.observe();
  await turn.retry();
  expect(turn.other.starts).toHaveLength(0);
  await turn.counts(1, 1);
  await turn.observe(true);
  await turn.counts(0);
  await turn.retry();
  expect(turn.other.starts).toHaveLength(1);
});

test("cross-sandbox FIFO skips recovery for an uncontested different model", async () => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "modal", true, false, true, false, true);
  const { sql, f, input, other, queue, next } = turn;
  await turn.expire(false);
  await turn.observe();
  await abortOwnerCheckpoint(turn);
  await turn.run();
  await f.deliverDroppedReply();
  await turn.finish();
  await sql.query("update credentials set max_agents=null,model_limits=$2::jsonb where id=$1", [
    f.account.id,
    JSON.stringify({ "gpt-5.4": 1, "gpt-5.3-codex": 1 }),
  ]);
  await sql.query("update sandboxes set model='gpt-5.3-codex' where id=$1", [next.id]);
  await queue.accept(other.caller, next);
  const before = turn.searches();
  await turn.run();
  expect(other.starts).toHaveLength(1);
  expect(turn.searches()).toBe(before);
  expect(
    (await sql.query("select dispatch_generation::text from account_turn_queue where sandbox_id=$1", [input.id])).rows,
  ).toEqual([{ dispatch_generation: "1" }]);
});

test.each([false, true])("cross-sandbox FIFO respects owner revocation, template=%s", async (template) => {
  await using resources = new AsyncDisposableStack();
  const turn = await onlyOtherWaiting(resources, false, false, null, template);
  const { sql, f, input, other } = turn;
  await persistDrainingAck(f, input, turn.accepted.native_prompt_id);
  await turn.finish();
  await sql.query("delete from members where org_id=$1 and user_id=$2", [f.people.org, f.people.owner]);
  await turn.retry();
  expect(other.starts).toHaveLength(0);
  expect(await turn.receipt()).toMatchObject([{ state: "failed", published: false }]);
});

const holdLock = "for update of s,q nowait";
function withHoldLocks(sql: Sql, lock: (tx: Sql, text: string, params: unknown[]) => Promise<{ rows: unknown[] }>) {
  const wrap = (tx: Sql) => ({
    async query<T>(text: string, params: unknown[] = []) {
      if (text.includes(holdLock)) return (await lock(tx, text, params)) as { rows: T[] };
      return tx.query<T>(text, params);
    },
  });
  return { ...sql, transaction: (work) => sql.transaction!((tx) => work(wrap(tx))) } satisfies Sql;
}

function waiterDispatch(sql: Sql, other: RuntimeFixture, pause?: Parameters<typeof createTurnDispatchJob>[4]) {
  return createTurnDispatchJob(
    sql,
    ENCRYPTION_KEY,
    (actor, prompt, job) => other.send(actor, prompt, job, { fromQueue: true }),
    Date.now,
    pause,
  );
}

test.each(["settled", "contended", "active only", "revoked head"] as const)(
  "cross-sandbox FIFO mixed quota and capacity with %s work",
  async (mode) => {
    await using resources = new AsyncDisposableStack();
    const revoked = mode === "revoked head";
    const turn = await lostRuntimeTurn(resources, "modal", true, false, false, true, revoked);
    const { sql, f, queue, next, other } = turn;
    const template = await configureTemplateTurn(other);
    await template.quota(50);
    await sql.query("update credentials set max_agents=$2,model_limits='{}' where id=$1", [
      f.account.id,
      mode === "active only" ? 1 : 2,
    ]);
    if (mode !== "active only") {
      const newer = await turn.open(true, other.people.owner);
      resources.defer(() => newer.close());
      await queue.accept(newer.caller, newer.input());
      const claim = await template.claim();
      const handler = createTurnDispatchJob(sql, ENCRYPTION_KEY, async (caller, input, job) => {
        const sent = await newer.send(caller, input, job, { fromQueue: true });
        await queue.cancelQueued(caller, input.id);
        return sent;
      });
      const result = await handler.run(claim.job, { ...claim, signal: new AbortController().signal });
      expect(await template.jobs.complete(claim.job, claim.worker, result)).toBeTrue();
      await newer.runner.close();
      await newer.runner.flushOutbox();
      expect(
        (await sql.query("select state,native_prompt_id from account_turn_queue where sandbox_id=$1", [newer.row.id]))
          .rows,
      ).toEqual([{ state: "failed", native_prompt_id: newer.journal.prompts()[0]!.promptId }]);
    }
    if (revoked) await turn.finish();
    await queue.accept(other.caller, next);
    if (revoked || mode === "contended") {
      const claim = await template.claim();
      let lookups = 0;
      const raced = withHoldLocks(sql, async (tx, text, params) => {
        if (++lookups > 1) return tx.query(text, params);
        if (!revoked) throw Object.assign(Error("locked"), { code: "55P03" });
        const revalidated = text.replace(holdLock, `and m.user_id<>$${params.length + 1} ${holdLock}`);
        const result = await tx.query(revalidated, [...params, f.people.owner]);
        await tx.query("delete from members where org_id=$1 and user_id=$2", [f.people.org, f.people.owner]);
        return result;
      });
      const handler = waiterDispatch(raced, other);
      const result = await handler.run(claim.job, { ...claim, signal: new AbortController().signal });
      expect(lookups).toBe(revoked ? 2 : 1);
      expect(await template.jobs.complete(claim.job, claim.worker, result)).toBeTrue();
      if (revoked) {
        expect(other.starts).toHaveLength(1);
        const holds = await sql.query(
          "select owner_id,dispatch_generation is not null as charged from account_turn_queue where account_id=$1 and state='failed' order by sequence",
          [f.account.id],
        );
        expect(holds.rows).toEqual([
          { owner_id: f.people.owner, charged: true },
          { owner_id: other.people.owner, charged: false },
        ]);
        return;
      }
      expect(result.status).toBe("retry");
      await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1", [next.id]);
    }
    const before = turn.searches();
    await turn.run();
    if (mode === "active only") {
      expect(turn.searches() - before).toBe(1);
      expect(await queue.status(other.caller, next.id, next.request_id)).toMatchObject({
        failed: true,
        message: expect.stringContaining("threshold"),
      });
    } else expect(other.starts).toHaveLength(1);
  },
);

async function unreadableHolds(resources: AsyncDisposableStack, stale: RuntimeFixture, count: number) {
  resources.defer(() => stale.close());
  await stale.runner.close();
  await stale.runner.flushOutbox();
  await stale.sql.query(
    `with unreadable as (
       insert into account_turn_queue(sandbox_id,request_id,account_id,owner_id,org_id,actor_epoch,credential_version,
         input_hash,input_enc,conversation_id,model,state,dispatch_generation,failure_reason,native_prompt_id)
       select s.id,gen_random_uuid(),s.credential_id,s.owner_id,s.org_id,e.epoch,s.credential_version,
         repeat('a',64),decode('00','hex'),$2,s.model,'failed',s.lifecycle_generation,$3,s.task_prompt_id
       from sandboxes s join mcp_actor_epochs e on e.org_id=s.org_id and e.user_id=s.owner_id
       cross join generate_series(1,$4::int) where s.id=$1 returning *
     ) insert into runtime_commands(sandbox_id,request_id,epoch,request_enc,result_enc,accepted_prompt_id)
       select sandbox_id,'follow_'||request_id,1,input_enc,decode('00','hex'),native_prompt_id::uuid from unreadable`,
    [stale.row.id, stale.first.conversationId, UNCERTAIN_DISPATCH_MESSAGE, count],
  );
  return stale.row.id;
}

test("cross-sandbox FIFO starts the available middle step despite a held predecessor and low-quota tail", async () => {
  await using resources = new AsyncDisposableStack();
  const seeded = await runtimeDatabase();
  const other = await runtimeFixture(seeded, "modal", "codex", true);
  resources.defer(() => other.close());
  const { sql, account } = other;
  const hold = async () =>
    unreadableHolds(
      resources,
      await runtimeFixture(seeded, "modal", "codex", false, undefined, {
        goldenId: other.row.goldenId,
        providerSandboxId: randomUUID(),
      }),
      1,
    );
  const first = await hold(),
    second = await hold();
  await sql.query("update credentials set max_agents=2 where id=$1", [account.id]);
  const template = await configureTemplateTurn(other, "three");
  await template.quota(50);
  await template.queue.accept(other.caller, other.input());
  const locks: string[] = [];
  const held = withHoldLocks(sql, async (tx, text, params) => {
    const result = await tx.query<{ sandbox_id: string }>(text, params);
    const ids = result.rows.map((row) => row.sandbox_id);
    locks.push(...ids);
    if (ids.includes(first)) throw Object.assign(Error("first predecessor locked"), { code: "55P03" });
    return result;
  });
  const handler = waiterDispatch(held, other);
  for (const epoch of ["1", "2"]) {
    const claim = await template.claim();
    expect(claim.job.lease_epoch).toBe(epoch);
    const result = await handler.run(claim.job, { ...claim, signal: new AbortController().signal });
    expect(await template.jobs.complete(claim.job, claim.worker, result)).toBeTrue();
    if (epoch === "1") {
      expect(locks).toEqual([first]);
      expect(result.status).toBe("retry");
      await sql.query("update jobs set run_after='-infinity' where id=$1", [claim.job.id]);
    }
  }
  expect(locks).toEqual([first, second]);
  expect(other.starts).toHaveLength(1);
  expect((await sql.query(`select ${accountWorkingCountSql("$1")}::int as total`, [account.id])).rows).toEqual([
    { total: 2 },
  ]);
});

test.each(["ordinary", "valid tail", "unreadable only", "late valid head", "ACK replay"] as const)(
  "cross-sandbox FIFO bounds inspection with %s",
  async (mode) => {
    await using resources = new AsyncDisposableStack();
    const replay = mode === "ACK replay";
    const turn = await onlyOtherWaiting(resources, false, false, replay ? null : 1, false, mode === "ordinary");
    const { sql, f, input, other } = turn;
    await persistDrainingAck(f, input, turn.accepted.native_prompt_id);
    await turn.finish();
    await sql.query("update credentials set max_agents=$2 where id=$1", [f.account.id, replay ? 1 : 2]);
    const template = mode === "ordinary" ? undefined : await configureTemplateTurn(other);
    await template?.quota(50);
    if (!replay)
      await unreadableHolds(resources, await turn.open(false), mode === "valid tail" || mode === "ordinary" ? 4 : 1);
    if (mode === "late valid head" || replay) {
      await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [turn.next.id]);
      const claim = await template!.claim();
      expect(claim.job.lease_epoch).toBe("2");
      const signal = new AbortController().signal;
      if (replay) {
        expect(f.caller.userId).not.toBe(other.caller.userId);
        let replays = 0;
        const raced = withHoldLocks(sql, async (tx, text, params) => {
          const authority = createRuntimeEnrolments({ ...tx, transaction: (work) => work(tx) }, ENCRYPTION_KEY);
          const bridge = createRuntimeCommands(authority, ENCRYPTION_KEY);
          await f.deliverDroppedReply((reply) => bridge.complete(f.active.runtimeToken, f.active.epoch, reply));
          replays++;
          const holds = await tx.query(text, params);
          expect(holds.rows).toHaveLength(0);
          return holds;
        });
        const result = await waiterDispatch(raced, other).run(claim.job, { ...claim, signal });
        expect(await template!.jobs.complete(claim.job, claim.worker, result)).toBeTrue();
        expect(replays).toBe(1);
      } else {
        const before = turn.inspections();
        const admitted = await admitClaimedAccountTurn(sql, claim, Date.now, { key: ENCRYPTION_KEY, signal });
        expect(admitted?.entry.request_id).toBe(turn.next.request_id);
        expect(turn.inspections() - before).toBe(2);
      }
      expect(await turn.receipt()).toMatchObject([
        { state: "admitted", published: true, native_prompt_id: turn.accepted.native_prompt_id },
      ]);
      if (replay) expect(other.starts).toHaveLength(1);
      return;
    }
    await sql.query("update account_turn_queue set sequence=default where sandbox_id=$1", [input.id]);
    if (mode === "unreadable only") {
      await sql.query("update runtime_commands set result_enc=request_enc where sandbox_id=$1", [input.id]);
      const before = turn.inspections();
      for (let n = 0; n < 6; n++) {
        await turn.retry();
        if ((await turn.queue.status(other.caller, turn.next.id, turn.next.request_id))?.failed) break;
      }
      expect(await turn.queue.status(other.caller, turn.next.id, turn.next.request_id)).toMatchObject({
        failed: true,
        message: expect.stringContaining("threshold"),
      });
      expect(turn.inspections() - before).toBe(2);
      expect(other.starts).toHaveLength(0);
      expect((await sql.query(`select ${accountWorkingCountSql("$1")}::int as total`, [f.account.id])).rows).toEqual([
        { total: 2 },
      ]);
      return;
    }
    for (let n = 0; n < 4; n++) {
      const before = turn.inspections();
      if (mode === "ordinary" && n < 3) await expectBlockedAdmission(turn);
      else await turn.retry();
      expect(turn.inspections() - before).toBe(1);
      expect(turn.searches()).toBe(n + 2);
      expect(other.starts).toHaveLength(n === 3 ? 1 : 0);
    }
  },
);

test.each(["unused fallback", "lost lease", "abort", "live claim", "budget refusal"] as const)(
  "cross-sandbox FIFO ordered switch with %s",
  async (mode) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, "modal", true, false, true);
    const { sql, f, input, other, next, queue } = turn;
    await turn.expire(false);
    await turn.observe();
    await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
    await turn.run();
    await persistDrainingAck(f, input, turn.accepted.native_prompt_id);
    await turn.finish();
    const unused = mode === "unused fallback";
    const template = await configureTemplateTurn(other, unused ? "subscription" : "api");
    await sql.query("update sandboxes set credential_id=$2,credential_version=1,model=$3 where id=$1", [
      next.id,
      template.subscription,
      template.model,
    ]);
    await queue.accept(other.caller, next);
    if (mode === "budget refusal") {
      await template.quota(50);
      await sql.query("insert into account_api_budgets(account_id,cap_usd,frequency) values ($1,0,'never')", [
        f.account.id,
      ]);
    }
    const claim = await template.claim();
    const abort = new AbortController();
    let lookup = false,
      pauses = 0,
      checks = 0;
    const raced = bunLikeSql(f.db, (statement) => {
      if (unused && statement.includes("for update of s,q nowait"))
        throw Object.assign(Error("fallback locked"), { code: "55P03" });
      if (statement.includes("as can_restore")) {
        expect(checks).toBe(1);
        lookup = true;
        if (mode === "abort") abort.abort();
      }
    });
    const canDispatch = async (tx?: Sql) => {
      if (
        tx &&
        (await tx.query("select 1 from account_turn_queue where sandbox_id=$1 and state='admitted'", [input.id])).rows
          .length
      ) {
        checks++;
        if (lookup && mode === "lost lease") return false;
      }
      return claim.canDispatch(tx);
    };
    const handler = waiterDispatch(raced, other, async () => {
      pauses++;
    });
    await handler.run(claim.job, { ...claim, canDispatch, signal: abort.signal });
    expect(other.starts).toHaveLength(unused ? 1 : 0);
    if (mode === "budget refusal")
      expect(await queue.status(other.caller, next.id, next.request_id)).toMatchObject({
        failed: true,
        message: expect.stringContaining("account API budget"),
      });
    const switching = !unused && mode !== "budget refusal";
    expect(lookup).toBe(switching);
    expect(checks).toBe(switching ? 2 : 0);
    expect(await turn.receipt()).toMatchObject([
      { state: mode === "live claim" ? "admitted" : "failed", published: mode === "live claim" },
    ]);
    expect(pauses).toBe(mode === "live claim" ? 1 : 0);
  },
);

test.each(["settled", "recount", "abort", "template recount"] as const)(
  "cross-sandbox FIFO rolls back settlement on claim loss at %s",
  async (phase) => {
    await using resources = new AsyncDisposableStack();
    const turn = await onlyOtherWaiting(resources, false, false, 2, phase === "template recount");
    const { sql, input, f, next, other } = turn;
    await persistDrainingAck(f, input, turn.accepted.native_prompt_id);
    await turn.finish();
    await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [next.id]);
    const store = createJobsStore(sql, ENCRYPTION_KEY);
    const owner = randomUUID();
    const job = await store.claim("turn_dispatch", owner, 30, 32);
    if (!job) throw Error("Expected a waiting job");
    const slot = randomUUID();
    if (phase !== "settled")
      await sql.query("insert into account_agent_reservations(sandbox_id,account_id,model) values($1,$2,'gpt-5.4')", [
        slot,
        f.account.id,
      ]);
    let lost = false;
    const abort = new AbortController();
    const raced = bunLikeSql(f.db, (statement) => {
      if (phase !== "settled" && statement.includes("as model_limit") && statement.includes("account_work")) {
        lost = true;
        if (phase === "abort") abort.abort();
      }
    });
    const canDispatch = async (tx?: Sql) => {
      if (
        phase === "settled" &&
        tx &&
        (await tx.query("select 1 from account_turn_queue where sandbox_id=$1 and state='admitted'", [input.id])).rows
          .length
      )
        lost = true;
      return (!lost || phase === "abort") && (await store.inspect(job, owner, tx)) === "dispatch";
    };
    await admitClaimedAccountTurn(raced, { job, canDispatch }, Date.now, {
      key: ENCRYPTION_KEY,
      signal: abort.signal,
    });
    expect(lost).toBe(true);
    await sql.query("delete from account_agent_reservations where sandbox_id=$1", [slot]);
    expect(await turn.receipt()).toMatchObject([{ state: "failed", published: false }]);
    await turn.counts(1, 1);
    await sql.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
    await turn.run();
    expect(other.starts).toHaveLength(1);
  },
);

async function ownerStop({ f, queue, sql, input }: Awaited<ReturnType<typeof lostRuntimeTurn>>) {
  const runtimeStopCheckpoint = async () => {
    throw new RuntimeCheckpointRejected();
  };
  await callSharedTool({ ...f.context, accountTurns: queue, runtimeStopCheckpoint }, "stop", { id: input.id });
  const stopped = await sql.query("select status,lifecycle_generation::text as generation from sandboxes where id=$1", [
    input.id,
  ]);
  expect(stopped.rows).toEqual([{ status: "stopping", generation: "2" }]);
}

async function webhookRetry(
  sql: Sql,
  org: string,
  owner: string,
  encryptionKey = ENCRYPTION_KEY,
  event = "turn.finished",
) {
  const endpoint = randomUUID();
  await sql.query(
    "insert into outbound_webhook_endpoints(org_id,url,secret_enc,event_types,id) values($1,'https://receiver.example/events',$2,array[$4::text],$3)",
    [org, await encryptSecret("fixture", encryptionKey), endpoint, event],
  );
  const sent: unknown[] = [];
  const worker = createOutboundWebhooks(sql, encryptionKey, "https://armada.example", {
    now: () => Date.UTC(2099, 1, 1),
    async send(_url, body) {
      sent.push(JSON.parse(body));
      return sent.length === 1 ? 503 : 204;
    },
  });
  const store = createJobsStore(sql, encryptionKey);
  const attempt = async () => {
    const { rows } = await sql.query<{ id: string }>(
      `with due as (
      update outbound_webhook_deliveries set next_attempt_at='2000-01-01' where endpoint_id=$1 returning id
    ) update jobs set run_after='-infinity' where kind='webhook' and id in (select id from due) returning id`,
      [endpoint],
    );
    const job = (await store.claim("webhook", owner, 30, 1))!;
    expect(rows).toEqual([{ id: job.id }]);
    const result = await worker.run(job, { signal: new AbortController().signal, canDispatch: async () => true });
    expect(await store.complete(job, owner, result)).toBeTrue();
    return job.id;
  };
  const cleanup = async () => {
    await sql.query(
      `delete from jobs where kind='webhook' and id in
      (select id from outbound_webhook_deliveries where endpoint_id=$1)`,
      [endpoint],
    );
    await sql.query("delete from outbound_webhook_endpoints where id=$1", [endpoint]);
  };
  return { attempt, sent, cleanup };
}

test("retry leaves an unrelated future webhook untouched", async () => {
  const {
    db,
    people: { org, otherOrg, owner },
  } = await runtimeDatabase();
  const sql = bunLikeSql(db);
  const { attempt, cleanup } = await webhookRetry(sql, org, owner);
  await webhookRetry(sql, otherOrg, owner);
  const delivery = randomUUID();
  const future = "00000000-0000-0000-0000-000000000000";
  await sql.query(
    `insert into outbound_webhook_deliveries(id,endpoint_id,payload,next_attempt_at)
    select case when org_id=$1 then $2::uuid else $3::uuid end,id,'{"type":"turn.finished"}',
      case when org_id=$1 then now() else '2100-01-01' end
    from outbound_webhook_endpoints where org_id in ($1,$4)`,
    [org, delivery, future, otherOrg],
  );
  expect(await attempt()).toBe(delivery);
  expect(await attempt()).toBe(delivery);
  await cleanup();
  expect((await sql.query("select 1 from jobs where id=$1", [delivery])).rows).toHaveLength(0);
  expect(
    (
      await sql.query(
        `select 1 from jobs j join outbound_webhook_deliveries d using(id)
    where j.id=$1 and j.run_after='2100-01-01' and d.next_attempt_at=j.run_after and d.attempts=0`,
        [future],
      )
    ).rows,
  ).toHaveLength(1);
});

test.each([
  ["exhaustion", true],
  ["exhaustion", false],
  ["cancellation", true],
  ["cancellation", false],
] as const)("webhook retry across %s keeps identity, conflict=%s", async (action, conflict) => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "modal", true, false, true);
  const { sql, f, input } = turn;
  const { org, owner } = f.people;
  const { attempt, sent } = await webhookRetry(sql, org, owner);
  await turn.expire(false);
  await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
  if (conflict) await sql.query("update sandboxes set conversation_ids=array['other'] where id=$1", [input.id]);
  await f.deliverDroppedReply();
  await turn.finish();
  expect(await turn.receipt()).toMatchObject([{ state: "dispatching", published: false }]);
  const before = await deliveryIds(sql, org, owner);
  const id = await attempt();
  if (action === "cancellation") {
    await turn.queue.cancelQueued(f.caller, input.id);
    expect(await turn.receipt()).toMatchObject([{ state: "failed", published: false }]);
  } else {
    await turn.run();
    expect(await turn.receipt()).toMatchObject([{ state: conflict ? "failed" : "admitted" }]);
  }
  expect(await attempt()).toBe(id);
  const promptId = conflict ? turn.accepted.native_prompt_id : input.request_id;
  expect(before).toEqual([promptId]);
  expect(await deliveryIds(sql, org, owner)).toEqual(before);
  expect(sent).toMatchObject([
    { id, promptId },
    { id, promptId },
  ]);
  if (action === "cancellation") {
    await turn.observe();
    await ownerStop(turn);
    expect(await deliveryIds(sql, org, owner)).toContain(promptId);
  }
});

test.each([
  { stop: "rebind", ack: "valid" },
  { stop: "exit", ack: "conflicting conversation" },
  { stop: "exit", ack: "missing version" },
  { stop: "exit", ack: "valid" },
  { stop: "owner", ack: "conflicting conversation" },
  { stop: "owner", ack: "missing version" },
  { stop: "owner", ack: "valid" },
] as const)("webhook retry preserves identity after $stop with $ack ACK", async ({ stop, ack }) => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "boat", true, false, true);
  const { sql, f, input, queue } = turn;
  const { org, owner } = f.people;
  const { attempt, sent } = await webhookRetry(sql, org, owner);
  await turn.expire(false);
  await f.deliverDroppedReply(async (reply) => {
    const body = reply.body as { version?: number; result: { conversationId: string } };
    if (ack === "conflicting conversation") body.result.conversationId = "other";
    if (ack === "missing version") delete body.version;
    await f.bridge.complete(f.active.runtimeToken, f.active.epoch, reply);
  });
  await turn.finish();
  const valid = ack === "valid";
  const native = turn.accepted.native_prompt_id;
  const promptId = valid ? input.request_id : native;
  expect(await turn.receipt()).toMatchObject([{ state: "dispatching", native_prompt_id: native, published: false }]);
  expect(await deliveryIds(sql, org, owner)).toEqual([promptId]);
  const id = await attempt();
  if (stop === "rebind") {
    await queue.cancelQueued(f.caller, input.id);
    await turn.observe();
    await ownerStop(turn);
    expect(await runBoatStop(sql, archivedBoat())).toBe("done");
  } else if (stop === "owner") {
    const sandboxes = createSqlData(sql)(f.caller).sandboxes;
    const target = (await sandboxes.get(input.id))!;
    await sandboxes.update(input.id, {
      ownerStop: true,
      status: "stopping",
      stopRequested: true,
      advanceGeneration: true,
      activityToken: randomUUID(),
      expectedGeneration: target.lifecycleGeneration!,
    });
    expect(await runBoatStop(sql, archivedBoat())).toBe("done");
  } else {
    await turn.observe(true);
    await turn.run();
  }
  const reason = {
    rebind: "Queued prompt was cancelled.",
    exit: "Dispatch cancelled by confirmed stop.",
    owner: "Dispatch refused by owner stop.",
  }[stop];
  expect(
    (
      await sql.query("select state,dispatch_generation,failure_reason from account_turn_queue where request_id=$1", [
        input.request_id,
      ])
    ).rows,
  ).toEqual([{ state: "failed", dispatch_generation: null, failure_reason: reason }]);
  if (stop === "rebind") {
    await rotateStoppedAccount(turn);
  }
  expect(await attempt()).toBe(id);
  const listing = await deliveryIds(sql, org, owner);
  expect(await pruneRuntimeCommandsBatch(sql, [input.id], 5000, ENCRYPTION_KEY)).toBeGreaterThan(0);
  expect({ sent, listing, pruned: await deliveryIds(sql, org, owner) }).toMatchObject({
    sent: [
      { id, promptId },
      { id, promptId },
    ],
    listing: [promptId],
    pruned: [promptId],
  });
  expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true, message: reason });
  expect(
    (await sql.query("select native_prompt_id from account_turn_queue where request_id=$1", [input.request_id])).rows,
  ).toEqual([{ native_prompt_id: valid ? native : null }]);
});

async function rotateStoppedAccount({ sql, f, input }: Awaited<ReturnType<typeof lostRuntimeTurn>>) {
  await rotateAccount(sql, f.caller, input.id, f.account.id, f.account.version, ENCRYPTION_KEY);
}

async function rotateAccount(
  sql: Sql,
  caller: Caller,
  id: string,
  credentialId: string,
  version: number,
  encryptionKey: string,
) {
  const binding = { credentialId, credentialVersion: version + 1 };
  await sql.query("update credentials set value_enc=$2 where id=$1", [
    credentialId,
    await encryptSecret("rotated", encryptionKey),
  ]);
  const bind = createSandboxAccountChange(sql, {
    resolve: async () => ({ binding, env: {}, secrets: [], codexAuthJson: true }),
  });
  expect(await bind(caller, { id, credentialId })).toMatchObject({
    ...binding,
    status: "bound",
  });
}

async function admitSuccessor({ sql, f, queue }: Awaited<ReturnType<typeof lostRuntimeTurn>>) {
  const request = f.input("continue");
  const jobs = createJobsStore(sql, ENCRYPTION_KEY);
  const unavailable = async () => {
    throw Error("Admission cannot execute restore.");
  };
  let token: string | undefined;
  let running = false;
  const service = createResumeJob({
    sql,
    key: ENCRYPTION_KEY,
    commands: f.bridge,
    turns: queue,
    provider: unavailable,
    async boat() {
      return {
        host: {
          async get(id: string) {
            return {
              id,
              name: "retained",
              labels: {},
              providerState: running ? "ready" : "archived",
              state: running ? "ready" : "stopped",
              retainedSnapshot: "usable",
              expiresAt: new Date(Date.now() + 86400000),
            };
          },
          async resumeRuntime() {
            running = true;
          },
        } as unknown as ReturnType<typeof import("../src/observed-boat.ts").createObservedBoatProvider>,
        providerAuthority: "fixture",
        async authorize() {},
        async bootstrap(_host, descriptor) {
          token = descriptor.enrolmentToken;
        },
      };
    },
    async prepare() {
      return {
        serverUrl: "https://armada.example",
        artifact: { sha256: "b".repeat(64), bytes: 5 },
        cacheDir: "/tmp/runtime",
        configuration: {},
      };
    },
    prepareMcp: unavailable,
    restoreScopedAccess: unavailable,
  });
  const found = (await createSqlData(sql)(f.caller).sandboxes.get(request.id))!;
  await queue.accept(f.caller, request, { resumeOnly: true });
  const worker = randomUUID();
  const job = (await jobs.claim("turn_dispatch", worker, 30, 1))!;
  const claim: RuntimeTurnClaim = {
    canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
    handoffGeneration: (handoff) => jobs.handoffGeneration(job, worker, handoff),
  };
  expect(await admitClaimedAccountTurn(sql, { job, ...claim })).toHaveProperty("entry");
  await expect(service.wake(f.caller, found, request.request_id, claim)).rejects.toBeInstanceOf(ResumeTurnDeferred);
  expect((await sql.query("select status,stopped_at from sandboxes where id=$1", [request.id])).rows).toEqual([
    { status: "starting", stopped_at: null },
  ]);
  return async () => {
    const resume = (await jobs.claim("resume", worker, 30, 8))!;
    const result = await service.handler.run(resume, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(resume, worker, tx)) === "dispatch",
      handoffGeneration: unavailable,
    });
    expect(await jobs.complete(resume, worker, result)).toBeTrue();
    expect(token).toBeDefined();
    return token!;
  };
}

function orderedCommands(sql: Sql, direction: "asc" | "desc") {
  return {
    transaction: (work) =>
      sql.transaction!((tx) =>
        work({
          query: (statement, params) =>
            tx.query(statement.replace("limit $2", `order by request_id ${direction} limit $2`), params),
        }),
      ),
    query: sql.query,
  } satisfies Sql;
}

test.each(["owner", "rebind"] as const)("retained resume after %s keeps prior delivery identity", async (stop) => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "boat", false, false, true);
  const { sql, f, input, queue } = turn;
  const { org, owner } = f.people;
  const { attempt, sent } = await webhookRetry(sql, org, owner);
  await turn.expire(false);
  await f.deliverDroppedReply();
  await turn.finish();
  const promptId = input.request_id;
  const listing = () => deliveryIds(sql, org, owner);
  expect(await listing()).toEqual([promptId]);
  const id = await attempt();
  if (stop === "rebind") await queue.cancelQueued(f.caller, input.id);
  await turn.observe();
  const checkpoint = await createRuntimeCheckpoint(
    sql,
    ENCRYPTION_KEY,
    f.bridge,
  )(f.caller, { id: input.id, request_id: randomUUID(), runtimeVersion: 1 });
  const sandboxes = createSqlData(sql)(f.caller).sandboxes;
  const target = (await sandboxes.get(input.id))!;
  await sandboxes.update(input.id, {
    ownerStop: true,
    status: "stopping",
    stopRequested: true,
    advanceGeneration: true,
    activityToken: randomUUID(),
    expectedGeneration: target.lifecycleGeneration!,
    retainedRuntimeStop: checkpoint.requestId,
  });
  expect(await runBoatStop(sql, archivedBoat())).toBe("done");
  await turn.run();
  if (stop === "rebind") await rotateStoppedAccount(turn);
  expect(await listing()).toEqual([promptId]);
  const restoreTicket = await admitSuccessor(turn);
  expect(await attempt()).toBe(id);
  const admitted = await listing();
  const restore = {
    epoch: checkpoint.runtime.epoch,
    watermark: checkpoint.checkpoint.watermark,
    conversationId: f.first.conversationId!,
  };
  const ticket = await restoreTicket();
  expect(await listing()).toEqual([promptId]);
  const next = await f.reboot(restore, true, ticket);
  expect(next.epoch).not.toBe(restore.epoch);
  const enrolled = await listing();
  if (stop === "owner") {
    await sql.query(
      `insert into runtime_commands(sandbox_id,request_id,epoch,request_enc)
       select sandbox_id,$2,$3,request_enc from runtime_commands where sandbox_id=$1 and request_id=$4`,
      [input.id, `docker_prompt_${input.request_id}`, next.epoch, `follow_${input.request_id}`],
    );
    expect(await listing()).toEqual([promptId]);
    expect(await pruneRuntimeCommandsBatch(orderedCommands(sql, "desc"), [input.id], 1, ENCRYPTION_KEY)).toBe(1);
    expect(await listing()).toEqual([promptId]);
  }
  expect(await pruneRuntimeCommandsBatch(sql, [input.id], 5000, ENCRYPTION_KEY)).toBeGreaterThan(0);
  expect({ sent, admitted, enrolled, pruned: await listing() }).toMatchObject({
    sent: [
      { id, promptId },
      { id, promptId },
    ],
    admitted: [promptId],
    enrolled: [promptId],
    pruned: [promptId],
  });
  expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true });
});

async function drainingWriter(resources: AsyncDisposableStack, initial: boolean) {
  const turn = await lostRuntimeTurn(resources, "modal", initial, false, true);
  const { sql, f, queue, input } = turn;
  await turn.expire(false);
  await turn.observe();
  await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
  await turn.run();
  const successor = f.input("second");
  await queue.accept(f.caller, successor);
  const native = turn.accepted.native_prompt_id;
  const conversationId = initial ? `first_${input.request_id}` : f.first.conversationId;
  await persistDrainingAck(f, input, native);
  expect(await turn.receipt()).toMatchObject([
    { state: "failed", published: false, native_prompt_id: native, accepted_prompt_id: native },
  ]);
  return { turn, successor, native, conversationId };
}

test("delivery and status reject a changed live credential version", async () => {
  await using resources = new AsyncDisposableStack();
  const { turn, native } = await drainingWriter(resources, true);
  const { sql, f, input, queue } = turn;
  const { org, owner } = f.people;
  await webhookRetry(sql, org, owner);
  await turn.finish();
  expect(await deliveryIds(sql, org, owner)).toEqual([input.request_id]);
  await sql.query("update account_turn_queue set credential_version=credential_version+1 where request_id=$1", [
    input.request_id,
  ]);
  expect(await deliveryIds(sql, org, owner)).toEqual([native]);
  expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true });
});

test.each([
  "status",
  "logs",
  "delivery",
  "exit",
  "owner stop",
  "replacement epoch",
  "retention conflict",
  "retention missing reply",
  "retention match",
  "retention stale first",
  "retention stale last",
  "retention ambiguous first",
  "retention ambiguous last",
])("draining receipt preserves identity across %s", async (surface) => {
  await using resources = new AsyncDisposableStack();
  const { turn, native } = await drainingWriter(resources, true);
  const { sql, f, input } = turn;
  const { org, owner } = f.people;
  await sql.query(
    "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
    [org, new Uint8Array([1])],
  );
  await turn.finish();
  if (
    surface === "exit" ||
    surface === "owner stop" ||
    surface === "replacement epoch" ||
    surface.startsWith("retention")
  ) {
    const identity = async () => {
      expect(await turn.queue.status(f.caller, input.id, input.request_id)).toEqual({ nativePromptId: native });
      expect(await turn.queue.publicPromptIds(f.caller, input.id, [native])).toEqual(
        new Map([[native, input.request_id]]),
      );
      expect(await deliveryIds(sql, org, owner)).toContain(input.request_id);
    };
    await identity();
    if (surface === "owner stop") {
      await ownerStop(turn);
      await identity();
      return;
    }
    await turn.observe(true);
    const cleared = await sql.query("select dispatch_generation,state from account_turn_queue where request_id=$1", [
      input.request_id,
    ]);
    expect(cleared.rows).toEqual([{ dispatch_generation: null, state: "failed" }]);
    await identity();
    if (surface === "replacement epoch") {
      await sql.query("update runtime_enrolments set epoch=epoch+1 where sandbox_id=$1", [input.id]);
      expect(await turn.queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true });
      expect(await turn.queue.publicPromptIds(f.caller, input.id, [native])).toEqual(new Map());
      expect(await deliveryIds(sql, org, owner)).toContain(native);
    }
    if (surface.startsWith("retention")) {
      if (surface.endsWith("first") || surface.endsWith("last")) {
        const stale = surface.includes("stale");
        await sql.query(
          `insert into runtime_commands(sandbox_id,request_id,epoch,request_enc)
           select sandbox_id,$2,epoch+$3::int,request_enc from runtime_commands where sandbox_id=$1 and request_id=$4`,
          [input.id, `docker_prompt_${input.request_id}`, stale ? 1 : 0, `follow_${input.request_id}`],
        );
        const direction = surface.endsWith("first") ? "asc" : "desc";
        const delivery = () =>
          sql.query("select id from outbound_webhook_deliveries where payload->>'promptId'=$1", [native]);
        const ids = (await delivery()).rows;
        expect(ids).toHaveLength(1);
        const expected = [stale ? input.request_id : native];
        expect(await deliveryIds(sql, org, owner)).toEqual(expected);
        for (let batch = 0; batch < 2; batch++) {
          const ordered = orderedCommands(sql, direction);
          expect(await pruneRuntimeCommandsBatch(ordered, [input.id], 1, ENCRYPTION_KEY)).toBe(1);
          expect((await delivery()).rows).toEqual(ids);
          expect(await deliveryIds(sql, org, owner)).toEqual(expected);
        }
        return;
      }
      const conflict = surface !== "retention match";
      if (surface === "retention missing reply")
        await sql.query("update runtime_commands set result_enc=null where sandbox_id=$1 and request_id=$2", [
          input.id,
          `follow_${input.request_id}`,
        ]);
      else if (conflict)
        await sql.query("update sandboxes set conversation_ids=array['other'] where id=$1", [input.id]);
      const delivery = await sql.query(
        "update outbound_webhook_deliveries set delivered_at=now() where payload->>'promptId'=$1 returning id",
        [native],
      );
      expect(delivery.rows).toHaveLength(1);
      const before = await deliveryIds(sql, org, owner);
      expect(before).toContain(conflict ? native : input.request_id);
      const day = 86400000;
      const now = new Date(Date.now() + 4 * day);
      if (conflict) {
        const interrupted = bunLikeSql(f.db, (statement) => {
          if (statement.includes("set native_prompt_id=null")) throw Error("alias cleanup interrupted");
        });
        await expect(
          pruneExpiredSandboxHistory(interrupted, new Date(now.getTime() - 3 * day), {
            now,
            encryptionKey: ENCRYPTION_KEY,
          }),
        ).rejects.toThrow("alias cleanup interrupted");
        expect(await deliveryIds(sql, org, owner)).toEqual(before);
        expect(await turn.receipt()).toMatchObject([{ native_prompt_id: native, accepted_prompt_id: native }]);
      }
      const store = createJobsStore(sql, ENCRYPTION_KEY);
      await seedRetentionMaintenance(store);
      const job = (await store.claim("maintenance", owner, 30, 1))!;
      const sweep = async (encryptionKey?: string) => {
        const reports: string[] = [];
        await retentionMaintenanceJob(
          sql,
          undefined,
          () => {},
          () => now,
          { encryptionKey, report: (line) => reports.push(line) },
        ).run(job);
        return JSON.parse(reports[0]!);
      };
      if (!conflict) {
        for (const unavailable of [undefined, key]) {
          expect(await sweep(unavailable)).toMatchObject({ failures: 1, history: null });
          expect(await turn.receipt()).toMatchObject([{ native_prompt_id: native, accepted_prompt_id: native }]);
          expect(await deliveryIds(sql, org, owner)).toEqual(before);
        }
      }
      const { history: result } = await sweep(ENCRYPTION_KEY);
      expect(result.candidates).toBe(1);
      expect(
        (await sql.query("select id from outbound_webhook_deliveries where payload->>'promptId'=$1", [native])).rows,
      ).toEqual(delivery.rows);
      expect(await deliveryIds(sql, org, owner)).toEqual(before);
      expect(result.sandboxesMarkedPruned).toBe(1);
      expect((await sql.query("select request_id from runtime_commands where sandbox_id=$1", [input.id])).rows).toEqual(
        [],
      );
    }
    return;
  }
  let published = false;
  let reads = 0;
  const racing: Sql = {
    async query<T>(query: string, values?: unknown[]) {
      reads++;
      const result = await sql.query<T>(query, values);
      if (!published && query.includes("account_turn_queue")) {
        published = true;
        await f.deliverDroppedReply();
      }
      return result;
    },
  };
  const queue = createAccountTurnQueue(racing, ENCRYPTION_KEY);
  if (surface === "status")
    expect(await queue.status(f.caller, input.id, input.request_id)).toEqual({ nativePromptId: native });
  else if (surface === "logs")
    expect(await queue.publicPromptIds(f.caller, input.id, [native])).toEqual(new Map([[native, input.request_id]]));
  else expect(await deliveryIds(racing, org, owner)).toContain(input.request_id);
  expect(published).toBe(true);
  expect(reads).toBe(surface === "delivery" ? 2 : 1);
  expect(await turn.receipt()).toMatchObject([{ state: "admitted", published: true }]);
  expect(await deliveryIds(sql, org, owner)).toContain(input.request_id);
});

test.each([true, false])("draining writer leaves a durable ACK, initial=%s", async (initial) => {
  await using resources = new AsyncDisposableStack();
  const { turn, successor, native, conversationId } = await drainingWriter(resources, initial);
  const { sql, f, queue, input } = turn;
  if (initial) {
    const store = createJobsStore(sql, ENCRYPTION_KEY);
    const owner = randomUUID();
    const job = await store.claim("turn_dispatch", owner, 30, 32);
    if (!job) throw Error("Expected a successor claim");
    let lost = false;
    const canDispatch = async (tx?: Sql) => {
      const query = "select 1 from account_turn_queue where request_id=$1 and state='admitted'";
      if (tx && (await tx.query(query, [input.request_id])).rows.length) {
        lost = true;
        return false;
      }
      return (await store.inspect(job, owner, tx)) === "dispatch";
    };
    await admitClaimedAccountTurn(sql, { job, canDispatch }, Date.now, {
      key: ENCRYPTION_KEY,
      signal: new AbortController().signal,
    });
    expect(lost).toBe(true);
    expect(await turn.receipt()).toMatchObject([{ state: "failed", published: false }]);
    expect((await sql.query("select conversation_ids from sandboxes where id=$1", [input.id])).rows).toEqual([
      { conversation_ids: [] },
    ]);
    await sql.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
  }
  await turn.run();
  expect(await queue.accept(f.caller, input)).toMatchObject({ promptId: native, conversationId });
  expect(await turn.receipt()).toMatchObject([{ state: "admitted", published: true, task_prompt_id: null }]);
  await turn.counts(1);
  expect(f.starts).toHaveLength(initial ? 1 : 2);
  await turn.blocked();
  await turn.finish();
  await turn.counts(0);
  await f.deliverDroppedReply();
  await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [input.id]);
  await turn.run();
  expect(f.journal.prompts().filter((p) => p.request.text === successor.prompt)).toMatchObject([{ conversationId }]);
  expect(await queue.accept(f.caller, input)).toMatchObject({ promptId: native, conversationId });
  expect(await queue.publicPromptIds(f.caller, input.id, [native])).toEqual(new Map([[native, input.request_id]]));
  expect(turn.calls()).toBe(2);
});

test.each(["modal", "boat"] as const)(
  "cancelled %s first command retains its conversation and delivery",
  async (provider) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, provider, true, false, true);
    const { f, sql, queue, input } = turn;
    const { owner, org } = f.people;
    await turn.expire(false);
    await turn.observe();
    await failedStop(f, queue);
    await turn.run();
    await sql.query(
      "insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)",
      [org, new Uint8Array([1])],
    );
    const successor = f.input("second");
    await queue.accept(f.caller, successor);
    if (provider === "modal") await f.deliverDroppedReply();
    await turn.run();
    await turn.blocked();
    expect(f.starts).toHaveLength(1);
    await turn.finish();
    if (provider === "boat") {
      await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [input.id]);
      await turn.run();
      await turn.blocked();
      expect(f.starts).toHaveLength(1);
      await f.deliverDroppedReply();
    }
    const logIds = () => queue.publicPromptIds(f.caller, input.id, [turn.accepted.native_prompt_id]);
    const before = await logIds();
    const identities = async () => {
      expect(await logIds()).toEqual(before);
      expect(await deliveryIds(sql, org, owner)).toContain(input.request_id);
      expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({
        failed: true,
        requestId: input.request_id,
      });
    };
    await identities();
    await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [input.id]);
    await turn.run();
    expect(f.starts).toHaveLength(2);
    await expect(queue.accept(f.caller, input)).rejects.toThrow("cancelled");
    expect(f.journal.prompts().map((p) => p.conversationId)).toEqual(Array(2).fill(`first_${input.request_id}`));
    await identities();
    await turn.observe(true);
    expect(
      (await sql.query("select stopped_at is not null as exited from sandboxes where id=$1", [input.id])).rows,
    ).toEqual([{ exited: true }]);
    await identities();
  },
);

test.each(["modal", "boat"] as const)(
  "failed %s stop admission after publication permits FIFO after idle",
  async (provider) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, provider, true, false, false, true);
    const { sql, f, queue, input, other, next } = turn;
    await sql.query("update credentials set max_agents=2,model_limits='{}' where id=$1", [f.account.id]);
    const successor = f.input("successor");
    await queue.accept(f.caller, successor);
    await turn.run();
    expect(f.starts).toHaveLength(1);
    await turn.finish();
    expect(
      (
        await sql.query(
          `select s.status,s.stop_requested_at,s.activity_lease_id,t.settled
    from sandboxes s join runtime_idle_turns t on t.sandbox_id=s.id where s.id=$1 and t.prompt_id=$2`,
          [input.id, turn.accepted.native_prompt_id],
        )
      ).rows,
    ).toEqual([{ status: "ready", stop_requested_at: null, activity_lease_id: null, settled: true }]);
    await queue.accept(other.caller, next);
    await turn.run();
    expect(other.starts).toHaveLength(0);
    for (const id of [input.id, next.id]) {
      await sql.query("update jobs set run_after='-infinity' where sandbox_id=$1 and state='queued'", [id]);
      await turn.run();
    }
    expect([f.starts.length, other.starts.length]).toEqual([2, 1]);
    await expect(queue.accept(f.caller, input)).rejects.toThrow("cancelled");
    expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({
      failed: true,
      message: "Queued prompt was cancelled.",
    });
  },
);

test.each([true, false])(
  "a late first ACK cannot claim a different conversation, before exhaustion=%s",
  async (before) => {
    await using resources = new AsyncDisposableStack();
    const turn = await lostRuntimeTurn(resources, "modal", true, false, true);
    const { sql, f, queue, input } = turn;
    await turn.expire(false);
    await sql.query("update jobs set attempts=8 where sandbox_id=$1 and kind='turn_dispatch'", [input.id]);
    await sql.query("update sandboxes set conversation_ids=array['other'] where id=$1", [input.id]);
    if (before) await f.deliverDroppedReply();
    await turn.run();
    if (!before) await f.deliverDroppedReply();
    await expect(queue.accept(f.caller, input)).rejects.toThrow("uncertain");
    expect(await queue.publicPromptIds(f.caller, input.id, [turn.accepted.native_prompt_id])).toEqual(new Map());
    expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true });
    expect(
      (await sql.query("select conversation_ids,task_prompt_id from sandboxes where id=$1", [input.id])).rows,
    ).toEqual([{ conversation_ids: ["other"], task_prompt_id: null }]);
    await turn.blocked();
    await turn.finish();
    await turn.observe(true);
    expect(await queue.publicPromptIds(f.caller, input.id, [turn.accepted.native_prompt_id])).toEqual(new Map());
    expect(await queue.status(f.caller, input.id, input.request_id)).toMatchObject({ failed: true });
  },
);

test.each([
  { provider: "modal", exclusiveNativeAuth: false, atCompletion: true, cancelled: true },
  { provider: "modal", exclusiveNativeAuth: false, atCompletion: false },
  { provider: "boat", exclusiveNativeAuth: false, atCompletion: true },
  { provider: "modal", exclusiveNativeAuth: true, atCompletion: true },
  { provider: "boat", exclusiveNativeAuth: true, atCompletion: false },
] as const)(
  "$provider exhausted busy refusal, exclusive=$exclusiveNativeAuth, at completion=$atCompletion",
  async (scenario) => {
    const { provider, exclusiveNativeAuth, atCompletion } = scenario;
    const seeded = await runtimeDatabase();
    const goldenId = await runtimeFixtureGolden(seeded.db, seeded.people, provider);
    const providerSandboxId = randomUUID();
    const f = await runtimeFixture(seeded, provider, "codex", true, undefined, {
      goldenId,
      providerSandboxId,
      exclusiveNativeAuth,
    });
    await using resources = new AsyncDisposableStack();
    resources.defer(() => f.close());
    const hold = Promise.withResolvers<"finished">();
    resources.defer(() => hold.resolve("finished"));
    f.hold(hold.promise);
    const { sql } = f;
    const input = f.input();
    const { id, request_id } = input;
    await f.agent.prompt({
      sandboxId: providerSandboxId,
      harness: "codex",
      text: "racing prompt",
      conversationId: exclusiveNativeAuth ? randomUUID() : `first_${request_id}`,
    });
    const queue = createAccountTurnQueue(sql, ENCRYPTION_KEY);
    await queue.accept(f.caller, input);
    await sql.query("update jobs set attempts=7 where sandbox_id=$1 and kind='turn_dispatch'", [id]);
    const store = createJobsStore(sql, ENCRYPTION_KEY);
    const execute = createTurnExecutor(createSqlData(sql), { runtimeSend: f.send });
    const outcomes: unknown[] = [];
    let sends = 0;
    const runner = createJobsRunner(
      {
        ...store,
        async complete(job, owner, result) {
          if (atCompletion && job.attempts === 9) await f.deliverDroppedReply();
          return store.complete(job, owner, result);
        },
      },
      {
        turn_dispatch: createTurnDispatchJob(sql, ENCRYPTION_KEY, async (caller, turn, claim) => {
          sends++;
          try {
            return await execute(caller, turn, claim);
          } finally {
            if (sends === 1) await sql.query("update jobs set lease_until='-infinity' where sandbox_id=$1", [id]);
          }
        }),
      },
      undefined,
      undefined,
      (line) => {
        const record = JSON.parse(line);
        if (record.event === "job_committed") outcomes.push(record);
      },
    );
    const run = async () => {
      expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
      await runner.drain();
    };
    if (atCompletion) f.dropReplyOnce("prompt");
    await run();
    if ("cancelled" in scenario) {
      await sql.query(
        "update sandboxes set activity_lease_id=null,activity_until=null where id=$1 and activity_lease_id=$2",
        [id, request_id],
      );
      await failedStop(f, queue);
      await f.deliverDroppedReply();
      await run();
      const idle = Promise.withResolvers<void>();
      f.journal.onAppend = () => idle.resolve();
      hold.resolve("finished");
      await idle.promise;
      f.journal.onAppend = undefined;
      await f.runner.flushOutbox();
      const successor = f.input("after busy");
      await queue.accept(f.caller, successor);
      await run();
      expect(sends).toBe(2);
      expect(f.starts).toHaveLength(2);
      expect(await queue.status(f.caller, id, request_id)).toMatchObject({
        failed: true,
        message: "Queued prompt was cancelled.",
      });
      return;
    }
    await sql.query("update account_turn_queue set dispatch_until='-infinity' where sandbox_id=$1", [id]);
    await run();
    expect(sends).toBe(1);
    expect(outcomes).toMatchObject([{ outcome: "done", turnOutcome: "denied" }]);
    expect(
      (
        await sql.query(
          `select j.state as job,q.state,q.failure_reason,q.dispatch_generation,s.activity_lease_id,
    ${accountWorkingCountSql("q.account_id")}::int as working from account_turn_queue q join jobs j using(sandbox_id)
    join sandboxes s on s.id=q.sandbox_id where q.sandbox_id=$1 and j.kind='turn_dispatch'`,
          [id],
        )
      ).rows,
    ).toEqual([
      {
        job: "done",
        state: "failed",
        failure_reason: expect.stringContaining("busy"),
        dispatch_generation: null,
        activity_lease_id: null,
        working: 0,
      },
    ]);
    await expect(queue.accept(f.caller, input)).rejects.toMatchObject({ code: "conflict" });
  },
);

test("a terminal event before runtime acknowledgement cannot reopen capacity during takeover", async () => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "modal", true, true);
  const { sql, f, accepted, input } = turn;
  expect(
    (
      await sql.query("select settled from runtime_idle_turns where sandbox_id=$1 and prompt_id=$2", [
        f.row.id,
        accepted.native_prompt_id,
      ])
    ).rows,
  ).toEqual([{ settled: true }]);
  await turn.expire(true);
  await turn.observe();
  await turn.run();
  expect(await turn.receipt()).toEqual([{ ...accepted, state: "admitted", published: true }]);
  expect(turn.calls()).toBe(1);
  await turn.counts(0);
  const requestId = `follow_${input.request_id}`;
  for (const promptId of [accepted.native_prompt_id, randomUUID()]) {
    await f.bridge.complete(f.active.runtimeToken, f.active.epoch, {
      epoch: f.active.epoch,
      requestId,
      status: 200,
      body: {
        version: 1,
        requestId,
        result: { promptId, conversationId: f.journal.prompts()[0]!.conversationId, status: "running" },
      },
    });
    expect(await turn.receipt()).toEqual([{ ...accepted, state: "admitted", published: true }]);
    await turn.counts(0);
  }
  const followup = f.input("continue after idle");
  await turn.queue.accept(f.caller, followup);
  await turn.run();
  expect(f.starts).toHaveLength(2);
  expect(f.journal.prompts().map((p) => p.conversationId)).toEqual(Array(2).fill(`first_${input.request_id}`));
  await turn.counts(0);
});

test("confirmed physical exit releases an unpublished turn and its old generation stays free", async () => {
  await using resources = new AsyncDisposableStack();
  const turn = await lostRuntimeTurn(resources, "modal", false);
  const { sql, f, accepted } = turn;
  await turn.expire(true);
  await turn.observe();
  await turn.run();
  await turn.counts(1);
  await turn.observe(true);
  await turn.counts(0);
  expect(
    (await sql.query("select stopped_at is not null as exited from sandboxes where id=$1", [f.row.id])).rows,
  ).toEqual([{ exited: true }]);
  await sql.query(
    "update sandboxes set status='ready',status_reason=null,stopped_at=null,lifecycle_generation=lifecycle_generation+1 where id=$1",
    [f.row.id],
  );
  await turn.counts(0);
  expect(await turn.receipt()).toEqual([{ ...accepted, state: "admitted", published: true }]);
  expect(turn.calls()).toBe(1);
});

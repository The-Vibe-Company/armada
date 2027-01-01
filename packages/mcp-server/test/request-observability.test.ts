import { describe, expect, jest, spyOn, test } from "bun:test";
import { ProviderError, type Sql } from "@armada/core";
import { createSqlVaultStore, decryptSecret } from "@armada/core/server";
import { carryPausedTurns } from "../src/account-template-pause.ts";
import { createTurnDispatchJob } from "../src/account-turn-dispatch.ts";
import { accountTurnInputDigest, createAccountTurnQueue } from "../src/account-turn-queue.ts";
import type { Caller } from "../src/caller.ts";
import { handleControlRequest } from "../src/control.ts";
import { registeredControlRoutes } from "../src/control-routes.ts";
import { callRestSend } from "../src/control-tool-routes.ts";
import { createSqlData } from "../src/data.ts";
import { createHandler, providerRegistry } from "../src/http.ts";
import { createJobsRunner, type Job } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { enqueueDurableActorWebhook } from "../src/outbound-webhooks.ts";
import { continueRequest, observeProvider, observeProviderCall, observeRequest } from "../src/request-observability.ts";
import { type ControlRoutes, defineRoutes, registerRoutes } from "../src/routes.ts";
import { createRuntimeEnrolments, runtimeTransaction, scopedRuntimeSql } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { captureFinalOutputs } from "../src/sandbox-outputs.ts";
import { controlMountModule } from "../src/server-mounts.ts";
import { registerServer } from "../src/server-registration.ts";
import type { ServerServices } from "../src/server-services.ts";
import { sqlOver } from "../src/sql.ts";
import { ResumeTurnDeferred } from "../src/tool-error.ts";
import { shareTransactionLogs } from "../src/wake-bus.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, harness, PUBLIC_URL } from "./support.ts";

test.each([
  ["HTTP request", (work: () => Promise<Response>) => observeRequest(work)],
  ["resumed request", (work: () => Promise<Response>) => continueRequest(crypto.randomUUID(), work)],
] as const)("%s logs provider success at info and refusal at warn", async (_context, run) => {
  const sinks = {
    info: spyOn(console, "info"),
    warn: spyOn(console, "warn"),
    error: spyOn(console, "error"),
  };
  try {
    await run(async () => {
      await observeProviderCall("modal", "get", async () => true);
      await observeProviderCall(
        "docker",
        "stop",
        async () => false,
        (accepted) => accepted,
      );
      return new Response();
    });
    const expected = { info: ["ok"], warn: ["error"], error: [] };
    for (const level of ["info", "warn", "error"] as const) {
      const outcomes = sinks[level].mock.calls
        .map(([line]) => JSON.parse(line))
        .filter((record) => record.event === "provider_call")
        .map((record) => record.outcome);
      expect(outcomes).toEqual(expected[level]);
    }
  } finally {
    for (const sink of Object.values(sinks)) sink.mockRestore();
  }
});

const localRoutes = registerRoutes([
  defineRoutes("local", {
    "probe/{id}": {
      pattern: /^probe\/[^/]+$/,
      methods: ["DELETE"],
      respond: () => new Response("removed", { status: 202 }),
    },
    "probe/exact": {
      methods: ["POST"],
      respond: () => new Response("created", { status: 201, headers: { location: "/result" } }),
    },
    nested: {
      methods: ["GET"],
      earlyRespond: async (_, __, dispatch) =>
        (await dispatch(new Request("https://example.test/api/v1/probe/exact", { method: "POST" })))!,
    },
    failure: {
      methods: ["GET"],
      respond: () => {
        throw new TypeError("private-failure");
      },
    },
  }),
]);

function mountedHandler(log: (line: string) => void, table: ControlRoutes = localRoutes) {
  const server = registerServer(table, [controlMountModule]);
  const now = () => new Date("2026-11-17T12:00:00Z");
  const services = { control: { now }, options: {}, handlerOptions: { log, now } } as unknown as ServerServices;
  const routes = server.assembleServer(services).mounts(() => {});
  return createHandler({ ...services.handlerOptions, routes });
}

function throwingSink(lines: string[]) {
  return (line: string) => {
    lines.push(line);
    throw new Error("sink unavailable");
  };
}

test("a throwing HTTP sink preserves the public response, headers and timing", async () => {
  const lines: string[] = [];
  const handle = mountedHandler(throwingSink(lines));
  jest.useFakeTimers();
  try {
    const response = await handle(new Request("https://example.test/api/v1/probe/exact", { method: "POST" }));
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("created");
    expect(response.headers.get("location")).toBe("/result");
    expect(response.headers.get("server-timing")).toContain("total;dur=0.00");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { event: "http_request", requestId: response.headers.get("x-request-id"), status: 201, durationMs: 0 },
    ]);
  } finally {
    jest.useRealTimers();
  }
});

test("throwing diagnostic and HTTP sinks preserve the public handler error", async () => {
  const lines: string[] = [];
  const response = await mountedHandler(throwingSink(lines))(new Request("https://example.test/api/v1/failure"));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "internal" });
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "operator_failure", requestId, phase: "http.handler", errorClass: "TypeError" },
    { event: "http_request", requestId, operation: "failure", method: "GET", status: 500, errorClass: "TypeError" },
  ]);
  expect(lines.join("")).not.toContain("private-failure");
});

test.each([true, false])("a throwing provider sink preserves a returned verdict of %s", async (accepted) => {
  const lines: string[] = [];
  const result = { accepted };
  const requestId = crypto.randomUUID();
  const reply = await continueRequest(
    requestId,
    () =>
      observeProviderCall(
        "docker",
        "stop",
        async () => result,
        (value) => value.accepted,
      ),
    throwingSink(lines),
  );
  expect(reply).toBe(result);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "provider_call", requestId, outcome: accepted ? "ok" : "error" },
  ]);
});

test("a replayable send skips provider diagnostics only for the typed resume handoff", async () => {
  const lines: string[] = [];
  const requestId = crypto.randomUUID();
  const send = (error: Error) =>
    continueRequest(
      requestId,
      () =>
        observeProviderCall(
          "docker",
          "send",
          async () => {
            throw error;
          },
          undefined,
          { replayable: true },
        ),
      throwingSink(lines),
    );
  const deferred = new ResumeTurnDeferred("private-detail");
  await expect(send(deferred)).rejects.toBe(deferred);
  expect(lines).toEqual([]);

  const failure = new ProviderError({
    provider: "docker",
    code: "unavailable",
    message: deferred.message,
    retryable: true,
  });
  await expect(send(failure)).rejects.toBe(failure);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "operator_failure", requestId, phase: "send", errorClass: "ProviderError" },
    { event: "provider_call", requestId, provider: "docker", operation: "send", outcome: "error" },
  ]);
  expect(lines.join("")).not.toContain(deferred.message);
});

test("a throwing provider sink preserves the original adapter exception", async () => {
  const lines: string[] = [];
  const failure = new RangeError("private-detail");
  const adapter = observeProvider("modal", {
    async get() {
      throw failure;
    },
  });
  const requestId = crypto.randomUUID();
  await expect(continueRequest(requestId, () => adapter.get(), throwingSink(lines))).rejects.toBe(failure);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { event: "operator_failure", requestId, phase: "get", errorClass: "RangeError" },
    { event: "provider_call", requestId, operation: "get", outcome: "error" },
  ]);
  expect(lines.join("")).not.toContain("private-detail");
});

test.each([
  ["probe/exact", "POST", "probe/exact", 201, localRoutes],
  ["probe/private-id", "DELETE", "probe/{id}", 202, localRoutes],
  ["nested", "GET", "nested", 201, localRoutes],
  ["token/whoami", "GET", "unknown", 405, localRoutes],
  ["private-route", "PROPFIND", "unknown", 405, localRoutes],
  ["token/whoami", "POST", "token/whoami", 401, registeredControlRoutes],
  ["sandboxes/deadbeef", "DELETE", "sandboxes/{id}", 401, registeredControlRoutes],
] as const)(
  "logs the outer mounted operation for %s (%s) without request data",
  async (route, method, operation, status, table) => {
    const lines: string[] = [];
    const handle = mountedHandler((line) => lines.push(line), table);
    const response = await handle(
      new Request(`https://example.test/api/v1/${route}?key=private-query`, {
        method,
        ...(method === "POST" ? { body: JSON.stringify({ id: "private-body" }) } : {}),
      }),
    );
    expect(response.status).toBe(status);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "http_request",
        method: method === "PROPFIND" ? "unknown" : method,
        operation,
        status,
        requestId: response.headers.get("x-request-id"),
        durationMs: expect.any(Number),
      },
    ]);
    expect(lines.join("")).not.toContain("private-");
  },
);

test.each([
  ["HEAD", "a".repeat(64)],
  ["GET", "a".repeat(63)],
  ["GET", `${"a".repeat(64)}/extra`],
  ["GET", "g".repeat(64)],
] as const)("does not log a digest for %s of %s", async (method, value) => {
  const lines: string[] = [];
  const request = new Request(`https://example.test/api/runtime/artifacts/${value}`, { method });
  await observeRequest(
    () => new Response(),
    (line) => lines.push(line),
    request,
  );
  expect(JSON.parse(lines[0]!)).not.toHaveProperty("artifactDigest");
  expect(lines[0]).not.toContain(value);
});

describe("accepted operation correlation", () => {
  const database = rowOnlyDatabase();

  async function turnFixture(docker = false) {
    const { db, people, sharedGoldenId, openaiCredentialId } = await database();
    const sql = bunLikeSql(db);
    const id = crypto.randomUUID();
    if (docker) {
      const host = crypto.randomUUID();
      const installation = crypto.randomUUID();
      const digest = "0".repeat(64);
      await db.query(
        "insert into docker_hosts(id,org_id,owner_id,name,installation_id,hash,daemon_protocol,registration_expires_at) values($1,$2,$3,'host',$4,$5,1,now())",
        [host, people.org, people.owner, installation, digest],
      );
      await db.query(
        `insert into sandboxes(id,org_id,owner_id,provider_sandbox_id,provider,harness,status,boat_runtime,
          docker_host_id,docker_installation_id,docker_generation,docker_image,credential_id,credential_version,lifecycle_generation,expires_at)
         values($1,$2,$3,$4,'docker','codex','ready',false,$5,$6,$6,$7,$8,1,7,'infinity')`,
        [
          id,
          people.org,
          people.owner,
          `armada-${installation}-${host}-${id}-${installation}`,
          host,
          installation,
          `sha256:${digest}`,
          openaiCredentialId,
        ],
      );
    } else
      await db.query(
        `insert into sandboxes (id, boat_id, golden_id, org_id, owner_id, harness, status, lifecycle_generation,
         expires_at, boat_runtime, credential_id, credential_version)
       values ($1,$1::uuid::text,$2,$3,$4,'codex','ready',7,'infinity',true,$5,1)`,
        [id, sharedGoldenId, people.org, people.owner, openaiCredentialId],
      );
    const caller: Caller = { userId: people.owner, via: "service", orgs: [{ orgId: people.org, role: "member" }] };
    const context = {
      caller,
      data: createSqlData(sql)(caller),
      now: () => new Date(0),
      accountTurns: createAccountTurnQueue(sql, ENCRYPTION_KEY),
      logError() {},
    };
    const lines: string[] = [];
    const log = throwingSink(lines);
    const handle = mountedHandler(
      log,
      registerRoutes([
        defineRoutes("local", {
          send: {
            methods: ["POST"],
            respond: async (req) =>
              Response.json(await callRestSend(context, (await req.json()) as Record<string, unknown>), {
                status: 202,
              }),
          },
        }),
      ]),
    );
    const input = { id, request_id: crypto.randomUUID(), prompt: "private-body" };
    const send = () =>
      handle(
        new Request("https://example.test/api/v1/send?key=private-query", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      );
    return { db, sql, id, input, send, context, caller, lines, log, people };
  }

  test.each(["cancel", "lock", "expiry", "replacement"] as const)(
    "a carried turn reports one fenced outcome (%s)",
    async (scenario) => {
      const { sql, id, send, context, caller } = await turnFixture(true);
      expect((await send()).status).toBe(202);
      let carried = false;
      const store = createJobsStore(
        {
          ...sql,
          async transaction(work) {
            if (!carried) {
              carried = true;
              await sql.transaction!(async (tx) => {
                const result = await transitionSandbox(tx, {
                  sandboxId: id,
                  expectedGeneration: 7,
                  fromStates: ["ready"],
                  toState: "stopping",
                  actor: "idle",
                  code: "docker_idle_paused",
                  effects: [],
                });
                if (result.kind === "conflict") throw new Error("unexpected conflict");
                await carryPausedTurns(tx, id, result.generation);
              });
              if (scenario === "expiry")
                await sql.query("update sandboxes set expires_at='-infinity' where id=$1", [id]);
              else if (scenario === "lock") throw Object.assign(new Error("busy"), { code: "55P03" });
              else {
                await context.accountTurns.cancelQueued(caller, id);
                if (scenario === "replacement")
                  await sql.query("update jobs set lease_owner=$2,lease_epoch=lease_epoch+1 where sandbox_id=$1", [
                    id,
                    crypto.randomUUID(),
                  ]);
              }
            }
            return sql.transaction!(work);
          },
        },
        ENCRYPTION_KEY,
      );
      const lines: string[] = [];
      const log = throwingSink(lines);
      let calls = 0;
      const handler = createTurnDispatchJob(
        sql,
        ENCRYPTION_KEY,
        async () => {
          calls++;
          throw new Error("unexpected provider dispatch");
        },
        () => 0,
      );
      const runner = createJobsRunner(store, { turn_dispatch: handler }, log, () => () => {}, log);
      expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
      await runner.drain();
      expect(calls).toBe(0);
      const {
        rows: [job],
      } = await sql.query<{ id: string; state: string; generation: string; epoch: string }>(
        "select id,state,generation::text,lease_epoch::text epoch from jobs where sandbox_id=$1 and kind='turn_dispatch'",
        [id],
      );
      const replaced = scenario === "replacement";
      expect(job).toMatchObject({
        generation: "8",
        epoch: replaced ? "2" : "1",
        state: replaced ? "leased" : scenario === "cancel" ? "done" : scenario === "expiry" ? "failed" : "queued",
      });
      const key = { operationId: job!.id, generation: "7", leaseEpoch: "1" };
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { event: "job_attempt", ...key },
        replaced
          ? { event: "job_uncommitted", ...key, outcome: "lost" }
          : {
              event: "job_committed",
              ...key,
              generation: "8",
              outcome: scenario === "cancel" ? "done" : scenario === "expiry" ? "fail" : "retry",
              turnOutcome: scenario === "lock" ? "deferred" : "denied",
            },
      ]);
    },
  );

  test.each(["savepoint", "outer", "commit"] as const)(
    "nested turn settlement follows its transaction (%s)",
    async (end) => {
      const { sql, id, send } = await turnFixture();
      expect((await send()).status).toBe(202);
      await sql.query("delete from account_turn_queue where sandbox_id=$1", [id]);
      const lines: string[] = [];
      const log = throwingSink(lines);
      const read = async (db: Sql) =>
        (await db.query("select state,lease_epoch::text epoch from jobs where sandbox_id=$1", [id])).rows;
      const outer = sql.transaction!(async (tx) => {
        await tx.query("savepoint claim_turn");
        const scoped = scopedRuntimeSql(end === "outer" ? runtimeTransaction(tx) : tx);
        if (end === "outer")
          scoped.transaction = async () => {
            await tx.query("savepoint receipt_lock");
            try {
              await tx.query("do $$ begin raise lock_not_available; end $$");
              throw new Error("expected lock failure");
            } catch (error) {
              await tx.query("rollback to savepoint receipt_lock");
              throw error;
            }
          };
        const runner = createJobsRunner(
          createJobsStore(scoped, ENCRYPTION_KEY),
          {
            turn_dispatch: {
              concurrency: 1,
              async run() {
                throw new Error("unexpected dispatch");
              },
            },
          },
          log,
          () => () => {},
          log,
        );
        expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
        await runner.drain();
        expect(await read(tx)).toEqual([{ state: end === "outer" ? "queued" : "done", epoch: "1" }]);
        if (end === "outer") throw new Error("outer rollback");
        if (end === "savepoint") await tx.query("rollback to savepoint claim_turn");
        await tx.query("release savepoint claim_turn");
        expect(lines.map((line) => JSON.parse(line).event)).toEqual(["job_attempt"]);
      });
      if (end === "outer") await expect(outer).rejects.toThrow("outer rollback");
      else await outer;
      expect(await read(sql)).toEqual([
        end === "commit" ? { state: "done", epoch: "1" } : { state: "queued", epoch: "0" },
      ]);
      expect(lines.map((line) => JSON.parse(line).event)).toEqual(
        end === "commit" ? ["job_attempt", "job_committed"] : ["job_attempt"],
      );
    },
  );

  test.each(["CLAIM_TURN", '"claim_turn"', '"Claim_Turn"'])(
    "savepoint shadow %s retains only committed evidence",
    async (name) => {
      const { db, people } = await database();
      const sql = bunLikeSql(db);
      const lines: string[] = [];
      const log = throwingSink(lines);
      const kept = name !== '"Claim_Turn"';
      await sql.transaction!(async (tx) => {
        await tx.query("SAVEPOINT claim_turn");
        const store = createJobsStore(scopedRuntimeSql(tx));
        const admit = (key: string) =>
          continueRequest(
            crypto.randomUUID(),
            () => store.enqueue("webhook", null, null, key, null, { orgId: people.org, maxAttempts: 2 }),
            log,
          );
        await admit("first");
        const runner = createJobsRunner(
          store,
          {
            webhook: {
              concurrency: 1,
              async run() {
                return { status: "done" };
              },
            },
          },
          log,
          undefined,
          log,
        );
        expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
        await runner.drain();
        await tx.query(`SAVEPOINT ${name}`);
        await admit("discard");
        await tx.query("ROLLBACK TO claim_turn");
        expect(lines.map((line) => JSON.parse(line).event)).toEqual(["job_attempt"]);
      });
      expect((await db.query("select state from jobs")).rows).toEqual(kept ? [{ state: "done" }] : []);
      expect(lines.map((line) => JSON.parse(line).event)).toEqual(
        kept ? ["job_attempt", "job_admitted", "job_committed"] : ["job_attempt"],
      );
    },
  );

  async function subscriptions() {
    const f = await turnFixture();
    await f.db.query(
      `insert into outbound_webhook_endpoints(org_id,url,secret_enc,event_types)
       select $1,'https://example.test/'||i,'x',case when i=4 then array['unrelated'] end
       from generate_series(1,4) i`,
      [f.caller.orgs[0]!.orgId],
    );
    return {
      ...f,
      admissions: () => f.lines.map((line) => JSON.parse(line)).filter((e) => e.event === "job_admitted"),
    };
  }

  test("actor deliveries share the original owner through savepoint rollback and wrapper reuse", async () => {
    const { sql, db, id, caller, admissions, log } = await subscriptions();
    const orgId = caller.orgs[0]!.orgId;
    const emit = (tx: Sql) => enqueueDurableActorWebhook(tx, orgId, id, { type: "update", payload: "private" });
    const owner = crypto.randomUUID();
    await sql.transaction!(async (tx) => {
      const scoped = scopedRuntimeSql(tx);
      await tx.query("savepoint discarded");
      await continueRequest(crypto.randomUUID(), () => emit(scoped), log);
      await tx.query("rollback to discarded");
      await tx.query("release discarded");
      await continueRequest(owner, () => emit(runtimeTransaction(scoped)), log);
      expect(admissions()).toEqual([]);
    });
    const jobs = (await db.query<{ id: string }>("select id from jobs")).rows;
    await sql.transaction!(emit);
    await sql.transaction!((tx) => continueRequest(crypto.randomUUID(), () => emit({ query: tx.query.bind(tx) }), log));
    expect((await db.query("select id from jobs")).rows).toHaveLength(9);
    expect(jobs).toHaveLength(3);
    expect(admissions()).toHaveLength(3);
    expect(admissions()).toEqual(
      expect.arrayContaining(
        jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId: owner, generation: null })),
      ),
    );
  });

  test("ordinary enqueue keeps the first request through conflict, claim and outer rollback", async () => {
    const { sql, caller, admissions, log } = await subscriptions();
    const options = { orgId: caller.orgs[0]!.orgId, maxAttempts: 2 };
    const insert = (db: Sql) => createJobsStore(db).enqueue("webhook", null, null, "private", null, options);
    await expect(
      sql.transaction!(async (tx) => {
        await continueRequest(crypto.randomUUID(), () => insert(scopedRuntimeSql(tx)), log);
        expect(admissions()).toEqual([]);
        throw Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    const requestId = crypto.randomUUID();
    const operationId = await continueRequest(requestId, () => insert(sql), log);
    const claimed = await createJobsStore(sql).claim("webhook", crypto.randomUUID(), 60, 1);
    expect(claimed?.id).toBe(operationId);
    expect(await continueRequest(crypto.randomUUID(), () => insert(sql), log)).toBe(operationId);
    expect(admissions()).toEqual([{ event: "job_admitted", requestId, operationId, generation: null }]);
  });

  test("a lost commit reply cannot turn a delivery retry into an admission", async () => {
    const { db, caller, log, admissions } = await subscriptions();
    const lost = sqlOver({
      unsafe: async () => {
        throw Error("outside transaction");
      },
      begin: async (work) => {
        await db.transaction((tx) => work({ unsafe: async (q, args) => (await tx.query(q, args)).rows }));
        throw Error("lost response");
      },
    });
    const insert = (tx: Sql) =>
      createJobsStore(tx).enqueue("webhook", null, null, "private", null, {
        orgId: caller.orgs[0]!.orgId,
        maxAttempts: 2,
      });
    await expect(continueRequest(crypto.randomUUID(), () => lost.transaction!(insert), log)).rejects.toThrow(
      "lost response",
    );
    await continueRequest(crypto.randomUUID(), () => insert(bunLikeSql(db)), log);
    expect((await db.query("select id from jobs")).rows).toHaveLength(1);
    expect(admissions()).toEqual([]);
  });

  async function reportFixture() {
    const f = await subscriptions();
    await f.db.query("update sandboxes set task_prompt_id='p' where id=$1", [f.id]);
    const report = (sql: Sql) =>
      createSqlData(sql)(f.caller).sandboxes.reportTaskOutcome!(f.id, "p", { state: "ready" }, 7);
    return { ...f, report };
  }

  test.each(["query", "unregistered-transaction", "caught-outer-failure"])(
    "report admissions match committed jobs through %s",
    async (shape) => {
      const { sql, db, report, admissions, log } = await reportFixture();
      const requestId = crypto.randomUUID();
      const aborted = shape === "caught-outer-failure";
      await continueRequest(
        requestId,
        async () => {
          if (shape === "query") return report({ query: sql.query });
          if (!aborted)
            return report({
              query: sql.query,
              transaction: (work) => sql.transaction!((tx) => work({ query: (q, args) => tx.query(q, args) })),
            });
          return sql.transaction!(async (tx) => {
            await report(tx);
            await expect(tx.query("select 1/0")).rejects.toThrow();
          });
        },
        log,
      );
      const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook' order by id")).rows;
      expect(jobs).toHaveLength(aborted ? 0 : 3);
      expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
        jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId, generation: null })),
      );
    },
  );

  describe("forwarded report execution", () => {
    const second = rowOnlyDatabase();

    test("independent inner commit cannot publish a rolled back outer report", async () => {
      const { sql, db, report, admissions, log } = await reportFixture();
      const inner = bunLikeSql((await second()).db);
      const counts: number[] = [];
      const adapter: Sql = {
        query: sql.query,
        transaction: (work) =>
          sql.transaction!(async (outer) => {
            await inner.transaction!(async (other) => {
              await other.query("select 1");
              await work({ query: (q, args) => outer.query(q, args) });
              counts.push(admissions().length);
            });
            counts.push(admissions().length);
            throw Error("outer rollback");
          }),
      };
      await expect(continueRequest(crypto.randomUUID(), () => report(adapter), log)).rejects.toThrow("outer rollback");
      expect((await db.query("select id from jobs")).rows).toEqual([]);
      expect([...counts, admissions().length]).toEqual([0, 0, 0]);
    });
  });

  function diagnosticBarrier(db: Awaited<ReturnType<typeof reportFixture>>["db"], target: string) {
    const saved = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    let failed = false;
    const pool = sqlOver({
      unsafe: async () => {
        throw Error("outside transaction");
      },
      begin: (work) =>
        db.transaction((connection) =>
          work({
            unsafe: async (q, args) => {
              if (q.includes("d.next_attempt_at=now()") && args[0] === target) {
                failed = true;
                return (await connection.query("select 1/0")).rows;
              }
              const result = await connection.query(q, args);
              if (q === "savepoint admission_read") {
                saved.resolve();
                await submitted.promise;
              }
              return result.rows;
            },
          }),
        ),
    });
    return { pool, saved, submitted, failed: () => failed };
  }

  test("failing report diagnostics cannot roll back a successful sibling update", async () => {
    const { db, report, id, log, admissions } = await reportFixture();
    const { pool, saved, submitted, failed } = diagnosticBarrier(db, id);
    const adapter: Sql = {
      query: pool.query,
      transaction: (work) =>
        pool.transaction!(async (tx) => {
          const pending = work({ query: (q, args) => tx.query(q, args) });
          await Promise.race([
            saved.promise,
            pending.then(() => {
              throw Error("missing diagnostic savepoint");
            }),
          ]);
          const sibling = tx.query("update sandboxes set stop_when_work_merged=false where id=$1 returning id", [id]);
          submitted.resolve();
          const [result, update] = await Promise.all([pending, sibling]);
          expect(update.rows).toEqual([{ id }]);
          return result;
        }),
    };
    await continueRequest(crypto.randomUUID(), () => report(adapter), log);
    expect(failed()).toBe(true);
    expect(admissions()).toEqual([]);
    expect(
      (await db.query("select stop_when_work_merged,task_outcome->>'state' as state from sandboxes where id=$1", [id]))
        .rows,
    ).toEqual([{ stop_when_work_merged: false, state: "ready" }]);
  });

  test("an earlier status evidence failure cannot roll back a sibling report", async () => {
    const { db, id, report, log, admissions } = await reportFixture();
    const other = crypto.randomUUID();
    await db.query(
      `insert into sandboxes(id,org_id,owner_id,boat_id,golden_id,harness,status,stopped_at)
      select $1,org_id,owner_id,$1::uuid::text,golden_id,harness,'stopped',now() from sandboxes where id=$2`,
      [other, id],
    );
    const { pool, saved, submitted, failed } = diagnosticBarrier(db, other);
    const owner = crypto.randomUUID();
    await pool.transaction!(async (tx) => {
      const status = continueRequest(
        crypto.randomUUID(),
        () =>
          transitionSandbox(scopedRuntimeSql(tx), {
            sandboxId: other,
            expectedGeneration: 1,
            fromStates: ["stopped"],
            toState: "deleted",
            actor: "delete_job",
            code: "sandbox_deleted",
            effects: [],
          }),
        log,
      );
      await Promise.race([saved.promise, status]);
      const sibling = continueRequest(owner, () => report(tx), log);
      submitted.resolve();
      const [result] = await Promise.all([status, sibling]);
      expect(result.kind).toBe("applied");
    });
    expect(failed()).toBe(true);
    expect((await db.query("select task_outcome->>'state' as state from sandboxes where id=$1", [id])).rows).toEqual([
      { state: "ready" },
    ]);
    const jobs = (
      await db.query<{ id: string }>(
        `select j.id from jobs j join outbound_webhook_deliveries d using(id)
        where d.payload->>'sandboxId'=$1 order by j.id`,
        [id],
      )
    ).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
      jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId: owner, generation: null })),
    );
  });

  test.each(["different", "absent"])("transaction callback identity (%s) cannot relabel a report", async (mode) => {
    const { sql, db, report, log, admissions } = await reportFixture();
    const callback = mode === "different" ? crypto.randomUUID() : undefined;
    const adapter: Sql = {
      query: sql.query,
      transaction: (work) =>
        sql.transaction!((tx) => continueRequest(callback, () => work({ query: (q, p) => tx.query(q, p) }), log)),
    };
    await continueRequest(crypto.randomUUID(), () => report(adapter), log);
    expect((await db.query("select id from jobs where kind='webhook'")).rows).toHaveLength(3);
    expect(admissions()).toEqual([]);
  });

  test.each(["observed", "unobserved"])("the first executing report owns the deliveries (%s)", async (mode) => {
    const { sql, db, report, log, admissions } = await reportFixture();
    const first = mode === "observed" ? crypto.randomUUID() : undefined;
    const adapter: Sql = {
      query: sql.query,
      transaction: (work) =>
        sql.transaction!((tx) =>
          work({
            async query(q, args) {
              if (q.includes("set task_outcome=")) {
                await continueRequest(first, () => report(scopedRuntimeSql(tx)), log);
              }
              return tx.query(q, args);
            },
          }),
        ),
    };
    await continueRequest(crypto.randomUUID(), () => report(adapter), log);
    const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook' order by id")).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
      first
        ? jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId: first, generation: null }))
        : [],
    );
  });

  test("commented rollback discards only the forwarded report after the savepoint", async () => {
    const { sql, db, caller, report, admissions, log } = await reportFixture();
    const owner = crypto.randomUUID();
    const adapter: Sql = {
      query: sql.query,
      transaction: (work) =>
        sql.transaction!(async (tx) => {
          await continueRequest(
            owner,
            () =>
              createJobsStore(tx).enqueue("webhook", null, null, "earlier", null, {
                orgId: caller.orgs[0]!.orgId,
                maxAttempts: 2,
              }),
            log,
          );
          await tx.query("savepoint keep");
          const result = await work({ query: (q, args) => tx.query(q, args) });
          await tx.query("rollback to keep /* discard */");
          return result;
        }),
    };
    await continueRequest(crypto.randomUUID(), () => report(adapter), log);
    const jobs = (await db.query<{ id: string }>("select id from jobs")).rows;
    expect(jobs).toHaveLength(1);
    expect(admissions()).toEqual([
      { event: "job_admitted", operationId: jobs[0]!.id, requestId: owner, generation: null },
    ]);
  });

  test("local Date encoding rejection preserves committed report admissions", async () => {
    const { db, report, admissions, log } = await reportFixture();
    const { unnamedParameters } = await import("../src/sql.ts");
    const owner = crypto.randomUUID();
    const pool = sqlOver({
      unsafe: async () => {
        throw Error("outside transaction");
      },
      begin: (work) =>
        db.transaction((tx) =>
          work({
            unsafe(q, args) {
              const encoded = unnamedParameters(args);
              return tx.query(q, encoded).then((result) => result.rows);
            },
          }),
        ),
    });
    await pool.transaction!(async (tx) => {
      await continueRequest(owner, () => report(tx), log);
      await expect(tx.query("select $1::timestamptz", [new Date(NaN)])).rejects.toThrow(RangeError);
    });
    const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook' order by id")).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
      jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId: owner, generation: null })),
    );
  });

  test("a forwarding adapter that copies parameters preserves the write without attributing it", async () => {
    const { sql, db, report, log, admissions } = await reportFixture();
    const adapter: Sql = {
      query: sql.query,
      transaction: (work) => sql.transaction!((tx) => work({ query: (q, args) => tx.query(q, args?.slice()) })),
    };
    await continueRequest(crypto.randomUUID(), () => report(adapter), log);
    expect((await db.query("select id from jobs where kind='webhook'")).rows).toHaveLength(3);
    expect(admissions()).toEqual([]);
  });

  test("a forwarding report transaction can still roll back after the write", async () => {
    const { sql, db, report, admissions, log } = await reportFixture();
    const adapter: Sql = {
      query: sql.query,
      transaction: (work) =>
        sql.transaction!(async (tx) => {
          await work({ query: (q, args) => tx.query(q, args) });
          expect(admissions()).toEqual([]);
          throw Error("outer rollback");
        }),
    };
    await expect(continueRequest(crypto.randomUUID(), () => report(adapter), log)).rejects.toThrow("outer rollback");
    expect((await db.query("select id from jobs")).rows).toEqual([]);
    expect(admissions()).toEqual([]);
  });

  test("report savepoint recovery preserves only the surviving request", async () => {
    const { sql, db, report, admissions, log } = await reportFixture();
    const owner = crypto.randomUUID();
    await sql.transaction!(async (tx) => {
      await tx.query("savepoint retry_report");
      await continueRequest(crypto.randomUUID(), () => report(tx), log);
      await tx.query("rollback to retry_report");
      await continueRequest(owner, () => report(tx), log);
      await tx.query("savepoint later");
      await expect(tx.query("select 1/0")).rejects.toThrow();
      await tx.query("rollback to later");
      expect(admissions()).toEqual([]);
    });
    const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook' order by id")).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
      jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId: owner, generation: null })),
    );
  });

  test("a lost report commit reply leaves durable jobs without replay or admission", async () => {
    const { db, report, admissions, log } = await reportFixture();
    let writes = 0;
    const lost = sqlOver({
      unsafe: async () => {
        throw Error("outside transaction");
      },
      begin: async (work) => {
        await db.transaction((tx) =>
          work({
            unsafe: async (q, args) => {
              if (q.includes("set task_outcome=")) writes++;
              return (await tx.query(q, args)).rows;
            },
          }),
        );
        throw Error("lost response");
      },
    });
    await expect(continueRequest(crypto.randomUUID(), () => report({ query: lost.query }), log)).rejects.toThrow(
      "lost response",
    );
    expect(writes).toBe(1);
    expect((await db.query("select id from jobs where kind='webhook'")).rows).toHaveLength(3);
    expect(admissions()).toEqual([]);
  });

  test("an opaque report query without a commit owner still writes without claiming success", async () => {
    const { sql, db, report, admissions, log } = await reportFixture();
    await continueRequest(crypto.randomUUID(), () => report({ query: (q, args) => sql.query(q, args) }), log);
    expect((await db.query("select id from jobs where kind='webhook'")).rows).toHaveLength(3);
    expect(admissions()).toEqual([]);
  });

  test("a reservation at report commit preserves all original request admissions across replay", async () => {
    const { sql, db, report, admissions, log } = await reportFixture();
    const requestId = crypto.randomUUID();
    let reserved = false;
    async function reserve() {
      const job = await createJobsStore(sql).claim("webhook", crypto.randomUUID(), 60, 1);
      expect(job).toBeDefined();
      const result = await sql.query(
        `with claim as (
           select id from public.jobs where id=$1 and kind='webhook' and state='leased'
             and lease_epoch=$2 and lease_until>clock_timestamp()
           for update
         ) update public.outbound_webhook_deliveries d set attempts=d.attempts+1
           from claim where d.id=claim.id and d.attempts=$3 returning d.attempts`,
        [job!.id, job!.lease_epoch, 0],
      );
      expect(result.rows).toEqual([{ attempts: 1 }]);
      reserved = true;
    }
    const racing = sqlOver({
      unsafe: async (q, args) => {
        const { rows } = await db.query(q, args);
        if (q.includes("set task_outcome=")) await reserve();
        return rows;
      },
      begin: async (work) => {
        const result = await db.transaction((tx) =>
          work({ unsafe: async (q, args) => (await tx.query(q, args)).rows }),
        );
        expect(admissions()).toEqual([]);
        await reserve();
        return result;
      },
    });
    await continueRequest(requestId, () => report(racing), log);
    expect(reserved).toBe(true);
    await continueRequest(crypto.randomUUID(), () => report(sql), log);
    const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook' order by id")).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions().sort((a, b) => a.operationId.localeCompare(b.operationId))).toEqual(
      jobs.map(({ id }) => ({ event: "job_admitted", operationId: id, requestId, generation: null })),
    );
  });

  test("report deliveries created by a trigger subtransaction can have a different xmin", async () => {
    const { sql, db, report, admissions, log } = await reportFixture();
    const { rows } = await db.query<{ definition: string }>(
      "select pg_get_functiondef('public.enqueue_sandbox_webhooks()'::regprocedure) as definition",
    );
    const original = rows[0]!.definition;
    await db.exec(original.replace("return new;", "return new; exception when others then raise;"));
    const owner = crypto.randomUUID();
    try {
      await continueRequest(owner, () => report(sql), log);
    } finally {
      await db.exec(original);
    }
    expect(
      (
        await db.query(`select d.id from outbound_webhook_deliveries d join sandboxes s
      on s.id::text=d.payload->>'sandboxId' where d.xmin<>s.xmin`)
      ).rows,
    ).toHaveLength(3);
    expect(admissions().map((e) => e.requestId)).toEqual([owner, owner, owner]);
  });

  function failingEvidence(db: Awaited<ReturnType<typeof reportFixture>>["db"], fail: (q: string) => boolean) {
    return sqlOver({
      unsafe: async () => {
        throw Error("outside transaction");
      },
      begin: (work) =>
        db.transaction((tx) =>
          work({
            unsafe: async (q, args) => (await (fail(q) ? tx.query("select 1/0") : tx.query(q, args))).rows,
          }),
        ),
    });
  }

  test.each(["savepoint", "rollback to savepoint", "release savepoint"])(
    "failed %s after the report rejects the transaction and discards earlier admissions",
    async (command) => {
      const { db, caller, report, log, admissions } = await reportFixture();
      let reads = 0;
      let injected = false;
      const sql = failingEvidence(db, (q) => {
        if (q === "savepoint admission_read") reads++;
        if (reads !== 2) return false;
        if (q === command + " admission_read") {
          injected = true;
          return true;
        }
        return command === "rollback to savepoint" && q.includes("d.next_attempt_at=now()");
      });
      const write = sql.transaction!(async (tx) => {
        const wrapper = shareTransactionLogs(tx, { query: (q, args) => tx.query(q, args) });
        await continueRequest(
          crypto.randomUUID(),
          async () => {
            await createJobsStore(tx).enqueue("webhook", null, null, "ordinary", null, {
              orgId: caller.orgs[0]!.orgId,
              maxAttempts: 2,
            });
            await report(wrapper);
          },
          log,
        );
      });
      const rejected = await write.then(
        () => false,
        () => true,
      );
      const jobs = (await db.query("select id from jobs")).rows;
      expect({ injected, rejected, jobs, admissions: admissions() }).toEqual({
        injected: true,
        rejected: true,
        jobs: [],
        admissions: [],
      });
    },
  );

  test("unobserved report uses only the business update", async () => {
    const { db, report } = await reportFixture();
    const statements: string[] = [];
    const sql = bunLikeSql(db, (q) => statements.push(q));
    await report({
      query: sql.query,
      transaction: async () => {
        throw Error("unexpected transaction");
      },
    });
    expect(statements).toEqual([expect.stringContaining("update public.sandboxes")]);
  });

  test("report retries and unchanged output captures do not repeat trigger admissions", async () => {
    const { sql, db, caller, id, log, admissions } = await subscriptions();
    await db.query("update sandboxes set task_prompt_id='p' where id=$1", [id]);
    const report = (db: Sql) => createSqlData(db)(caller).sandboxes.reportTaskOutcome!(id, "p", { state: "ready" });
    const capture = () =>
      captureFinalOutputs(sql, { readOutputs: async () => [{ name: "a.txt", bytes: new Uint8Array([1]) }] }, id, {
        key: ENCRYPTION_KEY,
      });
    for (const work of [() => report(sql), capture]) {
      const requestId = crypto.randomUUID();
      await continueRequest(requestId, work, log);
      await continueRequest(crypto.randomUUID(), work, log);
      expect(admissions().filter((e) => e.requestId === requestId)).toHaveLength(3);
    }
    expect(admissions()).toHaveLength(6);
    expect((await db.query("select id from jobs where kind='webhook'")).rows).toHaveLength(6);
  });

  test("a second request inside a savepoint cannot relabel earlier report deliveries", async () => {
    const { sql, db, caller, id, log, admissions } = await subscriptions();
    await db.query("update sandboxes set task_prompt_id='p' where id=$1", [id]);
    const owner = crypto.randomUUID();
    await sql.transaction!(async (tx) => {
      await tx.query("savepoint report");
      const report = () =>
        createSqlData(scopedRuntimeSql(tx))(caller).sandboxes.reportTaskOutcome!(id, "p", { state: "ready" });
      await continueRequest(owner, report, log);
      await continueRequest(crypto.randomUUID(), report, log);
      await tx.query('release "report"');
      expect(admissions()).toEqual([]);
    });
    expect(admissions().map((e) => e.requestId)).toEqual([owner, owner, owner]);
  });

  test.each([1, 2])("failed admission evidence read %i leaves the writer able to commit", async (fault) => {
    const { db, report, log, admissions } = await reportFixture();
    let reads = 0;
    const sql = failingEvidence(db, (q) => q.includes("d.next_attempt_at=now()") && ++reads === fault);
    await sql.transaction!(async (tx) => {
      const wrapper = shareTransactionLogs(tx, { query: (q, args) => tx.query(q, args) });
      await continueRequest(crypto.randomUUID(), () => report(wrapper), log);
    });
    expect(reads).toBe(fault);
    expect(admissions()).toEqual([]);
    expect((await db.query("select id from jobs")).rows).toHaveLength(3);
  });

  test("deletion fanout waits for the outer owner and excludes rollback", async () => {
    const { sql, db, people, log, admissions } = await subscriptions();
    const sandboxId = crypto.randomUUID();
    await db.query(
      `insert into sandboxes(id,org_id,owner_id,boat_id,golden_id,harness,status,stopped_at)
      select $1,org_id,owner_id,$1::uuid::text,golden_id,harness,'stopped',now() from sandboxes limit 1`,
      [sandboxId],
    );
    await expect(
      sql.transaction!(async (tx) => {
        const inner = await runtimeTransaction(tx).transaction!((scope) =>
          continueRequest(
            crypto.randomUUID(),
            () =>
              transitionSandbox(scope, {
                sandboxId,
                expectedGeneration: 1,
                fromStates: ["stopped", "failed"],
                toState: "deleted",
                actor: "delete_job",
                code: "sandbox_deleted",
                effects: [],
              }),
            log,
          ),
        );
        expect(inner.kind).toBe("applied");
        expect((await tx.query("select id from jobs")).rows).toHaveLength(3);
        expect(admissions()).toEqual([]);
        throw Error("outer rollback");
      }),
    ).rejects.toThrow("outer rollback");
    expect((await db.query("select id from jobs")).rows).toEqual([]);
    expect(admissions()).toEqual([]);
    const server = await harness({}, { db, people });
    let requestId: string | null;
    try {
      const store = createSqlVaultStore(sql);
      server.boat.provider.delete = async () => ({ status: "deleted" });
      const token = await server.token(people.owner);
      const remove = () =>
        observeRequest(
          async () =>
            (await handleControlRequest(
              new Request(PUBLIC_URL + "/api/v1/sandboxes/" + sandboxId, {
                method: "DELETE",
                headers: { authorization: "Bearer " + token },
              }),
              {
                authStore: server.auth,
                store,
                encryptionKey: ENCRYPTION_KEY,
                data: createSqlData(sql),
                supabase: { supabaseUrl: "https://project.supabase.co", anonKey: "anon" },
                providers: providerRegistry({
                  vault: store,
                  encryptionKey: ENCRYPTION_KEY,
                  providerFor: server.boat.providerFor,
                  runtimeProviderFor: async () => server.boat.provider,
                }),
              },
            ))!,
          log,
        );
      const first = await remove();
      expect(await first.json()).toEqual({ id: sandboxId, status: "deleted" });
      requestId = first.headers.get("x-request-id");
      expect((await remove()).status).toBe(200);
    } finally {
      await server.close();
    }
    const jobs = (await db.query<{ id: string }>("select id from jobs where kind='webhook'")).rows;
    expect(jobs).toHaveLength(3);
    expect(admissions()).toHaveLength(3);
    expect(admissions()).toEqual(
      expect.arrayContaining(
        jobs.map(({ id }) => ({ event: "job_admitted", requestId, operationId: id, generation: null })),
      ),
    );
  });

  test("runtime completion associates each delivery and export once across replays", async () => {
    const { sql, db, id, caller, log, admissions } = await subscriptions();
    await db.query("insert into org_langfuse(org_id,enabled,content_mode,config_enc) values($1,true,'metadata','x')", [
      caller.orgs[0]!.orgId,
    ]);
    await db.query("update sandboxes set expires_at=now()+interval '1 hour' where id=$1", [id]);
    const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
    const session = await authority.enrol(
      (await authority.issue({ ownerId: caller.userId, sandboxId: id, configuration: {} })).enrolmentToken,
    );
    const { route } = createRuntimeEvents(authority, ENCRYPTION_KEY);
    const post = (sequence: number) =>
      observeRequest(
        async () =>
          (await route(
            new Request("https://example.test/api/runtime/events", {
              method: "POST",
              headers: { authorization: "Bearer " + session.runtimeToken, "x-armada-runtime-epoch": session.epoch },
              body: JSON.stringify({
                sandboxId: id,
                generation: session.epoch,
                events: [
                  {
                    sequence,
                    event: { kind: "prompt", id: "p", at: 1, status: "finished", promptId: "private", text: "private" },
                  },
                ],
              }),
            }),
          ))!,
        log,
      );
    const first = await post(1);
    expect(first.status).toBe(200);
    expect((await post(1)).status).toBe(200);
    expect((await post(2)).status).toBe(200);
    const jobs = (await db.query<{ id: string; kind: string }>("select id,kind from jobs order by kind")).rows;
    expect(jobs.map((j) => j.kind)).toEqual(["langfuse_export", "webhook", "webhook", "webhook"]);
    expect(admissions()).toHaveLength(4);
    expect(admissions()).toEqual(
      expect.arrayContaining(
        jobs.map(({ id }) => ({
          event: "job_admitted",
          requestId: first.headers.get("x-request-id"),
          operationId: id,
          generation: null,
        })),
      ),
    );
  });
  test.each(["admitted", "failed", "lost", "rollback"] as const)(
    "a replacement observes the fenced receipt settlement (%s)",
    async (scenario) => {
      const { db, sql, id, input, send } = await turnFixture();
      expect((await send()).status).toBe(202);
      let calls = 0;
      const handler = createTurnDispatchJob(
        sql,
        ENCRYPTION_KEY,
        async () => {
          calls++;
          if (scenario === "failed") throw new Error("private refusal");
          return {
            id,
            requestId: input.request_id,
            promptId: "delivered",
            conversationId: "history",
            status: "running",
          };
        },
        () => 0,
      );
      const kinds = { turn_dispatch: handler };
      const lines: string[] = [];
      const log = throwingSink(lines);
      const tick = new AbortController().signal;
      const first = createJobsRunner(
        {
          ...createJobsStore(sql, ENCRYPTION_KEY),
          async complete() {
            throw new Error("interrupted after publication");
          },
        },
        kinds,
        log,
        undefined,
        log,
      );
      expect(await first.reconcileOne(tick)).toBe(true);
      await first.drain();
      const read = async () =>
        (
          await db.query<{ id: string; state: string; receipt: string; epoch: string }>(
            "select j.id,j.state,q.state receipt,j.lease_epoch::text epoch from jobs j join account_turn_queue q using(sandbox_id) where j.sandbox_id=$1",
            [id],
          )
        ).rows[0]!;
      const before = await read();
      expect(before).toMatchObject({
        state: "leased",
        receipt: scenario === "failed" ? "failed" : "admitted",
        epoch: "1",
      });
      expect(calls).toBe(1);
      await db.query("update jobs set lease_until='-infinity' where id=$1", [before.id]);
      lines.length = 0;
      const replacement = createJobsRunner(
        createJobsStore(
          {
            ...sql,
            transaction: (work) =>
              sql.transaction!(async (tx) => {
                if (scenario === "lost")
                  await tx.query("update jobs set lease_until='-infinity' where id=$1", [before.id]);
                const result = await work(tx);
                expect(lines).toEqual([]);
                if (scenario === "rollback") throw new Error("rollback");
                return result;
              }),
          },
          ENCRYPTION_KEY,
        ),
        kinds,
        log,
        undefined,
        log,
      );
      if (scenario === "rollback") {
        await expect(replacement.reconcileOne(tick)).rejects.toThrow("rollback");
        expect(lines).toEqual([]);
      } else {
        expect(await replacement.reconcileOne(tick)).toBe(true);
        await replacement.drain();
        const key = { operationId: before.id, generation: "7", leaseEpoch: "2" };
        expect(lines.map((line) => JSON.parse(line))).toEqual([
          { event: "job_attempt", ...key },
          scenario === "lost"
            ? { event: "job_uncommitted", outcome: "lost", ...key }
            : {
                event: "job_committed",
                outcome: "done",
                turnOutcome: scenario === "failed" ? "denied" : "admitted",
                ...key,
              },
        ]);
      }
      expect(await read()).toEqual({
        ...before,
        epoch: "2",
        state: scenario === "lost" || scenario === "rollback" ? "leased" : "done",
      });
      expect(calls).toBe(1);
    },
  );

  test.each(["cancelled", "missing", "lock", "resume"] as const)(
    "early turn claim records the fenced write (%s)",
    async (scenario) => {
      const { db, sql, id, send, caller } = await turnFixture();
      expect((await send()).status).toBe(202);
      const store = createJobsStore(
        {
          ...sql,
          transaction: (work) => {
            if (scenario === "lock") throw Object.assign(new Error("lock unavailable"), { code: "55P03" });
            return sql.transaction!(work);
          },
        },
        ENCRYPTION_KEY,
      );
      if (scenario === "cancelled") await db.query("update sandboxes set expires_at=now() where id=$1", [id]);
      if (scenario === "missing") await db.query("delete from account_turn_queue where sandbox_id=$1", [id]);
      if (scenario === "resume")
        await store.enqueue("resume", id, 7, "resume", null, {
          orgId: caller.orgs[0]!.orgId,
          maxAttempts: 2,
          deadline: new Date("2100-01-01T00:00:00Z"),
        });
      const lines: string[] = [];
      const log = throwingSink(lines);
      let runs = 0;
      const runner = createJobsRunner(
        store,
        {
          turn_dispatch: {
            concurrency: 1,
            async run() {
              runs++;
              return { status: "done" };
            },
          },
        },
        log,
        undefined,
        log,
      );
      expect(await runner.reconcileOne(new AbortController().signal)).toBe(scenario !== "resume");
      await runner.drain();
      expect(runs).toBe(0);
      const job = (
        await db.query<{ id: string; state: string }>(
          "select id,state from jobs where sandbox_id=$1 and kind='turn_dispatch'",
          [id],
        )
      ).rows[0]!;
      expect(job.state).toBe(scenario === "missing" ? "done" : scenario === "cancelled" ? "failed" : "queued");
      const key = { operationId: job.id, generation: "7", leaseEpoch: "1" };
      const result =
        scenario === "missing"
          ? { outcome: "done" }
          : scenario === "cancelled"
            ? { outcome: "fail", turnOutcome: "denied" }
            : { outcome: "retry", turnOutcome: "deferred" };
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { event: "job_attempt", ...key },
        { event: "job_committed", ...key, ...result },
      ]);
    },
  );

  test("controlled nested claim reconciliation cannot confirm an outer rollback", async () => {
    const { db, sql, id, send } = await turnFixture();
    expect((await send()).status).toBe(202);
    await db.query("delete from account_turn_queue where sandbox_id=$1", [id]);
    const lines: string[] = [];
    const log = throwingSink(lines);
    await expect(
      sql.transaction!(async (tx) => {
        const store = createJobsStore({ ...tx, transaction: (work) => work(tx) }, ENCRYPTION_KEY);
        const runner = createJobsRunner(
          store,
          {
            turn_dispatch: {
              concurrency: 1,
              async run() {
                throw new Error("unexpected dispatch");
              },
            },
          },
          log,
          undefined,
          log,
        );
        expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
        await runner.drain();
        expect((await tx.query("select state from jobs where sandbox_id=$1", [id])).rows).toEqual([{ state: "done" }]);
        throw new Error("outer rollback");
      }),
    ).rejects.toThrow("outer rollback");
    expect((await sql.query("select state from jobs where sandbox_id=$1", [id])).rows).toEqual([{ state: "queued" }]);
    expect(lines.map((line) => JSON.parse(line).event)).toEqual(["job_attempt"]);
  });

  test.each(["rollback", "commit"] as const)(
    "controlled outer transaction defers worker completion until %s",
    async (end) => {
      const { db, people } = await database();
      const sql = bunLikeSql(db);
      const id = await createJobsStore(sql).enqueue("webhook", null, null, "outer", null, {
        orgId: people.org,
        maxAttempts: 2,
      });
      const lines: string[] = [];
      const log = throwingSink(lines);
      const outer = sql.transaction!(async (tx) => {
        const runner = createJobsRunner(
          createJobsStore(tx),
          {
            webhook: {
              concurrency: 1,
              async run() {
                return { status: "done" };
              },
            },
          },
          log,
          undefined,
          log,
        );
        expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
        await runner.drain();
        expect((await tx.query("select state from jobs where id=$1", [id])).rows).toEqual([{ state: "done" }]);
        expect(lines.map((line) => JSON.parse(line).event)).toEqual(["job_attempt"]);
        if (end === "rollback") throw new Error("outer rollback");
      });
      if (end === "rollback") await expect(outer).rejects.toThrow("outer rollback");
      else await outer;
      expect((await sql.query("select state from jobs where id=$1", [id])).rows).toEqual([
        { state: end === "rollback" ? "queued" : "done" },
      ]);
      expect(lines.map((line) => JSON.parse(line).event)).toEqual(
        end === "rollback" ? ["job_attempt"] : ["job_attempt", "job_committed"],
      );
    },
  );

  test("a scoped completion rolled back before the runner observes it stays unconfirmed", async () => {
    const { db, people } = await database();
    const sql = bunLikeSql(db);
    const id = await createJobsStore(sql).enqueue("webhook", null, null, "nested", null, {
      orgId: people.org,
      maxAttempts: 2,
    });
    const lines: string[] = [];
    const log = throwingSink(lines);
    await sql.transaction!(async (tx) => {
      const store = createJobsStore(scopedRuntimeSql(tx));
      const runner = createJobsRunner(
        {
          ...store,
          async complete(...args) {
            await tx.query("savepoint delivery");
            const completed = await store.complete(...args);
            await tx.query("rollback to savepoint delivery");
            return completed;
          },
        },
        {
          webhook: {
            concurrency: 1,
            async run() {
              return { status: "done" };
            },
          },
        },
        log,
        () => () => {},
        log,
      );
      expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
      await runner.drain();
    });
    expect((await sql.query("select state from jobs where id=$1", [id])).rows).toEqual([{ state: "leased" }]);
    expect(lines.map((line) => JSON.parse(line).event)).toEqual(["job_attempt"]);
  });

  test("an aborted webhook claim remains leased until takeover and records only interruption", async () => {
    const { db, people } = await database();
    const store = createJobsStore(bunLikeSql(db));
    const operationId = await store.enqueue("webhook", null, null, "delivery", null, {
      orgId: people.org,
      maxAttempts: 3,
    });
    const tick = new AbortController();
    const lines: string[] = [];
    const log = throwingSink(lines);
    const claims: Job[] = [];
    let deliveries = 0;
    const kinds = {
      webhook: {
        concurrency: 1,
        async run() {
          expect(await store.complete(claims[0]!, claims[0]!.lease_owner!, { status: "done" })).toBe(false);
          deliveries++;
          return { status: "done" as const };
        },
      },
    };
    const worker = () =>
      createJobsRunner(
        {
          ...store,
          async claimNext(...args) {
            const job = await store.claimNext(...args);
            if (job) claims.push(job);
            tick.abort();
            return job;
          },
        },
        kinds,
        log,
        undefined,
        log,
      );
    const first = worker();
    expect(await first.reconcileOne(tick.signal)).toBe(false);
    await first.drain();
    expect(deliveries).toBe(0);
    expect(await store.inspect(claims[0]!, claims[0]!.lease_owner!)).toBe("dispatch");
    await db.query("update jobs set lease_until='-infinity' where id=$1", [operationId]);
    const next = worker();
    expect(await next.reconcileOne(new AbortController().signal)).toBe(true);
    await next.drain();
    expect(deliveries).toBe(1);
    for (const claim of claims) expect(await store.complete(claim, claim.lease_owner!, { status: "done" })).toBe(false);
    const key = { operationId, generation: null };
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: "job_attempt", ...key, leaseEpoch: "1" },
      { event: "job_uncommitted", ...key, leaseEpoch: "1", outcome: "interrupted" },
      { event: "job_attempt", ...key, leaseEpoch: "2" },
      { event: "job_committed", ...key, leaseEpoch: "2", outcome: "done" },
    ]);
  });

  test("a replay and a replacement worker retain the original admitted job", async () => {
    const { db, sql, id, input, send, context, caller, lines, log } = await turnFixture();
    const response = await send();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "queued", requestId: input.request_id });
    const requestId = response.headers.get("x-request-id");
    const replay = await send();
    expect(replay.status).toBe(202);
    expect(replay.headers.get("x-request-id")).not.toBe(requestId);
    const readJob = async () =>
      (
        await db.query<{ id: string; input_hash: string; payload_enc: Uint8Array<ArrayBuffer> }>(
          "select j.id,q.input_hash,j.payload_enc from jobs j join account_turn_queue q using(sandbox_id) where j.sandbox_id=$1",
          [id],
        )
      ).rows;
    const before = await readJob();
    expect(before).toHaveLength(1);
    const { id: operationId, input_hash, payload_enc } = before[0]!;
    expect(input_hash).toBe(accountTurnInputDigest(input));
    expect(JSON.parse(await decryptSecret(payload_enc, ENCRYPTION_KEY))).toEqual({ requestId: input.request_id });

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const owners: (string | undefined)[] = [];
    const handler = createTurnDispatchJob(
      sql,
      ENCRYPTION_KEY,
      async () => ({
        id,
        requestId: input.request_id,
        promptId: "delivered",
        conversationId: "history",
        status: "running",
      }),
      () => 0,
    );
    const worker = () =>
      createJobsRunner(
        createJobsStore(sql, ENCRYPTION_KEY),
        {
          turn_dispatch: {
            ...handler,
            async run(job, context) {
              owners.push(job.lease_owner);
              if (job.lease_epoch === "1") {
                started.resolve();
                await release.promise;
                return { status: "done", outcome: { private: "private-result" } };
              }
              return handler.run(job, context);
            },
          },
        },
        log,
        () => () => {},
        log,
      );
    const tick = new AbortController().signal;
    const first = worker();
    expect(await first.reconcileOne(tick)).toBe(true);
    await started.promise;
    try {
      await db.query("update jobs set lease_until='-infinity' where id=$1", [operationId]);
      const replacement = worker();
      expect(await replacement.reconcileOne(tick)).toBe(true);
      await replacement.drain();
    } finally {
      release.resolve();
      await first.drain();
    }
    expect(owners).toHaveLength(2);
    expect(owners[0]).not.toBe(owners[1]);
    expect(await readJob()).toEqual(before);
    expect(await context.accountTurns.status(caller, id, input.request_id)).toEqual({ nativePromptId: "delivered" });
    const key = { operationId, generation: "7" };
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { event: "job_admitted", requestId, ...key },
      { event: "http_request", requestId },
      { event: "http_request", requestId: replay.headers.get("x-request-id") },
      { event: "job_attempt", ...key, leaseEpoch: "1" },
      { event: "job_attempt", ...key, leaseEpoch: "2" },
      { event: "job_committed", ...key, leaseEpoch: "2", outcome: "done", turnOutcome: "admitted" },
      { event: "job_uncommitted", ...key, leaseEpoch: "1", outcome: "stale" },
    ]);
    for (const value of ["private", input.request_id, input_hash]) expect(lines.join("")).not.toContain(value);
  });
});

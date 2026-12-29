import { describe, expect, test } from "bun:test";
import { createSqlAuthStore } from "@armada/auth";
import { type DockerSandboxStatus, officialSandboxImage, type Sql } from "@armada/core";
import { createSqlVaultStore } from "@armada/core/server";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import type { Caller } from "../src/caller.ts";
import { type ControlOptions, handleControlRequest } from "../src/control.ts";
import { createSqlData } from "../src/data.ts";
import { admitDockerDurableLaunch } from "../src/docker-durable-admission.ts";
import { createDockerDurableLaunch } from "../src/docker-durable-launch.ts";
import { DockerHostDenied } from "../src/docker-host-store.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { createDockerSandboxService } from "../src/docker-sandbox-service.ts";
import { hash } from "../src/durable-agents-store.ts";
import { createLaunchJob } from "../src/jobs/launch.ts";
import type { JobResult } from "../src/jobs/runner.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createSandboxAccountChange } from "../src/sandbox-account-change.ts";
import { configureTools } from "../src/sandbox-tool-handlers.ts";
import { callSharedTool } from "../src/tool-api.ts";
import type { ToolContext } from "../src/tools.ts";
import { queueMachineCreate } from "./docker-create.fixture.ts";
import { runDockerStop } from "./docker-stop.fixture.ts";
import { dockerWakeFixture } from "./docker-wake.fixture.ts";
import { publishedFailure, publishedResponse } from "./published-response.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
const schemas = {
  status: publishedResponse("sandbox/status"),
  wait: publishedResponse("sandbox/wait"),
  logs: publishedResponse("logs/read"),
  stop: publishedResponse("sandbox/stop"),
  failure: publishedFailure(),
};
const jwtFor = (sub: string) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;
const noFallback = () => Promise.reject(Error("Unexpected provider fallback"));
const readyUnsettled = { status: "ready", settled: false };
const startingUnsettled = { status: "starting", settled: false };
const waitUnsettled = { status: "ready", settled: false, timedOut: true };

async function admitDurableBacking(base: Awaited<ReturnType<typeof dockerWakeFixture>>, nowFn: () => number) {
  return base.store.transaction(async (tx) => {
    await base.store.set(tx, (await base.store.read(tx, base.actor, true))!, "waking", null, 7);
    const waking = (await base.store.read(tx, base.actor, true))!;
    const { sandbox } = await admitDockerDurableLaunch(tx, base.config, waking, nowFn);
    await base.store.set(tx, waking, "waking", sandbox.id);
    return sandbox.id;
  });
}

async function confirmedDurableFixture(checkPreCommitControls = false) {
  const seed = await seeded();
  const baseNowMs = Date.parse((await seed.db.query<{ now: string }>("select now()::text as now")).rows[0]!.now);
  const nowFn = () => baseNowMs;
  const base = await dockerWakeFixture(seed, nowFn);
  const { db, sql, jobs, hosts, config, hostId, hostToken, installationId, worker } = base;
  const { org: orgId, owner: ownerId } = seed.people;
  const key = config.encryptionKey;
  const owner = { userId: ownerId, orgId };
  await db.query("update docker_hosts set max_sandboxes=4,resource_policy_version=1 where id=$1", [hostId]);
  const id = await admitDurableBacking(base, nowFn);
  const machineId = hash(id);
  const poll = async () => {
    const h = [hostToken, installationId, "4.0.0", false, undefined, 1] as const;
    const t = [undefined, undefined, [], undefined] as const;
    const f = [false, false, false, true, undefined] as const;
    return (await hosts.pollHost(...h, ...t, ...f, { supportsDurableVolume: true, createBootstrap: true })).job;
  };
  const ack = (intent: { requestId: string; operation: string }) =>
    hosts.complete(hostToken, installationId, {
      requestId: intent.requestId,
      outcome: "completed",
      ...(intent.operation === "create" && { machineId }),
    });
  const stepLaunch = async (expected: JobResult["status"]) => {
    await db.query("update jobs set run_after='-infinity' where kind='launch' and state='queued'");
    const job = (await jobs.claim("launch", worker, 30, 1))!;
    const manifest = { runtime: { sha256: "b".repeat(64), bytes: 42 }, harnesses: {} };
    const result = await createLaunchJob({
      dockerDurable: createDockerDurableLaunch(sql, config, manifest, nowFn),
    }).run(job, {
      signal: new AbortController().signal,
      canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
      handoffGeneration: () => Promise.reject(new Error("unexpected handoff")),
    });
    expect(result.status).toBe(expected);
    expect(await jobs.complete(job, worker, result)).toBe(true);
  };
  await stepLaunch("retry");
  const createJob = (await poll())!;
  expect(createJob.operation).toBe("create");
  await ack(createJob);
  await stepLaunch("retry");
  const bootJob = (await poll())!;
  if (bootJob.operation !== "bootstrap") throw Error("missing bootstrap");
  await ack(bootJob);
  await createRuntimeEnrolments(sql, key).enrol(bootJob.bootstrap.enrolmentToken);
  expect(
    (
      await db.query<{ status: string }>(
        "select public.project_sandbox_status(id,org_id,lifecycle_generation,status)::text as status from sandboxes where id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ status: "starting" }]);
  if (checkPreCommitControls) {
    const preControls = createDockerSandboxControls(sql, key);
    const ownerCaller: Caller = { userId: ownerId, orgs: [{ orgId, role: "member" }], via: "service" };
    expect(await preControls.invoke(ownerCaller, "status", { id })).toMatchObject({
      handled: true,
      result: startingUnsettled,
    });
    expect(await preControls.invoke(ownerCaller, "logs", { id })).toMatchObject({
      handled: true,
      result: { settled: false, threadStatus: { status: "starting" } },
    });
  }
  await stepLaunch("done");
  const { rows } = await db.query(
    `select s.status, s.lifecycle_generation::int as gen, j.state,
       j.outcome ? 'docker_issuer_fence' as fenced, not (j.outcome ? 'docker_receipt') as no_receipt,
       r.runtime_hash is not null and r.docker_issuer_fence=j.outcome->>'docker_issuer_fence' as enrolled
     from sandboxes s
     join jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation and j.kind='launch'
     join runtime_enrolments r on r.sandbox_id=s.id and r.lifecycle_generation=s.lifecycle_generation
     where s.id=$1`,
    [id],
  );
  expect(rows).toEqual([{ status: "ready", gen: 1, state: "done", fenced: true, no_receipt: true, enrolled: true }]);

  const authStore = createSqlAuthStore(sql);
  const vault = createSqlVaultStore(sql);
  const creds = launchCredentials(vault, key);
  const accountTurns = createAccountTurnQueue(sql, key);
  let nowMs = baseNowMs;
  const defaultClock = {
    now: () => nowMs,
    async wait(ms: number) {
      nowMs += Math.max(ms, 1000);
    },
  };
  const makeSurface = (controlClock = defaultClock, timeoutMs = 250) => {
    const dockerControls = createDockerSandboxControls(sql, key, {
      clock: controlClock,
      timeoutMs,
      sendEnabled: true,
    });
    let activeUserId = ownerId;
    const options: ControlOptions = {
      authStore,
      store: vault,
      encryptionKey: key,
      data: createSqlData(sql),
      dockerControls,
      accountTurns,
      credentialBindingRecovery: createSandboxAccountChange(sql, creds),
      providers: { resolve: noFallback },
      now: () => new Date(controlClock.now()),
      supabase: {
        supabaseUrl: "https://project.supabase.co",
        anonKey: "fixture",
        fetch: async () => Response.json({ id: activeUserId }),
      },
    };
    const send = async (
      method: "POST" | "DELETE",
      path: string,
      body?: Record<string, unknown>,
      userId = ownerId,
      org = orgId,
    ) => {
      activeUserId = userId;
      const url = method === "DELETE" ? `${PUBLIC_URL}/api/v1/${path}?org=${org}` : `${PUBLIC_URL}/api/v1/${path}`;
      const res = await handleControlRequest(
        new Request(url, {
          method,
          headers: { authorization: `Bearer ${jwtFor(userId)}`, ...(body && { "content-type": "application/json" }) },
          ...(body && { body: JSON.stringify({ org, ...body }) }),
        }),
        options,
      );
      return { status: res!.status, json: (await res!.json()) as Record<string, unknown> };
    };
    const post = (path: string, body: Record<string, unknown>, userId = ownerId, org = orgId) =>
      send("POST", path, body, userId, org);
    const ownerCaller: Caller = { userId: ownerId, orgs: [{ orgId, role: "member" }], via: "service" };
    const ctx: ToolContext = {
      caller: ownerCaller,
      data: createSqlData(sql)(ownerCaller),
      dockerControls,
      accountTurns,
      launchCredentials: creds,
      exposedSecrets: async () => [],
      provider: noFallback,
      now: () => new Date(controlClock.now()),
      sleep: (ms) => controlClock.wait(ms),
      liveStatusBudget: () => new AbortController().signal,
    };
    const mcp = new Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>();
    configureTools(ctx, "mcp", undefined, (name, _cfg, invoke) => {
      mcp.set(name, invoke as (input: Record<string, unknown>) => Promise<CallToolResult>);
    });
    const parse = async (kind: keyof typeof schemas, path: string, body: Record<string, unknown>, userId = ownerId) => {
      const res = await post(path, body, userId);
      expect(res.status).toBe(kind === "failure" ? 409 : 200);
      return schemas[kind].parse(res.json);
    };
    return {
      dockerControls,
      ownerCaller,
      post,
      parse,
      del: (sandboxId: string) => send("DELETE", `sandboxes/${sandboxId}`),
      restWait: (args: Record<string, unknown>) => callSharedTool(ctx, "wait", args),
      mcpCall: (name: string, args: Record<string, unknown>) => mcp.get(name)!(args),
    };
  };
  const counts = async () =>
    (
      await db.query<{
        commands: number;
        stops: number;
        host_jobs: number;
        transitions: number;
        turns: number;
        cred: string | null;
      }>(
        `select (select count(*)::int from runtime_commands where sandbox_id=$1) as commands,
           (select count(*)::int from jobs where sandbox_id=$1 and kind='stop') as stops,
           (select count(*)::int from docker_host_jobs where bound_sandbox_id=$1) as host_jobs,
           (select count(*)::int from sandbox_transitions where sandbox_id=$1) as transitions,
           (select count(*)::int from account_turn_queue where sandbox_id=$1) as turns,
           (select credential_id::text from sandboxes where id=$1) as cred`,
        [id],
      )
    ).rows[0]!;
  return {
    ...base,
    id,
    key,
    baseNowMs,
    owner,
    people: seed.people,
    openaiCredentialId: seed.openaiCredentialId,
    poll,
    ack,
    makeSurface,
    counts,
  };
}

describe("durable Docker backing server controls (Step 1)", () => {
  test("authorized Docker read uses indexed lookup on durable_agent_sandboxes at meaningful cardinality", async () => {
    const seed = await seeded();
    const baseNowMs = Date.parse((await seed.db.query<{ now: string }>("select now()::text as now")).rows[0]!.now);
    const nowFn = () => baseNowMs;
    const f = await dockerWakeFixture(seed, nowFn);
    const { org: orgId, owner: ownerId } = seed.people;
    const id = await admitDurableBacking(f, nowFn);
    const templateId = (await f.db.query<{ id: string }>("select id from launch_templates limit 1")).rows[0]!.id;
    await f.db.query(
      `with rows as (select gen_random_uuid() as sid, gen_random_uuid() as aid, gen_random_uuid() as dgen, g from generate_series(1, 512) g),
       ins_sandboxes as (
         insert into sandboxes(id,org_id,owner_id,access_owner_id,provider,provider_sandbox_id,lifecycle_generation,
           docker_host_id,docker_installation_id,docker_generation,docker_image,harness,status,visibility,
           application_secret_tainted,effective_ttl_seconds,expires_at)
         select sid,$1::uuid,$2::uuid,$2::uuid,'docker',concat('armada-',$4::text,'-',$3::text,'-',sid::text,'-',dgen::text),1,$3::uuid,$4::uuid,dgen,$5,'codex','ready','private',true,3600,now()+interval '1 hour' from rows
       ), ins_actors as (
         insert into durable_agents(id,org_id,owner_id,provider,template_id,template_revision,external_ref,
           entrypoint,state_dir,volume_name,idle_timeout_seconds,status,generation,docker_host_id,docker_installation_id,actor_token_hash)
         select aid,$1::uuid,$2::uuid,'docker',$6::uuid,1,'card-'||g,'["/opt/actor"]'::jsonb,'/data/actor','vol-'||g,45,'sleeping',1,$3::uuid,$4::uuid,$7 from rows
       )
       insert into durable_agent_sandboxes(sandbox_id,actor_id,org_id,generation) select sid,aid,$1::uuid,1 from rows`,
      [orgId, ownerId, f.hostId, f.installationId, officialSandboxImage(), templateId, hash("cardinality")],
    );
    await f.db.exec("analyze public.sandboxes; analyze public.durable_agent_sandboxes;");

    let captured: { statement: string; params: unknown[] | undefined } | undefined;
    const spySql: Sql = {
      query: (statement, params) => {
        if (!captured && statement.includes("from public.sandboxes s join public.members m"))
          captured = { statement, params };
        return f.sql.query(statement, params);
      },
      ...(f.sql.transaction && { transaction: f.sql.transaction }),
    };
    await createDockerSandboxControls(spySql, f.config.encryptionKey).invoke(
      { userId: ownerId, orgs: [{ orgId, role: "member" }], via: "service" },
      "status",
      { id },
    );
    expect(captured?.statement).toContain("durable_agent_sandboxes");

    const explained = await f.db.query<{ "QUERY PLAN": Array<{ Plan: unknown }> }>(
      `explain (format json) ${captured!.statement}`,
      captured!.params,
    );
    const nodes: Array<{ "Node Type"?: string; "Relation Name"?: string; "Index Name"?: string }> = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== "object") return;
      const r = n as Record<string, unknown>;
      nodes.push(r);
      if (Array.isArray(r.Plans)) for (const child of r.Plans) walk(child);
    };
    walk(explained.rows[0]!["QUERY PLAN"][0]!.Plan);
    const indexed = nodes.some(
      (n) =>
        n["Relation Name"] === "durable_agent_sandboxes" &&
        n["Index Name"] === "durable_agent_sandboxes_pkey" &&
        ["Index Scan", "Index Only Scan"].includes(n["Node Type"] ?? ""),
    );
    const seq = nodes.some(
      (n) =>
        n["Node Type"] === "Seq Scan" && ["durable_agent_sandboxes", "sandboxes"].includes(n["Relation Name"] ?? ""),
    );
    expect({ indexed, seq }).toEqual({ indexed: true, seq: false });
  });

  test("live durable backing projects ready and stays unsettled across queued, dispatched, and acked events", async () => {
    const f = await confirmedDurableFixture();
    const { parse, restWait, mcpCall } = f.makeSurface();
    const assertLiveUnsettled = async (full: boolean) => {
      const before = await f.counts();
      expect(await parse("status", "sandbox/status", { id: f.id })).toMatchObject(readyUnsettled);
      expect(await parse("logs", "logs/read", { id: f.id, follow: true })).toMatchObject({
        settled: false,
        threadStatus: { status: "ready" },
      });
      expect(await parse("wait", "sandbox/wait", { id: f.id, timeout_seconds: 0 })).toMatchObject(waitUnsettled);
      expect((await mcpCall("stop", { id: f.id, after: true, timeout_seconds: 1 })).structuredContent).toEqual({
        id: f.id,
        status: "ready",
        timedOut: true,
      });
      const idle = await parse("failure", "sandbox/stop", {
        id: f.id,
        only_if_idle: true,
        request_id: crypto.randomUUID(),
      });
      expect(idle).toMatchObject({ error: { code: "conflict" } });
      if (full) {
        expect(schemas.wait.parse(await restWait({ id: f.id, timeout_seconds: 1 }))).toMatchObject(waitUnsettled);
        expect((await mcpCall("status", { id: f.id, wait: true, timeout_seconds: 1 })).structuredContent).toMatchObject(
          waitUnsettled,
        );
        expect((await mcpCall("logs", { id: f.id })).structuredContent).toMatchObject({
          settled: false,
          threadStatus: { status: "ready" },
        });
        expect((await mcpCall("stop", { id: f.id, only_if_idle: true, request_id: crypto.randomUUID() })).isError).toBe(
          true,
        );
      }
      expect(await f.counts()).toEqual(before);
    };

    const event = await f.enqueue("ev-1");
    expect(event.status).toBe("queued");
    await assertLiveUnsettled(true);

    let checkedDispatched = false;
    const call: NonNullable<Parameters<typeof f.step>[1]> = async (_, request, options) => {
      await options?.assertClaim?.(f.sql);
      let result: Record<string, unknown>;
      if (request.op === "health") result = { ready: true, durableActor: { actorId: f.actor.id } };
      else if (request.op === "deliverDurableEvent") {
        await assertLiveUnsettled(false);
        checkedDispatched = true;
        result = { id: request.event.id, status: "acked" };
      } else throw Error(`Unexpected op ${request.op}`);
      return {
        epoch: options!.expectedEpoch!,
        requestId: request.requestId,
        status: 200,
        body: { version: 1, requestId: request.requestId, result },
      };
    };
    await f.step(true, call);
    await f.step(true, call);
    expect(checkedDispatched).toBe(true);
    expect(await f.enqueue("ev-1")).toMatchObject({ id: event.id, status: "acked" });
    await assertLiveUnsettled(false);
  });

  test("preserves permissions, refuses mutating controls, and leaves ordinary Docker behavior unchanged", async () => {
    const f = await confirmedDurableFixture(true);
    const { post, parse, del } = f.makeSurface();
    const outsiderId = crypto.randomUUID();
    await f.db.query("insert into auth.users(id) values($1)", [outsiderId]);
    await f.db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [
      f.people.otherOrg,
      outsiderId,
    ]);

    expect(await parse("status", "sandbox/status", { id: f.id }, f.people.admin)).toMatchObject(readyUnsettled);
    expect(await parse("logs", "logs/read", { id: f.id, follow: true }, f.people.admin)).toMatchObject({
      settled: false,
      threadStatus: { status: "ready" },
    });
    for (const [userId, tokenOrg] of [
      [f.people.member, f.people.org],
      [outsiderId, f.people.otherOrg],
    ] as const) {
      for (const [path, body] of [
        ["sandbox/status", { id: f.id }],
        ["logs/read", { id: f.id }],
        ["sandbox/wait", { id: f.id, timeout_seconds: 0 }],
        ["sandbox/stop", { id: f.id, only_if_idle: true }],
      ] as const)
        expect((await post(path, body, userId, tokenOrg)).status).toBe(404);
    }

    const before = await f.counts();
    expect(before).toMatchObject({ turns: 0, cred: null });
    for (const [path, body, status, code] of [
      ["sandbox/bind-credential", { id: f.id, credentialId: f.openaiCredentialId }, 409, "conflict"],
      ["sandbox/exec", { id: f.id, command: "true", request_id: crypto.randomUUID() }, 409, "conflict"],
      ["sandbox/interrupt", { id: f.id, request_id: crypto.randomUUID() }, 409, "conflict"],
      ["sandbox/steer", { id: f.id, text: "hi", request_id: crypto.randomUUID() }, 409, "no_running_turn"],
      ["sandbox/send", { id: f.id, prompt: "hi", request_id: crypto.randomUUID() }, 502, "provider_unavailable"],
      ["sandbox/report", { id: f.id, prompt_id: crypto.randomUUID(), outcome: { state: "ready" } }, 409, "conflict"],
    ] as const) {
      const res = await post(path, body);
      expect(res.status).toBe(status);
      expect(schemas.failure.parse(res.json)).toMatchObject({ error: { code } });
    }
    const delRes = await del(f.id);
    expect(delRes.status).toBe(409);
    expect(schemas.failure.parse(delRes.json)).toMatchObject({ error: { code: "conflict" } });
    expect(await f.counts()).toEqual(before);

    const ordinaryOpts = {
      hostId: f.hostId,
      image: officialSandboxImage(),
      credentialId: f.openaiCredentialId,
      credentialVersion: 1,
    };
    const ordinaryPending = await queueMachineCreate(
      f.sql,
      f.key,
      f.owner,
      { ...ordinaryOpts, requestId: crypto.randomUUID() },
      f.installationId,
    );
    expect(await parse("status", "sandbox/status", { id: ordinaryPending.sandbox.id })).toMatchObject(
      startingUnsettled,
    );
    expect(await parse("logs", "logs/read", { id: ordinaryPending.sandbox.id, follow: true })).toMatchObject({
      settled: false,
      threadStatus: { status: "starting" },
    });
    const ordinaryReady = await createDockerSandboxService(f.sql).reserve(f.owner, {
      ...ordinaryOpts,
      requestId: crypto.randomUUID(),
      ttlSeconds: 3600,
    });
    await f.db.query("update sandboxes set status='ready' where id=$1", [ordinaryReady.id]);
    expect(await parse("status", "sandbox/status", { id: ordinaryReady.id })).toMatchObject({
      status: "ready",
      settled: true,
    });
    expect(await parse("logs", "logs/read", { id: ordinaryReady.id, follow: true })).toMatchObject({
      settled: true,
      threadStatus: { status: "ready" },
    });
    expect(await parse("wait", "sandbox/wait", { id: ordinaryReady.id, timeout_seconds: 0 })).toMatchObject({
      status: "ready",
      settled: true,
      timedOut: false,
    });
  });

  test("retained link, transactional idle-stop enforcement, manual stop replay, and terminal reads", async () => {
    const f = await confirmedDurableFixture();
    const { post, parse, dockerControls, ownerCaller } = f.makeSurface();
    const beforeDirect = await f.counts();
    await expect(f.hosts.enqueueStop(f.owner, f.id, crypto.randomUUID(), { idleSequence: "0" })).rejects.toBeInstanceOf(
      DockerHostDenied,
    );
    const manualIntent = {
      actor: f.owner,
      actorEpoch: "1",
      generation: 1,
      hostId: f.hostId,
      installationId: f.installationId,
      captureUntil: f.baseNowMs + 60_000,
    };
    const rollback = Symbol("rollback");
    let readManifestPending = false;
    await f.sql.transaction!(async (tx) => {
      await tx.query("delete from public.jobs where sandbox_id=$1 and kind='launch'", [f.id]);
      expect((await tx.query("select 1 from public.docker_launch_manifests where sandbox_id=$1", [f.id])).rows).toEqual(
        [],
      );
      expect(await f.hosts.lockStop(tx, f.id, manualIntent)).toEqual({ machineId: hash(f.id), generation: 1 });
      const observedTx: Sql = {
        query: (q, v) => {
          if (q.includes("docker_launch_manifests") && q.includes("result_enc is null")) readManifestPending = true;
          return tx.query(q, v);
        },
      };
      await expect(f.hosts.lockStop(observedTx, f.id, { ...manualIntent, idleSequence: "0" })).rejects.toBeInstanceOf(
        DockerHostDenied,
      );
      throw rollback;
    }).catch((error) => {
      if (error !== rollback) throw error;
    });
    expect(readManifestPending).toBe(false);
    expect(
      (await f.db.query("select state from public.jobs where sandbox_id=$1 and kind='launch'", [f.id])).rows,
    ).toEqual([{ state: "done" }]);
    expect(await f.counts()).toEqual(beforeDirect);

    await f.db.query("update durable_agents set status='sleeping',active_sandbox_id=null,generation=8 where id=$1", [
      f.actor.id,
    ]);
    expect(await parse("status", "sandbox/status", { id: f.id })).toMatchObject(startingUnsettled);
    expect(await parse("logs", "logs/read", { id: f.id, follow: true })).toMatchObject({
      settled: false,
      threadStatus: { status: "starting" },
    });
    expect(await parse("wait", "sandbox/wait", { id: f.id, timeout_seconds: 0 })).toMatchObject({
      status: "starting",
      settled: false,
      timedOut: true,
    });
    expect((await post("sandbox/stop", { id: f.id, only_if_idle: true, request_id: crypto.randomUUID() })).status).toBe(
      409,
    );

    await f.db.query("update durable_agents set status='running',active_sandbox_id=$2,generation=7 where id=$1", [
      f.actor.id,
      f.id,
    ]);
    expect(await parse("status", "sandbox/status", { id: f.id })).toMatchObject(readyUnsettled);
    const manualRequestId = crypto.randomUUID();
    expect((await post("sandbox/stop", { id: f.id, request_id: manualRequestId })).status).toBe(409);
    const afterManual = await f.counts();
    expect(afterManual.stops).toBe(1);
    expect(afterManual.transitions).toBeGreaterThan(beforeDirect.transitions);
    for (const rid of [undefined, crypto.randomUUID()])
      await expect(f.hosts.enqueueStop(f.owner, f.id, rid, { idleSequence: "0" })).rejects.toBeInstanceOf(
        DockerHostDenied,
      );
    expect(await f.counts()).toEqual(afterManual);

    let stepNow = f.baseNowMs;
    const replay = f.makeSurface(
      {
        now: () => stepNow,
        async wait(ms) {
          stepNow += ms;
          for (const op of ["stop", "delete"] as const) {
            expect((await runDockerStop(f.sql, f.key, f.id)).status).toBe("retry");
            const job = (await f.poll())!;
            expect(job.operation).toBe(op);
            await f.ack(job);
          }
          expect((await runDockerStop(f.sql, f.key, f.id)).status).toBe("done");
        },
      },
      500,
    );
    expect(await replay.parse("stop", "sandbox/stop", { id: f.id, request_id: manualRequestId })).toEqual({
      id: f.id,
      status: "stopped",
    });

    expect(await parse("wait", "sandbox/wait", { id: f.id, timeout_seconds: 0 })).toMatchObject({
      status: "stopped",
      settled: true,
      timedOut: false,
    });
    const seen: DockerSandboxStatus[] = [];
    await dockerControls.invoke(ownerCaller, "status", { id: f.id }, { onVisible: (s) => seen.push(s) });
    expect(seen[0]).toMatchObject({ status: "stopped", settled: true });

    await f.db.query("update sandboxes set status='failed',stopped_at=null where id=$1", [f.id]);
    seen.length = 0;
    const failedRead = await dockerControls.invoke(
      ownerCaller,
      "status",
      { id: f.id },
      { onVisible: (s) => seen.push(s) },
    );
    expect(seen[0]).toMatchObject({ status: "failed", settled: false });
    expect(failedRead).toMatchObject({ handled: true, result: { status: "failed", settled: true } });

    await f.db.query("update sandboxes set status='deleted',deleted_at=now() where id=$1", [f.id]);
    expect(await dockerControls.invoke(ownerCaller, "status", { id: f.id })).toMatchObject({
      handled: true,
      result: { status: "deleted", settled: true },
    });
  });
});

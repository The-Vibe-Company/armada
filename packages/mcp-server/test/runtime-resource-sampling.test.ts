import { expect, test } from "bun:test";
import { createMemoryAuthStore } from "@armada/auth";
import type { ProviderResourceObservation, ResourceAdviceResponse } from "@armada/core";
import { createSqlVaultStore } from "@armada/core/server";
import { type Machine, scopeKey } from "@armada/provider-modal";
import { insertSandboxFixture } from "../../core/test/sandbox.fixture.ts";
import { dispatchControlCommand } from "../src/control-dispatch.ts";
import { createSqlData } from "../src/data.ts";
import { installModalLaunchHandoff } from "../src/modal-launch-handoff.ts";
import { controlRoutes } from "../src/modules.ts";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeResourceSampler } from "../src/runtime-resource-sampling.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY } from "./support.ts";

const database = rowOnlyDatabase();

async function fixture() {
  const { db, people } = await database();
  const sql = bunLikeSql(db);
  const scope = {
    userId: people.owner,
    orgId: people.org,
    visibility: "private" as const,
    binding: { workspace: "workspace", environment: "main", appId: "app" },
  };
  const caller = {
    userId: people.owner,
    orgs: [{ orgId: people.org, role: "member" as const }],
    via: "service" as const,
  };
  const golden = (
    await sql.query<{ id: string }>(
      `insert into goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id,config)
     values ($1,$2,'runtime-sample','private','modal','master','image','workspace','main','app','{"repos":[],"init":[]}') returning id`,
      [people.org, people.owner],
    )
  ).rows[0]!;
  await sql.query(
    `insert into modal_server_apps(org_id,authority,authority_scope,authority_owner_id,app_name,app_id,environment)
    values ($1,'owner','user',$2,'fixture','app','main')`,
    [people.org, people.owner],
  );
  const id = crypto.randomUUID();
  await insertSandboxFixture(sql, {
    id,
    goldenId: golden.id,
    orgId: people.org,
    ownerId: people.owner,
    provider: "modal",
    providerSandboxId: "logical-machine",
    status: "ready",
    harness: "codex",
    modalTransport: "dialout",
    model: "fixture",
    reasoningEffort: "medium",
    visibility: "private",
  });
  await sql.query("update sandboxes set lifecycle_generation=11 where id=$1", [id]);
  const machine: Machine = {
    info: {
      id: "logical-machine",
      name: id,
      state: "ready",
      providerState: "active",
      labels: {},
      createdAt: new Date(0),
      expiresAt: new Date(86400000),
    },
    physicalId: "restored-vm",
    generation: 3,
    physicalName: "sample",
    phase: "active",
    ttlSeconds: 600,
    golden: false,
    commonRuntime: true,
    runtimePolicy: "explicit-vm-v1",
    runtimeStartAttempted: true,
    launchUserId: scope.userId,
    managementAuthority: { credentialScope: "user", credentialOwnerId: scope.userId },
    sourceImage: { scopeKey: scopeKey(scope), name: "fixture", imageId: "image" },
    runtimeEvidence: { version: 1, runtime: "vm", physicalId: "restored-vm", generation: 3 },
  };
  await installModalLaunchHandoff(sql, { scope, record: machine });
  const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY);
  const enrol = async () =>
    authority.enrol(
      (await authority.issue({ ownerId: people.owner, sandboxId: id, configuration: {} })).enrolmentToken,
    );
  const active = await enrol();
  const data = createSqlData(sql);
  const sandbox = (await data(caller).sandboxes.get(id))!;
  const store = data(caller).resourceObservations!;
  let time = Date.parse("2026-11-09T12:00:00Z");
  const now = () => new Date(time);
  const reading = {
    version: 1 as const,
    bootId: crypto.randomUUID(),
    captureDurationMs: 5,
    uptimeMs: 10000,
    cpuTotalTicks: 1000,
    cpuBusyTicks: 100,
    cpuLogicalCpus: 2,
    cpuStealTicks: 0,
    cpuPressureSomeUsec: 0,
    memoryTotalBytes: 4 * 1024 ** 3,
    memoryAvailableBytes: 3 * 1024 ** 3,
    oomKills: 0,
  };
  const observed: ProviderResourceObservation = {
    version: 1,
    providerSandboxId: "logical-machine",
    physicalId: "restored-vm",
    generation: "3",
    scope: "dedicated-vm",
    runtimeProvenance: "modal-explicit-vm-v1",
    reading,
    limitations: ["sampled-memory-not-peak", "hypervisor-throttling-unavailable"],
  };
  const requests: string[] = [];
  const commands = createRuntimeCommands(authority, ENCRYPTION_KEY, {
    now: () => time,
    wait: async () => {},
  });
  const sample = createRuntimeResourceSampler(sql, ENCRYPTION_KEY, {
    timeout: () => new AbortController().signal,
    now: () => time,
    async wait() {
      const command = (await commands.next(active.runtimeToken, active.epoch)).command;
      if (!command) throw Error("No delivered command");
      requests.push(command.op);
      await commands.complete(active.runtimeToken, active.epoch, {
        epoch: active.epoch,
        requestId: command.requestId,
        status: 200,
        body: { version: 1, requestId: command.requestId, result: reading },
      });
    },
  });
  const hosts: string[] = [];
  const options = {
    runtimeResourceSample: sample,
    authStore: createMemoryAuthStore(),
    store: createSqlVaultStore(sql),
    data,
    encryptionKey: ENCRYPTION_KEY,
    supabase: { supabaseUrl: "https://unused.test", anonKey: "test" },
    providers: {
      resolve: async () => {
        hosts.push(id);
        throw Error("Unexpected host call");
      },
    },
    now,
  };
  const advice = async () =>
    ((await dispatchControlCommand(controlRoutes, "sandbox/advice", caller, { id }, options)) as ResourceAdviceResponse)
      .advice;
  return {
    sample,
    sql,
    store,
    id,
    sandbox,
    caller,
    requests,
    hosts,
    advice,
    authority,
    commands,
    enrol,
    reading,
    observed,
    now,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("Modal advice binds an authenticated VM sample to the physical incarnation after resume", async () => {
  const f = await fixture();
  expect(await f.advice()).toMatchObject({
    scope: { size: null, project: null },
    recommendedSize: null,
    sampled: { points: 1, memoryMaxObservedBytes: 1024 ** 3 },
  });
  expect((await f.store.history(f.id, f.now())).targetObservation?.observation).toEqual(f.observed);
  await f.advice();
  f.advance(10000);
  f.reading.uptimeMs += 10000;
  f.reading.cpuBusyTicks += 100;
  f.reading.cpuTotalTicks += 1000;
  expect((await f.advice()).sampled).toMatchObject({ points: 2, intervals: 1, allActivityCpuAverageBusyCores: 0.2 });
  expect(f.requests).toEqual(["resourceObservation", "resourceObservation"]);
  expect(f.hosts).toEqual([]);
});

test("a Modal observation cannot be appended without an authenticated binding", async () => {
  const f = await fixture();
  const token = (await f.store.claim(f.id, f.now()))!;
  await expect(f.store.append(f.id, f.observed, f.now(), token)).rejects.toMatchObject({ code: "conflict" });
});

test.each([
  ["missing policy", "record-'runtimePolicy'"],
  ["different physical ID", 'record || \'{"physicalId":"changed"}\'::jsonb'],
  ["stale generation", "record || '{\"generation\":4}'::jsonb"],
  ["quiescence", "record || '{\"quiesced\":true}'::jsonb"],
  ["unmatched source", "record-'sourceImage'"],
  ["wrong authority", "record-'managementAuthority'"],
  ["missing evidence", "record-'runtimeEvidence'"],
  ["golden builder", "record || '{\"golden\":true}'::jsonb"],
] as const)("Modal sampling refuses %s before dispatch", async (_reason, expression) => {
  const f = await fixture();
  await f.sql.query(`update modal_machines set record=${expression} where id=$1`, [f.sandbox.providerSandboxId]);
  expect((await f.advice()).sampled.points).toBe(0);
  expect(f.requests).toEqual([]);
  expect(f.hosts).toEqual([]);
});

test.each(["epoch", "physical identity", "checkpoint", "deadline", "revocation", "modified counters"] as const)(
  "a change to %s before persistence invalidates the sampled point",
  async (change) => {
    const f = await fixture();
    const admission = (await f.store.claim(f.id, f.now()))!;
    const sample = await f.sample(f.caller, f.sandbox, admission);
    if (!sample) throw Error("Expected a reading");
    if (change === "epoch") await f.enrol();
    if (change === "physical identity")
      await f.sql.query(
        `update modal_machines set record=jsonb_set(jsonb_set(record,'{physicalId}','"new-vm"'),'{runtimeEvidence,physicalId}','"new-vm"') where id=$1`,
        [f.sandbox.providerSandboxId],
      );
    if (change === "checkpoint")
      await f.sql.query(
        `insert into runtime_checkpoints(sandbox_id,epoch,request_id)
        select sandbox_id,epoch,gen_random_uuid() from runtime_enrolments where sandbox_id=$1`,
        [f.id],
      );
    if (change === "deadline") f.advance(5000);
    if (change === "revocation")
      await f.sql.query("delete from members where org_id=$1 and user_id=$2", [f.sandbox.orgId, f.caller.userId]);
    if (change === "modified counters") sample.observation.reading.cpuBusyTicks = 1;
    await expect(f.store.append(f.id, sample.observation, f.now(), admission, sample.current)).rejects.toMatchObject({
      code: change === "revocation" ? "not_found" : "conflict",
    });
    expect((await f.sql.query("select 1 from resource_observations where sandbox_id=$1", [f.id])).rows).toEqual([]);
  },
);

test("malformed guest counters cannot add advice data or supply their own VM identity", async () => {
  const f = await fixture();
  Object.assign(f.reading, { physicalId: "untrusted" });
  expect((await f.advice()).sampled.points).toBe(0);
  expect(f.requests).toEqual(["resourceObservation"]);
});

test("cancelled advice never dispatches a resource command", async () => {
  const f = await fixture();
  const admission = (await f.store.claim(f.id, f.now()))!;
  await expect(f.sample(f.caller, f.sandbox, admission, AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
  expect((await f.sql.query("select 1 from runtime_commands where sandbox_id=$1", [f.id])).rows).toEqual([]);
});

test.each(["client", "deadline"])("a stalled owner lookup respects %s cancellation before dispatch", async (source) => {
  const f = await fixture();
  const token = (await f.store.claim(f.id, f.now()))!;
  const client = new AbortController();
  const deadline = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const sample = createRuntimeResourceSampler(
    {
      query: f.sql.query,
      async transaction(work) {
        entered.resolve();
        await release.promise;
        try {
          return await f.sql.transaction!(work);
        } finally {
          drained.resolve();
        }
      },
    },
    ENCRYPTION_KEY,
    {
      now: () => f.now().getTime(),
      wait: async () => {
        throw Error("Unexpected dispatch");
      },
      timeout(ms) {
        expect(ms).toBe(5000);
        return deadline.signal;
      },
    },
  );
  const attempt = sample(f.caller, f.sandbox, token, client.signal);
  try {
    await entered.promise;
    if (source === "deadline") deadline.abort();
    else client.abort();
    await expect(attempt).rejects.toMatchObject({ code: "conflict" });
  } finally {
    release.resolve();
    await drained.promise;
  }
  expect((await f.sql.query("select 1 from runtime_commands where sandbox_id=$1", [f.id])).rows).toEqual([]);
});

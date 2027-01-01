import { expect, spyOn, test } from "bun:test";
import { OUTPUT_MAX_ORG_BYTES } from "@armada/core";
import {
  OutputCollectionError,
  type OutputFile,
  type Provider,
  readCollectorEntries,
  type Sql,
} from "@armada/core/server";
import { createJobsStore, JOBS_WAKE } from "../src/jobs/store.ts";
import { remainingOutputOrgBytes } from "../src/output-transfers.ts";
import { settleModalStop, transitionSandbox } from "../src/sandbox-lifecycle.ts";
import {
  captureFinalOutputs,
  createSandboxOutputs,
  enqueueStopOutput,
  stageStopOutputs,
} from "../src/sandbox-outputs.ts";
import { startServerWorkers } from "../src/server-workers.ts";
import { runtimeWakes } from "../src/wake-bus.ts";
import { outputJobFixture } from "./output-job.fixture.ts";
import { publishedGetResponse } from "./published-response.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const database = rowOnlyDatabase();
const KEY = Buffer.alloc(32, 7).toString("base64");
const signal = () => new AbortController().signal;
const file = (name: string, text: string): OutputFile => ({ name, bytes: new Uint8Array(Buffer.from(text)) });

async function fixture(options: { boatId: string; boatRuntime?: boolean } = { boatId: "output_fixture" }) {
  const { db, people } = await database();
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime)
    select $1,id,org_id,owner_id,$2,'codex','ready',$3 from goldens
    where owner_id=$4 and visibility='private' limit 1`,
    [id, options.boatId, options.boatRuntime === true, people.owner],
  );
  const sql: Sql = {
    query: (q, p) => db.query(q, p),
    transaction: async (work) => {
      await db.exec("begin");
      try {
        const result = await work(sql);
        await db.exec("commit");
        return result;
      } catch (e) {
        await db.exec("rollback");
        throw e;
      }
    },
  };
  return { db, people, id, sql };
}

test("a launch burst seeds bounded periodic batches with one statement and wake per nonempty sweep", async () => {
  const { db, sql, id } = await fixture();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,created_at)
     select gen_random_uuid(),golden_id,org_id,owner_id,'burst_' || n,harness,'ready',created_at + n * interval '1 second'
     from sandboxes cross join generate_series(1,129) n where id=$1`,
    [id],
  );
  let queries = 0;
  const counted: Sql = {
    query: (q, p) => {
      queries++;
      return sql.query(q, p);
    },
  };
  const jobs = createJobsStore(counted);
  const service = createSandboxOutputs(counted, KEY, async () => ({}));
  const sweep = () => service.enqueueCaptures(jobs, signal());
  const tally = async () =>
    (
      await db.query(
        `select count(*)::int as total,count(*) filter (where s.boat_id='burst_129')::int as newest
     from jobs j join sandboxes s on s.id=j.sandbox_id where j.kind='outputs_capture'`,
      )
    ).rows[0];
  let wakes = 0;
  const unsubscribe = runtimeWakes.subscribe(JOBS_WAKE, () => wakes++);
  try {
    await service.enqueueCaptures(jobs, AbortSignal.abort());
    await createSandboxOutputs(counted, undefined, async () => ({})).enqueueCaptures(jobs, signal());
    expect(queries).toBe(0);
    await sweep();
    expect(await tally()).toEqual({ total: 128, newest: 0 });
    expect([queries, wakes]).toEqual([1, 1]);
    await sweep();
    await sweep();
    expect(await tally()).toEqual({ total: 130, newest: 1 });
    expect([queries, wakes]).toEqual([3, 2]);
  } finally {
    unsubscribe();
  }
});

test("periodic scheduling keeps earlier job keys and skips stop, tainted and unsupported generations", async () => {
  const { db, sql, id, people } = await fixture();
  const jobs = createJobsStore(sql);
  const service = createSandboxOutputs(sql, KEY, async () => ({}));
  const seed = await jobs.enqueue("outputs_capture", id, 1, "periodic", null, {
    orgId: people.org,
    maxAttempts: 2147483646,
  });
  const stopping = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,application_secret_tainted,outputs_failure_reasons)
     select case when n=1 then $2::uuid else gen_random_uuid() end,golden_id,org_id,owner_id,'excluded_' || n,harness,'ready',n=2,
       case when n=3 then array['collector_unsupported'] else '{}'::text[] end
     from sandboxes cross join generate_series(1,3) n where id=$1`,
    [id, stopping],
  );
  await jobs.enqueue("stop", stopping, 1, "stop", null, {
    orgId: people.org,
    maxAttempts: 1,
    deadline: new Date("2099-01-01"),
  });
  await service.enqueueCaptures(jobs, signal());
  expect((await db.query("select id from jobs where kind='outputs_capture'")).rows).toEqual([{ id: seed }]);
  await db.query("update sandboxes set lifecycle_generation=2 where id=$1", [id]);
  await service.enqueueCaptures(jobs, signal());
  expect(
    (await db.query("select sandbox_id,idem_key from jobs where kind='outputs_capture' and generation=2")).rows,
  ).toEqual([
    { sandbox_id: id, idem_key: JSON.stringify(["internal", people.org, "outputs_capture", id, 2, "periodic"]) },
  ]);
});

async function admitStop(sql: Sql, id: string, status: "stopping" | "failed") {
  await sql.query(
    `update sandboxes set status=$2, stop_requested_at=now(), stop_generation=stop_generation+1,
       lifecycle_generation=lifecycle_generation+1 where id=$1`,
    [id, status],
  );
}

/** A stand-in for live reads only. */
function disks() {
  const state = {
    live: [] as OutputFile[],
    stopped: false,
    // Set: reads hang like an SDK call that ignores cancellation, until released.
    hold: null as Promise<void> | null,
    entered: () => {},
    reads: 0,
  };
  const provider = {
    id: "boat",
    get: async (sandboxId: string) => ({ id: sandboxId, state: state.stopped ? "stopped" : "ready" }),
    interrupt: async () => {},
    exec: async () => ({ detached: false, exitCode: 0, timedOut: false, truncated: false, stderr: "", stdout: "{}" }),
    readOutputs: async () => {
      state.reads++;
      state.entered();
      if (state.hold) await state.hold;
      return state.stopped ? null : state.live;
    },
  } as unknown as Provider;
  return { state, provider };
}

/** One worker-lane pass plus its background sample (the lane itself never waits for the read). */
async function sample(service: ReturnType<typeof outputJobFixture>) {
  const claimed = await service.reconcileOne(signal());
  await service.drain();
  return claimed;
}

const routeFor = (service: ReturnType<typeof outputJobFixture>, userId: string, orgId: string) =>
  service.route(async () => ({ ok: true, caller: { userId, via: "service", orgs: [{ orgId, role: "member" }] } }));

test("collected outputs survive stop, deduplicate webhook events and enforce interior authorization", async () => {
  const { db, people, id, sql } = await fixture();
  await db.query(
    `insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)`,
    [people.org, new Uint8Array([1])],
  );
  const { state, provider } = disks();
  state.live = [file("memo.pdf", "document")];
  let probes = 0;
  const service = outputJobFixture(sql, KEY, async () => ({
    readOutputs: provider.readOutputs!,
    async probeOutputs() {
      probes++;
      return true;
    },
  }));
  expect(await sample(service)).toBe(true);
  await db.query(`update jobs set run_after=now() where sandbox_id=$1`, [id]);
  expect(await sample(service)).toBe(true);
  expect(probes).toBe(1);
  expect(
    (await db.query(`select 1 from outbound_webhook_deliveries where payload->>'type'='sandbox.output.available'`))
      .rows,
  ).toHaveLength(1);
  await db.query(`update sandboxes set status='stopped',stopped_at=now()-interval '15 days' where id=$1`, [id]);
  await db.query("update jobs set run_after=now() where sandbox_id=$1", [id]);
  expect(await sample(service)).toBe(true);
  expect(await sample(service)).toBe(false);
  expect(state.reads).toBe(2);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  const route = routeFor(service, people.owner, people.org);
  expect(await (await route(new Request(url)))?.json()).toMatchObject({ directory: "/home/user/outputs" });
  const response = await route(new Request(`${url}/memo.pdf`));
  expect(response?.status).toBe(200);
  expect(response?.headers.get("content-type")).toBe("application/pdf");
  expect(await response?.text()).toBe("document");
  // The list and a refusal parse with the published OpenAPI contract.
  const list = await routeFor(service, people.owner, people.org)(new Request(url));
  expect(publishedGetResponse("sandboxes/{id}/outputs", "200").parse(await list?.json())).toMatchObject({
    directory: "/home/user/outputs",
    files: [{ name: "memo.pdf", size: 8 }],
  });
  const refused = await routeFor(service, people.member, people.org)(new Request(url));
  expect(refused?.status).toBe(404);
  expect(publishedGetResponse("sandboxes/{id}/outputs", "404").safeParse(await refused?.json()).success).toBe(true);
  expect((await routeFor(service, people.owner, crypto.randomUUID())(new Request(url)))?.status).toBe(404);
  // Only a well-formed UUID reaches the uuid-typed query; anything else is not this route.
  const malformed = `https://armada.example/api/v1/sandboxes/${"-".repeat(36)}/outputs`;
  expect(await routeFor(service, people.owner, people.org)(new Request(malformed))).toBeNull();
});

test("output dispatch preserves path, method, and range refusals", async () => {
  const { people, id, sql } = await fixture();
  const provider = { readOutputs: async () => [file("a b.txt", "document")] };
  const service = outputJobFixture(sql, KEY, async () => provider);
  await captureFinalOutputs(sql, provider, id, { key: KEY });
  const route = routeFor(service, people.owner, people.org);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  const download = `${url}/a%20b.txt`;

  expect(await route(new Request(`${url}/a/b.txt`))).toBeNull();
  expect(await route(new Request(`${url}/`))).toBeNull();
  const wrongMethod = await route(new Request(url, { method: "POST" }));
  expect(wrongMethod?.status).toBe(405);
  expect(await wrongMethod?.json()).toEqual({ error: "Use GET" });

  const invalidName = publishedGetResponse("sandboxes/{id}/outputs/{name}", "400");
  for (const segment of ["%ZZ", "a%2Fb.txt", "a%00b.txt"]) {
    const response = await route(new Request(`${url}/${segment}`));
    expect(response?.status).toBe(400);
    expect(invalidName.parse(await response?.json())).toEqual({ error: "invalid_name" });
  }
  for (const range of ["bytes=-", "bytes=1-0", "bytes=8-", "bytes=0-1,2-3", "bytes=0-9007199254740992"]) {
    const response = await route(new Request(download, { headers: { range } }));
    expect(response?.status).toBe(416);
    expect(response?.headers.get("content-range")).toBe("bytes */8");
    expect(response?.body).toBeNull();
  }
  for (const [range, expected] of [
    ["bytes=-3", "ent"],
    ["bytes=6-", "nt"],
  ] as const) {
    const response = await route(new Request(download, { headers: { range } }));
    expect(response?.status).toBe(206);
    expect(await response?.text()).toBe(expected);
  }
  const changed = await route(new Request(download, { headers: { range: "bytes=-", "if-range": '"stale"' } }));
  expect(changed?.status).toBe(200);
  expect(await changed?.text()).toBe("document");
});

test.each([
  [
    "interrupted launch",
    "status='failed',stopped_at=now(),transition_context=jsonb_build_object('actor','reconciler','code','launch_interrupted')",
  ],
  ["deleted", "status='deleted',deleted_at=now(),stopped_at=now()"],
  ["starting", "status='starting'"],
])("the worker skips %s sandboxes without contacting the provider", async (label, transition) => {
  const { db, id, sql } = await fixture();
  if (label === "interrupted launch") await db.query("update sandboxes set status='starting' where id=$1", [id]);
  await db.query(`update sandboxes set ${transition} where id=$1`, [id]);
  let resolutions = 0;
  const service = outputJobFixture(sql, KEY, async () => {
    resolutions++;
    return {};
  });
  expect(await sample(service)).toBe(false);
  expect(resolutions).toBe(0);
});

test("a missing live output directory is reported once and later files remain collectible", async () => {
  const { db, id, sql } = await fixture();
  let files: OutputFile[] | undefined;
  const provider = {
    readOutputs: async () => {
      if (!files) throw new OutputCollectionError("output_directory_missing");
      return files;
    },
  };
  const service = outputJobFixture(sql, KEY, async () => provider);
  const logs: unknown[] = [];
  const info = console.info;
  console.info = (line: string) => logs.push(JSON.parse(line));
  try {
    expect(await sample(service)).toBe(true);
    await captureFinalOutputs(sql, provider, id, { key: KEY });
    expect(logs).toEqual([
      {
        event: "sandbox_output_collection_empty",
        sandboxId: id,
        reason: "output_directory_missing",
        provider: "boat",
        status: "ready",
        attemptCount: 1,
      },
    ]);
  } finally {
    console.info = info;
  }
  files = [file("later.txt", "ready")];
  await db.query("update jobs set run_after=now() where sandbox_id=$1", [id]);
  expect(await sample(service)).toBe(true);
  expect((await db.query("select name from sandbox_outputs where sandbox_id=$1", [id])).rows).toEqual([
    { name: "later.txt" },
  ]);
});

test("an unsupported collector is reported once and skipped by both sampling and final capture", async () => {
  const { db, people, id, sql } = await fixture();
  let attempts = 0;
  let reads = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const provider = {
    async probeOutputs() {
      attempts++;
      entered.resolve();
      await release.promise;
      throw new OutputCollectionError("collector_unsupported");
    },
    async readOutputs() {
      reads++;
      throw new OutputCollectionError("collector_unsupported");
    },
  };
  const service = outputJobFixture(sql, KEY, async () => provider);
  const lines: unknown[] = [];
  const warn = console.warn;
  console.warn = (line) => lines.push(JSON.parse(line));
  try {
    expect(await service.reconcileOne(signal())).toBe(true);
    await entered.promise;
    // The first sample owns the probe, even when stop claims a separate scan.
    await captureFinalOutputs(sql, provider, id, { key: KEY });
    release.resolve();
    await service.drain();
    await db.query(`update jobs set run_after=now() where sandbox_id=$1`, [id]);
    expect(await sample(service)).toBe(true);
    await captureFinalOutputs(sql, provider, id, { key: KEY });
  } finally {
    release.resolve();
    await service.drain();
    console.warn = warn;
  }
  expect(attempts).toBe(1);
  expect(reads).toBe(1);
  expect(lines).toEqual([
    {
      event: "sandbox_output_final_capture_failed",
      sandboxId: id,
      reason: "collector_unsupported",
      provider: "boat",
      status: "ready",
    },
  ]);
  const route = routeFor(service, people.owner, people.org);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  expect(await (await route(new Request(url)))?.json()).toMatchObject({
    unavailable: "collector_unsupported",
    files: [],
  });
});

test("final capture publishes deliverables while the first periodic capability probe is in flight", async () => {
  const { people, id, sql } = await fixture();
  const probeEntered = Promise.withResolvers<void>();
  const probeReleased = Promise.withResolvers<boolean>();
  const provider = {
    async probeOutputs() {
      probeEntered.resolve();
      return probeReleased.promise;
    },
    async readOutputs() {
      return [file("final.txt", "deliverable")];
    },
  };
  const service = outputJobFixture(sql, KEY, async () => provider);
  try {
    expect(await service.reconcileOne(signal())).toBe(true);
    await probeEntered.promise;
    await captureFinalOutputs(sql, provider, id, { key: KEY });
    const route = routeFor(service, people.owner, people.org);
    const url = `https://armada.example/api/v1/sandboxes/${id}/outputs/final.txt`;
    expect(await (await route(new Request(url)))?.text()).toBe("deliverable");
  } finally {
    probeReleased.resolve(true);
    await service.drain();
  }
});

test("a stop before the first sample reads even when a capability probe would fail transiently", async () => {
  const { people, id, sql } = await fixture();
  let probes = 0;
  let reads = 0;
  const provider = {
    async probeOutputs(): Promise<boolean> {
      probes++;
      throw new OutputCollectionError("output_timeout");
    },
    async readOutputs() {
      reads++;
      return [file("memo.txt", "last deliverable")];
    },
  };
  const service = outputJobFixture(sql, KEY, async () => provider);
  await captureFinalOutputs(sql, provider, id, { key: KEY, signal: signal() });
  expect(probes).toBe(0);
  expect(reads).toBe(1);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs/memo.txt`;
  expect(await (await routeFor(service, people.owner, people.org)(new Request(url)))?.text()).toBe("last deliverable");
});

test("a final read that finds the collector unsupported records it without retrying", async () => {
  const { db, id, sql } = await fixture();
  let reads = 0;
  const provider = {
    async probeOutputs(): Promise<boolean> {
      throw Error("final capture must not probe");
    },
    async readOutputs(): Promise<OutputFile[]> {
      reads++;
      throw new OutputCollectionError("collector_unsupported");
    },
  };
  await captureFinalOutputs(sql, provider, id, { key: KEY, signal: signal() });
  // Known unavailable: a later stop skips the read entirely, adding no delay.
  await captureFinalOutputs(sql, provider, id, { key: KEY, signal: signal() });
  expect(reads).toBe(1);
  expect((await db.query(`select outputs_failure_reasons from sandboxes where id=$1`, [id])).rows[0]).toEqual({
    outputs_failure_reasons: ["collector_unsupported"],
  });
});

test("stop captures files written after the last sample, for native and enrolled-runtime sandboxes", async () => {
  const { db, people, id, sql } = await fixture({ boatId: "final_native" });
  const enrolled = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status,boat_runtime)
    select $1,golden_id,org_id,owner_id,'final_runtime','codex','ready',true from sandboxes where id=$2`,
    [enrolled, id],
  );
  const { state, provider } = disks();
  const previous = process.env.ARMADA_ENCRYPTION_KEY;
  process.env.ARMADA_ENCRYPTION_KEY = KEY;
  try {
    const service = outputJobFixture(sql, KEY, async () => provider);
    expect(await sample(service)).toBe(true);
    expect(await sample(service)).toBe(true);
    state.live = [file("final.pdf", "final")];
    for (const sandbox of [id, enrolled]) {
      await admitStop(sql, sandbox, "stopping");
      await captureFinalOutputs(sql, provider, sandbox, { key: KEY, signal: signal() });
    }
    for (const sandbox of [id, enrolled]) {
      const url = `https://armada.example/api/v1/sandboxes/${sandbox}/outputs/final.pdf`;
      const download = await routeFor(service, people.owner, people.org)(new Request(url));
      expect(download?.status).toBe(200);
      expect(await download?.text()).toBe("final");
    }
  } finally {
    if (previous === undefined) delete process.env.ARMADA_ENCRYPTION_KEY;
    else process.env.ARMADA_ENCRYPTION_KEY = previous;
  }
});

test("application-secret taint forbids output sampling, final capture, late persistence and download", async () => {
  const { db, people, id, sql } = await fixture({ boatId: "tainted_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.pdf", "secret")];
  const service = outputJobFixture(sql, KEY, async () => provider);
  // A snapshot captured before exposure is purged when taint commits.
  expect(await sample(service)).toBe(true);
  expect((await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows).toHaveLength(1);
  await db.query(`update sandboxes set application_secret_tainted=true where id=$1`, [id]);
  expect((await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows).toHaveLength(0);
  // Neither periodic sampling nor the stop-path final capture reads tainted disks.
  expect(await sample(service)).toBe(false);
  await captureFinalOutputs(sql, provider, id, { key: KEY });
  await db.query(`update sandboxes set status='stopped',stopped_at=now() where id=$1`, [id]);
  expect(await sample(service)).toBe(false);
  expect(state.reads).toBe(1);
  // A collector that started before taint cannot persist afterwards.
  await expect(
    db.query(`insert into sandbox_outputs(sandbox_id,name,digest,size,content_enc) values($1,'late','d',0,'\\x00')`, [
      id,
    ]),
  ).rejects.toThrow("Sandbox outputs unavailable");
  const route = routeFor(service, people.owner, people.org);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  expect((await route(new Request(url)))?.status).toBe(404);
  expect((await route(new Request(`${url}/memo.pdf`)))?.status).toBe(404);
});

test("taint committed after a sample claimed its row never reaches the provider read", async () => {
  const { db, id, sql } = await fixture({ boatId: "tainted_after_claim" });
  const { state, provider } = disks();
  state.live = [file("memo.pdf", "secret")];
  // Taint commits while the claimed sample resolves its provider.
  const service = outputJobFixture(sql, KEY, async () => {
    await db.query(`update sandboxes set application_secret_tainted=true where id=$1`, [id]);
    return provider;
  });
  expect(await sample(service)).toBe(true);
  expect(state.reads).toBe(0);
  expect((await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows).toHaveLength(0);
});

test("a failed or out-of-bounds read keeps the previous snapshot and never fails the shared worker tick", async () => {
  const { db, id, sql } = await fixture({ boatId: "failing_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.txt", "draft")];
  const service = outputJobFixture(sql, KEY, async () => provider);
  expect(await sample(service)).toBe(true);
  // A provider returning entries the collector cannot produce is refused at server admission.
  state.live = [file("../key", "x"), file("memo.txt", "replaced")];
  await db.query(`update jobs set run_after=now() where sandbox_id=$1`, [id]);
  expect(await sample(service)).toBe(true);
  expect((await db.query(`select name,size from sandbox_outputs where sandbox_id=$1`, [id])).rows).toEqual([
    { name: "memo.txt", size: 5 },
  ]);
});

function finishReleasedReads() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

test("a hanging provider read yields at the caller deadline, stays tracked and never persists late", async () => {
  const { db, id, sql } = await fixture({ boatId: "hanging_fixture" });
  const { state, provider } = disks();
  let admitted = false;
  state.live = [
    {
      get name() {
        admitted = true;
        return "memo.txt";
      },
      bytes: new TextEncoder().encode("late"),
    },
  ];
  let release = () => {};
  state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = () =>
    new Promise<void>((resolve) => {
      state.entered = resolve;
    });
  const rows = async () => (await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows;
  const service = outputJobFixture(sql, KEY, async () => provider);
  // Worker lane: it returns while the SDK promise is still pending, so the next lane (stop
  // reconciliation, webhooks) runs; the read stays tracked and cannot persist after its deadline.
  const deadline = new AbortController();
  let reading = entered();
  expect(await service.reconcileOne(deadline.signal)).toBe(true);
  await reading;
  deadline.abort();
  release();
  await service.drain();
  expect(await rows()).toHaveLength(0);
  // Stop path: the final capture is bounded the same way, so stop dispatch proceeds.
  state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = new AbortController();
  reading = entered();
  const capture = captureFinalOutputs(sql, provider, id, { key: KEY, signal: stop.signal });
  await reading;
  stop.abort();
  await expect(capture).rejects.toBeDefined();
  release();
  await finishReleasedReads();
  expect(admitted).toBe(false);
  expect(await rows()).toHaveLength(0);
  expect(state.reads).toBe(2);
});

async function stalledModalFixture() {
  const healthy = await fixture({ boatId: "healthy_boat" });
  const { db, people } = healthy;
  const golden = (
    await db.query<{ id: string }>(
      `insert into goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,
        modal_workspace,modal_environment,modal_app_id,config)
       values($1,$2,'stalled','private','modal','master','image','workspace','main','app','{"repos":[],"init":[]}')
       returning id`,
      [people.org, people.owner],
    )
  ).rows[0]!;
  const stalled = (
    await db.query<{ id: string }>(
      `insert into sandboxes(provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status)
       select 'modal','stalled_' || n,$1,$2,$3,'codex','ready' from generate_series(1,5) n returning id`,
      [golden.id, people.org, people.owner],
    )
  ).rows.map(({ id }) => id);
  const { state, provider } = disks();
  state.live = [file("memo.txt", "healthy")];
  const names = async () => (await db.query("select sandbox_id,name from sandbox_outputs")).rows;
  return { ...healthy, stalled, provider, names };
}

test("expired Modal lookups leave sampling capacity for a healthy Boat sandbox", async () => {
  const { id, sql, stalled, provider, names } = await stalledModalFixture();
  const hold = Promise.withResolvers<typeof provider>();
  let lookups = 0;
  let onLookup = () => {};
  const service = outputJobFixture(sql, KEY, async (sandboxId) => {
    if (sandboxId === id) return provider;
    lookups++;
    onLookup();
    return lookups <= 4 ? hold.promise : provider;
  });
  await service.enqueueCaptures(createJobsStore(sql), signal());
  await sql.query("update jobs set run_after='infinity' where sandbox_id=$1 and kind='outputs_capture'", [id]);
  try {
    for (const _ of stalled.slice(0, 4)) {
      const entered = Promise.withResolvers<void>();
      onLookup = entered.resolve;
      const deadline = new AbortController();
      expect(await service.reconcileOne(deadline.signal)).toBe(true);
      await entered.promise;
      deadline.abort();
      await service.drain();
    }
    expect(await sample(service)).toBe(true);
    expect(lookups).toBe(4);
    await sql.query("update jobs set run_after=now() where sandbox_id=$1 and kind='outputs_capture'", [id]);
    expect(await sample(service)).toBe(true);
    expect(await names()).toEqual([{ sandbox_id: id, name: "memo.txt" }]);
    expect(lookups).toBe(4);
  } finally {
    hold.resolve(provider);
    await service.drain();
  }
});

test("expired Modal reads leave final capture capacity for a healthy Boat sandbox", async () => {
  const { id, sql, stalled, provider, names } = await stalledModalFixture();
  const modal = disks();
  modal.state.live = [file("late.txt", "expired")];
  const hold = Promise.withResolvers<void>();
  modal.state.hold = hold.promise;
  try {
    for (const sandboxId of stalled.slice(0, 4)) {
      const reading = Promise.withResolvers<void>();
      modal.state.entered = reading.resolve;
      const deadline = new AbortController();
      const capture = captureFinalOutputs(sql, modal.provider, sandboxId, { key: KEY, signal: deadline.signal });
      await reading.promise;
      deadline.abort();
      await expect(capture).rejects.toBe(deadline.signal.reason);
    }
    await expect(captureFinalOutputs(sql, provider, stalled[4]!, { key: KEY })).rejects.toMatchObject({
      reason: "output_busy",
    });
    await captureFinalOutputs(sql, provider, id, { key: KEY });
    expect(await names()).toEqual([{ sandbox_id: id, name: "memo.txt" }]);
  } finally {
    hold.resolve();
    await finishReleasedReads();
  }
  expect(await names()).toEqual([{ sandbox_id: id, name: "memo.txt" }]);
  await captureFinalOutputs(sql, modal.provider, stalled[4]!, { key: KEY });
  expect(modal.state.reads).toBe(5);
});

test("a collection whose deadline passes while it waits for the row lock never commits files or events", async () => {
  const { db, people, id, sql } = await fixture({ boatId: "gated_fixture" });
  await db.query(
    `insert into outbound_webhook_endpoints(org_id,url,secret_enc) values($1,'https://receiver.example/events',$2)`,
    [people.org, new Uint8Array([1])],
  );
  const { state, provider } = disks();
  state.live = [file("final.pdf", "final")];
  // The provider has answered; the row-lock query is then held (a concurrent stop) past the deadline.
  let release = () => {};
  let locking = () => {};
  const gated = (settled?: () => void): Sql => {
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      query: sql.query,
      transaction: (work) =>
        sql.transaction!((tx) =>
          work({
            query: async (q, p) => {
              if (q.includes("for update")) {
                locking();
                await held;
              }
              return tx.query(q, p);
            },
          }),
        ).finally(settled),
    };
  };
  const waitForLock = () =>
    new Promise<void>((resolve) => {
      locking = resolve;
    });
  const committed = async () => ({
    files: (await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows.length,
    events: (
      await db.query(
        `select 1 from outbound_webhook_deliveries where payload->>'type'='sandbox.output.available' and payload->>'sandboxId'=$1`,
        [id],
      )
    ).rows.length,
  });
  // Periodic sample: the lane yields at its deadline; the late transaction rolls back.
  const service = outputJobFixture(gated(), KEY, async () => provider);
  const deadline = new AbortController();
  let waiting = waitForLock();
  const lane = service.reconcileOne(deadline.signal);
  await waiting;
  deadline.abort();
  expect(await lane).toBe(true);
  release();
  await service.drain();
  expect(await committed()).toEqual({ files: 0, events: 0 });
  // Final pre-stop capture: the same fence holds at its write boundary.
  const stop = new AbortController();
  waiting = waitForLock();
  const settled = Promise.withResolvers<void>();
  const capture = captureFinalOutputs(gated(settled.resolve), provider, id, { key: KEY, signal: stop.signal });
  await waiting;
  stop.abort();
  await expect(capture).rejects.toBeDefined();
  release();
  await settled.promise;
  expect(await committed()).toEqual({ files: 0, events: 0 });
  // Without a deadline, the same path publishes.
  await captureFinalOutputs(sql, provider, id, { key: KEY });
  expect(await committed()).toEqual({ files: 1, events: 1 });
});

test("concurrent stops within their deadline all take their final capture", async () => {
  const { id, sql } = await fixture({ boatId: "concurrent_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.txt", "final")];
  let release = () => {};
  state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = (count: number) =>
    new Promise<void>((resolve) => {
      state.entered = () => {
        if (state.reads === count) resolve();
      };
    });
  const capture = () => captureFinalOutputs(sql, provider, id, { key: KEY, signal: new AbortController().signal });
  // Four stops are reading (e.g. a parent stopping its children); none has passed its deadline.
  let entered = reading(4);
  const captures = Array.from({ length: 4 }, capture);
  await entered;
  // A fifth stop is not refused as busy while the others are still within their deadline.
  entered = reading(5);
  captures.push(capture());
  await entered;
  release();
  await Promise.all(captures);
  expect((await sql.query(`select name from sandbox_outputs where sandbox_id=$1`, [id])).rows).toEqual([
    { name: "memo.txt" },
  ]);
});

test("a final capture whose deadline passes while its target query waits never holds stop or reads", async () => {
  const { id, sql } = await fixture({ boatId: "claim_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.txt", "late")];
  // Hold the first query as if the pool connection stalled.
  let release = () => {};
  let claiming = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    claiming = resolve;
  });
  const gated: Sql = {
    ...sql,
    async query<T>(q: string, p?: unknown[]) {
      const rows = await sql.query<T>(q, p);
      if (q.includes("as generation,clock_timestamp()::text as scan")) {
        claiming();
        await held;
      }
      return rows;
    },
  };
  const diagnostics = spyOn(console, "warn");
  const stop = new AbortController();
  const capture = captureFinalOutputs(gated, provider, id, { key: KEY, signal: stop.signal });
  try {
    await waiting;
    stop.abort();
    await expect(capture).rejects.toBeDefined();
    expect(diagnostics.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {
        event: "sandbox_output_collector_diagnostic",
        sandboxId: id,
        path: "final",
        phase: "select_capture_target",
        errorKind: "aborted",
      },
    ]);
  } finally {
    diagnostics.mockRestore();
    release();
    await finishReleasedReads();
  }
  expect(state.reads).toBe(0);
  expect((await sql.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows).toHaveLength(0);
});

test("a user stop of a failed sandbox whose compute still runs captures its final bytes", async () => {
  const { people, id, sql } = await fixture({ boatId: "failed_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.txt", "draft")];
  const previous = process.env.ARMADA_ENCRYPTION_KEY;
  process.env.ARMADA_ENCRYPTION_KEY = KEY;
  try {
    const service = outputJobFixture(sql, KEY, async () => provider);
    expect(await sample(service)).toBe(true);
    state.live = [file("memo.txt", "final")];
    // The user-stop path keeps the logical 'failed' status while it admits the stop.
    await admitStop(sql, id, "failed");
    await captureFinalOutputs(sql, provider, id, { key: KEY, signal: signal() });
    const url = `https://armada.example/api/v1/sandboxes/${id}/outputs/memo.txt`;
    const download = await routeFor(service, people.owner, people.org)(new Request(url));
    expect(await download?.text()).toBe("final");
  } finally {
    if (previous === undefined) delete process.env.ARMADA_ENCRYPTION_KEY;
    else process.env.ARMADA_ENCRYPTION_KEY = previous;
  }
});

test("an in-flight sample publishes unless a newer final capture commits first", async () => {
  const { people, id, sql } = await fixture({ boatId: "sample_vs_final" });
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs/memo.txt`;
  const read = async (service: ReturnType<typeof outputJobFixture>) =>
    (await routeFor(service, people.owner, people.org)(new Request(url)))?.text();
  // The periodic sample is claimed and its provider read hangs.
  const periodic = disks();
  let release = () => {};
  periodic.state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    periodic.state.entered = resolve;
  });
  const service = outputJobFixture(sql, KEY, async () => periodic.provider);
  expect(await service.reconcileOne(signal())).toBe(true);
  await entered;
  // The newer pre-stop capture reads the final bytes and commits first.
  const final = disks();
  final.state.live = [file("memo.txt", "final")];
  await captureFinalOutputs(sql, final.provider, id, { key: KEY, signal: signal() });
  expect(await read(service)).toBe("final");
  // The older sample answers late with what it saw: it never goes back over the newer snapshot.
  periodic.state.live = [file("memo.txt", "draft")];
  release();
  await service.drain();
  expect(periodic.state.reads).toBe(1);
  expect(await read(service)).toBe("final");
});

test("a final read cannot publish after its sandbox generation changes", async () => {
  const { id, sql } = await fixture();
  const provider = {
    async readOutputs() {
      await sql.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [id]);
      return [file("memo.txt", "prior generation")];
    },
  };

  await captureFinalOutputs(sql, provider, id, { key: KEY });
  expect((await sql.query("select name from sandbox_outputs where sandbox_id=$1", [id])).rows).toEqual([]);
});

test("an in-flight sample still publishes when the newer final capture fails", async () => {
  const { people, id, sql } = await fixture({ boatId: "sample_after_failed_final" });
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const service = outputJobFixture(sql, KEY, async () => ({
    async listOutputEntries() {
      entered.resolve();
      await hold.promise;
      return [{ name: "memo.txt", size: 5, revision: "1:2:3:4" }];
    },
    readOutputChunk: async () => Buffer.from("draft"),
  }));
  expect(await service.reconcileOne(signal())).toBe(true);
  await entered.promise;
  // The newer pre-stop capture claims a later scan but its read fails.
  const final = disks();
  final.state.stopped = true;
  await expect(captureFinalOutputs(sql, final.provider, id, { key: KEY, signal: signal() })).rejects.toThrow(
    "output_unavailable",
  );
  await sql.query("update sandboxes set status='stopping',stop_requested_at=now() where id=$1", [id]);
  hold.resolve();
  await service.drain();
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs/memo.txt`;
  const response = await routeFor(service, people.owner, people.org)(new Request(url));
  expect(response?.status).toBe(200);
  expect(await response?.text()).toBe("draft");
});

test("access revoked while a snapshot is read never receives its metadata or bytes", async () => {
  const { db, people, id, sql } = await fixture({ boatId: "revoked_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.pdf", "document")];
  expect(await sample(outputJobFixture(sql, KEY, async () => provider))).toBe(true);
  // Membership ends between the entry check and the response (after the snapshot query).
  let revoke = false;
  const revoking: Sql = {
    query: async (q, p) => {
      const result = await db.query(q, p);
      if (revoke && q.includes("from public.sandbox_outputs"))
        await db.query(`delete from members where org_id=$1 and user_id=$2`, [people.org, people.owner]);
      return result as never;
    },
  };
  const route = routeFor(
    outputJobFixture(revoking, KEY, async () => provider),
    people.owner,
    people.org,
  );
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  expect((await route(new Request(`${url}/memo.pdf`)))?.status).toBe(200);
  revoke = true;
  expect((await route(new Request(`${url}/memo.pdf`)))?.status).toBe(404);
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'member')`, [people.org, people.owner]);
  expect((await route(new Request(url)))?.status).toBe(404);
});

test("worker shutdown finishes while a cancelled sample's provider read is still unresolved", async () => {
  const { db, id, sql } = await fixture({ boatId: "stalled_fixture" });
  const { state, provider } = disks();
  state.live = [file("memo.txt", "late")];
  let release = () => {};
  state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    state.entered = resolve;
  });
  const idle = { reconcileOne: async () => false, drain: async () => {} };
  const workers = startServerWorkers([idle, outputJobFixture(sql, KEY, async () => provider)], () => {});
  await reading;
  workers.stop();
  // Resolves although the provider promise is still pending: the cancelled read is fenced.
  await workers.done;
  // Once the provider finally answers, the background sample settles without persisting.
  release();
  await state.hold;
  expect((await db.query(`select 1 from sandbox_outputs where sandbox_id=$1`, [id])).rows).toHaveLength(0);
  expect(state.reads).toBe(1);
});

async function stagedModalStop(alreadyPublished = false) {
  const { db, people, sql, stalled } = await stalledModalFixture();
  const id = stalled[0]!;
  await admitStop(sql, id, "stopping");
  const jobs = createJobsStore(sql, KEY);
  const owner = crypto.randomUUID();
  const orgId = people.org;
  const stopId = await jobs.enqueue("stop", id, 2, "stop", null, {
    orgId,
    maxAttempts: 3,
    deadline: new Date("2099-01-01"),
  });
  const stop = (await jobs.claim("stop", owner, 30, 1))!;
  expect(stop.id).toBe(stopId);
  const bytes = Buffer.alloc(32769, 42);
  bytes[32768] = 7;
  const reader = {
    listOutputEntries: async () => [{ name: "last.txt", size: bytes.length, revision: "1:2:3:4" }],
    readOutputChunk: async ({ chunk }: Parameters<NonNullable<Provider["readOutputChunk"]>>[0]) =>
      bytes.subarray(chunk.offset, chunk.offset + 32768),
  };
  if (alreadyPublished) await captureFinalOutputs(sql, reader, id, { key: KEY });
  await stageStopOutputs(
    sql,
    KEY,
    stop,
    {
      signal: signal(),
      handoffGeneration: (handoff) => jobs.handoffGeneration(stop, owner, handoff),
      canDispatch: async (tx) => (await jobs.inspect(stop, owner, tx)) === "dispatch",
    },
    reader,
    12000,
  );
  const transfer = (
    await db.query<{ id: string }>(`select outcome #>> '{output,files,0,transfer_id}' as id from jobs where id=$1`, [
      stopId,
    ])
  ).rows[0]!.id;
  expect(transfer).toBeString();
  const settle = (retentionLost: boolean, rollback = false) =>
    jobs.complete(stop, owner, {
      status: "done",
      async commit(tx) {
        await settleModalStop(tx, id, "2", "stopping", retentionLost);
        await enqueueStopOutput(tx, jobs, id, orgId, 2);
        if (rollback) throw Error("interrupt settlement");
      },
    });
  const service = outputJobFixture(sql, KEY, async () => ({}));
  const claimOutput = async () => {
    const worker = crypto.randomUUID();
    const output = (await jobs.claim("outputs_capture", worker, 30, 2))!;
    expect(output.payload).toEqual({ stoppedJobId: stopId, sourceGeneration: "2" });
    const result = await service.captureJob.run(output, {
      signal: signal(),
      canDispatch: async () => (await jobs.inspect(output, worker)) === "dispatch",
    });
    return { id: output.id, result, complete: (completion = result) => jobs.complete(output, worker, completion) };
  };
  const failPublication = async () => {
    await db.query("update jobs set attempts=max_attempts where kind='outputs_capture'");
    const terminal = await claimOutput();
    expect(terminal.result.status).toBe("fail");
    expect(await terminal.complete()).toBe(true);
    return terminal.id;
  };
  const publish = async () => {
    const claim = await claimOutput();
    expect(claim.result.status).toBe("done");
    expect(await claim.complete()).toBe(true);
  };
  const expire = (jobId: string) => db.query("update jobs set lease_until='-infinity' where id=$1", [jobId]);
  const age = (minutes: number) =>
    db.query("update sandbox_output_transfers set progress_at=now()-$2*interval '1 minute' where id=$1", [
      transfer,
      minutes,
    ]);
  const charged = async () =>
    OUTPUT_MAX_ORG_BYTES - (await sql.transaction!((tx) => remainingOutputOrgBytes(tx, orgId)));
  const route = routeFor(service, people.owner, orgId);
  const read = () => route(new Request(`https://armada.example/api/v1/sandboxes/${id}/outputs/last.txt`));
  return {
    db,
    sql,
    id,
    bytes,
    transfer,
    settle,
    publish,
    read,
    claimOutput,
    failPublication,
    expire,
    age,
    charged,
    jobs,
    orgId,
    stopId,
  };
}

for (const lost of [true, false]) {
  test(`staged chunks publish after Modal exit with retention ${lost ? "lost" : "confirmed"}`, async () => {
    const { db, id, bytes, transfer, settle, publish, read } = await stagedModalStop();
    expect(await settle(lost)).toBe(true);
    expect(
      (await db.query("select status, stopped_at is not null as exited from sandboxes where id=$1", [id])).rows,
    ).toEqual([{ status: lost ? "failed" : "stopped", exited: true }]);
    expect((await db.query("select state from jobs where kind='outputs_capture'")).rows).toEqual([{ state: "queued" }]);
    await publish();
    expect((await db.query("select transfer_id from sandbox_outputs")).rows).toEqual([{ transfer_id: transfer }]);
    expect(Buffer.from(await (await read())!.arrayBuffer())).toEqual(bytes);
  });
}

for (const lost of [true, false]) {
  test(`quota reclaims a draining writer's exhausted publication after retention ${lost ? "loss" : "success"}`, async () => {
    const { db, bytes, settle, claimOutput, expire, age, charged, transfer, stopId } = await stagedModalStop();
    expect(await settle(lost)).toBe(true);
    let last = await claimOutput();
    for (let attempt = 1; attempt <= 8; attempt++) {
      expect(last.result.status).toBe("done");
      await expire(last.id);
      if (attempt < 8) last = await claimOutput();
    }
    const terminal = await claimOutput();
    expect(terminal.result).toMatchObject({ status: "fail", reason: "outputs_capture_dispatch_unavailable" });
    expect(await last.complete()).toBe(false);
    expect(await terminal.complete({ status: "fail", reason: "outputs_capture_dispatch_unavailable" })).toBe(true);
    expect(
      (await db.query("select state, attempts, outcome->>'reason' as reason from jobs where kind='outputs_capture'"))
        .rows,
    ).toEqual([{ state: "failed", attempts: 9, reason: "outputs_capture_dispatch_unavailable" }]);
    expect(
      (await db.query("select outcome #>> '{output,files,0,transfer_id}' as id from jobs where id=$1", [stopId])).rows,
    ).toEqual([{ id: transfer }]);
    expect((await db.query("select 1 from sandbox_outputs")).rows).toBeEmpty();
    await age(14);
    expect(await charged()).toBe(bytes.length);
    await age(20);
    expect(await charged()).toBe(0);
    expect((await db.query("select 1 from sandbox_output_chunks")).rows).toBeEmpty();
  });
}

test("only a committed publication failure releases the staged transfer", async () => {
  const { db, bytes, settle, claimOutput, expire, age, charged } = await stagedModalStop();
  expect(await settle(true)).toBe(true);
  await db.query("update jobs set attempts=max_attempts where kind='outputs_capture'");
  await age(20);
  const first = await claimOutput();
  expect(first.result.status).toBe("fail");
  await expect(
    first.complete({
      ...first.result,
      async commit(tx) {
        await first.result.commit?.(tx);
        throw Error("interrupt terminal failure");
      },
    }),
  ).rejects.toThrow("interrupt terminal failure");
  expect(await charged()).toBe(bytes.length);
  await expire(first.id);
  const successor = await claimOutput();
  expect(await first.complete()).toBe(false);
  expect(await charged()).toBe(bytes.length);
  expect(await successor.complete()).toBe(true);
  expect(await charged()).toBe(0);
});

test("another failed job with the same payload cannot release an eligible publisher's chunks", async () => {
  const { db, id, jobs, orgId, stopId, bytes, settle, claimOutput, expire, age, charged, publish, read } =
    await stagedModalStop();
  expect(await settle(false)).toBe(true);
  const current = await claimOutput();
  const other = await jobs.enqueue(
    "outputs_capture",
    id,
    null,
    "other",
    { stoppedJobId: stopId, sourceGeneration: "2" },
    { orgId, maxAttempts: 1 },
  );
  await db.query("update jobs set attempts=max_attempts where id=$1", [other]);
  const unrelated = await claimOutput();
  expect(unrelated.id).toBe(other);
  expect(unrelated.result.status).toBe("fail");
  expect(await unrelated.complete()).toBe(true);
  await age(20);
  await expire(current.id);
  expect(await charged()).toBe(bytes.length);
  expect(await current.complete()).toBe(false);
  await publish();
  expect(Buffer.from(await (await read())!.arrayBuffer())).toEqual(bytes);
});

test("a failed publication cannot retire a still leased stop's capture", async () => {
  const { sql, jobs, id, orgId, bytes, failPublication, age, charged } = await stagedModalStop();
  await enqueueStopOutput(sql, jobs, id, orgId, 2);
  await failPublication();
  await age(20);
  expect(await charged()).toBe(bytes.length);
});

test("taint purges the transfer before an exhausted publisher commits", async () => {
  const { db, id, settle, claimOutput, charged } = await stagedModalStop();
  expect(await settle(true)).toBe(true);
  await db.query("update jobs set attempts=max_attempts where kind='outputs_capture'");
  const terminal = await claimOutput();
  expect(terminal.result.status).toBe("fail");
  await db.query("update sandboxes set application_secret_tainted=true where id=$1", [id]);
  expect(await charged()).toBe(0);
  expect(await terminal.complete()).toBe(true);
  expect((await db.query("select 1 from sandbox_output_chunks")).rows).toBeEmpty();
  expect((await db.query("select 1 from sandbox_outputs")).rows).toBeEmpty();
});

test("terminal publication failure preserves an already published revision", async () => {
  const { bytes, settle, failPublication, age, charged, read } = await stagedModalStop(true);
  expect(await settle(true)).toBe(true);
  await failPublication();
  await age(20);
  expect(await charged()).toBe(bytes.length);
  expect(Buffer.from(await (await read())!.arrayBuffer())).toEqual(bytes);
});

for (const mismatch of ["sandbox", "organization", "reason", "attempts"] as const) {
  test(`quota keeps staged chunks when terminal publication evidence has the wrong ${mismatch}`, async () => {
    const { db, settle, failPublication, age, charged, bytes } = await stagedModalStop();
    expect(await settle(true)).toBe(true);
    const publisher = await failPublication();
    if (mismatch === "sandbox") await db.query("update jobs set sandbox_id=gen_random_uuid() where id=$1", [publisher]);
    if (mismatch === "organization")
      await db.query("update jobs set org_id=gen_random_uuid() where id=$1", [publisher]);
    if (mismatch === "reason") await db.query("update jobs set outcome='{}' where id=$1", [publisher]);
    if (mismatch === "attempts") await db.query("update jobs set attempts=max_attempts where id=$1", [publisher]);
    await age(20);
    expect(await charged()).toBe(bytes.length);
  });
}

test("a failed publisher cannot release a queued stop's shared or newer transfer", async () => {
  const { db, id, stopId, settle, failPublication, age, charged, bytes } = await stagedModalStop();
  expect(await settle(false)).toBe(true);
  await failPublication();
  await age(20);
  const newer = crypto.randomUUID();
  await db.query(
    `with revision as (
       insert into sandbox_output_transfers(id,sandbox_id,name,revision,size,scan,progress_at)
       values($1,$2,'last.txt','1:2:3:5',7,now(),now()-interval '20 minutes') returning id
     )
     insert into jobs(sandbox_id,org_id,generation,kind,idem_key,state,max_attempts,deadline_at,outcome)
     select j.sandbox_id,j.org_id,4,'stop','next','queued',1,now()+interval '1 hour',
       jsonb_insert(j.outcome,'{output,files,0}',jsonb_build_object('transfer_id',revision.id))
     from jobs j cross join revision where j.id=$3`,
    [newer, id, stopId],
  );
  expect(await charged()).toBe(bytes.length + 7);
  await db.query("update jobs set outcome=outcome #- '{output,files,1}' where idem_key='next'");
  expect(await charged()).toBe(7);
  expect((await db.query("select id from sandbox_output_transfers")).rows).toEqual([{ id: newer }]);
});

test("quota rechecks progress after locking an exhausted transfer", async () => {
  const { sql, orgId, settle, failPublication, age, bytes, transfer } = await stagedModalStop();
  expect(await settle(true)).toBe(true);
  await failPublication();
  await age(20);
  let refreshed = false;
  const remaining = await sql.transaction!((tx) =>
    remainingOutputOrgBytes(
      {
        async query<T>(query: string, params?: unknown[]) {
          const result = await tx.query<T>(query, params);
          if (query.includes("for update of t skip locked")) {
            await tx.query("update sandbox_output_transfers set progress_at=now() where id=$1", [transfer]);
            refreshed = true;
          }
          return result;
        },
      },
      orgId,
    ),
  );
  expect(refreshed).toBe(true);
  expect(remaining).toBe(OUTPUT_MAX_ORG_BYTES - bytes.length);
});

test("authenticated callers have no direct access to staged chunks or cleanup", async () => {
  const { db } = await stagedModalStop();
  expect(
    (
      await db.query(`select
    has_table_privilege('authenticated','public.sandbox_output_transfers','select') as transfers,
    has_table_privilege('authenticated','public.sandbox_output_chunks','select') as chunks,
    has_function_privilege('authenticated','public.discard_stopped_output_transfers()','execute') as cleanup`)
    ).rows,
  ).toEqual([{ transfers: false, chunks: false, cleanup: false }]);
});

test("a rolled back exit leaves the complete staged capture for settlement", async () => {
  const { db, id, transfer, settle, publish } = await stagedModalStop();
  await expect(settle(true, true)).rejects.toThrow("interrupt settlement");
  expect((await db.query("select status,stopped_at from sandboxes where id=$1", [id])).rows).toEqual([
    { status: "stopping", stopped_at: null },
  ]);
  expect((await db.query("select id from jobs where kind='outputs_capture'")).rows).toBeEmpty();
  expect((await db.query("select 1 from sandbox_output_chunks where transfer_id=$1", [transfer])).rows).toHaveLength(2);
  expect(await settle(true)).toBe(true);
  expect(await settle(true)).toBe(false);
  await publish();
  expect((await db.query("select transfer_id from sandbox_outputs")).rows).toEqual([{ transfer_id: transfer }]);
});

test("a later exit protects only the earlier stop with a pending publication", async () => {
  const { db, id, transfer, settle, publish } = await stagedModalStop();
  expect(await settle(false)).toBe(true);
  await db.query("update sandboxes set status='stopping', stopped_at=null, lifecycle_generation=4 where id=$1", [id]);
  await db.query(
    `with stale as (
       insert into sandbox_output_transfers(sandbox_id,name,revision,size,scan)
       values($1,'stale.txt','1:2:3:4',1,now()) returning id
     )
     insert into jobs(sandbox_id,org_id,generation,kind,idem_key,state,max_attempts,deadline_at,outcome)
     select s.id,s.org_id,3,'stop','stale','done',1,now(),
       jsonb_build_object('output',jsonb_build_object('files',jsonb_build_array(jsonb_build_object('transfer_id',stale.id))))
     from sandboxes s cross join stale where s.id=$1`,
    [id],
  );
  await db.query(
    `insert into sandbox_output_transfers(sandbox_id,name,revision,size,scan)
    values($1,'orphan.txt','1:2:3:4',1,now())`,
    [id],
  );
  await db.query("update sandboxes set status='stopped', stopped_at=now() where id=$1", [id]);
  expect((await db.query("select id from sandbox_output_transfers")).rows).toEqual([{ id: transfer }]);
  await publish();
  expect((await db.query("select transfer_id from sandbox_outputs")).rows).toEqual([{ transfer_id: transfer }]);
});

for (const boundary of ["taint", "delete"]) {
  test(`pending stop publication cannot bypass ${boundary}`, async () => {
    const { db, sql, id, settle, publish } = await stagedModalStop();
    expect(await settle(true)).toBe(true);
    if (boundary === "taint") await db.query("update sandboxes set application_secret_tainted=true where id=$1", [id]);
    else
      await transitionSandbox(sql, {
        sandboxId: id,
        expectedGeneration: 2,
        fromStates: ["failed"],
        toState: "deleted",
        actor: "delete_job",
        code: "sandbox_deleted",
        effects: [],
      });
    expect((await db.query("select id from sandbox_output_transfers")).rows).toBeEmpty();
    expect((await db.query("select 1 from sandbox_output_chunks")).rows).toBeEmpty();
    await publish();
    expect((await db.query("select 1 from sandbox_outputs")).rows).toBeEmpty();
  });
}

test("a failed chunk read resumes from durable progress and publishes a ranged download", async () => {
  const { db, people, id, sql } = await fixture();
  const bytes = Buffer.alloc(65538, 7);
  Buffer.from("abcd").copy(bytes, 32766);
  const entries = [
    { name: "document.pdf", size: bytes.length, revision: "1:2:3:4" },
    { name: "oversized.zip", size: 33554433, revision: "1:3:3:4" },
  ];
  const offsets: number[] = [];
  let interrupted = false;
  const reader = {
    listOutputEntries: async () => entries,
    readOutputChunk: async ({ chunk }: Parameters<NonNullable<Provider["readOutputChunk"]>>[0]) => {
      expect(chunk.entry.name).toBe("document.pdf");
      offsets.push(chunk.offset);
      if (chunk.offset === 32768 && !interrupted) {
        interrupted = true;
        return null;
      }
      return bytes.subarray(chunk.offset, chunk.offset + 32768);
    },
  };
  const service = outputJobFixture(sql, KEY, async () => reader);
  const route = routeFor(service, people.owner, people.org);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  await expect(captureFinalOutputs(sql, reader, id, { key: KEY })).rejects.toThrow("output_unavailable");
  expect((await route(new Request(`${url}/document.pdf`)))?.status).toBe(404);
  await captureFinalOutputs(sql, reader, id, { key: KEY });
  expect(offsets).toEqual([0, 32768, 32768, 65536]);
  const list = await (await route(new Request(url)))?.json();
  expect(publishedGetResponse("sandboxes/{id}/outputs", "200").parse(list)).toMatchObject({
    files: [
      { name: "document.pdf", size: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") },
      { name: "oversized.zip", size: 33554433, skipped: "too_large", sha256: null },
    ],
    limits: { maxFileBytes: 33554432 },
  });
  expect((await route(new Request(`${url}/oversized.zip`)))?.status).toBe(404);
  const response = await route(new Request(`${url}/document.pdf`, { headers: { range: "bytes=32766-32769" } }));
  expect(response?.status).toBe(206);
  expect(response?.headers.get("content-range")).toBe("bytes 32766-32769/65538");
  expect(await response?.text()).toBe("abcd");
  await db.query("update sandboxes set application_secret_tainted=true where id=$1", [id]);
  expect((await route(new Request(`${url}/document.pdf`)))?.status).toBe(404);
  expect((await db.query("select 1 from sandbox_output_chunks")).rows).toHaveLength(0);
});

test("other sandboxes' in-progress reservations count toward the organization limit", async () => {
  const { db, people, id, sql } = await fixture();
  await db.query(
    `with occupied as (
        insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status)
        select gen_random_uuid(),golden_id,org_id,owner_id,'quota_fixture_' || n,harness,'ready'
        from sandboxes cross join generate_series(1,16) n where id=$1 returning id
      )
      insert into sandbox_output_transfers(sandbox_id,name,revision,size,scan)
      select id, 'reserved-' || n, '1:2:3:4', 33554432, now()
      from occupied cross join generate_series(1,2) n`,
    [id],
  );
  let revision = "1:2:3:4";
  const reader = {
    listOutputEntries: async () => [{ name: "report.pdf", size: 1, revision }],
    readOutputChunk: async () => new Uint8Array([revision === "1:2:3:4" ? 97 : 98]),
  };
  await captureFinalOutputs(sql, reader, id, { key: KEY });
  const service = outputJobFixture(sql, KEY, async () => reader);
  const route = routeFor(service, people.owner, people.org);
  const url = `https://armada.example/api/v1/sandboxes/${id}/outputs`;
  const list = await route(new Request(url));
  expect(await list?.json()).toMatchObject({ files: [{ name: "report.pdf", size: 1, skipped: "org_limit" }] });

  await db.query(
    `update sandbox_output_transfers set progress_at=now()-interval '16 minutes'
      where id=(select id from sandbox_output_transfers order by id limit 1)`,
  );
  await captureFinalOutputs(sql, reader, id, { key: KEY });
  expect(await (await route(new Request(url + "/report.pdf")))?.text()).toBe("a");

  await db.query(
    `insert into sandbox_output_transfers(sandbox_id,name,revision,size,scan)
      select t.sandbox_id, 'remaining', '1:2:3:4', 33554431, now()
      from sandbox_output_transfers t group by t.sandbox_id having count(*)=1 and min(t.size)=33554432 limit 1`,
  );
  revision = "1:2:3:5";
  await captureFinalOutputs(sql, reader, id, { key: KEY });
  expect(await (await route(new Request(url + "/report.pdf")))?.text()).toBe("a");
});

test("a member stopping the sandbox discards its incomplete output transfers", async () => {
  const { db, people, id } = await fixture();
  await db.query(
    `insert into sandbox_output_transfers(sandbox_id,name,revision,size,scan) values($1,'partial.pdf','1:2:3:4',65536,now())`,
    [id],
  );
  await db.exec("begin");
  await db.query("select set_config('request.jwt.claim.sub', $1, true)", [people.owner]);
  await db.exec("set local role authenticated");
  await db.query(`update sandboxes set status='stopped',stopped_at=now() where id=$1`, [id]);
  await db.exec("commit");
  expect((await db.query(`select 1 from sandbox_output_transfers where sandbox_id=$1`, [id])).rows).toHaveLength(0);
});

test.each([
  { stdout: "private collector output", errorKind: "syntax_error", reason: "collector_failed" },
  { stdout: JSON.stringify({ private: "collector output" }), errorKind: "invalid_output", reason: "collector_failed" },
  { stdout: " ".repeat(60_001), errorKind: "output_limit", reason: "output_limit" },
  { status: 3, stdout: "", errorKind: "collector_reported_limit", reason: "output_limit" },
])(
  "a failed Modal manifest records $errorKind by phase even after its reason was claimed",
  async ({ status = 0, stdout, errorKind, reason }) => {
    const id = "modal_output_fixture";
    const warnings: unknown[] = [];
    const reasons: unknown[] = [];
    let claimedId = id;
    const warn = console.warn;
    console.warn = (line: string) => warnings.push(JSON.parse(line));
    const sql: Sql = {
      query: async <T>(query: string, params?: readonly unknown[]) => {
        // Simulate a previously claimed reason by recording the attempt and returning no row.
        if (query.includes("set outputs_failure_reasons=array_append")) reasons.push(params?.[1]);
        const rows = query.includes("clock_timestamp()::text as scan")
          ? [{ id: claimedId, provider: "modal", provider_sandbox_id: "modal_fixture", retained_generation: null }]
          : query.startsWith("select outputs_collector_supported")
            ? [{ outputs_collector_supported: true }]
            : [];
        return { rows: rows as T[] };
      },
      transaction: async () => {
        throw Error("manifest failure must precede writes");
      },
    };
    try {
      const service = createSandboxOutputs(sql, KEY, async () => ({
        listOutputEntries: async () => readCollectorEntries(status, stdout),
        readOutputChunk: async () => null,
      }));
      const run = () =>
        service.captureJob.run(
          {
            id: claimedId,
            kind: "outputs_capture",
            sandbox_id: claimedId,
            generation: "1",
            lease_epoch: "1",
            attempts: 1,
            max_attempts: 3,
            payload: null,
            outcome: null,
          },
          { signal: signal(), canDispatch: async () => true },
        );
      expect((await run()).status).toBe("retry");
      claimedId = "other_modal_output_fixture";
      expect((await run()).status).toBe("retry");
      expect(reasons).toEqual([reason, reason]);
      expect(warnings).toEqual([
        {
          event: "sandbox_output_collector_diagnostic",
          sandboxId: id,
          provider: "modal",
          path: "live",
          phase: "list_entries",
          errorKind,
        },
      ]);
    } finally {
      console.warn = warn;
    }
  },
);

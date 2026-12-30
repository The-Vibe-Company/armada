import { expect, test } from "bun:test";
import { createBoatProvider } from "@armada/provider-boat";
import { retainedSandbox } from "../../provider-boat/test/support.ts";
import { createJobsRunner } from "../src/jobs/runner.ts";
import { createJobsStore, JOBS_WAKE } from "../src/jobs/store.ts";
import { createSandboxLifecycle } from "../src/sandbox-lifecycle.ts";
import { startServerWorkers } from "../src/server-workers.ts";
import { runtimeWakes, SANDBOX_ADMISSION_WAKE } from "../src/wake-bus.ts";
import { rowOnlyConnection } from "./row-only-database.ts";
import { bunLikeSql } from "./support.ts";

const database = rowOnlyConnection();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function rows() {
  const db = await database();
  const org = crypto.randomUUID(),
    owner = crypto.randomUUID();
  // Worker scheduling needs live rows, not unrelated launch credentials.
  await db.query("insert into auth.users(id) values($1)", [owner]);
  await db.query("insert into orgs(id,name) values($1,'Server workers')", [org]);
  await db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [org, owner]);
  const golden = (
    await db.query<{ id: string }>(
      "insert into goldens(org_id,owner_id,name,visibility) values($1,$2,'shared','org') returning id",
      [org, owner],
    )
  ).rows[0];
  if (!golden) throw Error("missing golden");
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const [index, id] of ids.entries())
    await db.query(
      `insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,reconcile_after)
    values($1,$2,$3,$4,'boat',$5,'claude','running',now()-($6::integer * interval '1 minute'))`,
      [id, golden.id, org, owner, `bx_worker_${index}`, 2 - index],
    );
  return { db, sql: bunLikeSql(db), ids };
}

test("server lifecycle drains multiple rows while independent work is pending; stop drains all lanes", async () => {
  const { db, sql, ids } = await rows();
  const build = deferred<boolean>();
  const exportJob = deferred<boolean>();
  const exportDrained = deferred<void>();
  let exportSignal: AbortSignal | undefined;
  const progress = deferred<void>();
  let buildRunning = false;
  let reconciled = 0;
  const provider = createBoatProvider({
    apiKey: "test-key",
    fetch: (async (input: Request | string | URL, _init?: RequestInit) =>
      Response.json({
        ok: true,
        sandbox: retainedSandbox({
          id: new URL(input instanceof Request ? input.url : String(input)).pathname.split("/").at(-1),
        }),
      })) as typeof fetch,
  });
  const lifecycle = createSandboxLifecycle(sql, async () => provider);
  const workers = startServerWorkers([
    {
      drain: () => lifecycle.drain(),
      reconcileOne: async (signal) => {
        const result = await lifecycle.reconcileOne(signal);
        if (++reconciled === 2) progress.resolve();
        return result;
      },
    },
  ], () => {}, [
    {
      async reconcileOne() {
        buildRunning = true;
        return build.promise;
      },
      async drain() {},
    },
    {
      reconcileOne: async (signal) => {
        exportSignal = signal;
        return exportJob.promise;
      },
      async drain() {
        exportDrained.resolve();
      },
    },
  ]);
  try {
    await progress.promise;
    expect(exportSignal).toBeDefined();
    expect(buildRunning).toBe(true);
    const records = await db.query<{ status: string }>("select status from sandboxes where id=any($1::uuid[])", [ids]);
    expect(records.rows.map((row) => row.status)).toEqual(["stopped", "stopped"]);
    workers.stop();
    let done = false;
    workers.done.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(exportSignal?.aborted).toBe(true);
    expect(done).toBe(false);
    exportJob.resolve(false);
    await exportDrained.promise;
    expect(done).toBe(false);
    build.resolve(false);
    await workers.done;
    expect(done).toBe(true);
    const count = reconciled;
    await Promise.resolve();
    expect(reconciled).toBe(count);
  } finally {
    workers.stop();
    build.resolve(false);
    exportJob.resolve(false);
    await workers.done;
  }
});

test("cancelled SDK observation stays tracked but cannot starve the next item or publish late", async () => {
  const { db, sql, ids } = await rows();
  const response = deferred<Response>();
  const entered = deferred<void>();
  let requests = 0;
  let firstProviderId = "";
  const provider = createBoatProvider({
    apiKey: "test-key",
    fetch: (async (input: Request | string | URL, _init?: RequestInit) => {
      const providerId = new URL(input instanceof Request ? input.url : String(input)).pathname.split("/").at(-1) ?? "";
      if (++requests === 1) {
        firstProviderId = providerId;
        entered.resolve();
        return response.promise;
      }
      return Response.json({ ok: true, sandbox: retainedSandbox({ id: providerId }) });
    }) as typeof fetch,
  });
  const lifecycle = createSandboxLifecycle(sql, async () => provider);
  const cancellation = new AbortController();
  try {
    const first = lifecycle.reconcileOne(cancellation.signal);
    await entered.promise;
    cancellation.abort();
    await first;
    expect(await lifecycle.reconcileOne()).toBe(true);
    const read = async (id: string) =>
      (
        await db.query<{ status: string; reconcile_lease: string | null; lifecycle_error: string | null }>(
          "select status,reconcile_lease,lifecycle_error from sandboxes where id=$1",
          [id],
        )
      ).rows[0];
    expect((await read(ids[0]!))?.status).toBe("running");
    expect((await read(ids[0]!))?.reconcile_lease).not.toBeNull();
    expect((await read(ids[0]!))?.lifecycle_error).toContain("Retrying");
    expect((await read(ids[1]!))?.status).toBe("stopped");
    let drained = false;
    const done = lifecycle.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    response.resolve(Response.json({ ok: true, sandbox: retainedSandbox({ id: firstProviderId }) }));
    await done;
    expect((await read(ids[0]!))?.status).toBe("running");
    expect(requests).toBe(2);
  } finally {
    response.resolve(Response.json({ ok: true, sandbox: retainedSandbox({ id: firstProviderId }) }));
    await lifecycle.drain();
  }
});

test("a ready ordinary backlog cannot starve orchestrator work and shutdown drains both", async () => {
  const ordinarySecond = deferred<"ordinary">(),
    orchEntered = deferred<"orchestrator">();
  const held = deferred<boolean>(),
    ordinaryDrain = deferred<void>(),
    orchDrain = deferred<void>();
  let calls = 0,
    drains = 0;
  let admissionWakes = 0;
  const unsubscribe = runtimeWakes.subscribe(SANDBOX_ADMISSION_WAKE, () => admissionWakes++);
  const workers = startServerWorkers(
    [
      {
        reconcileOne: async () => {
          if (++calls === 1) return true;
          ordinarySecond.resolve("ordinary");
          return held.promise;
        },
        drain: async () => {
          drains++;
          await ordinaryDrain.promise;
        },
      },
      {
        reconcileOne: async () => {
          orchEntered.resolve("orchestrator");
          return true;
        },
        drain: async () => {
          drains++;
          await orchDrain.promise;
        },
      },
    ],
    () => {},
  );
  try {
    expect(await Promise.race([ordinarySecond.promise, orchEntered.promise])).toBe("orchestrator");
    expect(admissionWakes).toBeGreaterThan(0);
    workers.stop();
    held.resolve(false);
    await Promise.resolve();
    await Promise.resolve();
    let stopped = false;
    workers.done.then(() => {
      stopped = true;
    });
    ordinaryDrain.resolve();
    await Promise.resolve();
    expect(stopped).toBe(false);
    orchDrain.resolve();
    await workers.done;
    expect(drains).toBe(2);
    expect(stopped).toBe(true);
  } finally {
    unsubscribe();
    workers.stop();
    held.resolve(false);
    ordinaryDrain.resolve();
    orchDrain.resolve();
    await workers.done;
  }
});

test("managed reconciliation shares the existing lane fairly and shutdown drains every admitted SDK operation", async () => {
  const seen: string[] = [];
  const progressed = deferred<void>();
  const retained = deferred<void>();
  let stop = () => {};
  const lane = (name: string, drain: () => Promise<void>) => ({
    async reconcileOne() {
      seen.push(name);
      if (seen.length === 3) {
        stop();
        progressed.resolve();
      }
      return true;
    },
    drain,
  });
  const workers = startServerWorkers(
    [lane("ordinary", async () => {}), lane("parent", async () => {}), lane("child-receipt", () => retained.promise)],
    () => {},
  );
  stop = () => workers.stop();
  try {
    await progressed.promise;
    expect(seen).toEqual(["ordinary", "parent", "child-receipt"]);
    let done = false;
    workers.done.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    retained.resolve();
    await workers.done;
    expect(done).toBe(true);
  } finally {
    workers.stop();
    retained.resolve();
    await workers.done;
  }
});

test("a throwing lane diagnostic preserves the next jobs wake after a common selection failure", async () => {
  const { db } = await rows();
  let selections = 0;
  const sql = bunLikeSql(db, (query) => {
    if (query.includes("public.claim_next_job") && ++selections === 1) throw new Error("private SQL");
  });
  const store = createJobsStore(sql);
  const orgId = (await db.query<{ id: string }>("select id from orgs")).rows[0]!.id;
  const id = await store.enqueue("webhook", null, null, "wake", null, { orgId, maxAttempts: 2 });
  const errors: string[] = [];
  const delivered = deferred<void>();
  const runner = createJobsRunner(
    store,
    {
      webhook: {
        concurrency: 1,
        async run() {
          delivered.resolve();
          return { status: "done" };
        },
      },
    },
    () => {},
    undefined,
    () => {},
  );
  const workers = startServerWorkers([runner], (line) => {
    errors.push(line);
    runtimeWakes.notify(JOBS_WAKE);
    throw new Error("sink unavailable");
  });
  try {
    await Promise.race([workers.done, delivered.promise]);
    expect(selections).toBe(2);
    expect(errors).toEqual(["armada: sandbox lifecycle tick unavailable; durable leases remain fenced."]);
  } finally {
    workers.stop();
    await workers.done;
  }
  expect((await sql.query("select state from jobs where id=$1", [id])).rows).toEqual([{ state: "done" }]);
});

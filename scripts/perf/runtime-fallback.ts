/**
 * Load model for #4803: a server restart moves every live runtime to HTTPS polling.
 *
 * 150 enrolled runtimes run the deployed runtime's fallback loop (back-to-back `/api/runtime/poll`,
 * `/api/runtime/session` every 20 s) against the real routes and migrated SQL (PGlite). The shared pool
 * is modelled as 3 connections, each statement holding its connection for one network round trip
 * (`BEGIN` and `COMMIT` count as statements). Meanwhile the script measures a `/healthz` probe
 * (`select 1`, 2 s deadline), a durable wake (a 4-statement transaction on the same pool) and the
 * delivery of a command to a polling runtime.
 *
 *   bun scripts/perf/runtime-fallback.ts [--root <armada checkout>] [--seconds 45] [--rtt 10] [--notify down]
 *
 * `--notify down` models a lost LISTEN connection (shorter server-side poll turns).
 * `--root` runs another checkout's server modules (for example `origin/main` in a worktree) under the
 * same model, for before/after numbers. Local only: no network, no real database, no provider.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Sql } from "@armada/core/server";

const { values } = parseArgs({
  options: {
    root: { type: "string", default: resolve(import.meta.dir, "../..") },
    seconds: { type: "string", default: "45" },
    rtt: { type: "string", default: "10" },
    runtimes: { type: "string", default: "150" },
    pool: { type: "string", default: "3" },
    notify: { type: "string", default: "healthy" },
  },
});
const root = resolve(values.root);
const seconds = Number(values.seconds);
const rtt = Number(values.rtt);
const runtimes = Number(values.runtimes);
const poolMax = Number(values.pool);

const support = await import(`${root}/packages/mcp-server/test/support.ts`);
const { createRuntimeEnrolments } = await import(`${root}/packages/mcp-server/src/runtime-enrolment.ts`);
const { createRuntimeCommands } = await import(`${root}/packages/mcp-server/src/runtime-commands.ts`);
const sqlModule = await import(`${root}/packages/mcp-server/src/sql.ts`);
const { runtimeWakes } = await import(`${root}/packages/mcp-server/src/wake-bus.ts`);
// A healthy LISTEN connection is the production steady state; `--notify down` models its loss.
runtimeWakes.setNotifyHealthy(values.notify === "healthy");
const key: string = support.ENCRYPTION_KEY;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const { db, people } = await support.database();
const direct: Sql = {
  query: (q, v) => db.query(q, v),
  transaction: (work) => db.transaction((tx: Sql) => work({ query: (q, v) => tx.query(q, v) })),
};

// The pool: `poolMax` connections; a caller past them waits for one, like Bun.SQL's pool queue.
let free = poolMax;
const queue: (() => void)[] = [];
async function connection<T>(work: () => Promise<T>) {
  if (free > 0) free--;
  else await new Promise<void>((done) => queue.push(done));
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else free++;
  }
}
// PGlite runs one statement at a time and fast; the round trips are paid while holding the modelled connection.
const pooled: Sql = {
  query: (q, v) =>
    connection(async () => {
      const result = await db.query(q, v);
      await sleep(rtt);
      return result;
    }),
  transaction: (work) =>
    connection(async () => {
      let statements = 2;
      const result = await direct.transaction!((tx) =>
        work({
          query: (q, v) => {
            statements++;
            return tx.query(q, v);
          },
        }),
      );
      await sleep(rtt * statements);
      return result;
    }),
};

const slot = sqlModule.connectionSlots?.(Math.max(1, poolMax - 2));
const authority = createRuntimeEnrolments(pooled, key, slot ? { slot } : {});
const commands = createRuntimeCommands(authority, key);
const setup = createRuntimeEnrolments(direct, key);

const sessions: { id: string; runtimeToken: string; epoch: string }[] = [];
for (let index = 0; index < runtimes; index++) {
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status)
     select $1::uuid,id,org_id,owner_id,'load-'||$1::text,'codex','ready' from goldens where owner_id=$2 and visibility='private' limit 1`,
    [id, people.owner],
  );
  const ticket = await setup.issue({ ownerId: people.owner, sandboxId: id, configuration: {} });
  const session = await setup.enrol(ticket.enrolmentToken);
  sessions.push({ id, runtimeToken: session.runtimeToken, epoch: session.epoch });
}

const stop = new AbortController();
const post = (path: string, session: (typeof sessions)[number], body: unknown, signal: AbortSignal) =>
  (path === "session" ? authority : commands).route(
    new Request(`https://armada.example/api/runtime/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.runtimeToken}`, "x-armada-runtime-epoch": session.epoch },
      body: JSON.stringify(body),
      signal,
    }),
  ) as Promise<Response>;

const delivered = new Map<string, number>();
const deliveries: number[] = [];
async function runtime(session: (typeof sessions)[number]) {
  // The deployed fallback: one session check every 20 s, polls back to back, results posted at once.
  const lease = setInterval(() => {
    void post("session", session, {}, AbortSignal.any([stop.signal, AbortSignal.timeout(8000)])).catch(() => {});
  }, 20000);
  void post("session", session, {}, stop.signal).catch(() => {});
  try {
    while (!stop.signal.aborted) {
      const started = performance.now();
      const response = await post("poll", session, { epoch: session.epoch }, stop.signal).catch(() => null);
      const body = (await response?.json().catch(() => null)) as { command?: { requestId: string } | null } | null;
      const requestId = body?.command?.requestId;
      if (requestId) {
        const sent = delivered.get(requestId);
        if (sent !== undefined) deliveries.push(performance.now() - sent);
        await post(
          "results",
          session,
          { epoch: session.epoch, requestId, status: 200, body: { version: 1, requestId, result: {} } },
          stop.signal,
        ).catch(() => {});
      } else if (performance.now() - started < 500) await sleep(1000);
    }
  } finally {
    clearInterval(lease);
  }
}

const health: number[] = [];
let unhealthy = 0;
const wakes: number[] = [];
async function probe() {
  while (!stop.signal.aborted) {
    const started = performance.now();
    const ok = await Promise.race([pooled.query("select 1").then(() => true), sleep(2000).then(() => false)]);
    if (ok) health.push(performance.now() - started);
    else unhealthy++;
    await sleep(500);
  }
}
async function wake() {
  while (!stop.signal.aborted) {
    const started = performance.now();
    await pooled.transaction!(async (tx) => {
      for (let step = 0; step < 4; step++) await tx.query("select 1");
    });
    wakes.push(performance.now() - started);
    await sleep(250);
  }
}
async function enqueue() {
  let index = 0;
  while (!stop.signal.aborted) {
    await sleep(1000);
    const session = sessions[index++ % sessions.length]!;
    const requestId = crypto.randomUUID();
    delivered.set(requestId, performance.now());
    // Owner-side admission, as a launch or follow-up does; it shares the pool but not the runtime lane.
    await commands
      .enqueue(people.owner, { version: 1, sandboxId: session.id, requestId, op: "health" }, session.epoch)
      .catch(() => {});
  }
}

// The restart: every runtime falls back at the same instant.
const loops = [...sessions.map(runtime), probe(), wake(), enqueue()];
await sleep(seconds * 1000);
stop.abort();
await Promise.allSettled(loops);

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!) : NaN;
};
const line = (name: string, values: number[], extra = "") =>
  console.log(
    `${name.padEnd(18)} n=${String(values.length).padStart(4)} p50=${quantile(values, 0.5)}ms p95=${quantile(values, 0.95)}ms max=${quantile(values, 1)}ms${extra}`,
  );
console.log(
  `runtimes=${runtimes} pool=${poolMax} rtt=${rtt}ms notify=${values.notify} seconds=${seconds} root=${root}`,
);
line("/healthz", health, ` over 2s=${unhealthy}`);
line("durable wake", wakes);
line("command delivery", deliveries, ` undelivered=${delivered.size - deliveries.length}`);
await db.close();
process.exit(0);

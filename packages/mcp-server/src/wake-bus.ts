import type { Sql } from "@armada/core";

export function createWakeBus() {
  const listeners = new Map<string, Set<() => void>>();
  let notifyHealthy = false;
  function subscribe(key: string, wake: () => void) {
    let group = listeners.get(key);
    if (!group) {
      group = new Set();
      listeners.set(key, group);
    }
    group.add(wake);
    return () => {
      group.delete(wake);
      if (!group.size && listeners.get(key) === group) listeners.delete(key);
    };
  }
  function notify(key: string) {
    for (const wake of [...(listeners.get(key) ?? [])]) wake();
  }
  async function wait(key: string, signal: AbortSignal, maxMs: number, delay = waitForTimeout) {
    if (signal.aborted) return;
    const wake = new AbortController();
    const waiting = AbortSignal.any([signal, wake.signal]);
    const unsubscribe = subscribe(key, () => wake.abort());
    const { promise, resolve } = Promise.withResolvers<void>();
    const onAbort = () => resolve();
    waiting.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([promise, delay(maxMs, waiting)]);
    } finally {
      waiting.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }
  // Subscribe before the database read so a commit during the read is retained.
  function watch(...keys: string[]) {
    let wake = new AbortController();
    const unsubscribe = keys.map((key) => subscribe(key, () => wake.abort()));
    const close = () => {
      for (const off of unsubscribe) off();
    };
    return {
      close,
      [Symbol.dispose]: close,
      async wait(signal: AbortSignal, ms = 0, delay = waitForAbort) {
        if (!wake.signal.aborted && !signal.aborted) {
          const waiting = AbortSignal.any([signal, wake.signal]);
          const { promise, resolve } = Promise.withResolvers<void>();
          const onAbort = () => resolve();
          waiting.addEventListener("abort", onAbort, { once: true });
          try {
            await Promise.race([promise, delay(ms, waiting)]);
          } finally {
            waiting.removeEventListener("abort", onAbort);
          }
        }
        const notified = wake.signal.aborted;
        if (notified) wake = new AbortController();
        return notified;
      },
    };
  }
  return {
    subscribe,
    notify,
    wait,
    watch,
    isNotifyHealthy: () => notifyHealthy,
    setNotifyHealthy(healthy: boolean) {
      notifyHealthy = healthy;
    },
  };
}

function waitForAbort(_ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export async function waitForTimeout(ms: number, signal: AbortSignal, unref = false) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (unref) timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export const eventFeedWakeKey = (sandboxId: string) => `events:${sandboxId.toLowerCase()}`;

export const EVENT_NOTIFY_CHANNEL = "armada_events";
export const SNAPSHOT_PROGRESS_NOTIFY_PREFIX = "snapshot-progress:";
export interface PgNotifyClient {
  listen(
    channel: string,
    onNotify: (payload: string) => void,
  ): Promise<{ unlisten(): Promise<void>; closed?: Promise<void> } | (() => Promise<void>)>;
  ping?(signal: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}
const NOTIFY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const origin = crypto.randomUUID();
export const runtimeNotifyPayload = (kind: "command" | "reply", id: string) => `runtime-${kind}:${origin}:${id}`;
export const remoteReplyKey = (id: string) => `remote-reply:${id.toLowerCase()}`;

function receiveRuntimeWake(wakes: ReturnType<typeof createWakeBus>, payload: string) {
  const [kind, sender, id, extra] = payload.split(":");
  if (extra !== undefined || !sender || sender === origin || !NOTIFY_UUID.test(sender) || !id || !NOTIFY_UUID.test(id))
    return;
  if (kind !== "runtime-command" && kind !== "runtime-reply") return;
  wakes.notify(`socket:${id.toLowerCase()}`);
  wakes.notify(kind === "runtime-command" ? `poll:${id.toLowerCase()}` : remoteReplyKey(id));
}

export function startEventNotifyListener(
  clientOrFactory: PgNotifyClient | (() => PgNotifyClient),
  wakes = runtimeWakes,
  logError: (line: string) => void = console.error,
  options: {
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    healthCheckMs?: number;
    healthTimeoutMs?: number;
    onSnapshotProgress?: (payload: string) => void;
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  } = {},
) {
  const initialBackoffMs = options.initialBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const healthCheckMs = options.healthCheckMs ?? 30_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
  const wait = options.wait ?? ((ms, signal) => waitForTimeout(ms, signal, true));
  const stop = new AbortController();
  const closedClients = new WeakSet<PgNotifyClient>();
  let healthy = false;
  let closing: Promise<void> | undefined;
  let activeClient: PgNotifyClient | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;
  const setHealthy = (value: boolean) => {
    healthy = value;
    wakes.setNotifyHealthy(value);
  };
  const closeClient = async (target: PgNotifyClient | undefined) => {
    if (!target || closedClients.has(target)) return;
    closedClients.add(target);
    await target.close?.().catch(() => {});
  };
  const { promise: ready, resolve: markReady } = Promise.withResolvers<void>();
  const loop = Promise.resolve().then(async () => {
    let backoff = initialBackoffMs;
    let logged = false;
    const markUnavailable = () => {
      setHealthy(false);
      if (stop.signal.aborted || logged) return;
      logged = true;
      logError("armada: postgres event notify listener unavailable; using recheck timer.");
    };
    while (!stop.signal.aborted) {
      const current = typeof clientOrFactory === "function" ? clientOrFactory() : clientOrFactory;
      activeClient = current;
      try {
        const handle = await current.listen(EVENT_NOTIFY_CHANNEL, (p) => {
          if (NOTIFY_UUID.test(p)) wakes.notify(eventFeedWakeKey(p));
          else if (p.startsWith(SNAPSHOT_PROGRESS_NOTIFY_PREFIX))
            options.onSnapshotProgress?.(p.slice(SNAPSHOT_PROGRESS_NOTIFY_PREFIX.length));
          else if (p.startsWith("runtime-")) receiveRuntimeWake(wakes, p);
          else if (p === "jobs") wakes.notify(p);
          else if (p.startsWith("host:") && NOTIFY_UUID.test(p.slice(5))) wakes.notify(p.toLowerCase());
        });
        closedClients.delete(current);
        const unlisten = typeof handle === "function" ? handle : () => handle.unlisten();
        if (stop.signal.aborted) {
          await unlisten().catch(() => {});
          await closeClient(current);
          break;
        }
        unsubscribe = unlisten;
        backoff = initialBackoffMs;
        logged = false;
        setHealthy(true);
        markReady();
        const disconnected = typeof handle === "object" ? handle.closed : undefined;
        if (!disconnected && !current.ping) return;
        if (disconnected && !current.ping) {
          await Promise.race([disconnected.catch(() => {}), waitForAbort(0, stop.signal)]);
        } else {
          let dropped = false;
          const drop = disconnected
            ?.catch(() => {})
            .then(() => {
              dropped = true;
            });
          while (!stop.signal.aborted && !dropped) {
            const waitDone = wait(healthCheckMs, stop.signal);
            await (drop ? Promise.race([waitDone, drop]) : waitDone);
            if (stop.signal.aborted || dropped) break;
            const probeAbort = new AbortController();
            const probeSignal = AbortSignal.any([stop.signal, probeAbort.signal]);
            const cancelTimeout = options.wait
              ? undefined
              : (() => {
                  const timer = setTimeout(() => probeAbort.abort(new Error("notify_probe_timeout")), healthTimeoutMs);
                  timer.unref?.();
                  return () => clearTimeout(timer);
                })();
            try {
              await current.ping!(probeSignal);
            } catch {
              dropped = true;
            } finally {
              cancelTimeout?.();
              probeAbort.abort();
            }
          }
        }
        if (stop.signal.aborted) return;
        unsubscribe = undefined;
        markUnavailable();
        await closeClient(current);
      } catch {
        markUnavailable();
        await closeClient(current);
        markReady();
      }
      if (stop.signal.aborted) break;
      await wait(backoff, stop.signal);
      backoff = Math.min(maxBackoffMs, backoff * 2);
    }
    markReady();
  });
  return {
    ready,
    isHealthy: () => healthy,
    close() {
      if (closing) return closing;
      setHealthy(false);
      stop.abort();
      closing = (async () => {
        await loop;
        const off = unsubscribe;
        unsubscribe = undefined;
        await off?.().catch(() => {});
        await closeClient(activeClient);
      })();
      return closing;
    },
  };
}

export const SANDBOX_ADMISSION_WAKE = "sandbox-admission";

export const runtimeWakes = createWakeBus();
export const SANDBOX_ADMISSION_TIMEOUT_MS = 120_000;

export async function waitForSandboxAdmission<T>(
  signal: AbortSignal,
  attempt: () => Promise<{ busy: true } | { busy: false; result: T }>,
  waitFirst = false,
) {
  const wake = runtimeWakes.watch(SANDBOX_ADMISSION_WAKE);
  try {
    if (waitFirst) await wake.wait(signal);
    while (true) {
      signal.throwIfAborted();
      const admission = await attempt();
      if (!admission.busy) return admission.result;
      await wake.wait(signal);
    }
  } finally {
    wake.close();
  }
}

// Scoped authority calls reuse the original SQL transaction object. Only its owner knows
// when the write commits, so collect wake keys there instead of publishing on reentry.
const transactionWakes = new WeakMap<Sql, Set<string>>();
type TransactionLogs = {
  exclusive: (<T>(work: (owner: Sql) => Promise<T>) => Promise<T>) | undefined;
  ambiguous?: boolean;
  failed: boolean;
  logs: Array<() => void>;
  savepoints: Array<{ name: string; offset: number }>;
};
const transactionLogs = new WeakMap<Sql["query"], TransactionLogs>();

export function shareTransactionLogs(tx: Sql, wrapper: Sql) {
  const pending = transactionLogs.get(tx.query);
  if (pending) transactionLogs.set(wrapper.query, pending);
  return wrapper;
}

// WARNING: PostgreSQL can acknowledge COMMIT as ROLLBACK after a swallowed SQL error.
export function noteLogQueryFailure(query: Sql["query"]) {
  const pending = transactionLogs.get(query);
  if (pending) pending.failed = true;
}

export function noteLogSavepoint(query: Sql["query"], text: string) {
  const pending = transactionLogs.get(query);
  if (!pending) return;
  const prefix = text.slice(0, 1024).trimStart();
  const candidate = /^(?:savepoint|rollback|release|abort|commit|end)\b|^(?:;|--|\/\*|$)/i;
  if (!candidate.test(prefix)) return;
  const control =
    text.length <= 1024
      ? prefix
          .replace(/"(?:[^"]|"")*"|\/\*[^*/]*\*\/|--[^\r\n]*/g, (token) => (token.startsWith('"') ? token : " "))
          .trimStart()
      : "";
  if (!candidate.test(control)) return;
  const command =
    /^\s*(savepoint|rollback\s+to(?:\s+savepoint)?|release(?:\s+savepoint)?)\s+(?:"((?:[^"]|"")+)"|([a-z_][a-z0-9_$]{0,62}))\s*(?:;\s*)?$/i.exec(
      control,
    );
  const name = command?.[2]?.replaceAll('""', '"') ?? command?.[3]?.toLowerCase();
  if (!command || !name || Buffer.byteLength(name) > 63) {
    pending.ambiguous = true;
    return;
  }
  const { logs, savepoints } = pending;
  const action = command[1]!.toLowerCase();
  if (action === "savepoint") {
    savepoints.push({ name, offset: logs.length });
    return;
  }
  const index = savepoints.findLastIndex((point) => point.name === name);
  if (index < 0) {
    pending.ambiguous = true;
    return;
  }
  if (action.startsWith("rollback")) {
    pending.failed = false;
    logs.length = savepoints[index]!.offset;
    savepoints.length = index + 1;
  } else savepoints.length = index;
}

export function withAdmissionRead<T>(tx: Sql, read: (owner: Sql) => Promise<T>) {
  const exclusive = transactionLogs.get(tx.query)?.exclusive;
  return exclusive ? exclusive(read) : read(tx);
}

export function collectTransactionWakes(tx: Sql, exclusive?: TransactionLogs["exclusive"]) {
  const keys = new Set<string>();
  const logs: Array<() => void> = [];
  transactionWakes.set(tx, keys);
  const pending: TransactionLogs = { logs, savepoints: [], failed: false, exclusive };
  transactionLogs.set(tx.query, pending);
  return () => {
    for (const key of keys) runtimeWakes.notify(key);
    if (!pending.failed && !pending.ambiguous) for (const log of logs) log();
  };
}

export function hasTransactionLogs(tx: Sql) {
  return transactionLogs.has(tx.query);
}

export function deferTransactionLog(tx: Sql, log: () => void) {
  const pending = transactionLogs.get(tx.query);
  pending?.logs.push(log);
  return pending !== undefined;
}

export function deferTransactionWake(tx: Sql, key: string) {
  const keys = transactionWakes.get(tx);
  keys?.add(key);
  return keys !== undefined;
}
export function shareTransactionWakes(tx: Sql, wrapper: Sql) {
  const pending = transactionWakes.get(tx);
  if (pending) transactionWakes.set(wrapper, pending);
  return shareTransactionLogs(tx, wrapper);
}

export async function broadcastTransactionWake(tx: Sql, key: string) {
  deferTransactionWake(tx, key);
  await tx.query("select pg_catalog.pg_notify($1,$2)", [EVENT_NOTIFY_CHANNEL, key]);
}

import type { Sql } from "@armada/core";
import { currentRequestId, observeTriggerJobs } from "./request-observability.ts";
import { measureDbAcquire, measureSqlQuery } from "./request-timing.ts";
import {
  collectTransactionWakes,
  hasTransactionLogs,
  noteLogQueryFailure,
  noteLogSavepoint,
  type PgNotifyClient,
  shareTransactionLogs,
} from "./wake-bus.ts";

/** Set ownsCommit for report attribution only when begin owns the outer commit, never for savepoint release. */
export interface SqlDriver {
  unsafe(text: string, params: never[]): PromiseLike<unknown>;
  reserve?(): Promise<SqlDriver & { release(): void }>;
  autonomous?(text: string, params: never[]): PromiseLike<unknown>;
  ownsCommit?: true;
  begin?<T>(work: (driver: SqlDriver) => Promise<T>): Promise<T>;
}

export type ConnectionSlot = <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

export function connectionSlots(limit: number) {
  let free = limit;
  const waiting: (() => void)[] = [];
  const slot: ConnectionSlot = async (work, signal) => {
    signal?.throwIfAborted();
    if (free > 0) free--;
    else
      await new Promise<void>((resolve, reject) => {
        const leave = () => {
          waiting.splice(waiting.indexOf(admit), 1);
          reject(signal?.reason);
        };
        const admit = () => {
          signal?.removeEventListener("abort", leave);
          resolve();
        };
        waiting.push(admit);
        signal?.addEventListener("abort", leave, { once: true });
      });
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
  return slot;
}

/**
 * A Postgres array literal for a JS array: `{"a","b"}`, `NULL` for null, nested arrays for nesting.
 * Bun sends a JS array parameter in a form Postgres refuses for `$1::uuid[]` or `$1::text[]`
 * (22P02, "Array value must start with \"{\""), so arrays are sent as text and cast by the query.
 */
export function pgArray(items: readonly unknown[]): string {
  const element = (item: unknown): string => {
    if (item === null || item === undefined) return "NULL";
    if (Array.isArray(item)) return pgArray(item);
    return `"${String(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  };
  return `{${items.map(element).join(",")}}`;
}

const pools = new WeakMap<Sql["query"], Sql>();
const reports = new WeakMap<unknown[], { text: string; id: string; requestId: string }>();

export function withReportTransaction<T>(sql: Sql, write: (tx: Sql) => Promise<T>) {
  if (hasTransactionLogs(sql)) return write(sql);
  const pool = sql.transaction ? sql : pools.get(sql.query);
  return pool?.transaction ? pool.transaction(write) : write(sql);
}

export async function queryReport(tx: Sql, requestId: string | undefined, id: string, text: string, params: unknown[]) {
  if (!requestId || requestId !== currentRequestId()) return tx.query(text, params);
  reports.set(params, { text, id, requestId });
  try {
    return await tx.query(text, params);
  } finally {
    reports.delete(params);
  }
}

/** `Sql` over a Bun-style driver: array parameters become array literals, everything else goes through as is. */
export function sqlOver(driver: SqlDriver): Sql {
  return createAdapter(driver).adapter;
}

function createAdapter(driver: SqlDriver, commitOwner = false) {
  const execute = async <T>(text: string, params: unknown[] = []) => {
    const sent = params.map((param) => (Array.isArray(param) ? pgArray(param) : param));
    // Bun infers a JSONB parameter from a direct cast and JSON-encodes string values again.
    // The shared Sql contract takes explicitly serialized JSON strings; force text wire encoding
    // before PostgreSQL parses those bytes as JSON. Do not alter object/non-string parameters.
    const encoded = text.replace(/\$(\d+)::(jsonb|json)\b/g, (cast, index: string, kind: string) =>
      typeof params[Number(index) - 1] === "string" ? `$${index}::text::${kind}` : cast,
    );
    const rows = (await measureSqlQuery(async () => {
      const connection = driver.reserve ? await measureDbAcquire(() => driver.reserve!()) : undefined;
      try {
        const dispatched = (connection ?? driver).unsafe(encoded, sent as never[]);
        return await Promise.resolve(dispatched).catch((error) => {
          noteLogQueryFailure(query);
          throw error;
        });
      } finally {
        connection?.release();
      }
    })) as unknown as T[];
    noteLogSavepoint(query, text);
    return { rows: Array.from(rows) };
  };
  let evidence: Promise<void> | undefined;
  async function exclusive<T>(work: (owner: Sql) => Promise<T>) {
    while (evidence) await evidence;
    const done = Promise.withResolvers<void>();
    evidence = done.promise;
    try {
      return await work(shareTransactionLogs(adapter, { query: execute }));
    } finally {
      evidence = undefined;
      done.resolve();
    }
  }
  const query: Sql["query"] = async <T>(text: string, params: unknown[] = []) => {
    while (evidence) await evidence;
    const report = reports.get(params);
    if (!commitOwner || !report || report.text !== text || report.requestId !== currentRequestId())
      return execute<T>(text, params);

    reports.delete(params);
    return exclusive(async (owner) => {
      const admissions = await observeTriggerJobs(owner, report.id, "report");
      const result = await execute<T>(text, params);
      if (result.rows.length) await admissions?.();
      return result;
    });
  };
  const transaction = driver.begin;
  const adapter: Sql = {
    query,
    ...(driver.autonomous ? { autonomousQuery: sqlOver({ unsafe: driver.autonomous }).query } : {}),
    ...(transaction
      ? {
          async transaction<T>(work: (sql: Sql) => Promise<T>) {
            let publish: (() => void) | undefined;
            const result = await transaction(async (tx) => {
              const { adapter: sql, exclusive } = createAdapter(tx, driver.ownsCommit);
              publish = collectTransactionWakes(sql, exclusive);
              return work(sql);
            });
            publish?.();
            return result;
          },
        }
      : {}),
  };
  if (transaction && driver.ownsCommit) pools.set(query, adapter);
  return { adapter, exclusive };
}

function isUnnamedPooler(url: string) {
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    throw new Error("Invalid database URL.");
  }
  return address.hostname.toLowerCase().endsWith(".pooler.supabase.com") && ["", "5432", "6543"].includes(address.port);
}

export function unnamedParameters(params: never[]) {
  return params.map((value: unknown) => {
    if (value instanceof Date) return value.toISOString();
    if (
      value !== null &&
      typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    )
      return JSON.stringify(value);
    return value;
  }) as never[];
}

/** `Sql` over Bun's Postgres client, for the privileged `ARMADA_DATABASE_URL` connection. */
export function bunSql(url: string, max = 3, queryTimeoutMs?: number): Sql & { close(): Promise<void> } {
  const unnamedPooler = isUnnamedPooler(url);
  // Use a single Parse/Bind/Execute exchange on both shared pooler modes, including cold statements.
  // Session mode supports named statements, but preparing a cache miss adds a Describe exchange.
  // Transaction mode additionally cannot retain named statements across backend leases.
  // Bun 1.4.2 unnamed binds need explicit Date/JSON encoding (fixed upstream in 1.4.4).
  const parameters = (params: never[]): never[] => (unnamedPooler ? unnamedParameters(params) : params);
  const options = {
    ...(unnamedPooler ? { prepare: false } : {}),
    connectionTimeout: queryTimeoutMs ? 1 : 5,
    idleTimeout: 30,
    ...(queryTimeoutMs ? { connection: { statement_timeout: queryTimeoutMs } } : {}),
  };
  const client = new Bun.SQL(url, { ...options, max });
  // Never starve durable pre-refresh claims behind owner transactions in the main pool.
  const autonomous = new Bun.SQL(url, { ...options, max: 1 });
  return {
    ...sqlOver({
      ownsCommit: true,
      autonomous: async (text, params) => {
        const connection = await measureDbAcquire(() => autonomous.reserve());
        try {
          return await connection.unsafe(text, parameters(params));
        } finally {
          connection.release();
        }
      },
      reserve: async () => {
        const connection = await client.reserve();
        return {
          unsafe: (text, params) => connection.unsafe(text, parameters(params)),
          release: () => connection.release(),
        };
      },
      unsafe: (text, params) => client.unsafe(text, parameters(params)),
      begin: async (work) => {
        const connection = await measureDbAcquire(() => client.reserve());
        try {
          return await connection.begin((transaction) =>
            work({ unsafe: (text, params) => transaction.unsafe(text, parameters(params)) }),
          );
        } finally {
          connection.release();
        }
      },
    }),
    close: async () => {
      await Promise.all([client.close(), autonomous.close()]);
    },
  };
}

export function createPgNotifyClient(url: string) {
  const client = new Bun.SQL(url, {
    ...(isUnnamedPooler(url) ? { prepare: false } : {}),
    max: 1,
    connectionTimeout: 5,
    idleTimeout: 0,
  }) as unknown as {
    listen(channel: string, onNotify: (payload: string) => void): Promise<{ unlisten(): Promise<void> }>;
    close(): Promise<void>;
  };
  return {
    listen: (channel, onNotify) => client.listen(channel, onNotify),
    async ping(signal: AbortSignal) {
      if (signal.aborted) throw signal.reason ?? new Error("notify_probe_aborted");
      const probe = (async () => {
        const handle = await client.listen("armada_events_probe", () => {});
        await handle.unlisten();
      })();
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          probe,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(signal.reason ?? new Error("notify_probe_aborted"));
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
        void probe.catch(() => {});
      }
    },
    close: () => client.close(),
  } satisfies PgNotifyClient;
}

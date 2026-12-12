import { expect, test } from "bun:test";
import { encryptSecret } from "@armada/core/server";
import type { ServerWebSocket } from "bun";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments, scopedRuntimeSql } from "../src/runtime-enrolment.ts";
import { createRuntimeSockets, type RuntimeSocketData } from "../src/runtime-sockets.ts";
import { sqlOver } from "../src/sql.ts";
import { runtimeNotifyPayload, runtimeWakes, startEventNotifyListener } from "../src/wake-bus.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const sharedDatabase = rowOnlyDatabase();

async function fixture(wait?: (ms: number) => Promise<void>, afterHeads?: () => Promise<void>) {
  const { db, people } = await sharedDatabase();
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status)
    select $1,id,org_id,owner_id,'socket-native','codex','ready' from goldens where owner_id=$2 and visibility='private' limit 1`,
    [id, people.owner],
  );
  const sql = sqlOver({
    unsafe: async (q, v) => {
      const result = await db.query(q, v);
      if (q.includes("from public.runtime_commands c")) await afterHeads?.();
      return result.rows;
    },
    begin: (work) => db.transaction((tx) => work({ unsafe: async (q, v) => (await tx.query(q, v)).rows })),
  });
  let now = 0;
  const authority = createRuntimeEnrolments(sql, ENCRYPTION_KEY),
    commands = createRuntimeCommands(authority, ENCRYPTION_KEY, wait && { now: () => now, wait });
  const enrol = async (sandboxId: string = id) =>
    authority.enrol((await authority.issue({ sandboxId, ownerId: people.owner, configuration: {} })).enrolmentToken);
  const timers = new Set<() => void>();
  const sockets = createRuntimeSockets(authority, commands, {
    now: () => now,
    every(ms, callback) {
      expect(ms).toBe(1000);
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
  });
  const tick = async (ms = 1000) => {
    now += ms;
    for (const callback of [...timers]) await callback();
  };
  const request = (token: string, epoch: string) =>
    new Request("https://armada.example/api/runtime/channel", {
      headers: { upgrade: "websocket", authorization: `Bearer ${token}`, "x-armada-runtime-epoch": epoch },
    });
  async function connect(active: Awaited<ReturnType<typeof enrol>>, onCommand?: (id: string) => void) {
    let data: RuntimeSocketData | undefined;
    expect(
      await sockets.upgrade(request(active.runtimeToken, active.epoch), (value) => {
        data = value;
        return true;
      }),
    ).toBeUndefined();
    if (!data) throw Error("missing upgrade data");
    const sent: { type: string; epoch: string; request?: { requestId: string } }[] = [];
    let code: number | undefined;
    const closed = Promise.withResolvers<number>();
    const fake = {
      data,
      send(value: string) {
        const frame = JSON.parse(value);
        sent.push(frame);
        if (frame.type === "command") onCommand?.(frame.request.requestId);
        return Buffer.byteLength(value);
      },
      close(value: number) {
        code = value;
        closed.resolve(value);
      },
    } as unknown as ServerWebSocket<RuntimeSocketData>;
    sockets.websocket.open?.(fake);
    return {
      fake,
      sent,
      code: () => code,
      closed: closed.promise,
      message: (value: unknown) => sockets.websocket.message(fake, JSON.stringify(value)),
    };
  }
  return { db, sql, people, id, authority, commands, sockets, enrol, request, connect, tick, timers };
}

test("authenticated ready/ping delivers one pending command, and HTTP ACK advances the durable socket head", async () => {
  const f = await fixture();
  try {
    const active = await f.enrol();
    for (const requestId of ["first", "second"])
      await f.commands.enqueue(f.people.owner, { version: 1, sandboxId: f.id, requestId, op: "health" });
    const second = Promise.withResolvers<void>();
    const socket = await f.connect(active, (id) => {
      if (id === "second") second.resolve();
    });
    expect(socket.sent).toHaveLength(0);
    await socket.message({ type: "ready", epoch: active.epoch });
    expect(socket.sent).toMatchObject([{ type: "command", epoch: active.epoch, request: { requestId: "first" } }]);
    await f.tick();
    await f.tick();
    expect(socket.sent).toHaveLength(1); // Do not queue copies while native RPC is running.
    await f.commands.complete(active.runtimeToken, active.epoch, {
      epoch: active.epoch,
      requestId: "first",
      status: 200,
      body: {},
    });
    await second.promise;
    expect(socket.sent.at(-1)).toMatchObject({ type: "command", request: { requestId: "second" } });
    await socket.message({ type: "ping", epoch: active.epoch });
    expect(socket.sent.at(-1)).toEqual({ type: "pong", epoch: active.epoch });
    await f.sockets.stop();
    expect(socket.code()).toBe(1012);
    expect(f.timers.size).toBe(0);
    expect((await f.sockets.upgrade(f.request(active.runtimeToken, active.epoch), () => true))?.status).toBe(503);
  } finally {
    await f.sockets.stop();
  }
});

test("replaced epoch fences idle and busy sockets before delivering another command or heartbeat", async () => {
  const f = await fixture();
  try {
    const old = await f.enrol(),
      socket = await f.connect(old);
    await socket.message({ type: "ready", epoch: old.epoch });
    const current = await f.enrol();
    await f.commands.enqueue(f.people.owner, { version: 1, sandboxId: f.id, requestId: "new-epoch", op: "health" });
    expect(await socket.closed).toBe(4401);
    expect(socket.sent).toHaveLength(0);
    expect((await f.sockets.upgrade(f.request(old.runtimeToken, old.epoch), () => true))?.status).toBe(401);
    const fresh = await f.connect(current);
    await fresh.message({ type: "ready", epoch: current.epoch });
    expect(fresh.sent).toHaveLength(1);
    await fresh.message({ type: "ping", epoch: old.epoch });
    expect(fresh.code()).toBe(4401);
    expect(fresh.sent).toHaveLength(1);
  } finally {
    await f.sockets.stop();
  }
});

test("control frame bounds, ready/idle deadlines and malformed upgrades cannot leak or grow delivery queues", async () => {
  const f = await fixture();
  try {
    const active = await f.enrol();
    expect(
      (await f.sockets.upgrade(new Request("https://armada.example/api/runtime/channel"), () => true))?.status,
    ).toBe(426);
    expect((await f.sockets.upgrade(f.request("invalid", active.epoch), () => true))?.status).toBe(401);
    expect((await f.sockets.upgrade(f.request(active.runtimeToken, active.epoch), () => false))?.status).toBe(400);
    const missingReady = await f.connect(active);
    await f.tick(8000);
    expect(missingReady.code()).toBe(1002);
    const idle = await f.connect(active);
    await idle.message({ type: "ready", epoch: active.epoch });
    await f.tick(30000);
    expect(idle.code()).toBe(1001);
    for (const frame of [
      { type: "ping", epoch: active.epoch },
      { type: "ready", epoch: active.epoch, extra: true },
      { type: "results", epoch: active.epoch },
    ]) {
      const socket = await f.connect(active);
      await socket.message(frame);
      expect(socket.code()).toBe(1002);
      expect(socket.sent).toHaveLength(0);
    }
    const binary = await f.connect(active);
    await f.sockets.websocket.message(binary.fake, Buffer.from("{}"));
    expect(binary.code()).toBe(1002);
    const large = await f.connect(active);
    await f.sockets.websocket.message(large.fake, "x".repeat(1025));
    expect(large.code()).toBe(1002);
    expect(f.timers.size).toBe(0);
  } finally {
    await f.sockets.stop();
  }
});

test("local enqueue and result reach an idle socket and reply waiter with frozen clocks", async () => {
  const sleeping = Promise.withResolvers<number>();
  const f = await fixture((ms) => {
    sleeping.resolve(ms);
    return new Promise<void>(() => {});
  });
  const abort = new AbortController();
  try {
    const active = await f.enrol();
    const sent = Promise.withResolvers<string>();
    const socket = await f.connect(active, sent.resolve);
    await socket.message({ type: "ready", epoch: active.epoch });
    const request = { version: 1, sandboxId: f.id, requestId: "local", op: "health" } as const;
    const reply = f.commands.call(f.people.owner, request, { signal: abort.signal });
    void reply.catch(() => {});
    expect(await sent.promise).toBe(request.requestId);
    expect(await sleeping.promise).toBe(250);
    await f.commands.complete(active.runtimeToken, active.epoch, {
      epoch: active.epoch,
      requestId: request.requestId,
      status: 200,
      body: {},
    });
    expect(await reply).toMatchObject({ requestId: request.requestId, status: 200 });
  } finally {
    abort.abort();
    await f.sockets.stop();
  }
});

test("transaction-scoped enqueue wakes the socket on outer commit", async () => {
  const f = await fixture();
  let wakes = 0;
  const unsubscribe = runtimeWakes.subscribe(`socket:${f.id}`, () => wakes++);
  try {
    const active = await f.enrol();
    const sent = Promise.withResolvers<string>();
    const socket = await f.connect(active, sent.resolve);
    await socket.message({ type: "ready", epoch: active.epoch });
    const enqueue = (requestId: string, rollback = false) =>
      f.sql.transaction!(async (tx) => {
        const scoped = createRuntimeCommands(
          createRuntimeEnrolments(scopedRuntimeSql(tx), ENCRYPTION_KEY),
          ENCRYPTION_KEY,
        );
        await scoped.enqueue(f.people.owner, { version: 1, sandboxId: f.id, requestId, op: "health" });
        expect(wakes).toBe(0);
        if (rollback) throw Error("rollback");
      });
    await expect(enqueue("rolled-back", true)).rejects.toThrow("rollback");
    expect(wakes).toBe(0);
    await enqueue("nested");
    expect(wakes).toBe(1);
    expect(await sent.promise).toBe("nested");
  } finally {
    unsubscribe();
    await f.sockets.stop();
  }
});

test("socket and reply polls deliver writes from another process without wakes", async () => {
  const sleeping = Promise.withResolvers<number>();
  const tickReply = Promise.withResolvers<void>();
  const f = await fixture((ms) => {
    sleeping.resolve(ms);
    return tickReply.promise;
  });
  const abort = new AbortController();
  try {
    const active = await f.enrol();
    const socket = await f.connect(active);
    await socket.message({ type: "ready", epoch: active.epoch });
    const request = { version: 1, sandboxId: f.id, requestId: "remote", op: "health" } as const;
    const sealed = await encryptSecret(JSON.stringify(request), ENCRYPTION_KEY);
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      request.requestId,
      active.epoch,
      sealed,
    ]);
    const reply = f.commands.call(f.people.owner, request, { signal: abort.signal });
    void reply.catch(() => {});
    expect(await sleeping.promise).toBe(250);
    expect(socket.sent).toHaveLength(0);
    await f.tick();
    expect(socket.sent).toHaveLength(0);
    await f.tick(15_000);
    expect(socket.sent).toMatchObject([{ type: "command", request: { requestId: request.requestId } }]);
    const result = { epoch: active.epoch, requestId: request.requestId, status: 200, body: {} };
    await f.db.query("update runtime_commands set result_enc=$1 where sandbox_id=$2 and request_id=$3", [
      await encryptSecret(JSON.stringify(result), ENCRYPTION_KEY),
      f.id,
      request.requestId,
    ]);
    tickReply.resolve();
    expect(await reply).toEqual(result);
  } finally {
    abort.abort();
    await f.sockets.stop();
  }
});

test("a missed wake delivers a five-second guest read in one shared check across idle sockets", async () => {
  const f = await fixture(async () => {});
  try {
    const peers = await f.db.query<{ id: string }>(
      `insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status)
       select gen_random_uuid(),golden_id,org_id,owner_id,'peer-'||i,harness,'ready'
       from sandboxes cross join generate_series(1,7) i where id=$1 returning id`,
      [f.id],
    );
    const active = await f.enrol();
    const sockets = [];
    for (const session of [active, ...(await Promise.all(peers.rows.map(({ id }) => f.enrol(id))))]) {
      const socket = await f.connect(session);
      await socket.message({ type: "ready", epoch: session.epoch });
      sockets.push(socket);
    }
    let queries = 0;
    const query = f.authority.query;
    f.authority.query = ((...args: Parameters<typeof query>) => {
      queries++;
      return query(...args);
    }) as typeof query;
    const read = { version: 1, sandboxId: f.id, requestId: "resources_5000_missed", op: "resourceObservation" };
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      read.requestId,
      active.epoch,
      await encryptSecret(JSON.stringify(read), ENCRYPTION_KEY),
    ]);
    await f.tick();
    await f.tick();
    expect(sockets.flatMap((socket) => socket.sent)).toMatchObject([{ type: "command", request: read }]);
    expect(queries).toBe(1);
    expect(f.timers.size).toBe(1);
    for (const { fake } of sockets) f.sockets.websocket.close?.(fake, 1000, "");
    expect(f.timers.size).toBe(0);
  } finally {
    await f.sockets.stop();
  }
});

test("idle and waiting sockets skip FOR UPDATE polling and avoid duplicate withSession on ready and ping", async () => {
  const f = await fixture();
  let sessions = 0;
  let queries = 0;
  const origWithSession = f.authority.withSession;
  const origQuery = f.authority.query;
  f.authority.withSession = ((...args: Parameters<typeof origWithSession>) => {
    sessions++;
    return origWithSession(...args);
  }) as typeof origWithSession;
  f.authority.query = ((...args: Parameters<typeof origQuery>) => {
    queries++;
    return origQuery(...args);
  }) as typeof origQuery;
  try {
    const active = await f.enrol();
    const sent = Promise.withResolvers<string>();
    const socket = await f.connect(active, sent.resolve);
    sessions = 0;
    queries = 0;
    await socket.message({ type: "ready", epoch: active.epoch });
    expect(sessions).toBe(1);
    await f.tick(1000);
    expect([sessions, queries]).toEqual([1, 0]);
    await f.tick(1000);
    expect([sessions, queries]).toEqual([1, 1]);
    await socket.message({ type: "ping", epoch: active.epoch });
    expect(sessions).toBe(2);
    await f.commands.enqueue(f.people.owner, { version: 1, sandboxId: f.id, requestId: "busy", op: "health" });
    expect(await sent.promise).toBe("busy");
    await socket.message({ type: "ping", epoch: active.epoch });
    sessions = 0;
    queries = 0;
    await f.tick(1000);
    expect([sessions, queries]).toEqual([0, 0]);
    await f.tick(1000);
    expect([sessions, queries]).toEqual([0, 1]);
    const nextRequest = { version: 1, sandboxId: f.id, requestId: "busy-next", op: "health" } as const;
    await f.db.query("update runtime_commands set result_enc=$1 where sandbox_id=$2 and request_id=$3", [
      await encryptSecret(
        JSON.stringify({ epoch: active.epoch, requestId: "busy", status: 200, body: {} }),
        ENCRYPTION_KEY,
      ),
      f.id,
      "busy",
    ]);
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      nextRequest.requestId,
      active.epoch,
      await encryptSecret(JSON.stringify(nextRequest), ENCRYPTION_KEY),
    ]);
    await f.tick(15_000);
    expect(socket.sent.at(-1)).toMatchObject({ type: "command", request: { requestId: "busy-next" } });
    await f.tick(15_000);
    expect(socket.code()).toBe(1001);
  } finally {
    await f.sockets.stop();
  }
});

test("a stalled batch cannot block or erase a newer wake and cannot overlap a second scan", async () => {
  const entered = Promise.withResolvers<void>();
  const batch = Promise.withResolvers<void>();
  let queries = 0;
  const f = await fixture(undefined, async () => {
    queries++;
    entered.resolve();
    await batch.promise;
  });
  try {
    const active = await f.enrol();
    const delivered = Promise.withResolvers<string>();
    const socket = await f.connect(active, delivered.resolve);
    await socket.message({ type: "ready", epoch: active.epoch });
    const scan = f.tick(2000);
    await entered.promise;
    await f.tick(2000);
    expect(queries).toBe(1);
    await f.commands.enqueue(f.people.owner, { version: 1, sandboxId: f.id, requestId: "woken", op: "health" });
    expect(await delivered.promise).toBe("woken");
    await socket.message({ type: "ping", epoch: active.epoch });
    batch.resolve();
    await scan;
    await f.tick(2000);
    expect(socket.sent.map(({ type }) => type)).toEqual(["command", "pong"]);
  } finally {
    batch.resolve();
    await f.sockets.stop();
  }
});

test("a failed check leaves sockets open and a stale hint cannot deliver an expired read", async () => {
  const pending = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let checks = 0;
  const f = await fixture(
    async () => {},
    async () => {
      if (++checks === 1) throw Error("offline");
      entered.resolve();
      await pending.promise;
    },
  );
  try {
    const active = await f.enrol();
    const socket = await f.connect(active);
    await socket.message({ type: "ready", epoch: active.epoch });
    const request = { version: 1, sandboxId: f.id, requestId: "resources_5000_late", op: "resourceObservation" };
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      request.requestId,
      active.epoch,
      await encryptSecret(JSON.stringify(request), ENCRYPTION_KEY),
    ]);
    await f.tick(2000);
    expect(socket.code()).toBeUndefined();
    const scan = f.tick(2000);
    await entered.promise;
    await f.tick(2000);
    pending.resolve();
    await scan;
    expect(socket.sent).toHaveLength(0);
    expect(socket.code()).toBeUndefined();
  } finally {
    pending.resolve();
    await f.sockets.stop();
  }
});

test("shutdown drains the active check and discards hints for removed sockets", async () => {
  const pending = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await fixture(undefined, async () => {
    entered.resolve();
    await pending.promise;
  });
  try {
    const active = await f.enrol();
    const socket = await f.connect(active);
    await socket.message({ type: "ready", epoch: active.epoch });
    const work = { version: 1, sandboxId: f.id, requestId: "work", op: "health" };
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      work.requestId,
      active.epoch,
      await encryptSecret(JSON.stringify(work), ENCRYPTION_KEY),
    ]);
    let deliveries = 0;
    const next = f.commands.withNext;
    f.commands.withNext = ((...args: Parameters<typeof next>) => {
      deliveries++;
      return next(...args);
    }) as typeof next;
    const scan = f.tick(2000);
    await entered.promise;
    const stop = f.sockets.stop();
    expect(f.timers.size).toBe(0);
    expect(socket.code()).toBe(1012);
    pending.resolve();
    await Promise.all([scan, stop]);
    expect(deliveries).toBe(0);
  } finally {
    pending.resolve();
    await f.sockets.stop();
  }
});

test("remote commit notifications wake the socket and reply waiter without a timer or another delivery", async () => {
  const waiting = Promise.withResolvers<number>();
  const delay = Promise.withResolvers<void>();
  const f = await fixture((ms) => {
    waiting.resolve(ms);
    return delay.promise;
  });
  let receive!: (payload: string) => void;
  const listener = startEventNotifyListener({
    async listen(_channel, notify) {
      receive = notify;
      return async () => {};
    },
  });
  const abort = new AbortController();
  try {
    await listener.ready;
    const active = await f.enrol();
    const delivered = Promise.withResolvers<string>();
    const socket = await f.connect(active, (id) => delivered.resolve(id));
    await socket.message({ type: "ready", epoch: active.epoch });
    const command = { version: 1 as const, sandboxId: f.id, requestId: "remote", op: "health" as const };
    await f.db.query("insert into runtime_commands(sandbox_id,request_id,epoch,request_enc) values($1,$2,$3,$4)", [
      f.id,
      command.requestId,
      active.epoch,
      await encryptSecret(JSON.stringify(command), ENCRYPTION_KEY),
    ]);
    const result = f.commands.call(f.people.owner, command, { signal: abort.signal });
    void result.catch(() => {});
    expect(await waiting.promise).toBe(1000);
    const origin = crypto.randomUUID();
    let wakes = 0;
    const off = runtimeWakes.subscribe(`poll:${f.id}`, () => wakes++);
    try {
      receive(runtimeNotifyPayload("command", f.id));
      receive(`runtime-command:invalid:${f.id}`);
      receive(`runtime-command:${origin}:${f.id}:unexpected`);
      expect(wakes).toBe(0);
      receive(`runtime-command:${origin}:${f.id}`);
      expect(wakes).toBe(1);
    } finally {
      off();
    }
    expect(await delivered.promise).toBe(command.requestId);
    const reply = { epoch: active.epoch, requestId: command.requestId, status: 200, body: {} };
    await f.db.query("update runtime_commands set result_enc=$1 where sandbox_id=$2 and request_id=$3", [
      await encryptSecret(JSON.stringify(reply), ENCRYPTION_KEY),
      f.id,
      command.requestId,
    ]);
    receive(`runtime-reply:${origin}:${f.id}`);
    expect(await result).toEqual(reply);
    expect(socket.sent).toHaveLength(1);
  } finally {
    abort.abort();
    delay.resolve();
    await listener.close();
    await f.sockets.stop();
  }
});

import { expect, test } from "bun:test";
import { type DialoutIo, enrolRuntime, RuntimeChannelRevoked, RuntimeDialout } from "../src/dialout.ts";
import { type Driver, Journal, Runner } from "../src/index.ts";
import { PROTOCOL_VERSION, type RunnerRequest } from "../src/protocol.ts";
import { createRuntimeRelay } from "../src/relay-client.ts";

const session = { sandboxId: "logical", epoch: "1", runtimeToken: `armada_runtime_${"a".repeat(64)}` };
function clock(start = 0) {
  let elapsed = start;
  const timers = new Set<{ ms: number; dueAt: number; callback: () => void; repeat: boolean }>();
  const add = (ms: number, callback: () => void, repeat: boolean) => {
    const timer = { ms, dueAt: elapsed + ms, callback, repeat };
    timers.add(timer);
    return () => timers.delete(timer);
  };
  return {
    now: () => elapsed,
    after: (ms: number, callback: () => void) => add(ms, callback, false),
    every: (ms: number, callback: () => void) => add(ms, callback, true),
    advance(ms: number, dispatch = true) {
      elapsed += ms;
      if (!dispatch) return;
      for (const timer of [...timers])
        if (timer.dueAt <= elapsed) {
          if (timer.repeat) timer.dueAt = elapsed + timer.ms;
          else timers.delete(timer);
          timer.callback();
        }
    },
    fire(ms: number) {
      for (const timer of [...timers])
        if (timer.ms === ms) {
          if (!timer.repeat) timers.delete(timer);
          timer.callback();
        }
    },
    timers,
  };
}
class Socket extends EventTarget {
  sent: unknown[] = [];
  terminated = false;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  terminate() {
    this.terminated = true;
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("a relay restriction from enrolment prevents the first connection without revoking dialout", async () => {
  const origin = "https://armada.example";
  const io: DialoutIo = {
    ...clock(),
    socket() {
      throw Error("unexpected socket");
    },
    fetch: async () => Response.json({ ...session, relayDisabled: true, configuration: {} }),
  };
  const enrolled = await enrolRuntime({ serverUrl: origin, enrolmentToken: `armada_enrol_${"b".repeat(64)}` }, io);
  expect(createRuntimeRelay(origin, enrolled, { cwd: "/tmp" })).toBeUndefined();
  expect(new RuntimeDialout(origin, enrolled, io)).toBeInstanceOf(RuntimeDialout);
});

const enrolToken = `armada_enrol_${"b".repeat(64)}`;
function enrolStream(first: string, onPull?: (controller: ReadableStreamDefaultController<Uint8Array>) => void) {
  const s = {
    controller: undefined as ReadableStreamDefaultController<Uint8Array> | undefined,
    pulls: 0,
    cancelCalls: 0,
    reason: undefined as unknown,
  };
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        s.controller = c;
        c.enqueue(new TextEncoder().encode(first));
      },
      pull(c) {
        s.pulls++;
        onPull?.(c);
      },
      cancel(r) {
        s.cancelCalls++;
        s.reason = r;
      },
    }),
    { status: 200 },
  );
  return { response, state: s };
}
function enrolHarness(start = 101) {
  const time = clock(start);
  const run = {
    time,
    requests: 0,
    signal: undefined as AbortSignal | undefined,
    resolveFetch: (_r: Response) => {},
  };
  const pending = enrolRuntime(
    { serverUrl: "https://armada.example", enrolmentToken: enrolToken },
    {
      ...time,
      socket: () => {
        throw Error("unused");
      },
      fetch(_url, options) {
        run.requests++;
        run.signal = options.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          run.resolveFetch = resolve;
        });
      },
    },
  );
  const settled = pending.catch((failure: unknown) => failure);
  return Object.assign(run, { pending, settled });
}
async function expectEnrolTimeout(run: ReturnType<typeof enrolHarness>) {
  const error = await run.settled;
  expect(error).toBeInstanceOf(DOMException);
  if (error instanceof DOMException) {
    expect(error.name).toBe("TimeoutError");
    expect(error.message).toBe("runtime_enrolment_timeout");
    expect(error.message).not.toContain(enrolToken);
    expect(error.message).not.toContain(session.runtimeToken);
  }
  expect(run.requests).toBe(1);
  expect(run.time.timers.size).toBe(0);
}

test("enrolment consumes one HTTPS ticket exchange and refuses invalid/lost replies without retry", async () => {
  const token = enrolToken;
  const time = clock();
  let requests = 0;
  const io: DialoutIo = {
    ...time,
    socket() {
      throw Error("unused");
    },
    async fetch(url, options) {
      requests++;
      expect(url.href).toBe("https://armada.example/api/runtime/enrol");
      expect(options.redirect).toBe("error");
      expect(options.credentials).toBe("omit");
      expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${token}`);
      expect(new Headers(options.headers).get("x-armada-runtime-protocol")).toBe(String(PROTOCOL_VERSION));
      return Response.json({ ...session, configuration: { marker: "private-bootstrap" } });
    },
  };
  expect(await enrolRuntime({ serverUrl: "https://armada.example", enrolmentToken: token }, io)).toEqual({
    ...session,
    configuration: { marker: "private-bootstrap" },
  });
  expect(requests).toBe(1);
  const padBase = JSON.stringify({ ...session, configuration: { pad: "" } });
  const exact2MiB = JSON.stringify({ ...session, configuration: { pad: "x".repeat(2097152 - padBase.length) } });
  expect(
    (
      await enrolRuntime(
        { serverUrl: "https://armada.example", enrolmentToken: token },
        { ...io, fetch: async () => new Response(exact2MiB, { status: 200 }) },
      )
    ).configuration.pad,
  ).toHaveLength(2097152 - padBase.length);
  for (const [response, expected] of [
    [Response.json({ ...session, epoch: "0", configuration: {} }), "invalid_runtime_enrolment"],
    [Response.json({ ...session, configuration: null }), "invalid_runtime_enrolment"],
    [new Response(null, { status: 401 }), "runtime_enrolment_failed"],
    [new Response('{"sandboxId":"logical"', { status: 200 }), "invalid_runtime_response"],
    [new Response(exact2MiB + " ", { status: 200 }), "runtime_response_too_large"],
    [enrolStream('{"sandboxId":"logical",', (c) => c.error(Error("stream_lost"))).response, "stream_lost"],
  ] as const) {
    let attempts = 0;
    await expect(
      enrolRuntime(
        { serverUrl: "https://armada.example", enrolmentToken: token },
        {
          ...io,
          async fetch() {
            attempts++;
            return response;
          },
        },
      ),
    ).rejects.toThrow(expected);
    expect(attempts).toBe(1);
    expect(time.timers.size).toBe(0);
  }
  await expect(
    enrolRuntime(
      { serverUrl: "https://armada.example", enrolmentToken: token },
      { ...io, fetch: async () => Response.json({ error: "runtime_protocol_unsupported" }, { status: 409 }) },
    ),
  ).rejects.toThrow("runtime_protocol_unsupported");
  let attempts = 0;
  await expect(
    enrolRuntime(
      { serverUrl: "https://armada.example", enrolmentToken: token },
      {
        ...io,
        async fetch() {
          attempts++;
          throw Error("lost_response");
        },
      },
    ),
  ).rejects.toThrow();
  expect(attempts).toBe(1);
  expect(time.timers.size).toBe(0);
  expect(() => new RuntimeDialout("http://armada.example", session, io)).toThrow("invalid_runtime_origin");
});

test("enrolment stays alive past 15s, completes within 25s, and sends authenticated enrolled progress", async () => {
  const run = enrolHarness(101);
  const payload = JSON.stringify({ ...session, configuration: { marker: "late-bootstrap" } });
  const split = Math.floor(payload.length / 2);
  expect([...run.time.timers]).toMatchObject([{ ms: 25000, dueAt: 25101, repeat: false }]);
  run.time.advance(17192);
  expect(run.signal?.aborted).toBe(false);
  const stream = enrolStream(payload.slice(0, split));
  run.resolveFetch(stream.response);
  await until(() => stream.state.pulls >= 1);
  run.time.advance(5000);
  expect(run.signal?.aborted).toBe(false);
  expect([...run.time.timers]).toMatchObject([{ ms: 25000, dueAt: 25101, repeat: false }]);
  stream.state.controller?.enqueue(new TextEncoder().encode(payload.slice(split)));
  stream.state.controller?.close();
  const enrolled = await run.pending;
  expect(enrolled).toEqual({ ...session, configuration: { marker: "late-bootstrap" } });
  expect(run.requests).toBe(1);
  expect(run.time.timers.size).toBe(0);

  let contacts = 0;
  await new RuntimeDialout("https://armada.example", enrolled, {
    ...run.time,
    socket: () => {
      throw Error("unused");
    },
    async fetch(url, options) {
      contacts++;
      expect(url.href).toBe("https://armada.example/api/runtime/progress");
      expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${enrolled.runtimeToken}`);
      expect(new Headers(options.headers).get("x-armada-runtime-epoch")).toBe(enrolled.epoch);
      expect(JSON.parse(String(options.body))).toEqual({ stage: "enrolled" });
      return Response.json({ ok: true });
    },
  }).progress("enrolled");
  expect(contacts).toBe(1);
});

test.each(["headers", "partial", "unclosed-valid"] as const)(
  "enrolment cancels %s at the single 25s deadline without resetting or returning a late session",
  async (mode) => {
    const run = enrolHarness(101);
    const valid = JSON.stringify({ ...session, configuration: {} });
    expect([...run.time.timers]).toMatchObject([{ ms: 25000, dueAt: 25101, repeat: false }]);
    if (mode === "headers") {
      run.time.advance(24999);
      expect(run.signal?.aborted).toBe(false);
      run.time.advance(1);
      expect(run.signal?.aborted).toBe(true);
      await expectEnrolTimeout(run);
      const late = enrolStream(valid);
      run.resolveFetch(late.response);
      await until(() => late.state.cancelCalls >= 1);
      expect(late.state.cancelCalls).toBe(1);
      return;
    }
    run.time.advance(16000);
    const stream = enrolStream(mode === "partial" ? '{"sandboxId":"logical",' : valid);
    run.resolveFetch(stream.response);
    await until(() => stream.state.pulls >= 1);
    expect([...run.time.timers]).toMatchObject([{ ms: 25000, dueAt: 25101, repeat: false }]);
    run.time.advance(8999);
    expect(run.signal?.aborted).toBe(false);
    expect(stream.state.cancelCalls).toBe(0);
    run.time.advance(1);
    expect(run.signal?.aborted).toBe(true);
    await until(() => stream.state.cancelCalls >= 1);
    expect(stream.state.cancelCalls).toBe(1);
    expect(stream.state.reason).toBeInstanceOf(DOMException);
    if (stream.state.reason instanceof DOMException) expect(stream.state.reason.name).toBe("TimeoutError");
    await expectEnrolTimeout(run);
  },
);

test.each([
  ["headers", 25000],
  ["headers", 25001],
  ["last-chunk", 25000],
  ["last-chunk", 25001],
] as const)(
  "enrolment rejects inclusive monotonic expiry at %s (+%dms) even when timer dispatch is delayed",
  async (phase, elapsedMs) => {
    const run = enrolHarness(101);
    const payload = JSON.stringify({ ...session, configuration: {} });
    const split = Math.floor(payload.length / 2);
    if (phase === "headers") {
      run.time.advance(elapsedMs, false);
      const late = enrolStream(payload, (c) => c.close());
      run.resolveFetch(late.response);
      await expectEnrolTimeout(run);
      expect(run.signal?.aborted).toBe(true);
      await until(() => late.state.cancelCalls >= 1);
      expect(late.state.cancelCalls).toBe(1);
      return;
    }
    run.time.advance(17000, false);
    run.resolveFetch(
      enrolStream(payload.slice(0, split), (c) => {
        run.time.advance(elapsedMs - 17000, false);
        c.enqueue(new TextEncoder().encode(payload.slice(split)));
        c.close();
      }).response,
    );
    await expectEnrolTimeout(run);
    expect(run.signal?.aborted).toBe(true);
  },
);

test("enrolment stops after an expired nonfinal body fragment without waiting again when timer dispatch is starved", async () => {
  const run = enrolHarness(101);
  const stream = enrolStream('{"sandboxId":"logical",');
  try {
    run.time.advance(17000, false);
    run.resolveFetch(stream.response);
    await until(() => stream.state.pulls >= 1);
    run.time.advance(8000, false);
    stream.state.controller?.enqueue(new TextEncoder().encode('"epoch":"1",'));
    await until(() => Boolean(run.signal?.aborted) && stream.state.cancelCalls >= 1);
    expect(stream.state.cancelCalls).toBe(1);
    expect(stream.state.reason).toBeInstanceOf(DOMException);
    if (stream.state.reason instanceof DOMException) expect(stream.state.reason.name).toBe("TimeoutError");
    await expectEnrolTimeout(run);
  } finally {
    run.time.fire(25000);
    try {
      stream.state.controller?.error(Error("test_teardown"));
    } catch {
      stream.state.controller = undefined;
    }
    await run.settled;
  }
});

test("WebSocket heartbeat stays below 30s and missing pong falls back to credential-scoped HTTPS", async () => {
  const time = clock(),
    socket = new Socket(),
    stop = new AbortController();
  const polled = deferred();
  let socketUrl = "",
    socketHeaders: Record<string, string> = {};
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    socket(url, headers) {
      socketUrl = url.href;
      socketHeaders = headers;
      return socket;
    },
    async fetch(url, options) {
      expect(url.pathname).toBe("/api/runtime/poll");
      expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${session.runtimeToken}`);
      expect(new Headers(options.headers).get("x-armada-runtime-epoch")).toBe("1");
      expect(options.redirect).toBe("error");
      expect(options.credentials).toBe("omit");
      polled.resolve();
      stop.abort();
      return Response.json({ epoch: "1", command: null });
    },
  });
  const work = channel.run(async () => {
    throw Error("no command expected");
  }, stop.signal);
  socket.open();
  expect(socketUrl).toBe("wss://armada.example/api/runtime/channel");
  expect(socketHeaders.authorization).toBe(`Bearer ${session.runtimeToken}`);
  time.fire(20000);
  expect(socket.sent.at(-1)).toEqual({ type: "ping", epoch: "1" });
  socket.message({ type: "pong", epoch: "1" });
  time.fire(20000); // Pong allowed another heartbeat, not a reconnect.
  expect(socket.terminated).toBe(false);
  time.fire(20000); // This heartbeat was not acknowledged.
  await polled.promise;
  await work;
  expect(socket.terminated).toBe(true);
  expect(time.timers.size).toBe(0);
});

test("lost result ACK is retried before polling and replayed command uses the real Runner receipt, not a second native turn", async () => {
  const journal = new Journal(":memory:", (value) => value.replaceAll(session.runtimeToken, "***"));
  const socket = new Socket(),
    stop = new AbortController(),
    time = clock();
  let starts = 0,
    results = 0,
    polls = 0;
  const replies: unknown[] = [];
  const request: RunnerRequest = {
    version: 1,
    sandboxId: "logical",
    requestId: "stable-request",
    op: "prompt",
    input: { sandboxId: "logical", harness: "codex", text: "fixture" },
  };
  const io: DialoutIo = {
    ...time,
    socket: () => socket,
    async fetch(url, options) {
      const body = JSON.parse(String(options.body));
      if (url.pathname.endsWith("/results")) {
        results++;
        replies.push(body.body);
        if (results === 1) return new Response(null, { status: 503 });
        return Response.json({ epoch: "1", requestId: request.requestId });
      }
      if (url.pathname.endsWith("/events"))
        return Response.json({ acknowledgedSequence: body.events.at(-1)?.sequence ?? 0 });
      expect(url.pathname).toBe("/api/runtime/poll");
      expect(results).toBeGreaterThanOrEqual(2);
      if (++polls === 1) return Response.json({ epoch: "1", command: request });
      stop.abort();
      return Response.json({ epoch: "1", command: null });
    },
  };
  const channel = new RuntimeDialout("https://armada.example", session, io);
  const driver: Driver = {
    start() {
      starts++;
      return { done: Promise.resolve("finished"), async interrupt() {}, async steer() {} };
    },
    async close() {},
  };
  const runner = new Runner(
    journal,
    { sandboxId: "logical", generation: "1", token: session.runtimeToken, expiresAt: Date.now() + 60000 },
    { codex: driver, claude: driver },
    channel,
  );
  try {
    const work = channel.run(
      (command) =>
        runner.handle(
          new Request("http://runtime/v1", {
            method: "POST",
            headers: { "x-armada-runner-grant": session.runtimeToken },
            body: JSON.stringify(command),
          }),
        ),
      stop.signal,
    );
    socket.open();
    socket.message({ type: "command", epoch: "1", request });
    await work;
    await runner.flushOutbox();
    expect(starts).toBe(1);
    expect(results).toBe(3);
    expect(replies[0]).toEqual(replies[1]);
    expect(replies[0]).toEqual(replies[2]);
    expect(journal.ack).toBeGreaterThan(0);
    expect(time.timers.size).toBe(0);
  } finally {
    stop.abort();
    await runner.close();
    journal.close();
  }
});

test("stale WebSocket epoch and HTTP event revocation stop the channel without dispatching another command", async () => {
  for (const cause of ["frame", "events"] as const) {
    const socket = new Socket(),
      time = clock(),
      stop = new AbortController();
    let handled = 0;
    const channel = new RuntimeDialout("https://armada.example", session, {
      ...time,
      socket: () => socket,
      async fetch() {
        return new Response(null, { status: 401 });
      },
    });
    const work = channel.run(async () => {
      handled++;
      return Response.json({});
    }, stop.signal);
    const outcome = work.then(
      () => undefined,
      (error: unknown) => error,
    );
    socket.open();
    if (cause === "frame")
      socket.message({
        type: "command",
        epoch: "2",
        request: { version: 1, sandboxId: "logical", requestId: "stale", op: "health" },
      });
    else
      await expect(channel.append({ sandboxId: "logical", generation: "1", events: [] })).rejects.toBeInstanceOf(
        RuntimeChannelRevoked,
      );
    expect(await outcome).toBeInstanceOf(RuntimeChannelRevoked);
    expect(handled).toBe(0);
    expect(socket.terminated).toBe(true);
    expect(time.timers.size).toBe(0);
  }
});

test("revocation closes native work before waiting for an in-flight command to drain", async () => {
  const socket = new Socket(),
    time = clock(),
    stop = new AbortController();
  const entered = deferred(),
    nativeStopped = deferred();
  let closed = false;
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    socket: () => socket,
    async fetch() {
      return new Response(null, { status: 401 });
    },
  });
  const work = channel.run(
    async () => {
      entered.resolve();
      await nativeStopped.promise; // Native RPC only settles after the driver is closed.
      return Response.json({});
    },
    stop.signal,
    async () => {
      closed = true;
      nativeStopped.resolve();
    },
  );
  const outcome = work.then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    socket.open();
    socket.message({
      type: "command",
      epoch: "1",
      request: { version: 1, sandboxId: "logical", requestId: "native-resume", op: "health" },
    });
    await entered.promise;
    socket.message({ type: "pong", epoch: "2" });
    expect(closed).toBe(true);
    expect(await outcome).toBeInstanceOf(RuntimeChannelRevoked);
    expect(socket.terminated).toBe(true);
  } finally {
    nativeStopped.resolve();
    stop.abort();
    await outcome;
  }
});

test("HTTPS fallback keeps its epoch alive while a native command is blocked and revocation tears it down", async () => {
  const time = clock(),
    stop = new AbortController(),
    entered = deferred(),
    nativeStopped = deferred();
  let closed = false,
    contacts = 0;
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    socket() {
      throw Error("upgrade rejected");
    },
    async fetch(url, options) {
      if (options.signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (url.pathname.endsWith("/session")) {
        contacts++;
        return new Response(null, { status: 401 });
      }
      return Response.json({
        epoch: "1",
        command: { version: 1, sandboxId: "logical", requestId: "native-wait", op: "health" },
      });
    },
  });
  const work = channel.run(
    async () => {
      entered.resolve();
      await nativeStopped.promise;
      return Response.json({});
    },
    stop.signal,
    async () => {
      closed = true;
      nativeStopped.resolve();
    },
  );
  const outcome = work.then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await entered.promise;
    expect([...time.timers].some((timer) => timer.ms === 20000 && timer.repeat)).toBe(true);
    time.fire(20000);
    expect(await outcome).toBeInstanceOf(RuntimeChannelRevoked);
    expect(contacts).toBe(1);
    expect(closed).toBe(true);
    expect(time.timers.size).toBe(0);
  } finally {
    stop.abort();
    nativeStopped.resolve();
    await outcome;
  }
});

test.each(["epoch", "revision", "shape"] as const)(
  "model access refuses %s corruption without a retry",
  async (kind) => {
    let calls = 0;
    const channel = new RuntimeDialout("https://armada.example", session, {
      ...clock(),
      socket() {
        throw Error("unused");
      },
      async fetch() {
        calls++;
        return Response.json({
          epoch: kind === "epoch" ? "2" : "1",
          access:
            kind === "shape"
              ? null
              : {
                  accessToken: "offline-access",
                  chatgptAccountId: "account",
                  chatgptPlanType: null,
                  revision: kind === "revision" ? -1 : 1,
                },
        });
      },
    });
    await expect(channel.modelAccess()).rejects.toThrow(
      kind === "epoch" ? "runtime_channel_revoked" : "invalid_runtime_model_access",
    );
    expect(calls).toBe(1);
  },
);

test("HTTPS idle poll sleeps 1000ms only on fast returns (<500ms) and skips backoff after long-poll waits", async () => {
  const time = clock();
  const stop = new AbortController();
  let currentNow = 0;
  let polls = 0;
  const backoffScheduled = deferred();
  const backoffPolls: number[] = [];
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    after(ms, callback) {
      if (ms === 1000) {
        backoffPolls.push(polls);
        backoffScheduled.resolve();
      }
      return time.after(ms, callback);
    },
    now: () => currentNow,
    socket() {
      throw Error("upgrade rejected");
    },
    async fetch(url) {
      expect(url.pathname).toBe("/api/runtime/poll");
      polls++;
      if (polls === 1) {
        currentNow += 20_000;
        return Response.json({ epoch: "1", command: null });
      }
      if (polls === 2) {
        currentNow += 50;
        return Response.json({ epoch: "1", command: null });
      }
      stop.abort();
      return Response.json({ epoch: "1", command: null });
    },
  });
  const work = channel.run(async () => Response.json({}), stop.signal);
  await backoffScheduled.promise;
  expect(polls).toBe(2);
  expect(backoffPolls).toEqual([2]);
  time.fire(1000);
  await work;
  expect(polls).toBe(3);
  expect(time.timers.size).toBe(0);
});

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 1000 && !condition(); turn++) await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
}

test("a lost WebSocket polls only until a jittered, growing redial, and a pong resets the delay", async () => {
  const time = clock(),
    stop = new AbortController();
  const sockets: Socket[] = [];
  const delays: number[] = [];
  let polls = 0;
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    after(ms, callback) {
      if (ms !== 1000 && ms !== 8000) delays.push(ms);
      return time.after(ms, callback);
    },
    now: () => 0,
    random: () => 0.5,
    socket() {
      sockets.push(new Socket());
      return sockets.at(-1) as Socket;
    },
    async fetch(url) {
      expect(url.pathname).toBe("/api/runtime/poll");
      polls++;
      return Response.json({ epoch: "1", command: null });
    },
  });
  const work = channel.run(async () => {
    throw Error("no command expected");
  }, stop.signal);
  const lose = async (index: number, delay: number) => {
    await until(() => sockets.length === index + 1);
    sockets[index]?.dispatchEvent(new CloseEvent("close", { code: 1012 }));
    await until(() => delays.length > 0 && delays.at(-1) === delay && polls > 0);
    const before = polls;
    expect(sockets).toHaveLength(index + 1);
    time.fire(delay);
    time.fire(1000);
    await until(() => sockets.length === index + 2);
    expect(polls).toBe(before);
    expect([...time.timers].some(({ ms }) => ms === 20000)).toBe(false);
  };
  await lose(0, 3750);
  await lose(1, 7500);
  sockets[2]?.open();
  sockets[2]?.message({ type: "pong", epoch: "1" });
  await lose(2, 3750);
  expect(sockets[0]?.terminated && sockets[1]?.terminated && sockets[2]?.terminated).toBe(true);
  stop.abort();
  await work;
  expect(delays).toEqual([3750, 7500, 3750]);
  expect(time.timers.size).toBe(0);
});

test("the redial waits for the last HTTPS result to be acknowledged, so no command runs twice", async () => {
  const time = clock(),
    stop = new AbortController();
  const sockets: Socket[] = [];
  const request: RunnerRequest = { version: 1, sandboxId: "logical", requestId: "switching", op: "health" };
  let handled = 0,
    results = 0,
    polls = 0;
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    now: () => 0,
    random: () => 0,
    socket() {
      sockets.push(new Socket());
      return sockets.at(-1) as Socket;
    },
    async fetch(url) {
      if (url.pathname.endsWith("/results")) {
        results++;
        if (results === 1) return new Response(null, { status: 503 });
        return Response.json({ epoch: "1", requestId: request.requestId });
      }
      expect(url.pathname).toBe("/api/runtime/poll");
      polls++;
      return Response.json({ epoch: "1", command: polls === 1 ? request : null });
    },
  });
  const work = channel.run(async () => {
    handled++;
    return Response.json({ ok: true });
  }, stop.signal);
  sockets[0]?.dispatchEvent(new Event("error"));
  await until(() => results === 1);
  time.fire(2500);
  expect(sockets).toHaveLength(1);
  time.fire(1000);
  await until(() => sockets.length === 2);
  expect(results).toBe(2);
  expect(handled).toBe(1);
  expect(polls).toBe(1);
  stop.abort();
  await work;
  expect(time.timers.size).toBe(0);
});

test("a long poll in flight is cut at the redial, so the WebSocket is not held back by a 20s idle wait", async () => {
  const time = clock(),
    stop = new AbortController();
  const sockets: Socket[] = [];
  let polls = 0;
  const channel = new RuntimeDialout("https://armada.example", session, {
    ...time,
    random: () => 0,
    socket() {
      sockets.push(new Socket());
      return sockets.at(-1) as Socket;
    },
    fetch(url, options) {
      expect(url.pathname).toBe("/api/runtime/poll");
      polls++;
      return new Promise((_resolve, reject) =>
        options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }),
      );
    },
  });
  const work = channel.run(async () => {
    throw Error("no command expected");
  }, stop.signal);
  sockets[0]?.dispatchEvent(new Event("error"));
  await until(() => polls === 1);
  time.fire(2500);
  await until(() => sockets.length === 2);
  expect(polls).toBe(1);
  stop.abort();
  await work;
  expect(time.timers.size).toBe(0);
});

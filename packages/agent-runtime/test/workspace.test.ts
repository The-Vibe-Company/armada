import { expect, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type IngestClient, Journal, Runner, type RunnerRequest } from "../src/index.ts";
import type { WorkspaceExecutionHost } from "../src/workspace-exec.ts";

function processHost(
  options: {
    now?: () => number;
    spawnError?: boolean;
    onIdentity?: () => void;
    onStdinEnd?: () => void;
    onGroupState?: () => void;
    onClearTimeout?: () => void;
  } = {},
) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: EventEmitter & { end: (value: string) => void; destroy: () => void };
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => void;
  };
  const started = Promise.withResolvers<void>();
  let launches = 0;
  let environment: NodeJS.ProcessEnv | undefined;
  let live = true;
  let timer: (() => void) | undefined;
  const kills: [number, string | number | undefined][] = [];
  child.pid = 410;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = Object.assign(new EventEmitter(), {
    end(_value: string) {
      options.onStdinEnd?.();
      started.resolve();
    },
    destroy() {},
  });
  child.kill = () => {
    throw Error("must signal the verified group");
  };
  const host: WorkspaceExecutionHost = {
    spawn: ((_command: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      launches++;
      environment = opts.env;
      queueMicrotask(() =>
        child.emit(options.spawnError ? "error" : "spawn", options.spawnError ? Error("spawn") : undefined),
      );
      return child;
    }) as unknown as WorkspaceExecutionHost["spawn"],
    processIdentity: () => {
      options.onIdentity?.();
      return { boot: "boot", start: "start", group: child.pid };
    },
    groupState: () => {
      options.onGroupState?.();
      return live ? "live" : "gone";
    },
    kill(pid, signal) {
      kills.push([pid, signal]);
      return true;
    },
    setTimeout: ((callback: () => void) => {
      timer = callback;
      return 1;
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {
      options.onClearTimeout?.();
      timer = undefined;
    }) as typeof clearTimeout,
    now: options.now ?? (() => 0),
  };
  return {
    host,
    started: started.promise,
    kills,
    launches: () => launches,
    environment: () => environment,
    expire() {
      if (!timer) throw Error("no deadline");
      timer();
    },
    hasTimer: () => timer !== undefined,
    write: (stream: "stdout" | "stderr", bytes: Buffer) => child[stream].write(bytes),
    exit: (code: number | null = 0) => child.emit("exit", code),
    close(code: number | null = 0, keepLive = false) {
      child.stdout.end();
      child.stderr.end();
      if (!keepLive) live = false;
      child.emit("close", code);
    },
    error(err = Error("child_error")) {
      live = false;
      child.emit("error", err);
    },
  };
}
async function fixture(
  options: {
    process?: Parameters<typeof processHost>[0];
    prepareWorkspace?: () => Promise<void>;
    ingest?: IngestClient;
    expiresAt?: number;
  } = {},
) {
  const processes = processHost(options.process);
  const home = import.meta.dir;
  const journal = new Journal(":memory:", (v) => v),
    grant = {
      sandboxId: "workspace",
      generation: "1",
      token: "x".repeat(32),
      expiresAt: options.expiresAt ?? Date.now() + 60000,
    };
  let starts = 0;
  const runner = new Runner(
    journal,
    grant,
    {
      codex: {
        start() {
          starts++;
          return { done: Promise.resolve("finished"), async interrupt() {}, async steer() {} };
        },
        async close() {},
      },
    },
    options.ingest,
    undefined,
    undefined,
    {
      execEnv: { HOME: home, PATH: "/usr/bin:/bin" },
      readableVariables: {
        APP_REGION: "eu-west",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.proxy",
        GIT_CONFIG_VALUE_0: "http://proxy.invalid",
        GIT_SSH_COMMAND: "false",
      },
      workspaceHost: processes.host,
      ...(options.prepareWorkspace ? { prepareWorkspace: options.prepareWorkspace } : {}),
    },
  );
  const call = (r: RunnerRequest, signal?: AbortSignal) =>
    runner.handle(
      new Request("http://runtime/v1", {
        method: "POST",
        headers: { "x-armada-runner-grant": grant.token },
        body: JSON.stringify(r),
        ...(signal ? { signal } : {}),
      }),
    );
  const step = (id: string, cmd: string, cwd: string, phase: "repository" | "init" = "init", signal?: AbortSignal) =>
    call(
      {
        version: 1,
        sandboxId: grant.sandboxId,
        requestId: id,
        op: "workspaceExec",
        input: { command: cmd, cwd, timeoutSeconds: 600, phase, index: 0, attempt: 0 },
      },
      signal,
    );
  const stepEvents = () =>
    journal
      .events(0, 100)
      .filter((entry) => entry.event.kind === "other" && entry.event.type === "armada/workspaceStep");
  return {
    processes,
    home,
    journal,
    grant,
    runner,
    call,
    step,
    stepEvents,
    starts: () => starts,
    close() {
      journal.close();
    },
  };
}
// Core launch tests own the generated fast-forward policy. This boundary owns
// durable command execution, not Git's repository/commit/fast-forward engine.
test("private workspace command replay runs once without starting inference", async () => {
  const f = await fixture();
  try {
    const command = "printf 'ran\n' >> marker";
    const pending = f.step("init", command, f.home);
    await f.processes.started;
    f.processes.close();
    const first = await (await pending).json();
    expect(first).toMatchObject({ result: { exitCode: 0, detached: false, timedOut: false } });
    expect(await (await f.step("init", command, f.home)).json()).toEqual(first);
    expect(f.processes.launches()).toBe(1);
    expect(f.processes.environment()).toMatchObject({ APP_REGION: "eu-west", GIT_CONFIG_COUNT: "1" });
    expect(f.starts()).toBe(0);
    expect(
      f.journal
        .events(0, 100)
        .filter(
          (e) =>
            e.event.kind === "other" &&
            e.event.type === "armada/workspaceStep" &&
            (e.event.data as { status: string }).status !== "running",
        ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});
test("repository refresh runs with the controlled exec environment, without model readables", async () => {
  const f = await fixture();
  try {
    const pending = f.step("repository", "git fetch", f.home, "repository");
    await f.processes.started;
    f.processes.close();
    expect(await (await pending).json()).toMatchObject({ result: { exitCode: 0 } });
    const env = f.processes.environment() ?? {};
    expect(env).toMatchObject({ HOME: f.home, GIT_TERMINAL_PROMPT: "0" });
    expect(Object.keys(env).filter((key) => key === "APP_REGION" || key.startsWith("GIT_"))).toEqual([
      "GIT_TERMINAL_PROMPT",
    ]);
  } finally {
    await f.close();
  }
});
test("workspace output masks split characters and withholds clipped secret prefixes before replay", async () => {
  const f = await fixture();
  try {
    const pending = f.step("init", "workspace command", f.home);
    await f.processes.started;
    const secret = "éxy";
    const bytes = Buffer.from(`before${secret}after`);
    f.processes.write("stdout", bytes.subarray(0, 7));
    f.processes.write("stdout", bytes.subarray(7));
    f.processes.write("stderr", Buffer.from(`${".".repeat(65535)}${secret}`));
    f.journal.registerApplicationSecrets([secret]);
    f.processes.close();
    const first = await (await pending).json();
    expect(first).toMatchObject({
      result: { stdout: "before[REDACTED]after", stderr: "[REDACTED]", truncated: true },
    });
    expect(await (await f.step("init", "workspace command", f.home)).json()).toEqual(first);
  } finally {
    await f.close();
  }
});

test("workspace JSON output masks a registered value used as an object key or number", async () => {
  const f = await fixture();
  try {
    const pending = f.step("init", "workspace command", f.home);
    await f.processes.started;
    const secret = "123456789";
    f.journal.registerApplicationSecrets([secret]);
    f.processes.write("stdout", Buffer.from(secret));
    f.processes.write("stderr", Buffer.from(JSON.stringify({ [secret]: "plain" })));
    f.processes.close();
    expect(await (await pending).json()).toMatchObject({
      result: { stdout: "[REDACTED]", stderr: '{"[REDACTED]":"plain"}', truncated: false },
    });
  } finally {
    await f.close();
  }
});

test("workspace cancellation reaps its owned group and fences inference through cleanup and later turns", async () => {
  const f = await fixture(),
    abort = new AbortController();
  try {
    const work = f.step("pending", "workspace command", f.home, "init", abort.signal);
    await f.processes.started;
    const prompt: RunnerRequest = {
      version: 1,
      sandboxId: f.grant.sandboxId,
      requestId: "prompt",
      op: "prompt",
      input: { sandboxId: f.grant.sandboxId, harness: "codex", text: "must not overlap", cwd: f.home },
    };
    expect(await (await f.call(prompt)).json()).toMatchObject({ error: "workspace_setup_in_progress" });
    abort.abort();
    expect(f.processes.kills).toEqual([[-410, "SIGKILL"]]);
    expect(await (await f.call({ ...prompt, requestId: "during-cleanup" })).json()).toMatchObject({
      error: "workspace_setup_in_progress",
    });
    expect(f.starts()).toBe(0);
    f.processes.close();
    expect(await (await work).json()).toMatchObject({ result: { timedOut: true } });
    expect(f.processes.hasTimer()).toBe(false);
    expect(f.starts()).toBe(0);
    await f.call({ ...prompt, requestId: "actual-prompt" });
    expect(f.starts()).toBe(1);
    const restored = new Runner(f.journal, f.grant, {});
    expect(
      await (
        await restored.handle(
          new Request("http://runtime/v1", {
            method: "POST",
            headers: { "x-armada-runner-grant": f.grant.token },
            body: JSON.stringify({
              version: 1,
              sandboxId: f.grant.sandboxId,
              requestId: "too-late",
              op: "workspaceExec",
              input: { command: "exit 0", cwd: f.home, timeoutSeconds: 600, phase: "init", index: 0, attempt: 0 },
            }),
          }),
        )
      ).json(),
    ).toMatchObject({ error: "workspace_launch_only" });
  } finally {
    abort.abort();
    await f.close();
  }
});

test("workspace deadline reaps the owned group with an injected clock", async () => {
  const f = await fixture();
  try {
    const work = f.step("deadline", "workspace command", f.home);
    await f.processes.started;
    f.processes.expire();
    expect(f.processes.kills).toEqual([[-410, "SIGKILL"]]);
    f.processes.close();
    expect(await (await work).json()).toMatchObject({ result: { timedOut: true } });
    expect(f.processes.hasTimer()).toBe(false);
  } finally {
    await f.close();
  }
});

const EXPECTED_TIMING = { prepareMs: 11, startMs: 22, runMs: 33, drainMs: 44, finalizeMs: 55 };
const BASE_REPO = { phase: "repository", index: 0, attempt: 0 };
const REPO_ID = "workspace_1_repository_0_0";
type Fixture = Awaited<ReturnType<typeof fixture>>;
const repoStep = (f: Fixture, signal?: AbortSignal) => f.step(REPO_ID, "git fetch", f.home, "repository", signal);
const stepData = (f: Fixture, index = 1) =>
  (f.stepEvents()[index]!.event as Extract<ReturnType<Fixture["stepEvents"]>[number]["event"], { kind: "other" }>)
    .data as Record<string, unknown>;

async function measuredFixture(ingest?: IngestClient) {
  let monotonic = 100;
  const f = await fixture({
    ...(ingest ? { ingest } : {}),
    prepareWorkspace: async () => {
      monotonic += 11;
    },
    process: { now: () => monotonic, onIdentity: () => (monotonic += 22), onClearTimeout: () => (monotonic += 55) },
  });
  return { f, advance: (ms: number) => (monotonic += ms) };
}

async function finishRepo(f: Fixture, secret?: string, advance?: (ms: number) => void, checkOk = true) {
  if (secret) f.journal.registerApplicationSecrets([secret]);
  const pending = repoStep(f);
  await f.processes.started;
  if (secret) f.processes.write("stdout", Buffer.from(`v=${secret}`));
  advance?.(33);
  f.processes.exit(0);
  advance?.(44);
  f.processes.close(0);
  const res = await pending;
  const body = await res.json();
  if (checkOk && secret)
    expect(body, secret).toMatchObject({ result: { exitCode: 0, stdout: "v=[REDACTED]", timedOut: false } });
  else if (checkOk) expect(res.status).toBe(200);
  return { res, body };
}

test.each([
  { label: "success", exitCode: 0, status: "finished" as const },
  { label: "nonzero exit", exitCode: 7, status: "failed" as const },
])(
  "repository terminal records five monotonic durations on $label despite wall-clock jump",
  async ({ exitCode, status }) => {
    const startWall = 1_700_000_010_000,
      endWall = 1_700_000_000_000;
    setSystemTime(new Date(startWall));
    let f: Fixture | undefined,
      runningAtMarkA = -1,
      marks = 0,
      monotonic = 1_000;
    try {
      f = await fixture({
        expiresAt: startWall + 60_000,
        prepareWorkspace: async () => {
          monotonic += 11;
        },
        process: {
          now: () => {
            if (++marks === 1) runningAtMarkA = f!.stepEvents().length;
            return monotonic;
          },
          onIdentity: () => (monotonic += 22),
          onStdinEnd: () => (monotonic += 10),
          onGroupState: () => (monotonic += 20),
          onClearTimeout: () => (monotonic += 35),
        },
      });
      const pending = repoStep(f);
      await f.processes.started;
      monotonic += 23;
      f.processes.exit(exitCode);
      monotonic += 44;
      setSystemTime(new Date(endWall));
      f.processes.close(exitCode);
      const body = (await (await pending).json()) as Record<string, unknown>;
      expect(body).toEqual({
        version: 1,
        requestId: REPO_ID,
        result: { detached: false, exitCode, stdout: "", stderr: "", truncated: false, timedOut: false },
      });
      const [running, terminal] = f.stepEvents().map((e) => e.event as Extract<typeof e.event, { kind: "other" }>);
      expect(Object.hasOwn(body.result as object, "timing")).toBe(false);
      expect(Object.hasOwn(running!.data as object, "timing")).toBe(false);
      expect([f.stepEvents().length, runningAtMarkA, running!.at, terminal!.at]).toEqual([2, 1, startWall, endWall]);
      expect(terminal!.id).toBe(`workspace_${REPO_ID}_${status}`);
      const data = terminal!.data as Record<string, unknown>;
      expect(data).toEqual({ ...BASE_REPO, status, exitCode, timing: EXPECTED_TIMING });
      const timing = data.timing as Record<string, number>;
      expect(Reflect.ownKeys(timing)).toEqual(["prepareMs", "startMs", "runMs", "drainMs", "finalizeMs"]);
      expect(Object.values(timing).reduce((sum, v) => sum + v, 0)).toBe(165);
    } finally {
      setSystemTime();
      f?.close();
    }
  },
);

test.each([
  [
    "rounds each instant once before adjacent differences",
    [0.4, 11.6, 33.4, 66.6, 110.4, 165.6],
    { prepareMs: 12, startMs: 21, runMs: 34, drainMs: 43, finalizeMs: 56 },
  ],
  [
    "accepts zero durations",
    [500, 500, 500, 500, 500, 500],
    { prepareMs: 0, startMs: 0, runMs: 0, drainMs: 0, finalizeMs: 0 },
  ],
  [
    "accepts the exact 3,600,000 ms sum cap",
    [1_000, 1_001_000, 1_601_000, 2_601_000, 3_101_000, 3_601_000],
    { prepareMs: 1_000_000, startMs: 600_000, runMs: 1_000_000, drainMs: 500_000, finalizeMs: 500_000 },
  ],
] as const)("repository timing %s", async (_name, readings, expected) => {
  let index = 0;
  const f = await fixture({ prepareWorkspace: async () => {}, process: { now: () => readings[index++]! } });
  try {
    await finishRepo(f);
    expect(stepData(f).timing).toEqual(expected);
  } finally {
    f.close();
  }
});

test("repository timing captures late failure after close, timeout, cancellation, and error before close", async () => {
  for (const mode of ["writers_remain", "timeout", "cancel", "error_then_close"] as const) {
    const abort = new AbortController();
    const { f, advance } = await measuredFixture();
    try {
      const pending = repoStep(f, abort.signal);
      await f.processes.started;
      if (mode === "timeout") f.processes.expire();
      if (mode === "cancel") abort.abort();
      advance(33);
      const ok = mode === "writers_remain" || mode === "error_then_close";
      f.processes.exit(ok ? 0 : null);
      advance(44);
      if (mode === "error_then_close") f.processes.error();
      f.processes.close(ok ? 0 : null, mode === "writers_remain");
      const response = await pending;
      expect(f.processes.hasTimer()).toBe(false);
      if (mode !== "error_then_close") expect(f.processes.kills[0]).toEqual([-410, "SIGKILL"]);
      if (mode === "writers_remain") {
        expect([response.status, await response.json()]).toEqual([409, { error: "workspace_writers_remain" }]);
        const proc = f.journal.db.query("SELECT body FROM processes WHERE pid=?").get(410) as { body: string };
        expect([JSON.parse(proc.body).status, f.processes.launches()]).toEqual(["exited", 1]);
        expect(Object.hasOwn(stepData(f), "exitCode")).toBe(false);
        const replay = await (await repoStep(f)).json();
        expect(replay).toEqual({ version: 1, requestId: REPO_ID, error: "request_outcome_unknown" });
      } else {
        expect(await response.json()).toMatchObject({
          result: { exitCode: null, timedOut: mode !== "error_then_close" },
        });
      }
      expect(stepData(f)).toEqual({
        ...BASE_REPO,
        status: "failed",
        ...(mode === "writers_remain" ? {} : { exitCode: null }),
        timing: EXPECTED_TIMING,
      });
    } finally {
      abort.abort();
      f.close();
    }
  }
});

test("omits timing on init, incomplete or out-of-order paths, broken or invalid clocks, and keeps refusals silent", async () => {
  const check = async (name: string, status: "finished" | "failed", run: () => Promise<Fixture>) => {
    const f = await run();
    try {
      expect(f.stepEvents(), name).toHaveLength(2);
      expect([stepData(f).status, Object.hasOwn(stepData(f), "timing")], name).toEqual([status, false]);
    } finally {
      f.close();
    }
  };

  await check("init phase", "finished", async () => {
    const f = await fixture({ prepareWorkspace: async () => {} });
    const pending = f.step("workspace_1_init_0_0", "npm ci", f.home, "init");
    await f.processes.started;
    f.processes.exit(0);
    f.processes.close(0);
    expect((await pending).status).toBe(200);
    return f;
  });
  for (const [name, options, expectedError] of [
    ["prepareWorkspace failure", { prepareWorkspace: () => Promise.reject(Error("prepare_failed")) }, "prepare_failed"],
    ["spawn error", { process: { spawnError: true } }, "workspace_process_failed"],
  ] as [string, Parameters<typeof fixture>[0], string][]) {
    await check(name, "failed", async () => {
      const f = await fixture(options);
      const res = await repoStep(f);
      expect([res.status, await res.json()]).toEqual([409, { error: expectedError }]);
      return f;
    });
  }
  await check("pre-send cancellation skips stdin.end", "failed", async () => {
    const abort = new AbortController();
    const ready = Promise.withResolvers<void>();
    const f = await fixture({
      process: {
        onIdentity: () => {
          abort.abort();
          ready.resolve();
        },
        onStdinEnd: () => {
          throw Error("stdin.end must be skipped");
        },
      },
    });
    const pending = repoStep(f, abort.signal);
    await ready.promise;
    f.processes.exit(null);
    f.processes.close(null);
    expect(await (await pending).json()).toMatchObject({ result: { timedOut: true } });
    return f;
  });
  for (const [name, status, drive, expected] of [
    [
      "child error without close",
      "failed",
      (f: Fixture) => {
        f.processes.exit(0);
        f.processes.error();
      },
      { exitCode: null, timedOut: false },
    ],
    ["absent exit", "finished", (f: Fixture) => f.processes.close(0), { exitCode: 0 }],
    [
      "close before exit",
      "finished",
      (f: Fixture) => {
        f.processes.close(0);
        f.processes.exit(0);
      },
      { exitCode: 0 },
    ],
  ] as const) {
    await check(name, status, async () => {
      const f = await fixture();
      const pending = repoStep(f);
      await f.processes.started;
      drive(f);
      expect(await (await pending).json()).toMatchObject({ result: expected });
      expect(stepData(f).exitCode, name).toBe(expected.exitCode);
      return f;
    });
  }
  await check("exit before stdin.end", "finished", async () => {
    let f!: Fixture;
    f = await fixture({ process: { onIdentity: () => f.processes.exit(0) } });
    const pending = repoStep(f);
    await f.processes.started;
    f.processes.close(0);
    expect(await (await pending).json()).toMatchObject({ result: { exitCode: 0 } });
    return f;
  });

  const seq = (values: number[]) => {
    let i = 0;
    return () => values[i++]!;
  };
  let lateCalls = 0;
  const fail = (msg: string): never => {
    throw Error(msg);
  };
  for (const [name, now] of [
    ["throwing on first mark", () => fail("clock_broken")],
    ["throwing on terminal mark", () => (++lateCalls === 6 ? fail("late") : lateCalls * 10)],
    ["NaN reading", seq([0, 10, Number.NaN, 30, 40, 50])],
    ["Infinity reading", seq([0, 10, 20, Number.POSITIVE_INFINITY, 40, 50])],
    ["negative raw concealed by rounding", seq([-0.1, 10, 20, 30, 40, 50])],
    ["unsafe integer reading", seq([0, 10, 20, 30, 40, Number.MAX_SAFE_INTEGER + 1])],
    ["decreasing raw concealed by rounding", seq([10.4, 10.2, 20, 30, 40, 50])],
    ["sum above 3,600,000 ms cap", seq([0, 1_000_000, 1_600_000, 2_600_000, 3_100_000, 3_600_001])],
  ] as [string, () => number][]) {
    await check(name, "finished", async () => {
      const f = await fixture({ prepareWorkspace: async () => {}, process: { now } });
      await finishRepo(f, "repo-secret-token");
      expect(stepData(f), name).toEqual({ ...BASE_REPO, status: "finished", exitCode: 0 });
      return f;
    });
  }

  const refused = await fixture();
  try {
    const invalid = await refused.step("bad-input", "   ", refused.home, "repository");
    expect([invalid.status, refused.stepEvents().length]).toEqual([409, 0]);
    expect(await invalid.json()).toEqual({ error: "workspace_request_invalid" });
  } finally {
    refused.close();
  }

  for (const secret of ["33", "run", "runMs", "timing", ",", ":", "{", "prepareMs", "99"] as const) {
    const { f, advance } = await measuredFixture();
    try {
      await finishRepo(f, secret, advance);
      const omitted = ["33", "run", "runMs", "timing"].includes(secret);
      expect(stepData(f), secret).toEqual({
        ...BASE_REPO,
        status: "finished",
        exitCode: 0,
        ...(omitted ? {} : { timing: EXPECTED_TIMING }),
      });
    } finally {
      f.close();
    }
  }

  const { f: appendFail, advance } = await measuredFixture();
  try {
    const origAppend = appendFail.journal.append.bind(appendFail.journal);
    let threw = false;
    appendFail.journal.append = (event) => {
      if (!threw && event.id.endsWith("_finished")) {
        threw = true;
        throw Error("append_failed");
      }
      return origAppend(event);
    };
    const { res, body } = await finishRepo(appendFail, undefined, advance, false);
    expect([res.status, body]).toEqual([409, { error: "append_failed" }]);
    expect(appendFail.stepEvents().map((e) => e.event.id)).toEqual([
      `workspace_${REPO_ID}_running`,
      `workspace_${REPO_ID}_failed`,
    ]);
    const replay = await (await repoStep(appendFail)).json();
    expect(replay).toEqual({ version: 1, requestId: REPO_ID, error: "request_outcome_unknown" });
  } finally {
    appendFail.close();
  }
});

test("repository replay and unacknowledged journal resend preserve one measurement, exact bytes, and ACK handling", async () => {
  const deliveries: string[] = [],
    resent: string[] = [];
  let attempt = 0;
  const { f, advance } = await measuredFixture({
    async append(batch) {
      deliveries.push(JSON.stringify(batch.events));
      if (++attempt === 1) throw Error("fixture_ingest_unavailable");
      return { acknowledgedSequence: 999 };
    },
  });
  try {
    const { body: first } = await finishRepo(f, "repo-secret-token", advance);
    expect(first).toEqual({
      version: 1,
      requestId: REPO_ID,
      result: { detached: false, exitCode: 0, stdout: "v=[REDACTED]", stderr: "", truncated: false, timedOut: false },
    });
    advance(999);
    expect([await (await repoStep(f)).json(), f.processes.launches(), f.stepEvents().length]).toEqual([first, 1, 2]);
    await expect(f.runner.flushOutbox()).rejects.toThrow("fixture_ingest_unavailable");
    await expect(f.runner.flushOutbox()).rejects.toThrow("invalid_ingest_ack");
    expect(f.journal.ack).toBe(0);
    const retryIngest: IngestClient = {
      async append(batch) {
        resent.push(JSON.stringify(batch.events));
        return { acknowledgedSequence: batch.events.at(-1)?.sequence ?? 0 };
      },
    };
    await new Runner(f.journal, f.grant, {}, retryIngest).flushOutbox();
    expect([f.journal.ack, deliveries[1], resent]).toEqual([2, deliveries[0], [deliveries[0]!]]);
    const parsed = JSON.parse(resent[0]!) as { event: { id: string; data: Record<string, unknown> } }[];
    expect([parsed.map((item) => item.event.id), parsed[1]!.event.data.timing]).toEqual([
      [`workspace_${REPO_ID}_running`, `workspace_${REPO_ID}_finished`],
      EXPECTED_TIMING,
    ]);
  } finally {
    f.close();
  }
});

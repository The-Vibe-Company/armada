import { expect, test } from "bun:test";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportedTurnUsage } from "@armada/core";
import { RequestRefused } from "../src/errors.ts";
import { ClaudeDriver, type DriverEvent, type Turn } from "../src/index.ts";

const nativeTest = process.platform === "linux" ? test : test.skip;

// Audit: real SDK controls a real local JSONL child; protects merged-result termination and native input.
nativeTest("Claude SDK consumes native steering and finishes a merged two-input result once", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  let turn: Turn | undefined;
  let steering: Promise<void> | undefined;
  const events: DriverEvent[] = [];
  const bounded = AbortSignal.timeout(2000);
  try {
    turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "initial" },
      sessionId: "fixture-session",
      signal: bounded,
      session: () => {},
      emit: (e) => {
        events.push(e);
        if (e.kind === "message" && e.partial && !steering) steering = turn?.steer("redirect");
      },
    });
    expect(await turn.done).toBe("finished");
    await steering;
    expect(events.filter((e) => e.kind === "message" && e.text.includes("private-account-allowance"))).toEqual([]);
    // Structured native /usage is independent of assistant text conversion.
    expect(events.find((e) => e.kind === "other" && e.type === "usage_report")).toMatchObject({
      data: {
        rate_limits: {
          limits: [{ percent: 25, resets_at: "2026-11-10T00:00:00Z" }],
          extra_usage: { used_credits: 125, monthly_limit: 2000, currency: "EUR" },
        },
      },
    });
    expect(events.filter((e) => e.kind === "message" && !e.partial && e.text === "steered")).toHaveLength(1);
    expect(
      events.filter(
        (e) => e.kind === "message" && e.partial && e.tools.some((t) => t.id === "tool-call" && t.name === "Read"),
      ),
    ).toHaveLength(1);
    expect(
      events.filter(
        (e) =>
          e.kind === "message" &&
          e.tools.some((t) => t.id === "tool-call" && t.result?.output === "fixture output" && !t.result.isError),
      ),
    ).toHaveLength(1);
  } finally {
    await driver.close();
  }
});
nativeTest("closing one Claude SDK turn leaves another conversation alive for its own interrupt", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  let readyFirst!: () => void, readySecond!: () => void;
  const firstReady = new Promise<void>((r) => {
      readyFirst = r;
    }),
    secondReady = new Promise<void>((r) => {
      readySecond = r;
    });
  const context = (text: string, ready: () => void) => ({
    request: { sandboxId: "s", harness: "claude" as const, text },
    signal: new AbortController().signal,
    session: () => {},
    emit: (e: DriverEvent) => {
      if (e.kind === "message" && e.partial) ready();
    },
  });
  const first = driver.start(context("one", readyFirst)),
    second = driver.start(context("two", readySecond));
  let secondSettled = false;
  void second.done.then(
    () => {
      secondSettled = true;
    },
    () => {
      secondSettled = true;
    },
  );
  try {
    await Promise.all([firstReady, secondReady]);
    await first.steer("redirect");
    expect(await first.done).toBe("finished");
    expect(secondSettled).toBe(false);
    await second.interrupt();
    expect(await second.done).toBe("interrupted");
  } finally {
    await driver.close();
    await Promise.allSettled([first.done, second.done]);
  }
});

// Security owner boundary: the real SDK spawns a real peer, which observes kernel argv and file modes.
nativeTest(
  "Claude MCP secrets travel only through a private config file and are removed after turn shutdown",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "armada-mcp-argv-"));
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const receipt = join(root, "inspection.json");
    const driver = new ClaudeDriver({
      executable: `${import.meta.dir}/fixtures/claude-process.ts`,
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        ARMADA_MCP_INSPECTION: receipt,
      },
    });
    let ready!: () => void;
    const started = new Promise<void>((r) => {
      ready = r;
    });
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "initial" },
      signal: AbortSignal.timeout(3000),
      session: () => {},
      mcp: {
        revision: "r1",
        servers: {
          remote: {
            type: "http",
            url: "https://example.invalid/mcp",
            headers: { Authorization: "mcp-header-fixture-sensitive" },
          },
          local: { type: "stdio", command: "fixture-command", env: { PRIVATE_MCP_VALUE: "mcp-env-fixture-sensitive" } },
        },
      },
      emit: (e) => {
        if (e.kind === "message" && e.partial) ready();
      },
    });
    try {
      await started;
      const observed = JSON.parse(await readFile(receipt, "utf8"));
      expect(observed.argvLeak).toBe(false);
      expect(observed.environmentLeak).toBe(false);
      expect(observed).toMatchObject({
        pathOnly: true,
        fileMode: 0o600,
        directoryMode: 0o700,
        noSymlink: true,
        configured: true,
        strict: true,
        model: "claude-opus-5-6",
      });
      await turn.steer("redirect");
      expect(await turn.done).toBe("finished");
      expect(
        await access(observed.configPath).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(
        await access(observed.directoryPath).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    } finally {
      await driver.close();
      await turn.done.catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  },
);

nativeTest("Claude MCP setup refuses symlinked or non-private configured homes before spawning", async () => {
  const root = await mkdtemp(join(tmpdir(), "armada-mcp-home-")),
    home = join(root, "home"),
    alias = join(root, "alias");
  await mkdir(home, { mode: 0o700 });
  await symlink(home, alias);
  try {
    for (const base of [alias, home]) {
      if (base === home) await chmod(home, 0o777);
      const driver = new ClaudeDriver({
        executable: `${import.meta.dir}/fixtures/claude-process.ts`,
        cwd: root,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CLAUDE_CONFIG_DIR: base },
      });
      let turn: Turn | undefined;
      try {
        expect(() => {
          turn = driver.start({
            request: { sandboxId: "s", harness: "claude", text: "initial" },
            signal: AbortSignal.timeout(1000),
            session: () => {},
            emit: () => {},
            mcp: {
              revision: "r1",
              servers: {
                docs: {
                  type: "http",
                  url: "https://example.invalid/mcp",
                  headers: { Authorization: "mcp-header-fixture-sensitive" },
                },
              },
            },
          });
        }).toThrow("mcp_config_setup_failed");
      } finally {
        await driver.close();
        await turn?.done.catch(() => {});
      }
      expect(await readdir(home)).toEqual([]);
    }
  } finally {
    await chmod(home, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

nativeTest("Claude names a turn cut by the model output limit instead of a configuration failure", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "output-limit" },
      signal: AbortSignal.timeout(3000),
      session: () => {},
      emit: () => {},
    });
    await expect(turn.done).rejects.toMatchObject({ code: "output_limit_exceeded" });
  } finally {
    await driver.close();
  }
});

nativeTest("Claude names a result-only output-limit terminal with no assistant error frame", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "output-limit-result-only" },
      signal: AbortSignal.timeout(3000),
      session: () => {},
      emit: () => {},
    });
    await expect(turn.done).rejects.toMatchObject({ code: "output_limit_exceeded" });
  } finally {
    await driver.close();
  }
});

nativeTest("Claude native /usage fallback does not become public assistant text or partials", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  const events: DriverEvent[] = [];
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "/usage" },
      sessionId: "fixture-session",
      signal: AbortSignal.timeout(3000),
      session: () => {},
      emit: (event) => {
        events.push(event);
      },
    });
    expect(await turn.done).toBe("finished");
    expect(events.filter((event) => event.kind === "message")).toEqual([]);
    expect(events.find((event) => event.kind === "other" && event.type === "result")).toEqual({
      kind: "other",
      type: "result",
      data: { subtype: "success", is_error: false },
    });
    expect(events.some((event) => event.kind === "other" && event.type === "system")).toBe(true);
  } finally {
    await driver.close();
  }
});

nativeTest(
  "a native result acknowledgement ends private usage suppression before subsequent steered work",
  async () => {
    const driver = new ClaudeDriver({
      executable: `${import.meta.dir}/fixtures/claude-process.ts`,
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    let turn: Turn | undefined, steering: Promise<void> | undefined;
    const events: DriverEvent[] = [];
    try {
      turn = driver.start({
        request: { sandboxId: "s", harness: "claude", text: "/usage" },
        signal: AbortSignal.timeout(3000),
        session: () => {
          if (turn && !steering) steering = turn.steer("after-usage");
        },
        emit: (event) => {
          events.push(event);
        },
      });
      expect(await turn.done).toBe("finished");
      await steering;
      expect(events.filter((event) => event.kind === "message").map((event) => event.text)).toEqual([
        "work-after-usage",
      ]);
    } finally {
      await driver.close();
    }
  },
);

// Real pinned SDK/child boundary, not a fake Driver: cumulative resumed totals are not per-prompt tokens.
nativeTest.each([false, true])(
  "Claude resumed=%s usage never attributes saved session totals to a new prompt",
  async (resumed) => {
    const driver = new ClaudeDriver({
      executable: `${import.meta.dir}/fixtures/claude-process.ts`,
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    const events: DriverEvent[] = [];
    try {
      const turn = driver.start({
        request: { sandboxId: "s", harness: "claude", text: resumed ? "usage-resumed" : "usage-fresh" },
        ...(resumed ? { sessionId: "fixture-session" } : {}),
        signal: AbortSignal.timeout(3000),
        session() {},
        emit: (event) => {
          events.push(event);
        },
      });
      expect(await turn.done).toBe("finished");
      expect(events.find((event) => event.kind === "other" && event.type === "result")).toMatchObject({
        data: {
          total_cost_usd: resumed ? null : 1,
          modelUsage: {
            "claude-native": {
              inputTokens: resumed ? null : 100,
              outputTokens: resumed ? null : 20,
              cacheReadInputTokens: resumed ? null : 30,
              cacheCreationInputTokens: resumed ? null : 10,
              thinkingTokens: resumed ? null : 4,
              cacheCreationEphemeral5mInputTokens: resumed ? null : 6,
              cacheCreationEphemeral1hInputTokens: resumed ? null : 4,
              costUSD: resumed ? null : 1,
            },
          },
          ...(resumed ? { usageAccounting: { reason: "resumed_baseline_unverified" } } : {}),
        },
      });
    } finally {
      await driver.close();
    }
  },
);

nativeTest.each([false, true])(
  "Claude native session reset=%s during steer keeps only attributable usage",
  async (reset) => {
    const driver = new ClaudeDriver({
      executable: `${import.meta.dir}/fixtures/claude-process.ts`,
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    const events: DriverEvent[] = [];
    let turn: Turn | undefined, steering: Promise<void> | undefined;
    try {
      turn = driver.start({
        request: { sandboxId: "s", harness: "claude", text: "initial" },
        signal: AbortSignal.timeout(3000),
        session() {},
        emit(event) {
          events.push(event);
          if (event.kind === "message" && event.partial && !steering)
            steering = turn?.steer(reset ? "usage-after-reset" : "usage-fresh");
        },
      });
      expect(await turn.done).toBe("finished");
      await steering;
      const results = events.flatMap((event) =>
        event.kind === "other" && event.type === "result"
          ? [{ ...event, id: crypto.randomUUID(), at: 1, promptId: "p" }]
          : [],
      );
      expect(results.at(-1)).toMatchObject({
        data: {
          modelUsage: {
            [reset ? "claude-reset" : "claude-native"]: {
              inputTokens: reset ? null : 100,
              outputTokens: reset ? null : 20,
            },
          },
          ...(reset ? { usageAccounting: { reason: "session_reset" } } : {}),
        },
      });
      // Earlier per-native-turn results must not leak measured shares into prompt+model persistence.
      const collected = reportedTurnUsage(results).turns;
      expect(collected).toHaveLength(1);
      expect(collected[0]).toMatchObject({
        model: reset ? "claude-reset" : "claude-native",
        inputTokens: reset ? null : 100,
      });
      expect(results[0]).toMatchObject({
        data: { modelUsage: {}, usageAccounting: { reason: "intermediate_result" } },
      });
    } finally {
      await driver.close();
    }
  },
);

// Native 2.1.322 process restart capture against a loopback protocol fixture.
// The SDK result is cumulative; only the pre-query cost-state is a safe baseline.
nativeTest.each([
  "saved",
  "missing",
  "corrupt",
  "wrong-session",
  "reset",
  "lost-model",
  "new-model",
  "optional-absent",
  "unrelated-corrupt",
])("Claude cold resume accounting: %s", async (mode) => {
  const recording = (await import("./fixtures/claude-resume-recorded.json")).default;
  const root = await mkdtemp(join(tmpdir(), "claude-usage-"));
  const project = join(root, "projects", "project");
  await mkdir(project, { recursive: true });
  const id = recording.baseline.sessionId;
  const saved = {
    ...recording.baseline,
    modelUsage: { ...recording.baseline.modelUsage } as Record<string, Record<string, number>>,
  };
  if (mode === "lost-model") saved.modelUsage["claude-lost"] = { ...recording.baseline.modelUsage["claude-sonnet-5"] };
  if (mode === "optional-absent")
    for (const key of ["thinkingTokens", "cacheCreationEphemeral5mInputTokens", "cacheCreationEphemeral1hInputTokens"])
      delete saved.modelUsage["claude-sonnet-5"]![key];
  const measured = ["saved", "new-model", "optional-absent", "unrelated-corrupt"].includes(mode);
  if (mode !== "missing")
    await Bun.write(
      join(project, id + ".jsonl"),
      mode === "corrupt"
        ? "not-json\n"
        : (mode === "unrelated-corrupt" ? "bad-row\n" : "") +
            JSON.stringify({ ...saved, sessionId: mode === "wrong-session" ? "other" : id }) +
            "\n",
    );
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CLAUDE_CONFIG_DIR: root, ARMADA_USAGE_CASE: mode },
  });
  const events: DriverEvent[] = [];
  try {
    expect(
      await driver.start({
        request: { sandboxId: "s", harness: "claude", text: "usage-recorded" },
        sessionId: id,
        signal: new AbortController().signal,
        session() {},
        emit: (e) => events.push(e),
      }).done,
    ).toBe("finished");
    const result = events.find((e) => e.kind === "other" && e.type === "result");
    expect(result).toMatchObject({
      data: {
        total_cost_usd: measured ? 0.0000598 : null,
        modelUsage: {
          "claude-sonnet-5": {
            inputTokens: measured ? 12 : null,
            outputTokens: measured ? 3 : null,
            cacheReadInputTokens: measured ? 4 : null,
            cacheCreationInputTokens: measured ? 2 : null,
          },
        },
      },
    });
    if (mode === "new-model")
      expect(result).toMatchObject({
        data: {
          modelUsage: {
            "claude-new": { inputTokens: 24, outputTokens: 6, cacheReadInputTokens: 8, cacheCreationInputTokens: 4 },
          },
        },
      });
    if (measured)
      expect(
        reportedTurnUsage(
          events.flatMap((e) =>
            e.kind === "other" && e.type === "result" ? [{ ...e, id: "r", at: 1, promptId: "resumed" }] : [],
          ),
        ).turns[0],
      ).toMatchObject({ inputTokens: 12, outputTokens: 3, cachedTokens: 4, cacheWriteTokens: 2, reasoningTokens: 0 });
  } finally {
    await driver.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Definite pre-side-effect refusal at the driver boundary: the stream is closed, nothing was steered.
nativeTest("Claude keeps a turn open across background subagents until the wakeup turn finishes", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  const events: DriverEvent[] = [];
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "background-subagents" },
      signal: AbortSignal.timeout(2000),
      session: () => {},
      emit: (e) => events.push(e),
    });
    expect(await turn.done).toBe("finished");
    const results = events.filter((e) => e.kind === "other" && e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0]?.kind === "other" ? results[0].data : undefined).toMatchObject({
      total_cost_usd: null,
      usageAccounting: { reason: "intermediate_result" },
    });
    expect(results[1]?.kind === "other" ? results[1].data : undefined).toMatchObject({
      result: "Synthesized both background workers.",
      total_cost_usd: 0.05,
      modelUsage: { "claude-opus-5-5": { inputTokens: 40, outputTokens: 20 } },
    });
    expect(events.some((e) => e.kind === "message" && e.text === "Synthesized both background workers.")).toBe(true);
  } finally {
    await driver.close();
  }
});

nativeTest("Claude settles cleanly if background subagents clear without a follow-up wakeup turn", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    backgroundSettleMs: 30,
  });
  const events: DriverEvent[] = [];
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "background-silent-exit" },
      signal: AbortSignal.timeout(2000),
      session: () => {},
      emit: (e) => events.push(e),
    });
    expect(await turn.done).toBe("finished");
    const results = events.filter((e) => e.kind === "other" && e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[1]?.kind === "other" ? results[1].data : undefined).toMatchObject({
      result: "Waiting for 2 background workers.",
      total_cost_usd: 0.01,
      modelUsage: { "claude-opus-5-5": { inputTokens: 10, outputTokens: 5 } },
    });
  } finally {
    await driver.close();
  }
});

nativeTest("Claude ignores a 0-turn task-notification result emitted before the queued user prompt runs", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  const events: DriverEvent[] = [];
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "orphaned-task-notifications" },
      signal: AbortSignal.timeout(2000),
      session: () => {},
      emit: (e) => events.push(e),
    });
    expect(await turn.done).toBe("finished");
    const results = events.filter((e) => e.kind === "other" && e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0]?.kind === "other" ? results[0].data : undefined).toMatchObject({
      total_cost_usd: null,
      usageAccounting: { reason: "intermediate_result" },
    });
    expect(results[1]?.kind === "other" ? results[1].data : undefined).toMatchObject({
      result: "Executed the user prompt after orphan notifications.",
      total_cost_usd: 0.02,
    });
  } finally {
    await driver.close();
  }
});

nativeTest("Claude refuses a steer after its stream closed with a replayable refusal", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  try {
    const turn = driver.start({
      request: { sandboxId: "s", harness: "claude", text: "message-semantics" },
      signal: AbortSignal.timeout(2000),
      session: () => {},
      emit: () => {},
    });
    expect(await turn.done).toBe("finished");
    await expect(turn.steer("too-late")).rejects.toBeInstanceOf(RequestRefused);
  } finally {
    await driver.close();
  }
});

test("Claude refuses fast mode on the default model instead of switching to Opus 5.5", () => {
  const driver = new ClaudeDriver({ executable: "unused", cwd: import.meta.dir, env: {} });
  expect(() =>
    driver.start({
      request: { sandboxId: "s", harness: "claude", fast: true, text: "hello" },
      signal: new AbortController().signal,
      session: () => {},
      emit: () => {},
    }),
  ).toThrow("unsupported_fast_model");
});

// Preflight validation runs before the SDK spawns anything, so the refusal is definite.
test("Claude refuses an unsupported reasoning effort before starting native work", async () => {
  const driver = new ClaudeDriver({
    executable: `${import.meta.dir}/fixtures/claude-process.ts`,
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  try {
    expect(() =>
      driver.start({
        request: { sandboxId: "s", harness: "claude", text: "hello", reasoningEffort: "invalid" },
        signal: new AbortController().signal,
        session: () => {},
        emit: () => {},
      }),
    ).toThrow(RequestRefused);
    await expect(
      driver.resumeSession({
        request: { sandboxId: "s", harness: "claude", model: "claude-opus-5-5" },
        sessionId: "not-a-uuid",
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(RequestRefused);
  } finally {
    await driver.close();
  }
});

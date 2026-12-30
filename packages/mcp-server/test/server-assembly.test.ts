import { expect, test } from "bun:test";
import { createMemoryAuthStore, generateToken, sha256Hex } from "@armada/auth";
import { createProviderRegistry } from "@armada/core";
import { handleControlRequest } from "../src/control.ts";
import { createQueuedSandboxDispatch, dispatchControlCommand } from "../src/control-dispatch.ts";
import { createHandler } from "../src/http.ts";
import { createLangfuse } from "../src/langfuse.ts";
import { createMcpSandboxProviderResolver } from "../src/mcp-sandbox-provider.ts";
import { assembleServer, controlRoutes } from "../src/modules.ts";
import { createOutboundWebhooks } from "../src/outbound-webhooks.ts";
import { defineRoutes } from "../src/routes.ts";
import { createSandboxOutputs } from "../src/sandbox-outputs.ts";
import { controlMountModule } from "../src/server-mounts.ts";
import { registerServer } from "../src/server-registration.ts";
import type { ServerServices } from "../src/server-services.ts";
import { jobsModule, type LaneFactory } from "../src/server-worker-modules.ts";
import { dockerWakeFixture } from "./docker-wake.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const resumeJob = {
  concurrency: 1,
  async run() {
    throw new Error("An empty claim must not run resume.");
  },
} satisfies ServerServices["resumeJob"];

const modalCleanup = {
  launchCleanupJob: {
    concurrency: 1,
    async run() {
      throw new Error("An empty claim must not run Modal cleanup.");
    },
  },
} satisfies Pick<ServerServices["modal"], "launchCleanupJob">;

async function scopedControl() {
  const now = () => new Date("2026-11-17T12:00:00Z");
  const authStore = createMemoryAuthStore();
  const userId = "owner";
  const orgId = "selected";
  authStore.addMembership(userId, { orgId, name: "Selected", role: "member" });
  authStore.addMembership(userId, { orgId: "other", name: "Other", role: "admin" });
  const token = generateToken("service");
  await authStore.insertToken("service", {
    userId,
    orgId,
    hash: await sha256Hex(token),
    label: "test",
    createdAt: now().toISOString(),
  });
  const request = (path: string, body = {}, method = "POST") =>
    new Request(`https://example.test/api/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  return { control: { authStore, now }, request };
}

test("control mounts dispatch only their own registered routes, including nested requests", async () => {
  const { control, request } = await scopedControl();
  const local = defineRoutes("local", {
    "probe/{id}": {
      pattern: /^probe\/[^/]+$/,
      methods: ["POST"],
      handler: ({ route, caller }) => ({ route, orgs: caller.orgs }),
    },
    "probe/exact": () => ({ exact: true }),
    nested: {
      methods: ["POST"],
      earlyRespond: async (_, __, dispatch) => (await dispatch(request("probe/exact")))!,
    },
  });
  const server = registerServer([controlMountModule, ({ routes }) => routes.push(local)]);
  const services = { control, options: {} } as unknown as ServerServices;
  const [mount] = server.assembleServer(services).mounts(() => {});
  const send = async (path: string) => (await mount!(request(path)))!.json();
  expect(await send("probe/exact")).toEqual({ exact: true });
  expect(await send("probe/123")).toEqual({ route: "probe/123", orgs: [{ orgId: "selected", role: "member" }] });
  expect(await send("nested")).toEqual({ exact: true });
  expect(await send("token/whoami")).toMatchObject({ error: { code: "unknown_route" } });
});

test("worker planning supplies the registered commands and keeps patterns HTTP-only", async () => {
  const local = defineRoutes("local", {
    "sandbox/send": ({ body, caller }) => ({ prompt: body.prompt, userId: caller.userId }),
    "sandbox/{id}": { pattern: /^sandbox\/[^/]+$/, methods: ["POST"], handler: () => "pattern" },
  });
  let worker: Parameters<LaneFactory>[0] | undefined;
  const server = registerServer([
    ({ workers }) =>
      workers.managed.set("probe", (context) => {
        worker = context;
        return undefined;
      }),
    ({ routes }) => routes.push(local),
  ]);
  server.assembleServer({ control: {}, options: {} } as ServerServices).planWorkers();
  if (!worker) throw new Error("Worker was not planned.");
  const { control, controlRoutes: workerRoutes } = worker;
  expect(workerRoutes).toBe(server.controlRoutes);
  const caller = { userId: "owner", via: "service", orgs: [{ orgId: "selected", role: "member" }] } as const;
  const dispatch = createQueuedSandboxDispatch(workerRoutes, control);
  expect(await dispatch(caller, { id: "test", prompt: "hello" })).toEqual({ userId: "owner", prompt: "hello" });
  const command = (path: string, body = {}) => dispatchControlCommand(workerRoutes, path, caller, body, control);
  for (const path of ["sandbox/abc", "sandbox/{id}", "missing"]) expect(await command(path)).toBeUndefined();
  await expect(command("missing", { org: "other" })).rejects.toMatchObject({ code: "forbidden" });
});

test("the server mounts control after service routes and before extension routes", async () => {
  const { control, request } = await scopedControl();
  const seen: string[] = [];
  const pass = (name: string) => async () => {
    seen.push(name);
    return null;
  };
  const services = {
    env: {},
    config: {},
    sql: {
      transaction: () => {
        throw new Error("Unexpected database access.");
      },
    },
    handlerOptions: { now: control.now },
    options: { routes: [pass("extension")] },
    scriptedModel: pass("scripted"),
    outputs: { route: () => pass("outputs") },
    webhooks: { route: () => pass("webhooks") },
    runtimeEnrolments: { route: pass("enrolment") },
    modelAuth: {},
    runtimeEvents: { route: pass("events") },
    langfuse: { route: () => pass("langfuse") },
    runtimeCommands: { route: pass("commands") },
    delegatedAccess: { scopedToolsRoute: pass("scoped") },
    relayPreview: { route: pass("preview") },
    mcp: { route: pass("mcp") },
    control: {
      ...control,
      antigravityLogin: { targetFor: () => ({ name: "test" }), cancel: async () => {} },
    },
  } as unknown as ServerServices;
  const routes = assembleServer(services).mounts(() => {});
  const mounted = createHandler({ ...services.handlerOptions, routes });
  const beforeControl = [
    "scripted",
    "outputs",
    "webhooks",
    "enrolment",
    "events",
    "langfuse",
    "commands",
    "scoped",
    "preview",
    "mcp",
  ];
  const login = "model-accounts/antigravity/login/871bb22d-1ae1-472d-819f-db9e6ad66837";
  for (const [path, method, body, status, expected] of [
    ["token/whoami", "POST", {}, 200, { userId: "owner", auth: "key" }],
    [login, "DELETE", {}, 200, { ok: true }],
    ["sandboxes/abc", "POST", {}, 405, { error: { code: "invalid", message: "Use DELETE." } }],
    ["missing", "POST", {}, 404, { error: { code: "unknown_route" } }],
    ["missing", "POST", { org: "other" }, 403, { error: { code: "forbidden" } }],
    ["members/list", "POST", { org: "other" }, 403, { error: { code: "forbidden" } }],
  ] as const) {
    seen.length = 0;
    const response = await mounted(request(path, body, method));
    const direct = await handleControlRequest(request(path, body, method), services.control);
    const result = await response.json();
    expect(response.status).toBe(status);
    expect(result).toMatchObject(expected);
    expect([direct?.status, await direct?.json()]).toEqual([status, result]);
    expect(seen).toEqual(beforeControl);
  }
  const actor = await mounted(request("actors/self/unknown"));
  expect(actor.status).toBe(401);
  expect(await actor.json()).toMatchObject({ error: { message: "Actor token required." } });
  seen.length = 0;
  const outside = new Request("https://example.test/other");
  expect(await handleControlRequest(outside, services.control)).toBeNull();
  await mounted(outside);
  expect(seen).toEqual([...beforeControl, "extension"]);
});

test("server assembly preserves worker lane order and isolation", () => {
  const neverCall = async () => {
    throw new Error("Planning must not call a provider.");
  };
  const passiveLane = {
    reconcileOne: async () => false,
    drain: async () => {},
  };
  const services = {
    env: { ARMADA_INVITATION_MAIL: "supabase" },
    options: {
      providerReaperSources: [
        {
          provider: "docker",
          sourceId: "host-1",
          deploymentId: "test",
          inventory: { listInventory: neverCall },
          lookupOwnership: neverCall,
        },
      ],
    },
    config: { encryptionKey: "test" },
    resumeJob,
    idleDelayMs: 100,
    control: { invitations: {} },
    githubApp: {},
    outputs: { captureJob: { concurrency: 4, run: neverCall } },
    webhooks: { run: neverCall },
    delegatedAccess: { childWorker: passiveLane },
    accountTurns: {},
    runtimeMcp: { prepare: neverCall },
    langfuse: { exportJob: { concurrency: 1 } },
    modal: { ...modalCleanup, inventoryReaper: () => ({ ...passiveLane, isolatedSweep: true }) },
  } as unknown as ServerServices;

  expect(assembleServer(services).planWorkers().description).toMatchInlineSnapshot(`
    {
      "background": [
        "invitations",
        "routines",
      ],
      "isolated": [
        {
          "name": "modal-inventory",
          "sweep": true,
        },
        {
          "name": "docker-inventory:host-1",
          "sweep": true,
        },
      ],
      "managed": [
        "sandbox-lifecycle",
        "jobs",
        "delegated-access",
        "docker-cleanup",
        "runtime-idle",
      ],
    }
  `);

  const minimal = assembleServer({
    ...services,
    env: {},
    options: {},
    githubApp: null,
  }).planWorkers().description;
  expect(minimal.background).toEqual(["routines"]);
  expect(minimal.managed).toContain("jobs");
  expect(minimal.isolated.map(({ name }) => name)).not.toContain("docker-inventory:host-1");
});

function registeredJobs() {
  const managed = new Map<string, LaneFactory>();
  jobsModule({ workers: { managed } } as Parameters<typeof jobsModule>[0]);
  return managed.get("jobs")!;
}

const seeded = rowOnlyDatabase();
test.each(["enabled", "disabled"])(
  "the registered jobs lane uses %s host placement at wake admission",
  async (placement) => {
    const dockerEnabled = placement === "enabled";
    const f = await dockerWakeFixture(await seeded());
    await f.enqueue();
    await f.step();
    await f.db.query("update jobs set run_after='-infinity' where kind='durable_wake'");
    const { sql, config, services } = f;
    const { encryptionKey: key, publicUrl } = config;
    const providers = createProviderRegistry({});
    const lane = registeredJobs()({
      ...services,
      controlRoutes,
      dockerEnabled,
      control: {},
      options: {},
      providers,
      resumeJob,
      outputs: createSandboxOutputs(sql, key, createMcpSandboxProviderResolver(sql, providers)),
      langfuse: createLangfuse(sql, key),
      webhooks: createOutboundWebhooks(sql, key, publicUrl),
    } as unknown as Parameters<LaneFactory>[0])!;
    expect(await lane.reconcileOne(new AbortController().signal)).toBe(true);
    await lane.drain();
    const current = await f.read();
    expect(current.status).toBe(dockerEnabled ? "waking" : "error");
    expect(current.activeSandboxId !== null).toBe(dockerEnabled);
  },
);

test("the shared jobs lane claims only configured job kinds", async () => {
  const neverCalled = async () => {
    throw new Error("An empty claim must not run a job.");
  };
  const createLane = registeredJobs();
  for (const { githubApp, encryptionKey, modalRuntime, expected } of [
    {
      githubApp: null,
      encryptionKey: undefined,
      expected: ["golden_build", "langfuse_export", "maintenance", "webhook"],
    },
    {
      githubApp: {},
      encryptionKey: undefined,
      expected: ["golden_build", "langfuse_export", "maintenance", "webhook", "pr_scan"],
    },
    {
      githubApp: null,
      encryptionKey: "test",
      expected: ["golden_build", "langfuse_export", "maintenance", "webhook", "outputs_capture"],
    },
    {
      githubApp: {},
      encryptionKey: "test",
      modalRuntime: true,
      expected: ["golden_build", "langfuse_export", "maintenance", "webhook", "pr_scan", "outputs_capture", "launch"],
    },
  ]) {
    if (encryptionKey) expected.push("resume", "stop", "turn_dispatch");
    const claimed = new Set<string>();
    const errors: string[] = [];
    let now = 100_000;
    let captureEnqueues = 0;
    const lane = createLane({
      controlRoutes,
      githubApp,
      control: { now: () => new Date(now) },
      options: { logError: (message: string) => errors.push(message) },
      config: { encryptionKey },
      resumeJob,
      accountTurns: {},
      runtimeMcp: { prepare: neverCalled },
      modal: modalCleanup,
      launchJob: modalRuntime ? { concurrency: 1, run: neverCalled } : undefined,
      sql: { query: async () => ({ rows: [] }) },
      jobs: {
        async enqueue() {},
        async claimNext(kinds: readonly string[]) {
          for (const kind of kinds) claimed.add(kind);
        },
      },
      langfuse: { exportJob: { concurrency: 1, run: neverCalled } },
      webhooks: { run: async () => ({ status: "done" }) },
      outputs: {
        captureJob: { concurrency: 4, run: async () => ({ status: "done" }) },
        enqueueCaptures: async () => {
          captureEnqueues++;
        },
      },
    } as unknown as Parameters<LaneFactory>[0]);
    await lane?.reconcileOne(new AbortController().signal);
    now += 29_999;
    await lane?.reconcileOne(new AbortController().signal);
    expect(captureEnqueues).toBe(1);
    now += 1;
    await lane?.reconcileOne(new AbortController().signal);
    expect(captureEnqueues).toBe(2);
    expect(claimed).toEqual(
      new Set(["delete", ...(encryptionKey ? ["launch_initial_turn"] : []), ...expected, "snapshot_retirement"]),
    );
    expect(errors).toEqual([]);
  }
});

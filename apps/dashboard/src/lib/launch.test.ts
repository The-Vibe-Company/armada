import { expect, jest, test } from "bun:test";
import { API_FAILURE_HELP } from "@armada/core";
import { done, fail } from "./action.ts";
import { CONTROL_TIMEOUT_MS, ControlError } from "./control.ts";
import { dockerHostActionFailure } from "./docker-hosts.ts";
import { dockerLaunchBody } from "./docker-launch.ts";
import {
  followLaunch,
  followTemplateLaunch,
  LAUNCH_TIMEOUT_MS,
  launchFailureMessage,
  launchSandbox,
  postSandboxLaunch,
} from "./launch.ts";
import { LAUNCH_KEY_FIELD, launchKeyFor, snapshotSubmission } from "./launch-key.ts";
import { createSnapshotAction } from "./launch-submission.ts";
import { launchArgs } from "./model-choice.ts";

const KEY = "22222222-2222-4222-8222-222222222222";
const args = {
  idempotencyKey: KEY,
  golden: "web",
  provider: "boat" as const,
  org: "11111111-1111-4111-8111-111111111111",
  harness: "claude" as const,
  model: "claude-opus-5-6",
  reasoning_effort: "medium",
  visibility: "org" as const,
  connections: [],
};
const goldenReceipt = {
  sandbox: { id: "s1", provider: "boat", providerSandboxId: "b1", status: "ready" },
  golden: { id: "g1", name: "web" },
  promptId: null,
  conversationId: null,
  ttlSeconds: 3600,
  expiresAt: null,
  github: { status: "not_connected" },
  helper: null,
  runtime: null,
};

const answering = (body: unknown, status = 200, seen: unknown[] = []) => ({
  serverUrl: "https://armada.test/mcp",
  token: "t",
  fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json(body, { status });
  }) as typeof fetch,
});

const answeringAt = (routes: string[], body: unknown, status = 200) => ({
  serverUrl: "https://armada.test/mcp",
  token: "t",
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    routes.push(`${new URL(String(input)).pathname} ${String(init?.body)}`);
    return Response.json(body, { status });
  }) as typeof fetch,
});

test("an unusable success receipt leaves the launch outcome unknown", async () => {
  for (const payload of [{ sandbox: { id: "s1" } }, null]) {
    await expect(launchSandbox(answering(payload), args)).rejects.toMatchObject({ outcomeUnknown: true });
  }
});

test("Docker and ordinary launches give the same account guidance for a definite borrowed credit refusal", async () => {
  const code = "borrowed_credit_unsupported";
  for (const message of [undefined, "The host has no free sandbox slots."]) {
    const sent: unknown[] = [];
    const error = await postSandboxLaunch(
      answering({ error: { code, message } }, 422, sent),
      { provider: "docker" },
      "launching on Docker hosts",
    ).catch((caught) => caught);
    expect(sent).toHaveLength(1);
    expect(error).toBeInstanceOf(ControlError);
    expect(error).toMatchObject({ status: 422, code, outcomeUnknown: false });
    expect(launchFailureMessage(error)).toBe(API_FAILURE_HELP[code]);
    expect(dockerHostActionFailure(error.status, "launch", error.code, error.message)).toBe(API_FAILURE_HELP[code]);
  }
});

test("a golden receipt in response to a Docker launch leaves its outcome unknown", async () => {
  await expect(
    postSandboxLaunch(answering(goldenReceipt), { provider: "docker" }, "launching on Docker hosts"),
  ).rejects.toMatchObject({ outcomeUnknown: true });
});

test("an explicit size or stored defaults carry the sizing version on the canonical route", async () => {
  const routes: string[] = [];
  expect(await launchSandbox(answeringAt(routes, goldenReceipt), { ...args, size: "large" })).toEqual({ id: "s1" });
  await launchSandbox(answeringAt(routes, goldenReceipt), { ...args, sizePolicy: true });
  await launchSandbox(answeringAt(routes, goldenReceipt), args);
  expect(routes.map((route) => route.split(" ")[0])).toEqual([
    "/api/v1/sandbox/launch",
    "/api/v1/sandbox/launch",
    "/api/v1/sandbox/launch",
  ]);
  expect(JSON.parse(routes[0]?.slice(routes[0].indexOf(" ") + 1) ?? "")).toMatchObject({
    size: "large",
    sizePolicyVersion: 1,
  });
  expect(JSON.parse(routes[1]?.slice(routes[1].indexOf(" ") + 1) ?? "")).toMatchObject({ sizePolicyVersion: 1 });
  expect(JSON.parse(routes[2]?.slice(routes[2].indexOf(" ") + 1) ?? "")).not.toHaveProperty("sizePolicyVersion");
});

test("a 404 for a sized launch fails once", async () => {
  const routes: string[] = [];
  const unknown = { error: { code: "unknown_route", message: "Unknown route." } };
  const error = await launchSandbox(answeringAt(routes, unknown, 404), { ...args, size: "large" }).catch((e) => e);
  expect(error).toBeInstanceOf(ControlError);
  expect(launchFailureMessage(error)).toContain("does not offer launching with machine sizes yet");
  expect(routes).toHaveLength(1);
});

test("a provider refusal keeps the server's code, whatever its status", async () => {
  const refusal = { error: { code: "forbidden", message: "Requested size cannot be allocated." } };
  const error = await launchSandbox(answering(refusal, 403), { ...args, size: "xlarge" }).catch((caught) => caught);
  expect(error).toBeInstanceOf(ControlError);
  expect(error).toMatchObject({ code: "forbidden", message: "Requested size cannot be allocated." });
  const seen: unknown[] = [];
  const limit = {
    error: {
      code: "rate_limited",
      message:
        "The Boat plan start limit per day has been reached. Boat says the next start is available at 2026-11-12T08:08:00.000Z.",
    },
  };
  expect(await launchSandbox(answering(limit, 429, seen), args).catch((caught) => caught)).toMatchObject(limit.error);
  expect(seen).toHaveLength(1);
  const unavailable = { error: { code: "payment_required", message: "Plan limit." } };
  expect(await launchSandbox(answering(unavailable, 503), args).catch((caught) => caught)).toMatchObject({
    code: "payment_required",
  });
});

test("the chosen model account is pinned on each launch alongside the optional size", async () => {
  const routes: string[] = [];
  const credentialId = "00000000-0000-4000-8000-000000000041";
  const skills = ["review-code@2.0.0"];
  await launchSandbox(answeringAt(routes, goldenReceipt), {
    ...args,
    ttlSeconds: 3600,
    credentialId,
    skills,
    size: "large",
  });
  await launchSandbox(answeringAt(routes, goldenReceipt), {
    ...args,
    ttlSeconds: 3600,
    credentialId,
    skills,
    sizePolicy: true,
  });
  await launchSandbox(answeringAt(routes, goldenReceipt), { ...args, ttlSeconds: 3600, credentialId, skills });
  const sent = routes.map((route) => [route.split(" ")[0], JSON.parse(route.slice(route.indexOf(" ") + 1))]);
  expect(sent).toEqual([
    [
      "/api/v1/sandbox/launch",
      expect.objectContaining({ ttlSeconds: 3600, credentialId, skills, size: "large", sizePolicyVersion: 1 }),
    ],
    [
      "/api/v1/sandbox/launch",
      expect.objectContaining({ ttlSeconds: 3600, credentialId, skills, sizePolicyVersion: 1 }),
    ],
    ["/api/v1/sandbox/launch", expect.objectContaining({ ttlSeconds: 3600, credentialId, skills })],
  ]);
});

test("Armada access uses the canonical route and preserves all explicit launch choices", async () => {
  const routes: string[] = [];
  const chosen = {
    ...args,
    harness: "codex" as const,
    model: "gpt-6.1-sol",
    credentialId: "00000000-0000-4000-8000-000000000041",
    armadaAccess: true as const,
    size: "large" as const,
    repo: "web",
    connections: ["selected-mcp"],
    prompt: "task",
  };
  await launchSandbox(answeringAt(routes, goldenReceipt), chosen);
  const [path, ...body] = routes[0]!.split(" ");
  expect(path).toBe("/api/v1/sandbox/launch");
  expect(JSON.parse(body.join(" "))).toMatchObject({
    armadaAccessVersion: 1,
    armadaAccess: { maxActiveChildren: 3 },
    credentialId: chosen.credentialId,
    harness: "codex",
    model: chosen.model,
    reasoningEffort: "medium",
    size: "large",
    sizePolicyVersion: 1,
    repo: "web",
    connections: ["selected-mcp"],
    prompt: "task",
  });
  routes.length = 0;
  await expect(
    launchSandbox(answeringAt(routes, { error: { code: "unknown_route", message: "Unknown route." } }, 404), chosen),
  ).rejects.toThrow("does not offer launching with Armada access");
  expect(routes).toHaveLength(1);
});

test("crafted Armada access without an explicit Codex account is refused before transport", async () => {
  const routes: string[] = [];
  const transport = answeringAt(routes, goldenReceipt);
  for (const chosen of [
    { ...args, credentialId: "00000000-0000-4000-8000-000000000041" },
    { ...args, harness: "codex" as const },
    { ...args, harness: "codex" as const, credentialId: "not-an-id" },
  ])
    await expect(launchSandbox(transport, { ...chosen, armadaAccess: true })).rejects.toThrow(
      "explicit named Codex account",
    );
  expect(routes).toHaveLength(0);
});

test("a launch answered after 12 seconds is started, not an unanswered request", async () => {
  jest.useFakeTimers();
  try {
    const slow = {
      serverUrl: "https://armada.test/mcp",
      token: "t",
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          setTimeout(() => resolve(Response.json(goldenReceipt)), 12_000);
        })) as typeof fetch,
    };
    const launched = launchSandbox(slow, args);
    jest.advanceTimersByTime(12_000);
    expect(await launched).toEqual({ id: "s1" });
    expect(LAUNCH_TIMEOUT_MS).toBeGreaterThan(CONTROL_TIMEOUT_MS);
  } finally {
    jest.useRealTimers();
  }
});

test("a repeated submit of the same choices reuses the request key; a changed choice gets a new one", () => {
  let n = 0;
  const fresh = () => `key-${++n}`;
  const form = (prompt: string) =>
    [
      ["golden", "web"],
      ["prompt", prompt],
    ] satisfies [string, string][];
  const first = launchKeyFor(null, form("Say Hello"), fresh);
  const retry = launchKeyFor(first, [...form("Say Hello"), [LAUNCH_KEY_FIELD, first.key]], fresh);
  expect(retry.key).toBe(first.key);
  expect(launchKeyFor(retry, form("Say Goodbye"), fresh).key).not.toBe(first.key);
});

test("launch refusal guidance hides arbitrary diagnostics while retaining setup and account recovery", () => {
  const diagnostic = "HTTP 503: provider_sandbox_id digest sha256:example";
  for (const status of [undefined, 400, 401, 403, 404, 409, 503])
    expect(launchFailureMessage(new ControlError(diagnostic, status))).not.toContain(diagnostic);
  expect(launchFailureMessage(new ControlError(diagnostic, 503))).toContain("Check Sandboxes before retrying");
  expect(launchFailureMessage(new ControlError(diagnostic, 404, "missing_credential"))).toContain("model account");
  expect(launchFailureMessage(new ControlError(diagnostic, 403, "skillpack_credential_refused"))).toContain("Skills");
  expect(launchFailureMessage(new ControlError(diagnostic, 503, "skillpack_cli_unavailable"))).toContain(
    "rebuild the snapshot",
  );
  expect(
    launchFailureMessage(new ControlError("This Armada server does not offer launching with machine sizes yet.", 404)),
  ).toContain("finish setup");
});

test("template confirmation recovers only the same request and follows an existing sandbox", async () => {
  for (const exists of [true, false]) {
    let calls = 0;
    const result = await followTemplateLaunch({
      key: "dashboard:11111111-1111-4111-8111-111111111111",
      launch: async () => {
        if (++calls === 1) throw new ControlError("Connection lost", undefined, undefined, { outcomeUnknown: true });
        return { state: "reconciling", id: args.org };
      },
      exists: async (id) => {
        expect(id).toBe(args.org);
        return exists;
      },
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject(exists ? { state: "started", id: args.org } : { state: "unknown" });
  }
});

test("a template replay's confirmed refusal is not reported as still pending", async () => {
  let calls = 0;
  await expect(
    followTemplateLaunch({
      key: "dashboard:11111111-1111-4111-8111-111111111111",
      launch: async () => {
        if (++calls === 1) throw new ControlError("Connection lost", undefined, undefined, { outcomeUnknown: true });
        return { state: "failed", reason: "launch_unavailable" };
      },
      exists: async () => {
        throw new Error("A refusal needs no sandbox lookup.");
      },
    }),
  ).rejects.toMatchObject({ status: 400, code: "launch_unavailable" });
  expect(calls).toBe(2);
});

test("typed launch causes override misleading HTTP statuses without exposing diagnostics", () => {
  const repositoryHelp =
    "Repository private needs a GitHub connection with read access. Run armada account login github.";
  expect(launchFailureMessage(new ControlError(repositoryHelp, 400, "no_credentials"))).toBe(repositoryHelp);
  for (const [code, status, expected] of [
    ["provider_routing_unavailable", 503, "administrator"],
    ["provider_not_configured", 503, "model account"],
    ["start_failed", 400, "could not start"],
    ["init_failed", 400, "initialization"],
    ["prompt_failed", 400, "first prompt"],
    ["host_full", 409, "slots"],
    ["dependency_unavailable", 503, "dependency"],
  ] as const) {
    const message = launchFailureMessage(new ControlError("private_diagnostic", status, code));
    expect(message).toContain(expected);
    expect(message).not.toContain("private_diagnostic");
    expect(message).not.toContain("could not be confirmed");
  }
  expect(
    launchFailureMessage(
      new ControlError("private_diagnostic", 429, "rate_limited", {
        details: { nextStartAt: "2026-11-17T00:00:00.000Z" },
      }),
    ),
  ).toContain("2026-11-17T00:00:00.000Z");
});

test("the dashboard opens an admitted sandbox from its ID alone", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  expect(await launchSandbox(answering({ sandbox: { id, status: "starting" } }), args)).toEqual({ id });
  expect(
    await postSandboxLaunch(
      answering({ sandbox: { id, status: "starting" } }),
      { provider: "docker" },
      "launching on Docker hosts",
    ),
  ).toEqual({ sandbox: { id, status: "starting" } });
});

test("force launch override validates form input, forwards force: true, and preserves account_low_quota verbatim", async () => {
  const parsed = launchArgs({
    golden: "web",
    provider: "modal",
    org: args.org,
    harness: "codex",
    prompt: "",
    model: "gpt-6.1-sol",
    otherModel: "",
    reasoningEffort: "medium",
    force: "on",
  });
  expect(parsed).toMatchObject({ ok: true, args: { force: true } });
  expect(
    launchArgs({
      golden: "web",
      provider: "modal",
      org: args.org,
      harness: "codex",
      prompt: "",
      model: "gpt-6.1-sol",
      otherModel: "",
      reasoningEffort: "medium",
      force: "true",
    }),
  ).toEqual({ ok: false, error: "That request is not valid." });

  const sent: Record<string, unknown>[] = [];
  await launchSandbox(answering(goldenReceipt, 200, sent), { ...args, force: true });
  await launchSandbox(answering(goldenReceipt, 200, sent), args);
  expect(sent[0]).toMatchObject({ force: true });
  expect(sent[1]).not.toHaveProperty("force");

  const dockerBase = {
    org: args.org,
    hostId: "22222222-2222-4222-8222-222222222222",
    harness: "codex" as const,
    credentialId: "33333333-3333-4333-8333-333333333333",
    idempotencyKey: "docker:44444444-4444-4444-8444-444444444444",
    model: "gpt-6.1-sol",
    reasoningEffort: "medium",
  };
  expect(dockerLaunchBody({ ...dockerBase, force: true })).toMatchObject({ force: true });
  expect(dockerLaunchBody(dockerBase)).not.toHaveProperty("force");

  const refusal =
    "Account Work has 4% quota remaining on 5h limit (96% used, resets at 2026-12-04T15:00:00.000Z). Pass --force to launch anyway.";
  expect(launchFailureMessage(new ControlError(refusal, 409, "account_low_quota"))).toBe(refusal);
  expect(dockerHostActionFailure(409, "launch", "account_low_quota", refusal)).toBe(refusal);
  expect(dockerHostActionFailure(409, "launch", "account_low_quota")).toContain("10% or less quota remaining");
});

const OTHER = "33333333-3333-4333-8333-333333333333";

const failures = ["lost", "internal 500", "internal 503", "malformed 500", "nested 503", "gateway 503"];

function afterAdmission(failure: string) {
  if (failure === "lost") throw new Error("Reply lost after admission");
  if (failure === "malformed 500") return new Response("unreadable", { status: 500 });
  if (failure === "gateway 503") return Response.json({ error: "gateway" }, { status: 503 });
  if (failure === "nested 503")
    return Response.json({ error: { code: "temporarily_unavailable", message: "private" } }, { status: 503 });
  const status = failure === "internal 503" ? 503 : 500;
  return Response.json({ error: { code: "internal", message: "Failed." } }, { status });
}

const warning = fail("Unconfirmed", { href: "/sandboxes", label: "Sandboxes" });

function admissions(losses = 0, failure = "lost", refusal?: Response) {
  const requests: string[] = [];
  const allocated = new Map<string, string>();
  const options = {
    ...answering(null),
    fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body);
      requests.push(body);
      if (refusal && requests.length === losses + 1) return refusal;
      const key = JSON.parse(body).idempotencyKey ?? String(requests.length);
      const id = allocated.get(key) ?? (allocated.size ? OTHER : args.org);
      allocated.set(key, id);
      if (requests.length <= losses) return afterAdmission(failure);
      return Response.json({ sandbox: { id, status: "starting" } });
    }) as typeof fetch,
  };
  const submit = (key: string, prompt = "task") =>
    followLaunch(options, { ...args, idempotencyKey: key, prompt, ttlSeconds: 3600 }, false);
  const action = createSnapshotAction(
    async (_, form) => {
      const result = await submit(String(form.get(LAUNCH_KEY_FIELD)), String(form.get("prompt"))).catch(() => null);
      if (!result) return fail("Refused");
      return result.state === "unknown" ? warning : done(result.id);
    },
    () => (requests.length ? OTHER : KEY),
  );
  const data = new FormData();
  data.set("golden", args.golden);
  data.set("prompt", "task");
  return { requests, allocated, submit, data, send: () => action(null, data) };
}

test("simultaneous first deliveries without a cookie allocate once for one form", async () => {
  const { submit, allocated } = admissions();
  const [first, duplicate] = await Promise.all([submit(KEY), submit(KEY)]);
  expect(duplicate).toEqual(first);
  expect(allocated.size).toBe(1);
});

test.each(failures)("%s reply in tab A replays its own launch despite tab B's newer launch", async (failure) => {
  const { submit, allocated, requests } = admissions(1, failure);
  const [a, b] = await Promise.all([submit(KEY), submit(OTHER)]);
  expect(b).toEqual({ state: "started", id: OTHER });
  expect(a).toEqual({ state: "started", id: args.org });
  expect(allocated.size).toBe(2);
  expect(requests[2]).toBe(requests[0]);
});

test("a legacy ambiguous launch cannot send another mutation", async () => {
  const sent: unknown[] = [];
  const result = await followLaunch(answering(goldenReceipt, 200, sent), args, true, () => 1000);
  expect(result).toEqual({ state: "unknown", since: 1000 });
  expect(sent).toHaveLength(0);
});

test("a later submit reuses the unanswered form and body until the person submits a different prompt", async () => {
  const { send, data, allocated, requests } = admissions(2);
  expect(await send()).toEqual(warning);
  expect(requests).toHaveLength(2);
  data.set("$ACTION_REF_1", "changed metadata");
  data.set("picker-agent", "on");
  expect(await send()).toEqual(done(args.org));
  expect(new Set(requests).size).toBe(1);
  expect(JSON.parse(requests[0]!)).toMatchObject({
    idempotencyKey: KEY,
    prompt: "task",
    ttlSeconds: 3600,
    connections: [],
  });
  data.set("prompt", "another task");
  expect(await send()).toEqual(done(OTHER));
  expect(JSON.parse(requests[3]!)).toMatchObject({ idempotencyKey: OTHER, prompt: "another task" });
  expect(allocated.size).toBe(2);
});

test("snapshot identity includes scope, optional fields and ordered explicit choices", () => {
  const data = new FormData();
  data.set("connections-choice", "defaults");
  const initial = snapshotSubmission(null, data, () => KEY);
  const scope = ["viewer", "goldenId", "org", "provider", "sizePolicy"];
  for (const name of [...scope, "force", "ttl", "armada_access", "skills"]) {
    data.set(name, "on");
    expect(snapshotSubmission(initial, data, () => OTHER).key).toBe(OTHER);
    data.delete(name);
  }
  data.set("connections-choice", "explicit");
  const empty = snapshotSubmission(initial, data, () => OTHER);
  expect(empty.key).toBe(OTHER);
  data.append("connections", "a");
  data.append("connections", "b");
  const ordered = snapshotSubmission(empty, data, () => KEY);
  data.delete("connections");
  data.append("connections", "b");
  data.append("connections", "a");
  expect(snapshotSubmission(ordered, data, () => OTHER).key).toBe(OTHER);
});

test("an ambiguous replay preserves the original optional fields and array order", async () => {
  const sent: unknown[] = [];
  const input = { ...args, force: false, connections: ["b", "a"], skills: ["b@1.0.0", "a@1.0.0"] };
  const attempt = followLaunch(answering(null, 200, sent), input, false);
  input.connections.reverse();
  input.force = true;
  expect(await attempt).toMatchObject({ state: "unknown" });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual(sent[1]);
  expect(sent[1]).toMatchObject({ force: false, connections: ["b", "a"], skills: input.skills });
});

test("a missing or invalid key cannot authorize even the first request", async () => {
  const sent: unknown[] = [];
  for (const idempotencyKey of ["", "invalid"]) {
    await expect(
      followLaunch(answering(goldenReceipt, 200, sent), { ...args, idempotencyKey }, false),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect(sent).toHaveLength(0);
});

for (const code of ["not_found", "conflict", "provider_not_configured", "temporarily_unavailable"]) {
  test.each(failures)(`${code} is definite on first delivery, uncertain after %s`, async (failure) => {
    const status = code === "not_found" ? 404 : code === "conflict" ? 409 : 503;
    const drain = code === "temporarily_unavailable";
    const error = drain ? code : { code, message: "Preflight failed." };
    for (const losses of [0, 1, 2]) {
      const refusal = Response.json({ error }, { status, headers: drain ? { "retry-after": "5" } : {} });
      const { requests, allocated, submit, send } = admissions(losses, failure, refusal);
      if (!losses) {
        const expected = drain ? { status, code, retryAfterSeconds: 5 } : { status, code };
        await expect(submit(KEY)).rejects.toMatchObject(expected);
      } else {
        expect(await send()).toEqual(warning);
        expect(requests).toHaveLength(2);
        if (losses === 2) expect(await send()).toEqual(warning);
      }
      expect(allocated.size).toBe(losses ? 1 : 0);
      expect(requests).toHaveLength(losses + 1);
      expect(new Set(requests).size).toBe(1);
      expect(JSON.parse(requests[0]!)).toMatchObject({ idempotencyKey: KEY });
    }
  });
}

for (const failure of ["timeout", ...failures]) {
  const exhausted = failure === "timeout";
  const title = exhausted ? "a timed-out first delivery skips replay" : `replay after ${failure} uses remaining time`;
  test(title, async () => {
    jest.useFakeTimers();
    try {
      const pending = Promise.withResolvers<AbortSignal>();
      let calls = 0;
      const fetcher = (async (_url, init) => {
        if (++calls === 1 && !exhausted) {
          jest.advanceTimersByTime(LAUNCH_TIMEOUT_MS - 10);
          return afterAdmission(failure);
        }
        if (calls === 2 && exhausted) throw new Error("Extra request");
        pending.resolve(init!.signal!);
        return new Promise<Response>(() => {});
      }) as typeof fetch;
      const result = followLaunch({ ...answering(null), fetch: fetcher }, args, false, () => Date.now());
      const signal = await pending.promise;
      jest.advanceTimersByTime((exhausted ? LAUNCH_TIMEOUT_MS : 10) - 1);
      expect(signal.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect(await result).toMatchObject({ state: "unknown" });
      expect(calls).toBe(exhausted ? 1 : 2);
    } finally {
      jest.useRealTimers();
    }
  });
}

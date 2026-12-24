import { expect, test } from "bun:test";
import type { CredentialReader, GitHubConnectionStore, HarnessCredentials } from "@armada/core";
import { encryptSecret } from "@armada/core/server";
import { launchCredentials } from "../src/launch-credentials.ts";

const actor = { userId: "caller", orgId: "org", role: "member" as const };
const repository = { url: "https://github.com/acme/private.git", branch: "feature/work", dir: "private" };
const connected: HarnessCredentials = {
  env: {},
  secrets: [],
  codexAuthJson: false,
  github: {
    status: "connected",
    token: "caller_fixture_only",
    identity: { id: 7, login: "caller", name: "Caller", email: "caller@example.com" },
  },
};
const anonymous: HarnessCredentials = {
  env: {},
  secrets: [],
  codexAuthJson: false,
  github: { status: "not_connected", message: "Connect GitHub" },
};

test.each([
  "public",
  "private-no-connection",
  "contents-denied",
  "contents-allowed",
  "unknown-anonymous",
  "metadata-rate-limit",
  "contents-rate-limit",
])("repository preflight uses only caller access and distinguishes %s", async (mode) => {
  const requests: { url: string; authorization: string | null }[] = [];
  const credentials = ["contents-denied", "contents-allowed", "metadata-rate-limit", "contents-rate-limit"].includes(
    mode,
  )
    ? connected
    : anonymous;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    if (mode === "metadata-rate-limit") return Response.json({}, { status: 403, headers: { "retry-after": "1" } });
    if (mode === "unknown-anonymous") throw Error("Synthetic transport unavailable");
    if (mode === "private-no-connection") return Response.json({ message: "opaque server detail" }, { status: 404 });
    if (url.includes("/git/ref/") && mode === "contents-rate-limit")
      return Response.json({}, { status: 403, headers: { "retry-after": "1" } });
    if (url.includes("/git/ref/")) return Response.json({}, { status: mode === "contents-denied" ? 403 : 200 });
    return Response.json({ private: mode !== "public" });
  }) as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store: {} as GitHubConnectionStore,
    app: null,
    fetch: fetchImpl,
  });
  const result = resolver.authorizeRepositories!(actor, credentials, [repository]);
  if (["private-no-connection", "contents-denied", "unknown-anonymous"].includes(mode))
    await expect(result).rejects.toMatchObject({
      code: "no_credentials",
      message: expect.stringContaining("armada account login github"),
    });
  else await result;
  expect(
    requests.every((r) => r.authorization === (credentials === connected ? "Bearer caller_fixture_only" : null)),
  ).toBe(true);
  expect(requests.every((r) => !r.url.includes("caller_fixture_only"))).toBe(true);
  if (mode === "contents-allowed") expect(requests[1]?.url).toContain("/git/ref/heads/feature%2Fwork");
});

test("runtime-only repository preflight resolves access without putting a token into harness state", async () => {
  const key = Buffer.alloc(32, 21).toString("base64");
  const connection = {
    userId: "caller",
    githubId: 7,
    login: "caller",
    name: null,
    refreshTokenEnc: await encryptSecret("refresh_fixture_only", key),
    refreshExpiresAt: null,
    revokedAt: null,
    accessTokenEnc: await encryptSecret("caller_fixture_only", key),
    accessExpiresAt: new Date(Date.now() + 8 * 3600_000),
  };
  const store = {
    withGitHubConnectionRefresh: async (_id: string, work: any) => work(store, connection),
    getGitHubConnection: async () => connection,
    updateGitHubProfile: async () => {},
  } as unknown as GitHubConnectionStore;
  const credentials: HarnessCredentials = { env: { MODEL: "fixture_only" }, secrets: [], codexAuthJson: false };
  const resolver = launchCredentials({} as CredentialReader, key, undefined, undefined, {
    store,
    app: { clientId: "fixture", clientSecret: "fixture" },
    fetch: (async (input: string | URL | Request) =>
      String(input) === "https://api.github.com/user"
        ? Response.json({ id: 7, login: "caller", name: null })
        : Response.json({ private: false })) as typeof fetch,
  });
  await resolver.authorizeRepositories!(actor, credentials, [repository]);
  expect(credentials).toEqual({ env: { MODEL: "fixture_only" }, secrets: [], codexAuthJson: false });
});

test("runtime repository admission recovers when a concurrent rotation invalidates its token", async () => {
  const key = Buffer.alloc(32, 21).toString("base64");
  const now = new Date("2026-11-23T10:30:00Z");
  const firstToken = "offline-first-access";
  const nextToken = "offline-next-access";
  let connection = {
    userId: actor.userId,
    githubId: 7,
    connectionEpoch: "same-connection",
    login: "caller",
    name: null,
    refreshTokenEnc: await encryptSecret("offline-first-refresh", key),
    refreshExpiresAt: null,
    revokedAt: null,
    accessTokenEnc: await encryptSecret(firstToken, key),
    accessExpiresAt: new Date(now.getTime() + 8 * 3600_000),
  };
  const successor = {
    ...connection,
    refreshTokenEnc: await encryptSecret("offline-next-refresh", key),
    accessTokenEnc: await encryptSecret(nextToken, key),
  };
  const store = {
    withGitHubConnectionRefresh: async (_id: string, work: any) => work(store, connection),
    getGitHubConnection: async () => connection,
    updateGitHubProfile: async () => {},
  } as unknown as GitHubConnectionStore;
  const refAttempts: (string | null)[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    if (url === "https://api.github.com/user") return Response.json({ id: 7, login: "caller", name: null });
    if (url.includes("/git/ref/")) {
      refAttempts.push(authorization);
      connection = successor;
      return Response.json({}, { status: authorization === `Bearer ${nextToken}` ? 200 : 401 });
    }
    return Response.json({ private: true });
  }) as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, key, undefined, undefined, {
    store,
    app: { clientId: "fixture", clientSecret: "fixture" },
    now: () => now,
    fetch: fetchImpl,
  });
  await resolver.authorizeRepositories!(actor, {}, [repository]);
  expect(refAttempts).toEqual([`Bearer ${firstToken}`, `Bearer ${nextToken}`]);
});

function connectedCredentials(overrides?: { id?: number; connectionEpoch?: string; token?: string }) {
  return {
    env: {},
    secrets: [],
    codexAuthJson: false,
    github: {
      status: "connected" as const,
      token: overrides?.token ?? "caller_fixture_only",
      identity: {
        id: overrides?.id ?? 7,
        login: "caller",
        name: "Caller",
        email: "caller@example.com",
      },
      ...(overrides?.connectionEpoch !== undefined ? { connectionEpoch: overrides.connectionEpoch } : {}),
    },
  } satisfies HarnessCredentials;
}

test("caches positive repository authorization for ten minutes across shared store and re-verifies on expiry", async () => {
  let now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/repos/acme/public")) return Response.json({ private: false });
    if (url.includes("/git/ref/")) return Response.json({ ref: "refs/heads/feature/work" });
    return Response.json({ private: true });
  }) as typeof fetch;
  const first = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });
  const second = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });
  const creds = connectedCredentials({ connectionEpoch: "epoch-1" });

  await first.authorizeRepositories!(actor, creds, [repository]);
  expect(requests).toEqual([
    "https://api.github.com/repos/acme/private",
    "https://api.github.com/repos/acme/private/git/ref/heads/feature%2Fwork",
  ]);

  now = new Date(now.getTime() + 10 * 60 * 1000 - 1);
  await second.authorizeRepositories!(actor, creds, [{ ...repository, url: "https://github.com/Acme/Private" }]);
  expect(requests).toHaveLength(2);

  now = new Date(now.getTime() + 1);
  await second.authorizeRepositories!(actor, creds, [repository]);
  expect(requests).toHaveLength(4);

  const publicRepo = { url: "https://github.com/acme/public.git", branch: "main", dir: "public" };
  await first.authorizeRepositories!(actor, creds, [publicRepo]);
  expect(requests).toHaveLength(5);
  await second.authorizeRepositories!(actor, creds, [publicRepo]);
  expect(requests).toHaveLength(5);
});

test.each([
  { name: "metadata-401", phase: "metadata", reply: () => Response.json({}, { status: 401 }), rejects: true },
  { name: "metadata-403", phase: "metadata", reply: () => Response.json({}, { status: 403 }), rejects: true },
  { name: "metadata-404", phase: "metadata", reply: () => Response.json({}, { status: 404 }), rejects: true },
  { name: "metadata-429", phase: "metadata", reply: () => Response.json({}, { status: 429 }), rejects: false },
  { name: "metadata-500", phase: "metadata", reply: () => Response.json({}, { status: 500 }), rejects: false },
  { name: "metadata-503", phase: "metadata", reply: () => Response.json({}, { status: 503 }), rejects: false },
  {
    name: "metadata-quota-empty",
    phase: "metadata",
    reply: () => Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    rejects: false,
  },
  {
    name: "metadata-retry-after",
    phase: "metadata",
    reply: () => Response.json({ private: false }, { status: 200, headers: { "retry-after": "30" } }),
    rejects: false,
  },
  {
    name: "metadata-network-error",
    phase: "metadata",
    reply: () => Promise.reject(Error("Synthetic transport failure")),
    rejects: false,
  },
  {
    name: "metadata-unreadable-json",
    phase: "metadata",
    reply: () => new Response("<html>gateway</html>", { status: 200 }),
    rejects: false,
  },
  {
    name: "metadata-missing-private-flag",
    phase: "metadata",
    reply: () => Response.json({ private: "yes" }),
    rejects: false,
  },
  { name: "ref-401", phase: "ref", reply: () => Response.json({}, { status: 401 }), rejects: true },
  { name: "ref-403", phase: "ref", reply: () => Response.json({}, { status: 403 }), rejects: true },
  { name: "ref-404", phase: "ref", reply: () => Response.json({}, { status: 404 }), rejects: true },
  { name: "ref-429", phase: "ref", reply: () => Response.json({}, { status: 429 }), rejects: false },
  { name: "ref-502", phase: "ref", reply: () => Response.json({}, { status: 502 }), rejects: false },
  {
    name: "ref-quota-empty-403",
    phase: "ref",
    reply: () => Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    rejects: false,
  },
  {
    name: "ref-quota-empty-200",
    phase: "ref",
    reply: () => Response.json({}, { status: 200, headers: { "x-ratelimit-remaining": "0" } }),
    rejects: false,
  },
  {
    name: "ref-network-error",
    phase: "ref",
    reply: () => Promise.reject(Error("Synthetic transport failure")),
    rejects: false,
  },
  {
    name: "ref-unreadable-body",
    phase: "ref",
    reply: () => new Response("not json", { status: 200 }),
    rejects: false,
  },
  {
    name: "ref-array-body",
    phase: "ref",
    reply: () => Response.json([], { status: 200 }),
    rejects: false,
  },
])("never caches non-positive or incomplete response: $name", async ({ phase, reply, rejects }) => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  let attempt = 0;
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    calls++;
    const url = String(input);
    const isRef = url.includes("/git/ref/");
    if (attempt === 1) {
      if (phase === "metadata" && !isRef) return reply();
      if (phase === "ref" && isRef) return reply();
    }
    return isRef ? Response.json({ ref: "refs/heads/feature/work" }) : Response.json({ private: true });
  }) as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });
  const creds = connectedCredentials({ connectionEpoch: "epoch-1" });

  attempt = 1;
  const first = resolver.authorizeRepositories!(actor, creds, [repository]);
  if (rejects) await expect(first).rejects.toMatchObject({ code: "no_credentials" });
  else await first;
  const afterFirst = calls;

  attempt = 2;
  await resolver.authorizeRepositories!(actor, creds, [repository]);
  expect(calls).toBe(afterFirst + 2);

  attempt = 3;
  await resolver.authorizeRepositories!(actor, creds, [repository]);
  expect(calls).toBe(afterFirst + 2);
});

test("never caches anonymous refusal on private repository", async () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ private: calls === 1 });
  }) as unknown as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });

  await expect(resolver.authorizeRepositories!(actor, anonymous, [repository])).rejects.toMatchObject({
    code: "no_credentials",
  });
  await resolver.authorizeRepositories!(actor, anonymous, [repository]);
  expect(calls).toBe(2);
});

test("isolates cached authorization by user, GitHub identity, connectionEpoch, repository, and branch", async () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    calls++;
    if (String(input).includes("/git/ref/")) return Response.json({});
    return Response.json({ private: true });
  }) as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });

  const baseCreds = connectedCredentials({ id: 7, connectionEpoch: "epoch-1", token: "token-a" });
  await resolver.authorizeRepositories!(actor, baseCreds, [repository]);
  expect(calls).toBe(2);

  await resolver.authorizeRepositories!(
    actor,
    connectedCredentials({ id: 7, connectionEpoch: "epoch-1", token: "token-b" }),
    [repository],
  );
  expect(calls).toBe(2);

  await resolver.authorizeRepositories!({ ...actor, userId: "other-user" }, baseCreds, [repository]);
  expect(calls).toBe(4);

  await resolver.authorizeRepositories!(actor, connectedCredentials({ id: 8, connectionEpoch: "epoch-1" }), [
    repository,
  ]);
  expect(calls).toBe(6);

  await resolver.authorizeRepositories!(actor, connectedCredentials({ id: 7, connectionEpoch: "epoch-2" }), [
    repository,
  ]);
  expect(calls).toBe(8);

  await resolver.authorizeRepositories!(actor, baseCreds, [{ ...repository, branch: "other-branch" }]);
  expect(calls).toBe(10);

  await resolver.authorizeRepositories!(actor, baseCreds, [
    { ...repository, url: "https://github.com/acme/other.git" },
  ]);
  expect(calls).toBe(12);

  await expect(resolver.authorizeRepositories!(actor, anonymous, [repository])).rejects.toMatchObject({
    code: "no_credentials",
  });
  expect(calls).toBe(13);
});

test("evicts the oldest entry when the 500-entry cache bound is exceeded", async () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ private: false });
  }) as unknown as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });
  const creds = connectedCredentials({ connectionEpoch: "epoch-1" });
  const repoFor = (index: number) => ({
    url: `https://github.com/acme/repo-${index}.git`,
    branch: "main",
    dir: `repo-${index}`,
  });

  for (let index = 0; index < 501; index++) {
    await resolver.authorizeRepositories!(actor, creds, [repoFor(index)]);
  }
  expect(calls).toBe(501);

  await resolver.authorizeRepositories!(actor, creds, [repoFor(1), repoFor(500)]);
  expect(calls).toBe(501);

  await resolver.authorizeRepositories!(actor, creds, [repoFor(0)]);
  expect(calls).toBe(502);
});

test("deduplicates concurrent verifications for the same repository while keeping per-caller errors", async () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const store = {} as GitHubConnectionStore;
  let releaseSuccess!: () => void;
  const gateSuccess = new Promise<void>((resolve) => {
    releaseSuccess = resolve;
  });
  let started = 0;
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    calls++;
    const url = String(input);
    if (url.includes("/repos/acme/private") && !url.includes("/git/ref/")) {
      started++;
      await gateSuccess;
      return Response.json({ private: true });
    }
    if (url.includes("/git/ref/")) return Response.json({});
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store,
    app: null,
    fetch: fetchImpl,
    now: () => now,
  });
  const creds = connectedCredentials({ connectionEpoch: "epoch-1" });

  const first = resolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "dir-a" }]);
  const second = resolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "dir-b" }]);
  expect(started).toBe(1);
  releaseSuccess();
  await Promise.all([first, second]);
  expect(calls).toBe(2);

  let releaseDenied!: () => void;
  const gateDenied = new Promise<void>((resolve) => {
    releaseDenied = resolve;
  });
  let deniedCalls = 0;
  const deniedResolver = launchCredentials({} as CredentialReader, undefined, {
    store: {} as GitHubConnectionStore,
    app: null,
    now: () => now,
    fetch: (async () => {
      deniedCalls++;
      await gateDenied;
      return Response.json({}, { status: 403 });
    }) as unknown as typeof fetch,
  });
  const deniedA = deniedResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "first-dir" }]);
  const deniedB = deniedResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "second-dir" }]);
  const settled = Promise.allSettled([deniedA, deniedB]);
  releaseDenied();
  const [resultA, resultB] = await settled;
  expect(resultA).toMatchObject({
    status: "rejected",
    reason: { code: "no_credentials", message: expect.stringContaining("Repository first-dir") },
  });
  expect(resultB).toMatchObject({
    status: "rejected",
    reason: { code: "no_credentials", message: expect.stringContaining("Repository second-dir") },
  });
  expect(deniedCalls).toBe(1);
});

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

const baseNow = new Date("2026-12-24T12:00:00.000Z");
const noCreds = { code: "no_credentials" };
const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, headers ? { status, headers } : { status });
const refOk = () => Response.json({ ref: "refs/heads/feature/work" });
const epoch1 = () => connectedCredentials({ connectionEpoch: "epoch-1" });

function connectedCredentials(overrides?: { id?: number; connectionEpoch?: string; token?: string }) {
  return {
    env: {},
    secrets: [],
    codexAuthJson: false,
    github: {
      status: "connected" as const,
      token: overrides?.token ?? "caller_fixture_only",
      identity: { id: overrides?.id ?? 7, login: "caller", name: "Caller", email: "caller@example.com" },
      ...(overrides?.connectionEpoch !== undefined ? { connectionEpoch: overrides.connectionEpoch } : {}),
    },
  } satisfies HarnessCredentials;
}

function resolverFor(
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  options?: { store?: GitHubConnectionStore; now?: () => Date },
) {
  return launchCredentials({} as CredentialReader, undefined, {
    store: options?.store ?? ({} as GitHubConnectionStore),
    app: null,
    fetch: fetchImpl as unknown as typeof fetch,
    now: options?.now ?? (() => baseNow),
  });
}

test("caches private visibility for ten minutes across shared store while re-checking refs and never caching public visibility", async () => {
  let now = baseNow;
  const store = {} as GitHubConnectionStore;
  const requests: string[] = [];
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/repos/acme/public") || url.endsWith("/repos/acme/anon-public")) return json({ private: false });
    return url.includes("/git/ref/") ? refOk() : json({ private: true });
  };
  const first = resolverFor(fetchImpl, { store, now: () => now });
  const second = resolverFor(fetchImpl, { store, now: () => now });
  const creds = epoch1();

  await first.authorizeRepositories!(actor, creds, [repository]);
  expect(requests).toEqual([
    "https://api.github.com/repos/acme/private",
    "https://api.github.com/repos/acme/private/git/ref/heads/feature%2Fwork",
  ]);

  now = new Date(now.getTime() + 10 * 60 * 1000 - 1);
  await second.authorizeRepositories!(actor, creds, [{ ...repository, url: "https://github.com/Acme/Private" }]);
  expect(requests.slice(2)).toEqual(["https://api.github.com/repos/Acme/Private/git/ref/heads/feature%2Fwork"]);

  now = new Date(now.getTime() + 1);
  await second.authorizeRepositories!(actor, creds, [repository]);
  expect(requests).toHaveLength(5);

  const publicRepo = { url: "https://github.com/acme/public.git", branch: "main", dir: "public" };
  const anonRepo = { url: "https://github.com/acme/anon-public.git", branch: "main", dir: "anon-public" };
  await first.authorizeRepositories!(actor, creds, [publicRepo]);
  await second.authorizeRepositories!(actor, creds, [publicRepo]);
  await first.authorizeRepositories!(actor, anonymous, [anonRepo]);
  await second.authorizeRepositories!(actor, anonymous, [anonRepo]);
  expect(requests).toHaveLength(9);
});

test.each([
  ["anonymous", anonymous],
  ["connected without access", epoch1()],
] as const)("refuses a public repository that turned private on the very next launch (%s)", async (_label, creds) => {
  let turnedPrivate = false;
  let calls = 0;
  const resolver = resolverFor(async () => {
    calls++;
    return turnedPrivate ? json({}, 404) : json({ private: false });
  });
  await resolver.authorizeRepositories!(actor, creds, [repository]);
  turnedPrivate = true;
  await expect(resolver.authorizeRepositories!(actor, creds, [repository])).rejects.toMatchObject(noCreds);
  expect(calls).toBe(2);
});

test.each([401, 403, 404])(
  "refuses revoked private access immediately on %i ref denial and clears cached visibility",
  async (status) => {
    let phase: "allow" | "revoke" | "restored" = "allow";
    const requests: string[] = [];
    const resolver = resolverFor(async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("/git/ref/")) return phase === "revoke" ? json({}, status) : refOk();
      return json({ private: true });
    });
    const creds = epoch1();

    await resolver.authorizeRepositories!(actor, creds, [repository]);
    phase = "revoke";
    await expect(resolver.authorizeRepositories!(actor, creds, [repository])).rejects.toMatchObject(noCreds);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("/git/ref/");

    phase = "restored";
    await resolver.authorizeRepositories!(actor, creds, [repository]);
    expect(requests).toHaveLength(5);
    expect(requests[3]).toBe("https://api.github.com/repos/acme/private");
  },
);

const nonCacheableCases: [string, "metadata" | "ref", () => Response | Promise<Response>, boolean][] = [
  ["metadata-401", "metadata", () => json({}, 401), true],
  ["metadata-403", "metadata", () => json({}, 403), true],
  ["metadata-404", "metadata", () => json({}, 404), true],
  ["metadata-429", "metadata", () => json({}, 429), false],
  ["metadata-500", "metadata", () => json({}, 500), false],
  ["metadata-503", "metadata", () => json({}, 503), false],
  ["metadata-quota-empty", "metadata", () => json({}, 403, { "x-ratelimit-remaining": "0" }), false],
  ["metadata-retry-after", "metadata", () => json({ private: false }, 200, { "retry-after": "30" }), false],
  ["metadata-network-error", "metadata", () => Promise.reject(Error("Synthetic transport failure")), false],
  ["metadata-unreadable-json", "metadata", () => new Response("<html>gateway</html>", { status: 200 }), false],
  ["metadata-missing-private-flag", "metadata", () => json({ private: "yes" }), false],
  ["ref-401", "ref", () => json({}, 401), true],
  ["ref-403", "ref", () => json({}, 403), true],
  ["ref-404", "ref", () => json({}, 404), true],
  ["ref-429", "ref", () => json({}, 429), false],
  ["ref-502", "ref", () => json({}, 502), false],
  ["ref-quota-empty-403", "ref", () => json({}, 403, { "x-ratelimit-remaining": "0" }), false],
  [
    "ref-quota-empty-200",
    "ref",
    () => json({ ref: "refs/heads/feature/work" }, 200, { "x-ratelimit-remaining": "0" }),
    false,
  ],
  ["ref-network-error", "ref", () => Promise.reject(Error("Synthetic transport failure")), false],
  ["ref-unreadable-body", "ref", () => new Response("not json", { status: 200 }), false],
  ["ref-array-body", "ref", () => json([]), false],
  ["ref-missing-ref-field", "ref", () => json({}), false],
  ["ref-mismatched-ref", "ref", () => json({ ref: "refs/heads/other" }), false],
];

test.each(nonCacheableCases)(
  "never caches non-positive or incomplete response: %s",
  async (_name, phase, reply, rejects) => {
    let attempt = 0;
    let calls = 0;
    const resolver = resolverFor(async (input) => {
      calls++;
      const isRef = String(input).includes("/git/ref/");
      if (attempt === 1 && ((phase === "metadata" && !isRef) || (phase === "ref" && isRef))) return reply();
      return isRef ? refOk() : json({ private: true });
    });
    const creds = epoch1();

    attempt = 1;
    const first = resolver.authorizeRepositories!(actor, creds, [repository]);
    if (rejects) await expect(first).rejects.toMatchObject(noCreds);
    else await first;
    const afterFirst = calls;

    attempt = 2;
    await resolver.authorizeRepositories!(actor, creds, [repository]);
    expect(calls).toBe(afterFirst + 2);

    attempt = 3;
    await resolver.authorizeRepositories!(actor, creds, [repository]);
    expect(calls).toBe(afterFirst + 3);
  },
);

test("never caches anonymous refusal on private repository", async () => {
  let calls = 0;
  const resolver = resolverFor(async () => json({ private: ++calls === 1 }));
  await expect(resolver.authorizeRepositories!(actor, anonymous, [repository])).rejects.toMatchObject(noCreds);
  await resolver.authorizeRepositories!(actor, anonymous, [repository]);
  expect(calls).toBe(2);
});

test("isolates cached visibility by user, GitHub identity, connectionEpoch, owner, repository, and branch", async () => {
  let calls = 0;
  const resolver = resolverFor(async (input) => {
    calls++;
    const branch = String(input).split("/git/ref/heads/")[1];
    return branch ? json({ ref: `refs/heads/${decodeURIComponent(branch)}` }) : json({ private: true });
  });
  const baseCreds = connectedCredentials({ id: 7, connectionEpoch: "epoch-1", token: "token-a" });
  await resolver.authorizeRepositories!(actor, baseCreds, [repository]);
  expect(calls).toBe(2);

  const checks: [typeof actor, HarnessCredentials, typeof repository, number][] = [
    [actor, connectedCredentials({ id: 7, connectionEpoch: "epoch-1", token: "token-b" }), repository, 3],
    [{ ...actor, userId: "other-user" }, baseCreds, repository, 5],
    [actor, connectedCredentials({ id: 8, connectionEpoch: "epoch-1" }), repository, 7],
    [actor, connectedCredentials({ id: 7, connectionEpoch: "epoch-2" }), repository, 9],
    [actor, baseCreds, { ...repository, branch: "other-branch" }, 11],
    [actor, baseCreds, { ...repository, url: "https://github.com/acme/other.git" }, 13],
    [actor, baseCreds, { ...repository, url: "https://github.com/other-org/private.git" }, 15],
  ];
  for (const [who, creds, repo, expectedCalls] of checks) {
    await resolver.authorizeRepositories!(who, creds, [repo]);
    expect(calls).toBe(expectedCalls);
  }
  await expect(resolver.authorizeRepositories!(actor, anonymous, [repository])).rejects.toMatchObject(noCreds);
  expect(calls).toBe(16);
});

test("evicts the oldest entry when the 500-entry cache bound is exceeded", async () => {
  let metadataCalls = 0;
  const resolver = resolverFor(async (input) => {
    if (String(input).includes("/git/ref/")) return json({ ref: "refs/heads/main" });
    metadataCalls++;
    return json({ private: true });
  });
  const creds = epoch1();
  const repoFor = (i: number) => ({ url: `https://github.com/acme/repo-${i}.git`, branch: "main", dir: `repo-${i}` });

  for (let i = 0; i < 501; i++) await resolver.authorizeRepositories!(actor, creds, [repoFor(i)]);
  expect(metadataCalls).toBe(501);
  await resolver.authorizeRepositories!(actor, creds, [repoFor(1), repoFor(500)]);
  expect(metadataCalls).toBe(501);
  await resolver.authorizeRepositories!(actor, creds, [repoFor(0)]);
  expect(metadataCalls).toBe(502);
});

test("deduplicates concurrent verifications while isolating 401 tokens, internal errors, non-probative replies, and per-caller dirs", async () => {
  const creds = epoch1();
  const deferred = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  };

  const successGate = deferred();
  let successCalls = 0;
  const successResolver = resolverFor(async (input) => {
    successCalls++;
    if (String(input).includes("/git/ref/")) return refOk();
    await successGate.gate;
    return json({ private: true });
  });
  const okBoth = Promise.all([
    successResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "dir-a" }]),
    successResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "dir-b" }]),
  ]);
  successGate.release();
  await okBoth;
  expect(successCalls).toBe(2);

  const deniedGate = deferred();
  let deniedCalls = 0;
  const deniedResolver = resolverFor(async () => {
    deniedCalls++;
    await deniedGate.gate;
    return json({}, 403);
  });
  const deniedSettled = Promise.allSettled([
    deniedResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "first-dir" }]),
    deniedResolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: "second-dir" }]),
  ]);
  deniedGate.release();
  const [deniedA, deniedB] = await deniedSettled;
  expect(deniedA).toMatchObject({
    status: "rejected",
    reason: { ...noCreds, message: expect.stringContaining("Repository first-dir") },
  });
  expect(deniedB).toMatchObject({
    status: "rejected",
    reason: { ...noCreds, message: expect.stringContaining("Repository second-dir") },
  });
  expect(deniedCalls).toBe(1);

  const tokenGate = deferred();
  const tokenResolver = resolverFor(async (input, init) => {
    if (new Headers(init?.headers).get("authorization") === "Bearer stale-token") {
      await tokenGate.gate;
      return json({}, 401);
    }
    return String(input).includes("/git/ref/") ? refOk() : json({ private: true });
  });
  const tokenSettled = Promise.allSettled([
    tokenResolver.authorizeRepositories!(
      actor,
      connectedCredentials({ connectionEpoch: "epoch-1", token: "stale-token" }),
      [repository],
    ),
    tokenResolver.authorizeRepositories!(
      actor,
      connectedCredentials({ connectionEpoch: "epoch-1", token: "fresh-token" }),
      [repository],
    ),
  ]);
  tokenGate.release();
  const [staleResult, freshResult] = await tokenSettled;
  expect(staleResult).toMatchObject({ status: "rejected", reason: noCreds });
  expect(freshResult).toMatchObject({ status: "fulfilled" });

  const key = Buffer.alloc(32, 21).toString("base64");
  const connection = {
    userId: actor.userId,
    githubId: 7,
    connectionEpoch: "epoch-err",
    login: "caller",
    name: null,
    refreshTokenEnc: await encryptSecret("refresh_fixture_err", key),
    refreshExpiresAt: null,
    revokedAt: null,
    accessTokenEnc: await encryptSecret("access_fixture_err", key),
    accessExpiresAt: new Date(baseNow.getTime() + 8 * 3600_000),
  };
  let refreshCalls = 0;
  let getCalls = 0;
  const errSecondResolved = deferred();
  const errStore = {
    withGitHubConnectionRefresh: async (_id: string, work: any) => {
      if (++refreshCalls === 3) throw Error("Synthetic store failure");
      return work(errStore, connection);
    },
    getGitHubConnection: async () => {
      if (++getCalls === 2) errSecondResolved.release();
      return connection;
    },
    updateGitHubProfile: async () => {},
  } as unknown as GitHubConnectionStore;
  const errGate = deferred();
  const errFirstEntered = deferred();
  let repoAttempts = 0;
  const errResolver = launchCredentials({} as CredentialReader, key, undefined, undefined, {
    store: errStore,
    app: { clientId: "fixture", clientSecret: "fixture" },
    now: () => baseNow,
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return json({ id: 7, login: "caller", name: null });
      if (url.includes("/git/ref/")) return refOk();
      if (++repoAttempts === 1) {
        errFirstEntered.release();
        await errGate.gate;
        return json({}, 401);
      }
      return json({ private: true });
    }) as typeof fetch,
  });
  const errFirst = errResolver.authorizeRepositories!(actor, {}, [repository]);
  await errFirstEntered.gate;
  const errSecond = errResolver.authorizeRepositories!(actor, {}, [repository]);
  await errSecondResolved.gate;
  await Promise.resolve();
  await Promise.resolve();
  expect(repoAttempts).toBe(1);
  const errSettled = Promise.allSettled([errFirst, errSecond]);
  errGate.release();
  const [errResultA, errResultB] = await errSettled;
  expect(errResultA).toMatchObject({ status: "rejected", reason: { message: "Synthetic store failure" } });
  expect(errResultB).toMatchObject({ status: "fulfilled" });
  expect(repoAttempts).toBe(2);

  for (const firstReply of [
    () => json({}, 503),
    () => json({}, 429),
    () => json({}, 403, { "x-ratelimit-remaining": "0" }),
    () => Promise.reject(Error("Synthetic timeout")),
  ]) {
    const gate = deferred();
    let calls = 0;
    const resolver = resolverFor(async () => {
      if (++calls === 1) {
        await gate.gate;
        return firstReply();
      }
      return json({}, 403);
    });
    const five = Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        resolver.authorizeRepositories!(actor, creds, [{ ...repository, dir: `d-${i}` }]),
      ),
    );
    gate.release();
    const results = await five;
    expect(calls).toBe(5);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    for (const waiter of results.slice(1)) expect(waiter).toMatchObject({ status: "rejected", reason: noCreds });
  }
});

test.each([
  ["connected", "metadata"],
  ["connected", "ref"],
  ["anonymous", "metadata"],
] as const)("an empty GitHub API quota is not proof of access (%s, %s)", async (caller, phase) => {
  // Blocking connected callers here would stop every launch while GitHub's API quota is spent.
  // Their caller-credential Git fetch is the access proof, and a refusal there terminates the sandbox.
  const quotaEmpty = () => Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
  const resolver = launchCredentials({} as CredentialReader, undefined, {
    store: {} as GitHubConnectionStore,
    app: null,
    fetch: (async (input: string | URL | Request) => {
      const isRef = String(input).includes("/git/ref/");
      if ((phase === "ref") === isRef) return quotaEmpty();
      return Response.json({ private: true });
    }) as typeof fetch,
  });
  const result = resolver.authorizeRepositories!(actor, caller === "connected" ? connected : anonymous, [repository]);
  if (caller === "connected") await result;
  else
    await expect(result).rejects.toMatchObject({
      code: "no_credentials",
      message: expect.stringContaining("could not be verified as public"),
    });
});

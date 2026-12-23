import { describe, expect, test } from "bun:test";
import { captureGitHubAuditLogs } from "../../../scripts/test-support/github-audit.ts";
import {
  decryptSecret,
  EncryptionKeyError,
  encryptSecret,
  exchangeGitHubCode,
  fetchGitHubInstallations,
  GITHUB_NOT_CONNECTED,
  type GitHubApp,
  GitHubAuthError,
  type GitHubConnectionStore,
  type GitHubInstallation,
  type GitHubResolveDeps,
  githubAppFromEnv,
  gitIdentity,
  redact,
  resolveGitHubAccess,
  type StoredGitHubConnection,
} from "../src/index.ts";
import { fetchGitHubInstallationRepositories, isGitHubSlug } from "../src/server.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const USER = "22222222-2222-4222-8222-222222222222";
const APP: GitHubApp = { clientId: "Iv1.test", clientSecret: "client-secret-value" };
const REFRESH_1 = `ghr_${"refresh_one_aaaaaaaaaaaaaaaaaaaa"}`;
const REFRESH_2 = `ghr_${"refresh_two_bbbbbbbbbbbbbbbbbbbb"}`;
const REFRESH_3 = `ghr_${"refresh_three_cccccccccccccccccc"}`;
const ACCESS_1 = `ghu_${"access_one_aaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`;
const ACCESS_2 = `ghu_${"access_two_bbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`;
const NOW = new Date("2026-11-08T12:00:00.000Z");

const auditEvents = captureGitHubAuditLogs();

describe("GitHub access at launch", () => {
  test("refreshes the user token, stores the rotated refresh token and returns the person's git identity", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({
      access_token: ACCESS_1,
      refresh_token: REFRESH_2,
      expires_in: 28_800,
      refresh_token_expires_in: 15_811_200,
    });

    const access = await resolveGitHubAccess({ ...world.deps, caller: "launch" }, USER);
    expect(auditEvents).toEqual([
      {
        event: "github_token_refresh_started",
        caller: "launch",
        ownerId: USER,
        reason: "cache_missing",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: null,
      },
      {
        event: "github_token_rotated",
        caller: "launch",
        ownerId: USER,
        reason: "cache_missing",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: null,
        accessExpiresAt: "2026-11-08T20:00:00.000Z",
        observedRemainingLifetimeMs: 28_800_000,
      },
    ]);

    expect(access).toEqual({
      status: "connected",
      token: ACCESS_1,
      expiresAt: new Date(NOW.getTime() + 28_800_000),
      identity: { login: "octocat", id: 583231, name: "The Octocat", email: "583231+octocat@users.noreply.github.com" },
    });
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
    expect(world.github.tokenRequests[0]).toMatchObject({ client_id: APP.clientId, grant_type: "refresh_token" });
    expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_1}`]);
    const row = world.rows.get(USER);
    expect(await decryptSecret(new Uint8Array(row?.refreshTokenEnc ?? []), KEY)).toBe(REFRESH_2);
    expect(row?.refreshExpiresAt?.toISOString()).toBe("2027-05-10T12:00:00.000Z");
    expect(JSON.stringify([...world.rows.values()])).not.toContain(ACCESS_1);
  });

  test("the profile on file follows the account GitHub reports", async () => {
    const world = await setup({ refresh: REFRESH_1, login: "old-name", githubId: 583231 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });

    await resolveGitHubAccess(world.deps, USER);

    expect(world.rows.get(USER)).toMatchObject({ login: "octocat", name: "The Octocat" });
  });

  test("never rebinds a stored connection to a different GitHub account", async () => {
    const world = await setup({ refresh: REFRESH_1, githubId: 12345 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });

    const access = await resolveGitHubAccess(world.deps, USER);

    expect(access).toMatchObject({ status: "unavailable" });
    expect(world.rows.get(USER)?.githubId).toBe(12345);
    expect(JSON.stringify(access)).not.toContain(ACCESS_1);
    // Rotation was persisted before validation; a rejected identity must not replay the old refresh token.
    expect(await decryptSecret(new Uint8Array(world.rows.get(USER)?.refreshTokenEnc ?? []), KEY)).toBe(REFRESH_2);
  });

  test("checks cache expiry after acquiring the owner refresh lock", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 7200 });
    await resolveGitHubAccess(world.deps, USER);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = world.store.withGitHubConnectionRefresh(USER, async () => {
      enter();
      await gate;
    });
    await entered;
    let now = NOW;
    world.deps.now = () => now;
    const pending = resolveGitHubAccess(world.deps, USER);
    now = new Date(NOW.getTime() + 7201_000);
    world.github.refreshes.push({ access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 28_800 });
    release();
    await held;

    expect(await pending).toMatchObject({ status: "connected", token: ACCESS_2 });
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1, REFRESH_2]);
  });

  test("no connection is a skip with a clear message, and GitHub is never called", async () => {
    const world = await setup({});
    expect(await resolveGitHubAccess(world.deps, USER)).toEqual({
      status: "not_connected",
      message: GITHUB_NOT_CONNECTED,
    });
    expect(world.github.tokenRequests).toEqual([]);
  });

  test("a connection already marked revoked is not refreshed", async () => {
    const world = await setup({ refresh: REFRESH_1, revoked: true });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "revoked" });
    expect(world.github.tokenRequests).toEqual([]);
  });

  test("a refresh token GitHub refuses marks the connection revoked", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({
      error: "bad_refresh_token",
      error_description: "The refresh token passed is incorrect or expired.",
    });

    const access = await resolveGitHubAccess(world.deps, USER);

    expect(access).toMatchObject({ status: "revoked" });
    expect(world.rows.get(USER)?.revokedAt).toEqual(NOW);
    expect(auditEvents.at(-1)).toEqual({
      event: "github_connection_revoked",
      caller: "unspecified",
      ownerId: USER,
      reason: "bad_refresh_token",
    });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "revoked" });
    expect(world.github.tokenRequests).toHaveLength(1);
  });

  test("twelve concurrent and sequential launches retain access until a genuine rotation", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    let current = "";
    let refreshCount = 0;
    const upstream = world.deps.fetch!;
    // GitHub documents that refresh invalidates BOTH the old access and refresh token.
    world.deps.fetch = (async (input, init) => {
      if (String(input).includes("/login/oauth/access_token")) {
        if (current) world.github.invalidAccess.add(current);
        refreshCount++;
        current = refreshCount === 1 ? ACCESS_1 : ACCESS_2;
        world.github.refreshes.push({
          access_token: current,
          refresh_token: refreshCount === 1 ? REFRESH_2 : REFRESH_3,
          expires_in: 28_800,
        });
      }
      return upstream(input, init);
    }) as typeof fetch;
    const tokens: string[] = [];
    const retain = (access: Awaited<ReturnType<typeof resolveGitHubAccess>>) => {
      expect(access.status).toBe("connected");
      if (access.status === "connected") tokens.push(access.token);
    };
    for (const access of await Promise.all(Array.from({ length: 12 }, () => resolveGitHubAccess(world.deps, USER))))
      retain(access);
    for (let i = 0; i < 12; i++) retain(await resolveGitHubAccess(world.deps, USER));
    for (const token of tokens)
      expect(
        (
          await upstream("https://api.github.com/user", {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(200);
    expect(refreshCount).toBe(1);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);

    // Incident #879: a launch six minutes before owner expiry used to inherit the old token.
    world.deps.now = () => new Date(NOW.getTime() + (7 * 60 + 54) * 60 * 1000);
    const renewed = await resolveGitHubAccess(world.deps, USER);
    expect(renewed).toMatchObject({ status: "connected", token: ACCESS_2 });
    expect(
      (
        await upstream("https://api.github.com/user", {
          headers: { authorization: `Bearer ${tokens[0]}` },
        })
      ).status,
    ).toBe(401);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1, REFRESH_2]);
  });

  test("a freshly issued token without the safe launch lifetime is reported unavailable, never handed out", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 1800 });
    const access = await resolveGitHubAccess(world.deps, USER);
    expect(access).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(access)).not.toContain(ACCESS_1);
    expect(await decryptSecret(new Uint8Array(world.rows.get(USER)?.refreshTokenEnc ?? []), KEY)).toBe(REFRESH_2);
    expect(world.github.userAuthorizations).toEqual([]);
  });

  test("uses a sealed cached access token until its expiry margin, then refreshes", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 7200 });
    await resolveGitHubAccess(world.deps, USER);
    await resolveGitHubAccess(world.deps, USER);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
    world.deps.now = () => new Date(NOW.getTime() + 66 * 60 * 1000);
    world.github.refreshes.push({ access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 28_800 });
    auditEvents.length = 0;
    await resolveGitHubAccess({ ...world.deps, caller: "launch" }, USER);
    expect(auditEvents).toEqual([
      {
        event: "github_token_refresh_started",
        caller: "launch",
        ownerId: USER,
        reason: "insufficient_lifetime",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: 54 * 60_000,
      },
      {
        event: "github_token_rotated",
        caller: "launch",
        ownerId: USER,
        reason: "insufficient_lifetime",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: 54 * 60_000,
        accessExpiresAt: "2026-11-08T21:06:00.000Z",
        observedRemainingLifetimeMs: 28_800_000,
      },
    ]);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1, REFRESH_2]);
  });

  test("an explicitly rejected cached access token renews once for concurrent callers without replaying the old refresh", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });
    await resolveGitHubAccess(world.deps, USER);
    world.github.invalidAccess.add(ACCESS_1);
    world.github.refreshes.push({ access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 28_800 });

    auditEvents.length = 0;
    // GitHub rejected the token elsewhere, so the remembered identity must not answer.
    const deps = { ...world.deps, caller: "launch" as const, revalidate: true };
    const results = await Promise.all([resolveGitHubAccess(deps, USER), resolveGitHubAccess(deps, USER)]);
    expect(auditEvents).toEqual([
      {
        event: "github_token_refresh_started",
        caller: "launch",
        ownerId: USER,
        reason: "access_rejected",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: 28_800_000,
      },
      {
        event: "github_token_rotated",
        caller: "launch",
        ownerId: USER,
        reason: "access_rejected",
        minimumLifetimeMs: 3_600_000,
        previousRemainingLifetimeMs: 28_800_000,
        accessExpiresAt: "2026-11-08T20:00:00.000Z",
        observedRemainingLifetimeMs: 28_800_000,
      },
    ]);

    for (const result of results)
      expect(result).toEqual({
        status: "connected",
        token: ACCESS_2,
        expiresAt: new Date(NOW.getTime() + 28_800_000),
        identity: gitIdentity({ id: 583231, login: "octocat", name: "The Octocat" }),
      });
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1, REFRESH_2]);
    expect(world.rows.get(USER)?.revokedAt).toBeNull();
  });

  test("cached grant validation outages ask for retry, then recover without rotation or reconnect", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });
    await resolveGitHubAccess(world.deps, USER);
    const get = world.store.getGitHubConnection.bind(world.store);
    world.store.getGitHubConnection = async () => {
      throw Error("private-database-diagnostic");
    };
    const unavailable = await resolveGitHubAccess(world.deps, USER);
    expect(unavailable.status).toBe("unavailable");
    expect(JSON.stringify(unavailable)).not.toMatch(/reconnect|decrypt|private-database-diagnostic/i);
    expect(JSON.stringify(unavailable)).toMatch(/retry|try (again|later)/i);
    world.store.getGitHubConnection = get;
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
    expect(world.rows.get(USER)?.revokedAt).toBeNull();
  });

  test("a corrupt cached token keeps its explicit repair guidance and never rotates", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });
    await resolveGitHubAccess(world.deps, USER);
    const row = world.rows.get(USER);
    if (!row) throw Error("Expected cached connection");
    world.rows.set(USER, { ...row, accessTokenEnc: new Uint8Array([1]) });
    const unavailable = await resolveGitHubAccess(world.deps, USER);
    expect(unavailable.status).toBe("unavailable");
    expect(JSON.stringify(unavailable)).toMatch(/decrypt.*reconnect/i);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
    expect(world.rows.get(USER)?.revokedAt).toBeNull();
  });

  test("a GitHub outage skips GitHub without revoking or rotating anything", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push("down");
    const before = world.rows.get(USER)?.refreshTokenEnc;

    const access = await resolveGitHubAccess(world.deps, USER);

    expect(access).toMatchObject({ status: "unavailable" });
    expect(world.rows.get(USER)?.revokedAt).toBeNull();
    expect(world.rows.get(USER)?.refreshTokenEnc).toBe(before);
  });

  test("an uncertain refresh is never replayed with the same consumed refresh material", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push("down", { access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 28_800 });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "unavailable" });
    const retry = await resolveGitHubAccess(world.deps, USER);
    expect(retry.status).toBe("unavailable");
    expect((retry as { message: string }).message).toContain("Retry shortly");
    expect((retry as { message: string }).message).toContain(
      "if this persists, reconnect GitHub in the dashboard under Settings",
    );
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
  });

  test("a fence loser re-reads a concurrent rotation once and asks for retry, never reconnect or replay", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    const nextRefresh = await encryptSecret(REFRESH_2, KEY);
    const store = world.deps.store;
    let reads = 0;
    const get = store.getGitHubConnection.bind(store);
    store.getGitHubConnection = async (userId) => {
      reads++;
      return get(userId);
    };
    store.consumeGitHubRefresh = async () => {
      const row = world.rows.get(USER);
      if (!row) throw new Error("Expected linked connection");
      world.rows.set(USER, { ...row, refreshTokenEnc: nextRefresh });
      return false;
    };
    const access = await resolveGitHubAccess(world.deps, USER);
    expect(access.status).toBe("unavailable");
    expect((access as { message: string }).message).toContain("Retry shortly");
    expect((access as { message: string }).message.toLowerCase()).not.toContain("reconnect");
    expect(reads).toBe(1);
    expect(world.github.refreshTokensSent).toEqual([]);
  });

  for (const state of [
    "valid",
    "expired",
    "revoked",
    "different_account",
    "changed_again",
    "corrupt",
    "rejected",
    "outage",
  ] as const) {
    test(`runtime refresh contention validates the published successor without another refresh (${state})`, async () => {
      const world = await setup({ refresh: REFRESH_1 });
      const original = world.rows.get(USER)!;
      const successor = {
        ...original,
        refreshTokenEnc: await encryptSecret(REFRESH_2, KEY),
        accessTokenEnc: state === "corrupt" ? new Uint8Array([0]) : await encryptSecret(ACCESS_2, KEY),
        accessExpiresAt: new Date(NOW.getTime() + (state === "expired" ? 0 : 7_200_000)),
        revokedAt: state === "revoked" ? NOW : null,
        githubId: state === "different_account" ? 999 : original.githubId,
      };
      world.store.consumeGitHubRefresh = async () => {
        world.rows.set(USER, successor);
        return false;
      };
      const get = world.store.getGitHubConnection.bind(world.store);
      let reads = 0;
      world.store.getGitHubConnection = async (userId) => {
        reads++;
        if (state === "changed_again" && reads > 1)
          world.rows.set(USER, { ...successor, refreshTokenEnc: await encryptSecret(REFRESH_3, KEY) });
        return get(userId);
      };
      if (state === "rejected") world.github.userStatus = 401;
      if (state === "outage") world.github.userStatus = 503;
      const access = await resolveGitHubAccess(
        { ...world.deps, caller: "managed_runtime", minimumLifetimeMs: 300_000 },
        USER,
      );
      if (state === "valid") {
        expect(access).toMatchObject({ status: "connected", token: ACCESS_2, identity: { id: 583231 } });
        expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_2}`]);
      } else {
        expect(access.status).toBe("unavailable");
        expect(JSON.stringify(access)).not.toContain(ACCESS_2);
      }
      expect(world.github.refreshTokensSent).toEqual([]);
      expect(world.rows.get(USER)?.revokedAt).toBe(successor.revokedAt);
    });
  }

  test("an App without expiring tokens, or without server credentials, is reported and not used", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1 });
    const never = await resolveGitHubAccess(world.deps, USER);
    expect(never).toMatchObject({ status: "unavailable" });
    expect((never as { message: string }).message).toContain("Expire user authorization tokens");

    const missing = await resolveGitHubAccess({ ...world.deps, app: null }, USER);
    expect(missing).toMatchObject({ status: "unavailable" });
    expect((missing as { message: string }).message).toContain("GITHUB_APP_CLIENT_ID");
  });

  test("a token GitHub cannot tie to an account is not handed out", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });
    world.github.userStatus = 401;

    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "unavailable" });
    // The rotated refresh token is already stored: the connection survives.
    expect(await decryptSecret(new Uint8Array(world.rows.get(USER)?.refreshTokenEnc ?? []), KEY)).toBe(REFRESH_2);
  });

  test("a bad encryption key fails loudly instead of skipping", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    await expect(resolveGitHubAccess({ ...world.deps, encryptionKey: undefined }, USER)).rejects.toBeInstanceOf(
      EncryptionKeyError,
    );
    expect(world.github.tokenRequests).toEqual([]);
  });

  test("the authorization code is traded with the redirect URL it was issued for", async () => {
    const world = await setup({});
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 28_800 });
    const tokens = await exchangeGitHubCode(
      APP,
      { code: "code-1", redirectUri: "https://armada.thevibecompany.co/github/callback" },
      { fetch: world.github.fetch, now: () => NOW },
    );
    expect(world.github.tokenRequests[0]).toEqual({
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      code: "code-1",
      redirect_uri: "https://armada.thevibecompany.co/github/callback",
    });
    expect(tokens.accessExpiresAt.toISOString()).toBe("2026-11-08T20:00:00.000Z");
    expect(tokens.refreshExpiresAt).toBeNull();
  });

  test("a refused token keeps GitHub's error code and description, never the secret or a token", async () => {
    const world = await setup({});
    const secretInText = `client secret ${APP.clientSecret} and ${ACCESS_1}`;
    world.github.refreshes.push({
      error: "incorrect_client_credentials",
      error_description: secretInText,
      access_token: ACCESS_1,
    });
    const error = await exchangeGitHubCode(
      APP,
      { code: "code-1", redirectUri: "https://armada.test/cb" },
      {
        fetch: world.github.fetch,
      },
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GitHubAuthError);
    if (!(error instanceof GitHubAuthError)) return;
    expect(error.code).toBe("misconfigured");
    expect(error.oauthError).toBe("incorrect_client_credentials");
    expect(error.oauthErrorDescription).toBe("client secret *** and ***");
    expect(error.oauthErrorDescription).not.toContain(APP.clientSecret);
    expect(error.oauthErrorDescription).not.toContain(ACCESS_1);
    expect(error.message).not.toContain(APP.clientSecret);
  });

  test("the App comes from two environment variables", () => {
    expect(githubAppFromEnv({ GITHUB_APP_CLIENT_ID: " id ", GITHUB_APP_CLIENT_SECRET: "secret" })).toEqual({
      clientId: "id",
      clientSecret: "secret",
    });
    expect(githubAppFromEnv({ GITHUB_APP_CLIENT_ID: "id" })).toBeNull();
  });

  test("GitHub tokens are masked in any output, known or not", () => {
    const text = `GH_TOKEN=${ACCESS_1} and ${REFRESH_1} and github_pat_${"11" + "A".repeat(20)}_${"b".repeat(12)}`;
    expect(redact(text, [])).toBe("GH_TOKEN=*** and *** and ***");
  });
});

describe("GitHub identity checks under a shared API quota", () => {
  const connected = async (world: Awaited<ReturnType<typeof setup>>) => {
    world.github.refreshes.push({ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 28_800 });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    world.github.userAuthorizations.length = 0;
  };
  const at = (world: Awaited<ReturnType<typeof setup>>, minutes: number) => {
    world.deps.now = () => new Date(NOW.getTime() + minutes * 60_000);
  };

  test("handoffs within ten minutes ask GitHub once, then verify again", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    await connected(world);
    at(world, 9);
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    expect(world.github.userAuthorizations).toEqual([]);
    at(world, 10);
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_1}`]);
    expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
  });

  test("a rotated or reconnected connection is verified again, and a revoked one is refused", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    await connected(world);
    const row = world.rows.get(USER);
    if (!row) throw Error("Expected connection");
    world.rows.set(USER, { ...row, refreshTokenEnc: await encryptSecret(REFRESH_3, KEY) });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_1 });
    expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_1}`]);
    world.rows.set(USER, { ...(world.rows.get(USER) as StoredGitHubConnection), revokedAt: NOW });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "revoked" });
    expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_1}`]);
  });

  test("a different linked account is refused despite a remembered identity", async () => {
    const world = await setup({ refresh: REFRESH_1 });
    await connected(world);
    world.rows.set(USER, { ...(world.rows.get(USER) as StoredGitHubConnection), githubId: 12345 });
    expect(await resolveGitHubAccess(world.deps, USER)).toMatchObject({ status: "unavailable" });
    expect(world.github.userAuthorizations).toEqual([`Bearer ${ACCESS_1}`]);
  });

  test("a spent quota keeps the stored identity connected and logs it, without remembering it", async () => {
    for (const [status, headers] of [
      [403, { "x-ratelimit-remaining": "0" }],
      [403, { "retry-after": "60" }],
      [429, {}],
    ] as const) {
      const world = await setup({ refresh: REFRESH_1 });
      await connected(world);
      world.rows.set(USER, { ...(world.rows.get(USER) as StoredGitHubConnection), login: "stored-login", name: null });
      at(world, 11);
      world.github.userStatus = status;
      world.github.userHeaders = headers;
      auditEvents.length = 0;
      const deps = { ...world.deps, caller: "managed_runtime" as const };
      expect(await resolveGitHubAccess(deps, USER)).toEqual({
        status: "connected",
        token: ACCESS_1,
        expiresAt: new Date(NOW.getTime() + 28_800_000),
        identity: gitIdentity({ id: 583231, login: "stored-login", name: null }),
      });
      expect(auditEvents).toEqual([
        { event: "github_connection_identity_rate_limited", caller: "managed_runtime", ownerId: USER, status },
      ]);
      expect(JSON.stringify(auditEvents)).not.toContain(ACCESS_1);
      await resolveGitHubAccess(deps, USER);
      expect(world.github.userAuthorizations).toHaveLength(2);
      expect(world.github.refreshTokensSent).toEqual([REFRESH_1]);
    }
  });

  test("a 403 without quota signs and a 401 keep refusing", async () => {
    const forbidden = await setup({ refresh: REFRESH_1 });
    await connected(forbidden);
    at(forbidden, 11);
    forbidden.github.userStatus = 403;
    expect(await resolveGitHubAccess(forbidden.deps, USER)).toMatchObject({ status: "unavailable" });
    expect(forbidden.github.refreshTokensSent).toEqual([REFRESH_1]);

    const rejected = await setup({ refresh: REFRESH_1 });
    await connected(rejected);
    at(rejected, 11);
    rejected.github.invalidAccess.add(ACCESS_1);
    rejected.github.refreshes.push({ access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 28_800 });
    expect(await resolveGitHubAccess(rejected.deps, USER)).toMatchObject({ status: "connected", token: ACCESS_2 });
    expect(rejected.github.refreshTokensSent).toEqual([REFRESH_1, REFRESH_2]);
  });
});

describe("installations visible to a user token", () => {
  const installation = (id: number, slug: string) => ({
    id,
    app_id: slug === "armada-tvc" ? 4242 : 7,
    app_slug: slug,
    account: { login: id % 2 === 0 ? "acme" : "octocat", type: id % 2 === 0 ? "Organization" : "User" },
    repository_selection: id % 2 === 0 ? "selected" : "all",
    target_type: id % 2 === 0 ? "Organization" : "User",
  });

  test("lists every page and keeps only installations the response describes", async () => {
    const calls: { url: string; authorization: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, authorization: new Headers(init?.headers).get("authorization") ?? "" });
      const page = Number(new URL(url).searchParams.get("page"));
      if (page === 1) {
        return Response.json({
          installations: [
            installation(1, "armada-tvc"),
            { id: 2, app_slug: "broken" },
            ...Array.from({ length: 99 }, (_, index) => installation(index + 3, "other-app")),
          ],
        });
      }
      return Response.json({ installations: [installation(200, "armada-tvc")] });
    }) as typeof fetch;

    const list = await fetchGitHubInstallations(ACCESS_1, { fetch: fetchImpl });

    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${ACCESS_1}`, `Bearer ${ACCESS_1}`]);
    expect(calls[0]?.url).toBe("https://api.github.com/user/installations?per_page=100&page=1");
    expect(calls[1]?.url).toBe("https://api.github.com/user/installations?per_page=100&page=2");
    expect(list).toHaveLength(101);
    expect(list[0]).toEqual({
      id: 1,
      appId: 4242,
      appSlug: "armada-tvc",
      accountLogin: "octocat",
      accountType: "User",
      repositorySelection: "all",
    });
    expect(list.at(-1)?.id).toBe(200);
    expect(JSON.stringify(calls)).not.toContain(APP.clientSecret);
  });

  test("a list GitHub will not give is an outage", async () => {
    const fetchImpl = (async () =>
      Response.json({ message: "Bad credentials" }, { status: 401 })) as unknown as typeof fetch;
    await expect(fetchGitHubInstallations(ACCESS_1, { fetch: fetchImpl })).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

describe("git setup in the sandbox", () => {
  test("a name falls back to the login, and control characters never reach the shell", () => {
    expect(gitIdentity({ id: 1, login: "octocat", name: null }).name).toBe("octocat");
    expect(gitIdentity({ id: 1, login: "octocat", name: "A\nB\u0000C" }).name).toBe("A B C");
  });
});

type Reply = Record<string, unknown> | "down" | (() => Promise<Record<string, unknown>>);

async function setup(options: { refresh?: string; login?: string; githubId?: number; revoked?: boolean }) {
  const rows = new Map<string, StoredGitHubConnection>();
  if (options.refresh) {
    rows.set(USER, {
      userId: USER,
      githubId: options.githubId ?? 583231,
      login: options.login ?? "octocat",
      name: "The Octocat",
      refreshTokenEnc: await encryptSecret(options.refresh, KEY),
      refreshExpiresAt: null,
      revokedAt: options.revoked ? NOW : null,
      accessTokenEnc: null,
      accessExpiresAt: null,
    });
  }
  let refreshTail = Promise.resolve();
  const consumed = new Set<string>();
  const store: GitHubConnectionStore = {
    async consumeGitHubRefresh(userId, expected) {
      const key = `${userId}:${Buffer.from(expected).toString("hex")}`;
      if (consumed.has(key)) return false;
      consumed.add(key);
      return true;
    },
    async getGitHubConnection(userId) {
      return rows.get(userId) ?? null;
    },
    async withGitHubConnectionRefresh(userId, work) {
      const previous = refreshTail;
      let release!: () => void;
      refreshTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await work(store, rows.get(userId) ?? null);
      } finally {
        release();
      }
    },
    async rotateGitHubToken(userId, expected, next) {
      const row = rows.get(userId);
      if (!row || row.revokedAt || !equal(row.refreshTokenEnc, expected)) return false;
      rows.set(userId, { ...row, ...next });
      return true;
    },
    async markGitHubRevoked(userId, expected) {
      const row = rows.get(userId);
      if (!row || row.revokedAt || !equal(row.refreshTokenEnc, expected)) return false;
      rows.set(userId, { ...row, revokedAt: NOW });
      return true;
    },
    async updateGitHubProfile(userId, profile) {
      const row = rows.get(userId);
      if (row) rows.set(userId, { ...row, githubId: profile.id, login: profile.login, name: profile.name });
    },
  };

  const github = {
    refreshes: [] as Reply[],
    tokenRequests: [] as Record<string, string>[],
    refreshTokensSent: [] as string[],
    userAuthorizations: [] as string[],
    userStatus: 200,
    userHeaders: {} as Record<string, string>,
    invalidAccess: new Set<string>(),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        github.tokenRequests.push(body);
        if (body.refresh_token) {
          github.refreshTokensSent.push(body.refresh_token);
        }
        const reply = github.refreshes.shift();
        if (reply === undefined || reply === "down") throw new TypeError("connect ECONNREFUSED");
        return Response.json(typeof reply === "function" ? await reply() : reply);
      }
      if (url.href === "https://api.github.com/user") {
        github.userAuthorizations.push(new Headers(init?.headers).get("authorization") ?? "");
        const rejected = github.invalidAccess.has(
          (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, ""),
        );
        if (github.userStatus !== 200 || rejected)
          return Response.json(
            { message: "Bad credentials" },
            { status: rejected ? 401 : github.userStatus, headers: rejected ? {} : github.userHeaders },
          );
        return Response.json({ id: 583231, login: "octocat", name: "The Octocat" });
      }
      throw new Error(`unexpected request to ${url.href}`);
    }) as typeof fetch,
  };

  const deps: GitHubResolveDeps = {
    store,
    encryptionKey: KEY,
    app: APP,
    fetch: github.fetch,
    now: () => NOW,
    minimumLifetimeMs: 60 * 60 * 1000,
  };
  return { rows, store, github, deps };
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

test("accepts EMU underscore slugs and aggregates paginated all/selected installation repos", async () => {
  expect(isGitHubSlug("alice_acme")).toBe(true);
  for (const bad of ["", "a/b", "a.b", "a b", "a".repeat(101)]) expect(isGitHubSlug(bad)).toBe(false);
  const a: GitHubInstallation = {
    id: 101,
    appId: 4242,
    appSlug: "armada_tvc",
    accountLogin: "acme_emu",
    accountType: "Organization",
    repositorySelection: "all",
  };
  const b: GitHubInstallation = { ...a, id: 202, accountLogin: "beta-org", repositorySelection: "selected" };
  const mk = (id: number, login: string, name: string, p = true, branch = "main") => ({
    id,
    name,
    private: p,
    default_branch: branch,
    owner: { login },
  });
  const urls: string[] = [];
  const api = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.includes("/user/installations?"))
      return Response.json({
        installations: [a, a, b].map((i) => ({
          id: i.id,
          app_id: i.appId,
          app_slug: i.appSlug,
          account: { login: i.accountLogin, type: i.accountType },
          repository_selection: i.repositorySelection,
        })),
      });
    if (url.endsWith("/101/repositories?per_page=100&page=1"))
      return Response.json({
        repositories: [
          mk(1, "acme_emu", "web"),
          ...Array.from({ length: 99 }, (_, i) => mk(1000 + i, "acme_emu", `s-${i}`)),
        ],
      });
    if (url.endsWith("/101/repositories?per_page=100&page=2"))
      return Response.json({ repositories: [mk(2, "acme_emu", "api"), mk(1, "acme_emu", "web")] });
    if (url.endsWith("/202/repositories?per_page=100&page=1"))
      return Response.json({
        repositories: [
          mk(3, "beta-org", "alpha", false),
          mk(5, "beta-org", "long-br", false, "b".repeat(256)),
          { id: 4, name: "x", disabled: true },
        ],
      });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const run = (o: Parameters<typeof fetchGitHubInstallationRepositories>[1]) =>
    fetchGitHubInstallationRepositories(ACCESS_1, o);

  const all = await run({ fetch: api, appId: 4242 });
  expect([all.truncated, all.installations.length, all.repositories.length]).toEqual([false, 2, 102]);
  expect([all.repositories[0]?.fullName, all.repositories.at(-1)?.fullName]).toEqual([
    "acme_emu/api",
    "beta-org/alpha",
  ]);
  expect(all.repositories.at(-1)).toMatchObject({
    installationId: 202,
    repositorySelection: "selected",
    private: false,
  });

  urls.length = 0;
  const f = await run({ installations: [a, b], account: "BETA-ORG", query: "alp", fetch: api });
  expect(urls).toEqual(["https://api.github.com/user/installations/202/repositories?per_page=100&page=1"]);
  expect(f.repositories.map((r) => r.fullName)).toEqual(["beta-org/alpha"]);
  const c = await run({ installations: [a, a], maxPagesPerInstallation: 0, limit: 0, fetch: api });
  expect([c.truncated, c.installations.length, c.repositories.length]).toEqual([true, 1, 1]);
  expect((await run({ installations: [] })).repositories).toEqual([]);
  const bad = (async () => Response.json({ message: "boom" }, { status: 502 })) as unknown as typeof fetch;
  await expect(run({ installations: [a], fetch: bad })).rejects.toMatchObject({ code: "unavailable" });
});

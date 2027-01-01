import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { type AgentEvent, buildEventPage, dedupeEvents } from "@armada/core";
import { MAX_LOG_PAGES } from "@armada/core/contract";
import { createClient } from "@supabase/supabase-js";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, Suspense } from "react";
import { renderToString } from "react-dom/server";
import HarnessPage from "@/app/(app)/harness/page";
import SandboxPage from "@/app/(app)/sandboxes/[id]/page";
import SettingsPage from "@/app/(app)/settings/page";
import { disconnectGitHub } from "@/app/actions/github";
import {
  deleteSandbox,
  execSandbox,
  interruptSandbox,
  mintRelayTicket,
  sendToSandbox,
  steerSandbox,
  stopSandbox,
} from "@/app/actions/sandboxes";
import { readTemplateUsage } from "@/app/actions/template-usage";
import { GET as getSandboxEvents } from "@/app/api/sandboxes/[id]/events/route";
import { SandboxAttention } from "@/components/sandbox-attention";
import { clearChatCache, setChatCache, trackChatDraftSubmission } from "@/lib/chat-cache";
import { isDefiniteComposerRefusal, SEND_KEY_FIELD, UNCONFIRMED_ACTION } from "@/lib/composer";
import { type ModelAccount, parseAccount } from "@/lib/model-accounts";
import type { Database } from "@/lib/supabase/types";
import type { TemplateDefinition } from "@/lib/templates";
import { listBoundGoldenLabels } from "./goldens";
import { listSelectedAccounts, readConnectionTestChoices } from "./model-accounts";
import { readSandboxConversation } from "./sandbox-conversation";
import { getSandboxMetadata, listSandboxEnrichment } from "./sandboxes";
import { listSelectedTemplates } from "./templates";

const viewer = { id: "owner", email: "owner@example.test", token: "viewer" };
let activeViewer: typeof viewer | null = viewer;
const selected = { org: { id: "00000000-0000-4000-8000-000000000010", name: "Org" }, role: "admin" };
let activeSelected = selected;
const noop = () => {};
const testRouter = Object.assign(
  { bfcacheId: "" },
  Object.fromEntries("back,forward,refresh,push,replace,prefetch".split(",").map((k) => [k, noop])),
) as unknown as AppRouterInstance;
const origin = "https://dashboard.test";
const timestamp = "2026-11-01T00:00:00Z";
const firstId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const requestId = "00000000-0000-4000-8000-000000000003";
const account = {
  id: firstId,
  name: "API account",
  scope: "user",
  kind: "openai",
  status: "active",
  version: 2,
  expiresAt: null,
  updatedAt: timestamp,
};
const revalidatedPaths: string[] = [];

const actualViewer = await import("./viewer");
const realListMemberships = actualViewer.listMemberships;
const realMemberDirectory = actualViewer.memberDirectory;
const realDisplayUser = actualViewer.displayUser;

mock.module("next/cache", () => ({
  revalidatePath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));
mock.module("./viewer", () => ({
  readViewer: async () => activeViewer,
  requireViewer: async () => viewer,
  listMemberships: async () => [selected],
  memberDirectory: realMemberDirectory,
  displayUser: realDisplayUser,
}));
mock.module("./selected-org", () => ({ selectedOrganization: async () => activeSelected }));
mock.module("@/lib/env", () => ({ mcpUrl: () => origin }));
mock.module("@/lib/supabase/server", () => ({
  createClient: async () =>
    createClient<Database>(origin, "anon", {
      accessToken: async () => viewer.token,
      global: { fetch },
    }),
}));

function recordFetch(reply: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const fetchResponse = async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    reply(new URL(input instanceof Request ? input.url : String(input)), init);
  const fetchFixture = Object.assign(fetchResponse, { preconnect: fetch.preconnect });
  // oxlint-disable-next-line landmines-testing/no-test-doubles -- Feed both real clients HTTP responses and hold the credential response without sockets or timers.
  return spyOn(globalThis, "fetch").mockImplementation(fetchFixture);
}

function sandboxRow(overrides: Record<string, unknown> = {}) {
  return {
    id: firstId,
    owner_id: viewer.id,
    org_id: selected.org.id,
    provider: "modal",
    boat_runtime: false,
    runtime_transport: null,
    golden_id: secondId,
    credential_id: null,
    conversation_ids: [],
    harness: "codex",
    status: "ready",
    status_reason: null,
    expires_at: null,
    usage_turns: null,
    created_at: timestamp,
    ...overrides,
  };
}

afterEach(() => {
  activeViewer = viewer;
  activeSelected = selected;
  revalidatedPaths.length = 0;
  clearChatCache();
  mock.restore();
});

test("settings returns saved GitHub state and scoped personal keys before live reconciliation", async () => {
  const live = Promise.withResolvers<Response>();
  const credentialQueries: URLSearchParams[] = [];
  recordFetch((url) => {
    if (url.pathname === "/api/v1/github/status") return live.promise;
    if (url.pathname === "/rest/v1/github_connections") return Response.json([{ login: "octocat", revoked_at: null }]);
    if (url.pathname === "/rest/v1/credentials") {
      credentialQueries.push(url.searchParams);
      return Response.json([]);
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const page = await SettingsPage({ searchParams: Promise.resolve({}) });
  const [header, github, personalKeys] = page.props.children;
  expect(header.props.title).toBe("Your connections");
  expect(github.type).toBe(Suspense);
  expect(github.props.fallback.props.reconciling).toBe(true);
  expect(github.props.fallback.props.connection.login).toBe("octocat");
  expect(personalKeys.props.owner).toBe(viewer.id);
  const reconcile = github.props.children;
  live.resolve(Response.json({ connection: { status: "needs_reconnect" } }));
  expect((await reconcile.type(reconcile.props)).props.liveStatus.status).toBe("needs_reconnect");
  expect(credentialQueries).toHaveLength(1);
  expect(credentialQueries[0]?.get("scope")).toBe("eq.user");
  expect(credentialQueries[0]?.get("owner_id")).toBe(`eq.${viewer.id}`);
});

test("harness starts account and borrow reads together and skips sandbox choices during SSR", async () => {
  const listed = Promise.withResolvers<Response>();
  const related = Promise.withResolvers<void>();
  let relatedStarted = 0;
  const requests = recordFetch((url) => {
    if (url.pathname === "/api/v1/creds/list") return listed.promise;
    if (url.pathname === "/api/v1/creds/accounts/models") return Response.json({ accounts: [] });
    if (url.pathname.endsWith("/team-list") || url.pathname.endsWith("/borrows/list")) {
      if (++relatedStarted === 2) related.resolve();
      return Response.json({});
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const page = HarnessPage({});
  await related.promise;
  listed.resolve(Response.json({ user: [account], orgs: [] }));
  const section = (await page).props.children[1].props.children;
  expect((await section.type(section.props)).props.accounts).toHaveLength(1);
  expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).not.toContain("/rest/v1/sandboxes");
});

test("snapshot capacity enrichment only reads selected-org bindings missing from the active inventory", async () => {
  const retired = {
    id: secondId,
    name: "Retired snapshot",
    removed_at: timestamp,
    visibility: "org",
    provider: "modal",
  } as const;
  const queries: URLSearchParams[] = [];
  recordFetch((url) => {
    expect(url.pathname).toBe("/rest/v1/goldens");
    queries.push(url.searchParams);
    return Response.json([retired]);
  });
  const client = createClient<Database>(origin, "anon", {
    accessToken: async () => viewer.token,
    global: { fetch },
  });

  expect(await listBoundGoldenLabels(client, [])).toEqual([]);
  expect(await listBoundGoldenLabels(client, [secondId, secondId])).toEqual([retired]);
  expect(queries).toHaveLength(1);
  expect(queries[0]?.get("org_id")).toBe(`eq.${selected.org.id}`);
  expect(queries[0]?.get("id")).toBe(`in.(${secondId})`);
});

test("template usage rejects stale organization and invalid filters before making template requests", async () => {
  const requests = recordFetch((url, init) => {
    expect(url.pathname).toBe("/api/v1/templates/list");
    expect(JSON.parse(String(init?.body))).toEqual({ org: selected.org.id });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${viewer.token}`);
    return Response.json({ items: [] });
  });

  expect(await readTemplateUsage("previous-org", "skills")).toBeNull();
  expect(await readTemplateUsage(selected.org.id, "connection", "invalid")).toBeNull();
  expect(requests).not.toHaveBeenCalled();
  expect(await readTemplateUsage(selected.org.id, "skills")).toEqual({ partial: false, matches: [] });
  expect(requests).toHaveBeenCalledTimes(1);
});

test("template lists use embedded definitions with one viewer-authenticated request", async () => {
  const header = {
    id: firstId,
    orgId: selected.org.id,
    ownerId: secondId,
    scope: "org",
    name: "Nightly",
    currentRevision: 3,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const definition = {
    provider: "modal",
    goldenId: secondId,
    harness: "codex",
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    connections: [],
    variables: [],
    skills: [],
  } satisfies TemplateDefinition;
  const requests = recordFetch((url, init) => {
    expect(url.pathname).toBe("/api/v1/templates/list");
    expect(JSON.parse(String(init?.body))).toEqual({ org: selected.org.id });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${viewer.token}`);
    return Response.json({
      items: [
        { ...header, currentDefinition: { ...definition, goldenBinding: { internal: "excluded" } } },
        { ...header, id: secondId, currentDefinition: { provider: "invalid" } },
        { ...header, orgId: requestId, currentDefinition: definition },
      ],
    });
  });

  const result = await listSelectedTemplates();
  expect(result.state === "ready" && result.items.map(({ id, revision }) => [id, revision])).toEqual([
    [firstId, { revision: 3, definition }],
    [secondId, null],
  ]);
  expect(requests).toHaveBeenCalledTimes(1);
});

test("sandbox detail metadata scopes the RPC to the selected organization and requested sandbox", async () => {
  const client = createClient<Database>(origin, "anon", {
    accessToken: async () => viewer.token,
    global: {
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          expect(url.pathname).toBe("/rest/v1/rpc/sandbox_list_metadata_scoped");
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${viewer.token}`);
          expect(JSON.parse(String(init?.body))).toEqual({
            target_org: selected.org.id,
            include_deleted: true,
            target_id: firstId,
            row_limit: 1,
          });
          return Response.json([]);
        },
        { preconnect: fetch.preconnect },
      ),
    },
  });
  expect(await getSandboxMetadata(client, firstId)).toBeNull();
});

test("connection checks batch eligible accounts and keep each account's recent current-version sandboxes", async () => {
  const first = parseAccount(account)!;
  const second: ModelAccount = { ...first, id: secondId, version: 4 };
  const row = {
    owner_id: viewer.id,
    org_id: selected.org.id,
    provider: "modal",
    boat_runtime: false,
    status: "ready",
    stop_requested_at: null,
    credential_id: first.id,
    credential_version: first.version,
    harness: "codex",
    created_at: timestamp,
  };
  const queries: URLSearchParams[] = [];
  recordFetch((url) => {
    expect(url.pathname).toBe("/rest/v1/sandboxes");
    queries.push(url.searchParams);
    return Response.json([
      { ...row, id: "stale", credential_version: 1 },
      ...Array.from({ length: 51 }, (_, index) => ({ ...row, id: `first-${index}` })),
      { ...row, id: "second", credential_id: second.id, credential_version: second.version },
    ]);
  });

  const result = await readConnectionTestChoices([first, second, { ...first, id: "revoked", status: "revoked" }]);
  expect(queries).toHaveLength(1);
  expect(queries[0]?.get("credential_id")).toBe(`in.(${firstId},${secondId})`);
  expect(queries[0]?.get("owner_id")).toBe(`eq.${viewer.id}`);
  expect(queries[0]?.get("org_id")).toBe(`eq.${selected.org.id}`);
  expect(result.state === "ready" && result.sandboxes.map(({ id }) => id)).toEqual([
    ...Array.from({ length: 50 }, (_, index) => `first-${index}`),
    "second",
  ]);
});

test("connection checks exclude accounts that reached their cap from the next page", async () => {
  const first = parseAccount(account)!;
  const second: ModelAccount = { ...first, id: secondId };
  const row = {
    owner_id: viewer.id,
    org_id: selected.org.id,
    provider: "modal",
    boat_runtime: false,
    status: "running",
    stop_requested_at: null,
    credential_id: first.id,
    credential_version: first.version,
    harness: "codex",
    created_at: timestamp,
  };
  const queries: URLSearchParams[] = [];
  recordFetch((url) => {
    queries.push(url.searchParams);
    return queries.length === 1
      ? Response.json(Array.from({ length: 500 }, (_, index) => ({ ...row, id: `first-${index}` })))
      : Response.json([{ ...row, id: "second", credential_id: second.id }]);
  });

  const result = await readConnectionTestChoices([first, second]);
  expect(queries).toHaveLength(2);
  expect(queries[1]?.get("credential_id")).toBe(`in.(${secondId})`);
  expect(queries[1]?.getAll("or")).toContain(
    `(created_at.lt.${timestamp},and(created_at.eq.${timestamp},id.gt.first-499))`,
  );
  expect(result.state === "ready" && result.sandboxes.map(({ id }) => id)).toEqual([
    ...Array.from({ length: 50 }, (_, index) => `first-${index}`),
    "second",
  ]);
});

test("account listing starts the model read while the credential response is pending", async () => {
  const listed = Promise.withResolvers<Response>();
  const listStarted = Promise.withResolvers<void>();
  const requests: string[] = [];
  recordFetch((url) => {
    requests.push(url.pathname);
    if (url.pathname === "/api/v1/creds/list") {
      listStarted.resolve();
      return listed.promise;
    }
    expect(url.pathname).toBe("/api/v1/creds/accounts/models");
    return Response.json({ connections: [{ id: firstId, models: [{ model: "example-model" }] }] });
  });

  const result = listSelectedAccounts();
  await listStarted.promise;
  const requestsBeforeListResponse = [...requests];
  listed.resolve(Response.json({ user: [account] }));

  expect(await result).toMatchObject({
    state: "ready",
    accounts: [{ id: firstId, models: [{ model: "example-model" }] }],
  });
  expect(requestsBeforeListResponse).toEqual(["/api/v1/creds/list", "/api/v1/creds/accounts/models"]);
});

function findElementsByTypeName(root: unknown, name: string) {
  const matches: Array<{ type: (props: unknown) => unknown; props: unknown; inSuspense: boolean }> = [];
  const stack: Array<{ node: unknown; inSuspense: boolean }> = [{ node: root, inSuspense: false }];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const { node, inSuspense } = entry;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push({ node: item, inSuspense });
      continue;
    }
    const record = node as { type?: unknown; props?: Record<string, unknown> };
    const nextInSuspense = inSuspense || record.type === Suspense;
    if (typeof record.type === "function" && record.type.name === name) {
      matches.push({ type: record.type as (props: unknown) => unknown, props: record.props, inSuspense });
    }
    if (record.props && typeof record.props === "object") {
      for (const value of Object.values(record.props)) stack.push({ node: value, inSuspense: nextInSuspense });
    }
  }
  return matches;
}

test.each(["starting", "running", "stopping"] as const)(
  "sandbox detail omits account choices and does not block on inspector reads while %s",
  async (status) => {
    const requests = recordFetch((url) => {
      switch (url.pathname) {
        case "/rest/v1/sandboxes":
          return Response.json([sandboxRow({ status })]);
        case "/rest/v1/rpc/sandbox_detail_status":
          return Response.json(status);
        default:
          throw new Error(`Unexpected blocking request ${url.pathname}`);
      }
    });

    const tree = await SandboxPage({ params: Promise.resolve({ id: firstId }) });
    expect(tree).toBeTruthy();
    expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/rest/v1/sandboxes",
      "/rest/v1/rpc/sandbox_detail_status",
    ]);
    expect(findElementsByTypeName(tree, "SandboxAccountChoiceSection")).toHaveLength(0);
  },
);

test("sandbox detail mounts account choices inside Suspense when ready without blocking SSR", async () => {
  const requests = recordFetch((url) => {
    switch (url.pathname) {
      case "/rest/v1/sandboxes":
        return Response.json([sandboxRow({ status: "ready" })]);
      case "/rest/v1/rpc/sandbox_detail_status":
        return Response.json("ready");
      case "/api/v1/creds/list":
        return Response.json({ user: [] });
      case "/api/v1/creds/accounts/models":
        return Response.json({ connections: [] });
      default:
        throw new Error(`Unexpected request ${url.pathname}`);
    }
  });

  const tree = await SandboxPage({ params: Promise.resolve({ id: firstId }) });
  expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/rest/v1/sandboxes",
    "/rest/v1/rpc/sandbox_detail_status",
  ]);
  const sections = findElementsByTypeName(tree, "SandboxAccountChoiceSection");
  expect(sections).toHaveLength(1);
  await sections[0]!.type(sections[0]!.props);
  expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).toContain("/api/v1/creds/list");
});

test("Docker sandbox detail streams Docker detail and launch options inside Suspense without blocking top-level SSR", async () => {
  const requests = recordFetch((url) => {
    switch (url.pathname) {
      case "/rest/v1/sandboxes":
        return Response.json([
          sandboxRow({ provider: "docker", golden_id: null, status: "ready", durable_agent_sandboxes: null }),
        ]);
      case "/rest/v1/rpc/sandbox_detail_status":
        return Response.json("ready");
      case "/api/v1/sandbox/docker-detail":
        return Response.json({
          startupFailure: null,
          repositories: [{ owner: "example", repo: "project", branch: "main" }],
        });
      case "/api/v1/launch/options":
        return Response.json({
          providers: [
            {
              id: "docker",
              enabled: true,
              launchSources: ["image"],
              harnesses: ["codex"],
              capabilities: { logs: true, followupPrompts: true, stop: true, delete: true, exec: true },
            },
          ],
        });
      default:
        throw new Error(`Unexpected request ${url.pathname}`);
    }
  });

  const tree = await SandboxPage({ params: Promise.resolve({ id: firstId }) });
  expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/rest/v1/sandboxes",
    "/rest/v1/rpc/sandbox_detail_status",
  ]);
  const docker = findElementsByTypeName(tree, "DockerSandbox");
  expect(docker).toHaveLength(1);
  const dockerTree = docker[0]!.type(docker[0]!.props);
  const sectionNames = [
    "DockerHeaderActions",
    "DockerUnavailableCard",
    "DockerCommandSection",
    "DockerConversationSection",
  ] as const;
  const sections = sectionNames.map((name) => {
    const found = findElementsByTypeName(dockerTree, name);
    expect(found).toHaveLength(1);
    expect(found[0]!.inSuspense).toBe(true);
    return found[0]!;
  });
  await Promise.all(sections.map((section) => section.type(section.props)));
  expect(requests.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/rest/v1/sandboxes",
    "/rest/v1/rpc/sandbox_detail_status",
    "/api/v1/sandbox/docker-detail",
    "/api/v1/launch/options",
  ]);
});

test("conversation reads project only polling fields and skip sandbox/status when threadStatus is returned", async () => {
  const projections: URLSearchParams[] = [];
  const apiBodies: { path: string; body: Record<string, unknown> }[] = [];
  recordFetch((url, init) => {
    if (url.pathname === "/rest/v1/sandboxes") {
      projections.push(url.searchParams);
      return Response.json([sandboxRow({ provider: "docker" })]);
    }
    if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("ready");
    if (url.pathname === "/api/v1/logs/read") {
      apiBodies.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({
        events: [],
        cursor: "12",
        hasMore: false,
        threadStatus: { status: "running", statusMessage: "Working", prompt: null, usage: null },
      });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const response = await readSandboxConversation(firstId, "10", "history");
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ status: "running", statusMessage: "Working", cursor: "12", backward: true });
  expect(projections).toHaveLength(1);
  expect(projections[0]?.get("select")).toBe(
    "harness,status,status_reason,expires_at,provider,runtime_transport,boat_runtime",
  );
  expect(projections[0]?.get("org_id")).toBe(`eq.${selected.org.id}`);
  expect(projections[0]?.get("id")).toBe(`eq.${firstId}`);
  expect(apiBodies).toEqual([
    {
      path: "/api/v1/logs/read",
      body: { id: firstId, cursor: "10", limit: 200, coalesce: true, direction: "backward" },
    },
  ]);
});

test("conversation reads parallelize sandbox/status with logs/read when threadStatus is not provided", async () => {
  const logsReply = Promise.withResolvers<Response>();
  const logsStarted = Promise.withResolvers<void>();
  const statusStarted = Promise.withResolvers<void>();
  const apiPaths: string[] = [];
  recordFetch((url) => {
    if (url.pathname === "/rest/v1/sandboxes") return Response.json([sandboxRow({ provider: "modal" })]);
    if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("ready");
    apiPaths.push(url.pathname);
    if (url.pathname === "/api/v1/logs/read") {
      logsStarted.resolve();
      return logsReply.promise;
    }
    if (url.pathname === "/api/v1/sandbox/status") {
      statusStarted.resolve();
      return Response.json({ status: "running", statusMessage: null, prompt: null });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const read = readSandboxConversation(firstId, null, "follow");
  await Promise.all([logsStarted.promise, statusStarted.promise]);
  const pathsBeforeLogsFinished = [...apiPaths];
  logsReply.resolve(Response.json({ events: [], cursor: "5", hasMore: false }));

  const response = await read;
  expect(pathsBeforeLogsFinished).toEqual(["/api/v1/sandbox/status", "/api/v1/logs/read"]);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ status: "running", cursor: "5" });
});

test("conversation reads parallelize queued prompt status on host sandboxes and fall back when threadStatus is absent", async () => {
  const logsReply = Promise.withResolvers<Response>();
  const statusStarted = Promise.withResolvers<void>();
  const statusBodies: Record<string, unknown>[] = [];
  recordFetch((url, init) => {
    if (url.pathname === "/rest/v1/sandboxes") return Response.json([sandboxRow({ provider: "docker" })]);
    if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("ready");
    if (url.pathname === "/api/v1/logs/read") return logsReply.promise;
    if (url.pathname === "/api/v1/sandbox/status") {
      statusBodies.push(JSON.parse(String(init?.body)));
      statusStarted.resolve();
      return Response.json({ status: "running", statusMessage: "Queued", prompt: { promptId: requestId } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const pendingRead = readSandboxConversation(firstId, null, "follow", requestId);
  await statusStarted.promise;
  logsReply.resolve(Response.json({ events: [], cursor: "1", hasMore: false }));
  expect((await pendingRead).body).toMatchObject({ status: "running", prompt: { promptId: requestId } });
  expect(statusBodies).toEqual([{ id: firstId, prompt_id: requestId }]);

  statusBodies.length = 0;
  recordFetch((url, init) => {
    if (url.pathname === "/rest/v1/sandboxes") return Response.json([sandboxRow({ provider: "docker" })]);
    if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("ready");
    if (url.pathname === "/api/v1/logs/read") return Response.json({ events: [], cursor: "2", hasMore: false });
    if (url.pathname === "/api/v1/sandbox/status") {
      statusBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "running", statusMessage: "Fallback", prompt: null });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  const fallbackRead = await readSandboxConversation(firstId, null, "follow");
  expect(fallbackRead.status).toBe(200);
  expect(fallbackRead.body).toMatchObject({ status: "running", statusMessage: "Fallback", cursor: "2" });
  expect(statusBodies).toEqual([{ id: firstId }]);
});

test.each([
  ["send", { promptId: "unverified" }],
  ["send", { id: firstId, promptId: "p-1", conversationId: "thread", status: "queued", requestId: secondId }],
  ["steer", { id: firstId, delivery: "restart" }],
] as const)("%s action leaves malformed success unconfirmed without a second mutation", async (operation, reply) => {
  const { paths } = mockSandboxRead(sandboxRow({ status: "running" }), "running", () =>
    Response.json(reply, { status: 202 }),
  );
  const form = new FormData();
  form.set("sandbox", firstId);
  form.set("prompt", "change direction");
  form.set(SEND_KEY_FIELD, requestId);
  const result = await (operation === "send" ? sendToSandbox : steerSandbox)(null, form);
  expect(result).toEqual({ ok: false, error: expect.stringContaining("before retrying") });
  expect(isDefiniteComposerRefusal(result)).toBe(false);
  expect(paths.filter((path) => path.startsWith("/api/v1/"))).toEqual([`/api/v1/sandbox/${operation}`]);
});

for (const operation of ["send", "steer"] as const) {
  test.each([
    [503, "temporarily_unavailable", true],
    [409, { code: "credential_binding_required", message: "private" }, true],
    [503, null, false],
    [503, "private temporarily_unavailable", false],
    [503, { code: "unavailable", message: "temporarily_unavailable" }, false],
    [503, { code: "temporarily_unavailable", message: "private" }, false],
    [500, "internal", false],
    [500, "temporarily_unavailable", false],
    [503, { code: "outcome_unknown", message: "private" }, false],
    [0, null, false],
  ] as const)(
    `direct ${operation} decides whether to restore an untouched draft for %i %j`,
    async (status, error, restore) => {
      const { paths } = mockSandboxRead(
        sandboxRow({ status: "running", runtime_transport: "dialout" }),
        "running",
        () => {
          if (!status) throw new TypeError("private disconnect");
          return error ? Response.json({ error }, { status }) : new Response("{", { status });
        },
      );
      const form = new FormData();
      form.set("sandbox", firstId);
      form.set("prompt", "continue");
      form.set(SEND_KEY_FIELD, requestId);
      const untouched = trackChatDraftSubmission(selected.org.id, firstId);
      const outcome = await (operation === "send" ? sendToSandbox : steerSandbox)(null, form);
      expect(outcome.ok).toBe(false);
      expect(untouched()).toBe(true);
      expect(isDefiniteComposerRefusal(outcome)).toBe(restore);
      expect(JSON.stringify(outcome)).not.toContain("private");
      expect(paths.filter((path) => path.startsWith("/api/v1/"))).toEqual([`/api/v1/sandbox/${operation}`]);
    },
  );
}

test.each(["truncated", "disconnected", "outage", "wrong sandbox"] as const)(
  "runtime send keeps the same key for explicit replay without resubmitting automatically (%s)",
  async (damage) => {
    const admitted: unknown[] = [];
    const receipt = { id: firstId, promptId: requestId, requestId, conversationId: "thread", status: "queued" };
    const { paths } = mockSandboxRead(
      sandboxRow({ status: "running", runtime_transport: "dialout" }),
      "running",
      (_, init) => {
        admitted.push(JSON.parse(String(init?.body)));
        if (admitted.length > 1) return Response.json(receipt);
        if (damage === "disconnected") throw new TypeError("private diagnostics");
        if (damage === "outage") return new Response("private diagnostics", { status: 502 });
        if (damage === "wrong sandbox") return Response.json({ ...receipt, id: secondId });
        return new Response("private diagnostics", { headers: { "x-request-id": secondId } });
      },
    );
    const form = new FormData();
    form.set("sandbox", firstId);
    form.set("prompt", "go");
    form.set(SEND_KEY_FIELD, requestId);
    const result = await sendToSandbox(null, form);
    expect(result.ok).toBe(false);
    expect(isDefiniteComposerRefusal(result)).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private diagnostics");
    expect(paths.filter((path) => path.startsWith("/api/v1/"))).toEqual(["/api/v1/sandbox/send"]);
    const original = { id: firstId, prompt: "go", request_id: requestId };
    expect(admitted).toEqual([original]);
    expect(await sendToSandbox(null, form)).toEqual({ ok: true, message: "Sent.", promptId: requestId });
    expect(admitted).toEqual([original, original]);
  },
);

test("send, steer and interrupt use 1-RTT REST without revalidating while stop still revalidates", async () => {
  const apiCalls: { path: string; body: Record<string, unknown> }[] = [];
  recordFetch((url, init) => {
    if (url.pathname === "/rest/v1/sandboxes") return Response.json([sandboxRow({ status: "running" })]);
    if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("running");
    if (url.pathname.startsWith("/api/v1/")) {
      apiCalls.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
      if (url.pathname === "/api/v1/sandbox/send")
        return Response.json({ id: firstId, promptId: "p-1", conversationId: "c-1", status: "running" });
      if (url.pathname === "/api/v1/sandbox/steer")
        return Response.json({
          id: firstId,
          promptId: "pr_1",
          conversationId: "c_1",
          delivery: "in-place",
          mode: "steer",
        });
      if (url.pathname === "/api/v1/sandbox/interrupt") return Response.json({ id: firstId, interrupted: true });
      if (url.pathname === "/api/v1/sandbox/exec")
        return Response.json({ id: firstId, stdout: "ok", stderr: "", exitCode: 0, timedOut: false, truncated: false });
      if (url.pathname === "/api/v1/sandbox/stop") return Response.json({ id: firstId, status: "stopping" });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  const sendForm = new FormData();
  sendForm.set("sandbox", firstId);
  sendForm.set("prompt", "hello");
  sendForm.set(SEND_KEY_FIELD, requestId);
  expect(await sendToSandbox(null, sendForm)).toEqual({ ok: true, message: "Sent.", promptId: "p-1" });

  const steerForm = new FormData();
  steerForm.set("sandbox", firstId);
  steerForm.set("prompt", "change direction");
  expect(await steerSandbox(null, steerForm)).toEqual({ ok: true, message: "Steered." });

  const interruptForm = new FormData();
  interruptForm.set("sandbox", firstId);
  expect(await interruptSandbox(null, interruptForm)).toEqual({ ok: true, message: "Interrupt requested." });

  const execForm = new FormData();
  execForm.set("sandbox", firstId);
  execForm.set("command", "echo ok");
  expect(await execSandbox(null, execForm)).toEqual({ ok: true, message: "ok\n\nExit 0" });

  expect(revalidatedPaths).toEqual([]);

  const stopForm = new FormData();
  stopForm.set("sandbox", firstId);
  expect(await stopSandbox(null, stopForm)).toMatchObject({ ok: true });
  expect(revalidatedPaths).toEqual([`/sandboxes/${firstId}`, "/sandboxes"]);

  expect(apiCalls).toEqual([
    { path: "/api/v1/sandbox/send", body: { id: firstId, prompt: "hello", request_id: requestId } },
    { path: "/api/v1/sandbox/steer", body: { id: firstId, text: "change direction" } },
    { path: "/api/v1/sandbox/interrupt", body: { id: firstId } },
    { path: "/api/v1/sandbox/exec", body: { id: firstId, command: "echo ok", timeout_seconds: 30 } },
    { path: "/api/v1/sandbox/stop", body: { id: firstId } },
  ]);
});

test("steer treats 409 no_running_turn as a definite refusal without resending", async () => {
  const form = new FormData();
  form.set("sandbox", firstId);
  form.set("prompt", "change direction");
  const message = "Private provider diagnostics";
  async function failure(action: "steer" | "interrupt", status: number, code: string) {
    const paths: string[] = [];
    recordFetch((url) => {
      if (url.pathname === "/rest/v1/sandboxes") return Response.json([sandboxRow({ status: "running" })]);
      if (url.pathname === "/rest/v1/rpc/sandbox_detail_status") return Response.json("running");
      paths.push(url.pathname);
      return Response.json({ error: { code, message } }, { status });
    });
    const result = await (action === "steer" ? steerSandbox : interruptSandbox)(null, form);
    expect(paths).toEqual([`/api/v1/sandbox/${action}`]);
    if (result.ok) throw new Error(`Expected ${action} to fail`);
    return result;
  }

  const refused = await failure("steer", 409, "no_running_turn");
  expect(refused.error).toMatch(/check .*status.*history.*send only for new work/i);
  expect(refused.error).not.toContain(message);
  expect(isDefiniteComposerRefusal(refused)).toBe(true);

  const unknown = await failure("steer", 503, "outcome_unknown");
  expect(unknown.error).toContain("before retrying");
  expect(isDefiniteComposerRefusal(unknown)).toBe(false);
  expect((await failure("steer", 503, "no_running_turn")).error).toBe(UNCONFIRMED_ACTION);
  expect((await failure("steer", 409, "conflict")).error).toBe(UNCONFIRMED_ACTION);
  expect((await failure("interrupt", 409, "no_running_turn")).error).toBe(UNCONFIRMED_ACTION);
});

test("readSandboxConversation returns 401 JSON when signed out and /events sets private no-store", async () => {
  activeViewer = null;
  const requests = recordFetch(() => {
    throw new Error("Signed-out conversation reads must not query Supabase or the gateway");
  });
  const response = await getSandboxEvents(new Request(`${origin}/api/sandboxes/${firstId}/events`), {
    params: Promise.resolve({ id: firstId }),
  });
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ error: "Sign in again." });
  expect(requests).not.toHaveBeenCalled();
});

test("disconnectGitHub calls POST /api/v1/github/disconnect instead of deleting from Supabase directly", async () => {
  const apiCalls: { path: string; body: unknown }[] = [];
  recordFetch((url, init) => {
    apiCalls.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  });
  expect(await disconnectGitHub()).toEqual({ ok: true, message: "GitHub disconnected." });
  expect(apiCalls).toEqual([{ path: "/api/v1/github/disconnect", body: {} }]);
  expect(revalidatedPaths).toEqual(["/settings"]);
});

test("membership reads use one user-JWT query with an inner join filtered to the viewer", async () => {
  const requests: string[] = [];
  const org = { ...selected.org, created_at: timestamp };
  recordFetch((url, init) => {
    requests.push(url.pathname);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${viewer.token}`);
    expect(url.searchParams.get("select")).toBe("id,name,created_at,members!inner(role)");
    expect(url.searchParams.get("members.user_id")).toBe(`eq.${viewer.id}`);
    expect(url.searchParams.get("order")).toBe("name.asc");
    return Response.json([{ ...org, members: [{ role: "member" }] }]);
  });
  const client = createClient<Database>(origin, "anon", { accessToken: async () => viewer.token, global: { fetch } });

  expect(await realListMemberships(client, viewer.id)).toEqual([{ org, role: "member" }]);
  expect(requests).toEqual(["/rest/v1/orgs"]);
});

test("sandbox enrichment starts a scoped credential read before sandbox rows arrive", async () => {
  const sandboxReply = Promise.withResolvers<Response>();
  const requests = new Map<string, URLSearchParams>();
  recordFetch((url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${viewer.token}`);
    if (url.pathname === "/rest/v1/credentials") {
      const scope = url.searchParams.get("scope");
      requests.set(scope ?? "", url.searchParams);
      return Response.json(scope === "eq.user" ? [{ id: account.id, kind: account.kind }] : []);
    }
    requests.set(url.pathname, url.searchParams);
    expect(url.pathname).toBe("/rest/v1/sandboxes");
    return sandboxReply.promise;
  });
  const client = createClient<Database>(origin, "anon", { accessToken: async () => viewer.token, global: { fetch } });
  const result = listSandboxEnrichment(client, selected.org.id, [
    { id: firstId, canOpen: true },
    { id: secondId, canOpen: true },
    { id: requestId, canOpen: false },
    { id: "malformed", canOpen: true },
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const orgQuery = requests.get("eq.org");
  const viewerQuery = requests.get("eq.user");
  sandboxReply.resolve(
    Response.json([
      sandboxRow({
        credential_id: account.id,
        usage_runtime_seconds: 20,
        docker_host_id: requestId,
        goldens: { name: "Nightly" },
      }),
      sandboxRow({ id: secondId, credential_id: "unreadable" }),
    ]),
  );

  expect(await result).toEqual(
    new Map([
      [
        firstId,
        expect.objectContaining({
          cost: expect.objectContaining({ computeSeconds: 20, basis: "estimated" }),
          hostId: requestId,
          snapshot: "Nightly",
        }),
      ],
      [secondId, expect.objectContaining({ cost: expect.objectContaining({ basis: "api_equivalent" }) })],
    ]),
  );
  expect(orgQuery?.get("select")).toBe("id,kind");
  expect(orgQuery?.get("owner_id")).toBe(`eq.${selected.org.id}`);
  expect(viewerQuery?.get("select")).toBe("id,kind");
  expect(viewerQuery?.get("owner_id")).toBe(`eq.${viewer.id}`);
  const sandboxQuery = requests.get("/rest/v1/sandboxes");
  expect(sandboxQuery?.get("id")).toBe(`in.(${firstId},${secondId})`);
  expect(sandboxQuery?.get("org_id")).toBe(`eq.${selected.org.id}`);
  expect(sandboxQuery?.get("goldens.org_id")).toBe(`eq.${selected.org.id}`);
  expect(sandboxQuery?.get("select")).not.toContain("*");
  requests.clear();
  expect(await listSandboxEnrichment(client, selected.org.id, [{ id: requestId, canOpen: false }])).toEqual(new Map());
  expect(requests.size).toBe(0);
});

const dockerRow = (o: Record<string, unknown> = {}) =>
  sandboxRow({ provider: "docker", golden_id: null, status: "ready", ...o });
const durableLink = { sandbox_id: firstId };
const fullCaps = Object.fromEntries(
  "logs,followupPrompts,steer,interrupt,stop,delete,exec".split(",").map((k) => [k, true]),
);
const dockerCaps = (o: Record<string, unknown> = {}) => ({
  providers: [
    { id: "docker", enabled: true, launchSources: ["image"], harnesses: ["codex"], capabilities: fullCaps, ...o },
  ],
});
const renderHtml = (node: unknown) =>
  renderToString(createElement(AppRouterContext.Provider, { value: testRouter }, node as React.ReactNode));
const baseEvent = { id: "e1", at: 1, kind: "prompt" as const, promptId: "p1", conversationId: "c1" };
const pageOf = () => SandboxPage({ params: Promise.resolve({ id: firstId }) });
const embed = (v: unknown) => ({ durable_agent_sandboxes: v });
const P = {
  sb: "/rest/v1/sandboxes",
  rpc: "/rest/v1/rpc/sandbox_detail_status",
  detail: "/api/v1/sandbox/docker-detail",
  opts: "/api/v1/launch/options",
};

function mockSandboxRead(
  rowOrReply: Record<string, unknown> | ((select: string) => Response),
  publicStatus: string | null,
  extra?: (url: URL, init?: RequestInit) => Response,
) {
  const selects: string[] = [];
  const paths: string[] = [];
  recordFetch((url, init) => {
    paths.push(url.pathname);
    if (url.pathname === P.sb) {
      const select = url.searchParams.get("select") ?? "";
      selects.push(select);
      return typeof rowOrReply === "function" ? rowOrReply(select) : Response.json([rowOrReply]);
    }
    if (url.pathname === P.rpc) return Response.json(publicStatus);
    if (extra) return extra(url, init);
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  return { selects, paths };
}

async function renderDocker(
  rowOrReply: Record<string, unknown> | ((select: string) => Response),
  publicStatus: string,
  launchOptions = dockerCaps(),
) {
  const { selects, paths } = mockSandboxRead(rowOrReply, publicStatus, (url) => {
    if (url.pathname === P.detail) return Response.json({ startupFailure: null, repositories: [] });
    if (url.pathname === P.opts) return Response.json(launchOptions);
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  const el = (root: unknown, name: string) => findElementsByTypeName(root, name)[0];
  const docker = el(await pageOf(), "DockerSandbox")!;
  const dockerTree = docker.type(docker.props);
  const cmd = el(dockerTree, "DockerCommandSection");
  const conv = el(dockerTree, "DockerConversationSection")!;
  const convTree = await conv.type(conv.props);
  const thread = el(convTree, "ThreadConversation");
  const chat = thread ? el(thread.type(thread.props), "SandboxChat") : undefined;
  const header = el(dockerTree, "DockerHeaderActions")!;
  return {
    paths,
    selects,
    commandHtml: cmd ? renderHtml(await cmd.type(cmd.props)) : "",
    convHtml: renderHtml(convTree),
    chatProps: (chat?.props ?? null) as Record<string, unknown> | null,
    headerProps: ((await header.type(header.props)) as { props: Record<string, unknown> }).props,
    portsCount: findElementsByTypeName(dockerTree, "SandboxPorts").length,
    terminalSandboxId: (el(dockerTree, "ThreadLayout")!.props as Record<string, unknown>).terminalSandboxId,
    accountChoiceCount: findElementsByTypeName(dockerTree, "SandboxAccountChoiceSection").length,
  };
}

function expectReadOnlyDocker(view: Awaited<ReturnType<typeof renderDocker>>, reason: string) {
  expect(view.commandHtml).not.toContain("Run a command");
  expect(view.convHtml).not.toContain("data-chat-composer");
  expect(view.convHtml).toContain("data-composer-unavailable");
  expect(view.convHtml).toContain(reason);
  expect(view.convHtml).not.toContain("manual stop");
  expect(view.portsCount).toBe(0);
  expect(view.terminalSandboxId).toBeUndefined();
}

test.each(["starting", "ready", "running"] as const)(
  "durable Docker backing stays read-only for commands and messages when projected %s",
  async (publicStatus) => {
    const view = await renderDocker(
      dockerRow({ application_secret_tainted: true, credential_id: null, durable_agent_sandboxes: durableLink }),
      publicStatus,
    );
    expect(view.selects[0]).toContain("durable_agent_sandboxes(sandbox_id)");
    expect(view.paths).toEqual([P.sb, P.rpc, P.detail, P.opts]);
    expectReadOnlyDocker(view, "durable agent");
    expect(view.chatProps).toBeTruthy();
    expect(view.chatProps).not.toHaveProperty("durable_agent_sandboxes");
    expect(view.chatProps).not.toHaveProperty("durableBacking");
    expect(view.convHtml).not.toContain("durable_agent_sandboxes");
    expect(view.headerProps).toMatchObject({ canStop: true, canDelete: true });
  },
);

test("durable Docker live refresh, terminal states, stop-disabled logs and narrow embed-error fallback behave fail-closed", async () => {
  for (const liveStatus of ["ready", "running"] as const) {
    const running = liveStatus === "running";
    const events = [{ ...baseEvent, text: `Log ${liveStatus}`, status: "running" as const }];
    const history = { loaded: true, cursor: "1", olderCursor: null, events };
    setChatCache(selected.org.id, firstId, {
      hasLiveStatus: true,
      idlePaused: false,
      updatedAt: 1,
      status: liveStatus,
      statusMessage: running ? "Working" : null,
      turnModel: running ? { state: "running" } : null,
      history,
    });
    const view = await renderDocker(dockerRow({ application_secret_tainted: true, ...embed(durableLink) }), "starting");
    expect(view.convHtml).toContain(`Log ${liveStatus}`);
    expectReadOnlyDocker(view, "durable agent");
  }

  for (const status of ["stopping", "stopped", "failed", "deleted"] as const) {
    const view = await renderDocker(
      dockerRow({ status, durable_agent_sandboxes: durableLink }),
      status,
      dockerCaps({ capabilities: { ...fullCaps, stop: false, delete: false } }),
    );
    expectReadOnlyDocker(view, "durable agent");
    expect(view.headerProps).toMatchObject({ canStop: false, canDelete: false });
  }

  for (const extra of [{}, ...[{ sandbox_id: secondId }, [], {}, "bad"].map((v) => ({ durable_agent_sandboxes: v }))])
    expectReadOnlyDocker(await renderDocker(dockerRow(extra), "ready"), "could not be verified");

  for (const payload of [
    { code: "PGRST200", message: "Could not find a relationship between 'sandboxes' and 'durable_agent_sandboxes'" },
    { code: "PGRST200", message: "rel missing", details: "No relationship for 'durable_agent_sandboxes'" },
  ]) {
    const view = await renderDocker(
      (select) =>
        select.includes("durable_agent_sandboxes")
          ? Response.json(payload, { status: 400 })
          : Response.json([dockerRow()]),
      "ready",
    );
    expect(view.paths).toEqual([P.sb, P.rpc, P.sb, P.detail, P.opts]);
    expectReadOnlyDocker(view, "could not be verified");
  }

  for (const [label, status, body, expectedCalls] of [
    ["fallback failed", 400, { code: "PGRST200", message: "missing 'durable_agent_sandboxes'" }, 3],
    ["42501", 403, { code: "42501", message: "permission denied for 'durable_agent_sandboxes'" }, 2],
    ["lookalike PGRST200", 400, { code: "PGRST200", message: "missing 'durable_agent_sandboxes_shadow'" }, 2],
    ["unrelated PGRST200", 400, { code: "PGRST200", message: "unrelated relation" }, 2],
    ["db down", 500, { message: "db down" }, 2],
  ] as const) {
    const { paths } = mockSandboxRead(
      (select) =>
        label === "fallback failed" && !select.includes("durable_agent_sandboxes")
          ? Response.json({ message: "fallback failed" }, { status: 500 })
          : Response.json(body, { status }),
      "ready",
    );
    await expect(pageOf()).rejects.toThrow(label === "fallback failed" ? "fallback failed" : body.message);
    expect(paths).toHaveLength(expectedCalls);
  }
});

test("ordinary Docker (untainted/tainted), disabled capabilities, roles and non-host machines keep existing semantics", async () => {
  for (const tainted of [false, true]) {
    const view = await renderDocker(
      dockerRow({ application_secret_tainted: tainted, credential_id: null, durable_agent_sandboxes: null }),
      "ready",
    );
    expect(view.commandHtml).toContain("Run a command");
    expect(view.convHtml).toContain("data-chat-composer");
    expect(view.portsCount).toBe(tainted ? 0 : 1);
    expect(view.terminalSandboxId).toBe(tainted ? undefined : firstId);
  }

  const disabledHost = await renderDocker(
    dockerRow({ durable_agent_sandboxes: null }),
    "ready",
    dockerCaps({
      enabled: false,
      capabilities: { logs: false, followupPrompts: false, exec: false },
      unsupportedReasons: { logs: "Docker disabled." },
    }),
  );
  expect(disabledHost.commandHtml).not.toContain("Run a command");
  expect(disabledHost.convHtml).toContain("Docker disabled.");

  for (const [role, owner_id, expectedAccountChoices] of [
    ["member", viewer.id, 1],
    ["admin", secondId, 0],
  ] as const) {
    activeSelected = { ...selected, role };
    const view = await renderDocker(dockerRow({ owner_id, durable_agent_sandboxes: durableLink }), "ready");
    expectReadOnlyDocker(view, "durable agent");
    expect(view.accountChoiceCount).toBe(expectedAccountChoices);
  }

  const restrictedMeta = Object.assign(
    Object.fromEntries(
      "model,reasoningEffort,stoppedAt,expiresAt,effectiveTtlSeconds,machineSize,taskOutcome,preservationNote,pullRequests,providerSandboxId,boatId"
        .split(",")
        .map((k) => [k, null]),
    ),
    { id: firstId, orgId: selected.org.id, ownerId: secondId, provider: "docker", harness: "codex", status: "ready" },
    { createdAt: timestamp, displayLabel: `Sandbox ${firstId}`, canOpen: false, canManage: false, idlePaused: false },
  );
  for (const listed of [[restrictedMeta], []]) {
    mockSandboxRead(
      () => Response.json([]),
      null,
      (url) => Response.json(url.pathname === "/rest/v1/rpc/sandbox_list_metadata_scoped" ? listed : []),
    );
    if (listed.length) expect(renderHtml(await pageOf())).toContain("data-restricted");
    else await expect(pageOf()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  }

  for (const provider of ["modal", "boat"] as const) {
    mockSandboxRead(sandboxRow({ provider, status: "ready" }), "ready");
    const cloudTree = await pageOf();
    expect(findElementsByTypeName(cloudTree, "SandboxCommand")).toHaveLength(1);
    const props = findElementsByTypeName(cloudTree, "ThreadConversation")[0]!.props as Record<string, unknown>;
    expect(props.composerUnavailable).toBeUndefined();
  }
});

test("direct server actions, relay tickets and SandboxAttention refuse durable/unverified hosts while preserving lifecycle and ordinary/non-host paths", async () => {
  const form = (entries: Record<string, string>) => {
    const d = new FormData();
    for (const [k, v] of Object.entries(entries)) d.set(k, v);
    return d;
  };
  const invokeAll = () =>
    Promise.all([
      execSandbox(null, form({ sandbox: firstId, command: "echo hi" })),
      sendToSandbox(null, form({ sandbox: firstId, prompt: "hello", [SEND_KEY_FIELD]: requestId })),
      steerSandbox(null, form({ sandbox: firstId, prompt: "steer" })),
      interruptSandbox(null, form({ sandbox: firstId })),
    ]);
  const relayInputs = [{ mode: "pty" }, { mode: "tcp", port: 3000 }, { mode: "preview", port: 3000 }] as const;

  for (const extra of [embed(durableLink), {}, embed({ sandbox_id: secondId }), "embedError" as const]) {
    const gw: string[] = [];
    mockSandboxRead(
      (select) =>
        extra === "embedError" && select.includes("durable_agent_sandboxes")
          ? Response.json({ code: "PGRST200", message: "missing 'durable_agent_sandboxes'" }, { status: 400 })
          : Response.json([
              dockerRow({
                status: gw.length ? "stopped" : "running",
                application_secret_tainted: false,
                ...(extra === "embedError" ? {} : extra),
              }),
            ]),
      "running",
      (url, init) => {
        gw.push(url.pathname);
        if (url.pathname === "/api/v1/sandbox/stop") return Response.json({ id: firstId, status: "stopping" });
        if (url.pathname === `/api/v1/sandboxes/${firstId}` && init?.method === "DELETE")
          return Response.json({ id: firstId, status: "deleted" });
        throw new Error(`Unexpected gateway call ${url.pathname}`);
      },
    );
    for (const res of await invokeAll()) expect(isDefiniteComposerRefusal(res)).toBe(true);
    for (const input of relayInputs)
      expect(await mintRelayTicket(firstId, input)).toMatchObject({ ok: false, code: "forbidden" });
    expect(gw).toEqual([]);
    expect((await stopSandbox(null, form({ sandbox: firstId, stay: "1" }))).ok).toBe(true);
    expect((await deleteSandbox(null, form({ sandbox: firstId, stay: "1" }))).ok).toBe(true);
    expect(gw).toEqual(["/api/v1/sandbox/stop", `/api/v1/sandboxes/${firstId}`]);
  }

  mockSandboxRead(dockerRow({ application_secret_tainted: true, ...embed(durableLink) }), "ready");
  const taintErr = {
    ok: false as const,
    error: "Application-secret exposed sandboxes do not allow relay.",
    code: "forbidden",
  };
  expect(await mintRelayTicket(firstId, { mode: "pty" })).toEqual(taintErr);

  const okReplies: Record<string, unknown> = {
    "/api/v1/sandbox/exec": { id: firstId, stdout: "ok", stderr: "", exitCode: 0, timedOut: false, truncated: false },
    "/api/v1/sandbox/send": { id: firstId, promptId: "p-2", conversationId: "thread", status: "running", requestId },
    "/api/v1/sandbox/steer": {
      id: firstId,
      promptId: "pr_1",
      conversationId: "c_1",
      delivery: "in-place",
      mode: "steer",
    },
    "/api/v1/sandbox/interrupt": { id: firstId, interrupted: true },
    [`/api/v1/sandboxes/${firstId}/relay-ticket`]: { ticket: "t", wsUrl: "wss://relay.test", expiresAt: timestamp },
  };
  for (const [row, canRelay] of [
    [dockerRow({ status: "running", application_secret_tainted: true, durable_agent_sandboxes: null }), false],
    [dockerRow({ status: "running", application_secret_tainted: false, durable_agent_sandboxes: null }), true],
    [sandboxRow({ provider: "modal", status: "running", application_secret_tainted: false }), true],
  ] as const) {
    mockSandboxRead(row, "running", (url) => Response.json(okReplies[url.pathname]));
    for (const res of await invokeAll()) expect(res.ok).toBe(true);
    if (canRelay) expect((await mintRelayTicket(firstId, { mode: "pty" })).ok).toBe(true);
  }

  const page = { source: "armada-runtime", cursor: "frontier", olderCursor: "start", hasMore: false };
  const event = { ...baseEvent, text: "hi", status: "interrupted" };
  recordFetch(() => Response.json({ ...page, events: [event] }));
  type Att = Parameters<typeof SandboxAttention>[0]["sandbox"];
  const att = (durableBacking: "durable" | "ordinary") =>
    ({ ...dockerRow(), publicStatus: "ready", durableBacking }) as unknown as Att;
  expect(renderHtml(await SandboxAttention({ sandbox: att("durable"), viewer }))).not.toContain("Send it again");
  expect(renderHtml(await SandboxAttention({ sandbox: att("ordinary"), viewer }))).toContain("Send it again");
  const task_outcome = { state: "ready", prUrl: "https://github.com/acme/web/pull/42" };
  const sandbox = { ...att("ordinary"), task_outcome };
  const prompt = { state: "running", promptId: "next", conversationId: "c1", reason: null };
  const threadStatus = { status: "running", statusMessage: null, prompt, usage: null };
  const failed = { ...event, status: "failed", reason: "authentication_failed" };
  for (const metadata of [{ threadStatus }, { runtimeFailure: { status: "failed", reason: "runtime_failure" } }]) {
    recordFetch(() => Response.json({ ...page, events: [failed], ...metadata }));
    const html = renderHtml(await SandboxAttention({ sandbox, viewer }));
    expect(html).toContain("Authentication failed");
    expect(html).not.toContain("Ready to merge");
  }
  recordFetch(() => Response.json({ ...page, events: [event], threadStatus }));
  expect(renderHtml(await SandboxAttention({ sandbox, viewer }))).not.toMatch(/Ready to merge|Send it again/);
});

const ended = { ...baseEvent, text: "Continue", status: "interrupted", at: 199 } as const;
const running = { ...ended, id: "start", status: "running", at: 200 } as const;
const nextTurn = { ...ended, id: "next", promptId: "p2" };
const notes = Array.from({ length: 500 }, (_, i) => ({
  id: String(i),
  kind: "other" as const,
  type: "note",
  at: i,
  data: "",
}));
const noAction = /Send it again|Ask it to continue|Ready to merge|needs your help/;
function live(prompt: unknown) {
  return { settled: false, threadStatus: { status: "running", statusMessage: null, usage: null, prompt } };
}
const active = { promptId: "p1", conversationId: "c1", state: "running", reason: null };

async function banner(
  events: unknown[],
  options: {
    full?: unknown[];
    metadata?: object;
    confirmed?: object;
    outcome?: object;
    fresh?: object | null;
    cost?: { requests: number; bytes: number };
  } = {},
) {
  const row = {
    ...dockerRow(),
    conversation_ids: ["old", "c1"],
    publicStatus: "ready",
    durableBacking: "ordinary",
    task_prompt_id: "native",
    task_outcome: options.outcome ?? null,
  };
  const sandbox = row as unknown as Parameters<typeof SandboxAttention>[0]["sandbox"];
  let reads = 0;
  let refreshes = 0;
  recordFetch((url, init) => {
    if (url.pathname === P.sb) {
      refreshes++;
      expect(url.searchParams.get("id")).toBe(`eq.${firstId}`);
      expect(url.searchParams.get("org_id")).toBe(`eq.${selected.org.id}`);
      expect(url.searchParams.get("select")).toBe("status,conversation_ids,task_prompt_id,task_outcome");
      return Response.json(options.fresh === null ? [] : [{ ...row, ...options.fresh }]);
    }
    expect(url.pathname).toBe("/api/v1/logs/read");
    const read = JSON.parse(String(init?.body));
    const backward = reads++ === 0;
    expect(read).toEqual(
      backward
        ? { id: firstId, direction: "backward", limit: 500, maxBytes: 1048576 }
        : { id: firstId, all: true, limit: 500, maxBytes: 262144 },
    );
    const page = { source: "armada-runtime", cursor: "opaque" };
    const json = JSON.stringify(
      backward
        ? { ...page, olderCursor: "start", hasMore: !!options.full, events, ...options.metadata }
        : { ...page, hasMore: false, events: options.full, ...options.confirmed },
    );
    if (options.cost) {
      options.cost.requests++;
      options.cost.bytes += Buffer.byteLength(json);
    }
    return new Response(json);
  });
  const html = renderHtml(await SandboxAttention({ sandbox, viewer }));
  expect(reads).toBe(options.full ? 2 : 1);
  expect(refreshes).toBeLessThanOrEqual(options.outcome ? 1 : 0);
  return html;
}

test.each(["queued", "running"])("confirmation cannot forget a distinct same-text %s send", async (status) => {
  const b = { ...nextTurn, status };
  const tail = [ended, b];
  for (const full of [[ended], [ended, { ...notes[0], id: b.id }], [ended, b]]) {
    expect(await banner(tail, { full })).not.toMatch(noAction);
  }
  const published = { ...b, promptId: "receipt" };
  expect(await banner(tail, { full: [ended, published] })).not.toMatch(noAction);
  expect(await banner(tail, { full: [ended, { ...published, status: "interrupted" }] })).toContain("Send it again");
});

test.each(["interrupted", "failed", "finished"])(
  "journal order proves %s despite a higher earlier clock",
  async (status) => {
    const last = { ...ended, status, ...(status === "failed" ? { reason: "machine restarted" } : {}) };
    const action = status === "finished" ? "Ask it to continue" : "Send it again";
    const metadata = live(active);
    expect(await banner([running, last], { metadata })).toContain(action);
    const full = [running, ...notes, last];
    expect(await banner(full.slice(-500), { full, metadata, confirmed: metadata })).toContain(action);
    expect(await banner([last, running], { metadata })).not.toMatch(noAction);
  },
);

test("live activity needs an explicit journal resolution for the same turn", async () => {
  const events = [running, ended];
  for (const prompt of [{ ...active, promptId: "p2" }, { ...active, state: "unknown" }, {}, "running", null]) {
    const metadata = live(prompt);
    expect(await banner(events, { metadata })).not.toMatch(noAction);
    expect(await banner(events, { metadata, full: events })).not.toMatch(noAction);
  }
  expect(await banner([ended], { metadata: live(active) })).not.toMatch(noAction);
  expect(await banner([ended], { metadata: live({ ...active, conversationId: "old" }) })).toContain("Send it again");
  expect(await banner([], { full: [ended, { ...nextTurn, status: "queued" }] })).not.toMatch(noAction);
});

test.each([
  [{ state: "ready", prUrl: "https://github.com/acme/web/pull/42" }, "Ready to merge"],
  [{ state: "blocked", reason: "Need input" }, "needs your help"],
] as const)("the authorized outcome after confirmation owns the banner for %j", async (outcome, label) => {
  const a = { ...ended, status: "finished" };
  expect(await banner([a], { outcome, full: [{ ...a, promptId: "receipt" }] })).toContain(label);
  const fresh = { task_prompt_id: "new", task_outcome: null };
  for (const promptId of ["new", "receipt"]) {
    const b = { ...nextTurn, promptId };
    expect(await banner([a], { outcome, full: [a, b], fresh })).toContain("Send it again");
    expect(await banner([a], { outcome, full: [a, { ...b, status: "finished" }], fresh })).toContain(
      "Ask it to continue",
    );
  }
  expect(await banner([a], { outcome, fresh: null })).not.toMatch(noAction);
  expect(await banner([a], { outcome, fresh: { ...fresh, status: "running" } })).not.toMatch(noAction);
});

test("a published receipt retains safe recovery and explicit failure links only", async () => {
  const full = [{ ...ended, promptId: "receipt" }];
  expect(await banner([ended], { full })).toContain("Send it again");
  expect(await banner([{ ...ended, text: "[REDACTED]" }])).not.toContain("Send it again");
  const failure = { ...ended, status: "failed", reason: "auth_expiry" };
  expect(await banner([failure], { metadata: live(active) })).toContain("Reconnect in Models");
});

async function archiveBanner(initial: AgentEvent[], append: AgentEvent[] = []) {
  const cost = { requests: 0, bytes: 0, pages: 1 };
  const rows = initial.map((event, i) => ({ event, cursor: String(i) }));
  const tail = buildEventPage(
    rows.slice(-500).reverse(),
    { direction: "backward", limit: 500, maxBytes: 1048576 },
    rows.length > 500,
    "fixture",
  );
  const visible = (events: AgentEvent[]) =>
    dedupeEvents(events).filter((e) => e.kind !== "other" || e.type !== "usage_report");
  if (!tail.hasMore) return { html: await banner(visible(tail.events), { cost }), cost };
  for (const event of append) rows.push({ event, cursor: String(rows.length) });
  const all: AgentEvent[] = [];
  let hasMore = true;
  for (let i = 0; hasMore && i < MAX_LOG_PAGES; i++) {
    const end = all.length + 500;
    const page = buildEventPage(
      rows.slice(all.length, end),
      { limit: 500, maxBytes: 262144 },
      rows.length > end,
      "fixture",
    );
    all.push(...page.events);
    hasMore = page.hasMore;
    cost.pages++;
  }
  return { html: await banner(visible(tail.events), { cost, full: visible(all), confirmed: { hasMore } }), cost };
}

test("private replacement and filtered tails cannot resurrect an earlier interruption", async () => {
  const b = { ...nextTurn, status: "queued" } as const;
  const hidden = notes.map((e) => ({ ...e, type: "usage_report" }));
  const replacement = { id: b.id, kind: "other", type: "usage_report", at: 201, data: null } as const;
  expect((await archiveBanner([...notes, ended, b], [replacement])).html).not.toMatch(noAction);
  expect((await archiveBanner([ended, ...hidden], [b])).html).not.toMatch(noAction);
  expect((await archiveBanner([ended, ...hidden])).html).toContain("Send it again");
});

test("bounded archive reads render proven recovery through the last complete forward page", async () => {
  const short = await archiveBanner([running, ended]);
  const long = await archiveBanner([running, ...notes, ended]);
  expect(short.html).toContain("Send it again");
  expect(long.html).toContain("Send it again");
  expect(short.cost).toEqual({ requests: 1, pages: 1, bytes: 325 });
  expect(long.cost).toEqual({ requests: 2, pages: 3, bytes: 61015 });
  const hidden = Array.from({ length: 49999 }, (_, i) => ({
    id: String(i),
    kind: "other" as const,
    type: "usage_report",
    at: i,
    data: null,
  }));
  const capped = await archiveBanner([ended, ...hidden, nextTurn]);
  expect(capped.cost).toMatchObject({ requests: 2, pages: 101 });
  expect(capped.html).not.toMatch(noAction);
});

test("first-read activity needs a new resolution or a proven clock inversion", async () => {
  const events = [{ ...running, at: 198 }, ended];
  expect(await banner(events, { metadata: live(active), full: events })).not.toMatch(noAction);
  const b = { ...nextTurn, status: "queued" };
  const metadata = live({ ...active, promptId: b.promptId });
  expect(await banner([ended, b], { metadata, full: [ended, nextTurn] })).toContain("Send it again");
  expect(await banner([ended], { metadata, full: [ended, nextTurn] })).toContain("Send it again");
  expect(await banner([ended], { metadata, full: [ended] })).not.toMatch(noAction);
  expect(await banner([ended, b], { full: [ended, { ...nextTurn, promptId: ended.promptId }] })).not.toMatch(noAction);
});

test("public prompt IDs alone cannot assign a native outcome to a turn", async () => {
  const visible = [{ ...ended, status: "finished" }, nextTurn];
  const outcome = { state: "blocked", reason: "Need input" };
  expect(await banner(visible, { outcome })).toContain("needs your help");
  const fresh = { task_prompt_id: "other-native", task_outcome: null };
  expect(await banner(visible, { outcome, fresh })).toContain("Send it again");
  expect(await banner(visible, { outcome, fresh: { ...fresh, conversation_ids: ["c2"] } })).not.toMatch(noAction);
});

test("a remap cannot consume a separate active receipt or reorder it behind its old terminal event", async () => {
  const events = [running, ended];
  const full = events.map((event) => ({ ...event, promptId: "p2" }));
  expect(await banner(events, { metadata: live({ ...active, promptId: "p2" }), full })).not.toMatch(noAction);
  expect(await banner(events, { metadata: live(active), full })).toContain("Send it again");
  expect(await banner([ended, running], { full: events })).not.toMatch(noAction);
  expect(
    await banner([ended], {
      metadata: { runtimeFailure: { status: "failed", reason: "runtime_failure" } },
      full: [ended],
    }),
  ).not.toMatch(noAction);
});

test.each(["continue", "resend"])("a ready admission clearing native ownership suppresses stale %s", async (action) => {
  const a = { ...ended, status: "finished" };
  const outcome = { state: "blocked", reason: "Need input" };
  const fresh = { task_prompt_id: null, task_outcome: null };
  const full = action === "continue" ? [a] : [a, nextTurn];
  expect(await banner([a], { outcome, full, fresh })).not.toMatch(noAction);
});

test("a later interrupted turn needs ordered resolution of the first active receipt", async () => {
  const tail = [...notes.slice(1), running];
  const b = [{ ...nextTurn, id: "queue", status: "queued" }, { ...nextTurn, id: "run", status: "running" }, nextTurn];
  const metadata = live(active);
  const confirmed = { ...live({ ...active, promptId: "p2", state: "interrupted" }), settled: true };
  const render = (resolution: unknown[]) =>
    banner(tail, { metadata, confirmed, full: [...notes, running, ...resolution, ...b] });
  expect(await render([])).not.toMatch(noAction);
  expect(await render([{ ...ended, status: "finished" }])).toContain("Send it again");
});

test.each([499, 500])("scoped overlap anchors an appended interruption after %i assistant deltas", async (count) => {
  const deltas = notes
    .slice(0, count)
    .map(({ id }) => ({ ...baseEvent, id, kind: "message", text: "x", partial: true, textMode: "delta", tools: [] }));
  const before = [{ ...notes[0], id: "prefix" }, running, ...deltas];
  const tail = before.slice(-500);
  const metadata = live(active);
  expect(await banner(tail, { metadata, full: before })).not.toMatch(noAction);
  for (const at of [201, 199]) {
    expect(await banner(tail, { metadata, full: [...before, { ...ended, at }] })).toContain("Send it again");
  }
});

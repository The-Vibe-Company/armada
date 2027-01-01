import { afterEach, expect, jest, mock, setSystemTime, spyOn, test } from "bun:test";
import { MODEL_CATALOG, modelRateLimit, promptFailureReason, turnModelEvidence } from "@armada/core";
import { type SandboxStatus, sandboxOperations } from "@armada/core/contract";
import { SANDBOX_STATUSES } from "@armada/core/sandbox-statuses";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { useContext, useEffect } from "react";
import { renderToReadableStream, renderToString } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import SandboxesPage from "@/app/(app)/sandboxes/page";
import * as sandboxActions from "@/app/actions/sandboxes";
import { SidebarContent, SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  clearChatCache,
  deleteChatCache,
  getChatCache,
  getChatDraft,
  setChatCache,
  setChatDraft,
  warmChatCache,
} from "@/lib/chat-cache";
import { drivingFailureMessage, SEND_KEY_FIELD, STEER_NO_RUNNING_TURN } from "@/lib/composer";
import * as dockerHosts from "@/lib/data/docker-hosts";
import * as providerSetup from "@/lib/data/provider-setup";
import { readSandboxConversation } from "@/lib/data/sandbox-conversation";
import * as sandboxInventory from "@/lib/data/sandbox-inventory";
import * as sandboxesData from "@/lib/data/sandboxes";
import * as selectedOrg from "@/lib/data/selected-org";
import * as viewer from "@/lib/data/viewer";
import * as env from "@/lib/env";
import { type ChatEvent, isSandboxStatus } from "@/lib/events";
import { LIVE_FLEET_CHANGE_EVENT, LIVE_FLEET_REFRESH_EVENT, type LiveSandboxes } from "@/lib/live-sandbox-view";
import type { SandboxListMetadata } from "@/lib/sandbox-access";
import * as supabase from "@/lib/supabase/server";
import { NavLinks } from "./nav-links";
import { SandboxAttention } from "./sandbox-attention";
import { SandboxAttentionRefresh, SandboxAttentionUpdates } from "./sandbox-attention-actions";
import { SandboxChat, SandboxThreadStateProvider, ThreadSandboxState } from "./sandbox-chat";
import { SandboxLaunchAction } from "./sandbox-launch-action";
import { SandboxListRows } from "./sandbox-list";
import { SandboxListLiveSync } from "./sandbox-list-live-sync";
import { SandboxListTabs } from "./sandbox-list-tabs";
import { SandboxRowMenu } from "./sandbox-row-menu";
import { SandboxState } from "./sandbox-state";
import { type LiveThreadState, ThreadStateSetterContext } from "./sandbox-thread-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const orig = {
  window: globalThis.window,
  document: globalThis.document,
  fetch: globalThis.fetch,
  EventSource: globalThis.EventSource,
  ResizeObserver: globalThis.ResizeObserver,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};
const noop = () => {};
const router = {
  bfcacheId: "",
  back: noop,
  forward: noop,
  refresh: noop,
  push: noop,
  replace: noop,
  prefetch: noop,
} satisfies AppRouterInstance;

afterEach(() => {
  clearChatCache();
  /* oxlint-disable landmines-testing/no-test-doubles -- Restore browser globals in the DOM-free renderer. */
  Object.assign(globalThis, orig);
  /* oxlint-enable landmines-testing/no-test-doubles */
});

function installDom(responder: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, innerWidth = 1280) {
  const windowEvents = new EventTarget();
  const documentEvents = new EventTarget();
  const fakeDocument = Object.assign(documentEvents, {
    hidden: false,
    visibilityState: "visible",
    hasFocus: () => true,
    cookie: "",
  });
  /* oxlint-disable landmines-testing/no-test-doubles -- Supply browser globals and HTTP responses in the DOM-free renderer without sockets or timers. */
  globalThis.window = Object.assign(windowEvents, {
    innerWidth,
    location: { origin: "https://dashboard.test" },
    matchMedia: () => ({ matches: innerWidth < 768, addEventListener: noop, removeEventListener: noop }),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }) as unknown as Window & typeof globalThis;
  globalThis.document = fakeDocument as unknown as Document;
  globalThis.EventSource = undefined as unknown as typeof EventSource;
  globalThis.fetch = Object.assign(responder, { preconnect: orig.fetch.preconnect });
  /* oxlint-enable landmines-testing/no-test-doubles */
  return { windowEvents, documentEvents, fakeDocument };
}

test("Sandbox Attention renders the projected Docker OOM reason and exit code", async () => {
  const attention = await SandboxAttention({
    sandbox: {
      id: "failed-docker",
      status: "failed",
      provider: "docker",
      status_reason: "Docker sandbox startup failed.",
    } as sandboxesData.SandboxDetail,
    viewer: { id: "owner", email: "owner@example.com", token: null },
    startupFailure: Promise.resolve({ reason: "oom_killed", oomKilled: true, exitCode: 137 }),
  });
  const html = renderToString(<AppRouterContext.Provider value={router}>{attention}</AppRouterContext.Provider>);
  expect(html).toContain("Docker sandbox ran out of memory");
  expect(html).toMatch(/Container exit code (?:<!-- -->)?137</);
});

test("attention refresh follows wake and stop reported by the live thread", async () => {
  let refreshes = 0;
  const viewRouter = { ...router, refresh: () => ++refreshes };
  function StatusDriver({ status }: { status: LiveThreadState["status"] }) {
    const setLive = useContext(ThreadStateSetterContext);
    useEffect(() => {
      setLive?.({ status, idlePaused: false, statusMessage: null, hasLiveStatus: true, turnRunning: false });
    }, [setLive, status]);
    return null;
  }
  const render = (status: LiveThreadState["status"]) => (
    <AppRouterContext.Provider value={viewRouter}>
      <SandboxThreadStateProvider>
        <StatusDriver status={status} />
        <SandboxAttentionUpdates initialStatus="stopped" />
      </SandboxThreadStateProvider>
    </AppRouterContext.Provider>
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(render("stopped"));
  });
  expect(renderer.root.findAllByType(SandboxAttentionRefresh)).toHaveLength(0);
  await act(async () => renderer.update(render("ready")));
  expect(renderer.root.findAllByType(SandboxAttentionRefresh)).toHaveLength(1);
  expect(refreshes).toBe(1);
  for (const status of ["stopped", "failed", "deleted"] as const) {
    await act(async () => renderer.update(render(status)));
    expect(renderer.root.findAllByType(SandboxAttentionRefresh)).toHaveLength(0);
  }
  expect(refreshes).toBe(3);
  await act(async () => renderer.unmount());
});

test("SandboxState shows green pulsing Working across working states and never on idle or non-working states", () => {
  const workingCases: Parameters<typeof SandboxState>[0][] = [
    { status: "ready", activityLabel: "Working" },
    { status: "running" },
    { status: "starting", activityLabel: "Working" },
    { status: "stopped", activityLabel: "Working" },
    { status: "ready", viewerOwns: false, activityLabel: "Working" },
    { status: "stopped", idlePaused: true, expiresAt: "2099-01-01T00:00:00Z", activityLabel: "Working" },
  ];
  for (const props of workingCases) {
    const html = renderToString(<SandboxState {...props} />);
    expect(html).toContain(">Working<");
    expect(html).toContain('data-pulse="true"');
    expect(html).toContain("motion-safe:animate-live");
    expect(html).toContain("bg-success");
    expect(html).not.toContain("border-muted-foreground");
    expect(html).not.toContain("bg-muted-foreground/60");
  }
  const idleCases: [string, Parameters<typeof SandboxState>[0], string][] = [
    ["Ready", { status: "ready", readyLabel: "Ready" }, "bg-muted-foreground/60"],
    ["Waiting for you", { status: "ready", readyLabel: "Waiting for you" }, "bg-warning"],
    ["Waiting", { status: "ready", viewerOwns: false, readyLabel: "Ready" }, "bg-muted-foreground/60"],
    ["Finished", { status: "ready", readyLabel: "Finished" }, "bg-muted-foreground/60"],
    ["Working", { status: "running", statusMessage: "Waiting for a free agent slot" }, "bg-muted-foreground/60"],
    ["Stopped", { status: "stopped" }, "border-muted-foreground"],
    ["Paused", { status: "stopped", idlePaused: true, expiresAt: "2099-01-01T00:00:00Z" }, "border-muted-foreground"],
  ];
  for (const [label, props, expectedDot] of idleCases) {
    const html = renderToString(<SandboxState {...props} />);
    expect(html).toContain(`>${label}<`);
    expect(html).toContain(expectedDot);
    expect(html).not.toContain("bg-success");
    expect(html).not.toContain("data-pulse");
  }
  for (const [label, status] of [
    ["Starting", "starting"],
    ["Stopping", "stopping"],
  ] as const) {
    const html = renderToString(<SandboxState status={status} />);
    expect(html).toContain(`>${label}<`);
    expect(html).toContain('data-pulse="true"');
    expect(html).toContain("bg-muted-foreground/60");
  }
  const deletedHtml = renderToString(<SandboxState status="deleted" />);
  expect(deletedHtml).toContain(">Deleted<");
  expect(deletedHtml).toContain("border-muted-foreground");
  expect(deletedHtml).not.toContain("data-pulse");
});

test("NavLinks skips redundant SSR mount poll, broadcasts live fingerprint changes, and syncs /sandboxes", async () => {
  const responses: LiveSandboxes["rows"][] = [
    [
      { id: "s1", label: "modal-working", status: "ready", working: true },
      { id: "s2", label: "starting-queued", status: "starting", working: true },
      { id: "s3", label: "stopped-waking", status: "stopped", working: true },
      { id: "s4", label: "modal-idle", status: "ready", working: false },
    ],
    [
      { id: "s1", label: "modal-working", status: "ready", working: true },
      { id: "s2", label: "starting-queued", status: "starting", working: true },
      { id: "s3", label: "stopped-waking", status: "stopped", working: true },
      { id: "s4", label: "modal-idle", status: "ready", working: false },
    ],
    [{ id: "s1", label: "modal-working", status: "ready", working: false }],
  ];
  const urls: string[] = [];
  let refreshes = 0;
  const spyRouter = { ...router, refresh: () => (refreshes += 1) } satisfies AppRouterInstance;
  const { windowEvents, documentEvents } = installDom(async (input) => {
    urls.push(String(input));
    const rows = responses[Math.min(urls.length - 1, responses.length - 1)]!;
    return Response.json(rows, { headers: { "X-Live-Count": String(rows.length) } });
  });
  const view = () => (
    <TooltipProvider>
      <AppRouterContext.Provider value={spyRouter}>
        <PathnameContext.Provider value="/sandboxes">
          <SidebarProvider>
            <NavLinks
              organizationId="org-1"
              initialLive={{
                total: 1,
                rows: [{ id: "s1", label: "modal-working", status: "ready", working: false }],
              }}
            />
            <SandboxListLiveSync organizationId="org-1" />
          </SidebarProvider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    </TooltipProvider>
  );
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(view());
    });
    const navOutput = () => renderer.root.findByType(SidebarContent).props.children;
    const initialOutput = navOutput();
    expect(urls).toEqual([]);
    expect(refreshes).toBe(0);
    expect(renderer.root.findByProps({ href: "/sandboxes/s1" }).props.title).toBe("modal-working · Waiting for you");
    await act(async () => {
      windowEvents.dispatchEvent(new Event("focus"));
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(urls).toEqual(["/api/fleet/live?organizationId=org-1"]);
    expect(refreshes).toBe(1);
    expect(renderer.root.findByProps({ href: "/sandboxes/s1" }).props.title).toBe("modal-working · Working");
    expect(renderer.root.findByProps({ href: "/sandboxes/s2" }).props.title).toBe("starting-queued · Working");
    expect(renderer.root.findByProps({ href: "/sandboxes/s3" }).props.title).toBe("stopped-waking · Working");
    const idleLink = renderer.root.findByProps({ href: "/sandboxes/s4" });
    expect(idleLink.props.title).toBe("modal-idle · Waiting for you");
    expect(renderer.root.findAllByProps({ "data-pulse": true })).toHaveLength(3);
    expect(idleLink.findAllByProps({ "data-pulse": true })).toHaveLength(0);
    const changedOutput = navOutput();
    expect(changedOutput).not.toBe(initialOutput);
    await act(async () => {
      windowEvents.dispatchEvent(new CustomEvent(LIVE_FLEET_REFRESH_EVENT));
    });
    expect(urls).toHaveLength(2);
    expect(navOutput()).toBe(changedOutput);
    expect(refreshes).toBe(1);
    await act(async () => renderer.update(view()));
    const reseededOutput = navOutput();
    expect(reseededOutput).not.toBe(changedOutput);
    expect(renderer.root.findByProps({ href: "/sandboxes/s1" }).props.title).toBe("modal-working · Waiting for you");
    await act(async () => {
      windowEvents.dispatchEvent(new Event("focus"));
    });
    expect(urls).toHaveLength(2);
    await act(async () => {
      windowEvents.dispatchEvent(new CustomEvent(LIVE_FLEET_REFRESH_EVENT));
    });
    expect(urls).toHaveLength(3);
    expect(navOutput()).toBe(reseededOutput);
    expect(refreshes).toBe(1);
    expect(renderer.root.findByProps({ href: "/sandboxes/s1" }).props.title).toBe("modal-working · Waiting for you");
    await act(async () => {
      windowEvents.dispatchEvent(new CustomEvent(LIVE_FLEET_CHANGE_EVENT, { detail: { organizationId: "org-2" } }));
    });
    expect(refreshes).toBe(1);
  } finally {
    await act(async () => renderer?.unmount());
  }

  const mobileUrls: string[] = [];
  installDom(async (input) => {
    mobileUrls.push(String(input));
    return Response.json([], { headers: { "X-Live-Count": "0" } });
  }, 390);
  let mobileRenderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      mobileRenderer = create(
        <TooltipProvider>
          <AppRouterContext.Provider value={router}>
            <PathnameContext.Provider value="/sandboxes">
              <SidebarProvider>
                <NavLinks organizationId="org-1" initialLive={null} />
              </SidebarProvider>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>
        </TooltipProvider>,
      );
    });
    expect(mobileUrls).toEqual([]);
  } finally {
    await act(async () => mobileRenderer?.unmount());
  }
});

test("ThreadSandboxState live-updates between Working and Ready as turns start and finish on a ready sandbox", async () => {
  const mkPage = (status: string, state: string, cursor: string, backward = false) => ({
    status,
    usageRevision: "rev-1",
    configured: true,
    cursor,
    hasMore: false,
    backward,
    statusMessage: null,
    prompt: { state, conversationId: "conv-1" },
    events: [],
  });
  const pages = [
    mkPage("running", "running", "1", true),
    mkPage("ready", "finished", "2"),
    mkPage("ready", "running", "3"),
    mkPage("stopped", "queued", "4"),
  ];
  let i = 0;
  let policyRefreshes = 0;
  let refreshes = 0;
  const { windowEvents, documentEvents, fakeDocument } = installDom(async () =>
    Response.json(pages[Math.min(i++, pages.length - 1)]),
  );
  windowEvents.addEventListener(LIVE_FLEET_REFRESH_EVENT, () => {
    refreshes += 1;
  });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <AppRouterContext.Provider value={{ ...router, refresh: () => ++policyRefreshes }}>
        <SandboxThreadStateProvider>
          <header>
            <ThreadSandboxState
              viewerOwns
              status="running"
              statusMessage="Waiting for a free agent slot"
              readyLabel="Ready"
            />
          </header>
          <SandboxChat
            orgId="org-1"
            sandboxId="11111111-1111-4111-8111-111111111111"
            currentConversation="conv-1"
            initialStatus="running"
            applicationSecretTainted={false}
            live
            harness="codex"
            catalog={MODEL_CATALOG}
            launchedModel={null}
            configured
            pinnedModel
          />
        </SandboxThreadStateProvider>
      </AppRouterContext.Provider>,
    );
  });
  const headerText = () =>
    renderer.root
      .findByType("header")
      .findAll((node) => node.children.some((c) => typeof c === "string"))
      .flatMap((node) => node.children.filter((c): c is string => typeof c === "string"))
      .join("");
  const pulses = () => renderer.root.findByType("header").findAllByProps({ "data-pulse": true }).length;
  const pollNext = () =>
    act(async () => {
      fakeDocument.hidden = true;
      documentEvents.dispatchEvent(new Event("visibilitychange"));
      fakeDocument.hidden = false;
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });

  expect(headerText()).toBe("Working");
  expect(pulses()).toBe(1);
  expect(renderer.root.findByType("header").findAllByType("span")[0]?.props.title).toBeUndefined();
  expect(refreshes).toBe(0);
  await pollNext();
  expect(headerText()).toBe("Ready");
  expect(pulses()).toBe(0);
  expect(refreshes).toBe(1);
  await pollNext();
  expect(headerText()).toBe("Working");
  expect(pulses()).toBe(1);
  expect(refreshes).toBe(2);
  expect(JSON.stringify(renderer.toJSON())).toContain('"Interrupt"');
  await pollNext();
  expect(headerText()).toBe("Working");
  expect(pulses()).toBe(1);
  expect(JSON.stringify(renderer.toJSON())).not.toContain('"Interrupt"');
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Steer the running turn");
  expect(policyRefreshes).toBe(1);
  expect(renderer.root.findAllByProps({ "data-chat-composer": "" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

const CLIPPING_CLASSES = new Set([
  "truncate",
  "overflow-hidden",
  "overflow-x-hidden",
  "overflow-y-hidden",
  "overflow-clip",
  "overflow-x-clip",
  "overflow-y-clip",
]);

function hasClippingClass(className: string | undefined) {
  return (className ?? "").split(/\s+/).some((token) => CLIPPING_CLASSES.has(token.split(":").at(-1) ?? ""));
}

function enclosingClassesFor(html: string, marker: string) {
  const index = html.indexOf(marker);
  expect(index).toBeGreaterThan(-1);
  const tagEnd = html.indexOf(">", index);
  expect(tagEnd).toBeGreaterThan(index);
  const stack: { tag: string; className: string }[] = [];
  const tagPattern = /<(\/?)([a-z0-9-]+)([^>]*)>/gi;
  for (const match of html.slice(0, tagEnd + 1).matchAll(tagPattern)) {
    const [, closing, tag, attrs] = match;
    if (!tag || attrs?.endsWith("/")) continue;
    if (closing) {
      while (stack.length > 0 && stack.pop()?.tag !== tag) {}
      continue;
    }
    const classMatch = attrs?.match(/\bclass="([^"]*)"/);
    stack.push({ tag, className: classMatch?.[1] ?? "" });
  }
  return stack.map((entry) => entry.className);
}

test("/sandboxes status cell keeps the pulsing Working halo unclipped while truncating label text and LifecycleHint", async () => {
  const createdAt = "2025-01-01T00:00:00Z";
  const org = { id: "org-1", name: "Example", created_at: createdAt };
  const membership = { org, role: "admin" } as const;
  const row: SandboxListMetadata = {
    id: "11111111-1111-4111-8111-111111111111",
    orgId: org.id,
    ownerId: "user-1",
    provider: "modal",
    providerSandboxId: "sb-working",
    harness: "codex",
    model: "gpt-5",
    reasoningEffort: null,
    status: "ready",
    createdAt,
    stoppedAt: null,
    expiresAt: "2024-12-31T23:00:00Z",
    effectiveTtlSeconds: 3600,
    machineSize: "medium",
    taskOutcome: null,
    preservationNote: null,
    displayLabel: "Working sandbox",
    canOpen: true,
    canManage: true,
  };
  try {
    let nextInventory: Awaited<ReturnType<typeof sandboxInventory.loadSandboxInventory>> = {
      rows: [row],
      total: 1,
      inventoryTotal: 1,
      skipped: 0,
      facets: {
        status: new Map([["ready", 1]]),
        provider: new Map([["modal", 1]]),
        harness: new Map([["codex", 1]]),
        model: new Map([["gpt-5", 1]]),
        owner: new Map([["user-1", 1]]),
        size: new Map([["medium", 1]]),
      },
      activity: "all",
      counts: { all: 1, active: 1, need: 0, stopped: 0, failed: 0 },
      page: 1,
      workingIds: new Set([row.id]),
      waitingIds: new Set(),
      now: new Date(createdAt),
    };
    let nextSetup: Awaited<ReturnType<typeof providerSetup.readProviderSetup>> = {
      state: "ready",
      status: { org: { ...org, role: "admin" }, ready: true, providers: [{ provider: "modal", configured: true }] },
    };
    let nextHosts: Awaited<ReturnType<typeof dockerHosts.readSelectedDockerHosts>> = { state: "disabled" };
    /* oxlint-disable landmines-testing/no-test-doubles -- Supply authenticated /sandboxes page reads without a Next request, control API, or database. */
    spyOn(viewer, "requireViewer").mockResolvedValue({ id: "user-1", email: "user@example.com", token: "test" });
    spyOn(viewer, "memberDirectory").mockResolvedValue(new Map([["user-1", "user@example.com"]]));
    spyOn(selectedOrg, "selectedOrganization").mockResolvedValue(membership);
    spyOn(supabase, "createClient").mockResolvedValue({} as supabase.Supabase);
    spyOn(env, "mcpUrl").mockReturnValue(null);
    const setupSpy = spyOn(providerSetup, "readProviderSetup").mockImplementation(async () => nextSetup);
    const hostsSpy = spyOn(dockerHosts, "readSelectedDockerHosts").mockImplementation(async () => nextHosts);
    spyOn(sandboxInventory, "listSandboxMetadata").mockResolvedValue({ inventory: [row], skipped: 0 });
    spyOn(sandboxInventory, "loadSandboxInventory").mockImplementation(async () => nextInventory);
    spyOn(sandboxesData, "listSandboxEnrichment").mockResolvedValue(new Map());
    /* oxlint-enable landmines-testing/no-test-doubles */

    const renderPage = async (onError?: (error: unknown) => void) => {
      const stream = await renderToReadableStream(
        <TooltipProvider>
          <AppRouterContext.Provider value={router}>
            <PathnameContext.Provider value="/sandboxes">
              <SearchParamsContext.Provider value={new URLSearchParams()}>
                <SandboxesPage searchParams={Promise.resolve({})} />
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>
        </TooltipProvider>,
        onError ? { onError } : undefined,
      );
      await stream.allReady;
      return new Response(stream).text();
    };

    const html = await renderPage();
    const articleMatch = html.match(/<article\b[\s\S]*?<\/article>/);
    expect(articleMatch).not.toBeNull();
    const articleHtml = articleMatch![0];

    expect(articleHtml).toContain('data-pulse="true"');
    expect(articleHtml).toContain("motion-safe:animate-live");
    for (const className of enclosingClassesFor(articleHtml, 'data-pulse="true"')) {
      expect(hasClippingClass(className)).toBe(false);
    }
    expect(html).not.toContain("overflow-hidden");
    expect(articleHtml).toMatch(/<span[^>]*class="[^"]*\btruncate\b[^"]*"[^>]*>Working<\/span>/);
    expect(articleHtml).toMatch(
      /<p[^>]*class="[^"]*\btruncate\b[^"]*"[^>]*data-lifecycle="overdue"[^>]*>Past deadline<\/p>/,
    );
    expect(articleHtml).toContain('data-provider-mark-slot="true"');
    expect(articleHtml).not.toContain("Details for");
    expect(articleHtml).not.toContain("hover:underline");
    expect(articleHtml).not.toContain("Model not reported");
    expect(articleHtml).not.toContain("No usage yet");
    expect(articleHtml).not.toContain("Not recorded");
    expect(html).toContain("1 working");
    expect(html).not.toContain('aria-label="Sandbox scope"');
    expect(setupSpy).toHaveBeenCalledTimes(0);
    expect(hostsSpy).toHaveBeenCalledTimes(0);

    nextInventory = {
      ...nextInventory,
      rows: [],
      total: 0,
      inventoryTotal: 0,
      facets: {
        status: new Map(),
        provider: new Map(),
        harness: new Map(),
        model: new Map(),
        owner: new Map(),
        size: new Map(),
      },
      counts: { all: 0, active: 0, need: 0, stopped: 0, failed: 0 },
      workingIds: new Set(),
    };
    await renderPage();
    expect(setupSpy).toHaveBeenCalledTimes(1);
    expect(hostsSpy).toHaveBeenCalledTimes(0);

    nextSetup = {
      state: "pending",
      status: { org: { ...org, role: "admin" }, ready: false, providers: [] },
    };
    nextHosts = {
      state: "ready",
      list: {
        placement: true,
        skipped: 0,
        hosts: [
          {
            id: "host-1",
            name: "workstation",
            state: "online",
            createdAt,
            lastSeenAt: createdAt,
            revokedAt: null,
            version: null,
            protocol: 1,
            upgradeRequired: false,
            sandboxes: 0,
          },
        ],
      },
    };
    const dockerEmptyHtml = await renderPage();
    expect(dockerEmptyHtml).toContain("No sandboxes yet");
    expect(setupSpy).toHaveBeenCalledTimes(2);
    expect(hostsSpy).toHaveBeenCalledTimes(1);

    nextHosts = { state: "disabled" };
    const redirectErrors: unknown[] = [];
    await renderPage((error) => {
      redirectErrors.push(error);
    });
    expect(redirectErrors).toEqual([
      expect.objectContaining({ digest: expect.stringContaining("NEXT_REDIRECT;replace;/providers/cloud;") }),
    ]);
    expect(setupSpy).toHaveBeenCalledTimes(3);
    expect(hostsSpy).toHaveBeenCalledTimes(2);

    nextSetup = {
      state: "ready",
      status: { org: { ...org, role: "admin" }, ready: true, providers: [{ provider: "modal", configured: true }] },
    };
    const dockerRow: SandboxListMetadata = { ...row, provider: "docker" };
    nextInventory = {
      ...nextInventory,
      rows: [dockerRow],
      total: 1,
      inventoryTotal: 1,
      facets: {
        status: new Map([["ready", 1]]),
        provider: new Map([["docker", 1]]),
        harness: new Map([["codex", 1]]),
        model: new Map([["gpt-5", 1]]),
        owner: new Map([["user-1", 1]]),
        size: new Map([["medium", 1]]),
      },
      counts: { all: 1, active: 1, need: 0, stopped: 0, failed: 0 },
    };
    await renderPage();
    expect(setupSpy).toHaveBeenCalledTimes(3);
    expect(hostsSpy).toHaveBeenCalledTimes(3);
  } finally {
    mock.restore();
  }
});

function mountChat(
  sandboxId: string,
  initialStatus: "ready" | "running",
  routerOverride: AppRouterInstance = router,
  createNodeMock?: (el: { type: unknown }) => unknown,
) {
  return create(chatTree(sandboxId, initialStatus, routerOverride), createNodeMock ? { createNodeMock } : undefined);
}

function chatTree(
  sandboxId: string,
  initialStatus: SandboxStatus["status"],
  routerOverride: AppRouterInstance,
  currentConversation: string | null = "c1",
  harness: "claude" | "codex" = "claude",
  lifecycle?: { expiresAt: string; initialIdlePaused?: boolean },
) {
  return (
    <AppRouterContext.Provider value={routerOverride}>
      <SandboxThreadStateProvider>
        <header>
          <ThreadSandboxState viewerOwns status={initialStatus} readyLabel="Ready" />
        </header>
        <SandboxChat
          key={sandboxId}
          orgId="org-1"
          sandboxId={sandboxId}
          currentConversation={currentConversation ?? undefined}
          initialStatus={initialStatus}
          {...lifecycle}
          live
          harness={harness}
          catalog={MODEL_CATALOG}
          launchedModel={null}
          configured
          pinnedModel
        />
      </SandboxThreadStateProvider>
    </AppRouterContext.Provider>
  );
}

test("SandboxChat connects SSE cursor=tail in parallel with history, stitches buffered inline frames, pauses polling, and avoids router.refresh", async () => {
  const sandboxId = "22222222-2222-4222-8222-222222222222";
  const streams: Array<{
    url: string;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (message: { lastEventId: string; data: string }) => void;
  }> = [];
  class FakeEventSource {
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (message: { lastEventId: string; data: string }) => void;
    constructor(readonly url: string) {
      streams.push(this);
    }
    close() {}
  }
  let resolveHistory!: (response: Response) => void;
  const fetchedUrls: string[] = [];
  const scheduledPolls: number[] = [];
  let refreshCalls = 0;
  installDom(async (input) => {
    fetchedUrls.push(String(input));
    if (fetchedUrls.length === 1)
      return new Promise<Response>((resolve) => {
        resolveHistory = resolve;
      });
    return Response.json({
      status: "ready",
      configured: true,
      cursor: `ar1_${sandboxId}_3`,
      hasMore: false,
      events: [],
    });
  });
  /* oxlint-disable landmines-testing/no-test-doubles -- Supply deterministic EventSource and timer spy in the DOM-free renderer. */
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  const origSetTimeout = globalThis.setTimeout;
  const spyRouter = { ...router, refresh: () => (refreshCalls += 1) } satisfies AppRouterInstance;
  globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 1_000 || delay === 3_000) scheduledPolls.push(delay);
    return origSetTimeout(fn, delay, ...args);
  }) as unknown as typeof setTimeout;
  /* oxlint-enable landmines-testing/no-test-doubles */

  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(sandboxId, "running", spyRouter);
    });
    expect(streams[0]!.url).toBe(`/api/v1/events?sandbox=${sandboxId}&cursor=tail`);
    expect(fetchedUrls).toHaveLength(1);

    await act(async () => {
      streams[0]!.onopen!();
      streams[0]!.onmessage!({
        lastEventId: "10",
        data: JSON.stringify({
          id: "10",
          sandboxId,
          sequence: "2",
          kind: "runtime_event",
          event: { id: "ev-2", at: 2, kind: "message", text: "early inline reply", partial: false, tools: [] },
        }),
      });
    });
    expect(JSON.stringify(renderer.toJSON())).not.toContain("early inline reply");

    await act(async () => {
      resolveHistory(
        Response.json({
          status: "running",
          configured: true,
          cursor: `ar1_${sandboxId}_1`,
          hasMore: false,
          backward: true,
          prompt: { state: "running", conversationId: "c1" },
          events: [
            { id: "ev-1", at: 1, kind: "prompt", text: "hi", status: "running", promptId: "p1", conversationId: "c1" },
          ],
        }),
      );
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("early inline reply");
    expect(fetchedUrls).toHaveLength(1);
    expect(scheduledPolls).toEqual([]);

    await act(async () => {
      streams[0]!.onmessage!({
        lastEventId: "11",
        data: JSON.stringify({
          id: "11",
          sandboxId,
          sequence: "3",
          kind: "runtime_event",
          event: {
            id: "ev-3",
            at: 3,
            kind: "prompt",
            text: "hi",
            status: "finished",
            promptId: "p1",
            conversationId: "c1",
          },
        }),
      });
      streams[0]!.onmessage!({
        lastEventId: "12",
        data: JSON.stringify({
          id: "12",
          sandboxId,
          sequence: null,
          kind: "transition",
          status: "ready",
          statusReason: null,
        }),
      });
    });
    expect(fetchedUrls).toHaveLength(1);
    expect(refreshCalls).toBe(0);
    expect(scheduledPolls).toEqual([]);
    expect(renderer.root.findByType("header").findAllByProps({ "data-pulse": true })).toHaveLength(0);

    await act(async () => {
      streams[0]!.onmessage!({
        lastEventId: "13",
        data: JSON.stringify({
          id: "13",
          sandboxId,
          sequence: "1",
          kind: "runtime_event",
          event: {
            id: "ev-1",
            at: 1,
            kind: "prompt",
            text: "hi",
            status: "running",
            promptId: "p1",
            conversationId: "c1",
          },
        }),
      });
    });
    expect(renderer.root.findByType("header").findAllByProps({ "data-pulse": true })).toHaveLength(0);

    await act(async () => {
      streams[0]!.onerror!();
    });
    expect(scheduledPolls).toEqual([3_000]);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    await act(async () => renderer.unmount());
  }
});

function installChatStreams() {
  const streams: FakeEventSource[] = [];
  class FakeEventSource {
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (message: { lastEventId: string; data: string }) => void;
    constructor(readonly url: string) {
      streams.push(this);
    }
    close() {}
  }
  /* oxlint-disable landmines-testing/no-test-doubles -- Supply deterministic EventSource for mounted conversation reads. */
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  /* oxlint-enable landmines-testing/no-test-doubles */

  return streams;
}

test("SandboxChat runs a catch-up read when a cursor=tail stream opens after history already synced", async () => {
  const sandboxId = "44444444-4444-4444-8444-444444444444";
  const fetchedUrls: string[] = [];
  installDom(async (input) => {
    fetchedUrls.push(String(input));
    return Response.json({
      status: "ready",
      configured: true,
      cursor: `ar1_${sandboxId}_${fetchedUrls.length}`,
      hasMore: false,
      backward: fetchedUrls.length === 1,
      prompt: { state: "finished", conversationId: "c1" },
      events:
        fetchedUrls.length === 2
          ? [{ id: "ev-gap", at: 2, kind: "message", text: "caught up", partial: false, tools: [] }]
          : [],
    });
  });
  const streams = installChatStreams();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(sandboxId, "ready", router);
    });
    expect(fetchedUrls).toHaveLength(1);
    await act(async () => {
      streams[0]!.onopen!();
    });
    expect(fetchedUrls).toHaveLength(2);
    expect(JSON.stringify(renderer.toJSON())).toContain("caught up");
  } finally {
    await act(async () => renderer.unmount());
  }
});

function holdComposerActions() {
  let resolveSend!: (result: { ok: true; message: string; promptId?: string } | { ok: false; error: string }) => void;
  let resolveSteer!: (result: { ok: true; message: string } | { ok: false; error: string }) => void;
  let resolveInterrupt!: (result: { ok: true; message: string } | { ok: false; error: string }) => void;
  const sentKeys: string[] = [];
  /* oxlint-disable landmines-testing/no-test-doubles -- Control server action settlement timing to assert 0ms optimistic UI state. */
  spyOn(sandboxActions, "sendToSandbox").mockImplementation(async (_prev, data) => {
    sentKeys.push(String(data.get(SEND_KEY_FIELD) ?? ""));
    return new Promise((resolve) => {
      resolveSend = resolve;
    });
  });
  const steer = spyOn(sandboxActions, "steerSandbox").mockImplementation(
    async () =>
      new Promise((resolve) => {
        resolveSteer = resolve;
      }),
  );
  spyOn(sandboxActions, "interruptSandbox").mockImplementation(
    async () =>
      new Promise((resolve) => {
        resolveInterrupt = resolve;
      }),
  );
  /* oxlint-enable landmines-testing/no-test-doubles */
  return {
    sentKeys,
    steer,
    resolveSend: (result: Parameters<typeof resolveSend>[0]) => resolveSend(result),
    resolveSteer: (result: Parameters<typeof resolveSteer>[0]) => resolveSteer(result),
    resolveInterrupt: (result: Parameters<typeof resolveInterrupt>[0]) => resolveInterrupt(result),
  };
}

test("SandboxChat reuses an uncertain send key only for an identical explicit retry", async () => {
  installDom(async () => new Promise<Response>(() => {}));
  const { sentKeys, resolveSend } = holdComposerActions();
  const unknown = { ok: false as const, error: drivingFailureMessage({ code: "outcome_unknown", message: "" }, true) };
  let renderer!: ReactTestRenderer;
  const field = () => renderer.root.findByType("textarea").props;
  const edit = (value: string) => act(async () => field().onChange({ target: { value } }));
  const submit = () => act(async () => field().onKeyDown({ key: "Enter", preventDefault: noop }));
  try {
    await act(async () => {
      renderer = mountChat("33333333-3333-4333-8333-333333333333", "ready", router, (el) =>
        el.type === "form" ? {} : null,
      );
    });
    await edit("Continue");
    await submit();
    await act(async () => resolveSend(unknown));
    expect(field().value).toBe("");
    await edit("Con");
    await edit("Continue");
    expect(sentKeys).toHaveLength(1);
    await submit();
    expect(sentKeys[1]).toBe(sentKeys[0]);
    await edit("Other work");
    await act(async () => resolveSend(unknown));
    expect(field().value).toBe("Other work");
    await submit();
    expect(sentKeys[2]).not.toBe(sentKeys[1]);
    await act(async () => resolveSend({ ok: true, message: "Sent.", promptId: "accepted" }));
    await edit("Other work");
    await submit();
    expect(sentKeys).toHaveLength(4);
    expect(sentKeys[3]).not.toBe(sentKeys[2]);
    await act(async () => resolveSend(unknown));
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

const replaySandbox = "33333333-3333-4333-8333-333333333333";

function promptEvent(promptId: string, status = "running") {
  return { id: "ev-1", at: 1, kind: "prompt", text: "Continue", status, promptId, conversationId: "c1" };
}

function replayComposer(renderer: ReactTestRenderer) {
  const field = () => renderer.root.findByType("textarea").props;
  return {
    field,
    enter: () => act(async () => field().onKeyDown({ key: "Enter", preventDefault: noop })),
    edit: (value: string) => act(async () => field().onChange({ target: { value } })),
    send: () =>
      act(async () => {
        const button = renderer.root
          .findAllByType("button")
          .find(({ props }) => props["aria-label"] === "Send as new turn" || props.title?.startsWith("Send ·"));
        expect(button!.props.disabled).toBe(false);
        button!.props.onClick();
      }),
  };
}

function installReplayAction(provider: "docker" | "modal" = "docker") {
  const sendAction = sandboxActions.sendToSandbox;
  const steerAction = sandboxActions.steerSandbox;
  /* oxlint-disable landmines-testing/no-test-doubles -- Supply the hidden sandbox input and viewer context for the real action in the DOM-free renderer. */
  spyOn(sandboxActions, "sendToSandbox").mockImplementation((prev, data) => {
    data.set("sandbox", replaySandbox);
    return sendAction(prev, data);
  });
  spyOn(sandboxActions, "steerSandbox").mockImplementation((prev, data) => {
    data.set("sandbox", replaySandbox);
    return steerAction(prev, data);
  });
  spyOn(viewer, "requireViewer").mockResolvedValue({ id: "owner", email: "owner@example.test", token: "viewer" });
  spyOn(env, "mcpUrl").mockReturnValue("https://dashboard.test");
  spyOn(viewer, "readViewer").mockResolvedValue({ id: "owner", email: "owner@example.test", token: "viewer" });
  spyOn(selectedOrg, "selectedOrganization").mockResolvedValue({
    org: { id: "org-1", name: "Org", created_at: "2026-01-01" },
    role: "admin",
  });
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: { provider, runtime_transport: "dialout", harness: "codex", status: "ready" } }),
  };
  spyOn(supabase, "createClient").mockResolvedValue({
    from: () => query,
    rpc: async () => ({ data: "ready" }),
  } as unknown as supabase.Supabase);
  spyOn(sandboxesData, "getSandbox").mockResolvedValue({
    id: replaySandbox,
    owner_id: "owner",
    provider,
    runtime_transport: "dialout",
    durableBacking: "ordinary",
  } as sandboxesData.SandboxDetail);
  /* oxlint-enable landmines-testing/no-test-doubles */
}

test.each(["history first", "refusal first", "edited after refusal", "different send"])(
  "SandboxChat reconciles a drain refusal with confirmed delivery (%s)",
  async (order) => {
    const keys: string[] = [];
    const delayed = Promise.withResolvers<Response>();
    let events: unknown[] = [];
    const { documentEvents } = installDom(async (input, init) => {
      if (!String(input).endsWith("/sandbox/send"))
        return Response.json({ status: "ready", events, backward: true, hasMore: false });
      keys.push(JSON.parse(String(init?.body)).request_id);
      if (keys.length === 2) return delayed.promise;
      throw new TypeError("lost reply");
    });
    installReplayAction();
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
      });
      const { edit, field, send } = replayComposer(renderer);
      await edit("Continue");
      await send();
      const first = keys[0]!;
      const distinct = order === "different send";
      await edit(distinct ? "Other work" : "Continue");
      await send();
      expect(keys[1] === first).toBe(!distinct);
      const confirm = () =>
        act(async () => {
          events = [promptEvent(first, "finished")];
          documentEvents.dispatchEvent(new Event("visibilitychange"));
        });
      const guidance = "Armada could not accept your message. Try again in a few seconds.";
      if (order === "history first") await confirm();
      await act(async () => delayed.resolve(Response.json({ error: "temporarily_unavailable" }, { status: 503 })));
      if (order !== "history first") {
        expect(JSON.stringify(renderer.toJSON())).toContain(guidance);
        if (order === "edited after refusal") {
          await edit("Next");
          await edit("Continue");
        }
        await confirm();
      }
      const expected = distinct ? "Other work" : order === "edited after refusal" ? "Continue" : "";
      expect(field().value).toBe(expected);
      expect(getChatDraft("org-1", replaySandbox)).toBe(expected);
      expect(JSON.stringify(renderer.toJSON()).includes(guidance)).toBe(distinct);
      expect(keys).toHaveLength(2);
      await edit(distinct ? "Other work" : "Continue");
      await send();
      expect(keys[2] === keys[1]).toBe(distinct);
    } finally {
      mock.restore();
      await act(async () => renderer?.unmount());
    }
  },
);

const expired = "Queued prompt could not start before its dispatch budget expired.";
const uncertain = "Dispatch outcome uncertain; inspect sandbox history before resending.";

function dockerReads(failLogs = false) {
  const cursors: (string | null)[] = [];
  const targets: (string | undefined)[] = [];
  const live: { prompt?: SandboxStatus["prompt"]; events: (ReturnType<typeof promptEvent> | ChatEvent)[] } = {
    events: [],
  };
  const receipt: { prompt: SandboxStatus["prompt"]; statusMessage: string | null; missing?: boolean } = {
    prompt: null,
    statusMessage: null,
  };
  async function read(input: RequestInfo | URL, init?: RequestInit) {
    const url = new URL(String(input));
    const metadata = {
      status: "ready",
      statusMessage: receipt.statusMessage,
      prompt: sandboxOperations.sandboxStatus.output.shape.prompt.parse(receipt.prompt),
    };
    if (url.pathname.endsWith("/sandbox/status")) {
      targets.push(JSON.parse(String(init?.body)).prompt_id);
      if (receipt.missing) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json(metadata);
    }
    if (url.pathname.endsWith("/logs/read")) {
      const cursor = JSON.parse(String(init?.body)).cursor ?? null;
      cursors.push(cursor);
      if (failLogs && receipt.prompt) return new Response(null, { status: 502 });
      const threadStatus =
        live.prompt !== undefined
          ? { status: live.prompt ? "running" : "ready", statusMessage: null, prompt: live.prompt }
          : receipt.statusMessage
            ? { status: "ready", statusMessage: null, prompt: null }
            : metadata;
      return Response.json({
        threadStatus,
        cursor: cursor ?? `ar1_${replaySandbox}_0`,
        olderCursor: cursor === "start" ? "earlier" : "start",
        hasMore: !cursor,
        events: live.events,
      });
    }
    const { body, status } = await readSandboxConversation(
      replaySandbox,
      url.searchParams.get("cursor"),
      url.pathname.endsWith("/history") ? "history" : "follow",
      url.searchParams.get("pending"),
    );
    return Response.json(body, { status });
  }
  return { read, receipt, cursors, targets, live };
}

const dispatchPending = "Prompt dispatch is pending; inspect status before sending another request.";
const phaseFailure = promptFailureReason("turn_start_failed:turn_start");

test.each([
  ["recorded", "finished", "enter"],
  ["recorded", "interrupted", "send"],
  ["recorded", "failed", "older"],
  ["other", "finished", "send"],
  ["pending", "finished", "enter"],
  ["recorded", "different", "send"],
  ["pending", "failed", "enter"],
  ["finished", "other", "send"],
  ["recorded", "other", "enter"],
  ["recorded", "uncertain", "send"],
  ["rejected", "finished", "enter"],
] as const)("Docker reconciles targeted %s and live %s on %s", async (target, thread, action) => {
  const { read, receipt, live, targets, cursors } = dockerReads();
  const keys: string[] = [];
  const { documentEvents } = installDom(async (input, init) => {
    if (!String(input).endsWith("/sandbox/send")) return read(input, init);
    keys.push(JSON.parse(String(init?.body)).request_id);
    if (keys.length === 2) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
    throw new TypeError("lost reply");
  });
  installReplayAction();
  const streams = installChatStreams();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
    });
    await act(async () => streams[0]!.onopen!());
    const { edit, field, enter, send } = replayComposer(renderer);
    await edit("Continue");
    await enter();
    const first = keys[0]!;
    await edit("Continue");
    await enter();
    expect(keys).toEqual([first, first]);
    expect(field().value).toBe("Continue");
    await act(async () => {
      const event = { ...promptEvent("native", "finished"), id: "1" };
      streams[0]!.onmessage!({
        lastEventId: "1",
        data: JSON.stringify({ id: "1", sandboxId: replaySandbox, sequence: "1", kind: "runtime_event", event }),
      });
    });
    const matching = { promptId: first, conversationId: "c1", reason: null };
    const other = { ...matching, promptId: "other", state: "running" } as const;
    if (target === "recorded")
      receipt.statusMessage = "Live details did not answer within 2 seconds; showing recorded state.";
    if (target === "other") receipt.prompt = other;
    if (target === "finished") receipt.prompt = { ...matching, state: "finished" };
    if (target === "pending") {
      receipt.statusMessage = dispatchPending;
      receipt.prompt = { ...matching, state: "running", reason: dispatchPending };
    }
    if (target === "rejected") {
      receipt.statusMessage = expired;
      receipt.prompt = { ...matching, state: "failed", reason: expired };
    }
    live.prompt =
      thread === "different"
        ? { ...other, state: "finished" }
        : thread === "other"
          ? other
          : thread === "uncertain"
            ? { ...matching, state: "failed", reason: uncertain }
            : { ...matching, state: thread, reason: thread === "failed" ? phaseFailure : null };
    await act(async () => {
      if (action === "older")
        await renderer.root
          .findAllByType("button")
          .find((b) => b.children.includes("Load older messages"))!
          .props.onClick();
      else documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(targets).toEqual([first]);
    expect(cursors).toEqual([null, `ar1_${replaySandbox}_0`, action === "older" ? "start" : `ar1_${replaySandbox}_1`]);
    const unresolved =
      thread === "different" ||
      target === "rejected" ||
      thread === "uncertain" ||
      (target === "recorded" && thread === "other");
    expect(JSON.stringify(renderer.toJSON()).includes("Armada could not accept your message")).toBe(unresolved);
    expect(field().value).toBe(unresolved ? "Continue" : "");
    expect(renderer.root.findAllByProps({ title: "Interrupt · Esc" }).length > 0).toBe(thread === "other");
    await edit("Continue");
    if (action === "enter") await enter();
    else await send();
    expect(keys).toHaveLength(3);
    expect(keys[2] === first).toBe(unresolved);
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

function waitEvent(promptId: string) {
  return {
    id: "wait",
    at: 1000,
    promptId,
    kind: "other",
    type: "armada/modelRateLimit",
    data: { retryCount: 2, delayMs: 20000, totalWaitMs: 21000 },
  } as const;
}

function activeWait(promptId: string) {
  return modelRateLimit([waitEvent(promptId)], promptId, 2000);
}

function replyEvent(promptId: string, at: number) {
  return {
    id: `reply-${at}`,
    at,
    promptId,
    conversationId: "c1",
    kind: "message",
    text: "Running",
    partial: true,
    tools: [],
  } satisfies ChatEvent;
}

test("Warming chat preserves server time until a skewed client mounts", async () => {
  const promptId = "current";
  const server = 18000;
  const prompt = { promptId, state: "running", rateLimit: modelRateLimit([waitEvent(promptId)], promptId, server) };
  installDom(async (input) =>
    String(input).endsWith("/history")
      ? Response.json(
          { status: "running", prompt, events: [], cursor: "latest", hasMore: false },
          { headers: { Date: new Date(server).toUTCString() } },
        )
      : new Promise<Response>(() => {}),
  );
  let renderer!: ReactTestRenderer;
  jest.useFakeTimers();
  try {
    setSystemTime(new Date(server + 5000));
    await warmChatCache("org-1", replaySandbox);
    jest.advanceTimersByTime(1000);
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready");
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("retrying in 2 s");
  } finally {
    jest.useRealTimers();
    await act(async () => renderer?.unmount());
  }
});

test.each([
  [5000, "steady", 18000],
  [-5000, "steady", null],
  [-5000, "corrected", 19000],
  [5000, "corrected", null],
] as const)("Dialout wait survives lost B with %i ms skew (%s)", async (skew, clock, nextDate) => {
  const { read, receipt, live, targets, cursors } = dockerReads();
  const promptId = "44444444-4444-4444-8444-444444444444";
  const server = 18000;
  live.prompt = { promptId, conversationId: "c1", state: "running", reason: null };
  receipt.prompt = { ...live.prompt, rateLimit: modelRateLimit([waitEvent(promptId)], promptId, server) };
  let lost = "";
  const { documentEvents } = installDom(async (input, init) => {
    if (String(input).endsWith("/sandbox/send")) {
      lost = JSON.parse(String(init?.body)).request_id;
      receipt.missing = true;
      throw new TypeError("lost reply");
    }
    const response = await read(input, init);
    const responseTime = lost ? nextDate : server;
    if (responseTime !== null && String(input).includes("/api/sandboxes/"))
      response.headers.set("Date", new Date(responseTime).toUTCString());
    return response;
  });
  installReplayAction("modal");
  const streams = installChatStreams();
  let renderer!: ReactTestRenderer;
  const page = () => JSON.stringify(renderer.toJSON());
  jest.useFakeTimers();
  try {
    setSystemTime(new Date(server + skew));
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
    });
    await act(async () => streams[0]!.onopen!());
    expect(page()).toContain("retrying in 3 s");
    const { edit, send } = replayComposer(renderer);
    await edit("Continue");
    await send();
    expect(lost).toMatch(/^[0-9a-f-]{36}$/);
    jest.advanceTimersByTime(1000);
    if (clock === "corrected") setSystemTime(new Date(server + 1000));
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(targets).toEqual([undefined, undefined, lost]);
    expect(cursors).toHaveLength(3);
    expect(page()).toContain("retrying in 2 s");
    expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit?.retryAt).toBe(21000);
    const remountAfter = async (ms: number) => {
      await act(async () => renderer.unmount());
      jest.advanceTimersByTime(ms);
      await act(async () => {
        renderer = mountChat(replaySandbox, "ready");
      });
    };
    installDom(async () => new Promise<Response>(() => {}));
    await remountAfter(1999);
    expect(page()).toContain("retrying in 1 s");
    await remountAfter(1);
    expect(page()).not.toContain("Rate limited by the model provider");
  } finally {
    jest.useRealTimers();
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each([
  ["mismatch", "changed ID"],
  ["rate limit", "changed ID"],
  ["rate limit", "terminal"],
  ["rate limit", "expiry"],
  ["rate limit", "progress"],
  ["rate limit", "explicit null"],
  ["rate limit", "SSE expiry"],
  ["rate limit", "SSE stop"],
  ["rate limit", "SSE failed"],
  ["rate limit", "SSE deleted"],
  ["rate limit", "buffered cache remount"],
  ...SANDBOX_STATUSES.map((status) => ["rate limit", status] as const),
] as const)("Dialout %s after an unrelated lost send (%s)", async (diagnostic, change) => {
  const { read, receipt, live, targets, cursors } = dockerReads();
  const promptId = "44444444-4444-4444-8444-444444444444";
  const rate = diagnostic === "rate limit";
  const notice = rate ? "Rate limited by the model provider" : "The agent used a different model";
  const current = { promptId, conversationId: "c1", reason: null };
  live.prompt = { ...current, state: rate ? "running" : "finished" };
  receipt.prompt = rate
    ? {
        ...current,
        state: "running",
        rateLimit: activeWait(promptId),
      }
    : {
        ...current,
        state: "failed",
        reason: "model_selection_mismatch",
        ...turnModelEvidence(
          [
            {
              kind: "message",
              id: "answer",
              at: 3,
              promptId,
              text: "Done",
              model: "actual",
              partial: false,
              tools: [],
            },
          ],
          { promptId, requestedModel: "requested", complete: true },
        ),
      };
  let lost = "";
  const emitReply = (sequence: number, id: string, text: string) => {
    streams[0]!.onmessage!({
      lastEventId: String(2 * sequence - 1),
      data: JSON.stringify({
        sandboxId: replaySandbox,
        sequence: String(sequence),
        kind: "runtime_event",
        event: { ...replyEvent(id, Date.now()), text },
      }),
    });
  };
  const { documentEvents } = installDom(async (input, init) => {
    if (lost && change === "buffered cache remount" && String(input).endsWith("/sandbox/status")) {
      emitReply(1, promptId, "Buffered output");
    }
    if (!String(input).endsWith("/sandbox/send")) return read(input, init);
    lost = JSON.parse(String(init?.body)).request_id;
    receipt.missing = true;
    throw new TypeError("lost reply");
  });
  installReplayAction("modal");
  const streams = installChatStreams();
  const refresh = () =>
    act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
  let renderer!: ReactTestRenderer;
  try {
    setSystemTime(new Date(2000));
    await act(async () => {
      renderer = create(
        chatTree(
          replaySandbox,
          "ready",
          router,
          "c1",
          "claude",
          change === "SSE stop" ? { expiresAt: new Date(5000).toISOString() } : undefined,
        ),
        { createNodeMock: (el) => (el.type === "form" ? {} : null) },
      );
    });
    await act(async () => streams[0]!.onopen!());
    const { edit, send } = replayComposer(renderer);
    expect(JSON.stringify(renderer.toJSON())).toContain(notice);
    await edit("Continue");
    await send();
    expect(lost).toMatch(/^[0-9a-f-]{36}$/);
    expect(lost).not.toBe(promptId);
    if (change === "expiry") setSystemTime(new Date(20999));
    if (change === "progress") live.events = [replyEvent("other", 1500), replyEvent(promptId, 900)];
    await refresh();
    expect(targets.filter(Boolean)).toEqual([lost]);
    const before = JSON.stringify(renderer.toJSON());
    expect(before).toContain(notice);
    if (change === "SSE stop" || change === "SSE failed" || change === "SSE deleted") {
      setSystemTime(new Date(5000));
      const terminal = change === "SSE stop" ? "stopped" : change === "SSE failed" ? "failed" : "deleted";
      const statuses = terminal === "stopped" ? ["stopping", terminal] : [terminal];
      for (const [index, status] of statuses.entries()) {
        await act(async () => {
          streams[0]!.onmessage!({
            lastEventId: String(index + 1),
            data: JSON.stringify({
              sandboxId: replaySandbox,
              kind: "transition",
              status,
              statusReason: terminal === "stopped" ? "expired" : null,
            }),
          });
        });
      }
      expect(targets).toEqual([undefined, undefined, lost]);
      expect(cursors).toHaveLength(3);
      expect(getChatCache("org-1", replaySandbox)?.status).toBe(terminal);
      expect(renderer.root.findAllByProps({ title: "Interrupt · Esc" })).toHaveLength(0);
      expect(JSON.stringify(renderer.toJSON())).not.toContain(notice);
      expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit).toBeNull();
      return;
    }
    if (change === "SSE expiry") {
      const reply = (sequence: number, text: string) =>
        act(async () => {
          emitReply(sequence, "native-" + sequence, text);
          streams[0]!.onmessage!({
            lastEventId: String(2 * sequence),
            data: JSON.stringify({ sandboxId: replaySandbox, kind: "transition", status: "running" }),
          });
        });
      setSystemTime(new Date(3000));
      await reply(1, "Unrelated output");
      expect(JSON.stringify(renderer.toJSON())).toContain("Unrelated output");
      expect(JSON.stringify(renderer.toJSON())).toContain(notice);
      setSystemTime(new Date(22000));
      await reply(2, "Resumed output");
      expect(JSON.stringify(renderer.toJSON())).toContain("Resumed output");
      expect(targets).toEqual([undefined, undefined, lost]);
      expect(cursors).toHaveLength(3);
      expect(JSON.stringify(renderer.toJSON())).not.toContain(notice);
      expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit).toBeNull();
      expect(
        renderer.root.findAllByType("button").some(({ props }) => props.title === "Interrupt · Esc" && !props.disabled),
      ).toBe(true);
      return;
    }
    if (change === "buffered cache remount" || isSandboxStatus(change)) {
      if (change === "buffered cache remount") expect(before).toContain("Buffered output");
      const status = change === "buffered cache remount" ? "ready" : change;
      const inactive = status === "stopped" || status === "failed" || status === "deleted";
      expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit?.waiting).toBe(true);
      await act(async () => renderer.unmount());
      let reads = 0;
      installDom(async () => {
        reads++;
        return new Promise<Response>(() => {});
      });
      await act(async () => {
        renderer = create(chatTree(replaySandbox, status, router));
      });
      expect(reads).toBe(1);
      const page = JSON.stringify(renderer.toJSON());
      if (change === "buffered cache remount") expect(page).toContain("Buffered output");
      const cached = getChatCache("org-1", replaySandbox);
      expect(cached?.status).toBe(inactive ? status : "running");
      expect(page.includes(notice)).toBe(!inactive);
      expect(renderer.root.findAllByProps({ title: "Interrupt · Esc" }).length > 0).toBe(!inactive);
      if (inactive) expect(cached?.turnModel?.rateLimit).toBeNull();
      else expect(cached?.turnModel?.rateLimit?.waiting).toBe(true);
      return;
    }
    if (change === "terminal") live.prompt = { ...current, state: "finished" };
    if (change === "changed ID") live.prompt = { ...live.prompt, promptId: "other" };
    if (change === "expiry") setSystemTime(new Date(21000));
    if (change === "progress") {
      setSystemTime(new Date(4000));
      live.events = [replyEvent(promptId, 3000)];
    }
    if (change === "explicit null") live.prompt = { ...live.prompt, rateLimit: null };
    await refresh();
    expect(targets).toEqual([undefined, undefined, lost, lost]);
    expect(cursors).toHaveLength(4);
    expect(JSON.stringify(renderer.toJSON())).not.toContain(notice);
    expect(
      renderer.root.findAllByType("button").some(({ props }) => props.title === "Interrupt · Esc" && !props.disabled),
    ).toBe(rate && change !== "terminal");
    if (change === "expiry") expect(before).toContain("retrying in 1 s");
  } finally {
    setSystemTime();
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each(["active", "expired", "progress", "cached stop", "queued wake", "stopped", "failed", "deleted"] as const)(
  "SandboxChat checks a warm chat wait (%s)",
  async (scenario) => {
    const promptId = "current";
    const queued = scenario === "queued wake";
    const events: ChatEvent[] = queued ? [] : [waitEvent(promptId)];
    if (scenario === "progress") events.push(replyEvent(promptId, 1000));
    setChatCache("org-1", replaySandbox, {
      history: { events, cursor: `ar1_${replaySandbox}_1`, olderCursor: null, loaded: true },
      status: scenario === "cached stop" ? "stopped" : "running",
      statusMessage: null,
      hasLiveStatus: true,
      idlePaused: false,
      turnModel: {
        promptId,
        state: queued ? "queued" : "running",
        conversationId: "c1",
        rateLimit: queued ? null : activeWait(promptId),
      },
      updatedAt: 2000,
    });
    installDom(async () => new Promise<Response>(() => {}));
    let renderer!: ReactTestRenderer;
    try {
      setSystemTime(new Date(scenario === "expired" ? 21000 : 3000));
      await act(async () => {
        renderer = create(chatTree(replaySandbox, queued ? "stopped" : "ready", router));
      });
      if (isSandboxStatus(scenario)) {
        expect(JSON.stringify(renderer.toJSON())).toContain("Rate limited by the model provider");
        await act(async () => renderer.update(chatTree(replaySandbox, scenario, router)));
      }
      const inactive = queued || scenario === "cached stop" || isSandboxStatus(scenario);
      const page = JSON.stringify(renderer.toJSON());
      expect(page.includes("Rate limited by the model provider")).toBe(scenario === "active");
      expect(
        renderer.root.findAllByType("button").some(({ props }) => props.title === "Interrupt · Esc" && !props.disabled),
      ).toBe(!inactive);
      if (inactive) expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit).toBeNull();
      if (queued) {
        expect(getChatCache("org-1", replaySandbox)?.turnModel?.state).toBe("queued");
        expect(renderer.root.findByType("header").findAllByProps({ "data-pulse": true })).toHaveLength(1);
      }
      if (scenario === "active") expect(page).toContain("retrying in 18 s");
    } finally {
      setSystemTime();
      await act(async () => renderer?.unmount());
    }
  },
);

test("SandboxChat clears an active wait on idle pause and accepts fresh evidence after wake", async () => {
  const promptId = "current";
  const prompt = { promptId, state: "running", conversationId: "c1", rateLimit: activeWait(promptId) };
  let status = "stopped";
  const paused = "Paused — wakes on your next message";
  const { documentEvents } = installDom(async () =>
    Response.json({
      status,
      statusMessage: status === "stopped" ? paused : null,
      prompt,
      events: [],
      cursor: "latest",
      hasMore: false,
      configured: true,
    }),
  );
  let renderer!: ReactTestRenderer;
  try {
    setSystemTime(new Date(3000));
    await act(async () => {
      renderer = create(
        chatTree(replaySandbox, "stopped", router, "c1", "claude", {
          initialIdlePaused: true,
          expiresAt: new Date(60000).toISOString(),
        }),
      );
    });
    const page = JSON.stringify(renderer.toJSON());
    expect(page).toContain(paused);
    expect(renderer.root.findByType("textarea").props.disabled).toBeUndefined();
    expect(renderer.root.findAllByProps({ title: "Interrupt · Esc" })).toHaveLength(0);
    expect(page).not.toContain("Rate limited by the model provider");
    expect(getChatCache("org-1", replaySandbox)?.turnModel?.rateLimit).toBeNull();
    status = "running";
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("retrying in 18 s");
    expect(
      renderer.root.findAllByType("button").some(({ props }) => props.title === "Interrupt · Esc" && !props.disabled),
    ).toBe(true);
  } finally {
    setSystemTime();
    await act(async () => renderer?.unmount());
  }
});

test.each(["accepted", "lost", "rate limit", "queue", "different"])(
  "Docker and dialout retain applicable targeted diagnostics (%s)",
  async (scenario) => {
    const { read, receipt, live, targets } = dockerReads();
    const waiting = "Prompt accepted; waiting for the current sandbox turn or dispatch to finish.";
    const queue = scenario === "queue";
    const rate = scenario === "rate limit";
    const rateLimit = {
      message: "Waiting for quota",
      retryCount: 1,
      totalWaitMs: 1000,
      delayMs: 1000,
      retryAt: 2000,
      waiting: true,
    };
    const different = queue || scenario === "different";
    let key = "";
    const { documentEvents } = installDom(async (input, init) => {
      if (!String(input).endsWith("/sandbox/send")) return read(input, init);
      key = JSON.parse(String(init?.body)).request_id;
      const prompt = { promptId: key, conversationId: "c1", reason: null, state: "finished" } as const;
      live.prompt = {
        ...prompt,
        promptId: different ? "other" : key,
        state: different || rate ? "running" : "finished",
      };
      receipt.statusMessage = queue ? waiting : null;
      if (queue) receipt.prompt = { ...prompt, state: "running", reason: waiting };
      else if (rate) receipt.prompt = { ...prompt, state: "running", rateLimit };
      else
        receipt.prompt = {
          ...prompt,
          state: "failed",
          requestedModel: "requested",
          observedModel: "actual",
          reason: "model_selection_mismatch",
          modelSelectionReason: "model_selection_mismatch",
          modelSelectionMessage: "Mismatch",
        };
      if (scenario === "lost") throw new TypeError("lost reply");
      return Response.json({ ...prompt, id: replaySandbox, requestId: key, status: "queued" });
    });
    installReplayAction(queue ? "docker" : "modal");
    const streams = installChatStreams();
    let renderer!: ReactTestRenderer;
    try {
      setSystemTime(new Date(1000));
      await act(async () => {
        renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
      });
      await act(async () => streams[0]!.onopen!());
      const { edit, send } = replayComposer(renderer);
      await edit("Continue");
      await send();
      if (scenario === "lost")
        await act(async () => {
          documentEvents.dispatchEvent(new Event("visibilitychange"));
        });
      expect(targets.filter(Boolean)).toEqual([key]);
      const page = JSON.stringify(renderer.toJSON());
      expect(page.includes("The agent used a different model")).toBe(!different && !rate);
      expect(page.includes("Waiting for quota")).toBe(rate);
      expect(page.includes(waiting)).toBe(queue);
      expect(renderer.root.findAllByProps({ title: "Interrupt · Esc" }).length > 0).toBe(different || rate);
    } finally {
      setSystemTime();
      mock.restore();
      await act(async () => renderer?.unmount());
    }
  },
);

test.each([
  [dispatchPending, "idle", "retry", "enter"],
  [dispatchPending, "idle", "retry", "send"],
  [dispatchPending, "idle", "edited", "enter"],
  [dispatchPending, "active", "retry", "enter"],
  [dispatchPending, "active", "edited", "enter"],
  ["Dispatch cancelled by confirmed stop.", "active", "edited", "enter"],
  [uncertain, "active", "edited", "enter"],
  [phaseFailure, "active", "edited", "enter"],
  [uncertain, "metadata", "edited", "enter"],
  [uncertain, "active", "retry", "send"],
  [phaseFailure, "active", "edited", "send"],
] as const)("Docker receipt %s keeps %s controls for %s draft via %s", async (reason, activity, draft, action) => {
  const { read, receipt, targets, live, cursors } = dockerReads();
  const calls: string[] = [];
  const { documentEvents } = installDom(async (input, init) => {
    if (String(input).endsWith("/sandbox/send")) {
      calls.push(JSON.parse(String(init?.body)).request_id);
      if (calls.length === 2) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      throw new TypeError("lost reply");
    }
    if (String(input).endsWith("/sandbox/steer")) {
      calls.push("steer:" + JSON.parse(String(init?.body)).text);
      return Response.json({
        id: replaySandbox,
        promptId: "other",
        conversationId: "c1",
        delivery: "restart",
        mode: null,
      });
    }
    return read(input, init);
  });
  installReplayAction();
  const tree = () => chatTree(replaySandbox, "ready", router, "c1", "codex");
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(tree(), { createNodeMock: (el) => (el.type === "form" ? {} : null) });
    });
    const { edit, field, enter, send } = replayComposer(renderer);
    await edit("Continue");
    await enter();
    const first = calls[0]!;
    await edit("Continue");
    await enter();
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls).toEqual([first, first]);
    expect(field().value).toBe("Continue");
    if (draft === "edited") await edit("Adjust");
    const running = activity !== "idle";
    live.prompt = running ? { promptId: "other", conversationId: "c1", state: "running", reason: null } : null;
    if (activity === "active") live.events.push({ ...promptEvent("other"), text: "Other work" });
    receipt.statusMessage = reason === phaseFailure ? null : reason;
    receipt.prompt = {
      promptId: first,
      conversationId: "c1",
      state: reason === dispatchPending ? "running" : "failed",
      reason,
    };
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => renderer.update(tree()));
    expect(cursors).toEqual([null, `ar1_${replaySandbox}_0`]);
    expect(targets).toEqual([first]);
    expect(field().value).toBe(draft === "edited" ? "Adjust" : "Continue");
    const buttons = renderer.root.findAllByType("button").map(({ props }) => props);
    const steer = buttons.some((props) => props["aria-label"] === "Steer (restarts turn)" && !props.disabled);
    const interrupt = buttons.some((props) => props.title === "Interrupt · Esc" && !props.disabled);
    if (action === "send") await send();
    else await enter();
    expect(calls).toHaveLength(3);
    if (draft === "retry") expect(calls[2]).toBe(first);
    else if (running && action === "enter") expect(calls[2]).toBe("steer:Adjust");
    else {
      expect(calls[2]).toMatch(/^[0-9a-f-]{36}$/);
      expect(calls[2]).not.toBe(first);
    }
    expect({ steer, interrupt }).toEqual({ steer: running, interrupt: running });
    if (running && action === "enter" && draft === "edited") {
      await edit("Continue");
      await enter();
      expect(calls[3]).toBe(reason === phaseFailure ? "steer:Continue" : first);
    }
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each([
  [expired, true],
  ["The account API budget has been reached. It resets at 2027-01-02T00:00:00.000Z.", true],
  ["No template account is eligible. A subscription has reached its threshold.", true],
  ["Queued prompt cannot start: sandbox stopped, deleted, expired, or stopping.", true],
  ["Queued prompt rejected before dispatch; inspect sandbox and account settings before resending.", true],
  ["Authorization or sandbox lifecycle changed.", true],
  ["Conversation busy. Wait for the current prompt to finish before resending.", true],
  [uncertain, false],
  ["Queued receipt already has dispatch evidence; inspect sandbox history before resending.", false],
  ["Dispatch cancelled by confirmed stop.", false],
  ["Dispatch refused by owner stop.", false],
  ["Queued prompt was cancelled.", false],
  [expired + " " + uncertain, false],
] as const)("SandboxChat reconciles lost admission with queue failure %s", async (reason, rejected) => {
  const keys: string[] = [];
  const { read, receipt, targets } = dockerReads();
  const { documentEvents } = installDom(async (input, init) => {
    if (!String(input).endsWith("/sandbox/send")) return read(input, init);
    keys.push(JSON.parse(String(init?.body)).request_id);
    throw new TypeError("lost reply");
  });
  installReplayAction();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
    });
    const { edit, field, send } = replayComposer(renderer);
    await edit("Continue");
    await send();
    const first = keys[0]!;
    await act(async () => {
      receipt.statusMessage = reason;
      receipt.prompt = { promptId: first, conversationId: "c1", state: "failed", reason };
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Sent.");
    const draft = field().value;
    expect(targets).toEqual([first]);
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    await edit("Continue");
    await send();
    expect(keys).toHaveLength(2);
    expect(keys[1] !== first).toBe(rejected);
    expect(draft).toBe(rejected ? "Continue" : "");
    expect(targets).toEqual(rejected ? [first] : [first, first]);
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each([
  "follow",
  "older",
  "late refusal",
  "host",
  "phase",
  "phase before refusal",
  "phase edited",
  "phase other id",
  "phase lookalike",
  "older expiry",
  "older phase",
  "expiry with failed logs",
  "model mismatch",
  "edited",
  "other id",
  "uncertain",
  "expired",
  "late expiry",
  "edited before expiry",
  "missing evidence",
])("SandboxChat reconciles a retry 503 with failed public metadata after native frames (%s)", async (scenario) => {
  const keys: string[] = [];
  const delayed = Promise.withResolvers<Response>();
  const prefix = `ar1_${replaySandbox}_`;
  const { read, receipt, cursors, targets } = dockerReads(scenario === "expiry with failed logs");
  const phase = scenario.includes("phase");
  const host = phase || scenario === "host";
  const nativeReason = phase ? "turn_start_failed:turn_start" : "harness_failed";
  const { documentEvents } = installDom(async (input, init) => {
    if (String(input).endsWith("/sandbox/send")) {
      keys.push(JSON.parse(String(init?.body)).request_id);
      if (keys.length === 2) return delayed.promise;
      throw new TypeError("lost reply");
    }
    return read(input, init);
  });
  installReplayAction();
  const streams = installChatStreams();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
    });
    await act(async () => streams[0]!.onopen!());
    const { edit, field, send } = replayComposer(renderer);
    await edit("Continue");
    await send();
    const first = keys[0]!;
    await edit("Continue");
    await send();
    expect(keys).toEqual([first, first]);
    const refusal = () =>
      act(async () => delayed.resolve(Response.json({ error: "temporarily_unavailable" }, { status: 503 })));
    const late = scenario === "phase before refusal" || scenario === "late refusal" || scenario === "expired";
    const guidance = "Armada could not accept your message. Try again in a few seconds.";
    if (!late) {
      await refusal();
      expect(JSON.stringify(renderer.toJSON())).toContain(guidance);
    }
    const edited = scenario === "phase edited" || scenario === "edited" || scenario === "edited before expiry";
    if (edited) await edit("Next");
    await act(async () => {
      for (const [index, status] of ["queued", "running", "failed"].entries()) {
        const id = String(index + 1);
        const event = {
          ...promptEvent("native", status),
          id,
          ...(status === "failed" ? { reason: nativeReason } : {}),
        };
        streams[0]!.onmessage!({
          lastEventId: id,
          data: JSON.stringify({ id, sandboxId: replaySandbox, sequence: id, kind: "runtime_event", event }),
        });
      }
    });
    const rejected =
      scenario === "expiry with failed logs" ||
      scenario === "older expiry" ||
      scenario === "expired" ||
      scenario === "late expiry" ||
      scenario === "edited before expiry";
    const other = scenario === "other id" || scenario === "phase other id";
    const unresolved =
      scenario === "phase lookalike" || other || scenario === "uncertain" || scenario === "missing evidence";
    const statusMessage = rejected ? expired : scenario === "uncertain" ? uncertain : null;
    receipt.statusMessage = statusMessage;
    receipt.prompt = {
      promptId: other ? "native" : first,
      conversationId: statusMessage || host ? "c1" : null,
      state: "failed",
      reason:
        statusMessage ??
        (scenario === "missing evidence"
          ? null
          : promptFailureReason(nativeReason) + (scenario === "phase lookalike" ? " Extra." : "")),
      ...(statusMessage || host || scenario === "missing evidence"
        ? {}
        : {
            rateLimit: null,
            ...turnModelEvidence([], { promptId: "native", requestedModel: null, complete: true }),
          }),
    };
    if (scenario === "model mismatch") {
      receipt.prompt = {
        ...receipt.prompt,
        reason: "model_selection_mismatch",
        ...turnModelEvidence(
          [
            {
              kind: "message",
              id: "answer",
              at: 3,
              promptId: "native",
              text: "Done",
              model: "actual",
              partial: false,
              tools: [],
            },
          ],
          { promptId: "native", requestedModel: "requested", complete: true },
        ),
      };
      expect(receipt.prompt.modelSelectionReason).toBe("model_selection_mismatch");
    }
    await act(async () => {
      if (scenario.startsWith("older"))
        await renderer.root
          .findAllByType("button")
          .find((b) => b.children.includes("Load older messages"))!
          .props.onClick();
      else documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    expect(cursors.at(-1)).toBe(scenario.startsWith("older") ? "start" : prefix + "3");
    if (late) await refusal();
    const expected = edited ? "Next" : unresolved || rejected ? "Continue" : "";
    expect(field().value).toBe(expected);
    expect(getChatDraft("org-1", replaySandbox)).toBe(expected);
    expect(JSON.stringify(renderer.toJSON()).includes(guidance)).toBe(unresolved);
    expect(JSON.stringify(renderer.toJSON()).includes("Your message was not delivered.")).toBe(rejected);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Sent.");
    await edit("Continue");
    await send();
    expect(keys).toHaveLength(3);
    expect(keys[2] === first).toBe(unresolved);
    expect(targets).toEqual([first]);
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each(["follow", "older", "connected stream"])(
  "SandboxChat waits for public delivery evidence on %s reads",
  async (source) => {
    let prompt: unknown;
    let reads = 0;
    let events: unknown[] = [];
    const { documentEvents } = installDom(async (input) => {
      const cursor = new URL(String(input)).searchParams.get("cursor");
      reads++;
      return Response.json({
        status: "ready",
        backward: cursor !== "latest",
        cursor: "latest",
        hasMore: !cursor,
        olderCursor: cursor === "start" ? "earlier" : "start",
        events,
        prompt,
      });
    });
    const streams = installChatStreams();
    const { sentKeys, resolveSend } = holdComposerActions();
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
      });
      const { edit, send } = replayComposer(renderer);
      const repeat = async () => {
        await edit("Continue");
        await send();
        await act(async () =>
          resolveSend({ ok: false, error: drivingFailureMessage({ code: "outcome_unknown", message: "" }, true) }),
        );
      };
      const refresh = () =>
        act(async () => {
          documentEvents.dispatchEvent(new Event("visibilitychange"));
        });
      await act(async () => streams[0]!.onopen!());
      await repeat();
      const first = sentKeys[0]!;
      prompt = {
        promptId: source === "older" ? "other" : first,
        conversationId: "c1",
        state: "failed",
        reason: "Dispatch outcome uncertain; inspect sandbox history before resending.",
      };
      await refresh();
      if (source === "connected stream") {
        const before = reads;
        await act(async () => {
          streams[0]!.onmessage!({
            lastEventId: "1",
            data: JSON.stringify({
              id: "1",
              sandboxId: replaySandbox,
              sequence: "1",
              kind: "runtime_event",
              event: promptEvent("native", "finished"),
            }),
          });
        });
        expect(reads).toBe(before);
      }
      await repeat();
      expect(sentKeys).toEqual([first, first]);
      if (source === "older") {
        events = [promptEvent("other", "finished")];
        prompt = { promptId: first, conversationId: "c1", state: "finished", reason: null };
        await act(async () =>
          renderer.root
            .findAllByType("button")
            .find((b) => b.children.includes("Load older messages"))!
            .props.onClick(),
        );
      } else {
        events = [promptEvent(first, source === "connected stream" ? "finished" : "failed")];
        await refresh();
      }
      await repeat();
      expect(sentKeys).toHaveLength(3);
      expect(sentKeys[2]).not.toBe(first);
    } finally {
      mock.restore();
      await act(async () => renderer?.unmount());
    }
  },
);

test.each(["running", "finished"] as const)(
  "SandboxChat admits independent repeats after %s history even when the action reply is lost",
  async (status) => {
    const keys: string[] = [];
    const jobs = new Set<string>();
    const delayed = Promise.withResolvers<Response>();
    let events: unknown[] = [];
    const { documentEvents } = installDom(async (input, init) => {
      if (!String(input).endsWith("/sandbox/send"))
        return Response.json({ status: "ready", events, backward: true, hasMore: false });
      const { request_id, id } = JSON.parse(String(init?.body));
      keys.push(request_id);
      if (keys.length === 5) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      jobs.add(request_id);
      if (keys.length === 1) return new Response("{", { status: 202 });
      if (keys.length === 2) return delayed.promise;
      if (keys.length === 3) throw new TypeError("lost reply");
      return Response.json({ id, requestId: request_id, promptId: "native", conversationId: "c1", status: "queued" });
    });
    const history = (page: unknown[]) =>
      act(async () => {
        events = page;
        documentEvents.dispatchEvent(new Event("visibilitychange"));
      });
    installReplayAction();
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
      });
      const { edit, field, send } = replayComposer(renderer);
      await edit("Continue");
      await send();
      expect(keys).toHaveLength(1);
      const first = keys[0]!;
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(field().value).toBe("");
      await history([promptEvent("native"), { ...promptEvent(first), id: "other", kind: "steer" }]);
      await edit("Continue");
      await send();
      expect(keys).toEqual([first, first]);
      expect(jobs.size).toBe(1);
      await edit("Next draft");
      const matching = promptEvent(first, status);
      if (status === "finished") await act(async () => delayed.resolve(new Response("", { status: 502 })));
      await history([
        matching,
        ...(status === "running" ? [promptEvent("native", status)] : []),
        ...(status === "finished"
          ? [{ id: "answer", at: 2, kind: "message", promptId: first, text: "Done", conversationId: "c1" }]
          : []),
      ]);
      expect(JSON.stringify(renderer.toJSON())).toContain(status === "finished" ? "Done" : "Send as new turn");
      await history([promptEvent("native", status)]);
      if (status === "running") await act(async () => delayed.resolve(new Response("", { status: 502 })));
      expect(field().value).toBe("Next draft");
      expect(keys).toHaveLength(2);
      await edit("Continue");
      await send();
      expect(keys[2]).not.toBe(first);
      expect(jobs.size).toBe(2);
      await history([matching, matching]);
      await edit("Continue");
      await send();
      expect(keys[3]).toBe(keys[2]);
      await edit("Continue");
      await send();
      expect(keys[4]).not.toBe(keys[3]);
      expect(keys).toHaveLength(5);
      expect(field().value).toBe("Continue");
      expect(jobs.size).toBe(2);
    } finally {
      mock.restore();
      await act(async () => renderer?.unmount());
    }
  },
);

test("SandboxChat cannot confirm public identity from a native stream before history drains", async () => {
  installDom(async () => new Promise<Response>(() => {}));
  const streams = installChatStreams();
  const { sentKeys, resolveSend } = holdComposerActions();
  const unknown = { ok: false as const, error: drivingFailureMessage({ code: "outcome_unknown", message: "" }, true) };
  const other = "44444444-4444-4444-8444-444444444444";
  const emit = (sandboxId: string, id: string, promptId: string) => {
    const stream = streams.find((source) => source.url.includes(sandboxId))!;
    stream.onmessage!({
      lastEventId: id,
      data: JSON.stringify({ id, sandboxId, sequence: id, kind: "runtime_event", event: promptEvent(promptId) }),
    });
  };
  let renderer!: ReactTestRenderer;
  let sibling!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(replaySandbox, "ready", router, (el) => (el.type === "form" ? {} : null));
      sibling = mountChat(other, "ready");
    });
    const { edit, send } = replayComposer(renderer);
    await edit("Continue");
    await send();
    const first = sentKeys[0]!;
    await act(async () => {
      emit(other, "1", first);
      emit(replaySandbox, "1", "native");
      resolveSend(unknown);
    });
    await edit("Continue");
    await send();
    expect(sentKeys).toEqual([first, first]);
    await act(async () => {
      emit(replaySandbox, "2", first);
      emit(replaySandbox, "3", "native");
      resolveSend(unknown);
    });
    await edit("Continue");
    await send();
    expect(sentKeys).toHaveLength(3);
    expect(sentKeys[2]).toBe(first);
    await act(async () => resolveSend(unknown));
  } finally {
    mock.restore();
    await act(async () => {
      renderer?.unmount();
      sibling?.unmount();
    });
  }
});

test("SandboxChat retains an unresolved send across a steer until matching prompt status arrives", async () => {
  let promptId = "other";
  const { documentEvents } = installDom(async () =>
    Response.json({
      status: "running",
      hasMore: false,
      events: [],
      prompt: { state: "running", conversationId: "c1", promptId, reason: null },
    }),
  );
  const actions = holdComposerActions();
  const unknown = { ok: false as const, error: drivingFailureMessage({ code: "outcome_unknown", message: "" }, true) };
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(replaySandbox, "running", router, (el) => (el.type === "form" ? {} : null));
    });
    const { edit, field, send } = replayComposer(renderer);
    await edit("Continue");
    await send();
    await act(async () => actions.resolveSend(unknown));
    await edit("Steering");
    await act(async () => field().onKeyDown({ key: "Enter", preventDefault: noop }));
    await act(async () => actions.resolveSteer({ ok: true, message: "Steered." }));
    await edit("Continue");
    await send();
    const first = actions.sentKeys[0]!;
    expect(actions.sentKeys).toEqual([first, first]);
    await act(async () => actions.resolveSend(unknown));
    promptId = first;
    await act(async () => {
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    });
    await edit("Continue");
    await send();
    expect(actions.sentKeys).toHaveLength(3);
    expect(actions.sentKeys[2]).not.toBe(first);
    expect(actions.steer).toHaveBeenCalledTimes(1);
    await act(async () => actions.resolveSend(unknown));
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test("SandboxChat hydrates synchronously from LRU cache and supports 0ms optimistic send, steer, and interrupt", async () => {
  const sandboxId = "33333333-3333-4333-8333-333333333333";
  setChatCache("org-1", sandboxId, {
    history: {
      events: [{ id: "ev-1", at: 1, kind: "message", text: "hydrated from cache", partial: false, tools: [] }],
      cursor: `ar1_${sandboxId}_1`,
      olderCursor: null,
      loaded: true,
    },
    status: "ready",
    statusMessage: null,
    hasLiveStatus: true,
    idlePaused: false,
    turnModel: { state: "finished", conversationId: "c1" },
    updatedAt: Date.now(),
  });

  const fetchedUrls: string[] = [];
  installDom(async (input) => {
    fetchedUrls.push(String(input));
    return new Promise<Response>(() => {});
  });
  const { sentKeys, resolveSend, resolveSteer, resolveInterrupt } = holdComposerActions();

  let renderer!: ReactTestRenderer;
  const formStub = { elements: { namedItem: () => null }, reset: noop, requestSubmit: noop };
  const nodeMock = (el: { type: unknown }) => (el.type === "form" ? formStub : null);
  const textarea = () => renderer.root.findByType("textarea");
  const buttonText = (node: ReturnType<typeof renderer.root.findByType>) =>
    node
      .findAll((child) => child.children.some((c) => typeof c === "string"))
      .flatMap((child) => child.children.filter((c): c is string => typeof c === "string"))
      .join("");
  const buttonByText = (label: string) =>
    renderer.root.findAllByType("button").find((node) => buttonText(node).includes(label))!;
  try {
    await act(async () => {
      renderer = mountChat(sandboxId, "ready", router, nodeMock);
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("hydrated from cache");
    expect(renderer.root.findAllByProps({ "data-testid": "history-loading" })).toHaveLength(0);
    expect(fetchedUrls[0]).toContain(`/api/sandboxes/${sandboxId}/events?cursor=ar1_${sandboxId}_1`);

    await act(async () => {
      textarea().props.onChange({ target: { value: "Fix tests" } });
    });
    await act(async () => {
      buttonByText("Send").props.onClick();
    });
    expect(textarea().props.value).toBe("");
    expect(textarea().props.disabled).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("Fix tests");
    expect(renderer.root.findAllByProps({ "data-testid": "agent-working" })).toHaveLength(1);
    expect(renderer.root.findByType("header").findAllByProps({ "data-pulse": true })).toHaveLength(1);

    await act(async () => {
      resolveSend({ ok: false, error: "This sandbox needs an account before it can resume." });
    });
    expect(textarea().props.value).toBe("Fix tests");
    await act(async () => {
      buttonByText("Send").props.onClick();
    });
    expect(sentKeys[0]).toBe(sentKeys[1]);
    await act(async () => {
      textarea().props.onChange({ target: { value: "Follow-up draft" } });
    });
    await act(async () => {
      resolveSend({ ok: true, message: "Sent.", promptId: "p-accepted" });
    });
    expect(textarea().props.value).toBe("Follow-up draft");
    await act(async () => renderer.unmount());

    setChatCache("org-1", sandboxId, {
      history: {
        events: [
          { id: "ev-p", at: 1, kind: "prompt", text: "work", status: "running", promptId: "p1", conversationId: "c1" },
        ],
        cursor: `ar1_${sandboxId}_2`,
        olderCursor: null,
        loaded: true,
      },
      status: "running",
      statusMessage: null,
      hasLiveStatus: true,
      idlePaused: false,
      turnModel: { state: "running", conversationId: "c1" },
      updatedAt: Date.now(),
    });
    await act(async () => {
      renderer = mountChat(sandboxId, "running", router, nodeMock);
    });
    await act(async () => {
      textarea().props.onChange({ target: { value: "Check edge cases" } });
    });
    await act(async () => {
      buttonByText("Steer").props.onClick();
    });
    expect(textarea().props.value).toBe("");
    expect(JSON.stringify(renderer.toJSON())).toContain("Check edge cases");
    await act(async () => {
      resolveSteer({ ok: true, message: "Steered." });
    });

    await act(async () => {
      buttonByText("Interrupt").props.onClick();
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("Interrupting…");
    await act(async () => {
      resolveInterrupt({ ok: true, message: "Interrupt requested." });
    });
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test.each([
  "untouched",
  "turn ended",
  "missing prompt metadata",
  "transcript only",
  "transcript conversation changed",
  "first conversation identified",
  "live conversation changed",
  "new text",
  "edited then cleared",
  "replaced in cache",
  "conversation changed",
  "cache cleared",
  "cache entry deleted",
  "unmounted",
  "outcome unknown",
])("SandboxChat restores a refused steer only in its untouched draft (%s)", async (scenario) => {
  const id = "33333333-3333-4333-8333-333333333333";
  const original = "  Keep these lines\n  together  ";
  const newer = "New draft";
  let ended = false;
  const transcript = scenario === "transcript only" || scenario === "transcript conversation changed";
  const firstId = scenario === "first conversation identified";
  const changed = scenario === "live conversation changed" || scenario === "transcript conversation changed";
  const liveOnly = scenario === "missing prompt metadata" || changed || transcript || firstId;
  const tree = () => chatTree(id, ended ? "ready" : "running", router, liveOnly ? null : "c1");
  installDom(async () =>
    Response.json({
      status: ended ? "ready" : "running",
      configured: true,
      cursor: `ar1_${id}_1`,
      hasMore: false,
      prompt: ended
        ? scenario === "missing prompt metadata"
          ? null
          : { state: "finished", conversationId: changed ? "c2" : "c1" }
        : transcript
          ? null
          : { state: "running", conversationId: firstId ? null : "c1" },
      events:
        transcript && !ended
          ? [{ id: "ev-1", at: 1, kind: "prompt", text: "hi", status: "running", promptId: "p1", conversationId: "c1" }]
          : [],
    }),
  );
  const actions = holdComposerActions();
  let renderer!: ReactTestRenderer;
  const textarea = () => renderer.root.findByType("textarea");
  const edit = (value: string) => act(async () => textarea().props.onChange({ target: { value } }));
  const open = () =>
    act(async () => {
      renderer = create(tree(), { createNodeMock: (el) => (el.type === "form" ? {} : null) });
    });
  try {
    await open();
    await edit(original);
    if (scenario === "turn ended") {
      const steer = renderer.root.findAllByType("button").find((button) => button.props["aria-label"] === "Steer");
      await act(async () => steer!.props.onClick());
    } else await act(async () => textarea().props.onKeyDown({ key: "Enter", preventDefault: noop }));
    expect(actions.steer).toHaveBeenCalledTimes(1);
    expect(textarea().props.value).toBe("");
    expect(getChatDraft("org-1", id)).toBe("");
    expect(renderer.root.findAllByProps({ "data-chat-item": "steer" })).toHaveLength(1);
    if (scenario === "new text" || scenario === "edited then cleared") await edit(newer);
    if (scenario === "edited then cleared") await edit("");
    if (scenario === "replaced in cache") setChatDraft("org-1", id, newer);
    if (scenario === "cache cleared") clearChatCache();
    if (scenario === "cache entry deleted") deleteChatCache("org-1", id);
    if (scenario === "turn ended" || liveOnly) {
      ended = true;
      await act(async () => renderer.update(tree()));
      expect(textarea().props.placeholder).toBe("Send the next prompt…");
    }
    if (scenario === "conversation changed")
      await act(async () => renderer.update(chatTree(id, "running", router, "c2")));
    if (scenario === "unmounted") await act(async () => renderer.unmount());
    const error =
      scenario === "outcome unknown"
        ? drivingFailureMessage({ code: "outcome_unknown", status: 503, message: "private" }, true)
        : STEER_NO_RUNNING_TURN;
    await act(async () => actions.resolveSteer({ ok: false, error }));
    const restored = scenario === "untouched" || scenario === "turn ended" || (liveOnly && !changed);
    const expected = restored ? original : scenario === "new text" ? newer : "";
    expect(getChatDraft("org-1", id)).toBe(scenario === "replaced in cache" ? newer : expected);
    if (scenario !== "unmounted") {
      expect(textarea().props.value).toBe(expected);
      expect(renderer.root.findAllByProps({ "data-chat-item": "steer" })).toHaveLength(0);
    }
    if (scenario === "conversation changed" || changed)
      expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    if (restored) {
      expect(renderer.root.findByProps({ role: "alert" }).children).toContain(STEER_NO_RUNNING_TURN);
      await act(async () => renderer.unmount());
      await open();
      expect(textarea().props.value).toBe(original);
    }
    expect(actions.steer).toHaveBeenCalledTimes(1);
    expect(actions.sentKeys).toEqual([]);
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test("SandboxChat observes inner <ol>, stays pinned on tool updates, unmounts collapsed tool rows, and supports the composer shortcuts and CSS sizing", async () => {
  const [sandboxA, sandboxB, t0] = [
    "55555555-5555-4555-8555-555555555555",
    "66666666-6666-4666-8666-666666666666",
    Date.now() - 4_200,
  ];
  const toolEv = (id: string, tools: unknown[], partial = true) =>
    ({ id, at: t0, kind: "message", text: "", partial, promptId: "p1", conversationId: "c1", tools }) as never;
  const [observed, streams] = [
    [] as unknown[],
    [] as Array<{ onopen?: () => void; onmessage?: (m: { lastEventId: string; data: string }) => void }>,
  ];
  let onResize: (() => void) | null = null;
  setChatCache("org-1", sandboxA, {
    history: {
      events: [
        { id: "ev-1", at: t0, kind: "prompt", text: "Run", status: "running", promptId: "p1", conversationId: "c1" },
        toolEv("ev-2", [{ id: "tool-1", name: "Bash", input: { command: "bun test" } }]),
      ],
      cursor: `ar1_${sandboxA}_2`,
      olderCursor: null,
      loaded: true,
    },
    status: "running",
    statusMessage: null,
    hasLiveStatus: true,
    idlePaused: false,
    turnModel: { state: "running", conversationId: "c1" },
    updatedAt: t0,
  });
  const { windowEvents } = installDom(async (input) => {
    const isB = String(input).includes(sandboxB);
    return Response.json({
      status: isB ? "ready" : "running",
      configured: true,
      cursor: `ar1_${isB ? sandboxB : sandboxA}_2`,
      hasMore: false,
      prompt: { state: isB ? "finished" : "running", conversationId: "c1" },
      events: [],
    });
  });
  const sent: string[] = [];
  let interrupts = 0;
  class FakeRO {
    constructor(cb: () => void) {
      onResize = cb;
    }
    observe = (t: unknown) => observed.push(t);
    disconnect = noop;
  }
  class FakeES {
    onopen?: () => void;
    onmessage?: (m: { lastEventId: string; data: string }) => void;
    close = noop;
    constructor() {
      streams.push(this);
    }
  }
  /* oxlint-disable landmines-testing/no-test-doubles -- Supply ResizeObserver, rAF, EventSource and action spies in DOM-free renderer. */
  Object.assign(globalThis, {
    ResizeObserver: FakeRO,
    EventSource: FakeES,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
  });
  spyOn(sandboxActions, "sendToSandbox").mockImplementation(async (_p, d) => ({
    ok: true,
    message: "Sent.",
    promptId: `p-${sent.push(String(d.get("prompt") ?? ""))}`,
  }));
  spyOn(sandboxActions, "interruptSandbox").mockImplementation(async () => ({
    ok: true,
    message: `i-${++interrupts}`,
  }));
  /* oxlint-enable landmines-testing/no-test-doubles */

  const [scroller, focusCalls] = [{ scrollTop: 0, scrollHeight: 400, clientHeight: 200 }, [] as unknown[]];
  const taNode = { focus: (o?: unknown) => focusCalls.push(o) };
  const stubs: Record<string, unknown> = {
    ol: { tagName: "OL" },
    form: { elements: { namedItem: () => null }, reset: noop, requestSubmit: noop },
    textarea: taNode,
  };
  const nodeMock = (el: { type: unknown; props?: unknown }) =>
    el.type === "div" && (el.props as Record<string, unknown> | undefined)?.["data-fit"] === "history-scroll"
      ? scroller
      : typeof el.type === "string"
        ? (stubs[el.type] ?? null)
        : null;
  const key = (k: string, x: Record<string, unknown> = {}) =>
    Object.assign({ key: k, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault: noop }, x);

  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = mountChat(sandboxA, "running", router, nodeMock);
    });
    expect(observed).toEqual(expect.arrayContaining([scroller, stubs.ol]));
    expect([scroller.scrollTop, focusCalls]).toEqual([400, [{ preventScroll: true }]]);

    scroller.scrollHeight = 520;
    await act(async () => onResize?.());
    expect([
      scroller.scrollTop,
      renderer.root.findByProps({ "data-tool-elapsed": true }).children.join(""),
      renderer.root.findByProps({ "data-tool-group-body": "open" }).props.className.includes("grid-rows-[1fr]"),
    ]).toEqual([520, expect.stringMatching(/^\d+s$/), true]);

    const ta = () => renderer.root.findByType("textarea");
    await act(async () => ta().props.onKeyDown(key("Escape")));
    await act(async () => {
      windowEvents.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), key("Escape")));
    });
    expect(interrupts).toBe(2);

    scroller.scrollHeight = 600;
    const done = toolEv("ev-3", [{ id: "tool-1", name: "Bash", result: { output: "ok", isError: false } }], false);
    await act(async () => {
      streams[0]!.onopen?.();
      streams[0]!.onmessage?.({
        lastEventId: "3",
        data: JSON.stringify({ id: "3", sandboxId: sandboxA, sequence: "3", kind: "runtime_event", event: done }),
      });
      streams[0]!.onmessage?.({
        lastEventId: "4",
        data: JSON.stringify({ id: "4", kind: "transition", status: "running" }),
      });
    });
    expect([
      scroller.scrollTop,
      renderer.root.findAllByProps({ "data-tool-elapsed": true }).length,
      renderer.root.findAllByProps({ "data-tool": "Bash" }).length,
    ]).toEqual([600, 0, 0]);

    await act(async () => renderer.unmount());
    await act(async () => {
      renderer = mountChat(sandboxB, "ready", router, nodeMock);
    });
    expect(focusCalls).toHaveLength(2);

    await act(async () => ta().props.onChange({ target: { value: "Line 1\nLine 2" } }));
    expect(ta().props.className).toContain("field-sizing-content");
    expect(ta().props.className).toContain("max-h-60");
    expect(renderer.root.findByProps({ "aria-label": "Message the agent" }).props.onChange).toBeUndefined();

    let prevented = false;
    await act(async () =>
      ta().props.onKeyDown(key("Enter", { shiftKey: true, preventDefault: () => (prevented = true) })),
    );
    expect([prevented, sent]).toEqual([false, []]);

    await act(async () => ta().props.onKeyDown(key("Enter", { preventDefault: () => (prevented = true) })));
    expect([prevented, ta().props.value]).toEqual([true, ""]);

    await act(async () => ta().props.onChange({ target: { value: "Second" } }));
    await act(async () => ta().props.onKeyDown(key("Enter", { metaKey: true })));
    await act(async () => ta().props.onKeyDown(key("Escape")));
    expect([sent, interrupts]).toEqual([["Line 1\nLine 2", "Second"], 2]);
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test("SandboxChat persists unsent composer drafts across sandbox switches and clears on send", async () => {
  const [sandboxA, sandboxB] = ["77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"];
  installDom(async (input) =>
    Response.json({
      status: "ready",
      configured: true,
      cursor: `ar1_${String(input).includes(sandboxB) ? sandboxB : sandboxA}_1`,
      hasMore: false,
      prompt: { state: "finished", conversationId: "c1" },
      events: [],
    }),
  );
  /* oxlint-disable landmines-testing/no-test-doubles -- Control send settlement in DOM-free renderer. */
  spyOn(sandboxActions, "sendToSandbox").mockImplementation(async () => ({
    ok: true,
    message: "Sent.",
    promptId: "p1",
  }));
  /* oxlint-enable landmines-testing/no-test-doubles */
  const formStub = { elements: { namedItem: () => null }, reset: noop, requestSubmit: noop };
  const nodeMock = (el: { type: unknown }) => (el.type === "form" ? formStub : null);

  let renderer!: ReactTestRenderer;
  const ta = () => renderer.root.findByType("textarea");
  const open = async (id: string) => {
    if (renderer) await act(async () => renderer.unmount());
    await act(async () => {
      renderer = mountChat(id, "ready", router, nodeMock);
    });
  };
  try {
    await open(sandboxA);
    await act(async () => ta().props.onChange({ target: { value: "Draft for sandbox A" } }));
    await open(sandboxB);
    expect(ta().props.value).toBe("");
    await act(async () => ta().props.onChange({ target: { value: "Draft for sandbox B" } }));
    await open(sandboxA);
    expect(ta().props.value).toBe("Draft for sandbox A");

    await act(async () =>
      ta().props.onKeyDown({
        key: "Enter",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        preventDefault: noop,
      }),
    );
    expect(ta().props.value).toBe("");
    await open(sandboxA);
    expect(ta().props.value).toBe("");
    await open(sandboxB);
    expect(ta().props.value).toBe("Draft for sandbox B");

    let resolveRefusal!: (result: { ok: false; error: string }) => void;
    /* oxlint-disable landmines-testing/no-test-doubles -- Hold refusal settlement across unmount and cache clear. */
    spyOn(sandboxActions, "sendToSandbox").mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveRefusal = resolve;
        }),
    );
    /* oxlint-enable landmines-testing/no-test-doubles */
    await act(async () =>
      ta().props.onKeyDown({
        key: "Enter",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        preventDefault: noop,
      }),
    );
    await act(async () => renderer.unmount());
    clearChatCache();
    await act(async () => {
      resolveRefusal({ ok: false, error: "This sandbox needs an account before it can resume." });
      await Promise.resolve();
    });
    expect(getChatDraft("org-1", sandboxB)).toBe("");
  } finally {
    mock.restore();
    await act(async () => renderer?.unmount());
  }
});

test("SandboxListRows navigates with j/k/arrows, opens on Enter, copies on c, and ignores inputs and dialogs", async () => {
  const pushed: string[] = [];
  const copied: string[] = [];
  const { windowEvents, fakeDocument } = installDom(async () => Response.json([]));
  let dialogOpen = false;
  /* oxlint-disable landmines-testing/no-test-doubles -- Provide clipboard and dialog query in DOM-free renderer. */
  const origNav = globalThis.navigator;
  Object.assign(fakeDocument, { querySelector: () => (dialogOpen ? {} : null) });
  Object.assign(globalThis, {
    navigator: { clipboard: { writeText: async (text: string) => void copied.push(text) } },
  });
  /* oxlint-enable landmines-testing/no-test-doubles */
  const spyRouter = { ...router, push: (href: string) => void pushed.push(href) } satisfies AppRouterInstance;
  const dispatch = (key: string, extra: Record<string, unknown> = {}) =>
    act(async () => {
      const { target, ...rest } = extra;
      const ev = Object.assign(new Event("keydown", { cancelable: true }), {
        key,
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        ...rest,
      });
      if (target !== undefined) Object.defineProperty(ev, "target", { value: target });
      windowEvents.dispatchEvent(ev);
    });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(
        <AppRouterContext.Provider value={spyRouter}>
          <SandboxListRows
            rows={[
              { id: "sb-1", canOpen: true, content: <article>Row 1</article> },
              { id: "sb-2", canOpen: false, content: <article>Row 2</article> },
            ]}
          />
        </AppRouterContext.Provider>,
      );
    });
    const focused = () =>
      renderer.root.findAllByProps({ "data-kb-focused": true }).map((n) => n.props["data-sandbox-row"]);
    expect(focused()).toEqual([]);
    await dispatch("j");
    expect(focused()).toEqual(["sb-1"]);
    await dispatch("ArrowDown");
    expect(focused()).toEqual(["sb-2"]);
    await dispatch("Enter");
    expect(pushed).toEqual([]);
    await dispatch("k");
    expect(focused()).toEqual(["sb-1"]);
    await dispatch("Enter");
    expect(pushed).toEqual(["/sandboxes/sb-1"]);
    await dispatch("c");
    expect(copied).toEqual(["sb-1"]);
    await dispatch("c", { target: { tagName: "INPUT" } });
    dialogOpen = true;
    await dispatch("j");
    expect([focused(), copied]).toEqual([["sb-1"], ["sb-1"]]);
    dialogOpen = false;
    await act(async () => {
      fakeDocument.dispatchEvent(new Event("focusin"));
    });
    expect(focused()).toEqual([]);
    await dispatch("j");
    expect(focused()).toEqual(["sb-1"]);
    await dispatch("Escape");
    expect(focused()).toEqual([]);
  } finally {
    /* oxlint-disable landmines-testing/no-test-doubles -- Restore global navigator. */
    Object.assign(globalThis, { navigator: origNav });
    /* oxlint-enable landmines-testing/no-test-doubles */
    await act(async () => renderer?.unmount());
  }
});

test("SandboxListTabs renders Button pagination range and actionable empty tab states, and SandboxRowMenu gates Stop/Delete by capability", () => {
  const pageHtml = renderToString(
    <AppRouterContext.Provider value={router}>
      <SandboxListTabs
        rows={[
          { id: "sb-1", canOpen: true, content: <article>One</article> },
          { id: "sb-2", canOpen: true, content: <article>Two</article> },
        ]}
        counts={{ all: 52, active: 2, need: 0, stopped: 50, failed: 0 }}
        tab="all"
        page={1}
        search=""
      />
    </AppRouterContext.Provider>,
  );
  expect(pageHtml).toContain("Showing 1–2 of 52");
  expect(pageHtml).toContain('href="?page=2"');
  expect(pageHtml).not.toContain("overflow-hidden");

  const emptyNeedHtml = renderToString(
    <AppRouterContext.Provider value={router}>
      <SandboxListTabs
        rows={[]}
        counts={{ all: 4, active: 1, need: 0, stopped: 3, failed: 0 }}
        tab="need"
        page={1}
        search=""
      />
    </AppRouterContext.Provider>,
  );
  expect(emptyNeedHtml).toContain("Nothing waiting for you");
  expect(emptyNeedHtml).toContain("View all 4 sandboxes");

  const hostStopped = renderToString(
    <AppRouterContext.Provider value={router}>
      <SandboxRowMenu id="sb-h" name="Host box" canOpen canManage status="stopped" provider="docker" />
    </AppRouterContext.Provider>,
  );
  expect(hostStopped).toContain('aria-label="Actions for Host box"');
  expect(hostStopped).toContain("size-8");
});

for (const shortcut of [false, true]) {
  test(`${shortcut ? "Sidebar" : "Page and toolbar"} launch is disabled until the first click can open the dialog`, async () => {
    const action = <SandboxLaunchAction shortcut={shortcut} />;
    const html = await new Response(await renderToReadableStream(action)).text();
    const trigger = html.match(/<button[^>]*aria-label="Launch a sandbox"[^>]*>/)?.[0];
    // oxlint-disable-next-line landmines-testing/no-test-doubles -- Isolate the server read and prove a failed request still opens the dialog.
    const read = spyOn(sandboxActions, "readLaunchDialogOptions").mockRejectedValue(new Error("Unavailable"));
    installDom(async () => {
      throw new Error("Unexpected request");
    });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(action);
    });
    try {
      const button = renderer.root.findByType("button");
      expect(button.props.disabled).toBeFalsy();
      expect(button.props["aria-expanded"]).toBe(false);
      await act(async () => {
        button.props.onClick(new Event("click"));
      });
      expect(button.props["aria-expanded"]).toBe(true);
      expect(trigger).toContain(' disabled=""');
    } finally {
      read.mockRestore();
      await act(async () => renderer.unmount());
    }
  });
}

import { type LiveSandbox, liveSandboxLook } from "./live-sandbox-view";
import { NAV_GROUPS } from "./navigation";

/**
 * The command menu (⌘K, #757): every page of the signed-in app and the actions people reach for, found by typing.
 * Pure, so the ranking is tested without a browser.
 */
export type Command = {
  id: string;
  label: string;
  /** Where it goes. */
  href: string;
  group: "Live sandboxes" | "Go to" | "Actions";
  /** Other words a person might type for it. */
  keywords?: readonly string[];
  sandbox?: LiveSandbox;
};

const CATALOG: readonly Command[] = [
  {
    id: "launch",
    label: "Launch a sandbox",
    href: "/sandboxes",
    group: "Actions",
    keywords: ["new", "start", "run"],
  },
  {
    id: "add-account",
    label: "Add a model account",
    href: "/harness",
    group: "Actions",
    keywords: ["claude", "codex", "chatgpt", "subscription", "account", "api", "key"],
  },
  {
    id: "connect-provider",
    label: "Connect a sandbox provider",
    href: "/providers/cloud",
    group: "Actions",
    keywords: ["boat", "modal", "hosting", "key", "cloud", "docker", "host", "machine"],
  },
  {
    id: "routines",
    label: "Routines",
    href: "/routines",
    group: "Go to",
    keywords: ["schedule", "interval", "pause", "runs"],
  },
  { id: "triggers", label: "Inbound triggers", href: "/triggers", group: "Go to", keywords: ["webhook"] },
  { id: "sandboxes", label: "Sandboxes", href: "/sandboxes", group: "Go to", keywords: ["agents", "logs", "running"] },
  {
    id: "durable-agents",
    label: "Durable agents",
    href: "/durable-agents",
    group: "Go to",
    keywords: ["actors", "sleeping", "hibernated", "events"],
  },
  {
    id: "environments",
    label: "Snapshots",
    href: "/snapshots",
    group: "Go to",
    keywords: ["environments", "goldens", "repositories"],
  },
  {
    id: "templates",
    label: "Templates",
    href: "/templates",
    group: "Go to",
    keywords: ["presets", "launch", "model", "variables"],
  },
  { id: "tools", label: "Tools", href: "/tools", group: "Go to", keywords: ["mcp", "connections"] },
  { id: "skills", label: "Skills", href: "/skills", group: "Go to", keywords: ["skillpack", "key", "private"] },
  {
    id: "variables",
    label: "Variables",
    href: "/variables",
    group: "Go to",
    keywords: ["secrets", "environment", "env", "config"],
  },
  {
    id: "harness",
    label: "Models",
    href: "/harness",
    group: "Go to",
    keywords: ["subscriptions", "accounts", "claude", "codex", "credentials", "harness"],
  },
  { id: "orgs", label: "Organizations", href: "/orgs", group: "Go to", keywords: ["members", "roles", "team"] },
  {
    id: "cloud-providers",
    label: "Cloud providers",
    href: "/providers/cloud",
    group: "Go to",
    keywords: ["boat", "modal", "provider", "account", "docker", "host"],
  },
  { id: "settings", label: "Settings", href: "/settings", group: "Go to", keywords: ["github", "account"] },
  {
    id: "api-keys",
    label: "Armada API keys",
    href: "/settings/api-keys",
    group: "Go to",
    keywords: ["api", "keys", "tokens", "service", "cli"],
  },
];

// Navigation owns visible destination names; keep historical command names searchable.
export const COMMANDS: readonly Command[] = CATALOG.map((command) => {
  const destination = NAV_GROUPS.flatMap((group) => group.links).find((link) => link.href === command.href);
  return command.group === "Go to" && destination
    ? {
        ...command,
        label: destination.label,
        keywords: [
          ...(command.keywords ?? []),
          command.label.toLowerCase(),
          ...command.label.toLowerCase().split(/\s+/),
        ],
      }
    : command;
});

export function commandsForOrganization(isAdmin: boolean, liveSandboxes?: readonly LiveSandbox[] | null) {
  const restricted = NAV_GROUPS.flatMap((group) => group.links).filter((link) => link.adminOnly);
  const base = isAdmin
    ? COMMANDS
    : COMMANDS.filter((command) => !restricted.some((link) => link.href === command.href));
  const live = liveSandboxCommands(liveSandboxes);
  return live.length ? [...live, ...base] : base;
}

/**
 * The commands that match `query`, best first: a label that starts with it, then a word of the label that does, then
 * a keyword that does, then the label containing it anywhere. Ties keep the list's order. An empty query is every
 * command, in order. Matching ignores case and surrounding space.
 */
export function matchCommands(query: string, commands: readonly Command[] = COMMANDS): Command[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...commands];
  const ranked: { command: Command; rank: number; index: number }[] = [];
  commands.forEach((command, index) => {
    const rank = rankOf(command, needle);
    if (rank !== null) ranked.push({ command, rank, index });
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.index - b.index).map((item) => item.command);
}

function rankOf(command: Command, needle: string): number | null {
  const label = command.label.toLowerCase();
  if (label.startsWith(needle)) return 0;
  if (label.split(/\s+/).some((word) => word.startsWith(needle))) return 1;
  if (command.keywords?.some((word) => word.startsWith(needle))) return 2;
  if (label.includes(needle)) return 3;
  return null;
}

/** The modifier a shortcut is pressed with on this platform: ⌘ on Apple systems, Ctrl elsewhere. */
export function modifierKey(platform: string): "⌘" | "Ctrl" {
  return /mac|iphone|ipad|ipod/i.test(platform) ? "⌘" : "Ctrl";
}

export function liveSandboxCommands(sandboxes: readonly LiveSandbox[] | null | undefined) {
  const empty: Command[] = [];
  if (!sandboxes?.length) return empty;
  return sandboxes.map((sandbox) => {
    const look = liveSandboxLook(sandbox);
    return {
      id: `sandbox:${sandbox.id}`,
      label: sandbox.label,
      href: `/sandboxes/${sandbox.id}`,
      group: "Live sandboxes",
      keywords: [sandbox.id, sandbox.id.slice(0, 8), sandbox.status, look.label.toLowerCase(), "live", "sandbox"],
      sandbox,
    } satisfies Command;
  });
}

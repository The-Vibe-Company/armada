import { describe, expect, test } from "bun:test";
import { isActiveLink, NAV_GROUPS, organizationSwitchDestination } from "./navigation.ts";

describe("sidebar navigation", () => {
  test("lists the owner's groups and destinations in order", () => {
    expect(NAV_GROUPS.map((group) => [group.label, group.links.map((link) => link.label)])).toEqual([
      ["Running", ["Sandboxes", "Durable agents", "Routines", "Inbound triggers"]],
      ["Launch from", ["Templates", "Snapshots"]],
      ["What agents have", ["Models", "Tools", "Skills", "Variables"]],
      ["Setup", ["Machines", "Organization", "Your connections"]],
    ]);
  });

  test("marks a page and the pages under it active, not a sibling sharing a prefix", () => {
    expect(isActiveLink("/routines", "/routines")).toBe(true);
    expect(isActiveLink("/routines/abc", "/routines")).toBe(true);
    expect(isActiveLink("/routinesx", "/routines")).toBe(false);
  });

  test("links Machines to provider setup", () => {
    const machines = NAV_GROUPS.flatMap((group) => group.links).find((link) => link.label === "Machines");
    expect(machines?.href).toBe("/providers/cloud");
  });
});

describe("organization switch destination", () => {
  test.each([
    ["/routines", "/routines"],
    ["/templates/template_old", "/templates"],
    ["/skills/skill_old", "/skills"],
    ["/variables", "/variables"],
    ["/providers/cloud", "/providers/cloud"],
    ["/snapshots/snapshot_old", "/snapshots"],
    ["/harness", "/harness"],
    ["/tools", "/tools"],
    ["/settings", "/settings"],
    ["/orgs/org_old/members", "/orgs/org_new"],
    ["/sandboxes/sandbox_old", "/sandboxes"],
    ["/durable-agents/agent_old", "/durable-agents"],
    ["/unknown", "/sandboxes"],
    ["/constructor", "/sandboxes"],
    ["//external.example", "/sandboxes"],
    ["/routines-other", "/sandboxes"],
    ["orgs", "/orgs/org_new"],
    ["credentials", "/harness"],
    ["connections", "/tools"],
  ])("switches from %s to %s without old organization item IDs", (pathname, expected) => {
    expect(organizationSwitchDestination(pathname, "org_new")).toBe(expected);
  });
});

test("organization switches retain triggers only for target organization admins", () => {
  expect(organizationSwitchDestination("/triggers", "org_new", true)).toBe("/triggers");
  expect(organizationSwitchDestination("/triggers", "org_new", false)).toBe("/sandboxes");
});

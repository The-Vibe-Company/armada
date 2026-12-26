import { expect, test } from "bun:test";
import { Children, type ComponentProps, isValidElement } from "react";
import { renderToString } from "react-dom/server";
import { ConfirmedAction } from "@/components/confirmed-action";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DurableAgent } from "@/lib/durable-agents";
import { agent as fixture } from "@/lib/durable-agents.fixture";
import { DurableAgentDetail } from "./durable-agents";

const agent = { ...fixture("running"), activeSandboxId: "30000000-0000-4000-8000-000000000009" };
const render = (value: DurableAgent, canArchive: boolean) =>
  renderToString(
    <TooltipProvider>
      <DurableAgentDetail
        agent={value}
        templateName="Triage"
        sandboxes={[{ sandbox_id: "30000000-0000-4000-8000-000000000008", generation: 2, created_at: agent.createdAt }]}
        canArchive={canArchive}
        now={Date.parse(agent.updatedAt)}
      />
    </TooltipProvider>,
  );

test("an awake agent links its current and past sandboxes and offers Archive to who may use it", () => {
  const html = render(agent, true);
  expect(html).toContain('href="/sandboxes/30000000-0000-4000-8000-000000000009"');
  expect(html).toContain('href="/sandboxes/30000000-0000-4000-8000-000000000008"');
  expect(html).toContain("Triage, revision 2");
  expect(html).toContain('data-durable-status="running"');
  expect(html).toContain("Archive triage");
});

test("archive warns that cleanup runs in the background and waits for an offline Docker host", () => {
  const detail = DurableAgentDetail({ agent, canArchive: true, sandboxes: [], now: Date.parse(agent.updatedAt) });
  const description = Children.toArray(detail.props.children)
    .filter(isValidElement<ComponentProps<typeof ConfirmedAction>>)
    .find((child) => child.type === ConfirmedAction)?.props.description;
  expect(description).toContain("Queued events fail and alarms are canceled.");
  expect(description).toContain("stops the sandbox and permanently deletes its state volume in the background");
  expect(description).toContain("For Docker agents, cleanup waits until the host reconnects if it is offline.");
  expect(description).toContain("This cannot be undone.");
});

test("a sleeping agent reads as hibernated, and Archive is absent without the right", () => {
  const html = render({ ...agent, status: "sleeping", activeSandboxId: null }, false);
  expect(html).toContain("Hibernated, no compute running");
  expect(html).not.toContain("Archive triage");
});

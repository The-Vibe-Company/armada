import type { DurableAgent } from "./durable-agents.ts";

export const ORG = "10000000-0000-4000-8000-000000000001";
export const OWNER = "20000000-0000-4000-8000-000000000001";
export const ID = "40000000-0000-4000-8000-000000000001";
export const agent = (status: DurableAgent["status"], id = ID) =>
  ({
    id,
    orgId: ORG,
    ownerId: OWNER,
    externalRef: "triage",
    provider: "modal",
    goldenId: null,
    templateId: "50000000-0000-4000-8000-000000000001",
    templateRevision: 2,
    entrypoint: ["/usr/bin/node", "/app/actor.mjs"],
    stateDir: "/var/lib/armada-state",
    allowedChildTemplates: [],
    idleTimeoutSeconds: 45,
    orgSubscriptionAccess: false,
    modelAccountIds: [],
    status,
    activeSandboxId: null,
    generation: 3,
    lastEventAt: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T11:00:00.000Z",
  }) satisfies DurableAgent;

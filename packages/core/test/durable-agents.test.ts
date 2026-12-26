import { describe, expect, test } from "bun:test";
import {
  DURABLE_ACTOR_PROTOCOL as CONTRACT_PROTOCOL,
  durableActorEvent,
  durableAgentOperations,
} from "@armada/core/contract";
import {
  assertDurableVolumeSupported,
  type CreateDurableAgentRequest,
  DURABLE_ACTOR_PROTOCOL,
  type DurableAgent,
  durableActorHttpRoutes,
} from "@armada/core/durable-agents";
import { capabilities } from "@armada/core/machine-capabilities";
import { parseDockerDurableVolume } from "../src/docker-durable-volume.ts";

const id = "abc12345-0000-4000-8000-000000000001";
const orgId = "abc12345-0000-4000-8000-000000000002";
const now = "2026-12-07T19:00:00Z";
const createRequest = {
  externalRef: "example-actor",
  provider: "modal",
  entrypoint: ["bun", "run", "actor.ts", ""],
  goldenId: id,
} satisfies CreateDurableAgentRequest;

const agent: DurableAgent = {
  ...createRequest,
  id,
  orgId,
  ownerId: id,
  templateId: null,
  templateRevision: null,
  stateDir: "/var/lib/armada-state",
  allowedChildTemplates: [],
  idleTimeoutSeconds: 45,
  orgSubscriptionAccess: false,
  modelAccountIds: [],
  status: "sleeping",
  activeSandboxId: null,
  generation: 0,
  lastEventAt: null,
  createdAt: now,
  updatedAt: now,
};

const event = { type: "sync.requested", payload: { items: [42, null] }, idempotencyKey: "sync-request-0001" };
const { create, list, get, enqueueEvent, archive, selfAlarm, selfEmit, selfSpawnChild, selfIdle } =
  durableAgentOperations;

test("both entry points share the actor HTTP protocol", () => {
  expect(DURABLE_ACTOR_PROTOCOL).toBe(CONTRACT_PROTOCOL);
  expect(DURABLE_ACTOR_PROTOCOL).toBe("armada-actor-http@1");
  expect(durableActorHttpRoutes).toEqual({
    health: { method: "GET", path: "/health" },
    events: { method: "POST", path: "/events" },
    drain: { method: "POST", path: "/drain" },
  });
});

test("durable volumes are available only on providers with the capability", () => {
  for (const provider of ["modal", "docker"] as const) {
    expect(capabilities(provider).durableVolume).toBe(true);
    expect(() => assertDurableVolumeSupported(provider)).not.toThrow();
  }
  expect(() => assertDurableVolumeSupported("boat")).toThrow("does not support durable volumes");
  expect(create.input.body.safeParse({ ...createRequest, provider: "boat" }).success).toBe(false);
  expect(get.output.safeParse({ ...agent, provider: "boat" }).success).toBe(false);
});

describe("durable agent creation", () => {
  const host = {
    provider: "docker",
    templateId: id,
    externalRef: "counter",
    entrypoint: ["node", "actor.mjs"],
  } satisfies CreateDurableAgentRequest;

  test("a host requires a template and returns the pinned revision without a golden", () => {
    expect(create.input.body.parse(host)).toMatchObject({ ...host, stateDir: agent.stateDir });
    for (const invalid of [
      { ...host, provider: "boat" },
      { ...createRequest, provider: host.provider },
      { ...host, goldenId: id },
      { ...host, hostId: id },
      { ...host, snapshotId: id },
    ])
      expect(create.input.body.safeParse(invalid).success).toBe(false);
    const pinned = { ...agent, ...host, goldenId: null, templateRevision: 1 };
    expect(get.output.parse(pinned)).toEqual(pinned);
    for (const change of [{ goldenId: id }, { templateRevision: null }, { templateId: null }, { stateDir: "/tmp" }])
      expect(get.output.safeParse({ ...pinned, ...change }).success).toBe(false);
  });

  test("host creation and daemon descriptors share mount exclusions without restricting Modal", () => {
    for (const stateDir of ["/tmp/state", "/root/data", "/var", "/var/run", "/var/tmp/a", "/var/lock", "/.dockerenv"]) {
      expect(create.input.body.safeParse({ ...host, stateDir }).success).toBe(false);
      expect(parseDockerDurableVolume({ actorId: id, mountPath: stateDir, initialize: true })).toBeUndefined();
      expect(create.input.body.safeParse({ ...createRequest, stateDir }).success).toBe(true);
    }
    for (const stateDir of ["/rooted/data", "/var/runtime", "/tmp-data", agent.stateDir]) {
      expect(create.input.body.safeParse({ ...host, stateDir }).success).toBe(true);
      expect(parseDockerDurableVolume({ actorId: id, mountPath: stateDir, initialize: true })).toBeDefined();
    }
  });

  test("supplies storage and idle defaults for a golden-backed actor", () => {
    expect(create.input.body.parse(createRequest)).toEqual({
      ...createRequest,
      stateDir: "/var/lib/armada-state",
      allowedChildTemplates: [],
      idleTimeoutSeconds: 45,
      orgSubscriptionAccess: false,
      modelAccountIds: [],
    });
  });

  test("accepts a launch template, pinned revision, and a custom state directory", () => {
    const { goldenId, ...fields } = createRequest;
    const fromTemplate = {
      ...fields,
      templateId: goldenId,
      templateRevision: 2,
      stateDir: "/data/actor-state",
      allowedChildTemplates: [id],
      idleTimeoutSeconds: 60,
      orgSubscriptionAccess: true,
      modelAccountIds: [id],
    };
    expect(create.input.body.parse(fromTemplate)).toEqual(fromTemplate);
    expect(create.input.body.safeParse({ ...fromTemplate, goldenId }).success).toBe(false);
  });

  test.each([[], [""], ["   "], ["bun", "bad\0arg"], ["bun", 1]].map((entrypoint) => ({ entrypoint })))(
    "rejects invalid entrypoint $entrypoint",
    ({ entrypoint }) => {
      expect(create.input.body.safeParse({ ...createRequest, entrypoint }).success).toBe(false);
    },
  );

  test.each([
    "state",
    "/",
    "//data/actor",
    "/data/../actor",
    "/data/./actor",
    "/data/actor/",
    "/data\\actor",
    "/data/\0actor",
    "/proc/actor",
    "/opt",
    "/opt/armada/artifact-cache",
  ])("rejects unsafe mount path %s", (stateDir) => {
    expect(create.input.body.safeParse({ ...createRequest, stateDir }).success).toBe(false);
  });
});

test("org operations take an org selector and return metadata without credentials or ciphertext", () => {
  expect(list.input.query.parse({ org: "example" })).toEqual({ org: "example" });
  expect(get.input.path.id.parse(id)).toBe(id);
  expect(create.output.parse(agent)).toEqual(agent);
  expect(get.output.parse(agent)).toEqual(agent);
  expect(list.output.parse({ agents: [agent] })).toEqual({ agents: [agent] });
  expect(archive.output.parse({ id, status: "archived" })).toEqual({ id, status: "archived" });
  for (const field of ["actorToken", "actorTokenHash", "payloadEnc", "volumeName"]) {
    expect(get.output.safeParse({ ...agent, [field]: "placeholder" }).success).toBe(false);
  }
});

test("an enqueued event and the actor delivery share the type, payload, and idempotency key", () => {
  expect(enqueueEvent.input.body.parse(event)).toEqual(event);
  expect(enqueueEvent.output.parse({ id, status: "acked" })).toEqual({ id, status: "acked" });
  expect(durableActorEvent.parse({ id, ...event })).toEqual({ id, ...event });
  expect(enqueueEvent.input.body.safeParse({ ...event, payload: { value: undefined } }).success).toBe(false);
});

test.each(["", "short", "x".repeat(129), "contains whitespace", "trailing-newline-\n", undefined])(
  "rejects invalid event idempotency key %j",
  (idempotencyKey) => {
    expect(enqueueEvent.input.body.safeParse({ ...event, idempotencyKey }).success).toBe(false);
  },
);

test("self-control accepts alarm, emit, child, and idle requests for the authenticated actor", () => {
  const alarm = { alarmKey: "next-sync", wakeAt: now, payload: null };
  const emit = { type: "sync.completed", payload: { count: 1 } };
  const child = { templateId: id, idempotencyKey: event.idempotencyKey };
  expect(selfAlarm.input.body.parse(alarm)).toEqual(alarm);
  expect(selfAlarm.input.body.safeParse({ ...alarm, wakeAt: "tomorrow" }).success).toBe(false);
  expect(selfAlarm.output.parse({ id, status: "scheduled" })).toEqual({ id, status: "scheduled" });
  expect(selfEmit.input.body.parse(emit)).toEqual(emit);
  expect(selfEmit.output.parse({ accepted: true })).toEqual({ accepted: true });
  expect(selfSpawnChild.input.body.parse(child)).toEqual(child);
  expect(selfSpawnChild.input.body.parse({ ...child, stopOnIdleSeconds: 60 })).toEqual({
    ...child,
    stopOnIdleSeconds: 60,
  });
  expect(selfSpawnChild.input.body.safeParse({ ...child, stopOnIdleSeconds: 86401 }).success).toBe(false);
  expect(selfSpawnChild.output.parse({ sandboxId: id })).toEqual({ sandboxId: id });
  expect(selfIdle.input.body.parse(undefined)).toEqual({});
  expect(selfIdle.output.parse({ status: "draining" })).toEqual({ status: "draining" });

  expect(selfAlarm.input.body.safeParse({ ...alarm, actorId: id }).success).toBe(false);
  expect(selfEmit.input.body.safeParse({ ...emit, orgId }).success).toBe(false);
  expect(selfSpawnChild.input.body.safeParse({ ...child, parentActorId: id }).success).toBe(false);
  expect(selfIdle.input.body.safeParse({ actorId: id }).success).toBe(false);
  expect([selfAlarm.route, selfEmit.route, selfSpawnChild.route, selfIdle.route]).toEqual([
    { method: "POST", path: "/api/v1/actors/self/alarms" },
    { method: "POST", path: "/api/v1/actors/self/emit" },
    { method: "POST", path: "/api/v1/actors/self/children" },
    { method: "POST", path: "/api/v1/actors/self/idle" },
  ]);
});

describe("durable agent image update", () => {
  const { updateImage } = durableAgentOperations;
  const templateId = "abc12345-0000-4000-8000-000000000003";
  const template = (templateRevision: number) => ({ templateId, templateRevision });

  test("is an owner write at the image route with a generation fence and explicit sources", () => {
    expect(updateImage).toMatchObject({
      name: "updateDurableAgentImage",
      route: { method: "POST", path: "/api/v1/durable-agents/{id}/image" },
      readOnly: false,
      destructive: false,
    });
    const body = { expectedGeneration: 3, expected: template(1), target: template(2) };
    expect(updateImage.input.body.parse(body)).toEqual(body);
    const golden = { expectedGeneration: 0, expected: { goldenId: id }, target: { goldenId: orgId } };
    expect(updateImage.input.body.parse(golden)).toEqual(golden);
    expect(updateImage.input.path.id.parse(id)).toBe(id);
    expect(updateImage.output.parse(agent)).toEqual(agent);
  });

  test.each([
    { expected: template(1), target: template(2) },
    { expectedGeneration: -1, expected: template(1), target: template(2) },
    { expectedGeneration: 1.5, expected: template(1), target: template(2) },
    { expectedGeneration: 0, target: template(2) },
    { expectedGeneration: 0, expected: template(1) },
    { expectedGeneration: 0, expected: template(1), target: { templateId } },
    { expectedGeneration: 0, expected: template(1), target: template(0) },
    { expectedGeneration: 0, expected: template(1), target: { ...template(2), goldenId: id } },
    { expectedGeneration: 0, expected: { goldenId: "latest" }, target: { goldenId: id } },
    { expectedGeneration: 0, expected: template(1), target: template(2), stateDir: "/data/other" },
  ])("rejects malformed image update %#", (body) => {
    expect(updateImage.input.body.safeParse(body).success).toBe(false);
  });
});

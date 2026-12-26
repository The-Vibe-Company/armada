import { expect, test } from "bun:test";
import { durableAgentOperations } from "@armada/core/contract";
import { generateOpenApi } from "../src/openapi.ts";
import { publishedRequest } from "./published-response.ts";

test("the published durable create schema accepts only supported sources and mount paths", () => {
  const create = publishedRequest("durable-agents");
  const id = "11111111-1111-4111-8111-111111111111";
  const base = { externalRef: "counter", entrypoint: ["node", "/home/user/counter/actor.mjs"] };
  const host = { ...base, provider: "docker", templateId: id };
  expect(create.safeParse({ ...host, stateDir: "/var/lib/actor" }).success).toBe(true);
  expect(create.safeParse({ ...base, provider: "modal", goldenId: id, stateDir: "/tmp/state" }).success).toBe(true);
  expect(create.safeParse({ ...base, provider: "docker", goldenId: id }).success).toBe(false);
  expect(create.safeParse({ ...host, provider: "boat" }).success).toBe(false);
  for (const stateDir of ["/tmp/state", "/root/data", "/var", "/opt", "/data/../test"])
    expect(create.safeParse({ ...host, stateDir }).success).toBe(false);
});

test("durable contracts are published in the integration projection", () => {
  const admin = generateOpenApi({ projection: "admin" });
  const durable = generateOpenApi();
  for (const operation of Object.values(durableAgentOperations)) {
    const { path, method } = operation.route;
    expect(admin.paths[path]).toBeUndefined();
    expect(durable.paths[path]?.[method.toLowerCase()]).toMatchObject({
      security: [operation.audience === "agent" ? { actorToken: [] } : { serviceToken: [] }],
    });
  }
  const image = durable.paths[durableAgentOperations.updateImage.route.path]?.post as
    | { requestBody?: unknown; responses?: Record<string, unknown> }
    | undefined;
  const body = JSON.stringify(image?.requestBody);
  for (const field of ["expectedGeneration", "expected", "target", "templateRevision", "goldenId"])
    expect(body).toContain(`"${field}"`);
  expect(JSON.stringify(image?.responses?.["200"])).not.toContain("volumeName");
  expect(durable.components.securitySchemes.actorToken).toMatchObject({ type: "http", scheme: "bearer" });
});

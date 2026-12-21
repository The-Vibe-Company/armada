import { expect, test } from "bun:test";
import { durableAgentOperations } from "@armada/core/contract";
import { generateOpenApi } from "../src/openapi.ts";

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

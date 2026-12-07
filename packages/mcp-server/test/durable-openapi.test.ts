import { expect, test } from "bun:test";
import { durableAgentOperations } from "@armada/core/contract";
import { generateOpenApi } from "../src/openapi.ts";

test("durable contracts project alongside mounted routes when enabled", () => {
  const defaults = generateOpenApi();
  const durable = generateOpenApi({ includeDurableAgents: true });
  for (const operation of Object.values(durableAgentOperations)) {
    const { path, method } = operation.route;
    expect(defaults.paths[path]).toBeUndefined();
    expect(durable.paths[path]?.[method.toLowerCase()]).toMatchObject({
      security: [operation.audience === "agent" ? { actorToken: [] } : { serviceToken: [] }],
    });
  }
  expect(durable.components.securitySchemes.actorToken).toMatchObject({ type: "http", scheme: "bearer" });
});

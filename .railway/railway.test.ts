import { expect, test } from "bun:test";
import { createRailwayContext, project } from "railway/iac";
import program, { partial } from "./railway.ts";

const targets = [
  ["staging", "457c425e-40ca-4a0e-b38f-42f6f2a573bf"],
  ["production", "44fcca41-792d-44a1-98dc-3baf2fc40575"],
] as const;

async function target(
  environmentName: string,
  environmentId: string,
  name = "armada-mcp",
  projectId = "c2f9ded9-2646-402d-9f7d-6048b2dde383",
) {
  const prior = process.env.ARMADA_RAILWAY_SERVICE_NAME;
  try {
    process.env.ARMADA_RAILWAY_SERVICE_NAME = name;
    return await program(
      createRailwayContext({ projectId, projectName: "armada", environmentId, environmentName }),
      project,
    );
  } finally {
    if (prior === undefined) delete process.env.ARMADA_RAILWAY_SERVICE_NAME;
    else process.env.ARMADA_RAILWAY_SERVICE_NAME = prior;
  }
}

test.each(targets)("preserves the current GitHub source and managed settings in %s", async (env, id) => {
  const config = await target(env, id);
  expect(partial).toBe("armada-server");
  expect(config).toMatchObject({ name: "armada", variables: { managed: false } });
  expect(config.resources).toHaveLength(1);
  expect(config.resources?.[0]).toEqual({
    address: "service.armada-mcp",
    name: "armada-mcp",
    type: "service",
    kind: "github",
    source: { type: "github", repo: "The-Vibe-Company/armada", ...(env === "staging" ? { branch: "main" } : {}) },
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    deploy: {
      healthcheckPath: "/healthz",
      healthcheckTimeout: 180,
      restartPolicyType: "ALWAYS",
      overlapSeconds: 180,
      drainingSeconds: 30,
    },
  });
});

test("rejects a different project, a mismatched environment or another service", async () => {
  await expect(target("staging", targets[0][1], "armada-mcp", "different")).rejects.toThrow();
  await expect(target("staging", targets[1][1])).rejects.toThrow();
  await expect(target("production", targets[1][1], "other")).rejects.toThrow();
});

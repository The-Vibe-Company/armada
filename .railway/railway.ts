import { defineRailway, github, project, service } from "railway/iac";

export const partial = "armada-server";

const targets = new Map([
  ["staging", { id: "457c425e-40ca-4a0e-b38f-42f6f2a573bf", branch: "main" }],
  ["production", { id: "44fcca41-792d-44a1-98dc-3baf2fc40575", branch: null }],
]);

export default defineRailway((ctx) => {
  const name = process.env.ARMADA_RAILWAY_SERVICE_NAME;
  const target = targets.get(ctx.environmentName ?? "");
  if (
    name !== "armada-mcp" ||
    ctx.projectName !== "armada" ||
    ctx.projectId !== "c2f9ded9-2646-402d-9f7d-6048b2dde383" ||
    !target ||
    target.id !== ctx.environmentId
  ) {
    throw new Error("The linked project, environment and service must match the reviewed Armada deployment.");
  }
  return {
    variables: { managed: false },
    ...project(ctx.projectName, {
      resources: [
        service(name, {
          source: github("The-Vibe-Company/armada", { branch: target.branch }),
          build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
          deploy: {
            healthcheckPath: "/healthz",
            healthcheckTimeout: 180,
            restartPolicyType: "ALWAYS",
            overlapSeconds: 180,
            drainingSeconds: 30,
          },
        }),
      ],
    }),
  };
});

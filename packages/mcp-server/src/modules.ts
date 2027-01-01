import { registeredControlRoutes } from "./control-routes.ts";
import { durableRoutes } from "./durable-agents-control.ts";
import { controlMountModule, scriptedModelModule, triggerModule } from "./server-mounts.ts";
import { registerServer } from "./server-registration.ts";
import {
  delegatedAccessModule,
  dockerModule,
  invitationModule,
  jobsModule,
  mcpBackgroundModule,
  mcpModule,
  modalModule,
  outputModule,
  routineModule,
  runtimeModule,
} from "./server-worker-modules.ts";

export const { controlRoutes, assembleServer } = registerServer(registeredControlRoutes, [
  scriptedModelModule,
  triggerModule,
  jobsModule,
  outputModule,
  delegatedAccessModule,
  mcpBackgroundModule,
  dockerModule,
  runtimeModule,
  modalModule,
  mcpModule,
  ({ mounts }) => mounts.push((services) => [durableRoutes(services)]),
  controlMountModule,
  invitationModule,
  routineModule,
]);

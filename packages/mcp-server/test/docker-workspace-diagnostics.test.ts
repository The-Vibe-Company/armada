import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { logWorkspaceCommand } from "../src/runtime-workspace-diagnostics.ts";

const info = spyOn(console, "info");
afterEach(() => info.mockClear());

test("Docker checkout commands log the same workspace timings as runtime workspace steps", () => {
  const scope = { sandboxId: randomUUID(), epoch: "2" };
  const checkout = `docker_checkout_${randomUUID()}`;
  logWorkspaceCommand(scope, checkout, "result_acknowledged", 1_000, { durationMs: 40 });
  logWorkspaceCommand(scope, `docker_prompt_${randomUUID()}`, "result_acknowledged", 1_000);
  logWorkspaceCommand(scope, `${checkout}_extra`, "observed", 1_000);
  expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    {
      event: "runtime_workspace_command",
      ...scope,
      commandId: checkout,
      stage: "result_acknowledged",
      observedAtMs: 1_000,
      durationMs: 40,
    },
  ]);
});

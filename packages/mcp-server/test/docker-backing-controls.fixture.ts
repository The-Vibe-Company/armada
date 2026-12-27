import { expect } from "bun:test";
import { createServiceToken, createSqlAuthStore } from "@armada/auth";
import { sandboxOperations, sandboxRestOperations } from "@armada/core/contract";
import { createSqlVaultStore } from "@armada/core/server";
import { handleControlRequest } from "../src/control.ts";
import { createSqlData } from "../src/data.ts";
import { pruneCompletedDockerHostJobs } from "../src/docker-host-store.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { pruneCompletedJobs } from "../src/jobs/store.ts";
import type { dockerWakeFixture } from "./docker-wake.fixture.ts";

export function backingControls(
  {
    sql,
    config,
    actor,
    read,
  }: Pick<Awaited<ReturnType<typeof dockerWakeFixture>>, "sql" | "config" | "actor" | "read">,
  sandbox: string,
  remove?: () => Promise<void>,
) {
  const authStore = createSqlAuthStore(sql);
  const { stopSandbox } = sandboxOperations;
  const { deleteSandbox } = sandboxRestOperations;
  let now = 0;
  const clock = {
    now: () => now,
    async wait(ms: number) {
      if (!remove) throw Error("Unexpected cleanup dispatch.");
      now += ms;
      await remove();
    },
  };
  const control = async (operation: "stop" | "delete", userId = actor.ownerId) => {
    const { token } = await createServiceToken(authStore, { userId, orgName: actor.orgId, now: new Date(0) });
    const route = operation === "stop" ? stopSandbox.route : deleteSandbox.route;
    const response = await handleControlRequest(
      new Request(config.publicUrl + route.path.replace("{id}", sandbox), {
        method: route.method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(operation === "stop" && { body: JSON.stringify({ id: sandbox, request_id: crypto.randomUUID() }) }),
      }),
      {
        authStore,
        store: createSqlVaultStore(sql),
        encryptionKey: config.encryptionKey,
        data: createSqlData(sql),
        providers: {
          resolve: async () => {
            throw Error("Unexpected provider fallback");
          },
        },
        dockerControls: createDockerSandboxControls(sql, config.encryptionKey, { clock, timeoutMs: 250 }),
        supabase: { supabaseUrl: "https://project.supabase.co", anonKey: "fixture" },
      },
    );
    if (!response) throw Error("Missing control route.");
    return response;
  };
  const stopBacking = async () => {
    const stop = await control("stop");
    expect(stop.status).toBe(200);
    expect(stopSandbox.output.parse(await stop.json())).toEqual({ id: sandbox, status: "stopped" });
  };
  const removeBacking = async (userId = actor.ownerId) => {
    const response = await control("delete", userId);
    expect(response.status).toBe(200);
    expect(deleteSandbox.output.parse(await response.json())).toEqual({ id: sandbox, status: "deleted" });
    expect((await read()).activeSandboxId).toBe(sandbox);
  };
  const prune = async () => {
    const cutoff = new Date(Date.UTC(2099, 0, 1));
    await pruneCompletedJobs(sql, cutoff, cutoff);
    await pruneCompletedDockerHostJobs(sql, cutoff);
  };
  return { stopBacking, removeBacking, control, prune };
}

import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@armada/agent-runtime";
import type { DockerDurableLaunchPayload } from "../src/docker-durable-admission.ts";
import { hash } from "../src/durable-agents-store.ts";
import { DURABLE_WAKE } from "../src/jobs/runner.ts";
import { transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { dockerWakeFixture } from "./docker-wake.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const seeded = rowOnlyDatabase();
const fixture = async () => dockerWakeFixture(await seeded());
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function detached({ db, read }: Fixture) {
  expect((await read()).activeSandboxId).toBeNull();
  const { rows } = await db.query(
    `select (select count(*)::int from sandboxes) as sandboxes,
       (select count(*)::int from docker_machine_bindings) as bindings,
       (select count(*)::int from jobs where kind='launch') as launches,
       (select count(*)::int from durable_agent_sandboxes) as links,
       (select count(*)::int from docker_host_jobs) as mailbox`,
  );
  expect(rows).toEqual([{ sandboxes: 0, bindings: 0, launches: 0, links: 0, mailbox: 0 }]);
}

test("the current wake claim attaches one launch using the actor locked at commit", async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  const event = await f.enqueue(key);
  expect(await f.step()).toBe("retry");
  expect(await f.read()).toMatchObject({ status: "waking", generation: 1, activeSandboxId: null });
  const job = await f.claim();
  const result = await f.run(job);
  await f.store.transaction((tx) => f.store.updateAccounts(tx, f.actor, { orgSubscriptionAccess: true }));
  await detached(f);
  expect(await f.finish(job, result)).toBe("retry");
  const { activeSandboxId } = await f.read();
  const { rows } = await f.db.query(
    `select s.id,s.status,d.generation,j.state,j.attempts from sandboxes s
     join durable_agent_sandboxes d on d.sandbox_id=s.id and d.actor_id=$1
     join jobs j on j.sandbox_id=s.id and j.generation=s.lifecycle_generation and j.kind='launch'`,
    [f.actor.id],
  );
  expect(rows).toEqual([{ id: activeSandboxId, status: "starting", generation: 1, state: "queued", attempts: 0 }]);
  const launch = (await f.jobs.claim("launch", f.worker, 30, 1))!;
  const payload = launch.payload as DockerDurableLaunchPayload;
  expect(payload.durableActorOrgSubscriptions.enabled).toBe(true);
  expect(payload.actorGeneration).toBe(1);
  expect(payload.host).toMatchObject({ hostId: f.hostId, installationId: f.installationId });
  expect(await f.step(false)).toBe("retry");
  expect(await f.enqueue(key)).toEqual(event);
  expect((await f.read()).activeSandboxId).toBe(activeSandboxId);
  expect((await f.db.query("select 1 from runtime_commands")).rows).toHaveLength(0);
});

test.each([
  ["disabled placement", "", ""],
  ["drain", "update docker_hosts set draining_at=now()", "update docker_hosts set draining_at=null"],
  ["retired template", "update launch_templates set status='deleted'", "update launch_templates set status='active'"],
  ["offline host", "update docker_hosts set last_seen_at=null", "update docker_hosts set last_seen_at=now()"],
  [
    "inaccessible template",
    "update launch_templates set owner_id=(select owner_id from docker_hosts)",
    "update launch_templates set owner_id=(select owner_id from durable_agents)",
  ],
  ["disk pressure", "update docker_hosts set disk_free_bytes=1", "update docker_hosts set disk_free_bytes=null"],
  [
    "missing issuer grant",
    "delete from mcp_actor_epochs where user_id=(select owner_id from docker_hosts)",
    "insert into mcp_actor_epochs(org_id,user_id,epoch) select org_id,owner_id,2 from docker_hosts",
  ],
  [
    "capacity",
    "update docker_hosts set available_cpus=0,available_memory_bytes=0,max_sandboxes=null",
    "update docker_hosts set available_cpus=null,available_memory_bytes=null,max_sandboxes=1",
  ],
  [
    "replaced installation",
    "update docker_hosts set installation_id=gen_random_uuid()",
    "update docker_hosts set installation_id=(select docker_installation_id from durable_agents)",
  ],
] as const)("a fresh wake refused for %s fails its event and another event can recover", async (_, change, repair) => {
  const f = await fixture();
  const key = crypto.randomUUID();
  const { id } = await f.enqueue(key);
  await f.step(Boolean(change));
  const job = await f.claim();
  const result = await f.run(job, Boolean(change));
  if (change) await f.db.query(change);
  const status = await f.finish(job, result);
  await detached(f);
  expect((await f.read()).status).toBe("error");
  expect(await f.enqueue(key)).toEqual({ id, status: "failed" });
  if (status === "retry") expect(await f.step(false)).toBe("done");
  if (repair) await f.db.query(repair);
  await f.enqueue();
  await f.step();
  await f.step();
  const next = await f.read();
  expect(next.generation).toBe(2);
  expect(next.activeSandboxId).not.toBeNull();
  expect(await f.enqueue(key)).toEqual({ id, status: "failed" });
});

test("refusing the oldest event on a newer claim preserves the newer wake", async () => {
  const f = await fixture();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  await f.enqueue(first);
  await f.step();
  await f.db.query("update durable_agent_events set created_at='-infinity'");
  const queued = await f.enqueue(second);
  const job = (await f.jobs.claim(DURABLE_WAKE, f.worker, 30, 1))!;
  expect(job.payload).toMatchObject({ eventId: queued.id });
  expect(await f.finish(job, await f.run(job, false))).toBe("retry");
  expect((await f.enqueue(first)).status).toBe("failed");
  expect(await f.enqueue(second)).toEqual(queued);
  for (let turn = 0; turn < 3; turn++) await f.step();
  const current = await f.read();
  expect(current.generation).toBe(2);
  expect(current.activeSandboxId).not.toBeNull();
  expect(await f.enqueue(second)).toEqual(queued);
});

test("a refusal after reserving the machine generation rolls back only the admission", async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  await f.enqueue(key);
  await f.step();
  await f.db.exec(`
    create function pg_temp.refuse_start() returns trigger language plpgsql as $$ begin return null; end $$;
    create trigger refuse_start before insert on sandboxes for each row execute function pg_temp.refuse_start();
  `);
  try {
    await f.step();
  } finally {
    await f.db.exec("drop trigger refuse_start on sandboxes; drop function pg_temp.refuse_start()");
  }
  await detached(f);
  expect((await f.read()).status).toBe("error");
  expect((await f.enqueue(key)).status).toBe("failed");
});

test("lost admission claims consume the existing attempt budget and leave the actor recoverable", async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  await f.enqueue(key);
  await f.step();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const job = await f.claim();
    expect(job.attempts).toBe(attempt);
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
  }
  expect(await f.step()).toBe("done");
  await detached(f);
  expect((await f.read()).status).toBe("error");
  expect((await f.enqueue(key)).status).toBe("failed");
  await f.enqueue();
  await f.step();
  await f.step();
  expect((await f.read()).activeSandboxId).not.toBeNull();
});

test("an interrupted attachment rolls back the launch and the reclaimed wake is fenced", async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  const event = await f.enqueue(key);
  await f.step();
  const job = await f.claim();
  const result = await f.run(job);
  const interruption = new Error("interrupted");
  await expect(
    f.jobs.complete(job, f.worker, {
      ...result,
      async commit(tx) {
        await result.commit!(tx);
        expect((await f.store.read(tx, f.actor))?.activeSandboxId).not.toBeNull();
        throw interruption;
      },
    }),
  ).rejects.toBe(interruption);
  await detached(f);
  expect(await f.enqueue(key)).toEqual(event);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
  const recovered = await f.claim();
  expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
  await f.finish(recovered, await f.run(recovered));
  expect((await f.read()).activeSandboxId).not.toBeNull();
  expect((await f.db.query("select 1 from jobs where kind='launch'")).rows).toHaveLength(1);
});

test("a concurrent archive supersedes an uncommitted admission", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.step();
  const job = await f.claim();
  const result = await f.run(job);
  await f.store.transaction(async (tx) => f.store.archive(tx, (await f.store.read(tx, f.actor, true))!));
  await f.finish(job, result);
  await detached(f);
  expect((await f.read()).status).toBe("archived");
});

test.each(["pending launch", "starting", "obsolete launch", "changed issuer"])(
  "no event dispatch with %s",
  async (state) => {
    const f = await fixture();
    await f.enqueue();
    await f.step();
    await f.step();
    const actor = await f.read();
    await f.store.set(f.sql, actor, "running");
    await f.db.query(
      `insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash,runtime_protocol_version,docker_issuer_fence)
     select sandbox_id,generation,1,$1,$2,outcome->>'docker_issuer_fence' from jobs where kind='launch'`,
      [hash("runtime"), PROTOCOL_VERSION],
    );
    if (state !== "starting") {
      const ready = await transitionSandbox(f.sql, {
        sandboxId: actor.activeSandboxId!,
        expectedGeneration: "1",
        fromStates: ["starting"],
        toState: "ready",
        actor: "runtime_enrolment",
        code: "runtime_enrolled",
        effects: [],
      });
      expect(ready.kind).toBe("applied");
    }
    if (state !== "pending launch") await f.db.query("update jobs set state='done' where kind='launch'");
    if (state === "obsolete launch") await f.db.query("update jobs set generation=2 where kind='launch'");
    if (state === "changed issuer")
      await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts)");
    expect(await f.step()).toBe("retry");
    expect((await f.db.query("select 1 from runtime_commands")).rows).toHaveLength(0);
    expect((await f.db.query("select status,attempts from durable_agent_events")).rows).toEqual([
      { status: "queued", attempts: 0 },
    ]);
  },
);

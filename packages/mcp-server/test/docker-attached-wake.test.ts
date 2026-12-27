import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { PROTOCOL_VERSION } from "@armada/agent-runtime";
import { officialSandboxImage } from "@armada/core";
import { decryptSecret, encryptSecret } from "@armada/core/server";
import { dockerMachineJobId } from "../../core/src/docker-host-job.ts";
import { DockerHostDenied, pruneCompletedDockerHostJobs } from "../src/docker-host-store.ts";
import { createDockerSandboxControls } from "../src/docker-sandbox-controls.ts";
import { MAX_EVENT_DELIVERIES, MAX_UNHEALTHY_WAKES } from "../src/durable-agents-jobs.ts";
import { hash } from "../src/durable-agents-store.ts";
import { DURABLE_WAKE } from "../src/jobs/runner.ts";
import { pruneCompletedJobs } from "../src/jobs/store.ts";
import { transitionSandbox } from "../src/sandbox-lifecycle.ts";
import { backingControls } from "./docker-backing-controls.fixture.ts";
import { runDockerStop } from "./docker-stop.fixture.ts";
import { dockerWakeFixture, eventAt } from "./docker-wake.fixture.ts";
import { publishedFailure } from "./published-response.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";

const seeded = rowOnlyDatabase();

async function fixture(delivery: "acked" | "failed" = "acked", now?: () => number) {
  const seed = await seeded();
  const f = { ...(await dockerWakeFixture(seed, now)), people: seed.people, initialize: [] as boolean[] };
  const { db, sql, actor, hosts, hostToken, installationId, jobs, worker, store } = f;
  const owner = { orgId: actor.orgId, userId: actor.ownerId };
  const calls: string[] = [];
  const call: NonNullable<Parameters<typeof f.run>[2]> = async (_, request, options) => {
    await options?.assertClaim?.(sql);
    const { requestId } = request;
    calls.push(requestId);
    const result =
      request.op === "health"
        ? { ready: true, durableActor: { actorId: actor.id } }
        : request.op === "deliverDurableEvent"
          ? { id: request.event.id, status: delivery }
          : { drained: true };
    return { epoch: options!.expectedEpoch!, requestId, status: 200, body: { version: 1, requestId, result } };
  };
  const claim = async (receipt: string) => {
    await db.query(
      `update jobs set run_after=case when idem_key::jsonb->>5=$1 then '-infinity'::timestamptz else 'infinity' end
       where kind='durable_wake' and state in ('queued','leased')`,
      [receipt],
    );
    const job = await jobs.claim(DURABLE_WAKE, worker, 30, 1);
    if (!job) throw Error("Missing wake claim.");
    return job;
  };
  const step = async (receipt: string, runtime = call, enabled = true) => {
    const job = await claim(receipt);
    return f.finish(job, await f.run(job, enabled, runtime));
  };
  const pickup = async () => {
    const host = [hostToken, installationId, "4.0.0", false, undefined, 1] as const;
    const telemetry = [undefined, undefined, [], undefined] as const;
    const features = [true, false, false, true, undefined] as const;
    const { job } = await hosts.pollHost(...host, ...telemetry, ...features, { supportsDurableVolume: true });
    return job;
  };
  const poll = async (operation: "create" | "delete" | "stop" | "deleteDurableVolume") => {
    const job = await pickup();
    expect(job?.operation).toBe(operation);
    if (job?.operation === "create" && job.request.durableVolume)
      f.initialize.push(job.request.durableVolume.initialize);
    return job!.requestId;
  };
  const ack = (requestId: string, machineId?: string) =>
    hosts.complete(hostToken, installationId, { requestId, outcome: "completed", ...(machineId && { machineId }) });
  const attach = async (id: string) => {
    await step(id);
    await step(id);
    return (await f.read()).activeSandboxId!;
  };
  const create = (sandboxId: string) =>
    hosts.submitMachineCreate(owner, {
      sandboxId,
      generation: 1,
      size: null,
      computeTtlSeconds: 3600,
      source: { kind: "image", ref: officialSandboxImage() },
    });
  const enrol = async (sandboxId: string) => {
    await create(sandboxId);
    await ack(await poll("create"), hash(sandboxId));
    await db.query(
      `insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash,runtime_protocol_version,docker_issuer_fence)
       select sandbox_id,generation,1,$2,$3,outcome->>'docker_issuer_fence' from jobs where kind='launch' and sandbox_id=$1`,
      [sandboxId, hash(sandboxId), PROTOCOL_VERSION],
    );
    await transitionSandbox(sql, {
      sandboxId,
      expectedGeneration: "1",
      fromStates: ["starting"],
      toState: "ready",
      actor: "runtime_enrolment",
      code: "runtime_enrolled",
      effects: [],
    });
    await db.query("update jobs set state='done' where kind='launch' and sandbox_id=$1", [sandboxId]);
  };
  const launch = async (event: string, state: "ready" | "running") => {
    const sandboxId = await attach(event);
    await enrol(sandboxId);
    if (state === "running") await step(event);
    return sandboxId;
  };
  const remove = async (sandbox: string, machineId?: string) => {
    const run = () => runDockerStop(sql, f.config.encryptionKey, sandbox);
    for (const op of ["stop", "delete"] as const) {
      expect((await run()).status).toBe("retry");
      await ack(await poll(op), op === "stop" ? machineId : undefined);
      expect((await f.read()).activeSandboxId).toBe(sandbox);
    }
    expect((await run()).status).toBe("done");
  };
  const archive = async () => {
    await store.transaction(async (tx) => store.archive(tx, (await store.read(tx, actor, true))!));
    await db.query("update launch_templates set status='deleted'");
    return `archive:${actor.id}`;
  };
  return { ...f, owner, claim, step, pickup, poll, ack, attach, create, enrol, launch, remove, archive, calls, call };
}

test("lost ACK replays the same command, idle drains and a queued event waits for removal", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("first");
  const sandbox = await f.launch(id, "running");
  expect((await f.read()).status).toBe("running");
  const stale = await f.claim(id);
  const result = await f.run(stale, true, f.call);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [stale.id]);
  expect(await f.jobs.complete(stale, f.worker, result)).toBe(false);
  await f.step(id);
  expect((await f.enqueue("first")).status).toBe("acked");
  expect(f.calls.slice(1)).toEqual([`actor-event-${id}`, `actor-event-${id}`]);
  const idle = `idle:${id}`;
  await f.step(idle);
  expect((await f.read()).status).toBe("draining");
  const next = await f.enqueue("next");
  await f.step(next.id);
  expect(f.calls.at(-1)).toBe("actor-drain-1");
  await f.step(idle);
  expect(await f.enqueue("next")).toEqual(next);
  await f.remove(sandbox);
  await f.step(next.id);
  expect((await f.read()).status).toBe("sleeping");
  const second = await f.launch(next.id, "running");
  expect(second).not.toBe(sandbox);
  await f.step(next.id);
  expect((await f.enqueue("next")).status).toBe("acked");
  expect((await f.read()).generation).toBe(2);
  expect(await f.step(idle)).toBe("done");
  expect(await f.read()).toMatchObject({ status: "running", activeSandboxId: second });
});

describe("host idle deadlines on the claim clock", () => {
  const noon = Date.UTC(2032, 0, 1, 12);
  beforeEach(() => setSystemTime(noon));
  afterEach(() => setSystemTime());
  const claim = (f: Fixture) => f.jobs.claim(DURABLE_WAKE, f.worker, 30, 1);
  const step = async (f: Fixture, at: number) => {
    setSystemTime(at);
    const job = (await claim(f))!;
    return f.finish(job, await f.run(job, true, f.call));
  };

  test.each(["idle", "event", "archive"])("%s wakes yield to a ready peer despite clock skew", async (source) => {
    let skew = 0;
    const f = await fixture("acked", () => Date.now() - skew);
    const { id } = await f.enqueue();
    const sandbox = await f.launch(id, "running");
    await f.step(id);
    const deadline = noon + f.actor.idleTimeoutSeconds * 1000;
    setSystemTime(deadline);
    if (source !== "idle") {
      await step(f, deadline);
      await step(f, deadline + 1_000);
      if (source === "event") await f.enqueue("during-drain");
      else await f.store.transaction(async (tx) => f.store.archive(tx, (await f.store.read(tx, f.actor, true))!));
    }
    const wake = (await claim(f))!;
    setSystemTime(Date.now() + 1);
    const peerId = crypto.randomUUID();
    await f.store.transaction(async (tx) => {
      const peer = await f.store.create(tx, { id: peerId, orgId: f.actor.orgId }, f.actor.ownerId, {
        ...f.actor,
        externalRef: "peer",
        templateId: f.actor.templateId!,
        templateRevision: f.actor.templateRevision!,
      });
      await f.store.event(tx, peer, "other", "wake", null);
    });
    skew = 120_000;
    expect(await f.finish(wake, await f.run(wake, true, f.call))).toBe("retry");
    const next = await claim(f);
    expect(next?.id).not.toBe(wake.id);
    expect(next?.payload).toMatchObject({ id: peerId });
    expect(await f.read()).toMatchObject({
      status: source === "archive" ? "archived" : "draining",
      activeSandboxId: sandbox,
    });
    if (source === "event") expect((await f.enqueue("during-drain")).status).toBe("queued");
    const { rows } = await f.db.query(
      "select attempts,run_after=clock_timestamp()+interval '1 second' as deferred from jobs where id=$1",
      [wake.id],
    );
    expect(rows).toEqual([{ attempts: 0, deferred: true }]);
  });

  test("an event starting a new generation waits one database second before admission", async () => {
    const f = await fixture("acked", () => Date.now() - 120_000);
    const { id } = await f.enqueue();
    expect(await step(f, noon)).toBe("retry");
    expect((await f.read()).status).toBe("waking");
    expect(await claim(f)).toBeUndefined();
    setSystemTime(noon + 1_000);
    expect(await claim(f)).toMatchObject({ attempts: 1, payload: { eventId: id } });
  });

  test.each(["acked", "failed"] as const)("the %s receipt freezes the owner's timeout at commit", async (outcome) => {
    const f = await fixture(outcome, Date.now);
    const { id } = await f.enqueue("first");
    await f.launch(id, "running");
    const changeTimeout = (seconds: number) =>
      f.db.transaction(async (tx) => {
        await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [f.actor.ownerId]);
        await tx.exec("set local role authenticated");
        const { rows } = await tx.query(
          "update durable_agents set idle_timeout_seconds=$2 where id=$1 returning idle_timeout_seconds",
          [f.actor.id, seconds],
        );
        expect(rows).toEqual([{ idle_timeout_seconds: seconds }]);
      });
    await f.step(id, async (...args) => {
      const reply = await f.call(...args);
      await changeTimeout(15);
      return reply;
    });
    expect((await f.enqueue("first")).status).toBe(outcome);
    await changeTimeout(90);
    const { rows } = await f.db.query("select run_after from jobs where durable_actor_id=$1 and state='queued'", [
      f.actor.id,
    ]);
    expect(rows).toEqual([{ run_after: new Date(noon + 15_000) }]);
    setSystemTime(noon + 14_999);
    expect(await claim(f)).toBeUndefined();
    expect(await step(f, noon + 15_000)).toBe("retry");
    expect((await f.read()).status).toBe("draining");
  });

  test("the next drain observation waits a full second after a slow runtime call", async () => {
    const f = await fixture("acked", () => Date.now() - 60_000);
    const { id } = await f.enqueue();
    await f.launch(id, "running");
    await f.step(id);
    const deadline = noon + f.actor.idleTimeoutSeconds * 1000;
    await step(f, deadline);
    setSystemTime(deadline + 1_000);
    const drain = (await claim(f))!;
    const result = await f.run(drain, true, async (...args) => {
      const reply = await f.call(...args);
      setSystemTime(deadline + 4_000);
      return reply;
    });
    expect(await f.finish(drain, result)).toBe("retry");
    setSystemTime(deadline + 4_999);
    expect(await claim(f)).toBeUndefined();
    setSystemTime(deadline + 5_000);
    expect(await claim(f)).toMatchObject({ id: drain.id, attempts: 1 });
  });

  test.each([
    ["acked", -120_000],
    ["acked", 120_000],
    ["failed", -120_000],
    ["failed", 120_000],
  ] as const)(
    "after a clock correction the %s receipt drains on time with a worker offset of %i ms",
    async (outcome, offset) => {
      let skew = 0;
      const f = await fixture(outcome, () => Date.now() + skew);
      await f.db.query("update durable_agents set idle_timeout_seconds=15 where id=$1", [f.actor.id]);
      const prior = await f.enqueue("prior");
      const sandbox = await f.launch(prior.id, "running");
      await f.step(prior.id);
      await step(f, noon + 15_000);
      await step(f, noon + 16_000);
      await f.remove(sandbox);
      await step(f, noon + 17_000);
      expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });

      setSystemTime(noon - 30_000);
      const next = await f.enqueue("next");
      const { rows } = await f.db.query(
        `select e.created_at='2032-01-01 12:00:00.000001Z' and e.created_at=a.last_event_at as advanced
         from durable_agent_events e join durable_agents a on a.id=e.actor_id where e.id=$1`,
        [next.id],
      );
      expect(rows).toEqual([{ advanced: true }]);
      const attached = await f.launch(next.id, "running");
      setSystemTime(noon - 20_000);
      skew = offset;
      await f.step(next.id);
      expect((await f.enqueue("next")).status).toBe(outcome);
      const deadline = noon - 5_000;
      const queued = await f.db.query(
        "select run_after from jobs where kind='durable_wake' and durable_actor_id=$1 and state='queued'",
        [f.actor.id],
      );
      expect(queued.rows).toEqual([{ run_after: new Date(deadline) }]);
      expect(await claim(f)).toBeUndefined();
      setSystemTime(deadline - 1);
      expect(await claim(f)).toBeUndefined();
      expect(await step(f, deadline)).toBe("retry");
      expect(await f.read()).toMatchObject({ status: "draining", generation: 2, activeSandboxId: attached });
    },
  );

  test("clock rollback after pickup preserves the original deadline and refunds the unattempted claim", async () => {
    let ahead = 0;
    const f = await fixture("acked", () => Date.now() + ahead);
    const { id } = await f.enqueue();
    await f.launch(id, "running");
    await f.step(id);
    const deadline = noon + f.actor.idleTimeoutSeconds * 1000;
    setSystemTime(deadline);
    const early = (await claim(f))!;
    setSystemTime(deadline - 5_000);
    ahead = 120_000;
    const decision = await f.run(early, true, f.call);
    expect(decision).toEqual({ status: "retry", after: new Date(deadline), unattempted: true });
    await f.finish(early, decision);
    expect((await f.read()).status).toBe("running");
    setSystemTime(deadline - 1);
    expect(await claim(f)).toBeUndefined();
    setSystemTime(deadline);
    const due = (await claim(f))!;
    expect(due.id).toBe(early.id);
    expect(due.attempts).toBe(1);
    await f.finish(due, await f.run(due, true, f.call));
    expect((await f.read()).status).toBe("draining");
  });
});

test("a same-generation admission during idle commit supersedes the older receipt by one microsecond", async () => {
  const f = await fixture();
  const at = "2000-01-01 12:00:00Z";
  const { id } = await eventAt(f, at, "first");
  const sandbox = await f.launch(id, "running");
  await f.step(id);
  const idle = `idle:${id}`;
  const job = await f.claim(idle);
  const decision = await f.run(job, true, f.call);
  expect(decision.status).toBe("retry");
  const next = await eventAt(f, at, "next");
  await f.finish(job, decision);
  expect((await f.read()).status).toBe("running");
  await f.step(next.id);
  expect((await f.enqueue("next")).status).toBe("acked");
  expect(await f.step(idle)).toBe("done");
  expect(await f.read()).toMatchObject({ status: "running", generation: 1, activeSandboxId: sandbox });
  await f.step(`idle:${next.id}`);
  expect((await f.read()).status).toBe("draining");
});

test("a runtime epoch change rolls back the idle decision and leaves the same job recoverable", async () => {
  const f = await fixture();
  const { id } = await f.enqueue();
  const sandbox = await f.launch(id, "running");
  await f.step(id);
  const idle = `idle:${id}`;
  const job = await f.claim(idle);
  const decision = await f.run(job, true, f.call);
  await f.db.query("update runtime_enrolments set epoch=epoch+1 where sandbox_id=$1", [sandbox]);
  await expect(f.jobs.complete(job, f.worker, decision)).rejects.toMatchObject({ code: "unavailable" });
  expect(await f.read()).toMatchObject({ status: "running", activeSandboxId: sandbox });
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
  const recovered = await f.claim(idle);
  expect(recovered.id).toBe(job.id);
  await f.finish(recovered, await f.run(recovered, true, f.call));
  expect((await f.read()).status).toBe("draining");
});

test.each(["active", "sleeping"])("archive of a retired %s actor waits for explicit volume deletion", async (state) => {
  const f = await fixture();
  const { id } = await f.enqueue();
  const sandbox = await f.launch(id, "running");
  await f.step(id);
  if (state === "sleeping") {
    const idle = `idle:${id}`;
    await f.step(idle);
    await f.step(idle);
    await f.remove(sandbox);
    await f.step(idle);
    expect((await f.read()).activeSandboxId).toBeNull();
  }
  const archive = await f.archive();
  const step = () => f.step(archive, f.call, false);
  if (state === "active") {
    await step();
    expect(f.calls.at(-1)).toBe("actor-drain-2");
    await f.remove(sandbox);
  }
  expect(await step()).toBe("retry");
  const deletion = await f.poll("deleteDurableVolume");
  expect(await step()).toBe("retry");
  expect(await f.poll("deleteDurableVolume")).toBe(deletion);
  expect((await f.read()).activeSandboxId).toBe(state === "active" ? sandbox : null);
  await f.ack(deletion);
  expect(await step()).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
});

test.each(["never woken", "before pickup"])("archive with no allocation, %s", async (stage) => {
  const f = await fixture();
  if (stage === "before pickup") await f.create(await f.attach((await f.enqueue()).id));
  const archive = await f.archive();
  const job = await f.claim(archive);
  const result = await f.run(job, false);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
  expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.db.query("select 1 from docker_host_jobs where cancelled_at is null")).rows).toHaveLength(0);
});

test.each(["reserved", "no pickup", "picked up", "allocated"])("launch interrupted while %s", async (stage) => {
  const f = await fixture();
  const { id } = await f.enqueue("first");
  const sandbox = await f.attach(id);
  if (stage !== "reserved") await f.create(sandbox);
  if (stage === "picked up") await f.poll("create");
  if (stage === "allocated") await f.ack(await f.poll("create"), hash(sandbox));
  await f.db.query(
    stage === "picked up"
      ? "update docker_hosts set last_seen_at=null"
      : "update jobs set deadline_at=now() where kind='launch'",
  );
  await f.step(id);
  expect((await f.read()).status).toBe("error");
  expect((await f.enqueue("first")).status).toBe("failed");
  if (stage === "picked up" || stage === "allocated") {
    expect(await f.step(id)).toBe("retry");
    expect((await f.read()).activeSandboxId).toBe(sandbox);
    if (stage === "picked up") await f.ack(await f.poll("delete"));
    else await f.remove(sandbox);
    await f.step(id);
  }
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(f.calls).toEqual([]);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function failureOf(f: Fixture, id: string) {
  const { rows } = await f.db.query<{ last_error: string | null }>(
    "select last_error from durable_agent_events where id=$1",
    [id],
  );
  return rows[0]!.last_error;
}

async function loseClaim(f: Fixture, receipt: string, after: "claim" | "handler") {
  const job = await f.claim(receipt);
  expect(job.payload).toMatchObject({ eventId: receipt });
  const result = after === "handler" ? await f.run(job, true, f.call) : undefined;
  await f.db.query("update jobs set lease_until='-infinity' where id=$1 and lease_epoch=$2", [job.id, job.lease_epoch]);
  if (result) {
    expect(result.status).toBe("retry");
    expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
  }
  return job.attempts;
}

async function loseNewerClaims(f: Fixture, older: string, after: "claim" | "handler", count = 3) {
  await f.db.query("update durable_agent_events set created_at='-infinity' where id=$1", [older]);
  const newer = await f.enqueue("next");
  for (let attempt = 1; attempt <= count; attempt++) expect(await loseClaim(f, newer.id, after)).toBe(attempt);
  return newer;
}

test.each(["reserved", "picked up", "handoff after polling"])(
  "an expired launch leaves the newer job its full admission budget (%s)",
  async (stage) => {
    const f = await fixture();
    const { id } = await f.enqueue("first");
    const sandbox = await f.attach(id);
    if (stage === "picked up") {
      await f.create(sandbox);
      await f.poll("create");
    }
    const newer = await loseNewerClaims(f, id, "handler");
    if (stage === "handoff after polling") {
      const poll = await f.claim(newer.id);
      expect(await f.finish(poll, await f.run(poll))).toBe("retry");
      expect((await f.db.query("select attempts from jobs where id=$1", [poll.id])).rows).toEqual([{ attempts: 3 }]);
      expect((await f.enqueue("first")).status).toBe("queued");
    }
    await f.db.query("update jobs set deadline_at=now() where kind='launch' and sandbox_id=$1", [sandbox]);
    await f.step(stage === "handoff after polling" ? id : newer.id);
    expect((await f.enqueue("first")).status).toBe("failed");
    expect(await f.enqueue("next")).toEqual(newer);
    if (stage === "picked up") {
      expect(await f.step(newer.id)).toBe("retry");
      expect((await f.read()).activeSandboxId).toBe(sandbox);
      await f.ack(await f.poll("delete"));
      await f.step(newer.id);
    }
    expect(await f.read()).toMatchObject({ status: "error", generation: 1, activeSandboxId: null });
    await f.step(newer.id);
    const admission = await f.claim(newer.id);
    await f.finish(admission, await f.run(admission));
    expect((await f.enqueue("next")).status).toBe("queued");
    expect(admission.attempts).toBe(1);
    const current = await f.read();
    expect(current.generation).toBe(2);
    expect(current.activeSandboxId).not.toBeNull();
    expect((await f.db.query("select id from sandboxes where status='starting'")).rows).toEqual([
      { id: current.activeSandboxId },
    ]);
    expect(f.calls).toEqual([]);
  },
);

test.each(["acked", "failed"] as const)(
  "a runtime result of %s for an older event resets only later event jobs",
  async (status) => {
    const f = await fixture(status);
    const { id } = await f.enqueue("first");
    await f.launch(id, "running");
    const idle = await f.store.transaction((tx) =>
      f.store.schedule(tx, DURABLE_WAKE, f.actor, "idle:previous", { idleGeneration: 0 }),
    );
    await f.db.query("update jobs set attempts=2 where kind='durable_wake'");
    const newer = await loseNewerClaims(f, id, "claim");
    if (status === "acked") {
      const job = await f.claim(newer.id);
      const result = await f.run(job, true, f.call);
      const interruption = new Error("interrupted");
      await expect(
        f.jobs.complete(job, f.worker, {
          ...result,
          async commit(tx) {
            await result.commit!(tx);
            throw interruption;
          },
        }),
      ).rejects.toBe(interruption);
      expect((await f.enqueue("first")).status).toBe("dispatched");
      expect((await f.db.query("select attempts from jobs where id=$1", [job.id])).rows).toEqual([{ attempts: 4 }]);
      await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
    }
    await f.step(newer.id);
    expect((await f.enqueue("first")).status).toBe(status);
    expect(await failureOf(f, id)).toBe(status === "acked" ? null : "actor_event_failed");
    expect(await f.enqueue("next")).toEqual(newer);
    expect(
      (await f.db.query("select attempts from jobs where id=$1 or idem_key::jsonb->>5=$2", [idle, id])).rows,
    ).toEqual([{ attempts: 2 }, { attempts: 2 }]);
    const own = await f.claim(newer.id);
    expect(own.attempts).toBe(1);
    await f.finish(own, await f.run(own, true, f.call));
    expect((await f.enqueue("next")).status).toBe(status);
    expect(f.calls.slice(-2)).toEqual([`actor-event-${id}`, `actor-event-${newer.id}`]);
  },
);

test("a late create after cancellation cannot deliver or lose a later event", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("first");
  const sandbox = await f.attach(id);
  await f.create(sandbox);
  const create = await f.poll("create");
  await f.db.query("update jobs set state='failed' where kind='launch'");
  await f.step(id);
  const next = await f.enqueue("next");
  await f.ack(create, hash(sandbox));
  await f.step(next.id);
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  expect((await f.enqueue("first")).status).toBe("failed");
  expect(await f.enqueue("next")).toEqual(next);
  expect(f.calls).toEqual([]);
  const run = () => runDockerStop(f.sql, f.config.encryptionKey, sandbox);
  await run();
  await f.ack(await f.poll("delete"));
  await run();
  await f.step(id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(await f.attach(next.id)).not.toBe(sandbox);
});

test("pressure cleanup before the create receipt still requires compensation before archive", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("partial");
  const sandbox = await f.attach(id);
  await f.create(sandbox);
  const requestId = await f.poll("create");
  await f.hosts.cleaned(f.hostToken, f.installationId, { requestId, cleanupReason: "disk_pressure" });
  expect(await f.step(id)).toBe("retry");
  expect((await f.enqueue("partial")).status).toBe("failed");
  const removal = await f.poll("delete");
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  await f.ack(removal);
  expect(await f.step(archive)).toBe("retry");
  await f.ack(await f.poll("deleteDurableVolume"));
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
});

test("a superseded machine binding blocks event delivery", async () => {
  const f = await fixture();
  const { id } = await f.enqueue();
  await f.launch(id, "running");
  await f.db.query(`insert into docker_machine_bindings(sandbox_id,machine_generation,host_id,installation_id)
    select sandbox_id,2,host_id,installation_id from docker_machine_bindings`);
  expect(await f.step(id)).toBe("retry");
  expect(f.calls).toHaveLength(1);
});

async function lateMachineCleanup({ identityFirst = false, retryStop = false } = {}) {
  const f = await fixture();
  const { id } = await f.enqueue("partial");
  const sandbox = await f.attach(id);
  await f.create(sandbox);
  const createId = await f.poll("create");
  await f.db.query("update jobs set deadline_at='-infinity' where kind='launch'");
  expect(await f.step(id)).toBe("retry");
  const partial = await f.poll("delete");
  expect(partial).toBe(dockerMachineJobId(createId, "delete"));
  const fail = (requestId: string) => f.hosts.complete(f.hostToken, f.installationId, { requestId, outcome: "failed" });
  const machineId = hash(sandbox);
  const runStop = () => runDockerStop(f.sql, f.config.encryptionKey, sandbox);
  const identify = async () => {
    await f.ack(createId, machineId);
    expect(await f.step(id)).toBe("retry");
  };
  if (identityFirst) {
    await identify();
    expect(await runStop()).toMatchObject({ status: "retry", unattempted: true });
    expect(await f.poll("delete")).toBe(partial);
  }
  await fail(partial);
  if (!identityFirst) await identify();
  expect((await runStop()).status).toBe("retry");
  let stop = await f.poll("stop");
  expect(stop).toBe(dockerMachineJobId(createId, "stop"));
  if (retryStop) {
    await fail(stop);
    expect((await runStop()).status).toBe("retry");
    const next = await f.poll("stop");
    expect(next).toBe(dockerMachineJobId(stop, "stop"));
    stop = next;
  }
  await f.ack(stop, machineId);
  expect((await runStop()).status).toBe("retry");
  const retry = await f.poll("delete");
  expect(retry).toBe(dockerMachineJobId(partial, "delete"));
  const clean = () =>
    f.hosts.cleaned(f.hostToken, f.installationId, { requestId: stop, cleanupReason: "disk_pressure" });
  return { ...f, id, sandbox, createId, machineId, partial, stop, retry, fail, clean, runStop };
}

test("a cleaned backing follows a failed compensation through late identity and the stop worker's delete", async () => {
  const f = await lateMachineCleanup();
  const receipt = async (requestId: string) => {
    const { rows } = await f.sql.query<{ input_enc: Uint8Array<ArrayBuffer> }>(
      "select input_enc from docker_host_jobs where request_id=$1",
      [requestId],
    );
    return JSON.parse(await decryptSecret(rows[0]!.input_enc, f.config.encryptionKey));
  };
  expect((await receipt(f.partial)).partialCreateGeneration).toBe(1);
  const retry = await receipt(f.retry);
  expect("partialCreateGeneration" in retry).toBe(false);
  expect(retry.retryAfter).toBe(f.partial);
  await f.ack(f.retry);
  await f.clean();
  expect((await f.db.query("select status,lifecycle_generation::text from sandboxes")).rows).toEqual([
    { status: "deleted", lifecycle_generation: "3" },
  ]);
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(await f.step(f.id)).toBe("done");
  expect((await f.enqueue("partial")).status).toBe("failed");
  expect(f.calls).toEqual([]);
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  const volume = await f.poll("deleteDurableVolume");
  expect(volume).toBe(dockerMachineJobId(f.createId, "deleteDurableVolume"));
  await f.ack(volume);
  expect(await f.step(archive)).toBe("done");
});

test("late identity before the failed delete waits for the exact stop retry across retention cleanup", async () => {
  const f = await lateMachineCleanup({ identityFirst: true, retryStop: true });
  await f.ack(f.retry);
  expect((await f.runStop()).status).toBe("done");
  await f.hosts.cleaned(f.hostToken, f.installationId, { requestId: f.createId, cleanupReason: "retention_elapsed" });
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(f.calls).toEqual([]);
});

test("archive keeps a mixed cleanup attached across a lost delete ACK and another regular retry", async () => {
  const f = await lateMachineCleanup();
  await f.fail(f.retry);
  expect((await f.runStop()).status).toBe("retry");
  const last = await f.poll("delete");
  expect(last).toBe(dockerMachineJobId(f.retry, "delete"));
  await f.clean();
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await expect(f.ack(f.createId, f.machineId)).rejects.toBeInstanceOf(DockerHostDenied);
  expect(await f.poll("delete")).toBe(last);
  await f.ack(last);
  await f.clean();
  await f.fail(f.partial);
  await f.ack(last);
  await f.ack(f.createId, f.machineId);
  expect(await f.step(archive)).toBe("retry");
  const volume = await f.poll("deleteDurableVolume");
  expect(volume).toBe(dockerMachineJobId(f.createId, "deleteDurableVolume"));
  await f.ack(volume);
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
});

test("a superseded actor cannot replay or acknowledge the mixed cleanup after a cleaned report", async () => {
  const f = await lateMachineCleanup();
  await f.clean();
  await f.db.query("update durable_agents set generation=generation+1 where id=$1", [f.actor.id]);
  expect(await f.pickup()).toBeNull();
  await expect(f.ack(f.retry)).rejects.toBeInstanceOf(DockerHostDenied);
  expect((await f.db.query("select outcome from docker_host_jobs where request_id=$1", [f.retry])).rows).toEqual([
    { outcome: null },
  ]);
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
});

test.each([
  ["cancelled stop", "cancelled_at=completed_at", "stop"],
  ["different machine", "result_machine_id=repeat('a',64)", "stop"],
  ["stop after delete", "position=nextval('docker_host_jobs_position_seq')", "stop"],
  ["different stop epoch", "bound_actor_epoch=bound_actor_epoch+1", "stop"],
  ["different retry owner", "bound_actor_id=(select owner_id from docker_hosts)", "retry"],
  ["out-of-order compensation", "position=nextval('docker_host_jobs_position_seq')", "partial"],
  ["unlinked retry", "request_id=gen_random_uuid()", "retry"],
  ["successful predecessor", "outcome='completed'", "partial"],
] as const)("mixed cleanup rejects invalid evidence at wake and archive (%s)", async (_, mutation, link) => {
  const f = await lateMachineCleanup();
  await f.ack(f.retry);
  await f.clean();
  await f.db.query(`update docker_host_jobs set ${mutation} where request_id=$1`, [f[link]]);
  await expect(f.ack(f.createId, f.machineId)).rejects.toBeInstanceOf(DockerHostDenied);
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await f.archive();
  const actor = await f.read();
  await expect(f.hosts.deleteDurableVolume(actor, async () => true)).rejects.toBeInstanceOf(DockerHostDenied);
  expect((await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows).toEqual(
    [],
  );
});

test("a claim lost during drain cannot fence the sandbox or request a stop", async () => {
  const f = await fixture();
  const { id } = await f.enqueue();
  await f.launch(id, "running");
  await f.step(id);
  const idle = `idle:${id}`;
  await f.step(idle);
  const job = await f.claim(idle);
  const result = await f.run(job, true, async (...args) => {
    const reply = await f.call(...args);
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [job.id]);
    return reply;
  });
  expect(await f.jobs.complete(job, f.worker, result)).toBe(false);
  expect((await f.db.query("select status from sandboxes")).rows).toEqual([{ status: "ready" }]);
  expect((await f.db.query("select 1 from jobs where kind='stop'")).rows).toHaveLength(0);
  expect(await f.step(idle)).toBe("retry");
  expect((await f.db.query("select 1 from jobs where kind='stop'")).rows).toHaveLength(1);
});

test("a manual stop fences an in-flight reply and keeps the writer until the stop job proves removal", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("cancel");
  const sandbox = await f.launch(id, "running");
  await f.step(id, async (...args) => {
    const reply = await f.call(...args);
    await f.hosts.enqueueStop(f.owner, sandbox, crypto.randomUUID());
    return reply;
  });
  await f.step(id);
  expect((await f.enqueue("cancel")).status).toBe("failed");
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  await f.remove(sandbox);
  await f.step(id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.read()).generation).toBe(1);
  expect(f.calls).toHaveLength(2);
});

test("an event submitted after a manual stop waits for the offline host", async () => {
  const f = await fixture();
  const { id } = await f.enqueue();
  const sandbox = await f.launch(id, "running");
  await f.step(id);
  await f.hosts.enqueueStop(f.owner, sandbox, crypto.randomUUID());
  await f.db.query("update docker_hosts set last_seen_at=null");
  const next = await f.enqueue("next");
  await f.step(next.id);
  expect(await f.enqueue("next")).toEqual(next);
});

async function earlyManualStop(stage: "reserved" | "queued" | "picked", limit: "deadline" | "attempts" = "deadline") {
  const f = await fixture();
  const { id } = await f.enqueue("first");
  const sandbox = await f.attach(id);
  const launch = (await f.jobs.claim("launch", f.worker, 30, 1))!;
  if (stage !== "reserved") await f.create(sandbox);
  const createId = stage === "picked" ? await f.poll("create") : undefined;
  const controls = createDockerSandboxControls(f.sql, f.config.encryptionKey, { timeoutMs: 0 });
  const caller = { ...f.owner, orgs: [{ orgId: f.owner.orgId, role: "member" }], via: "service" } as const;
  const request = crypto.randomUUID();
  const stop = () => controls.invoke(caller, "stop", { id: sandbox, request_id: request });
  const runStop = () => runDockerStop(f.sql, f.config.encryptionKey, sandbox);
  const state = async () =>
    (
      await f.db.query<{ status: string; generation: string; settled: boolean; requested: boolean }>(
        `select status,lifecycle_generation::text as generation,stopped_at is not null as settled,
           stop_requested_at is not null as requested from sandboxes where id=$1`,
        [sandbox],
      )
    ).rows[0]!;
  await expect(stop()).rejects.toMatchObject({ code: "conflict" });
  expect(await f.jobs.inspect(launch, f.worker)).toBe("stale");
  await f.jobs.retireStale(launch, f.worker, "no_dispatch");
  if (limit === "attempts") {
    await f.db.query("update jobs set attempts=max_attempts-1 where kind='stop'");
    const last = (await f.jobs.claim("stop", f.worker, 30, 1))!;
    expect(await f.jobs.inspect(last, f.worker)).toBe("dispatch");
    await f.db.query("update jobs set lease_until='-infinity' where id=$1", [last.id]);
  } else await f.db.query("update jobs set deadline_at='-infinity' where kind='stop'");
  expect(await state()).toEqual({ status: "stopping", generation: "2", settled: false, requested: true });
  return { ...f, id, sandbox, createId, stop, runStop, state };
}

test("wake settles an expired manual stop after exact partial deletion and permits later archive", async () => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await expect(f.stop()).rejects.toMatchObject({ code: "conflict" });
  const lost = await f.claim(f.id);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [lost.id]);
  expect(await f.jobs.complete(lost, f.worker, await f.run(lost, true, f.call))).toBe(false);
  expect((await f.db.query("select 1 from docker_host_jobs where outcome is null")).rows).toBeEmpty();
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.enqueue("first")).status).toBe("failed");
  const removal = await f.poll("delete");
  expect(removal).toBe(dockerMachineJobId(f.createId!, "delete"));
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect((await f.state()).status).toBe("stopping");
  await f.ack(removal);
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(await f.state()).toEqual({ status: "stopped", generation: "2", settled: true, requested: false });
  expect(await f.stop()).toEqual({ handled: true, result: { id: f.sandbox, status: "stopped" } });
  const cutoff = new Date(Date.UTC(2100, 0, 1));
  expect((await pruneCompletedJobs(f.sql, cutoff, cutoff)).jobsDeleted).toBe(1);
  expect(await pruneCompletedDockerHostJobs(f.sql, cutoff)).toBe(0);
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  await f.ack(await f.poll("deleteDurableVolume"));
  expect(await f.step(archive)).toBe("done");
  expect(f.calls).toBeEmpty();
});

test.each(["reserved", "queued"] as const)(
  "an expired manual stop proves non-delivery of a %s create without dispatch",
  async (stage) => {
    const f = await earlyManualStop(stage);
    expect(await f.step(f.id)).toBe("retry");
    expect((await f.read()).activeSandboxId).toBe(f.sandbox);
    expect((await f.runStop()).status).toBe("done");
    expect(await f.state()).toEqual({ status: "stopped", generation: "2", settled: true, requested: false });
    const proof = await f.db.query(
      `select 1 from jobs j join sandboxes s on s.id=j.sandbox_id where s.id=$1 and j.kind='launch'
       and j.outcome->>'docker_undispatched'=s.docker_generation::text`,
      [f.sandbox],
    );
    expect(proof.rows).toHaveLength(1);
    await f.step(f.id);
    expect((await f.read()).activeSandboxId).toBeNull();
    expect(await f.step(await f.archive())).toBe("done");
    expect((await f.db.query("select 1 from docker_host_jobs where cancelled_at is null")).rows).toBeEmpty();
    expect(f.calls).toBeEmpty();
  },
);

test("archive settles an exhausted manual stop before requesting volume deletion", async () => {
  const f = await earlyManualStop("picked", "attempts");
  const archive = await f.archive();
  await f.db.query("delete from members where org_id=$1 and user_id=$2", [f.owner.orgId, f.owner.userId]);
  await expect(f.stop()).rejects.toMatchObject({ code: "not_found" });
  expect(await f.step(archive)).toBe("retry");
  expect((await f.db.query("select 1 from docker_host_jobs where outcome is null")).rows).toBeEmpty();
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  expect(await f.step(archive)).toBe("retry");
  const removal = await f.poll("delete");
  expect(await f.step(archive)).toBe("retry");
  expect(await f.poll("delete")).toBe(removal);
  expect((await f.state()).status).toBe("stopping");
  await f.ack(removal);
  expect(await f.step(archive)).toBe("retry");
  expect((await f.state()).status).toBe("stopped");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await f.ack(await f.poll("deleteDurableVolume"));
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(f.calls).toBeEmpty();
});

test("an expired manual stop with a late machine ID must finish non-retaining stop before the next wake", async () => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.ack(f.createId!, hash(f.sandbox));
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.state()).status).toBe("stopping");
  expect((await f.enqueue("first")).status).toBe("failed");
  const next = await f.enqueue("next");
  expect(await f.step(next.id)).toBe("retry");
  await f.remove(f.sandbox);
  expect((await f.state()).status).toBe("stopped");
  expect(f.calls).toBeEmpty();
  await f.step(next.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(await f.attach(next.id)).not.toBe(f.sandbox);
  expect((await f.read()).generation).toBe(2);
});

test("a late machine ID after partial deletion still settles the expired manual stop through Machine.stop", async () => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.step(f.id);
  await f.ack(await f.poll("delete"));
  await f.ack(f.createId!, hash(f.sandbox));
  await f.step(f.id);
  expect((await f.state()).status).toBe("stopping");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect((await f.runStop()).status).toBe("done");
  expect((await f.state()).status).toBe("stopped");
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation in ('stop','delete')")).rows,
  ).toHaveLength(1);
  expect(f.calls).toBeEmpty();
});

test("an expired manual stop with a refused grant cannot use cancellation alone to detach", async () => {
  const f = await earlyManualStop("queued");
  await f.db.query("update jobs set id=gen_random_uuid() where kind='launch'");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_authority_changed" });
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect((await f.state()).status).toBe("stopping");
  expect((await f.db.query("select 1 from docker_host_jobs where cancelled_at is null")).rows).toBeEmpty();
});

test("an expired manual stop cannot compensate a replaced launch under the wake lease", async () => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.db.query("update jobs set id=gen_random_uuid() where kind='launch'");
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.db.query("select 1 from docker_host_jobs where bound_operation='delete'")).rows).toBeEmpty();
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect((await f.state()).status).toBe("stopping");
});

test.each([
  ["launch", "update jobs set outcome=outcome-'docker_issuer_fence' where kind='launch'"],
  ["delete", "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 where bound_operation='delete'"],
])("an expired manual stop cannot detach on stale %s evidence after the delete ACK", async (_, change) => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.step(f.id);
  await f.ack(await f.poll("delete"));
  await f.db.query(change);
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect((await f.state()).status).toBe("stopping");
});

test("an expired manual stop settles exactly once across wake lease loss before and after the transition", async () => {
  const f = await earlyManualStop("picked");
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.step(f.id);
  await f.ack(await f.poll("delete"));
  const inspect = f.jobs.inspect;
  let interrupted = false;
  f.jobs.inspect = async (job, worker, tx) => {
    if (tx && !interrupted) {
      const { rows } = await tx.query(
        `update jobs set lease_until='-infinity' where id=$1
         and exists(select 1 from sandboxes where id=$2 and status='stopped') returning 1`,
        [job.id, f.sandbox],
      );
      interrupted = rows.length > 0;
    }
    return inspect(job, worker, tx);
  };
  expect(await f.step(f.id)).toBe("retry");
  expect(interrupted).toBe(true);
  expect((await f.state()).status).toBe("stopping");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);

  const stale = await f.claim(f.id);
  const result = await f.run(stale, true, f.call);
  expect((await f.state()).status).toBe("stopped");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [stale.id]);
  expect(await f.jobs.complete(stale, f.worker, result)).toBe(false);
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  const { rows } = await f.db.query(
    `select from_status,to_status,actor,code from sandbox_transitions where sandbox_id=$1 and generation=2 order by id`,
    [f.sandbox],
  );
  expect(rows).toEqual([
    { from_status: "starting", to_status: "stopping", actor: "owner", code: "docker_stop_admitted" },
    { from_status: "stopping", to_status: "stopped", actor: "lifecycle_runner", code: "docker_stop_completed" },
  ]);
});

test("an expired machine must be removed before its event can wake a new generation", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("first");
  const sandbox = await f.launch(id, "running");
  await f.db.query("update sandboxes set expires_at=now()");
  await f.step(id);
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  await f.remove(sandbox);
  await f.step(id);
  expect((await f.enqueue("first")).status).toBe("queued");
  expect(await f.attach(id)).not.toBe(sandbox);
  expect(f.calls).toHaveLength(1);
});

test("delivery failures stop at the current budget and keep the attachment until removal", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("lost");
  const sandbox = await f.launch(id, "running");
  for (let attempt = 0; attempt < MAX_EVENT_DELIVERIES; attempt++)
    await f.step(id, async (...args) => {
      await f.call(...args);
      throw Error("Unavailable");
    });
  const newer = await loseNewerClaims(f, id, "claim");
  await f.step(newer.id);
  expect((await f.enqueue("lost")).status).toBe("failed");
  expect(await failureOf(f, id)).toBe("actor_delivery_exhausted");
  expect(f.calls).toHaveLength(MAX_EVENT_DELIVERIES + 1);
  expect((await f.read()).activeSandboxId).toBe(sandbox);
  expect((await f.claim(newer.id)).attempts).toBe(1);
});

test.each(["newer", "original"])(
  "the %s job keeps the same event's admission budget through machine replacement",
  async (claimant) => {
    const f = await fixture();
    const first = await f.enqueue("first");
    await f.step(first.id);
    const newer = await loseNewerClaims(f, first.id, "handler", 2);
    const third = await f.claim(newer.id);
    expect(third.attempts).toBe(3);
    await f.finish(third, await f.run(third));
    const sandbox = (await f.read()).activeSandboxId!;
    await f.enrol(sandbox);
    await f.step(newer.id, async () => {
      throw Error("Unavailable");
    });
    await f.step(newer.id);
    await f.remove(sandbox);
    await f.step(newer.id);
    expect(await f.read()).toMatchObject({ generation: 1, status: "sleeping", activeSandboxId: null });
    expect(await f.enqueue("first")).toEqual(first);
    const replacement = claimant === "newer" ? newer.id : first.id;
    await f.step(replacement);
    await loseClaim(f, replacement, "handler");
    const exhausted = await f.claim(replacement);
    await f.finish(exhausted, await f.run(exhausted));
    expect(exhausted.attempts).toBe(claimant === "newer" ? 4 : 2);
    expect((await f.enqueue("first")).status).toBe("failed");
    expect(await failureOf(f, first.id)).toBe("actor_wake_unavailable");
    expect(await f.read()).toMatchObject({ generation: 2, status: "error", activeSandboxId: null });
    expect((await f.db.query("select id from sandboxes")).rows).toEqual([{ id: sandbox }]);
    expect(await f.enqueue("next")).toEqual(newer);
    const idle = await f.store.transaction((tx) =>
      f.store.schedule(tx, DURABLE_WAKE, f.actor, "idle:previous", { idleGeneration: 1 }),
    );
    await f.db.query("update jobs set attempts=3 where id=$1", [idle]);
    const admitted = await f.attach(newer.id);
    expect(admitted).not.toBeNull();
    expect(admitted).not.toBe(sandbox);
    expect(await f.read()).toMatchObject({ generation: 3, status: "waking", activeSandboxId: admitted });
    expect(await f.enqueue("next")).toEqual(newer);
  },
);

test.each([1, MAX_UNHEALTHY_WAKES])("unhealthy wake %i respects the machine budget", async (attempt) => {
  const f = await fixture();
  await f.db.query("update durable_agents set generation=$1", [attempt - 1]);
  const { id } = await f.enqueue("unhealthy");
  const sandbox = await f.launch(id, "ready");
  await f.step(id, async () => {
    throw Error("Unavailable");
  });
  for (let generation = 1; generation < attempt; generation++)
    await f.db.query(
      `with prior as (insert into sandboxes(id,org_id,owner_id,provider,provider_sandbox_id,harness,status,docker_host_id,
         docker_installation_id,docker_generation,docker_image,stopped_at,expires_at,visibility,access_owner_id)
       select $4,org_id,owner_id,provider,concat('armada-',docker_installation_id,'-',docker_host_id,'-',$4::uuid,'-',$5::uuid),
         harness,'failed',docker_host_id,docker_installation_id,$5,docker_image,now(),expires_at,visibility,owner_id
         from sandboxes where id=$1 returning id,org_id),
     linked as (insert into durable_agent_sandboxes(sandbox_id,actor_id,org_id,generation) select id,$2,org_id,$3 from prior)
     insert into sandbox_transitions(sandbox_id,from_status,to_status,actor,code,generation)
       select id,'ready','failed','lifecycle_runner','durable_actor_unhealthy',1 from prior`,
      [sandbox, f.actor.id, generation, crypto.randomUUID(), crypto.randomUUID()],
    );
  await f.step(id);
  await f.remove(sandbox);
  const newer = await loseNewerClaims(f, id, "claim");
  await f.step(newer.id);
  expect((await f.enqueue("unhealthy")).status).toBe(attempt === 1 ? "queued" : "failed");
  expect(await failureOf(f, id)).toBe(attempt === 1 ? null : "actor_unhealthy");
  expect((await f.claim(newer.id)).attempts).toBe(attempt === 1 ? 4 : 1);
});

async function stoppedBacking() {
  const f = await fixture();
  const event = await f.enqueue("first");
  const sandbox = await f.launch(event.id, "running");
  await f.step(event.id);
  expect((await f.enqueue("first")).status).toBe("acked");
  const controls = backingControls(f, sandbox, () => f.remove(sandbox, hash(sandbox)));
  await controls.stopBacking();
  return { ...f, sandbox, ...controls, idle: `idle:${event.id}` };
}

async function compensatedBacking({ identityAfterStop = false } = {}) {
  const f = await fixture();
  const { id } = await f.enqueue("partial");
  const sandbox = await f.attach(id);
  await f.create(sandbox);
  const create = await f.poll("create");
  const runStop = () => runDockerStop(f.sql, f.config.encryptionKey, sandbox);
  const controls = backingControls(f, sandbox, async () => {
    expect((await runStop()).status).toBe("retry");
    const deletion = await f.poll("delete");
    expect(deletion).toBe(dockerMachineJobId(create, "delete"));
    await f.ack(deletion);
    expect((await f.read()).dockerVolumeInitialized).toBe(false);
    if (!identityAfterStop) await f.ack(create, hash(sandbox));
    expect((await runStop()).status).toBe("done");
  });
  await controls.stopBacking();
  if (identityAfterStop) {
    expect((await controls.control("delete")).status).toBe(409);
    expect(await f.read()).toMatchObject({ activeSandboxId: sandbox, dockerVolumeInitialized: false });
    await f.ack(create, hash(sandbox));
  }
  expect((await f.read()).dockerVolumeInitialized).toBe(true);
  expect((await f.db.query("select bound_operation from docker_host_jobs order by position")).rows).toEqual([
    { bound_operation: "create" },
    { bound_operation: "delete" },
  ]);
  return { ...f, ...controls, sandbox, id };
}

async function unhealthyBacking({ retryStop = false } = {}) {
  const f = await fixture();
  const { id } = await f.enqueue("unhealthy");
  const sandbox = await f.launch(id, "ready");
  const controls = backingControls(f, sandbox);
  await f.step(id, async () => {
    throw Error("Unavailable");
  });
  const history = await f.db.query(
    "select from_status,actor,code,generation::int from sandbox_transitions where to_status='failed'",
  );
  expect(history.rows).toEqual([
    { from_status: "ready", actor: "lifecycle_runner", code: "durable_actor_unhealthy", generation: 1 },
  ]);
  await f.step(id);
  expect((await controls.control("delete")).status).toBe(409);
  if (retryStop) {
    expect((await runDockerStop(f.sql, f.config.encryptionKey, sandbox)).status).toBe("retry");
    const requestId = await f.poll("stop");
    await f.hosts.complete(f.hostToken, f.installationId, { requestId, outcome: "failed" });
  }
  await f.remove(sandbox, hash(sandbox));
  return { ...f, ...controls, sandbox, id };
}

test("owner DELETE after compensation and late identity lets the next wake reuse initialized storage", async () => {
  const f = await compensatedBacking();
  await f.removeBacking();
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.enqueue("partial")).status).toBe("failed");
  const next = await f.enqueue("next");
  expect(await f.launch(next.id, "running")).not.toBe(f.sandbox);
  await f.step(next.id);
  expect((await f.enqueue("next")).status).toBe("acked");
  expect(f.initialize).toEqual([true, false]);
});

test("owner DELETE of a removed unhealthy backing preserves its generation and queued event", async () => {
  const f = await unhealthyBacking();
  await f.removeBacking();
  const history = await f.db.query(
    "select from_status,actor,code,generation::int from sandbox_transitions where to_status='deleted'",
  );
  expect(history.rows).toEqual([
    { from_status: "failed", actor: "delete_job", code: "docker_delete_completed", generation: 1 },
  ]);
  expect(await f.step(f.id)).toBe("retry");
  expect(await f.read()).toMatchObject({ status: "sleeping", activeSandboxId: null });
  expect((await f.enqueue("unhealthy")).status).toBe("queued");
  expect(await f.launch(f.id, "running")).not.toBe(f.sandbox);
  await f.step(f.id);
  expect((await f.enqueue("unhealthy")).status).toBe("acked");
  expect(f.initialize).toEqual([true, false]);
});

test("DELETE after an expired stop revalidates the full compensation chain through archive", async () => {
  const f = await earlyManualStop("picked");
  const controls = backingControls(f, f.sandbox);
  expect(await f.runStop()).toMatchObject({ status: "fail", reason: "stop_dispatch_deadline" });
  await f.step(f.id);
  const first = await f.poll("delete");
  await f.hosts.complete(f.hostToken, f.installationId, { requestId: first, outcome: "failed" });
  await f.step(f.id);
  const retry = await f.poll("delete");
  expect(retry).toBe(dockerMachineJobId(first, "delete"));
  await f.ack(retry);
  await f.ack(f.createId!, hash(f.sandbox));
  await f.step(f.id);
  expect((await controls.control("delete")).status).toBe(409);
  expect((await f.runStop()).status).toBe("done");
  await controls.removeBacking();
  await controls.prune();
  await f.db.query("update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 where request_id=$1", [first]);
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows,
  ).toBeEmpty();
  await f.db.query("update docker_host_jobs set bound_actor_epoch=bound_actor_epoch-1 where request_id=$1", [first]);
  expect(await f.step(archive)).toBe("retry");
  const deletion = await f.poll("deleteDurableVolume");
  expect(deletion).toBe(dockerMachineJobId(f.createId!, "deleteDurableVolume"));
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await f.ack(deletion);
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
});

test("DELETE cannot substitute an ordinary, unpicked or stale removal for a compensation", async () => {
  const f = await compensatedBacking({ identityAfterStop: true });
  expect((await f.control("delete", f.people.member)).status).toBe(404);
  const { rows } = await f.sql.query<{ input_enc: Uint8Array<ArrayBuffer> }>(
    "select input_enc from docker_host_jobs where bound_operation='delete'",
  );
  const { encryptionKey } = f.config;
  const receipt = JSON.parse(await decryptSecret(rows[0]!.input_enc, encryptionKey));
  for (const change of [
    { partialCreateGeneration: undefined, durablePickedUp: undefined },
    { durablePickedUp: undefined },
    { partialCreateGeneration: 2 },
    { lifecycleGeneration: "2" },
  ]) {
    const sealed = await encryptSecret(JSON.stringify({ ...receipt, ...change }), encryptionKey);
    await f.sql.query("update docker_host_jobs set input_enc=$1 where bound_operation='delete'", [sealed]);
    const refused = await f.control("delete");
    expect(refused.status).toBe(409);
    expect(publishedFailure().parse(await refused.json())).toMatchObject({ error: { code: "conflict" } });
  }
  expect((await f.db.query("select status,deleted_at from sandboxes")).rows).toEqual([
    { status: "stopped", deleted_at: null },
  ]);
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect(await f.pickup()).toBeNull();
  await f.sql.query("update docker_host_jobs set input_enc=$1 where bound_operation='delete'", [rows[0]!.input_enc]);
  await f.removeBacking();
});

test("DELETE of a mixed compensation and regular removal checks the failed predecessor", async () => {
  const f = await lateMachineCleanup({ identityFirst: true, retryStop: true });
  await f.ack(f.retry);
  expect((await f.runStop()).status).toBe("done");
  const controls = backingControls(f, f.sandbox);
  await f.db.query("update docker_host_jobs set cancelled_at=completed_at where request_id=$1", [f.partial]);
  expect((await controls.control("delete")).status).toBe(409);
  await f.db.query("update docker_host_jobs set cancelled_at=null where request_id=$1", [f.partial]);
  await controls.removeBacking();
  await f.step(f.id);
  expect((await f.read()).activeSandboxId).toBeNull();
});

test("DELETE after startup failure waits for in-flight compensation and the matching launch grant", async () => {
  const f = await fixture();
  const { id } = await f.enqueue("partial");
  const sandbox = await f.attach(id);
  const controls = backingControls(f, sandbox);
  await f.create(sandbox);
  const create = await f.poll("create");
  await f.db.query("update jobs set deadline_at='-infinity' where kind='launch'");
  await f.step(id);
  const deletion = await f.poll("delete");
  await f.ack(create, hash(sandbox));
  await f.step(id);
  const runStop = () => runDockerStop(f.sql, f.config.encryptionKey, sandbox);
  expect((await runStop()).status).toBe("retry");
  expect((await controls.control("delete")).status).toBe(409);
  expect(await f.poll("delete")).toBe(deletion);
  await f.ack(deletion);
  expect((await runStop()).status).toBe("done");
  const { rows } = await f.sql.query<{ issuer: string }>(
    "select outcome->>'docker_issuer_fence' as issuer from jobs where kind='launch'",
  );
  await f.db.query("update jobs set outcome=outcome-'docker_issuer_fence' where kind='launch'");
  expect((await controls.control("delete")).status).toBe(409);
  const issuer = (value: string) =>
    f.db.query(
      "update jobs set outcome=outcome||jsonb_build_object('docker_issuer_fence',$1::text) where kind='launch'",
      [value],
    );
  await issuer(`${f.owner.userId}:1`);
  expect((await controls.control("delete")).status).toBe(409);
  await issuer(rows[0]!.issuer);
  await f.db.query("update mcp_actor_epochs set epoch=epoch+1 where user_id=$1", [f.people.admin]);
  await controls.removeBacking();
  await f.step(id);
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.db.query("select 1 from docker_host_jobs where bound_operation='stop'")).rows).toBeEmpty();
});

test("admin DELETE of an unhealthy backing survives lease loss, pruning and detached archive", async () => {
  const f = await unhealthyBacking();
  await f.removeBacking(f.people.admin);
  await f.hosts.revoke({ orgId: f.actor.orgId, userId: f.people.admin }, f.hostId);
  await f.prune();
  const claim = await f.claim(f.id);
  const result = await f.run(claim, true, f.call);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [claim.id]);
  expect(await f.jobs.complete(claim, f.worker, result)).toBe(false);
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect(await f.step(f.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBeNull();
  const archive = await f.archive();
  await f.db.query("update sandbox_transitions set actor='docker_host',code='disk_pressure' where to_status='deleted'");
  expect(await f.step(archive)).toBe("retry");
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows,
  ).toBeEmpty();
  await f.db.query(
    "update sandbox_transitions set actor='delete_job',code='docker_delete_completed' where to_status='deleted'",
  );
  expect(await f.step(archive)).toBe("retry");
  await f.ack(await f.poll("deleteDurableVolume"));
  expect(await f.step(archive)).toBe("done");
});

test("same-generation DELETE requires the unhealthy transition and the ordinary physical stop", async () => {
  const f = await unhealthyBacking();
  await f.db.query("update sandbox_transitions set code='docker_startup_failed' where to_status='failed'");
  expect((await f.control("delete")).status).toBe(409);
  await f.db.query("update sandbox_transitions set code='durable_actor_unhealthy' where to_status='failed'");
  await f.db.query("delete from docker_host_jobs where bound_operation='stop'");
  expect((await f.control("delete")).status).toBe(409);
  expect((await f.db.query("select status,deleted_at from sandboxes")).rows).toEqual([
    { status: "failed", deleted_at: null },
  ]);
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect(await f.pickup()).toBeNull();
});

test("DELETE of an unhealthy backing rejects an earlier stop attempt from a different owner epoch", async () => {
  const f = await unhealthyBacking({ retryStop: true });
  const predecessor = "where bound_operation='stop' and outcome='failed'";
  await f.db.query(`update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 ${predecessor}`);
  expect((await f.control("delete")).status).toBe(409);
  await f.db.query(`update docker_host_jobs set bound_actor_epoch=bound_actor_epoch-1 ${predecessor}`);
  await f.removeBacking();
});

test("replaying an unhealthy DELETE requires the original launch and ordered transition evidence", async () => {
  const f = await unhealthyBacking();
  await f.db.query(
    `insert into sandbox_transitions(sandbox_id,from_status,to_status,actor,code,generation)
     select sandbox_id,'ready','failed','docker_host','docker_startup_failed',generation
     from sandbox_transitions where to_status='failed'`,
  );
  expect((await f.control("delete")).status).toBe(409);
  await f.db.query("delete from sandbox_transitions where code='docker_startup_failed'");
  await f.removeBacking();
  const actor = await f.read();
  await f.sql.transaction!(async (tx) => {
    const proof = () => f.hosts.reconcileDurableCreate(tx, actor, 1);
    await tx.query("savepoint invalid_proof");
    for (const change of [
      "delete from sandbox_transitions where to_status='ready'",
      "update sandbox_transitions set from_status='starting' where to_status='failed'",
      "update sandbox_transitions set actor='docker_host' where to_status='failed'",
      "update sandbox_transitions set generation=2 where to_status='failed'",
      "update jobs set state='failed' where kind='launch'",
      "update jobs set outcome=outcome-'docker_issuer_fence' where kind='launch'",
      "update runtime_enrolments set docker_issuer_fence='other'",
      "update sandbox_transitions set from_status='running' where to_status='failed'",
      "update docker_host_jobs set request_id=gen_random_uuid() where bound_operation='delete'",
    ]) {
      await tx.query(change);
      expect(await proof(), change).toBe("unknown");
      await tx.query("rollback to savepoint invalid_proof");
    }
    expect(await proof()).toEqual({ machineId: hash(f.sandbox) });
  });
});

test("owner DELETE before idle lets a later event wake against the initialized volume", async () => {
  const f = await stoppedBacking();
  await f.removeBacking();
  const history = await f.db.query(
    "select from_status,actor,code,generation::int from sandbox_transitions where to_status='deleted'",
  );
  expect(history.rows).toEqual([
    { from_status: "stopped", actor: "delete_job", code: "docker_delete_completed", generation: 2 },
  ]);
  const next = await f.enqueue("next");
  expect(await f.step(next.id)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.read()).status).toBe("sleeping");
  const second = await f.launch(next.id, "running");
  expect(second).not.toBe(f.sandbox);
  await f.step(next.id);
  expect((await f.enqueue("next")).status).toBe("acked");
  expect(f.initialize).toEqual([true, false]);
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows,
  ).toBeEmpty();
});

test("owner DELETE before idle lets archive remove only the confirmed backing's volume", async () => {
  const f = await stoppedBacking();
  await f.removeBacking();
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  const deletion = await f.poll("deleteDurableVolume");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  await f.ack(deletion);
  expect(await f.step(archive)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
});

test("admin DELETE after a manual stop survives pruning and a lost idle claim before detached archive", async () => {
  const f = await stoppedBacking();
  await f.removeBacking(f.people.admin);
  await f.prune();
  const claim = await f.claim(f.idle);
  const result = await f.run(claim, true, f.call);
  await f.db.query("update jobs set lease_until='-infinity' where id=$1", [claim.id]);
  expect(await f.jobs.complete(claim, f.worker, result)).toBe(false);
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect(await f.step(f.idle)).toBe("done");
  expect((await f.read()).activeSandboxId).toBeNull();
  expect((await f.read()).status).toBe("sleeping");
  expect((await f.read()).dockerVolumeInitialized).toBe(true);
  const archive = await f.archive();
  await f.db.query("update docker_host_jobs set cancelled_at=completed_at where bound_operation='stop'");
  expect(await f.step(archive)).toBe("retry");
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows,
  ).toBeEmpty();
  await f.db.query("update docker_host_jobs set cancelled_at=null where bound_operation='stop'");
  await f.step(archive);
  await f.ack(await f.poll("deleteDurableVolume"));
  expect(await f.step(archive)).toBe("done");
});

test("public DELETE requires access and exact stop proof before recording a destructive transition", async () => {
  const f = await stoppedBacking();
  expect((await f.control("delete", f.people.member)).status).toBe(404);
  await f.db.query("update docker_host_jobs set result_machine_id=$1 where bound_operation='stop'", [hash("other")]);
  const refused = await f.control("delete");
  expect(refused.status).toBe(409);
  expect(publishedFailure().parse(await refused.json())).toMatchObject({ error: { code: "conflict" } });
  expect((await f.db.query("select status,deleted_at from sandboxes")).rows).toEqual([
    { status: "stopped", deleted_at: null },
  ]);
  await f.db.query("update docker_host_jobs set result_machine_id=$1 where bound_operation='stop'", [hash(f.sandbox)]);
  await f.removeBacking();
  await f.removeBacking();
  expect((await f.db.query("select 1 from sandbox_transitions where to_status='deleted'")).rows).toHaveLength(1);
});

test("a pending stop blocks public DELETE and keeps the actor attached during archive", async () => {
  const f = await stoppedBacking();
  const queue = () =>
    f.jobs.enqueue(
      "stop",
      f.sandbox,
      2,
      crypto.randomUUID(),
      {},
      {
        orgId: f.actor.orgId,
        maxAttempts: 1,
        deadline: new Date(Date.UTC(2099, 0, 1)),
      },
    );
  const pending = await queue();
  expect((await f.control("delete")).status).toBe(409);
  await f.db.query("update jobs set state='failed' where id=$1", [pending]);
  await f.removeBacking();
  await queue();
  const archive = await f.archive();
  expect(await f.step(archive)).toBe("retry");
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
  expect(
    (await f.db.query("select 1 from docker_host_jobs where bound_operation='deleteDurableVolume'")).rows,
  ).toBeEmpty();
});

test("a public DELETE transition cannot replace missing, mismatched or superseded removal evidence", async () => {
  const f = await stoppedBacking();
  await f.removeBacking();
  const actor = await f.read();
  await f.sql.transaction!(async (tx) => {
    const proof = () => f.hosts.reconcileDurableCreate(tx, actor, 2);
    await tx.query("savepoint invalid_proof");
    for (const change of [
      "update sandbox_transitions set actor='retention_job' where to_status='deleted'",
      "update sandbox_transitions set from_status='failed' where to_status='deleted'",
      "delete from sandbox_transitions where to_status='stopping'",
      "delete from sandbox_transitions where to_status='stopped'",
      "update jobs set outcome='{}' where kind='stop'",
      "update jobs set request_owner_id=(select owner_id from docker_hosts) where kind='launch'",
      "update jobs set idem_key='[]' where kind='launch'",
      "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1",
      "update docker_host_jobs set result_machine_id=null where bound_operation='create'",
      "update docker_host_jobs set result_machine_id=repeat('a',64) where bound_operation='stop'",
      "update docker_host_jobs set cancelled_at=completed_at where bound_operation='stop'",
      "update docker_host_jobs set bound_actor_epoch=bound_actor_epoch+1 where bound_operation='delete'",
      "update docker_host_jobs set bound_actor_id=(select owner_id from docker_hosts) where bound_operation='stop'",
      "update docker_host_jobs set outcome=null,completed_at=null where bound_operation='delete'",
      "update docker_host_jobs set position=-1 where bound_operation='delete'",
      "delete from docker_host_jobs where bound_operation='delete'",
      "update durable_agent_sandboxes set generation=generation+1",
      "update durable_agents set active_sandbox_id=null",
      "update docker_machine_bindings set installation_id=gen_random_uuid()",
      "insert into docker_machine_bindings(sandbox_id,machine_generation,host_id,installation_id) select sandbox_id,2,host_id,installation_id from docker_machine_bindings",
    ]) {
      await tx.query(change);
      expect(await proof(), change).toBe("unknown");
      await tx.query("rollback to savepoint invalid_proof");
    }
    expect(await f.hosts.reconcileDurableCreate(tx, { ...actor, generation: 2 }, 2)).toBe("unknown");
    expect(await f.hosts.reconcileDurableCreate(tx, { ...actor, ownerId: f.people.admin }, 2)).toBe("unknown");
    expect(await f.hosts.reconcileDurableCreate(tx, { ...actor, dockerHostId: crypto.randomUUID() }, 2)).toBe(
      "unknown",
    );
    expect(await f.hosts.reconcileDurableCreate(tx, actor, 1)).toBe("unknown");
    expect(await proof()).toEqual({ machineId: hash(f.sandbox) });
  });
  expect((await f.read()).activeSandboxId).toBe(f.sandbox);
});

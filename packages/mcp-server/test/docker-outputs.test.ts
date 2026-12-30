import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createMemoryAuthStore } from "@armada/auth";
import { sandboxRestOperations } from "@armada/core/contract";
import { createSqlVaultStore, decryptSecret, type Sql } from "@armada/core/server";
import { readOutputDirectory, readOutputPart } from "../../agent-runtime/src/outputs.ts";
import { dispatchControlCommand } from "../src/control-dispatch.ts";
import { createSqlData } from "../src/data.ts";
import { createDockerHostStore } from "../src/docker-host-store.ts";
import { dockerLaunchRequestHash } from "../src/docker-launch-identity.ts";
import { captureDockerStopOutputs, createDockerOutputReader } from "../src/docker-outputs.ts";
import { enqueueLaunch } from "../src/jobs/launch.ts";
import { createJobsStore, recordDockerLaunchEvidence } from "../src/jobs/store.ts";
import { controlRoutes } from "../src/modules.ts";
import { observeRequest } from "../src/request-observability.ts";
import { createRuntimeCommands } from "../src/runtime-commands.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeSelfFinish, selfFinishToken } from "../src/sandbox-finish.ts";
import { createGitWorkSaver } from "../src/save-git-work.ts";
import { outputJobFixture } from "./output-job.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const database = rowOnlyDatabase();

/** A live, enrolled Docker sandbox whose runtime answers `readOutputs` from a fixture home. */
async function fixture() {
  const { db, people } = await database();
  const host = crypto.randomUUID(),
    installation = crypto.randomUUID(),
    id = crypto.randomUUID(),
    generation = crypto.randomUUID();
  await db.query(
    `insert into docker_hosts(id,org_id,owner_id,registration_expires_at,installation_id,hash)
    values($1,$2,$3,now()-interval '1 day',$4,$5)`,
    [host, people.org, people.member, installation, "d".repeat(64)],
  );
  await db.query(
    `insert into sandboxes(id,org_id,owner_id,provider,provider_sandbox_id,harness,status,
    docker_host_id,docker_installation_id,docker_generation,docker_image,expires_at)
    values($1,$2,$3,'docker',$4,'codex','ready',$5,$6,$7,$8,now()+interval '1 hour')`,
    [
      id,
      people.org,
      people.owner,
      `armada-${installation}-${host}-${id}-${generation}`,
      host,
      installation,
      generation,
      `ubuntu@sha256:${"a".repeat(64)}`,
    ],
  );
  const sql: Sql = {
    query: (q, v) => db.query(q, v),
    transaction: (work) => db.transaction((tx) => work({ query: (q, v) => tx.query(q, v) })),
  };
  const issuer = createRuntimeEnrolments(sql, ENCRYPTION_KEY, { allowDockerIssue: true });
  const ticket = await issuer.issue({ sandboxId: id, ownerId: people.owner, configuration: {} });
  const session = await createRuntimeEnrolments(sql, ENCRYPTION_KEY).enrol(ticket.enrolmentToken);
  const home = mkdtempSync(join(tmpdir(), "docker-home-"));
  const outputs = join(home, "outputs");
  const runtime = createRuntimeCommands(createRuntimeEnrolments(sql, ENCRYPTION_KEY), ENCRYPTION_KEY);
  const ops: string[] = [];
  // When set, the runtime holds its queue until the gate opens (a slow in-flight read).
  const hold: { gate: Promise<void> | null; onWait?: () => void; afterAnswer?: () => void } = { gate: null };
  // Override the runtime response for cases that exercise the wire contract.
  const forced: { result?: unknown; error?: string } = {};
  let loop = Promise.resolve();
  // The reader's poll wait stands in for the runtime's command loop: it takes the head command
  // over the real session fence and answers it with the runtime's own directory read.
  const clock = {
    now: () => Date.now(),
    async wait() {
      if (hold.gate) {
        hold.onWait?.();
        await hold.gate;
      }
      // A real runtime runs one command loop: concurrent readers share it, never race it.
      const turn = loop.then(answer);
      loop = turn.catch(() => {});
      await turn;
    },
  };
  async function answer() {
    const { command } = await runtime.next(session.runtimeToken, session.epoch);
    if (!command) return;
    ops.push(command.op);
    if (command.op === "readGitWork") expect(command.directories).toEqual(["repo"]);
    let result = forced.result;
    if (!("result" in forced) && !forced.error) {
      if (command.op !== "readOutputs" || command.part === undefined) {
        result = { files: await readOutputDirectory(outputs) };
      } else {
        result = {
          values:
            command.part === null ? await readOutputPart(null, outputs) : await readOutputPart(command.part, outputs),
        };
      }
    }
    await runtime.complete(session.runtimeToken, session.epoch, {
      epoch: session.epoch,
      requestId: command.requestId,
      status: forced.error ? 409 : 200,
      body: forced.error ? { error: forced.error } : { version: 1, requestId: command.requestId, result },
    });
    hold.afterAnswer?.();
  }
  const reader = createDockerOutputReader(sql, ENCRYPTION_KEY, clock);
  const service = outputJobFixture(
    sql,
    ENCRYPTION_KEY,
    async () => {
      throw Error("Docker never resolves a Boat/Modal provider");
    },
    reader,
  );
  const download = async (name: string) => {
    const route = service.route(async () => ({
      ok: true,
      caller: { userId: people.owner, via: "service", orgs: [{ orgId: people.org, role: "member" }] },
    }));
    return route(new Request(`https://armada.example/api/v1/sandboxes/${id}/outputs/${name}`));
  };
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  return {
    db,
    people,
    id,
    sql,
    session,
    outputs,
    ops,
    runtime,
    reader,
    service,
    download,
    cleanup,
    hold,
    forced,
    clock,
    host,
  };
}

async function gitFixture(source: "repos" | "snapshot" | "secrets" | "invalid" = "repos") {
  const f = await fixture();
  const { id, people, sql } = f;
  const caller = {
    userId: people.owner,
    via: "service" as const,
    orgs: [{ orgId: people.org, role: "member" as const }],
  };
  const repos = [{ url: "https://github.com/example/repo.git", branch: "main", dir: "repo" }];
  const request = {
    image: "image",
    ...(source === "snapshot" ? {} : { repos }),
    ...(source === "secrets" ? { secrets: [{ name: "binding" }] } : {}),
  };
  const job = await enqueueLaunch(
    createJobsStore(sql, ENCRYPTION_KEY),
    id,
    1,
    "git-" + id,
    { request, ...(source === "snapshot" ? { snapshotConfig: { repos, init: [] } } : {}) },
    {
      orgId: people.org,
      deadline: new Date(Date.now() + 60_000),
      maxAttempts: 1,
      request: {
        ownerId: people.owner,
        digest: source === "invalid" ? "0".repeat(64) : dockerLaunchRequestHash(request),
      },
    },
  );
  await recordDockerLaunchEvidence(sql, job.id, { docker_actor_epoch: "1" });
  await recordDockerLaunchEvidence(sql, job.id, { docker_receipt: "01" });
  const tar = new Bun.Archive({
    "repo-0/index.patch": "",
    "repo-0/worktree.patch": "",
    "repo-0/untracked/name": "work",
    "manifest.json": JSON.stringify({
      version: 2,
      repositories: [{ path: "/home/user/repo", directory: "repo-0", head: null, bundle: false }],
    }),
  });
  const data = Buffer.from(await tar.bytes()).subarray(0, 4096);
  const result = {
    status: "preserved",
    sha256: createHash("sha256").update(data).digest("hex"),
    gzip: gzipSync(data).toString("base64"),
    bytes: data.length,
  };
  f.forced.result = result;
  const save = (after?: () => Promise<void>, inside?: (query: string) => void, now = f.clock.now) => {
    const store: Sql = {
      ...sql,
      transaction: async (work) => {
        let consumed = false;
        const result = await sql.transaction!((tx) =>
          work({
            query: async <T>(text: string, params?: unknown[]) => {
              const out = await tx.query<T>(text, params);
              if (text.includes("update public.runtime_commands set result_enc=$3")) consumed = true;
              inside?.(text);
              return out;
            },
          }),
        );
        if (consumed) await after?.();
        return result;
      },
    };
    return createGitWorkSaver(store, ENCRYPTION_KEY, { now, wait: f.clock.wait })(caller, id);
  };
  const stored = async () =>
    (
      await sql.query<{ id: string; archive_enc: Uint8Array<ArrayBuffer> }>(
        "select id,archive_enc from sandbox_work_recovery where sandbox_id=$1",
        [id],
      )
    ).rows;
  return { ...f, caller, save, stored, data, result };
}

test("a private save publishes one encrypted archive and keeps it through clean or invalid reads", async () => {
  const f = await gitFixture("snapshot");
  try {
    const receipt = await f.save();
    if (receipt.status !== "saved") throw Error("missing save");
    expect(receipt).toMatchObject({ bytes: f.data.length, sha256: f.result.sha256 });
    const rows = await f.stored();
    expect(rows.map((r) => r.id)).toEqual([receipt.recovery_id]);
    expect((await decryptSecret(rows[0]!.archive_enc, ENCRYPTION_KEY)) === "gzip:" + f.result.gzip).toBe(true);
    expect(rows[0]!.archive_enc.length).toBeLessThan(f.data.length);
    f.forced.result = { status: "clean" };
    expect(await f.save()).toMatchObject({ status: "clean", previous_recovery_id: receipt.recovery_id });
    for (const result of [
      { status: "failed", reason: "size_limit" },
      { ...f.result, sha256: "0".repeat(64) },
    ]) {
      f.forced.result = result;
      await expect(f.save()).rejects.toMatchObject({ code: "conflict" });
    }
    expect((await f.stored()).map((r) => r.id)).toEqual([receipt.recovery_id]);
    const replies = await f.sql.query<{ result_enc: Uint8Array<ArrayBuffer> }>(
      "select result_enc from runtime_commands where sandbox_id=$1",
      [f.id],
    );
    expect(replies.rows.length).toBe(4);
    for (const row of replies.rows)
      expect(JSON.parse(await decryptSecret(row.result_enc, ENCRYPTION_KEY)).status).toBe(410);
  } finally {
    f.cleanup();
  }
});

test("a late save cannot displace another committed save", async () => {
  const f = await gitFixture();
  try {
    const winners: string[] = [];
    await expect(
      f.save(async () => {
        const receipt = await f.save();
        if (receipt.status === "saved") winners.push(receipt.recovery_id);
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(winners).toHaveLength(1);
    expect((await f.stored()).map((r) => r.id)).toEqual(winners);
  } finally {
    f.cleanup();
  }
});

test("a save expiring after SQL replacement rolls back the prior deletion", async () => {
  const f = await gitFixture();
  try {
    const before = await f.save();
    if (before.status !== "saved") throw Error("missing save");
    let now = Date.now();
    let inserted = false;
    await expect(
      f.save(
        undefined,
        (sql) => {
          if (sql.includes("insert into public.sandbox_work_recovery")) {
            inserted = true;
            now += 20_000;
          }
        },
        () => now,
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(inserted).toBe(true);
    expect((await f.stored()).map((x) => x.id)).toEqual([before.recovery_id]);
  } finally {
    f.cleanup();
  }
});

test("the owner API validates a Docker save and serves the same archive with no host", async () => {
  const f = await gitFixture();
  const key = process.env.ARMADA_ENCRYPTION_KEY;
  process.env.ARMADA_ENCRYPTION_KEY = ENCRYPTION_KEY;
  try {
    const options = {
      authStore: createMemoryAuthStore(),
      store: createSqlVaultStore(f.sql),
      data: createSqlData(f.sql),
      encryptionKey: ENCRYPTION_KEY,
      supabase: { supabaseUrl: "https://unused.test", anonKey: "test" },
      providers: {
        resolve: async () => {
          throw Error("unexpected provider access");
        },
      },
      saveGitWork: createGitWorkSaver(f.sql, ENCRYPTION_KEY, f.clock),
    };
    const run = (body: object, userId = f.caller.userId) =>
      dispatchControlCommand(
        controlRoutes,
        "sandbox/save-work",
        { ...f.caller, userId },
        { id: f.id, ...body },
        options,
      );
    await expect(run({ directories: ["extra"] })).rejects.toMatchObject({ code: "invalid" });
    await expect(run({}, f.people.admin)).rejects.toMatchObject({ code: "not_found" });
    await expect(run({ id: crypto.randomUUID() })).rejects.toMatchObject({ code: "not_found" });
    expect(f.ops).toHaveLength(0);
    const published = sandboxRestOperations.saveSandboxWork.output.parse(await run({}));
    if (published.status !== "saved") throw Error("missing save");
    await createDockerHostStore(f.sql, ENCRYPTION_KEY).revoke({ orgId: f.people.org, userId: f.people.admin }, f.host);
    const recovery = await dispatchControlCommand(
      controlRoutes,
      "sandbox/recovery",
      f.caller,
      { id: f.id, recovery_id: published.recovery_id },
      options,
    );
    const { archive } = sandboxRestOperations.recoverSandbox.output.parse(recovery);
    expect(archive === f.data.toString("base64")).toBe(true);
    expect(f.ops).toEqual(["readGitWork"]);
  } finally {
    if (key === undefined) delete process.env.ARMADA_ENCRYPTION_KEY;
    else process.env.ARMADA_ENCRYPTION_KEY = key;
    f.cleanup();
  }
});

test.each([
  ["host revocation", "update docker_hosts set revoked_at=now() where id=$1"],
  ["host reinstallation", "update docker_hosts set installation_id=gen_random_uuid() where id=$1"],
  [
    "issuer epoch",
    "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from docker_hosts where id=$1)",
  ],
] as const)(
  "the one-statement Docker session check denies after %s, like the locked session",
  async (_name, change) => {
    const f = await fixture();
    try {
      const authority = createRuntimeEnrolments(f.sql, ENCRYPTION_KEY);
      const { runtimeToken, epoch } = f.session;
      expect((await authority.checkSession(runtimeToken, epoch)).scope).toEqual({ sandboxId: f.id, epoch });
      await f.db.query(change, [f.host]);
      await expect(authority.checkSession(runtimeToken, epoch)).rejects.toThrow("runtime_enrolment_denied");
      await expect(authority.withSession(runtimeToken, epoch, async () => null)).rejects.toThrow(
        "runtime_enrolment_denied",
      );
    } finally {
      f.cleanup();
    }
  },
);

test("a private save stays out of an occupied command queue", async () => {
  const f = await gitFixture();
  try {
    const requestId = crypto.randomUUID();
    await f.runtime.enqueue(f.caller.userId, { version: 1, op: "health", sandboxId: f.id, requestId }, f.session.epoch);
    await expect(f.save()).rejects.toMatchObject({ code: "conflict" });
    expect(f.ops).toHaveLength(0);
    const { rows } = await f.sql.query("select request_id from runtime_commands where sandbox_id=$1", [f.id]);
    expect(rows).toEqual([{ request_id: requestId }]);
  } finally {
    f.cleanup();
  }
});

test.each(["epoch", "actor", "generation", "revocation", "taint", "manifest", "checkpoint"] as const)(
  "save publication rechecks %s after transport",
  async (change) => {
    const f = await gitFixture();
    try {
      const mutate = {
        epoch: "update runtime_enrolments set epoch=epoch+1 where sandbox_id=$1",
        actor: "update mcp_actor_epochs set epoch=epoch+1 where user_id=(select owner_id from sandboxes where id=$1)",
        manifest: "update jobs set payload_enc=decode('02','hex') where sandbox_id=$1 and kind='launch'",
        generation: "update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1",
        revocation: "update docker_hosts set revoked_at=now() where id=$1",
        checkpoint:
          "insert into runtime_checkpoints(sandbox_id,epoch,request_id) select sandbox_id,epoch,gen_random_uuid() from runtime_enrolments where sandbox_id=$1",
        taint: "update sandboxes set application_secret_tainted=true where id=$1",
      };
      let changed = false;
      await expect(
        f.save(async () => {
          await f.db.query(mutate[change], [change === "revocation" ? f.host : f.id]);
          changed = true;
        }),
      ).rejects.toThrow();
      expect(changed).toBe(true);
      expect(await f.stored()).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  },
);

test("a template binding blocks the save even when the launch request omits raw secrets", async () => {
  const f = await gitFixture();
  try {
    await f.sql.query(
      `with t as (insert into launch_templates(org_id,owner_id,scope,name)
         values($1,$2,'personal','fixture') returning id),
       r as (insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
         select id,1,'{}',repeat('0',64),$2 from t returning id,template_id)
       insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id)
         select $1,$2,'fixture',repeat('0',64),template_id,id,'{"definition":{"secrets":[{"name":"binding"}]}}',$3 from r`,
      [f.people.org, f.people.owner, f.id],
    );
    await expect(f.save()).rejects.toMatchObject({ code: "conflict" });
    expect(f.ops).toEqual([]);
    expect(await f.stored()).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});

test.each(["secrets", "invalid"] as const)(
  "manifest refuses a save without contacting the runtime (%s)",
  async (source) => {
    const f = await gitFixture(source);
    try {
      await expect(f.save()).rejects.toMatchObject({ code: "conflict" });
      expect(f.ops).toEqual([]);
      expect(await f.stored()).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  },
);

test("a Docker file produced while live is sampled through the runtime and stays downloadable after stop", async () => {
  const f = await fixture();
  try {
    mkdirSync(f.outputs);
    writeFileSync(join(f.outputs, "memo.pdf"), "document");
    expect(await f.service.reconcileOne(new AbortController().signal)).toBe(true);
    await f.service.drain();
    expect(f.ops).toEqual(["readOutputs", "readOutputs"]);
    const lastRead = (
      await f.db.query<{ request_id: string; result_enc: Uint8Array<ArrayBuffer> }>(
        "select request_id,result_enc from runtime_commands where sandbox_id=$1 order by sequence desc limit 1",
        [f.id],
      )
    ).rows[0]!;
    expect(JSON.parse(await decryptSecret(lastRead.result_enc, ENCRYPTION_KEY)).body).toEqual({
      requestId: lastRead.request_id,
      error: "output_consumed",
    });
    // A retry of the completed chunk acknowledgement still succeeds.
    expect(
      await f.runtime.complete(f.session.runtimeToken, f.session.epoch, {
        requestId: lastRead.request_id,
        epoch: f.session.epoch,
        status: 200,
        body: { requestId: lastRead.request_id },
      }),
    ).toMatchObject({ requestId: lastRead.request_id });

    // The answered read stays (the runtime may still retry its acknowledgement) until a later
    // answer proves it was acknowledged; it never holds the queue.
    expect(
      (
        await f.db.query(
          `select 1 from runtime_commands where sandbox_id=$1 and request_id like 'outputs_%' and result_enc is null`,
          [f.id],
        )
      ).rows,
    ).toHaveLength(0);
    await f.db.query(`update sandboxes set status='stopped',stopped_at=now() where id=$1`, [f.id]);
    const response = await f.download("memo.pdf");
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("document");
  } finally {
    f.cleanup();
  }
});

test("an Armada Docker stop captures the final bytes before admission, after which the runtime refuses reads", async () => {
  const f = await fixture();
  try {
    mkdirSync(f.outputs);
    writeFileSync(join(f.outputs, "memo.txt"), "draft");
    expect(await f.service.reconcileOne(new AbortController().signal)).toBe(true);
    await f.service.drain();
    writeFileSync(join(f.outputs, "memo.txt"), "final");
    // The final manifest and chunk reads both carry the HTTP request's ID.
    const lines: string[] = [];
    const captured = await observeRequest(
      async () => {
        await captureDockerStopOutputs(f.sql, ENCRYPTION_KEY, f.id, { reader: f.reader });
        return new Response(null, { status: 202 });
      },
      (line) => lines.push(line),
    );
    expect(await (await f.download("memo.txt"))?.text()).toBe("final");
    // Once the stop is admitted the runtime fence refuses commands: a later read cannot happen,
    // which is why every Armada Docker stop captures before it enqueues the stop.
    await f.db.query(`update sandboxes set stop_requested_at=now() where id=$1`, [f.id]);
    const refused = await observeRequest(
      async () => {
        expect(await f.reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
        return new Response(null, { status: 409 });
      },
      (line) => lines.push(line),
    );
    expect(f.ops).toEqual(Array(4).fill("readOutputs"));
    // The refusal keeps its quiet public fallback, but the trace no longer reads as a success.
    expect(lines.map((line) => JSON.parse(line)).filter((event) => event.event === "provider_call")).toEqual([
      expect.objectContaining({
        requestId: captured?.headers.get("x-request-id"),
        provider: "docker",
        operation: "runtime.readOutputs",
        outcome: "ok",
      }),
      expect.objectContaining({
        requestId: captured?.headers.get("x-request-id"),
        provider: "docker",
        operation: "runtime.readOutputs",
        outcome: "ok",
      }),
      expect.objectContaining({
        requestId: refused?.headers.get("x-request-id"),
        operation: "runtime.readOutputs",
        outcome: "error",
      }),
    ]);
  } finally {
    f.cleanup();
  }
});

test("a well-formed Docker read reply that Armada rejects keeps the snapshot and is recorded as an error", async () => {
  const f = await fixture();
  try {
    mkdirSync(f.outputs);
    writeFileSync(join(f.outputs, "memo.txt"), "draft");
    expect(await f.service.reconcileOne(new AbortController().signal)).toBe(true);
    await f.service.drain();
    f.forced.result = { files: "invalid" };
    const lines: string[] = [];
    const response = await observeRequest(
      async () => {
        expect(await f.reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
        return new Response(null, { status: 202 });
      },
      (line) => lines.push(line),
    );
    expect(f.ops).toEqual(Array(3).fill("readOutputs"));
    expect(await (await f.download("memo.txt"))?.text()).toBe("draft");
    expect(lines.map((line) => JSON.parse(line)).filter((event) => event.event === "provider_call")).toEqual([
      expect.objectContaining({
        requestId: response?.headers.get("x-request-id"),
        provider: "docker",
        operation: "runtime.readOutputs",
        outcome: "error",
      }),
    ]);
  } finally {
    f.cleanup();
  }
});

test("a Docker runtime directory limit is recorded as output_limit", async () => {
  const f = await fixture();
  try {
    f.forced.error = "output_limit";
    expect(await f.service.reconcileOne(new AbortController().signal)).toBe(true);
    await f.service.drain();
    const { rows } = await f.db.query<{ outputs_failure_reasons: string[] }>(
      "select outputs_failure_reasons from sandboxes where id=$1",
      [f.id],
    );
    expect(rows[0]?.outputs_failure_reasons).toEqual(["output_limit"]);
  } finally {
    f.cleanup();
  }
});

test("a Docker read never queues behind an unanswered runtime command; the previous snapshot stays", async () => {
  const f = await fixture();
  try {
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: "pending_health", sandboxId: f.id, op: "health" });
    expect(await f.reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
    expect(
      (await f.db.query(`select 1 from runtime_commands where sandbox_id=$1 and request_id like 'outputs_%'`, [f.id]))
        .rows,
    ).toHaveLength(0);
    expect(f.ops).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("a Docker stop during an in-flight sample queues its final read behind it before admission", async () => {
  const f = await fixture();
  const queued = async () =>
    (
      await f.db.query<{ request_id: string }>(
        `select request_id from runtime_commands where sandbox_id=$1 and request_id like 'outputs_%' and result_enc is null`,
        [f.id],
      )
    ).rows.length;
  const gate = Promise.withResolvers<void>();
  const sampleQueued = Promise.withResolvers<void>();
  const captureQueued = Promise.withResolvers<void>();
  f.hold.gate = gate.promise;
  f.hold.onWait = sampleQueued.resolve;
  let capture: Promise<void> | undefined;
  try {
    mkdirSync(f.outputs);
    writeFileSync(join(f.outputs, "memo.txt"), "draft");
    // The periodic sample is queued and awaits its reply.
    expect(await f.service.reconcileOne(new AbortController().signal)).toBe(true);
    expect(
      await Promise.race([sampleQueued.promise.then(() => "queued"), f.service.drain().then(() => "finished")]),
    ).toBe("queued");
    expect(await queued()).toBe(1);
    // The pre-stop capture queues its own read behind the sample's instead of skipping.
    f.hold.onWait = captureQueued.resolve;
    capture = captureDockerStopOutputs(f.sql, ENCRYPTION_KEY, f.id, { reader: f.reader });
    expect(await Promise.race([captureQueued.promise.then(() => "queued"), capture.then(() => "finished")])).toBe(
      "queued",
    );
    expect(await queued()).toBe(2);
    f.hold.afterAnswer = () => {
      delete f.hold.afterAnswer;
      writeFileSync(join(f.outputs, "memo.txt"), "draft superseded by final");
    };
    gate.resolve();
    await capture;
    expect(await (await f.download("memo.txt"))?.text()).toBe("draft superseded by final");
    // Every Armada Docker stop admits right after the capture: the runtime fence then refuses
    // the sample's reply and result poll, so only a capture taken before admission survives.
    await f.db.query(`update sandboxes set status='stopping',stop_requested_at=now() where id=$1`, [f.id]);
    await f.service.drain();
    await f.db.query(`update sandboxes set status='stopped',stopped_at=now() where id=$1`, [f.id]);
    const response = await f.download("memo.txt");
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("draft superseded by final");
  } finally {
    f.hold.gate = null;
    gate.resolve();
    await capture;
    await f.service.drain();
    f.cleanup();
  }
});

test("a Docker read still refuses to pile up behind two unanswered reads", async () => {
  const f = await fixture();
  try {
    for (const n of [1, 2])
      await f.runtime.enqueue(f.people.owner, {
        version: 1,
        requestId: `outputs_${Date.now() + 25_000}_${n}`,
        sandboxId: f.id,
        op: "readOutputs",
      });
    expect(await f.reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
    expect(f.ops).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("a timed-out Docker read stops holding the runtime queue and is removed only once it cannot be acknowledged", async () => {
  const f = await fixture();
  try {
    // The runtime takes the first read but never answers in time: the fake clock only advances.
    let t = Date.now();
    const runtime = createRuntimeCommands(createRuntimeEnrolments(f.sql, ENCRYPTION_KEY), ENCRYPTION_KEY, {
      now: () => t,
      async wait() {},
    });
    let delivered: string | undefined;
    const clock = {
      now: () => t,
      async wait() {
        delivered ??= (await runtime.next(f.session.runtimeToken, f.session.epoch)).command?.requestId;
        t += 25_000;
      },
    };
    const reader = createDockerOutputReader(f.sql, ENCRYPTION_KEY, clock);
    const reply = (requestId: string) =>
      runtime.complete(f.session.runtimeToken, f.session.epoch, {
        epoch: f.session.epoch,
        requestId,
        status: 200,
        body: { requestId },
      });
    const reads = async () =>
      (await f.db.query(`select 1 from runtime_commands where sandbox_id=$1 and request_id like 'outputs_%'`, [f.id]))
        .rows.length;
    expect(await reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
    expect(delivered).toStartWith("outputs_");
    // A new read neither waits behind nor deletes the delivered, expired read: its late
    // acknowledgement still succeeds instead of failing (and being retried) forever.
    expect(await reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
    expect(await reads()).toBe(2);
    await reply(delivered!);
    // A later command is dispatched ahead of the second expired read, which is never delivered.
    await runtime.enqueue(f.people.owner, { version: 1, requestId: "later_health", sandboxId: f.id, op: "health" });
    expect((await runtime.next(f.session.runtimeToken, f.session.epoch)).command?.requestId).toBe("later_health");
    await reply("later_health");
    // Answering a later command proves neither expired read can still be acknowledged.
    expect(await reader(f.id).readOutputs!({ sandboxId: f.id })).toBeNull();
    expect(await reads()).toBe(1);
    expect(f.ops).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("a stale Docker self-finish binding is refused before any output read", async () => {
  const f = await fixture();
  try {
    const reads: string[] = [];
    const reader = (_id: string, epoch?: string) => ({
      async readOutputs() {
        reads.push(epoch ?? "unfenced");
        return [];
      },
    });
    const generation = (
      await f.db.query<{ mcp_generation: number }>("select mcp_generation from sandboxes where id=$1", [f.id])
    ).rows[0]!.mcp_generation;
    const finish = createRuntimeSelfFinish(f.sql, ENCRYPTION_KEY, { reader });
    const binding = { sandboxId: f.id, ownerId: f.people.owner, epoch: f.session.epoch, generation };
    await expect(finish(selfFinishToken(ENCRYPTION_KEY, { ...binding, generation: generation + 1 }))).rejects.toThrow();
    await expect(finish(selfFinishToken(ENCRYPTION_KEY, { ...binding, epoch: `${binding.epoch}0` }))).rejects.toThrow();
    expect(reads).toHaveLength(0);
    // A live binding reads under exactly its validated epoch (this fixture host then refuses the stop job).
    await finish(selfFinishToken(ENCRYPTION_KEY, binding)).catch(() => {});
    expect(reads).toEqual([binding.epoch]);
  } finally {
    f.cleanup();
  }
});

test("an output read is never dispatched once a later command was answered, whatever the clock says", async () => {
  const f = await fixture();
  try {
    const read = `outputs_${Date.now() + 25_000}_skewed`;
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: read, sandboxId: f.id, op: "readOutputs" });
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: "answered", sandboxId: f.id, op: "health" });
    await f.runtime.complete(f.session.runtimeToken, f.session.epoch, {
      epoch: f.session.epoch,
      requestId: "answered",
      status: 200,
      body: { requestId: "answered" },
    });
    expect((await f.runtime.next(f.session.runtimeToken, f.session.epoch)).command).toBeNull();
  } finally {
    f.cleanup();
  }
});

test("taint committed after a Docker read was queued stops its dispatch and redacts an issued read's reply", async () => {
  const f = await fixture();
  try {
    const issued = `outputs_${Date.now() + 25_000}_issued`;
    const queued = `outputs_${Date.now() + 25_000}_queued`;
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: issued, sandboxId: f.id, op: "readOutputs" });
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: queued, sandboxId: f.id, op: "readOutputs" });
    // The first read reaches the runtime before taint commits.
    expect((await f.runtime.next(f.session.runtimeToken, f.session.epoch)).command?.requestId).toBe(issued);
    await f.db.query(`update sandboxes set application_secret_tainted=true where id=$1`, [f.id]);
    // Once taint committed, no output read is (re)dispatched.
    expect((await f.runtime.next(f.session.runtimeToken, f.session.epoch)).command).toBeNull();
    // A new read is refused at admission, and skipped reads never hold later commands.
    await expect(
      f.runtime.enqueue(f.people.owner, {
        version: 1,
        requestId: `outputs_${Date.now() + 25_000}_late`,
        sandboxId: f.id,
        op: "readOutputs",
      }),
    ).rejects.toThrow("runtime_command_conflict");
    await f.runtime.enqueue(f.people.owner, { version: 1, requestId: "later", sandboxId: f.id, op: "health" });
    expect((await f.runtime.next(f.session.runtimeToken, f.session.epoch)).command?.requestId).toBe("later");
    // A reply to a read issued before taint is acknowledged (the runtime's queue advances) without its bytes.
    for (const requestId of [issued, queued])
      await f.runtime.complete(f.session.runtimeToken, f.session.epoch, {
        epoch: f.session.epoch,
        requestId,
        status: 200,
        body: { version: 1, requestId, result: { files: [{ name: "memo.txt", content: "c2VjcmV0" }] } },
      });
    const rows = await f.db.query<{ request_id: string; result_enc: Uint8Array<ArrayBuffer> }>(
      `select request_id,result_enc from runtime_commands where sandbox_id=$1 and request_id like 'outputs_%'`,
      [f.id],
    );
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) {
      const stored = await decryptSecret(row.result_enc, ENCRYPTION_KEY);
      expect(stored).not.toContain("c2VjcmV0");
      expect(JSON.parse(stored)).toMatchObject({ status: 410, requestId: row.request_id });
    }
  } finally {
    f.cleanup();
  }
});

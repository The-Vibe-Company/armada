import { expect, spyOn, test } from "bun:test";
import {
  createSqlGoldenStore,
  createSqlVaultStore,
  GoldenBuildJobs,
  type GoldenBuildStatus,
  type GoldenCreateOptions,
  GoldenError,
  GoldenSnapshotRetirements,
  goldenBuildFailureText,
  ProviderError,
} from "@armada/core/server";
import { captureGitHubAuditLogs } from "../../../scripts/test-support/github-audit.ts";
import { dispatchGoldenBuild } from "../../core/test/support/golden-build-dispatch.ts";
import { goldenHelperReport } from "../../core/test/support/golden-helper.ts";
import { handleControlRequest } from "../src/control.ts";
import { createSqlData } from "../src/data.ts";
import { createGoldenBuildJob } from "../src/golden-worker.ts";
import { createJobsRunner } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { observeRequest } from "../src/request-observability.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, GITHUB_APP, harness, PUBLIC_URL, type TestServer } from "./support.ts";

const sharedDatabase = rowOnlyDatabase();

async function fixture({
  observed,
  repositoryFetch,
  buildSsh,
}: {
  observed?: boolean;
  repositoryFetch?: typeof fetch;
  buildSsh?: GoldenCreateOptions["ssh"];
} = {}) {
  const server = await harness({ buildSsh, ...(observed ? { sql: bunLikeSql } : {}) }, await sharedDatabase());
  const { boat, people } = server;
  const exec = boat.provider.exec;
  boat.provider.exec = async (request) => {
    const result = await exec(request);
    return request.command.includes("/helper/0.1.0/armada-helper") && !result.detached
      ? { ...result, stdout: goldenHelperReport }
      : result;
  };
  let allocations = 0;
  boat.provider.createGolden = async () => {
    allocations++;
    return boat.provider.fork({ from: "blank" });
  };
  const snapshots = new Map<string, { name: string; status: "ready"; sourceSandboxId: string }>();
  boat.provider.snapshot = async ({ name, sandboxId }) => {
    const info = { name, status: "ready" as const, sourceSandboxId: sandboxId };
    snapshots.set(name, info);
    return info;
  };
  boat.provider.getSnapshot = async (name) => {
    const info = snapshots.get(name);
    if (!info)
      throw new ProviderError({ provider: "boat", code: "not_found", message: "absent snapshot", retryable: false });
    return info;
  };
  const deleted: string[] = [];
  boat.provider.deleteSnapshot = async (name) => {
    deleted.push(name);
  };
  await server.github.connect(people.admin, "admin", 101);
  await server.github.connect(people.owner, "owner", 102);
  const builds = repositoryFetch
    ? new GoldenBuildJobs({
        sql: server.db,
        encryptionKey: ENCRYPTION_KEY,
        service: {
          github: {
            store: createSqlVaultStore(server.db),
            encryptionKey: ENCRYPTION_KEY,
            app: GITHUB_APP,
            fetch: repositoryFetch,
          },
          installationApp: null,
          fetch: repositoryFetch,
          ssh: async () => {},
        },
        provider: async () => boat.provider,
      })
    : server.builds;
  const control = {
    authStore: server.auth,
    supabase: { supabaseUrl: "https://unused.test", anonKey: "test" },
    store: createSqlVaultStore(server.db),
    encryptionKey: ENCRYPTION_KEY,
    data: createSqlData(server.db),
    providerFor: boat.providerFor,
    goldenBuilds: builds,
    goldenRetirements: new GoldenSnapshotRetirements({
      sql: bunLikeSql(server.db),
      encryptionKey: ENCRYPTION_KEY,
      provider: async () => boat.provider,
    }),
  };
  const http = async (token: string, route: string, body: object) =>
    (await handleControlRequest(
      new Request(PUBLIC_URL + "/api/v1/" + route, {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      }),
      control,
    ))!;
  return { ...server, builds, http, deleted, allocations: () => allocations };
}

async function runGoldenBuildJob(db: TestServer["db"], builds: GoldenBuildJobs) {
  const runner = createJobsRunner(
    createJobsStore(db),
    { golden_build: createGoldenBuildJob(builds, () => Date.UTC(2026, 0, 1)) },
    () => {},
    () => () => {},
  );
  expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
  await runner.drain();
}

test("REST durable admission, idempotent acknowledgement recovery and status outlive the request", async () => {
  const s = await fixture();
  try {
    const token = await s.token(s.people.admin);
    const body = { name: "async-web", org: s.people.org, repos: ["acme/web"], idempotencyKey: crypto.randomUUID() };
    const response = await s.http(token, "golden/create", body);
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    expect(job.state).toBe("queued");
    expect(
      (await s.db.query("select expected_snapshot_id,revision_known from golden_build_jobs where id=$1", [job.jobId]))
        .rows,
    ).toEqual([{ expected_snapshot_id: null, revision_known: true }]);
    expect(s.allocations()).toBe(0);
    expect((await s.db.query("select 1 from golden_build_jobs")).rows).toHaveLength(1);
    const replay = await s.http(token, "golden/create", body);
    expect(await replay.json()).toEqual(job);
    const conflict = await s.http(token, "golden/create", { ...body, name: "different" });
    expect(conflict.status).toBe(409);
    const recover = await s.http(token, "golden/build/status", {
      org: s.people.org,
      idempotencyKey: body.idempotencyKey,
    });
    expect(await recover.json()).toEqual(job);
    // The original HTTP response is already consumed. A separately scheduled worker owns execution.
    const store = createJobsStore(s.db);
    const jobOwner = crypto.randomUUID();
    const interrupted = await store.claim("golden_build", jobOwner, 30, 1);
    expect(interrupted?.id).toBe(job.jobId);
    await s.db.query("update public.jobs set lease_until='-infinity' where id=$1", [job.jobId]);
    const runner = createJobsRunner(
      store,
      { golden_build: createGoldenBuildJob(s.builds, () => 0) },
      () => {},
      () => () => {},
    );
    expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
    await runner.drain();
    expect((await s.db.query("select state, attempts from public.jobs where id=$1", [job.jobId])).rows).toEqual([
      { state: "done", attempts: 2 },
    ]);
    const done = await s.http(token, "golden/build/status", { jobId: job.jobId });
    const result = (await done.json()) as GoldenBuildStatus;
    expect(result).toMatchObject({ state: "succeeded", errorCode: null, result: { name: body.name } });
    expect(s.allocations()).toBe(1);
    const row = (await s.db.query("select provider_snapshot_id,config from goldens where name=$1", [body.name]))
      .rows[0];
    expect(row).toMatchObject({ provider_snapshot_id: result.result!.snapshot, config: { repos: [{ dir: "web" }] } });
    expect((await s.db.query("select build_id from golden_backend_slots")).rows).toEqual([{ build_id: null }]);
    expect(await (await s.http(token, "golden/create", body)).json()).toEqual(result);
    const member = await s.token(s.people.member);
    expect((await s.http(member, "golden/build/status", { jobId: job.jobId })).status).toBe(200);
    await s.db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [s.people.admin]);
      await tx.query("select set_golden_visibility(id,'private') from goldens where name=$1", [body.name]);
    });
    expect((await s.http(member, "golden/build/status", { jobId: job.jobId })).status).toBe(404);
  } finally {
    await s.close();
  }
});

test("losing the shared lease while recording builder intent prevents allocation", async () => {
  const s = await fixture();
  try {
    await s.db.exec(`create function expire_at_builder_intent() returns trigger language plpgsql as $$
      begin
        if new.phase='builder' then
          update public.jobs set lease_until='-infinity' where id=new.id;
        end if;
        return new;
      end $$;
      create trigger expire_at_builder_intent before update of phase on golden_build_jobs
        for each row execute function expire_at_builder_intent();`);
    const response = await s.http(await s.token(s.people.admin), "golden/create", {
      name: "lease-lost-before-builder",
      org: s.people.org,
      repos: ["acme/web"],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    await runGoldenBuildJob(s.db, s.builds);
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
      state: "recovery_required",
      phase: "authorization",
    });
    expect(s.allocations()).toBe(0);
  } finally {
    try {
      await s.db.exec(`
        drop trigger if exists expire_at_builder_intent on golden_build_jobs;
        drop function if exists expire_at_builder_intent();
      `);
    } finally {
      await s.close();
    }
  }
});

test("a late builder identity remains recoverable after shutdown and a failed stop", async () => {
  const s = await fixture();
  const builderStarted = Promise.withResolvers<void>();
  const builderResponse = Promise.withResolvers<void>();
  const { provider } = s.boat;
  const create = provider.createGolden!;
  const stop = provider.stop;
  provider.createGolden = async (request) => {
    const builder = await create(request);
    builderStarted.resolve();
    await builderResponse.promise;
    return builder;
  };
  // oxlint-disable-next-line landmines-testing/no-test-doubles -- Simulate a transient stop refusal on the in-memory Boat provider without network I/O.
  provider.stop = async () => {
    throw new Error("stop unavailable");
  };
  const runner = createJobsRunner(
    createJobsStore(s.db),
    { golden_build: createGoldenBuildJob(s.builds) },
    () => {},
    () => () => {},
  );
  try {
    const response = await s.http(await s.token(s.people.admin), "golden/create", {
      name: "late-builder",
      org: s.people.org,
      repos: ["acme/web"],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
    await builderStarted.promise;
    runner.stopAdmission();
    builderResponse.resolve();
    await runner.drain();

    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({ state: "recovery_required" });
    provider.stop = stop;
    await s.db.query("update public.jobs set lease_until='-infinity' where id=$1", [job.jobId]);
    await runGoldenBuildJob(s.db, s.builds);
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({ state: "failed" });
    expect(s.allocations()).toBe(1);
    expect((await s.db.query("select 1 from golden_backend_slots")).rows).toEqual([]);
  } finally {
    runner.stopAdmission();
    builderResponse.resolve();
    await runner.drain();
    await s.close();
  }
});

test("a live receipt from the previous revision still prevents shared dispatch", async () => {
  const s = await fixture();
  try {
    const token = await s.token(s.people.admin);
    const response = await s.http(token, "golden/create", {
      name: "next-build",
      org: s.people.org,
      repos: ["acme/web"],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    const next = (await response.json()) as GoldenBuildStatus;
    const active = crypto.randomUUID();
    await s.db.query(
      `insert into public.golden_build_jobs
         (id, org_id, owner_id, name, visibility, idempotency_key, request_hash, payload_enc, provider,
          state, phase, fence, lease_until, deadline)
       values ($1,$2,$3,'active-build','org',$1::uuid::text,'digest','sealed'::bytea,'modal',
          'running','builder',$1,now()+interval '1 minute','infinity')`,
      [active, s.people.org, s.people.admin],
    );
    const store = createJobsStore(s.db);
    await s.db.query("update public.jobs set run_after='-infinity' where id=$1", [active]);
    expect((await store.claim("golden_build", crypto.randomUUID(), 30, 1))?.id).toBe(active);
    await s.db.query("update public.jobs set lease_until='-infinity',run_after='infinity' where id=$1", [active]);
    const now = Date.UTC(2026, 0, 1);
    const runner = createJobsRunner(
      store,
      { golden_build: createGoldenBuildJob(s.builds, () => now) },
      () => {},
      () => () => {},
    );
    expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
    await runner.drain();
    expect(await s.builds.status(s.people.admin, next.jobId)).toMatchObject({ state: "queued" });
    expect(s.allocations()).toBe(0);
    expect((await s.db.query("select state, run_after from public.jobs where id=$1", [next.jobId])).rows).toEqual([
      { state: "queued", run_after: new Date(now + 60_000) },
    ]);
  } finally {
    await s.close();
  }
});

test("REST admission and rebuild failure retain last-good config/pointer and release only the build reservation", async () => {
  const s = await fixture();
  const logs = spyOn(console, "error").mockImplementation(() => {});
  try {
    const token = await s.token(s.people.admin);
    const created = await s.http(token, "golden/create", {
      name: "retained",
      org: s.people.org,
      repos: ["acme/web"],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(created.status).toBe(202);
    const id = ((await created.json()) as GoldenBuildStatus).jobId;
    await dispatchGoldenBuild(s.db, s.builds);
    expect((await s.builds.status(s.people.admin, id)).state).toBe("succeeded");
    const before = (await s.db.query("select * from goldens where name='retained'")).rows[0];
    // Keep the CHECK enforced; neither store writes nor publication may need a repair trigger.
    await s.db.exec("alter table goldens disable trigger goldens_provider_guard");
    const master = await s.boat.provider.fork({
      from: (before as { provider_snapshot_id: string }).provider_snapshot_id,
      noEnv: true,
    });
    await createSqlGoldenStore(s.db).setSandbox((before as { id: string }).id, master.id);
    const retained = (await s.db.query("select * from goldens where name='retained'")).rows[0];
    expect(retained).toMatchObject({
      boat_sandbox_id: master.id,
      provider_sandbox_id: master.id,
      boat_snapshot_id: (before as { provider_snapshot_id: string }).provider_snapshot_id,
      provider_snapshot_id: (before as { provider_snapshot_id: string }).provider_snapshot_id,
    });
    await expect(
      s.db.query("update goldens set provider_sandbox_id='desynced' where id=$1", [(before as { id: string }).id]),
    ).rejects.toMatchObject({ code: "23514" });
    for (const failure of ["secret_scan", "pointer", "persist", "lease"]) {
      logs.mockClear();
      const phase = failure === "secret_scan" ? "secret_scan" : "persist";
      // Target only the secret scan: baseline install/verification also exec on the builder first.
      s.boat.setExecOutput({ exitCode: phase === "secret_scan" ? 97 : 0 }, (request) =>
        request.command.includes("ARMADA_SCAN_MATCH"),
      );
      if (failure === "pointer")
        await s.db.exec(`create function fail_snapshot_pointer() returns trigger language plpgsql as $$
        begin raise exception 'private-error-detail-not-for-logs' using errcode='23514'; end $$;
        create trigger fail_snapshot_pointer before update of provider_snapshot_id on goldens for each row execute function fail_snapshot_pointer();`);
      if (failure === "persist")
        await s.db.exec(`create function fail_job_success() returns trigger language plpgsql as $$
        begin if new.state='succeeded' then raise exception 'injected job commit failure'; end if; return new; end $$;
        create trigger fail_job_success before update on golden_build_jobs for each row execute function fail_job_success();`);
      if (failure === "lease")
        await s.db.exec(`create function expire_job_lease() returns trigger language plpgsql as $$
        begin update public.jobs set lease_until='-infinity' where kind='golden_build' and state='leased'; return new; end $$;
        create trigger expire_job_lease before update of config on goldens for each row execute function expire_job_lease();`);
      const admitted = await s.http(token, "golden/update", {
        name: "retained",
        org: s.people.org,
        idempotencyKey: crypto.randomUUID(),
        config: { repos: [{ url: "https://github.com/acme/web.git", branch: "changed" }], init: ["false"] },
      });
      expect(admitted.status).toBe(202);
      const job = (await admitted.json()) as GoldenBuildStatus;
      expect(
        (await s.db.query("select expected_snapshot_id,revision_known from golden_build_jobs where id=$1", [job.jobId]))
          .rows,
      ).toEqual([
        {
          expected_snapshot_id: (before as { provider_snapshot_id: string }).provider_snapshot_id,
          revision_known: true,
        },
      ]);
      await dispatchGoldenBuild(s.db, s.builds);
      expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
        state: "failed",
        phase,
        errorCode: "build_failed",
        result: null,
      });
      expect((await s.db.query("select * from goldens where name='retained'")).rows[0]).toEqual(retained);
      const diagnostics = logs.mock.calls.map(([line]) => JSON.parse(String(line)));
      const publication = diagnostics.filter((entry) => entry.event === "golden_persist_failed");
      if (failure === "pointer" || failure === "persist")
        expect(publication).toEqual([
          {
            event: "golden_persist_failed",
            buildId: job.jobId,
            step: failure === "pointer" ? "snapshot_pointer" : "job_complete",
            sqlState: failure === "pointer" ? "23514" : "P0001",
          },
        ]);
      expect(JSON.stringify(diagnostics)).not.toContain("private-error-detail-not-for-logs");
      expect(JSON.stringify(diagnostics)).not.toContain("injected job commit failure");
      expect((await s.db.query("select snapshot from golden_build_jobs where id=$1", [job.jobId])).rows).toEqual([
        { snapshot: null },
      ]);
      if (failure === "pointer")
        await s.db.exec("drop trigger fail_snapshot_pointer on goldens; drop function fail_snapshot_pointer();");
      expect((await s.db.query("select golden_id,build_id from golden_backend_slots")).rows).toEqual([
        { golden_id: (before as { id: string }).id, build_id: null },
      ]);
      expect((await s.builds.status(s.people.admin, job.jobId)).phase).toBe(phase);
      // The scanner owns its 600-second bound; helper verification may follow it.
      expect(
        s.boat.execs.find((request) => request.command.includes("cat-file --batch-all-objects"))?.timeoutSeconds,
      ).toBe(600);
      expect(s.deleted).not.toContain((before as { provider_snapshot_id: string }).provider_snapshot_id);
      expect((await s.db.query("select id from golden_snapshot_retirements")).rows).toEqual([]);
      if (failure === "persist")
        await s.db.exec("drop trigger fail_job_success on golden_build_jobs; drop function fail_job_success();");
    }
    await s.db.exec("drop trigger expire_job_lease on goldens; drop function expire_job_lease();");
    const response = await s.http(token, "golden/update", {
      name: "retained",
      org: s.people.org,
      idempotencyKey: crypto.randomUUID(),
      config: { repos: [{ url: "https://github.com/acme/web.git", branch: "published" }], init: [] },
    });
    expect(response.status).toBe(202);
    const publishedJob = (await response.json()) as GoldenBuildStatus;
    await dispatchGoldenBuild(s.db, s.builds);
    const published = await s.builds.status(s.people.admin, publishedJob.jobId);
    expect(published).toMatchObject({ state: "succeeded", phase: "complete", errorCode: null });
    expect(
      (
        await s.db.query(
          "select r.old_snapshot,r.new_snapshot,j.state as job_state from golden_snapshot_retirements r join golden_build_jobs j on j.id=$1 where r.golden_id=j.golden_id",
          [publishedJob.jobId],
        )
      ).rows,
    ).toEqual([
      {
        old_snapshot: (before as { provider_snapshot_id: string }).provider_snapshot_id,
        new_snapshot: published.result!.snapshot,
        job_state: "succeeded",
      },
    ]);
    expect(published.result!.snapshot).not.toBe((before as { provider_snapshot_id: string }).provider_snapshot_id);
    expect(
      (
        await s.db.query(
          "select boat_sandbox_id,provider_sandbox_id,boat_snapshot_id,provider_snapshot_id from goldens where name='retained'",
        )
      ).rows,
    ).toEqual([
      {
        boat_sandbox_id: null,
        provider_sandbox_id: null,
        boat_snapshot_id: published.result!.snapshot,
        provider_snapshot_id: published.result!.snapshot,
      },
    ]);
    await expect(
      s.db.query("update goldens set boat_snapshot_id='desynced' where id=$1", [(before as { id: string }).id]),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    logs.mockRestore();
    try {
      await s.db.exec(`
        drop trigger if exists fail_snapshot_pointer on goldens;
        drop trigger if exists fail_job_success on golden_build_jobs;
        drop trigger if exists expire_job_lease on goldens;
        drop function if exists fail_snapshot_pointer();
        drop function if exists fail_job_success();
        drop function if exists expire_job_lease();
        alter table goldens enable trigger goldens_provider_guard;
      `);
    } finally {
      await s.close();
    }
  }
});

test("authorization denials allocate no work; private status is owner-only; capacity stays reserved while queued", async () => {
  const s = await fixture();
  try {
    const member = await s.token(s.people.member);
    const owner = await s.token(s.people.owner);
    const admin = await s.token(s.people.admin);
    const body = { name: "private-build", org: s.people.org, repos: ["acme/web"], idempotencyKey: crypto.randomUUID() };
    expect((await s.http("", "golden/create", body)).status).toBe(401);
    expect((await s.http(member, "golden/create", body)).status).toBe(403);
    expect((await s.db.query("select 1 from golden_build_jobs")).rows).toEqual([]);
    expect(s.boat.keys).toEqual([]);
    const admitted = await s.http(owner, "golden/create", { ...body, private: true });
    const job = (await admitted.json()) as GoldenBuildStatus;
    expect(admitted.status).toBe(202);
    await s.db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [
      s.people.otherOrg,
      s.people.owner,
    ]);
    const otherScope = await s.token(s.people.owner, s.people.otherOrg);
    expect((await s.http(otherScope, "golden/build/status", { jobId: job.jobId })).status).toBe(404);
    expect((await s.http(admin, "golden/build/status", { jobId: job.jobId })).status).toBe(404);
    expect((await s.http(member, "golden/build/status", { jobId: job.jobId })).status).toBe(404);
    expect((await s.http(admin, "golden/create", { ...body, idempotencyKey: crypto.randomUUID() })).status).toBe(409);
    expect(s.allocations()).toBe(0);
    // Admission never grants continued execution rights after membership revocation.
    await s.db.query("delete from members where user_id=$1 and org_id=$2", [s.people.owner, s.people.org]);
    expect((await s.http(owner, "golden/build/status", { jobId: job.jobId })).status).toBe(404);
    await dispatchGoldenBuild(s.db, s.builds);
    expect(s.allocations()).toBe(0);
    expect((await s.db.query("select state from golden_build_jobs")).rows).toEqual([{ state: "failed" }]);
    expect((await s.db.query("select 1 from golden_backend_slots")).rows).toEqual([]);
  } finally {
    await s.close();
  }
});

test("expired execution fence cannot publish or replay; reconciliation stops a known builder and retains last good", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let worker: Promise<boolean> | undefined;
  const base: TestServer = await harness(
    {
      buildSsh: async () => {
        entered();
        await gate;
      },
    },
    await sharedDatabase(),
  );
  try {
    let allocations = 0;
    base.boat.provider.createGolden = async () => {
      allocations++;
      return base.boat.provider.fork({ from: "blank" });
    };
    await base.github.connect(base.people.admin, "admin", 103);
    const actor = { userId: base.people.admin, orgId: base.people.org, role: "admin" as const };
    const job = await base.builds.admit(
      base.boat.provider,
      actor,
      { name: "expired", visibility: "org", repos: ["acme/web"] },
      crypto.randomUUID(),
    );
    worker = dispatchGoldenBuild(base.db, base.builds);
    await started;
    await base.db.query("update public.jobs set lease_until='-infinity' where id=$1", [job.jobId]);
    await runGoldenBuildJob(base.db, base.builds);
    expect((await base.builds.status(base.people.admin, job.jobId)).state).toBe("failed");
    release();
    await worker;
    expect(allocations).toBe(1);
    expect((await base.db.query("select 1 from goldens where name='expired'")).rows).toEqual([]);
    expect((await base.db.query("select 1 from golden_backend_slots")).rows).toEqual([]);
  } finally {
    release();
    await worker;
    await base.close();
  }
});

test("queued rebuild rechecks current target visibility before credentials or builder side effects", async () => {
  const s = await fixture();
  try {
    const token = await s.token(s.people.owner);
    const target = (
      await s.db.query<{ id: string; provider_snapshot_id: string }>(
        "select id,provider_snapshot_id from goldens where name='mine'",
      )
    ).rows[0]!;
    await s.db.query(
      "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
      [s.people.org, s.people.owner, target.id],
    );
    const response = await s.http(token, "golden/update", {
      name: "mine",
      org: s.people.org,
      idempotencyKey: crypto.randomUUID(),
      config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] },
    });
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    const refreshedAtAdmission = [...s.github.refreshed];
    // Another authorized action shares the target, then the requester loses their admin role.
    await s.db.query("update members set role='admin' where org_id=$1 and user_id=$2", [s.people.org, s.people.owner]);
    await s.db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [s.people.owner]);
      await tx.query("select set_golden_visibility($1,'org')", [target.id]);
    });
    await s.db.query("update members set role='member' where org_id=$1 and user_id=$2", [s.people.org, s.people.owner]);
    await dispatchGoldenBuild(s.db, s.builds);
    expect(await s.builds.status(s.people.owner, job.jobId)).toMatchObject({
      state: "failed",
      phase: "authorization",
      errorCode: "build_failed",
    });
    expect(s.allocations()).toBe(0);
    expect(s.github.refreshed).toEqual(refreshedAtAdmission);
    expect(s.boat.execs).toEqual([]);
    expect((await s.db.query("select provider_snapshot_id from goldens where id=$1", [target.id])).rows).toEqual([
      { provider_snapshot_id: target.provider_snapshot_id },
    ]);
    expect((await s.db.query("select golden_id,build_id from golden_backend_slots")).rows).toEqual([
      { golden_id: target.id, build_id: null },
    ]);
  } finally {
    await s.close();
  }
});

test.each([false, true])(
  "billing refusal frees capacity only without retained resource evidence (keepSource=%s)",
  async (keepSource) => {
    const s = await fixture();
    try {
      s.boat.provider.createGolden = async () => {
        throw new ProviderError({
          provider: "boat",
          code: "payment_required",
          message: "unsafe upstream payload",
          ...(keepSource ? { details: { keepSource: true } } : {}),
          retryable: false,
        });
      };
      const token = await s.token(s.people.admin);
      const admitted = await s.http(token, "golden/create", {
        name: "billing-refused",
        org: s.people.org,
        repos: ["acme/web"],
        idempotencyKey: crypto.randomUUID(),
      });
      const job = (await admitted.json()) as GoldenBuildStatus;
      expect(admitted.status).toBe(202);
      await dispatchGoldenBuild(s.db, s.builds);
      const status = await s.http(token, "golden/build/status", { jobId: job.jobId });
      expect(await status.json()).toMatchObject({
        state: keepSource ? "recovery_required" : "failed",
        failureReason: keepSource ? expect.stringMatching(/^detail:/) : "provider_payment_required",
        result: null,
      });
      expect((await s.db.query("select 1 from golden_backend_slots")).rows).toHaveLength(keepSource ? 1 : 0);
      expect((await s.db.query("select 1 from goldens where name='billing-refused'")).rows).toEqual([]);
    } finally {
      await s.close();
    }
  },
);

test.each([
  { keepSource: false, status: 400 },
  { keepSource: true, status: 400 },
  { keepSource: false, status: undefined },
])(
  "snapshot refusal cleans up only confirmed non-mutating failures (%j)",
  async ({ keepSource, status: httpStatus }) => {
    const s = await fixture();
    const logs: string[] = [];
    const logging = spyOn(console, "error").mockImplementation((line) => logs.push(String(line)));
    try {
      s.boat.provider.snapshot = async ({ name }) => {
        // Independently enforce Boat's documented saved-name contract.
        expect(name).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
        throw new ProviderError({
          provider: "boat",
          code: "invalid_request",
          ...(httpStatus === undefined ? {} : { status: httpStatus }),
          message: "unsafe-secret-payload",
          providerCode: "unsafe-secret-payload",
          details: { ...(keepSource ? { keepSource: true } : {}), secret: "unsafe-secret-payload" },
          retryable: false,
        });
      };
      const token = await s.token(s.people.admin);
      const admitted = await s.http(token, "golden/create", {
        name: "snapshot-refused",
        org: s.people.org,
        repos: ["acme/web"],
        idempotencyKey: crypto.randomUUID(),
      });
      const job = (await admitted.json()) as GoldenBuildStatus;
      await dispatchGoldenBuild(s.db, s.builds);
      const response = await s.http(token, "golden/build/status", { jobId: job.jobId });
      const status = await response.json();
      expect(status).toMatchObject({
        state: keepSource ? "recovery_required" : "failed",
        phase: "snapshot",
        failureReason:
          keepSource || httpStatus !== 400 ? expect.stringMatching(/^detail:/) : "provider_snapshot_rejected",
        result: null,
      });
      expect(s.boat.stops).toHaveLength(1);
      expect((await s.db.query("select 1 from golden_backend_slots")).rows).toHaveLength(keepSource ? 1 : 0);
      expect((await s.db.query("select 1 from goldens where name='snapshot-refused'")).rows).toEqual([]);
      expect(logs.join(" ")).toContain('"detail":"request_rejected"');
      expect(JSON.stringify({ logs, status })).not.toContain("unsafe-secret-payload");
    } finally {
      logging.mockRestore();
      await s.close();
    }
  },
);

test("an accepted renamed save with missing provenance retains capacity for recovery", async () => {
  const s = await fixture();
  try {
    s.boat.provider.snapshot = async () => ({ name: "renamed-save", status: "saving" });
    // The provider accepted the save, but the remapped handle is not yet readable.
    s.boat.provider.getSnapshot = async () => {
      throw new ProviderError({
        provider: "boat",
        code: "not_found",
        status: 404,
        message: "not visible yet",
        retryable: false,
      });
    };
    const job = await s.builds.admit(
      s.boat.provider,
      {
        userId: s.people.admin,
        orgId: s.people.org,
        role: "admin",
      },
      { name: "renamed", visibility: "org", repos: ["acme/web"] },
      crypto.randomUUID(),
    );
    await dispatchGoldenBuild(s.db, s.builds);
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
      state: "recovery_required",
      phase: "snapshot",
      failureReason: expect.stringMatching(/^detail:/),
      result: null,
    });
    expect((await s.db.query("select 1 from golden_backend_slots")).rows).toHaveLength(1);
    expect((await s.db.query("select 1 from goldens where name='renamed'")).rows).toEqual([]);
    expect(s.deleted).toEqual([]);
  } finally {
    await s.close();
  }
});

test.each(["create", "rebuild", "builder-evidence", "builder-phase", "live-lease"])(
  "authorization lease recovery releases only provably unstarted work (%s)",
  async (mode) => {
    const s = await fixture();
    try {
      const token = await s.token(s.people.admin);
      const target = (await s.db.query<{ id: string }>("select id from goldens where name='shared'")).rows[0]!;
      if (mode === "rebuild")
        await s.db.query(
          "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
          [s.people.org, s.people.admin, target.id],
        );
      const before = (await s.db.query("select * from goldens order by id")).rows;
      const response = await s.http(token, mode === "rebuild" ? "golden/update" : "golden/create", {
        name: mode === "rebuild" ? "shared" : "authorization-expiry",
        org: s.people.org,
        repos: ["acme/web"],
        config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] },
        idempotencyKey: crypto.randomUUID(),
      });
      expect(response.status).toBe(202);
      const job = (await response.json()) as GoldenBuildStatus;
      await s.db.query(
        "update golden_build_jobs set state='running',phase=$2,fence=$3,lease_until=now()+$4::interval,deadline=now()+interval '1 hour',builder_id=$5 where id=$1",
        [
          job.jobId,
          mode === "builder-phase" ? "builder" : "authorization",
          crypto.randomUUID(),
          mode === "live-lease" ? "1 minute" : "-1 minute",
          mode === "builder-evidence" ? "retained" : null,
        ],
      );
      const slotsBefore = (await s.db.query("select * from golden_backend_slots")).rows;
      await runGoldenBuildJob(s.db, s.builds);
      const status = await s.builds.status(s.people.admin, job.jobId);
      const releasable = mode === "create" || mode === "rebuild";
      expect(status.state).toBe(releasable ? "failed" : mode === "live-lease" ? "running" : "recovery_required");
      if (releasable) {
        expect(status.phase).toBe("authorization");
        expect(status.failureReason).toContain("before any builder started");
        const slots = (await s.db.query("select golden_id,build_id from golden_backend_slots")).rows;
        expect(slots).toEqual(mode === "rebuild" ? [{ golden_id: target.id, build_id: null }] : []);
      } else expect((await s.db.query("select * from golden_backend_slots")).rows).toEqual(slotsBefore);
      expect(s.allocations()).toBe(0);
      expect(s.deleted).toEqual([]);
      expect((await s.db.query("select * from goldens order by id")).rows).toEqual(before);
    } finally {
      await s.close();
    }
  },
);

test("collector failure leaves a terminal build receipt with the failing step and exit code", async () => {
  const s = await fixture({
    buildSsh: async () => {
      throw new GoldenError("build_failed", "Remote command failed.", {
        safePhase: "output_collector",
        safeMessage: "Output collector failed (exit 96).",
      });
    },
  });
  try {
    const job = await s.builds.admit(
      s.boat.provider,
      { userId: s.people.admin, orgId: s.people.org, role: "admin" },
      { name: "collector-failure", visibility: "org", repos: ["acme/web"] },
      crypto.randomUUID(),
    );
    await runGoldenBuildJob(s.db, s.builds);
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
      state: "failed",
      phase: "checkout_baseline",
      failureReason: "detail:Output collector failed (exit 96).",
    });
  } finally {
    await s.close();
  }
});

test("a late SSH failure refines the reason after recovery closes the receipt", async () => {
  const sshStarted = Promise.withResolvers<void>();
  const sshResponse = Promise.withResolvers<void>();
  const s = await fixture({
    buildSsh: async () => {
      sshStarted.resolve();
      await sshResponse.promise;
      throw new GoldenError("build_failed", "Remote command failed.", {
        safePhase: "init",
        safeMessage: "Init command 2 exited 17.",
      });
    },
  });
  const runner = createJobsRunner(
    createJobsStore(s.db),
    { golden_build: createGoldenBuildJob(s.builds) },
    () => {},
    () => () => {},
  );
  try {
    const job = await s.builds.admit(
      s.boat.provider,
      { userId: s.people.admin, orgId: s.people.org, role: "admin" },
      { name: "late-ssh-failure", visibility: "org", repos: ["acme/web"] },
      crypto.randomUUID(),
    );
    expect(await runner.reconcileOne(new AbortController().signal)).toBe(true);
    await sshStarted.promise;
    runner.stopAdmission();
    await s.db.query("update public.jobs set lease_until='-infinity' where id=$1", [job.jobId]);
    await runGoldenBuildJob(s.db, s.builds);
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
      state: "failed",
      phase: "checkout_baseline",
      failureReason: expect.stringContaining("interrupted before recording an outcome"),
    });

    sshResponse.resolve();
    await runner.drain();
    expect(await s.builds.status(s.people.admin, job.jobId)).toMatchObject({
      state: "failed",
      phase: "checkout_baseline",
      failureReason: "detail:Init command 2 exited 17.",
    });
  } finally {
    runner.stopAdmission();
    sshResponse.resolve();
    await runner.drain();
    await s.close();
  }
});

test("scan location survives requested-directory mapping, durable status and public failure formatting", async () => {
  const s = await fixture();
  try {
    const object = "a".repeat(40),
      commit = "b".repeat(40);
    const exec = s.boat.provider.exec;
    s.boat.provider.exec = async (request) =>
      request.command.includes("cat-file --batch-all-objects")
        ? {
            detached: false,
            exitCode: 97,
            timedOut: false,
            truncated: false,
            stdout: `ARMADA_SCAN_LOCATION 1 git_object ${object} ${commit}\nARMADA_SCAN_MATCH git_object git_storage 1\n`,
            stderr: "",
          }
        : exec(request);
    const token = await s.token(s.people.admin);
    const response = await s.http(token, "golden/create", {
      name: "scan-location",
      org: s.people.org,
      repos: ["acme/web"],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    await dispatchGoldenBuild(s.db, s.builds);
    const statusResponse = await s.http(token, "golden/build/status", { jobId: job.jobId });
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()) as GoldenBuildStatus;
    expect(status).toMatchObject({ state: "failed", phase: "secret_scan" });
    const where = `repository web, git object ${object}, commit ${commit}`;
    expect(status.failureReason).toContain(where);
    expect(goldenBuildFailureText(status)).toContain(where);
    const stored = (
      await s.db.query<{ failure_reason: string | null }>("select failure_reason from golden_build_jobs where id=$1", [
        job.jobId,
      ])
    ).rows[0];
    expect(status.failureReason).toEqual(stored?.failure_reason);
  } finally {
    await s.close();
  }
});

// Token resolution in these fixtures must not leak audit records to stdout.
captureGitHubAuditLogs();

test("HTTP additive update keeps every stored repo and init command, supports durable retries, while --repo remains replacement", async () => {
  const repositoryFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({
        access_token: "fixture-admin-access",
        refresh_token: "fixture-next",
        expires_in: 28800,
        refresh_token_expires_in: 31536000,
      });
    if (url === "https://api.github.com/user") return Response.json({ id: 101, login: "admin", name: null });
    if (url.startsWith("https://api.github.com/user/installations")) return Response.json({ installations: [] });
    const match = /^https:\/\/api.github.com\/repos\/acme\/(repo[1-6])$/.exec(url);
    if (match)
      return Response.json({
        id: Number(match[1]!.slice(4)),
        name: match[1],
        owner: { login: "acme" },
        private: false,
        default_branch: "main",
      });
    throw new Error("Unexpected synthetic GitHub request");
  }) as typeof fetch;
  const s = await fixture({ repositoryFetch });
  try {
    const token = await s.token(s.people.admin);
    const target = (await s.db.query<{ id: string }>("select id from goldens where name='shared'")).rows[0]!;
    const original = {
      repos: Array.from({ length: 5 }, (_, index) => ({
        url: `https://github.com/acme/repo${index + 1}.git`,
        branch: `release/${index + 1}`,
        dir: `custom-${index + 1}`,
        ...(index === 0 ? { history: "shallow" as const } : {}),
      })),
      init: ["bun install", "make deps"],
    };
    await s.db.query("update goldens set config=$2::jsonb where id=$1", [target.id, JSON.stringify(original)]);
    await s.db.query(
      "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
      [s.people.org, s.people.admin, target.id],
    );
    const request = {
      name: "shared",
      org: s.people.org,
      provider: "boat",
      addRepos: ["https://github.com/acme/repo6.git@develop"],
      idempotencyKey: crypto.randomUUID(),
    };
    const response = await s.http(token, "golden/update-add-repos", request);
    expect(response.status).toBe(202);
    const job = (await response.json()) as GoldenBuildStatus;
    expect(((await (await s.http(token, "golden/update-add-repos", request)).json()) as GoldenBuildStatus).jobId).toBe(
      job.jobId,
    );
    await dispatchGoldenBuild(s.db, s.builds);
    expect((await s.builds.status(s.people.admin, job.jobId)).state).toBe("succeeded");
    const config = (
      await s.db.query<{ config: typeof original }>("select config from goldens where id=$1", [target.id])
    ).rows[0]!.config;
    expect(config).toEqual({
      repos: [...original.repos, { url: "https://github.com/acme/repo6.git", branch: "develop", dir: "repo6" }],
      init: original.init,
    });
    expect(((await (await s.http(token, "golden/update-add-repos", request)).json()) as GoldenBuildStatus).jobId).toBe(
      job.jobId,
    );
    const replacement = await s.http(token, "golden/update", {
      name: "shared",
      org: s.people.org,
      provider: "boat",
      config: { repos: [{ url: "https://github.com/acme/repo6.git" }], init: [] },
      idempotencyKey: crypto.randomUUID(),
    });
    expect(replacement.status).toBe(202);
    await dispatchGoldenBuild(s.db, s.builds);
    expect(
      (await s.db.query<{ config: unknown }>("select config from goldens where id=$1", [target.id])).rows[0]!.config,
    ).toEqual({ repos: [{ url: "https://github.com/acme/repo6.git", branch: "main", dir: "repo6" }], init: [] });
  } finally {
    await s.close();
  }
});

test.each(["ambiguous-provider", "mixed-config", "legacy-route"])(
  "additive admission refuses %s before allocating work",
  async (cause) => {
    const s = await fixture();
    try {
      const token = await s.token(s.people.admin);
      if (cause === "ambiguous-provider")
        await s.db.query(
          "insert into goldens(org_id,owner_id,name,visibility,provider,provider_snapshot_id,modal_workspace,modal_environment,modal_app_id,config) values($1,$2,'shared','org','modal','im-shared','ws','main','ap-shared',$3::jsonb)",
          [
            s.people.org,
            s.people.admin,
            JSON.stringify({ repos: [{ url: "https://github.com/acme/web.git" }], init: [] }),
          ],
        );
      const response = await s.http(token, cause === "legacy-route" ? "golden/update" : "golden/update-add-repos", {
        name: "shared",
        org: s.people.org,
        addRepos: ["https://github.com/acme/web.git"],
        idempotencyKey: crypto.randomUUID(),
        ...(cause === "mixed-config"
          ? { config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] } }
          : {}),
      });
      expect(response.status).toBe(cause === "ambiguous-provider" ? 409 : 400);
      expect(await response.json()).toMatchObject({
        error: {
          message: expect.stringContaining(
            cause === "ambiguous-provider"
              ? "--provider"
              : cause === "mixed-config"
                ? "--add-repo cannot replace"
                : "golden/update-add-repos",
          ),
        },
      });
      expect((await s.db.query("select id from golden_build_jobs")).rows).toEqual([]);
      expect(s.allocations()).toBe(0);
    } finally {
      await s.close();
    }
  },
);

test.each(["create", "rebuild"])(
  "owner cancellation clears an unstarted %s reservation without provider work",
  async (mode) => {
    const s = await fixture();
    try {
      const token = await s.token(s.people.admin);
      const target = (await s.db.query<{ id: string }>("select id from goldens where name='shared'")).rows[0]!;
      if (mode === "rebuild")
        await s.db.query(
          "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
          [s.people.org, s.people.admin, target.id],
        );
      const before = (await s.db.query("select * from goldens order by id")).rows;
      const response = await s.http(token, mode === "rebuild" ? "golden/update" : "golden/create", {
        name: mode === "rebuild" ? "shared" : "cancelled",
        org: s.people.org,
        repos: ["acme/web"],
        config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] },
        idempotencyKey: crypto.randomUUID(),
      });
      expect(response.status).toBe(202);
      const job = (await response.json()) as GoldenBuildStatus;
      const foreign = await s.token(s.people.owner);
      expect((await s.http(foreign, "golden/build/cancel", { jobId: job.jobId })).status).toBe(404);
      expect((await s.http(token, "golden/build/cancel", { jobId: job.jobId, org: s.people.otherOrg })).status).toBe(
        403,
      );
      await s.db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [
        s.people.otherOrg,
        s.people.admin,
      ]);
      const otherScope = await s.token(s.people.admin, s.people.otherOrg);
      expect((await s.http(otherScope, "golden/build/cancel", { jobId: job.jobId })).status).toBe(404);
      expect((await s.builds.status(s.people.admin, job.jobId)).state).toBe("queued");
      const cancelled = await s.http(token, "golden/build/cancel", { jobId: job.jobId, org: s.people.org });
      expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toMatchObject({
        state: "failed",
        phase: "queued",
        failureReason: expect.stringContaining("cancelled by its owner"),
      });
      expect((await s.http(token, "golden/build/cancel", { jobId: job.jobId })).status).toBe(200);
      expect(await dispatchGoldenBuild(s.db, s.builds)).toBe(false);
      expect(s.allocations()).toBe(0);
      expect(s.deleted).toEqual([]);
      expect((await s.db.query("select * from goldens order by id")).rows).toEqual(before);
      const slots = (await s.db.query("select golden_id,build_id from golden_backend_slots")).rows;
      expect(slots).toEqual(mode === "rebuild" ? [{ golden_id: target.id, build_id: null }] : []);
    } finally {
      await s.close();
    }
  },
);

test.each(["running", "queued-builder"])(
  "cancellation refuses %s evidence without releasing capacity",
  async (state) => {
    const s = await fixture();
    try {
      const token = await s.token(s.people.admin);
      const response = await s.http(token, "golden/create", {
        name: "retain",
        org: s.people.org,
        repos: ["acme/web"],
        idempotencyKey: crypto.randomUUID(),
      });
      const job = (await response.json()) as GoldenBuildStatus;
      if (state === "running")
        await s.db.query(
          "update golden_build_jobs set state='running',phase='authorization',fence=$2,lease_until=now()+interval '1 minute',deadline=now()+interval '1 hour' where id=$1",
          [job.jobId, crypto.randomUUID()],
        );
      else await s.db.query("update golden_build_jobs set builder_id='retained' where id=$1", [job.jobId]);
      const before = (await s.db.query("select * from golden_backend_slots")).rows;
      const result = await s.http(token, "golden/build/cancel", { jobId: job.jobId });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("cannot safely release") },
      });
      expect((await s.db.query("select * from golden_backend_slots")).rows).toEqual(before);
      expect(s.allocations()).toBe(0);
      expect(s.deleted).toEqual([]);
    } finally {
      await s.close();
    }
  },
);

test.each(["create", "rebuild", "execution-evidence"])(
  "expired queued %s admission releases only provably unstarted reservations",
  async (mode) => {
    const s = await fixture();
    try {
      const token = await s.token(s.people.admin);
      const target = (await s.db.query<{ id: string }>("select id from goldens where name='shared'")).rows[0]!;
      if (mode === "rebuild")
        await s.db.query(
          "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
          [s.people.org, s.people.admin, target.id],
        );
      const response = await s.http(token, mode === "rebuild" ? "golden/update" : "golden/create", {
        name: mode === "rebuild" ? "shared" : "expired",
        org: s.people.org,
        repos: ["acme/web"],
        config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] },
        idempotencyKey: crypto.randomUUID(),
      });
      expect(response.status).toBe(202);
      const job = (await response.json()) as GoldenBuildStatus;
      const originalSlots = (
        await s.db.query<{ golden_id: string | null; build_id: string | null }>(
          "select golden_id,build_id from golden_backend_slots",
        )
      ).rows;
      await s.db.query("update golden_build_jobs set created_at=now()-interval '61 minutes' where id=$1", [job.jobId]);
      if (mode === "execution-evidence")
        await s.db.query("update golden_build_jobs set builder_id='retained-builder' where id=$1", [job.jobId]);
      expect(await dispatchGoldenBuild(s.db, s.builds)).toBe(true);
      const status = await s.builds.status(s.people.admin, job.jobId);
      expect(status).toMatchObject({
        state: mode === "execution-evidence" ? "recovery_required" : "failed",
        phase: "queued",
      });
      expect(status.failureReason).toContain(
        mode === "execution-evidence" ? "execution evidence" : "no builder was started",
      );
      expect(s.allocations()).toBe(0);
      const slots = (
        await s.db.query<{ golden_id: string | null; build_id: string | null }>(
          "select golden_id,build_id from golden_backend_slots",
        )
      ).rows;
      if (mode === "rebuild") expect(slots).toEqual([{ golden_id: target.id, build_id: null }]);
      else if (mode === "execution-evidence") expect(slots).toEqual(originalSlots);
      else expect(slots).toEqual([]);
    } finally {
      await s.close();
    }
  },
);

test.each(["org", "private"])(
  "active build lookup finds a visible %s rebuild without its key and preserves all state",
  async (visibility) => {
    const s = await fixture();
    try {
      const user = visibility === "org" ? s.people.admin : s.people.owner;
      const name = visibility === "org" ? "shared" : "mine";
      const token = await s.token(user);
      const golden = (await s.db.query<{ id: string }>("select id from goldens where name=$1", [name])).rows[0]!;
      await s.db.query(
        "insert into golden_backend_slots(provider,backend_id,max_goldens,org_id,owner_id,golden_id) values('boat','test-boat-account',1,$1,$2,$3)",
        [s.people.org, user, golden.id],
      );
      const response = await s.http(token, "golden/update", {
        name,
        org: s.people.org,
        provider: "boat",
        config: { repos: [{ url: "https://github.com/acme/web.git" }], init: [] },
        idempotencyKey: crypto.randomUUID(),
      });
      expect(response.status).toBe(202);
      const job = (await response.json()) as GoldenBuildStatus;
      const before = (await s.db.query("select id,state,phase,fence,reservation_id,updated_at from golden_build_jobs"))
        .rows;
      const slots = (await s.db.query("select * from golden_backend_slots")).rows;
      for (const state of ["queued", "running", "recovery_required"] as const) {
        if (state !== "queued")
          await s.db.query(
            "update golden_build_jobs set state=$2,fence=$3,lease_until=now()+interval '1 minute',deadline=now()+interval '1 hour',error_code=$4 where id=$1",
            [job.jobId, state, crypto.randomUUID(), state === "recovery_required" ? "build_failed" : null],
          );
        const expected = await s.builds.status(user, job.jobId);
        const found = await s.http(token, "golden/build/find", { name, org: s.people.org, provider: "boat" });
        expect(found.status).toBe(200);
        expect(await found.json()).toEqual({ build: expected });
      }
      // Lookup is read-only: the only state differences above are the explicit fixture transitions.
      expect(s.allocations()).toBe(0);
      expect((await s.db.query("select * from golden_backend_slots")).rows).toEqual(slots);
      expect((await s.db.query("select updated_at from golden_build_jobs where id=$1", [job.jobId])).rows).toEqual([
        { updated_at: (before[0] as { updated_at: unknown }).updated_at },
      ]);
      const other = await s.token(visibility === "org" ? s.people.owner : s.people.admin);
      const otherResult = await s.http(other, "golden/build/find", { name, org: s.people.org, provider: "boat" });
      expect(otherResult.status).toBe(visibility === "org" ? 200 : 404);
      if (visibility === "private") {
        await s.db.query("update members set role='admin' where org_id=$1 and user_id=$2", [s.people.org, user]);
        await s.db.transaction(async (tx) => {
          await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
          await tx.query("select set_golden_visibility($1,'org')", [golden.id]);
        });
        const hiddenJob = await s.http(other, "golden/build/find", { name, org: s.people.org, provider: "boat" });
        expect(hiddenJob.status).toBe(200);
        expect(await hiddenJob.json()).toEqual({ build: null });
      }
      await s.db.query("insert into members(org_id,user_id,role) values($1,$2,'member') on conflict do nothing", [
        s.people.otherOrg,
        user,
      ]);
      const outside = await s.token(user, s.people.otherOrg);
      expect((await s.http(outside, "golden/build/find", { name, org: s.people.org, provider: "boat" })).status).toBe(
        403,
      );
      await s.db.query("update golden_build_jobs set state='failed',error_code='build_failed' where id=$1", [
        job.jobId,
      ]);
      const none = await s.http(token, "golden/build/find", { name, org: s.people.org, provider: "boat" });
      expect(await none.json()).toEqual({ build: null }); // Slot still held: null is not an all-clear.
      expect((await s.db.query("select * from golden_backend_slots")).rows).toEqual(slots);
    } finally {
      await s.close();
    }
  },
);

test("trigger admissions follow new REST builds and approved retirement only", async () => {
  const s = await fixture({ observed: true });
  s.boat.provider.managementIdentity = async () => ({ scope: "org", ownerId: s.people.org });
  const get = s.boat.provider.getSnapshot;
  s.boat.provider.getSnapshot = async (name) => ({ ...(await get(name)), artifactId: "disk-" + name });
  try {
    const token = await s.token(s.people.admin);
    const lines: string[] = [];
    const post = (route: string, body: object) =>
      observeRequest(
        () => s.http(token, "golden/" + route, body),
        (line) => lines.push(line),
      );
    const expected = [];
    const base = { name: "observed", org: s.people.org };
    for (const [route, input] of [
      ["create", { repos: ["acme/web"] }],
      ["update", { config: { repos: [{ url: "https://github.com/acme/web.git", branch: "next" }], init: [] } }],
    ] as const) {
      const body = { ...base, ...input, idempotencyKey: crypto.randomUUID() };
      const response = await post(route, body);
      expect(response.status).toBe(202);
      const job = (await response.json()) as GoldenBuildStatus;
      expected.push({
        event: "job_admitted",
        requestId: response.headers.get("x-request-id"),
        operationId: job.jobId,
        generation: null,
      });
      expect(await (await post(route, body)).json()).toEqual(job);
      await dispatchGoldenBuild(s.db, s.builds);
      expect((await s.builds.status(s.people.admin, job.jobId)).state).toBe("succeeded");
    }
    // Simulate a historical publication without an outbox entry.
    await s.db.exec("delete from jobs where kind='snapshot_retirement'; truncate golden_snapshot_retirements");
    const { id } = (await s.db.query<{ id: string }>("select id from goldens where name='observed'")).rows[0]!;
    const dry = await post("retirement/dry-run", { id, org: s.people.org });
    const report = (await dry.json()) as { results: { outcome: string; receipt: string }[] };
    expect(report.results[0]).toMatchObject({ outcome: "eligible" });
    const approval = { id, org: s.people.org, receipts: [report.results[0]!.receipt] };
    const approved = await post("retirement/reconcile", approval);
    expect(approved.status).toBe(200);
    expect((await post("retirement/reconcile", approval)).status).toBe(200);
    const rows = (await s.db.query<{ id: string }>("select id from jobs where kind='snapshot_retirement'")).rows;
    expect(rows).toHaveLength(1);
    expected.push({
      event: "job_admitted",
      requestId: approved.headers.get("x-request-id"),
      operationId: rows[0]!.id,
      generation: null,
    });
    expect(lines.map((line) => JSON.parse(line)).filter((e) => e.event === "job_admitted")).toEqual(expected);
  } finally {
    await s.close();
  }
});

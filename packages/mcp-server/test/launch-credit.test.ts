import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@armada/agent-runtime";
import { sha256Hex } from "@armada/auth";
import { HARNESSES } from "@armada/core";
import { modalLaunchReceipt } from "@armada/core/contract";
import { createSqlVaultStore, resolveBoatKey, type Sql } from "@armada/core/server";
import type { ModalMachineOptions } from "@armada/provider-modal";
import { createAccountTurnQueue } from "../src/account-turn-queue.ts";
import { createSqlData } from "../src/data.ts";
import { createLaunchJob } from "../src/jobs/launch.ts";
import {
  boatLaunchPayload,
  createModalLaunchCleanupJob,
  createModalLaunchJob,
  modalLaunchTicketGuard,
  runModalLaunch,
} from "../src/jobs/modal-launch.ts";
import { createJobsRunner, type JobKind } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { launchRoute } from "../src/launch-control.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createLaunchCleanupJob, createLaunchResolver } from "../src/machine-binding.ts";
import { createRuntimeEnrolments, RuntimeEnrolmentDenied } from "../src/runtime-enrolment.ts";
import { runtimeConfigurationWithVariables } from "../src/runtime-readable-variables.ts";
import {
  approveLaunchCredit,
  creditKinds,
  expectBorrowRefusal,
  seedCreditAccount,
  snapshotUsage,
} from "./launch-credit.fixture.ts";
import { modalAdmissionFixture } from "./modal-admission.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, fakeBoat, ENCRYPTION_KEY as key } from "./support.ts";

const database = rowOnlyDatabase();
const manifest = {
  protocol: 1,
  platform: "linux",
  libc: "glibc",
  architecture: "x64",
  runtime: { sha256: "a".repeat(64), bytes: 1 },
  harnesses: { claude: { files: [{ path: "bin/claude" }] } },
};
const unexpected = () => {
  throw Error("Unexpected operation");
};

async function setup(provider: "modal" | "boat", scenario: string, kind: keyof typeof creditKinds = "claude_oauth") {
  const {
    db,
    people: { org, owner, member },
  } = await database();
  const sql = bunLikeSql(db);
  const userId = scenario === "direct" ? owner : member;
  const actor = { orgId: org, userId, role: "member" as const };
  const store = createSqlVaultStore(sql);
  const binding = { workspace: "workspace", environment: "main", appId: "ap-test" };
  const account =
    kind !== "claude_oauth"
      ? { id: await seedCreditAccount(sql, key, owner, kind), version: 2 }
      : (
          await db.query<{ id: string; version: number }>(
            "select id,version from credentials where owner_id=$1 and kind='claude_oauth'",
            [scenario === "org" ? org : owner],
          )
        ).rows[0]!;
  if (provider === "modal")
    await db.query(
      `insert into goldens(org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,provider_snapshot_id,config)
    values($1,$2,'credit','private','modal','workspace','main','ap-test','image',$3)`,
      [org, userId, { repos: [{ url: "https://github.com/example/web", dir: "web", branch: "main" }], init: [] }],
    );
  let metadataRequests = 0;
  const admitModalLaunch = await modalAdmissionFixture(
    sql,
    key,
    store,
    provider === "modal" ? { orgId: org, userId, visibility: "private", binding } : undefined,
    provider === "modal"
      ? { ...fakeBoat().provider, id: "modal", harnesses: HARNESSES }
      : { ...fakeBoat().provider, managementIdentity: async () => ({ scope: "org", ownerId: org }) },
    scenario === "approved"
      ? launchCredentials(store, key, undefined, undefined, {
          store,
          app: null,
          fetch: (async () => {
            metadataRequests++;
            if (metadataRequests === 1) throw Error("metadata outage");
            return Response.json({ private: false });
          }) as unknown as typeof fetch,
        })
      : undefined,
  );
  const input = {
    org,
    harness: creditKinds[kind],
    credentialId: account.id,
    prompt: "Reply once",
    ...(kind === "zai" ? { model: "glm-5" } : {}),
  };
  const caller = { via: "service" as const, userId, orgs: [{ orgId: org, role: actor.role }] };
  const request = {
    ...input,
    ...(provider === "modal" ? { provider, golden: "credit" } : { provider, golden: "shared" }),
    idempotencyKey: crypto.randomUUID(),
  };
  const data = createSqlData(sql);
  const launch = (force = false, credentialId = account.id) =>
    launchRoute({ data, providerFor: unexpected, store, encryptionKey: key, admitModalLaunch }, caller, {
      ...request,
      credentialId,
      force,
    });
  return {
    db,
    sql,
    org,
    owner,
    userId,
    actor,
    store,
    binding,
    account,
    caller,
    launch,
    request,
    metadataRequests: () => metadataRequests,
    context: { caller, data: data(caller), admitModalLaunch },
  };
}

const borrowedCases = [
  ["modal", "claude_oauth"],
  ["modal", "codex_auth"],
  ["modal", "zai"],
  ["modal", "antigravity"],
  ["boat", "claude_oauth"],
  ["boat", "codex_auth"],
  ["boat", "zai"],
] as const;
test.each(borrowedCases)("approved borrowed %s %s launch refuses before admission", async (provider, kind) => {
  const { sql, org, owner, userId, account, launch, context, request, metadataRequests } = await setup(
    provider,
    "approved",
    kind,
  );
  const revoke = await approveLaunchCredit(sql, org, owner, userId, account.id, account.version);
  await expectBorrowRefusal(sql, () => launch(true), context, request);
  expect(metadataRequests()).toBe(0);
  await revoke();
  await expect(launch(true)).rejects.toMatchObject({ code: "missing_credential" });
  const own = await seedCreditAccount(sql, key, userId, kind);
  await expect(launch(false, own)).rejects.toMatchObject({ code: "no_credentials" });
  expect(metadataRequests()).toBe(1);
  const accepted = await launch(false, own);
  expect(accepted).toMatchObject({ sandbox: { status: "starting" } });
  expect(await launch(false, own)).toEqual(accepted);
  expect(metadataRequests()).toBe(2);
});

async function admit(provider: "modal" | "boat", scenario: string) {
  const f = await setup(provider, scenario === "direct" || sharing.includes(scenario) ? "direct" : "org");
  const { db, userId, account } = f;
  if (sharing.includes(scenario))
    await db.query("update members set role='admin' where org_id=$1 and user_id=$2", [f.org, userId]);
  const response = await f.launch();
  const id = modalLaunchReceipt.parse(response).sandbox.id;
  const { rows } = await db.query(
    `select s.owner_id,s.credential_id,s.credential_version,j.state
    from sandboxes s join jobs j on s.id=j.sandbox_id where s.id=$1 and j.kind='launch'`,
    [id],
  );
  const expected = { owner_id: userId, credential_id: account.id, credential_version: account.version };
  expect(rows).toEqual([{ ...expected, state: "queued" }]);
  return { ...f, id };
}
const noop = () => {};
async function run(jobs: ReturnType<typeof createJobsStore>, handlers: Record<string, JobKind>) {
  const runner = createJobsRunner(jobs, handlers, noop, () => noop);
  await runner.reconcileOne(new AbortController().signal);
  await runner.drain();
}
function traceTransactions(
  sql: Sql,
  observe: (tx: Sql, statement: string, params: unknown[], rows: unknown[]) => Promise<void>,
) {
  return {
    ...sql,
    transaction: (work) =>
      sql.transaction!((tx) =>
        work({
          async query<T>(statement: string, params: unknown[] = []) {
            const result = await tx.query<T>(statement, params);
            await observe(tx, statement, params, result.rows);
            return result;
          },
        }),
      ),
  } satisfies Sql;
}

function exchange(sql: Sql, ticket: string, protocol = String(PROTOCOL_VERSION)) {
  return createRuntimeEnrolments(sql, key).route(
    new Request("https://armada.invalid/api/runtime/enrol", {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}`, "x-armada-runtime-protocol": protocol },
    }),
  );
}

// WARNING: PGlite has one connection. Replay the conflict only for the row actually locked by queue admission.
async function queueContender(
  sql: Sql,
  caller: Awaited<ReturnType<typeof setup>>["caller"],
  id: string,
  account: string,
  afterMembership?: (tx: Sql) => Promise<void>,
) {
  const other = crypto.randomUUID();
  await sql.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,runtime_transport,credential_id,credential_version)
     select $2,golden_id,org_id,owner_id,provider,'other',harness,'ready',runtime_transport,credential_id,credential_version
     from sandboxes where id=$1`,
    [id, other],
  );
  const locks: string[] = [];
  const queue = createAccountTurnQueue(
    traceTransactions(sql, async (_, q, params, rows) => {
      if (!rows.length) return;
      if (q.includes("for share of m")) locks.push("member");
      if (q.includes("from public.credentials") && q.includes("for update") && params[0] === account)
        locks.push("account");
      if (q.includes("from public.sandboxes s") && q.includes("for update") && params[0] === other) locks.push("other");
    }),
    key,
  );
  expect(await queue.accept(caller, { id: other, prompt: "Queue another turn" })).toMatchObject({ status: "queued" });
  expect(locks).toEqual(["member", "account", "other"]);

  const order: string[] = [];
  let held = true;
  const observed = traceTransactions(sql, async (tx, q, params, rows) => {
    if (!rows.length) return;
    if (q.includes("for share of m")) {
      order.push("member");
      await afterMembership?.(tx);
    }

    if (q.includes("as ticket_expiry")) order.push("ticket");
    if (held && q.includes("for share of c")) {
      if (q.includes("for share of c nowait")) throw Object.assign(Error("account busy"), { code: "55P03" });
      if (params.includes(account)) {
        const budget = await tx.query<{ value: string }>("select current_setting('lock_timeout') as value");
        if (q.includes("from locked_account) is not null") && q.includes("then '750ms'"))
          order.push(`account restored ${budget.rows[0]?.value}`);
        held = false;
      }
    }
    if (q.includes("for update of s")) order.push("sandbox");
    if (q.includes("set epoch=epoch+1")) order.push("consume");
  });
  return { observed, order };
}

const sharing = ["share before exchange", "share after membership"];
const successes = ["direct", "org"];
const denied = ["legacy", "version", "membership"];
const interrupted = ["after create"];
test.each([...successes, ...sharing, ...denied, ...interrupted, "at exchange"])(
  "ordinary Modal launch credit %s",
  async (scenario) => {
    const {
      db,
      sql,
      org,
      owner,
      userId,
      actor,
      caller,
      store,
      binding,
      account,
      id,
      launch: replay,
    } = await admit("modal", scenario);
    await db.query(
      `insert into modal_server_apps(org_id,authority,authority_scope,authority_owner_id,app_name,app_id,environment)
    values($1,'owner','user',$2,'test','ap-test','main')`,
      [org, userId],
    );
    const management = (
      await db.query<{ id: string; version: number }>(
        `insert into credentials(scope,owner_id,kind,value_enc)
    values('user',$1,'modal',decode('00','hex')) returning id,version`,
        [userId],
      )
    ).rows[0]!;
    const invalidate = () => db.query("update credentials set value_enc=decode('00','hex') where id=$1", [account.id]);
    let prior: { id: string; version: number } | undefined;
    if (scenario === "legacy") {
      const lender = await db.query<{ id: string; version: number }>(
        "select id,version from credentials where owner_id=$1 and kind='claude_oauth'",
        [owner],
      );
      const borrowed = lender.rows[0]!;
      prior = borrowed;
      await db.query("update sandboxes set credential_id=$1,credential_version=$2 where id=$3", [
        borrowed.id,
        borrowed.version,
        id,
      ]);
      await approveLaunchCredit(sql, org, owner, userId, borrowed.id, borrowed.version);
      expect(await replay()).toMatchObject({ sandbox: { id, status: "starting" } });
    }
    if (scenario === "version") await invalidate();
    if (scenario === "membership") await db.query("delete from members where org_id=$1 and user_id=$2", [org, userId]);
    const effects: string[] = [];
    const share = async (tx: Sql) => {
      const result = await tx.query("select public.share_model_account($1,$2,$3) as id", [userId, account.id, org]);
      expect(result.rows).toEqual([{ id: account.id }]);
      effects.push("share");
    };
    const contention =
      successes.includes(scenario) || sharing.includes(scenario)
        ? await queueContender(sql, caller, id, account.id, scenario === "share after membership" ? share : undefined)
        : undefined;
    const statuses: number[] = [];
    const enrolments = createRuntimeEnrolments(sql, key);
    let tags: Record<string, string> = {};
    const machine = {
      sandboxId: "physical",
      getTags: async () => tags,
      poll: async () => (effects.includes("terminate") ? 0 : null),
      async terminate() {
        effects.push("terminate");
      },
      async exec(args: string[]) {
        if (args[0] === "bash") return { wait: async () => 0 };
        let ticket: string;
        const capture = args.includes("/opt/armada/runtime-bun/bun");
        const baseline = { version: 1, physicalId: "physical", generation: 1, admissionState: "pending" };
        const namespace = { pid: "pid", mount: "mount" };
        const processes = [{ pid: 1, start: "1" }];
        const writeText = async (value: string) => {
          if (!capture) ticket = JSON.parse(value).enrolmentToken;
        };
        return {
          stdin: { writeText, close: noop },
          stdout: { readText: async () => JSON.stringify({ ...baseline, namespace, processes }) },
          async wait() {
            if (capture) return 0;
            effects.push("bootstrap");
            if (scenario === "at exchange") await invalidate();
            if (contention) {
              if (scenario === "share before exchange") await share(sql);
              const response = await exchange(contention.observed, ticket);
              statuses.push(response!.status);
              if (response!.ok) {
                effects.push("enrolled");
                if (sharing.includes(scenario)) statuses.push((await exchange(sql, ticket))!.status);
              }
              return 0;
            }
            await enrolments.enrol(ticket).then(
              () => effects.push("enrolled"),
              (error) => {
                if (!(error instanceof RuntimeEnrolmentDenied)) throw error;
                effects.push("denied");
              },
            );

            return 0;
          },
        };
      },
    };
    const client = {
      apps: { fromName: async () => ({ appId: binding.appId }) },
      images: { fromId: async () => ({ imageId: "im-snapshot" }) },
      sandboxes: {
        fromName: async () => machine,
        fromId: async () => machine,
        async experimentalCreate(_app: unknown, _image: unknown, options: { tags: Record<string, string> }) {
          effects.push("create");
          tags = options.tags;
          if (scenario === "after create") await invalidate();

          return machine;
        },
      },
    } as unknown as ModalMachineOptions["client"];
    const credentials = launchCredentials(store, key);
    const open = async () => ({
      client,
      resolveRuntimeTicket: unexpected,
      appName: "test",
      binding,
      deploymentId: "deployment",
      modalCredential: async () => management,
      close() {},
    });
    const modal = createModalLaunchJob(sql, key, open, async (sandbox) => {
      const resolved = await credentials.resolve(actor, sandbox.harness, account.id, account.version);
      const input = { actor, sandbox, credentials: resolved, manifest, architecture: "x64" as const };
      const plan = await runtimeConfigurationWithVariables(sql, input, "modal", "modal_runtime_empty_v1");
      return { ...plan, ownerId: userId, serverUrl: "https://armada.invalid", ...modalLaunchTicketGuard(sandbox) };
    });
    const jobs = createJobsStore(sql, key);
    if (scenario === "direct") {
      const worker = crypto.randomUUID();
      const first = (await jobs.claim("launch", worker, 30, 1))!;
      const retry = { status: "retry" as const, after: new Date(0), unattempted: true as const, outcome: "retry" };
      expect(await jobs.complete(first, worker, retry)).toBe(true);
    }
    const launch = createLaunchJob(createLaunchResolver(sql, jobs, { modal: { ordinary: modal.run } }));
    await run(jobs, { launch });
    const { rows } = await db.query(
      "select kind,state from jobs where sandbox_id=$1 and kind in ('launch','delete') order by kind",
      [id],
    );
    if (scenario === "legacy") {
      const jobState = async () =>
        (await db.query("select id,kind,state from jobs where sandbox_id=$1 order by id", [id])).rows;
      const before = await jobState();
      expect(await replay()).toMatchObject({ sandbox: { id, status: "failed" } });
      expect(await jobState()).toEqual(before);
      expect(await snapshotUsage(sql, prior!.id, prior!.version, 25)).toEqual([{ used: 0 }]);
      const cleanup = createModalLaunchCleanupJob(sql, open);
      await run(jobs, { delete: createLaunchCleanupJob(sql, jobs, { modal: cleanup.run }, cleanup) });
      expect(
        (await db.query("select status,stopped_at is not null as exited from sandboxes where id=$1", [id])).rows,
      ).toEqual([{ status: "failed", exited: true }]);
      expect(await snapshotUsage(sql, prior!.id, prior!.version, 30)).toEqual([{ used: 0 }]);
    }
    if (contention) {
      expect(statuses).toEqual(sharing.includes(scenario) ? [200, 401] : [200]);
      expect(contention.order).toEqual(["member", "account restored 0", "sandbox", "ticket", "consume"]);
      expect(
        (
          await sql.query(
            "select epoch::text, enrolment_hash is null and runtime_hash is not null as consumed from runtime_enrolments where sandbox_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([{ epoch: "1", consumed: true }]);
      expect(effects).toEqual(["create", "bootstrap", ...(sharing.includes(scenario) ? ["share"] : []), "enrolled"]);
      expect(rows).toEqual([{ kind: "launch", state: "done" }]);
    } else if (scenario === "at exchange") expect(effects).toEqual(["create", "bootstrap", "denied"]);
    else expect(effects).toEqual(interrupted.includes(scenario) ? ["create"] : []);
    if (interrupted.includes(scenario)) {
      expect(rows).toEqual([
        { kind: "delete", state: "queued" },
        { kind: "launch", state: "failed" },
      ]);
      const cleanup = createModalLaunchCleanupJob(sql, open);
      await run(jobs, { delete: createLaunchCleanupJob(sql, jobs, { modal: cleanup.run }, cleanup) });
      expect(effects).toEqual(["create", "terminate"]);
    }
  },
);

test.each(successes)("Boat %s checks management authority through enrolment", async (scenario) => {
  const { sql, store, id, userId, org, caller } = await admit("boat", scenario);
  const sandbox = (await createSqlData(sql)(caller).sandboxes.get(id))!;
  const management = await resolveBoatKey(store, key, { userId, orgId: org, visibility: "org" });
  const boat = await sha256Hex(JSON.stringify([management.scope, management.key]));
  const jobs = createJobsStore(sql, key);
  const effects: string[] = [];
  const ordinary: JobKind["run"] = (job, ctx) =>
    runModalLaunch(
      sql,
      key,
      job,
      ctx,
      () => ({
        boat,
        bindingRef: job.id,
        allocation: boatLaunchPayload.parse(job.payload).allocation,
        canUseModalCredential: async () => true,
        prepareRuntimeTicket: async () => ({
          ownerId: userId,
          configuration: { grant: { expiresAt: 1 } },
          serverUrl: "https://armada.invalid",
          artifact: manifest.runtime,
          cacheDir: "/fixture",
          ...modalLaunchTicketGuard(sandbox),
        }),
        machine: (ticket, authorize) => ({
          async create() {
            await authorize();
            effects.push("create");
            return { sandboxId: id, generation: 1, machineId: "physical" };
          },
          async bootstrap(request) {
            await authorize();
            const issued = await ticket(request, Date.now() + 3600000);
            effects.push("bootstrap");
            await createRuntimeEnrolments(sql, key).enrol(issued!.enrolmentToken);
            effects.push("enrolled");
          },
          observe: unexpected,
          stop: unexpected,
          delete: unexpected,
          resume: unexpected,
        }),
      }),
      "boat",
    );
  const launch = createLaunchJob(createLaunchResolver(sql, jobs, { boat: { ordinary } }));
  await run(jobs, { launch });
  expect(effects).toEqual(["create", "bootstrap", "enrolled"]);
});

test.each([
  "rotation",
  "replacement account",
  "physical identity",
  "ticket replacement",
  "ticket expiry",
  "account expiry",
])("ordinary exchange refuses %s after planning", async (cut) => {
  const { sql, id, userId, account } = await admit("modal", "org");
  if (cut === "physical identity") await createJobsStore(sql, key).claim("launch", crypto.randomUUID(), 30, 1);
  const { enrolmentToken } = await createRuntimeEnrolments(sql, key).issue({
    sandboxId: id,
    ownerId: userId,
    configuration: {},
  });
  let changed = false;
  const observed = traceTransactions(sql, async (tx, q, _, rows) => {
    if (changed || !rows.length) return;
    if (cut === "rotation" && q.includes("for share of m")) {
      await tx.query("update credentials set value_enc=decode('00','hex') where id=$1 returning id", [account.id]);
    } else if (cut === "account expiry" && q.includes("as ticket_expiry")) {
      await tx.query("update credentials set expires_at='-infinity' where id=$1", [account.id]);
    } else if (q.includes("for share of c")) {
      if (cut === "replacement account") {
        const replacement = await seedCreditAccount(tx, key, userId, "claude_oauth");
        await tx.query("update sandboxes set credential_id=$2,credential_version=2 where id=$1", [id, replacement]);
      } else if (cut === "physical identity") {
        await tx.query(
          `update jobs set outcome=coalesce(outcome,'{}'::jsonb)||'{"modal_machine":{"entry":{"operation":"create","phase":"allocated","machineId":"replacement"}}}'::jsonb where sandbox_id=$1 and kind='launch'`,
          [id],
        );
        await tx.query("update sandboxes set provider_sandbox_id='replacement' where id=$1", [id]);
      } else if (cut === "ticket replacement") {
        await tx.query("update runtime_enrolments set enrolment_hash=repeat('b',64) where sandbox_id=$1", [id]);
      } else if (cut === "ticket expiry") {
        await tx.query("update runtime_enrolments set enrolment_expires_at='-infinity' where sandbox_id=$1", [id]);
      } else return;
    } else return;
    changed = true;
  });
  expect((await exchange(observed, enrolmentToken))?.status).toBe(401);
  expect(changed).toBe(true);
  expect(
    (
      await sql.query(
        `select s.status,r.epoch::text,r.runtime_hash from sandboxes s
      join runtime_enrolments r on r.sandbox_id=s.id where s.id=$1`,
        [id],
      )
    ).rows,
  ).toEqual([{ status: "starting", epoch: "0", runtime_hash: null }]);
});

test("unsupported ordinary exchange leaves the account unlocked and ticket unspent", async () => {
  const { sql, id, userId } = await admit("modal", "direct");
  const { enrolmentToken } = await createRuntimeEnrolments(sql, key).issue({
    sandboxId: id,
    ownerId: userId,
    configuration: {},
  });
  const locks: string[] = [];
  const observed = traceTransactions(sql, async (_, q) => {
    if (q.includes("for share of c")) locks.push("account");
  });
  expect((await exchange(observed, enrolmentToken, "0"))?.status).toBe(409);
  expect(locks).toBeEmpty();
  expect((await exchange(sql, enrolmentToken))?.status).toBe(200);
});

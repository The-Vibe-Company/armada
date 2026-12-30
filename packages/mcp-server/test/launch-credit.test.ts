import { expect, test } from "bun:test";
import { sha256Hex } from "@armada/auth";
import { HARNESSES } from "@armada/core";
import { modalLaunchReceipt } from "@armada/core/contract";
import { createSqlVaultStore, resolveBoatKey } from "@armada/core/server";
import type { ModalMachineOptions } from "@armada/provider-modal";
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
import { approveLaunchCredit } from "./launch-credit.fixture.ts";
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

async function admit(provider: "modal" | "boat", scenario: string) {
  const {
    db,
    people: { org, owner, member },
  } = await database();
  const sql = bunLikeSql(db);
  const userId = scenario === "direct" ? owner : member;
  const actor = { orgId: org, userId, role: "member" as const };
  const store = createSqlVaultStore(sql);
  const binding = { workspace: "workspace", environment: "main", appId: "ap-test" };
  const account = (
    await db.query<{ id: string; version: number }>(
      "select id,version from credentials where owner_id=$1 and kind='claude_oauth'",
      [scenario === "org" ? org : owner],
    )
  ).rows[0]!;
  const offset = scenario === "approved" ? 2000 : 0;
  const credit =
    userId === owner || scenario === "org"
      ? undefined
      : await approveLaunchCredit(sql, org, owner, userId, account.id, account.version, offset);
  const replace = scenario.startsWith("replaced") ? await credit!.pending() : undefined;
  if (provider === "modal")
    await db.query(
      `insert into goldens(org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,provider_snapshot_id,config)
    values($1,$2,'credit','private','modal','workspace','main','ap-test','image',$3)`,
      [org, userId, { repos: [{ url: "https://github.com/example/web", dir: "web", branch: "main" }], init: [] }],
    );
  const admitModalLaunch = await modalAdmissionFixture(
    sql,
    key,
    store,
    provider === "modal" ? { orgId: org, userId, visibility: "private", binding } : undefined,
    provider === "modal"
      ? { ...fakeBoat().provider, id: "modal", harnesses: HARNESSES }
      : { ...fakeBoat().provider, managementIdentity: async () => ({ scope: "org", ownerId: org }) },
  );
  const input = { org, harness: "claude" as const, credentialId: account.id, prompt: "Reply once" };
  const caller = { via: "service" as const, userId, orgs: [{ orgId: org, role: actor.role }] };
  const response = await launchRoute(
    { data: createSqlData(sql), providerFor: unexpected, store, encryptionKey: key, admitModalLaunch },
    caller,
    provider === "modal" ? { ...input, provider, golden: "credit" } : { ...input, provider, golden: "shared" },
  );
  const id = modalLaunchReceipt.parse(response).sandbox.id;
  const { rows } = await db.query(
    `select s.owner_id,s.credential_id,s.credential_version,j.state,j.outcome->>'credit_request_id' as grant_id
    from sandboxes s join jobs j on s.id=j.sandbox_id where s.id=$1 and j.kind='launch'`,
    [id],
  );
  const expected = { owner_id: userId, credential_id: account.id, credential_version: account.version };
  expect(rows).toEqual([{ ...expected, state: "queued", grant_id: credit?.grant ?? null }]);
  return { db, sql, org, owner, userId, actor, store, binding, account, credit, id, replace, caller };
}
const noop = () => {};
async function run(jobs: ReturnType<typeof createJobsStore>, handlers: Record<string, JobKind>) {
  const runner = createJobsRunner(jobs, handlers, noop, () => noop);
  await runner.reconcileOne(new AbortController().signal);
  await runner.drain();
}
const successes = ["approved", "direct", "org", "after enrolment"];
const denied = ["expired", "revoked", "spent", "replaced", "legacy", "cap", "version", "lender", "borrower"];
const interrupted = ["after create", "replaced after create"];
test.each([...successes, ...denied, ...interrupted, "at exchange"])(
  "ordinary Modal launch credit %s",
  async (scenario) => {
    const { db, sql, org, owner, userId, actor, store, binding, account, credit, id, replace } = await admit(
      "modal",
      scenario,
    );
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
    if (scenario === "legacy")
      await db.query("update jobs set outcome=null where sandbox_id=$1 and kind='launch'", [id]);
    if (scenario === "expired") await credit!.expire();
    if (scenario === "spent")
      await db.query("update account_credit_requests set used_percent=granted_percent where id=$1", [credit!.grant]);
    if (scenario === "revoked") await credit!.revoke();
    if (scenario === "cap") await credit!.cap();
    if (scenario === "replaced") await replace!();
    if (scenario === "version")
      await db.query("update credentials set value_enc=decode('00','hex') where id=$1", [account.id]);
    if (scenario === "lender" || scenario === "borrower")
      await db.query("delete from members where org_id=$1 and user_id=$2", [
        org,
        scenario === "lender" ? owner : userId,
      ]);
    const effects: string[] = [];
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
            if (scenario === "at exchange") await credit!.revoke();
            await enrolments.enrol(ticket).then(
              () => effects.push("enrolled"),
              (error) => {
                if (!(error instanceof RuntimeEnrolmentDenied)) throw error;
                effects.push("denied");
              },
            );
            if (scenario === "after enrolment") await credit!.revoke();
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
          if (scenario === "after create") await credit!.cap();
          if (scenario === "replaced after create") await replace!();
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
    if (scenario === "approved") {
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
    if (successes.includes(scenario)) {
      expect(effects).toEqual(["create", "bootstrap", "enrolled"]);
      expect(rows).toEqual([{ kind: "launch", state: "done" }]);
    } else if (scenario === "at exchange") expect(effects).toEqual(["create", "bootstrap", "denied"]);
    else expect(effects).toEqual(interrupted.includes(scenario) ? ["create"] : []);
    if (interrupted.includes(scenario)) {
      expect(rows).toEqual([
        { kind: "delete", state: "queued" },
        { kind: "launch", state: "failed" },
      ]);
      const archived = await db.query(
        "select outcome#>>'{evidence,credit_request_id}' as pin from jobs where sandbox_id=$1 and kind='launch'",
        [id],
      );
      expect(archived.rows).toEqual([{ pin: credit!.grant }]);
      const cleanup = createModalLaunchCleanupJob(sql, open);
      await run(jobs, { delete: createLaunchCleanupJob(sql, jobs, { modal: cleanup.run }, cleanup) });
      expect(effects).toEqual(["create", "terminate"]);
    }
  },
);

test("ordinary Boat launch credit retains separate management authority through exchange", async () => {
  const { sql, store, id, userId, org, caller } = await admit("boat", "approved");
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

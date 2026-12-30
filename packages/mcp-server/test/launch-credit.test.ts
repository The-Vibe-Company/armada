import { expect, test } from "bun:test";
import { HARNESSES } from "@armada/core";
import { modalLaunchReceipt } from "@armada/core/contract";
import { createSqlVaultStore } from "@armada/core/server";
import type { ModalMachineOptions } from "@armada/provider-modal";
import { createSqlData } from "../src/data.ts";
import { createLaunchJob } from "../src/jobs/launch.ts";
import { createModalLaunchJob, modalLaunchTicketGuard } from "../src/jobs/modal-launch.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { launchRoute } from "../src/launch-control.ts";
import { launchCredentials } from "../src/launch-credentials.ts";
import { createLaunchResolver } from "../src/machine-binding.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { runtimeConfigurationWithVariables } from "../src/runtime-readable-variables.ts";
import { approveLaunchCredit } from "./launch-credit.fixture.ts";
import { useMigratedDatabase } from "./migrated-database.ts";
import { modalAdmissionFixture } from "./modal-admission.fixture.ts";
import { bunLikeSql, fakeBoat, ENCRYPTION_KEY as key, seedDatabase } from "./support.ts";

const database = useMigratedDatabase();
const manifest = {
  protocol: 1,
  platform: "linux",
  libc: "glibc",
  architecture: "x64",
  runtime: { sha256: "a".repeat(64), bytes: 1 },
  harnesses: { claude: { files: [{ path: "bin/claude" }] } },
};
const unexpected = async () => {
  throw Error("Unexpected operation");
};

test.each([
  "approved",
  "direct",
  "org",
  "expired",
  "revoked",
  "spent",
  "cap",
  "version",
  "lender",
  "borrower",
  "after create",
  "at exchange",
  "after enrolment",
])("ordinary Modal launch credit %s", async (scenario) => {
  const db = database();
  const sql = bunLikeSql(db);
  const {
    people: { org, owner, member },
  } = await seedDatabase(db);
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
  const credit =
    scenario === "direct" || scenario === "org"
      ? undefined
      : await approveLaunchCredit(sql, org, owner, userId, account.id, account.version);
  await db.query(
    `insert into goldens(org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,provider_snapshot_id,config)
    values($1,$2,'credit','private','modal','workspace','main','ap-test','image',$3)`,
    [org, userId, { repos: [{ url: "https://github.com/example/web", dir: "web", branch: "main" }], init: [] }],
  );
  const admitModalLaunch = await modalAdmissionFixture(
    sql,
    key,
    store,
    { orgId: org, userId, visibility: "private", binding },
    { ...fakeBoat().provider, id: "modal", harnesses: HARNESSES },
  );
  const response = await launchRoute(
    { data: createSqlData(sql), providerFor: unexpected, store, encryptionKey: key, admitModalLaunch },
    { via: "service", userId, orgs: [{ orgId: org, role: "member" }] },
    { org, provider: "modal", golden: "credit", harness: "claude", credentialId: account.id, prompt: "Reply once" },
  );
  const id = modalLaunchReceipt.parse(response).sandbox.id;
  expect(
    (
      await db.query(
        `select s.owner_id,s.credential_id,s.credential_version,j.state from sandboxes s join jobs j on s.id=j.sandbox_id where s.id=$1 and j.kind='launch'`,
        [id],
      )
    ).rows,
  ).toEqual([{ owner_id: userId, credential_id: account.id, credential_version: account.version, state: "queued" }]);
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
  if (scenario === "expired")
    await db.query("update account_credit_requests set expires_at=now() where id=$1", [credit!.grant]);
  if (scenario === "spent")
    await db.query("update account_credit_requests set used_percent=granted_percent where id=$1", [credit!.grant]);
  if (scenario === "revoked") await credit!.revoke();
  if (scenario === "cap") await credit!.cap();
  if (scenario === "version") await db.query("update credentials set version=version+1 where id=$1", [account.id]);
  if (scenario === "lender" || scenario === "borrower")
    await db.query("delete from members where org_id=$1 and user_id=$2", [org, scenario === "lender" ? owner : userId]);
  const effects: string[] = [];
  const enrolments = createRuntimeEnrolments(sql, key);
  let tags: Record<string, string> = {};
  const machine = {
    sandboxId: "physical",
    getTags: async () => tags,
    poll: async () => null,
    async exec(args: string[]) {
      if (args[0] === "bash") return { wait: async () => 0 };
      if (args.includes("/opt/armada/runtime-bun/bun")) {
        let target: { physicalId: string; generation: number };
        return {
          stdin: {
            async writeText(value: string) {
              target = JSON.parse(value);
            },
            async close() {},
          },
          stdout: {
            readText: async () =>
              JSON.stringify({
                version: 1,
                physicalId: target.physicalId,
                generation: target.generation,
                namespace: { pid: "pid", mount: "mount" },
                processes: [{ pid: 1, start: "1" }],
                admissionState: "pending",
              }),
          },
          wait: async () => 0,
        };
      }
      effects.push("bootstrap");
      let ticket: string;
      return {
        stdin: {
          async writeText(value: string) {
            ticket = JSON.parse(value).enrolmentToken;
          },
          async close() {},
        },
        async wait() {
          if (scenario === "at exchange") await credit!.revoke();
          await enrolments.enrol(ticket);
          effects.push("enrolled");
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
        return machine;
      },
    },
  } as unknown as ModalMachineOptions["client"];
  const credentials = launchCredentials(store, key);
  const modal = createModalLaunchJob(
    sql,
    key,
    async () => ({
      client,
      appName: "test",
      binding,
      deploymentId: "deployment",
      modalCredential: async () => management,
      close() {},
    }),
    async (sandbox) => ({
      ...(await runtimeConfigurationWithVariables(
        sql,
        {
          actor,
          sandbox,
          credentials: await credentials.resolve(actor, sandbox.harness, account.id, account.version),
          manifest,
          architecture: "x64",
        },
        "modal",
        "modal_runtime_empty_v1",
      )),
      ownerId: userId,
      serverUrl: "https://armada.invalid",
      ...modalLaunchTicketGuard(sandbox),
    }),
  );
  const jobs = createJobsStore(sql, key);
  const worker = crypto.randomUUID();
  const job = (await jobs.claim("launch", worker, 30, 1))!;
  expect(job.sandbox_id).toBe(id);
  const launch = createLaunchJob(createLaunchResolver(sql, jobs, { modal: { ordinary: modal.run } }));
  const result = await launch.run(job, {
    signal: new AbortController().signal,
    canDispatch: async (tx) => (await jobs.inspect(job, worker, tx)) === "dispatch",
    handoffGeneration: unexpected,
  });
  await jobs.complete(job, worker, result);
  const success = ["approved", "direct", "org", "after enrolment"].includes(scenario);
  expect(effects).toEqual(
    success
      ? ["create", "bootstrap", "enrolled"]
      : scenario === "after create"
        ? ["create"]
        : scenario === "at exchange"
          ? ["create", "bootstrap"]
          : [],
  );
  if (success) expect(result.status).toBe("done");
});

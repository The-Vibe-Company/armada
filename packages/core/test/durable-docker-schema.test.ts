import { beforeEach, expect, test } from "bun:test";
import { migratedDatabase } from "./support/database.ts";

const database = migratedDatabase();
const org = crypto.randomUUID();
const owner = crypto.randomUUID();
const issuer = crypto.randomUUID();
const host = crypto.randomUUID();
const installation = crypto.randomUUID();
const template = crypto.randomUUID();
const actor = crypto.randomUUID();
const sandbox = crypto.randomUUID();

beforeEach(async () => {
  const db = database();
  await db.query("insert into auth.users(id) values ($1),($2)", [owner, issuer]);
  await db.query("insert into orgs(id,name) values ($1,'Docker actors')", [org]);
  await db.query("insert into members(org_id,user_id,role) values ($1,$2,'admin'),($1,$3,'member')", [
    org,
    owner,
    issuer,
  ]);
  await db.exec("set role service_role");
  await db.query(
    `insert into docker_hosts(id,org_id,owner_id,installation_id,hash,registration_expires_at)
     values ($1,$2,$3,$4,repeat('a',64),now())`,
    [host, org, issuer, installation],
  );
  await db.query(
    "insert into launch_templates(id,org_id,owner_id,scope,name,current_revision) values ($1,$2,$3,'org','Actor',2)",
    [template, org, owner],
  );
  await db.query(
    `insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
     select $1,n,jsonb_build_object('provider','docker','hostId',$2::uuid,'goldenId',null),repeat('a',64),$3
     from generate_series(1,2) n`,
    [template, host, owner],
  );
});

function insertAgent(
  overrides: {
    provider?: string;
    templateId?: string | null;
    revision?: number | null;
    goldenId?: string;
    hostId?: string | null;
    installationId?: string | null;
  } = {},
) {
  const fields = {
    provider: "docker",
    templateId: template,
    revision: 1,
    hostId: host,
    installationId: installation,
    ...overrides,
  };
  return database().query(
    `insert into durable_agents(id,org_id,owner_id,external_ref,volume_name,entrypoint,actor_token_hash,
       provider,template_id,template_revision,golden_id,docker_host_id,docker_installation_id)
     values ($1,$2,$3,'worker','worker-state','["run"]',repeat('a',64),$4,$5,$6,$7,$8,$9)
     returning docker_host_id,docker_installation_id,docker_volume_initialized`,
    [
      actor,
      org,
      owner,
      fields.provider,
      fields.templateId,
      fields.revision,
      fields.goldenId ?? null,
      fields.hostId,
      fields.installationId,
    ],
  );
}

test("host support defaults to false and requires an explicit service update", async () => {
  const db = database();
  expect((await db.query("select supports_durable_volume from docker_hosts")).rows).toEqual([
    { supports_durable_volume: false },
  ]);
  await expect(db.query("update docker_hosts set supports_durable_volume=null")).rejects.toMatchObject({
    code: "23502",
    column: "supports_durable_volume",
  });
  expect((await db.query("update docker_hosts set supports_durable_volume=true")).affectedRows).toBe(1);
});

test("Docker requires both pins, a positive template revision and no golden", async () => {
  for (const invalid of [
    { hostId: null },
    { installationId: null },
    { templateId: null },
    { revision: null },
    { revision: 0 },
    { goldenId: crypto.randomUUID() },
  ]) {
    await expect(insertAgent(invalid)).rejects.toMatchObject({
      code: "23514",
      constraint: "durable_agents_provider_check",
    });
  }
});

test("Modal agents keep their golden without Docker state", async () => {
  const goldenId = crypto.randomUUID();
  await database().query(
    `insert into goldens(id,org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id)
     values ($1,$2,$3,'Actor image','private','modal','workspace','environment','app')`,
    [goldenId, org, owner],
  );
  const modal = { provider: "modal", goldenId, hostId: null, installationId: null, templateId: null, revision: null };
  for (const pin of [{ hostId: host }, { installationId: installation }]) {
    await expect(insertAgent({ ...modal, ...pin })).rejects.toMatchObject({ code: "23514" });
  }
  expect((await insertAgent(modal)).rows).toEqual([
    { docker_host_id: null, docker_installation_id: null, docker_volume_initialized: false },
  ]);
  await expect(database().query("update durable_agents set docker_volume_initialized=true")).rejects.toMatchObject({
    code: "23514",
  });
});

test("the actor must pin the installation and the revision of its own organization's Docker host", async () => {
  const db = database();
  await expect(insertAgent({ installationId: crypto.randomUUID() })).rejects.toMatchObject({ code: "23514" });
  await expect(insertAgent({ revision: 3 })).rejects.toMatchObject({ code: "23514" });
  const otherOrg = crypto.randomUUID();
  await db.query("insert into orgs(id,name) values ($1,'Other org')", [otherOrg]);
  await db.query("update docker_hosts set org_id=$1", [otherOrg]);
  await expect(insertAgent()).rejects.toMatchObject({ code: "23503", constraint: "durable_agents_docker_host_fk" });
});

test("the pinned revision cannot substitute a golden or a different provider", async () => {
  await database().query(
    `insert into launch_template_revisions(template_id,revision,definition,digest,created_by) values
      ($1,3,jsonb_build_object('provider','modal','hostId',$2::uuid),repeat('c',64),$3),
      ($1,4,jsonb_build_object('provider','docker','hostId',$2::uuid,'goldenId',gen_random_uuid()),repeat('d',64),$3)`,
    [template, host, owner],
  );
  for (const revision of [3, 4]) {
    await expect(insertAgent({ revision })).rejects.toMatchObject({ code: "23514" });
  }
});

test("same-host revision changes preserve the pins and cannot re-enable first-time volume creation", async () => {
  const db = database();
  const pins = { docker_host_id: host, docker_installation_id: installation };
  expect((await insertAgent()).rows).toEqual([{ ...pins, docker_volume_initialized: false }]);
  await db.query("update durable_agents set docker_volume_initialized=true");
  const moved = await db.query(
    "update durable_agents set template_revision=2 returning docker_host_id,docker_installation_id,docker_volume_initialized",
  );
  expect(moved.rows).toEqual([{ ...pins, docker_volume_initialized: true }]);
  await expect(db.query("update durable_agents set docker_volume_initialized=null")).rejects.toMatchObject({
    code: "23502",
    column: "docker_volume_initialized",
  });
  await expect(db.query("update durable_agents set docker_volume_initialized=false")).rejects.toMatchObject({
    code: "23514",
  });
});

test("even service writes cannot rebind the Docker identity or move to a revision on a different host", async () => {
  const db = database();
  await insertAgent();
  const otherHost = crypto.randomUUID();
  const otherInstallation = crypto.randomUUID();
  await db.query(
    `insert into docker_hosts(id,org_id,owner_id,installation_id,hash,registration_expires_at)
     values ($1,$2,$3,$4,repeat('b',64),now())`,
    [otherHost, org, issuer, otherInstallation],
  );
  await db.query(
    `insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
     values ($1,3,jsonb_build_object('provider','docker','hostId',$3::uuid),repeat('b',64),$2)`,
    [template, owner, otherHost],
  );
  await expect(
    db.query("update durable_agents set docker_host_id=$1,docker_installation_id=$2,template_revision=3", [
      otherHost,
      otherInstallation,
    ]),
  ).rejects.toMatchObject({ code: "23514" });
  for (const change of [
    "docker_installation_id=gen_random_uuid()",
    "provider='modal',docker_host_id=null,docker_installation_id=null",
    "owner_id=(select user_id from members where role='member')",
    "id=gen_random_uuid()",
    "volume_name='other-state'",
    "template_revision=3",
  ]) {
    await expect(db.query(`update durable_agents set ${change}`)).rejects.toMatchObject({ code: "23514" });
  }
});

test("a replacement installation blocks revision changes but the original pins survive archival", async () => {
  const db = database();
  await insertAgent();
  await db.query("update docker_hosts set installation_id=gen_random_uuid()");
  await expect(db.query("update durable_agents set template_revision=2")).rejects.toMatchObject({ code: "23514" });
  await db.query("update launch_templates set status='deleted'");
  const archived = await db.query(
    "update durable_agents set status='archived',generation=generation+1 returning docker_host_id,docker_installation_id",
  );
  expect(archived.rows).toEqual([{ docker_host_id: host, docker_installation_id: installation }]);
});

test("an authenticated owner retains metadata access but cannot read or change service-only state", async () => {
  const db = database();
  await insertAgent();
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [owner]);
  await db.exec("set role authenticated");
  const edited = await db.query("update durable_agents set external_ref='renamed' where id=$1 returning provider", [
    actor,
  ]);
  expect(edited.rows).toEqual([{ provider: "docker" }]);
  for (const [table, column] of [
    ["durable_agents", "docker_host_id"],
    ["durable_agents", "docker_installation_id"],
    ["durable_agents", "docker_volume_initialized"],
    ["docker_hosts", "supports_durable_volume"],
  ] as const) {
    await expect(db.query(`select ${column} from ${table}`)).rejects.toMatchObject({ code: "42501" });
    await expect(db.query(`update ${table} set ${column}=default`)).rejects.toMatchObject({ code: "42501" });
  }
});

function insertSandbox() {
  const generation = crypto.randomUUID();
  return database().query(
    `insert into sandboxes(id,org_id,owner_id,provider,provider_sandbox_id,harness,status,visibility,access_owner_id,
       docker_host_id,docker_installation_id,docker_generation,docker_image,expires_at,application_secret_tainted,
       credential_id,credential_version,model,reasoning_effort)
     values ($1,$2,$3,'docker',$4,'codex','starting','private',$3,$5,$6,$7,'sha256:'||repeat('c',64),
       now()+interval '1 hour',true,null,null,null,null)
     returning visibility,access_owner_id,application_secret_tainted,credential_id,credential_version,model,reasoning_effort,
       runtime_transport,golden_id`,
    [sandbox, org, owner, `armada-${installation}-${host}-${sandbox}-${generation}`, host, installation, generation],
  );
}

test("service admission accepts a private, secret-tainted Docker sandbox without a native model account", async () => {
  expect((await insertSandbox()).rows).toEqual([
    {
      visibility: "private",
      access_owner_id: owner,
      application_secret_tainted: true,
      credential_id: null,
      credential_version: null,
      model: null,
      reasoning_effort: null,
      runtime_transport: null,
      golden_id: null,
    },
  ]);
  await expect(database().query("update sandboxes set application_secret_tainted=false")).rejects.toThrow(
    /taint is irreversible/,
  );
});

test("durable volume deletion uses the same sandbox, owner and epoch binding as delete after detachment", async () => {
  const db = database();
  await insertAgent();
  await insertSandbox();
  await db.query("update durable_agents set generation=1,active_sandbox_id=$1", [sandbox]);
  await db.query("update durable_agents set active_sandbox_id=null,status='archived'");
  const jobs = await db.query(
    `insert into docker_host_jobs(request_id,host_id,input_enc,bound_sandbox_id,bound_actor_id,bound_actor_epoch,bound_operation)
     select gen_random_uuid(),a.docker_host_id,$1,d.sandbox_id,a.owner_id,0,op
     from durable_agents a join durable_agent_sandboxes d on d.actor_id=a.id and d.org_id=a.org_id
     cross join unnest(array['delete','deleteDurableVolume']) op
     where a.id=$2 returning bound_sandbox_id,bound_actor_id,bound_operation`,
    [new Uint8Array(29), actor],
  );
  expect(jobs.rows).toHaveLength(2);
  for (const operation of ["delete", "deleteDurableVolume"]) {
    expect(jobs.rows).toContainEqual({ bound_sandbox_id: sandbox, bound_actor_id: owner, bound_operation: operation });
    for (const invalid of [
      "bound_sandbox_id=null",
      "bound_actor_id=null",
      "bound_actor_epoch=null",
      "bound_actor_epoch=-1",
      "snapshot_id=gen_random_uuid()",
      "bound_operation='unknown'",
    ]) {
      await expect(
        db.query(`update docker_host_jobs set ${invalid} where bound_operation=$1`, [operation]),
      ).rejects.toMatchObject({ code: "23514", constraint: "docker_host_jobs_bound_check" });
    }
  }
  await expect(
    db.query(`update docker_host_jobs set outcome='completed',completed_at=now(),result_machine_id=repeat('a',64)
              where bound_operation='deleteDurableVolume'`),
  ).rejects.toMatchObject({ code: "23514", constraint: "docker_host_jobs_result_machine_id_check" });
});

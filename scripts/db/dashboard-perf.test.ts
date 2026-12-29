import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Transaction } from "@electric-sql/pglite";
import { closeableFixture } from "../../packages/mcp-server/test/closeable.fixture.ts";
import { applyMigrations, openDatabase } from "./apply.ts";

const database = closeableFixture(openDatabase);
const org = "10000000-0000-0000-0000-000000000001";
const otherOrg = "10000000-0000-0000-0000-000000000002";
const owner = "20000000-0000-0000-0000-000000000001";
const member = "20000000-0000-0000-0000-000000000002";
const admin = "20000000-0000-0000-0000-000000000003";
const formerMember = "20000000-0000-0000-0000-000000000004";
const pending = "30000000-0000-0000-0000-000000000001";
const ready = "30000000-0000-0000-0000-000000000002";
const deleted = "30000000-0000-0000-0000-000000000003";
const managed = "30000000-0000-0000-0000-000000000004";
const crossOrg = "30000000-0000-0000-0000-000000000005";

beforeAll(async () => {
  await database.setup();
  const db = database.get();
  await applyMigrations(db);
  await db.exec(`
    insert into auth.users(id) values ('${owner}'),('${member}'),('${admin}'),('${formerMember}');
    insert into public.orgs(id,name) values ('${org}','First'),('${otherOrg}','Other');
    insert into public.members(org_id,user_id,role) values
      ('${org}','${owner}','member'),('${org}','${member}','member'),('${org}','${admin}','admin'),
      ('${otherOrg}','${owner}','member'),('${otherOrg}','${formerMember}','member');
    insert into public.goldens(id,org_id,name,boat_snapshot_id,visibility,owner_id)
      select id,id,'Fixture',id::text,'org','${owner}' from public.orgs;
    insert into public.sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,
      status,visibility,created_at,deleted_at,task_prompt_id,task_outcome)
    select id,'boat',id::text,org_id,org_id,owner_id,'codex',status,visibility,created_at,deleted_at,
      'initial','{"state":"ready"}'
    from (values
      ('${pending}'::uuid,'${org}'::uuid,'${owner}'::uuid,'ready'::public.sandbox_status,
        'private'::public.visibility,'2026-11-21'::timestamptz,null::timestamptz),
      ('${ready}','${org}','${member}','ready','org','2026-11-21',null),
      ('${deleted}','${org}','${owner}','deleted','org','2026-11-20','2026-11-22'),
      ('${managed}','${org}','${owner}','ready','private','2026-11-22',null),
      ('${crossOrg}','${otherOrg}','${owner}','ready','org','2026-11-23',null)
    ) fixtures(id,org_id,owner_id,status,visibility,created_at,deleted_at);
    insert into public.orchestrators(org_id,owner_id,sandbox_id) values ('${org}','${owner}','${managed}');
    insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,state,deadline_at,
      request_owner_id,request_digest,max_attempts,outcome)
    select 'launch', md5('terminal-' || i)::uuid, '${org}',1,'terminal-' || i,'done',now(),
      '${owner}','fixture',1,'{"docker_actor_epoch":1,"docker_receipt":"00"}'
    from generate_series(1,2048) i;
    insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,state,max_attempts)
    select 'turn_dispatch',
      case
        when i = 1 then md5('terminal-1')::uuid
        when i % 128 = 0 then '${pending}'::uuid
        else md5('sibling-' || (i % 128))::uuid
      end,
      '${org}',1,'sibling-' || i,'done',1
    from generate_series(1,2048) i;
    insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,deadline_at,
      request_owner_id,request_digest,max_attempts,outcome)
    values
      ('launch','${pending}','${org}',1,'pending',now(),'${owner}','fixture',1,'{"docker_actor_epoch":1}'),
      ('launch','${ready}','${org}',1,'receipted',now(),'${owner}','fixture',1,'{"docker_actor_epoch":1,"docker_receipt":""}');
    analyze public.jobs;

    insert into public.github_connections(user_id,github_id,login,refresh_token_enc) values
      ('${owner}',1,'OWNER',decode('01','hex')),('${admin}',2,'ADMIN',decode('02','hex')),
      ('${formerMember}',3,'FORMER',decode('03','hex'));
    insert into public.docker_hosts(id,org_id,owner_id,registration_expires_at)
      select id,id,'${owner}',now() from public.orgs;

    create temp table resources as
      select md5(name)::uuid as id, fixtures.*
      from (values
        ('ORG','${org}'::uuid,'${owner}'::uuid,'org'),
        ('OWNER','${org}','${owner}','personal'),
        ('FORMER','${org}','${formerMember}','personal'),
        ('OTHER','${otherOrg}','${owner}','org')
      ) fixtures(name,org_id,owner_id,scope);

    insert into public.docker_snapshots(id,org_id,owner_id,host_id,installation_id,name,visibility,config,
      request_hash,actor_epoch,issuer_epoch,generation,base_image,build_expires_at)
      select id,org_id,owner_id,org_id,id,name,
        case when scope='org' then 'org'::public.visibility else 'private' end,
        '{}',repeat('0',64),1,1,id,'fixture',now() from resources;
    insert into public.readable_variables(id,org_id,owner_id,scope,name,value)
      select id,org_id,owner_id,scope,name,'fixture' from resources;
    insert into public.application_secrets(id,org_id,owner_id,scope,name,value_enc)
      select id,org_id,owner_id,scope,name,decode(repeat('01',29),'hex') from resources;
    insert into public.launch_templates(id,org_id,owner_id,scope,name)
      select id,org_id,owner_id,scope,name from resources;
    insert into public.launch_template_revisions(template_id,revision,definition,digest,created_by)
      select id,1,'{}',repeat('0',64),owner_id from resources;
    insert into public.routines(id,org_id,owner_id,scope,name,template_id,template_revision,prompt,
      interval_hours,max_runs_per_day,ttl_seconds)
      select id,org_id,owner_id,scope,name,id,1,'fixture',1,1,300 from resources;
    insert into public.mcp_connections(id,org_id,owner_id,scope,name,transport,command,auth_type)
      select id,org_id,owner_id,scope,name,'stdio','fixture','none' from resources;
    drop table resources;
  `);
});
afterAll(database.close);

function asViewer<T>(userId: string, run: (tx: Transaction) => Promise<T>) {
  return database.get().transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
    await tx.exec("set local role authenticated");
    return run(tx);
  });
}

async function explain(tx: Transaction, sql: string) {
  const { rows } = await tx.query<{ "QUERY PLAN": string }>(`explain (costs off) ${sql}`);
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

test("all dashboard indexes are present and valid", async () => {
  const indexes = [
    "account_agent_reservations_account_id_idx",
    "account_credit_requests_org_borrower_status_idx",
    "account_turn_queue_active_sandbox_idx",
    "docker_hosts_org_id_idx",
    "docker_snapshots_org_created_idx",
    "jobs_docker_launch_pending_sandbox_idx",
    "mcp_connections_org_id_idx",
    "runtime_commands_open_or_accepted_idx",
    "sandbox_launch_stages_stage_at_idx",
    "sandboxes_active_credential_model_idx",
    "sandboxes_org_created_id_idx",
    "sandboxes_org_created_id_live_idx",
    "sandboxes_org_docker_host_live_idx",
  ].sort();
  const { rows } = await database.get().query<{ name: string }>(
    `select c.relname as name from pg_index i join pg_class c on c.oid=i.indexrelid
     where c.relnamespace='public'::regnamespace and i.indisvalid and c.relname::text=any($1::text[])
     order by name`,
    [indexes],
  );
  expect(rows.map(({ name }) => name)).toEqual(indexes);
});

test("the projected status function uses the partial jobs index under auto, custom and generic plans", async () => {
  await database.get().transaction(async (tx) => {
    const { rows } = await tx.query<{ body: string; prosecdef: boolean; provolatile: string; proconfig: string[] }>(
      `select prosrc as body, prosecdef, provolatile::text, proconfig from pg_proc where oid =
        'public.project_sandbox_status(uuid,uuid,bigint,public.sandbox_status)'::regprocedure`,
    );
    const [deployed] = rows;
    if (!deployed) throw new Error("Missing deployed status function");
    expect({
      prosecdef: deployed.prosecdef,
      provolatile: deployed.provolatile,
      proconfig: deployed.proconfig,
    }).toEqual({ prosecdef: false, provolatile: "s", proconfig: ["search_path=public, pg_temp"] });
    await tx.exec(
      `prepare dashboard_status(uuid,uuid,bigint,public.sandbox_status) as ${deployed.body.replaceAll("stored_status", "$4")}`,
    );
    try {
      for (const mode of ["auto", "force_custom_plan", "force_generic_plan"] as const) {
        await tx.exec(`set local plan_cache_mode = '${mode}'`);
        const plan = await explain(tx, `execute dashboard_status('${pending}','${org}',1,'ready')`);
        expect(plan).toMatch(/Index (Only )?Scan using jobs_docker_launch_pending_sandbox_idx/);
      }
    } finally {
      await tx.exec("deallocate dashboard_status");
    }
  });
});

test("completed launch lookups by sandbox, kind, and org use the sandbox hash index under custom and generic plans", async () => {
  await database.get().transaction(async (tx) => {
    const {
      rows: [target],
    } = await tx.query<{ sandbox_id: string }>(
      "select sandbox_id from public.jobs where idem_key='terminal-1' and state='done'",
    );
    if (!target) throw new Error("Missing completed launch fixture");
    await tx.exec(
      "prepare completed_launch_lookup(uuid,uuid) as select idem_key,state from public.jobs where sandbox_id=$1 and kind='launch' and org_id=$2",
    );
    try {
      for (const mode of ["force_custom_plan", "force_generic_plan"] as const) {
        await tx.exec(`set local plan_cache_mode = '${mode}'`);
        const plan = await explain(tx, `execute completed_launch_lookup('${target.sandbox_id}','${org}')`);
        expect(plan).toMatch(/(?:Index(?: Only)? Scan using|Bitmap Index Scan on) jobs_sandbox_hash_idx/);
        const matched = await tx.query<{ idem_key: string; state: string }>(
          `execute completed_launch_lookup('${target.sandbox_id}','${org}')`,
        );
        expect(matched.rows).toEqual([{ idem_key: "terminal-1", state: "done" }]);
        const isolated = await tx.query<{ idem_key: string; state: string }>(
          `execute completed_launch_lookup('${target.sandbox_id}','${otherOrg}')`,
        );
        expect(isolated.rows).toEqual([]);
      }
    } finally {
      await tx.exec("deallocate completed_launch_lookup");
    }
  });
});

const scoped = "select * from public.sandbox_list_metadata_scoped";

test("scoped inventory applies org, deletion, projected status, id and limit before returning rows", async () => {
  await asViewer(owner, async (tx) => {
    const active = await tx.query<{ id: string; status: string }>(
      "select id,status from public.sandbox_list_metadata_scoped($1)",
      [org],
    );
    expect(active.rows).toEqual([
      { id: pending, status: "starting" },
      { id: ready, status: "ready" },
    ]);
    const all = await tx.query<{ id: string }>(`${scoped}($1,true)`, [org]);
    const legacy = await tx.query<{ id: string }>(
      'select * from public.sandbox_list_metadata() where "orgId"=$1 order by "createdAt" desc,id',
      [org],
    );
    expect(all.rows).toEqual(legacy.rows);
    expect(all.rows.map(({ id }) => id)).toEqual([pending, ready, deleted]);
    expect((await tx.query<{ id: string }>(`${scoped}($1,row_limit=>1)`, [org])).rows.map(({ id }) => id)).toEqual([
      pending,
    ]);
    expect(
      (await tx.query<{ id: string }>(`${scoped}($1,target_statuses=>array['ready'],row_limit=>1)`, [org])).rows.map(
        ({ id }) => id,
      ),
    ).toEqual([ready]);
    expect(
      (
        await tx.query<{ id: string }>(`${scoped}($1,target_statuses=>array['starting'],target_id=>$2)`, [org, pending])
      ).rows.map(({ id }) => id),
    ).toEqual([pending]);
    expect((await tx.query<{ id: string }>(`${scoped}($1,target_id=>$2)`, [org, crossOrg])).rows).toEqual([]);
    expect((await tx.query<{ id: string }>(`${scoped}($1,target_statuses=>array[]::text[])`, [org])).rows).toEqual([]);
    expect((await tx.query<{ id: string }>(`${scoped}($1,row_limit=>0)`, [org])).rows).toEqual([]);
  });
});

test.each([
  { actor: owner, canOpen: true },
  { actor: admin, canOpen: true },
  { actor: member, canOpen: false },
  { actor: formerMember, canOpen: null },
  { actor: "", canOpen: null },
])("scoped private sandbox metadata honors the current viewer ($actor)", async ({ actor, canOpen }) => {
  await asViewer(actor, async (tx) => {
    const { rows } = await tx.query(
      `select id,"canOpen","canManage","taskOutcome","pullRequests"
       from public.sandbox_list_metadata_scoped($1,target_id=>$2)`,
      [org, pending],
    );
    expect(rows).toEqual(
      canOpen === null
        ? []
        : [
            {
              id: pending,
              canOpen,
              canManage: canOpen,
              taskOutcome: canOpen ? { state: "ready" } : null,
              pullRequests: canOpen ? [] : null,
            },
          ],
    );
  });
});

test("anonymous calls fail and authenticated callers cannot query the internal status projector", async () => {
  const db = database.get();
  await expect(
    db.transaction(async (tx) => {
      await tx.exec("set local role anon");
      await tx.query<{ id: string }>(`${scoped}($1)`, [org]);
    }),
  ).rejects.toThrow(/permission denied/);
  await expect(
    asViewer(owner, (tx) => tx.query("select public.project_sandbox_status($1,$2,1,'ready')", [pending, org])),
  ).rejects.toThrow(/permission denied/);
});

const privateResources = [
  "docker_snapshots",
  "readable_variables",
  "application_secrets",
  "launch_templates",
  "routines",
  "mcp_connections",
];

test.each([
  { actor: owner, assets: ["ORG", "OWNER"], sandboxes: [pending, deleted], github: ["OWNER"] },
  { actor: member, assets: ["ORG"], sandboxes: [ready], github: [] },
  { actor: admin, assets: ["ORG"], sandboxes: [pending, ready, deleted], github: ["ADMIN"] },
  { actor: formerMember, assets: [], sandboxes: [], github: ["FORMER"] },
  { actor: "", assets: [], sandboxes: [], github: [] },
])("all updated SELECT policies retain their boundaries ($actor)", async ({ actor, assets, sandboxes, github }) => {
  await asViewer(actor, async (tx) => {
    const memberRows = await tx.query<{ user_id: string }>(
      "select user_id from public.members where org_id=$1 order by user_id",
      [org],
    );
    expect(memberRows.rows.map(({ user_id }) => user_id)).toEqual(assets.length ? [owner, member, admin] : []);
    const sandboxRows = await tx.query<{ id: string }>("select id from public.sandboxes where org_id=$1 order by id", [
      org,
    ]);
    expect(sandboxRows.rows.map(({ id }) => id)).toEqual([...sandboxes]);
    const githubRows = await tx.query<{ login: string }>("select login from public.github_connections");
    expect(githubRows.rows.map(({ login }) => login)).toEqual([...github]);
    for (const table of privateResources) {
      const { rows } = await tx.query<{ name: string }>(
        `select name from public.${table} where org_id=$1 order by name`,
        [org],
      );
      expect(rows.map(({ name }) => name)).toEqual([...assets]);
    }
  });
});

test("updated policies plan JWT identity as an InitPlan", async () => {
  await asViewer(member, async (tx) => {
    for (const table of ["sandboxes", "members", "github_connections", ...privateResources]) {
      const column = table === "github_connections" || table === "members" ? "user_id" : "id";
      expect(await explain(tx, `select ${column} from public.${table}`)).toContain("InitPlan");
    }
  });
});

test("sandbox_list_metadata_page and sandbox_list_summary paginate, filter, aggregate, and isolate viewers", async () => {
  await asViewer(owner, async (tx) => {
    const newest = await tx.query<{ id: string; status: string; canOpen: boolean }>(
      `select id,status,"canOpen" from public.sandbox_list_metadata_page($1,row_limit=>1,row_offset=>0)`,
      [org],
    );
    expect(newest.rows).toEqual([{ id: pending, status: "starting", canOpen: true }]);

    const page2 = await tx.query<{ id: string; status: string; canOpen: boolean }>(
      `select id,status,"canOpen" from public.sandbox_list_metadata_page($1,row_limit=>1,row_offset=>1)`,
      [org],
    );
    expect(page2.rows).toEqual([{ id: ready, status: "ready", canOpen: false }]);

    const oldest = await tx.query<{ id: string }>(
      `select id from public.sandbox_list_metadata_page($1,include_deleted=>true,sort_order=>'oldest',row_limit=>1,row_offset=>0)`,
      [org],
    );
    expect(oldest.rows).toEqual([{ id: deleted }]);

    const needTab = await tx.query<{ id: string }>(
      `select id from public.sandbox_list_metadata_page($1,activity_tab=>'need',waiting_ids=>$2::uuid[])`,
      [org, [ready]],
    );
    expect(needTab.rows).toEqual([{ id: ready }]);

    const summary = (
      await tx.query<{ summary: Record<string, unknown> }>(
        `select public.sandbox_list_summary($1,working_ids=>$2::uuid[],waiting_ids=>$3::uuid[]) as summary`,
        [org, [pending], [ready]],
      )
    ).rows[0]?.summary;
    expect(summary).toEqual({
      inventoryTotal: 2,
      total: 2,
      counts: { all: 2, active: 2, need: 1, stopped: 0, failed: 0 },
      facets: {
        status: { starting: 1, ready: 1, deleted: 1 },
        provider: { boat: 2 },
        harness: { codex: 2 },
        model: { unknown: 2 },
        owner: { [owner]: 1, [member]: 1 },
        size: { unknown: 2 },
      },
    });
  });

  await asViewer(formerMember, async (tx) => {
    const deniedPage = await tx.query("select id from public.sandbox_list_metadata_page($1)", [org]);
    expect(deniedPage.rows).toEqual([]);
    const deniedSummary = (
      await tx.query<{ summary: Record<string, unknown> }>("select public.sandbox_list_summary($1) as summary", [org])
    ).rows[0]?.summary;
    expect(deniedSummary).toMatchObject({
      inventoryTotal: 0,
      total: 0,
      counts: { all: 0, active: 0, need: 0, stopped: 0, failed: 0 },
    });
  });

  const anonError = await database
    .get()
    .transaction(async (tx) => {
      await tx.exec("set local role anon");
      return tx.query("select public.sandbox_list_summary($1)", [org]);
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(anonError).not.toBeNull();
});

test("a durable agent's sandboxes leave every sandbox list but stay reachable by id", async () => {
  const agent = "40000000-0000-0000-0000-000000000001";
  const backing = "30000000-0000-0000-0000-000000000006";
  const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);
  await database.get().transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [owner]);
    const read = async () => {
      await tx.exec("set local role authenticated");
      const list = ids((await tx.query<{ id: string }>(`${scoped}($1)`, [org])).rows);
      const page = ids(
        (await tx.query<{ id: string }>("select id from public.sandbox_list_metadata_page($1)", [org])).rows,
      );
      const summary = (await tx.query<{ s: unknown }>("select public.sandbox_list_summary($1) as s", [org])).rows[0];
      const byId = ids((await tx.query<{ id: string }>(`${scoped}($1,target_id=>$2)`, [org, backing])).rows);
      const links = (
        await tx.query("select sandbox_id,actor_id,generation from public.durable_agent_sandboxes where org_id=$1", [
          org,
        ])
      ).rows;
      await tx.exec("reset role");
      return { list, page, summary, byId, links };
    };
    const before = await read();
    await tx.exec(`
      insert into public.sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status,visibility)
        values ('${backing}','boat','${backing}','${org}','${org}','${owner}','codex','ready','private');
      insert into public.durable_agents(id,org_id,owner_id,external_ref,provider,entrypoint,volume_name,
        actor_token_hash,generation)
        values ('${agent}','${org}','${owner}','triage','modal','["/bin/true"]','armada-actor-${agent}',
          repeat('0',64),2);
      update public.durable_agents set active_sandbox_id='${backing}',status='waking' where id='${agent}';
      update public.durable_agents set active_sandbox_id=null,status='sleeping' where id='${agent}';
    `);
    const after = await read();
    expect(after).toEqual({
      ...before,
      byId: [backing],
      links: [{ sandbox_id: backing, actor_id: agent, generation: 2 }],
    });
    await tx.rollback();
  });
});

const durableLaunchIdemKey = (orgId: string, ownerId: string, actorId: string, actorGen: number) =>
  JSON.stringify(["request", orgId, "launch", ownerId, JSON.stringify(["docker-durable", actorId, actorGen])]);

async function attachConfirmedBacking(
  tx: Transaction,
  p: {
    hostId: string;
    installationId: string;
    actorId: string;
    actorGen: number;
    actorStatus: string;
    sandboxId: string;
    daemonGen: string;
    ownerEpoch: string;
    issuerFence: string;
    seedChar: string;
  },
) {
  await tx.query(
    `insert into public.sandboxes(id,org_id,owner_id,access_owner_id,provider,provider_sandbox_id,lifecycle_generation,
       docker_host_id,docker_installation_id,docker_generation,docker_image,harness,status,visibility,
       application_secret_tainted,effective_ttl_seconds,expires_at)
     values($1::uuid,$2,$3,$3,'docker',concat('armada-',$5::uuid,'-',$4::uuid,'-',$1::uuid,'-',$6::uuid),1,
       $4::uuid,$5::uuid,$6::uuid,'sha256:'||repeat('0',64),'codex','ready','private',true,3600,now()+interval '1 hour')`,
    [p.sandboxId, org, owner, p.hostId, p.installationId, p.daemonGen],
  );
  await tx.query("update public.durable_agents set active_sandbox_id=$2,status=$3,generation=$4 where id=$1", [
    p.actorId,
    p.sandboxId,
    p.actorStatus,
    p.actorGen,
  ]);
  await tx.query(
    `insert into public.docker_machine_bindings(sandbox_id,machine_generation,host_id,installation_id,daemon_generation)
     values($1,1,$2,$3,$4)`,
    [p.sandboxId, p.hostId, p.installationId, p.daemonGen],
  );
  await tx.query(
    `insert into public.docker_host_jobs(request_id,host_id,input_enc,outcome,completed_at,bound_sandbox_id,
       bound_actor_id,bound_actor_epoch,bound_operation,result_machine_id)
     values($1,$2,decode(repeat('01',32),'hex'),'completed',now(),$3,$4,$5::bigint,'create',repeat($6,64))`,
    [p.daemonGen, p.hostId, p.sandboxId, owner, p.ownerEpoch, p.seedChar],
  );
  await tx.query(
    `insert into public.runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash,
       runtime_protocol_version,docker_issuer_fence)
     values($1,1,1,repeat($2,64),1,$3)`,
    [p.sandboxId, p.seedChar, p.issuerFence],
  );
  await tx.query(
    `insert into public.sandbox_transitions(sandbox_id,from_status,to_status,actor,code,generation)
     values($1,'starting','ready','runtime_enrolment','runtime_enrolled',1)`,
    [p.sandboxId],
  );
  await tx.query(
    `insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,
       state,deadline_at,max_attempts,outcome)
     values('launch',$1,$2,1,$3,$4,repeat($5,64),'done',now()-interval '1 hour',3,$6::jsonb)`,
    [
      p.sandboxId,
      org,
      durableLaunchIdemKey(org, owner, p.actorId, p.actorGen),
      owner,
      p.seedChar,
      JSON.stringify({ docker_actor_epoch: p.ownerEpoch, docker_issuer_fence: p.issuerFence }),
    ],
  );
}

async function seedConfirmedDurableDocker(tx: Transaction) {
  const hostId = "50000000-0000-0000-0000-000000000001";
  const installationId = "50000000-0000-0000-0000-000000000002";
  const templateId = "50000000-0000-0000-0000-000000000003";
  const actorId = "50000000-0000-0000-0000-000000000004";
  const sandboxId = "50000000-0000-0000-0000-000000000005";
  const daemonGen = "50000000-0000-0000-0000-000000000006";
  const ownerEpoch = "9007199254740993";
  const issuerEpoch = "9007199254740995";
  const issuerFence = `${admin}:${issuerEpoch}`;

  await tx.query(
    `insert into public.mcp_actor_epochs(org_id,user_id,epoch) values($1,$2,$3::bigint),($1,$4,$5::bigint)
     on conflict(org_id,user_id) do update set epoch=excluded.epoch`,
    [org, owner, ownerEpoch, admin, issuerEpoch],
  );
  await tx.query(
    `insert into public.docker_hosts(id,org_id,owner_id,registration_expires_at,installation_id,hash,
       last_seen_at,supports_durable_volume) values($1,$2,$3,now(),$4,repeat('a',64),now(),true)`,
    [hostId, org, admin, installationId],
  );
  await tx.query(
    `insert into public.launch_templates(id,org_id,owner_id,scope,name,current_revision)
     values($1,$2,$3,'personal','durable-docker-proj',1)`,
    [templateId, org, owner],
  );
  await tx.query(
    `insert into public.launch_template_revisions(template_id,revision,definition,digest,created_by)
     values($1,1,$2::jsonb,repeat('b',64),$3)`,
    [templateId, JSON.stringify({ provider: "docker", hostId, goldenId: null, harness: "codex" }), owner],
  );
  await tx.query(
    `insert into public.durable_agents(id,org_id,owner_id,external_ref,provider,template_id,template_revision,
       entrypoint,state_dir,volume_name,actor_token_hash,status,generation,docker_host_id,docker_installation_id)
     values($1,$2,$3,'durable-proj','docker',$4,1,'["/opt/actor"]'::jsonb,'/data/actor','vol-proj',
       repeat('c',64),'waking',7,$5,$6)`,
    [actorId, org, owner, templateId, hostId, installationId],
  );
  await attachConfirmedBacking(tx, {
    hostId,
    installationId,
    actorId,
    actorGen: 7,
    actorStatus: "waking",
    sandboxId,
    daemonGen,
    ownerEpoch,
    issuerFence,
    seedChar: "d",
  });
  return { hostId, installationId, actorId, sandboxId, daemonGen, ownerEpoch, issuerFence };
}

test("confirmed durable Docker launches project ready across live actor states, replacement, retention and RPC visibility", async () => {
  await database.get().transaction(async (tx) => {
    const f = await seedConfirmedDurableDocker(tx);
    const project = async (id = f.sandboxId, status = "ready", gen = 1) =>
      (
        await tx.query<{ s: string }>("select public.project_sandbox_status($1,$2,$3,$4)::text as s", [
          id,
          org,
          gen,
          status,
        ])
      ).rows[0]?.s;

    for (const actorStatus of ["waking", "running", "draining"] as const) {
      await tx.query("update public.durable_agents set status=$2 where id=$1", [f.actorId, actorStatus]);
      expect(await project()).toBe("ready");
    }
    await tx.query("update public.sandboxes set status='running' where id=$1", [f.sandboxId]);
    expect(await project(f.sandboxId, "running")).toBe("running");
    await tx.query("update public.sandboxes set status='ready' where id=$1", [f.sandboxId]);
    for (const nonReady of ["starting", "stopping", "stopped", "failed", "deleted"] as const) {
      expect(await project(f.sandboxId, nonReady)).toBe(nonReady);
    }

    for (const [actor, expectedDetail, canOpen] of [
      [owner, "ready", true],
      [admin, "ready", true],
      [member, null, false],
      [formerMember, null, null],
    ] as const) {
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [actor]);
      await tx.exec("set local role authenticated");
      const detail =
        (
          await tx.query<{ status: string }>("select public.sandbox_detail_status($1,$2)::text as status", [
            f.sandboxId,
            org,
          ])
        ).rows[0]?.status ?? null;
      expect(detail).toBe(expectedDetail);
      const targeted = (
        await tx.query<{ id: string; status: string; canOpen: boolean }>(
          `select id,status,"canOpen" from public.sandbox_list_metadata_scoped($1,target_id=>$2)`,
          [org, f.sandboxId],
        )
      ).rows;
      expect(targeted).toEqual(canOpen === null ? [] : [{ id: f.sandboxId, status: "ready", canOpen }]);
      expect((await tx.query<{ id: string }>(`${scoped}($1)`, [org])).rows.map((r) => r.id)).not.toContain(f.sandboxId);
      expect(
        (await tx.query<{ id: string }>("select id from public.sandbox_list_metadata_page($1)", [org])).rows.map(
          (r) => r.id,
        ),
      ).not.toContain(f.sandboxId);
      if (actor === owner) {
        expect(
          (await tx.query<{ s: { inventoryTotal: number } }>("select public.sandbox_list_summary($1) as s", [org]))
            .rows[0]?.s.inventoryTotal,
        ).toBe(2);
      }
      await tx.exec("reset role");
    }

    await tx.exec("set local role authenticated");
    for (const table of [
      "jobs",
      "runtime_enrolments",
      "docker_machine_bindings",
      "docker_host_jobs",
      "mcp_actor_epochs",
    ]) {
      await tx.exec("savepoint acl_sp");
      await expect(tx.query(`select 1 from public.${table} limit 1`)).rejects.toThrow(/permission denied/);
      await tx.exec("rollback to savepoint acl_sp");
    }
    await tx.exec("reset role");

    // Replacement wake (gen 8, machine gen 1) after old backing stopped (machine gen 2) and old host receipts pruned
    const nextSandbox = "50000000-0000-0000-0000-000000000007";
    await tx.query("update public.sandboxes set status='stopped',stopped_at=now(),lifecycle_generation=2 where id=$1", [
      f.sandboxId,
    ]);
    await tx.query("delete from public.docker_host_jobs where bound_sandbox_id=$1", [f.sandboxId]);
    await attachConfirmedBacking(tx, {
      ...f,
      actorGen: 8,
      actorStatus: "running",
      sandboxId: nextSandbox,
      daemonGen: "50000000-0000-0000-0000-000000000008",
      seedChar: "9",
    });
    expect(await project(f.sandboxId, "stopped", 2)).toBe("stopped");
    expect(await project(nextSandbox, "ready", 1)).toBe("ready");

    await tx.exec("analyze public.jobs;");
    const { body } = (
      await tx.query<{ body: string }>(
        `select prosrc as body from pg_proc where oid =
          'public.project_sandbox_status(uuid,uuid,bigint,public.sandbox_status)'::regprocedure`,
      )
    ).rows[0]!;
    await tx.exec(
      `prepare durable_status(uuid,uuid,bigint,public.sandbox_status) as ${body.replaceAll("stored_status", "$4")}`,
    );
    try {
      for (const mode of ["auto", "force_custom_plan", "force_generic_plan"] as const) {
        await tx.exec(`set local plan_cache_mode = '${mode}'`);
        const pendingPlan = await explain(tx, `execute durable_status('${pending}','${org}',1,'ready')`);
        expect(pendingPlan).toMatch(/Index (Only )?Scan using jobs_docker_launch_pending_sandbox_idx/);
        const durablePlan = await explain(tx, `execute durable_status('${nextSandbox}','${org}',1,'ready')`);
        expect(durablePlan).toMatch(
          /Index (Only )?Scan using (jobs_docker_launch_pending_sandbox_idx|jobs_sandbox_hash_idx)/,
        );
        expect(durablePlan).not.toContain("Seq Scan on jobs");
      }
    } finally {
      await tx.exec("deallocate durable_status");
    }
    await tx.rollback();
  });
});

test("unconfirmed, mismatched, malformed, competing, and setup-blocked durable launches fail closed", async () => {
  await database.get().transaction(async (tx) => {
    const f = await seedConfirmedDurableDocker(tx);
    const setupKey = `["internal","${org}","launch_initial_turn","${f.sandboxId}",1,"${f.sandboxId}"]`;
    const job = (s: string) => `update public.jobs set ${s} where sandbox_id=$1 and kind='launch'`;
    const act = (s: string) => `update public.durable_agents set ${s} where id=$1`;
    const host = (s: string) => `update public.docker_hosts set ${s} where id=$1`;
    const rt = (s: string) => `update public.runtime_enrolments set ${s} where sandbox_id=$1`;
    const ep = "update public.mcp_actor_epochs set epoch=$3::bigint where org_id=$1 and user_id=$2";
    const setup = (st: string, c = "", v = "") =>
      `insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,state,max_attempts${c}) values('launch_initial_turn',$1,$2,1,$3,'${st}',1${v})`;
    const enr = "outcome=outcome||jsonb_build_object('docker_enrolment',repeat('1',64))";
    const cases: Array<[string, string, unknown[], string?]> = [
      ["queued+enrolment", job(`state='queued',${enr}`), [f.sandboxId]],
      [
        "leased rollback/stale",
        job(`state='leased',lease_owner=$2,lease_until=now()-interval '1m',${enr}`),
        [f.sandboxId, owner],
      ],
      ["failed launch", job("state='failed'"), [f.sandboxId]],
      [
        "competing candidate",
        "insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,request_owner_id,request_digest,state,deadline_at,max_attempts,outcome) values('launch',$1,$2,1,'competing',$3,repeat('2',64),'done',now(),1,$4::jsonb)",
        [f.sandboxId, org, owner, JSON.stringify({ docker_actor_epoch: f.ownerEpoch })],
      ],
      ["wrong idem_key", job("idem_key=$2"), [f.sandboxId, durableLaunchIdemKey(org, owner, f.actorId, 8)]],
      ["wrong org", job("org_id=$2"), [f.sandboxId, otherOrg]],
      ["wrong owner", job("request_owner_id=$2"), [f.sandboxId, member]],
      ["wrong generation", job("generation=7"), [f.sandboxId]],
      [
        "numeric epoch",
        job("outcome=jsonb_build_object('docker_actor_epoch',9007199254740993,'docker_issuer_fence',$2::text)"),
        [f.sandboxId, f.issuerFence],
      ],
      [
        "bad epoch text",
        job("outcome=jsonb_build_object('docker_actor_epoch','bad','docker_issuer_fence',$2::text)"),
        [f.sandboxId, f.issuerFence],
      ],
      [
        "null issuer fence",
        job("outcome=jsonb_build_object('docker_actor_epoch',$2::text,'docker_issuer_fence',null)"),
        [f.sandboxId, f.ownerEpoch],
      ],
      ["non-object outcome", job(`outcome='["docker_actor_epoch"]'::jsonb`), [f.sandboxId]],
      ["owner epoch mismatch", ep, [org, owner, "9007199254740992"]],
      ["issuer epoch mismatch", ep, [org, admin, "9007199254740996"]],
      ["detached sleeping", act("status='sleeping',active_sandbox_id=null,generation=8"), [f.actorId]],
      ["error actor", act("status='error'"), [f.actorId]],
      ["archived actor", act("status='archived',generation=8"), [f.actorId]],
      [
        "superseded binding",
        "insert into public.docker_machine_bindings(sandbox_id,machine_generation,host_id,installation_id,daemon_generation) values($1,2,$2,$3,gen_random_uuid())",
        [f.sandboxId, f.hostId, f.installationId],
      ],
      ["revoked host", host("revoked_at=now()"), [f.hostId]],
      ["no durable capability", host("supports_durable_volume=false"), [f.hostId]],
      ["missing create", "delete from public.docker_host_jobs where request_id=$1", [f.daemonGen]],
      ["cancelled create", "update public.docker_host_jobs set cancelled_at=now() where request_id=$1", [f.daemonGen]],
      ["missing enrolment", "delete from public.runtime_enrolments where sandbox_id=$1", [f.sandboxId]],
      ["revoked runtime hash", rt("runtime_hash=null"), [f.sandboxId]],
      ["wrong runtime fence", rt("docker_issuer_fence=$2"), [f.sandboxId, `${admin}:1`]],
      ["missing ready journal", "delete from public.sandbox_transitions where sandbox_id=$1", [f.sandboxId]],
      ["expired sandbox", "update public.sandboxes set expires_at=now()-interval '1s' where id=$1", [f.sandboxId]],
      [
        "pending stop",
        "insert into public.jobs(kind,sandbox_id,org_id,generation,idem_key,state,deadline_at,max_attempts) values('stop',$1,$2,1,'stop-pending','queued',now()+interval '1m',1)",
        [f.sandboxId, org],
      ],
      ["setup queued", setup("queued"), [f.sandboxId, org, setupKey]],
      [
        "setup leased",
        setup("leased", ",lease_owner,lease_until", ",$4,now()+interval '1m'"),
        [f.sandboxId, org, setupKey, owner],
      ],
      ["setup failed", setup("failed"), [f.sandboxId, org, setupKey], "failed"],
    ];
    for (const [name, statement, params, expected = "starting"] of cases) {
      await tx.exec("savepoint case_sp");
      await tx.query(statement, params);
      const got = (
        await tx.query<{ s: string }>("select public.project_sandbox_status($1,$2,1,'ready')::text as s", [
          f.sandboxId,
          org,
        ])
      ).rows[0]?.s;
      expect({ case: name, status: got }).toEqual({ case: name, status: expected });
      await tx.exec("rollback to savepoint case_sp");
    }

    await tx.query("update public.jobs set state='done' where sandbox_id=$1 and kind='launch'", [pending]);
    expect(
      (
        await tx.query<{ s: string }>("select public.project_sandbox_status($1,$2,1,'ready')::text as s", [
          pending,
          org,
        ])
      ).rows[0]?.s,
    ).toBe("starting");
    await tx.rollback();
  });
});

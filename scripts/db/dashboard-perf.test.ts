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

test("the projected status function uses the partial jobs index with default planner settings", async () => {
  await database.get().transaction(async (tx) => {
    const { rows } = await tx.query<{ body: string }>(`
      select prosrc as body from pg_proc where oid =
        'public.project_sandbox_status(uuid,uuid,bigint,public.sandbox_status)'::regprocedure
    `);
    const [deployed] = rows;
    if (!deployed) throw new Error("Missing deployed status function");
    await tx.exec(
      `prepare dashboard_status(uuid,uuid,bigint,public.sandbox_status) as ${deployed.body.replaceAll("stored_status", "$4")}`,
    );
    try {
      const plan = await explain(tx, `execute dashboard_status('${pending}','${org}',1,'ready')`);
      expect(plan).toMatch(/Index (Only )?Scan using jobs_docker_launch_pending_sandbox_idx/);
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

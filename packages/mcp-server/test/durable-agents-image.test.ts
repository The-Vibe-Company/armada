import { expect, test } from "bun:test";
import { MODEL_CATALOG, officialSandboxImage } from "@armada/core";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService, decryptSecret, encryptSecret } from "@armada/core/server";
import { scopeKey } from "@armada/provider-modal";
import { createSqlData } from "../src/data.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import { changeDurableImage } from "../src/durable-agents-image.ts";
import { durableWorkers } from "../src/durable-agents-jobs.ts";
import { durableSource } from "../src/durable-agents-source.ts";
import { durableStore, hash } from "../src/durable-agents-store.ts";
import { runFailedModalLaunchDelete, runModalLaunch } from "../src/jobs/modal-launch.ts";
import { DURABLE_WAKE } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { publishedFailure, publishedGetResponse, publishedResponse } from "./published-response.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat, harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
const key = ENCRYPTION_KEY;
const binding = { workspace: "workspace", appId: "ap-test", environment: "main" };
const { defaultModel, defaultReasoningEffort } = MODEL_CATALOG.codex;

async function setup(dockerEnabled = false) {
  const fixture = await seeded();
  const { db, people, sharedGoldenId } = fixture;
  const sql = bunLikeSql(db);
  const { auth, token: serviceToken, admitBoat } = await harness({}, fixture);
  const jobs = createJobsStore(sql, key);
  const store = durableStore(sql, key, jobs);
  const route = durableRoutes({
    dockerEnabled,
    sql,
    jobs,
    config: { encryptionKey: key },
    templates: createTemplateService(sql, key),
    handlerOptions: { authStore: auth, supabase: { supabaseUrl: "https://example.com", anonKey: "anon" } },
    control: {
      store: createSqlVaultStore(sql),
      encryptionKey: key,
      providerFor: fakeBoat().providerFor,
      admitModalLaunch: admitBoat,
      data: createSqlData(sql),
    },
  });
  const scope = scopeKey({ orgId: people.org, userId: people.owner, binding, visibility: "private" });
  await db.query(
    `insert into modal_machines(scope,org_id,owner_id,visibility,id,request_key,record)
     values($1,$2,$3,'private','builder','builder','{}')`,
    [scope, people.org, people.owner],
  );
  const golden = async (snapshot: string | null, place = binding, removed = false) => {
    const id: string = crypto.randomUUID();
    await db.query(
      `insert into goldens (id,org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,
       provider_snapshot_id,config,removed_at)
       select $1::uuid,$2,$3,'golden-'||$1::uuid,'private','modal',$4,$5,$6,$7,config,case when $8 then now() end
       from goldens where id=$9`,
      [
        id,
        people.org,
        people.owner,
        place.workspace,
        place.environment,
        place.appId,
        snapshot,
        removed,
        sharedGoldenId,
      ],
    );
    if (snapshot)
      await db.query(`insert into modal_images(scope,name,source_id,record) values($1,$2,'builder',$3::jsonb)`, [
        scope,
        snapshot,
        JSON.stringify({ info: { status: "ready" }, imageId: `im-${snapshot}` }),
      ]);
    return id;
  };
  const [a1, a2, a3] = [await golden("snap-a1"), await golden("snap-a2"), await golden("snap-a3")];
  const otherApp = await golden("snap-b", { ...binding, appId: "ap-other" });
  const otherEnvironment = await golden("snap-c", { ...binding, environment: "staging" });
  const otherWorkspace = await golden("snap-w", { ...binding, workspace: "other-workspace" });
  const unbuilt = await golden(null);
  const removed = await golden("snap-removed", binding, true);
  const shape = { provider: "modal", harness: "codex", reasoningEffort: defaultReasoningEffort, skills: [] };
  const definition = (goldenId: string, goldenBinding = binding, model = defaultModel) => ({
    ...shape,
    goldenId,
    goldenBinding,
    model,
    connections: [],
    variables: [],
  });
  const template = async (...definitions: unknown[]) => {
    const id = crypto.randomUUID();
    await db.query(
      `insert into launch_templates(id,org_id,owner_id,scope,name,current_revision) values($1,$2,$3,'personal',$5,$4)`,
      [id, people.org, people.owner, definitions.length, `template-${id}`],
    );
    for (const [index, revision] of definitions.entries())
      await db.query(
        `insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
         values($1,$2,$3::jsonb,$4,$5)`,
        [id, index + 1, JSON.stringify(revision), hash(`${id}-${index}`), people.owner],
      );
    return id;
  };
  const changedModel = definition(a2, binding, "other-model");
  const onOtherApp = definition(otherApp, { ...binding, appId: "ap-other" });
  const revisions = [definition(a1), definition(a2), definition(a3), changedModel, onOtherApp, definition(unbuilt)];
  const templateId = await template(...revisions);
  const otherTemplate = await template(definition(a1));
  const owner = await serviceToken(people.owner);
  const request = (path: string, credential: string, body?: unknown) =>
    route(
      new Request(PUBLIC_URL + path, {
        headers: { authorization: `Bearer ${credential}` },
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const create = async (source: object, externalRef: string) => {
    const response = await request(ops.create.route.path, owner, {
      ...{ externalRef, provider: "modal", entrypoint: ["/home/user/actor"], ...source },
      stateDir: "/data/actor",
      idleTimeoutSeconds: 90,
      allowedChildTemplates: [otherTemplate],
      orgSubscriptionAccess: true,
      modelAccountIds: [fixture.openaiCredentialId],
    });
    expect(response?.status).toBe(201);
    return ops.create.output.parse(await response?.json());
  };
  const image = (id: string, credential: string, body: unknown) =>
    request(`${ops.create.route.path}/${id}/image`, credential, body);
  const row = async (id: string) =>
    (await db.query<Record<string, unknown>>("select * from durable_agents where id=$1", [id])).rows[0]!;
  const sideRows = async () =>
    (
      await db.query(
        `select (select json_agg(e order by id) from durable_agent_events e) as events,
                (select json_agg(a order by id) from durable_agent_alarms a) as alarms,
                (select json_agg(j order by id) from jobs j) as jobs`,
      )
    ).rows[0];
  const goldens = { a1, a2, a3, otherApp, otherEnvironment, otherWorkspace, unbuilt, removed };
  return {
    ...{ db, sql, people, jobs, store, serviceToken, owner, request, image, create, row, sideRows },
    ...{ goldens, templateId, otherTemplate, template, definition },
  };
}

async function launchAfterWake(f: Awaited<ReturnType<typeof setup>>, actorId: string, idempotencyKey: string) {
  const unexpected = async () => {
    throw Error("Unexpected provider, runtime or handoff call.");
  };
  const services = {
    dockerEnabled: false,
    ...{ sql: f.sql, jobs: f.jobs, config: { encryptionKey: key, publicUrl: PUBLIC_URL } },
    ...{ modal: { modalTokensFor: unexpected }, runtimeCommands: { call: unexpected } },
    runtimeMcp: { async bindLaunch() {} },
  };
  const workers = durableWorkers(services, () => 0);
  const event = { idempotencyKey, type: "wake", payload: null };
  expect((await f.request(`${ops.create.route.path}/${actorId}/events`, f.owner, event))?.status).toBe(200);
  const worker = crypto.randomUUID();
  for (let step = 0; step < 2; step++) {
    const job = (await f.jobs.claim(DURABLE_WAKE, worker, 30, 1))!;
    const context = {
      signal: new AbortController().signal,
      canDispatch: async (tx?: unknown) => (await f.jobs.inspect(job, worker, tx as never)) === "dispatch",
      handoffGeneration: unexpected,
    };
    expect(await f.jobs.complete(job, worker, await workers[DURABLE_WAKE].run(job, context))).toBe(true);
  }
  const { rows } = await f.db.query<{ payload_enc: Uint8Array<ArrayBuffer> }>(
    `select j.payload_enc from jobs j join durable_agents d on d.active_sandbox_id=j.sandbox_id
     where j.kind='launch' and d.id=$1`,
    [actorId],
  );
  return JSON.parse(await decryptSecret(rows[0]!.payload_enc, key));
}

async function ownedSecret(f: Awaited<ReturnType<typeof setup>>, name: string, ownerId = f.people.owner) {
  const { rows } = await f.db.query<{ id: string }>(
    `insert into application_secrets(org_id,owner_id,scope,name,value_enc) values($1,$2,'personal',$3,$4) returning id`,
    [f.people.org, ownerId, name, await encryptSecret("placeholder", key)],
  );
  return { key: name, secretId: rows[0]!.id, version: 1 };
}

const revision = (templateId: string, templateRevision: number) => ({ templateId, templateRevision });

async function hostFixture(dockerEnabled = true) {
  const f = await setup(dockerEnabled);
  const { db, people } = f;
  const hostId = "abcdef01-0000-4000-8000-000000000001";
  const installationId = crypto.randomUUID();
  const otherHost = crypto.randomUUID();
  await db.query(
    `insert into docker_hosts(id,org_id,owner_id,registration_expires_at,installation_id,hash,last_seen_at,supports_durable_volume)
      values ($1,$2,$3,now(),$4,$5,now(),true),($6,$2,$3,now(),gen_random_uuid(),$7,now(),true)`,
    [hostId, people.org, people.admin, installationId, hash(hostId), otherHost, hash(otherHost)],
  );
  const snapshot = async (visibility: "private" | "org", ownerId: string, digit: string) => {
    const snapshotId = crypto.randomUUID();
    const image = `sha256:${digit.repeat(64)}`;
    await db.query(
      `insert into docker_snapshots(id,org_id,owner_id,host_id,installation_id,name,visibility,config,request_hash,
        actor_epoch,issuer_epoch,generation,base_image,build_expires_at,status,image_id)
        values($1,$2,$3,$4,$5,'actor',$6,'{}',$7,1,1,gen_random_uuid(),$8,now(),'ready',$9)`,
      [
        snapshotId,
        people.org,
        ownerId,
        hostId,
        installationId,
        visibility,
        hash(snapshotId),
        officialSandboxImage(),
        image,
      ],
    );
    return { snapshotId, image };
  };
  const first = await snapshot("private", people.owner, "a");
  const next = await snapshot("org", people.admin, "b");
  const base = {
    ...f.definition(f.goldens.a1),
    provider: "docker" as const,
    goldenId: null,
    goldenBinding: null,
    hostId,
  };
  const templateId = await f.template(
    base,
    { ...base, snapshotId: first.snapshotId },
    { ...base, snapshotId: next.snapshotId },
  );
  const source = { provider: base.provider, templateId };
  const resolve = (templateRevision?: number) =>
    f.store.transaction((tx) => durableSource(tx, people.org, people.owner, { ...source, templateRevision }));
  const createHost = (templateRevision?: number, template = templateId) =>
    f.store.transaction((tx) =>
      f.store.create(tx, { id: crypto.randomUUID(), orgId: people.org }, people.owner, {
        ...source,
        templateId: template,
        templateRevision,
        externalRef: "host-actor",
        entrypoint: ["/opt/actor"],
        stateDir: "/data/actor",
        idleTimeoutSeconds: 45,
        allowedChildTemplates: [],
        orgSubscriptionAccess: false,
        modelAccountIds: [],
      }),
    );
  return { ...f, hostId, installationId, otherHost, first, next, base, templateId, source, resolve, createHost };
}

test("durable host templates resolve the published or pinned revision and use only its exact local or official image", async () => {
  const { resolve, hostId, installationId, first, next } = await hostFixture();
  const host = { hostId, installationId };
  expect(await resolve()).toMatchObject({ revision: 3, host: { ...host, ...next } });
  expect(await resolve(2)).toMatchObject({ revision: 2, host: { ...host, ...first } });
  expect(await resolve(1)).toMatchObject({ revision: 1, host: { ...host, image: officialSandboxImage() } });
});

test("host creation pins the installation and current revision and publishes only durable agent fields", async () => {
  const f = await hostFixture();
  const actor = await f.create(f.source, "host-actor");
  expect(publishedResponse("durable-agents", "post", "integration", 201).parse(actor)).toEqual(actor);
  expect(actor).toMatchObject({ ...f.source, goldenId: null, templateRevision: 3 });
  const saved = (await f.store.read(f.sql, actor))!;
  expect([saved.dockerHostId, saved.dockerInstallationId, saved.dockerVolumeInitialized]).toEqual([
    f.hostId,
    f.installationId,
    false,
  ]);
  expect([saved.templateRevision, saved.goldenId, saved.generation, saved.status]).toEqual([3, null, 0, "sleeping"]);
  const base = ops.get.route.path.replace("{id}", actor.id);
  const read = ops.get.output.parse(await (await f.request(base, f.owner))?.json());
  expect(publishedGetResponse("durable-agents/{id}", "200").parse(read)).toEqual(actor);
  const modal = await f.create({ goldenId: f.goldens.a1 }, "modal-actor");
  const list = ops.list.output.parse(await (await f.request(ops.list.route.path, f.owner))?.json());
  expect(publishedGetResponse("durable-agents", "200").parse(list)).toEqual(list);
  expect(list.agents).toHaveLength(2);
  expect(list.agents).toEqual(expect.arrayContaining([actor, modal]));
  await f.db.query("update launch_templates set status='deleted' where id=$1", [f.templateId]);
  const resolve = (archived: boolean) => durableSource(f.sql, actor.orgId, actor.ownerId, saved, archived);
  await expect(resolve(false)).rejects.toMatchObject({ code: "not_found" });
  expect(await resolve(true)).toMatchObject({ revision: 3, host: { ...f.next, installationId: f.installationId } });
});

test("authenticated creation rejects incompatible sources and host mounts before inserting an actor", async () => {
  const f = await hostFixture();
  const create = (source: object) =>
    f.request(ops.create.route.path, f.owner, { externalRef: "actor", entrypoint: ["node"], ...source });
  for (const invalid of [
    { ...f.source, provider: "boat" },
    { provider: f.source.provider, goldenId: f.goldens.a1 },
    { ...f.source, templateId: f.otherTemplate },
    { ...f.source, stateDir: "/tmp/state" },
    { ...f.source, stateDir: "/root/data" },
  ]) {
    const reply = await create(invalid);
    expect(reply?.status).toBe(400);
    expect(publishedFailure().parse(await reply?.json())).toMatchObject({ error: { code: "invalid" } });
  }
  expect((await f.store.list(f.people.org)).rows).toHaveLength(0);
  const modal = await create({ provider: "modal", goldenId: f.goldens.a1, stateDir: "/tmp/state" });
  expect(modal?.status).toBe(201);
  expect(ops.create.output.parse(await modal?.json()).stateDir).toBe("/tmp/state");
});

test("host admission rejects mixed sources and invalid or incompatible template placements", async () => {
  const f = await hostFixture();
  const { people, sql, base, goldens } = f;
  const templateId = await f.template(
    f.definition(goldens.a1),
    { ...base, goldenId: goldens.a1 },
    { ...base, goldenBinding: binding },
    { ...base, image: officialSandboxImage() },
    { ...base, hostId: "bad" },
    { ...base, snapshotId: "" },
    { ...base, provider: "modal" },
  );
  for (const templateRevision of [1, 2, 3, 4, 5, 6, 7])
    await expect(f.createHost(templateRevision, templateId)).rejects.toMatchObject({ code: "invalid" });
  for (const source of [{ provider: f.base.provider }, f.source])
    await expect(
      durableSource(sql, people.org, people.owner, { ...source, goldenId: goldens.a1 }),
    ).rejects.toMatchObject({ code: "invalid" });
  await expect(f.resolve(4)).rejects.toMatchObject({ code: "not_found" });
  expect((await f.store.list(people.org)).rows).toHaveLength(0);
});

test("the template and every referenced host must be visible in the selected organization", async () => {
  const { sql, db, people, source, hostId, resolve } = await hostFixture();
  for (const orgId of [people.org, people.otherOrg])
    await expect(durableSource(sql, orgId, people.member, source)).rejects.toMatchObject({ code: "not_found" });
  await db.query("update launch_templates set scope='org' where id=$1", [source.templateId]);
  expect(await durableSource(sql, people.org, people.member, source)).toMatchObject({ revision: 3 });
  await expect(resolve(2)).rejects.toMatchObject({ code: "not_found" });
  await db.query("update docker_hosts set org_id=$2,owner_id=$3 where id=$1", [hostId, people.otherOrg, people.member]);
  await expect(resolve(1)).rejects.toMatchObject({ code: "not_found" });
});

test.each(["owner", "admin"] as const)("host admission rechecks the %s membership for pinned actors", async (who) => {
  const f = await hostFixture();
  const actor = await f.createHost(1);
  await f.db.query("update members set role='admin' where org_id=$1 and user_id=$2", [actor.orgId, f.people.member]);
  await f.db.query("delete from members where org_id=$1 and user_id=$2", [actor.orgId, f.people[who]]);
  await expect(durableSource(f.sql, actor.orgId, actor.ownerId, actor)).rejects.toMatchObject({ code: "not_found" });
});

test.each([
  ["supports_durable_volume=false", "invalid"],
  ["revoked_at=now()", "not_found"],
  ["draining_at=now()", "conflict"],
  ["last_seen_at=now()-interval '10 minutes'", "not_found"],
  ["installation_id=null,hash=null", "not_found"],
] as const)("host creation refuses an unavailable installation with %s", async (fields, code) => {
  const f = await hostFixture();
  await f.db.query(`update docker_hosts set ${fields} where id=$1`, [f.hostId]);
  await expect(f.createHost(1)).rejects.toMatchObject({ code });
  expect((await f.store.list(f.people.org)).rows).toHaveLength(0);
});

test("a snapshot must be ready, visible to the owner and local to the exact host installation", async () => {
  const f = await hostFixture();
  const { snapshotId } = f.first;
  const other = await f.template({ ...f.base, hostId: f.otherHost, snapshotId });
  await expect(f.createHost(1, other)).rejects.toMatchObject({ code: "invalid" });
  await f.db.query("update docker_hosts set draining_at=now() where id=$1", [f.hostId]);
  await expect(f.createHost(1, other)).rejects.toMatchObject({ code: "invalid" });
  await f.db.query("update docker_hosts set draining_at=null where id=$1", [f.hostId]);
  await f.db.query("update docker_snapshots set owner_id=$2 where id=$1", [snapshotId, f.people.member]);
  await expect(f.resolve(2)).rejects.toMatchObject({ code: "not_found" });
  await f.db.query("update docker_snapshots set owner_id=$2,installation_id=gen_random_uuid() where id=$1", [
    snapshotId,
    f.people.owner,
  ]);
  await expect(f.resolve(2)).rejects.toMatchObject({ code: "not_found" });
  await f.db.query("update docker_snapshots set installation_id=$2,status='failed',image_id=null where id=$1", [
    snapshotId,
    f.installationId,
  ]);
  await expect(f.resolve(2)).rejects.toMatchObject({ code: "not_found" });
});

const hostMove = (templateId: string, from: number, to: number, expectedGeneration = 0) => ({
  expectedGeneration,
  expected: revision(templateId, from),
  target: revision(templateId, to),
});

test("disabled placement refuses authenticated host creation without inserting an actor", async () => {
  const f = await hostFixture(false);
  const reply = await f.request(ops.create.route.path, f.owner, {
    ...f.source,
    externalRef: "disabled-host",
    entrypoint: ["/opt/actor"],
    stateDir: "/data/actor",
  });
  expect(reply?.status).toBe(503);
  expect(publishedFailure().parse(await reply?.json())).toMatchObject({ error: { code: "unavailable" } });
  expect((await f.store.list(f.people.org)).rows).toHaveLength(0);
});

test("disabled placement preserves host actor updates, event replay and owner archive", async () => {
  const f = await hostFixture(false);
  const { id } = await f.createHost(1);
  const path = ops.get.route.path.replace("{id}", id);
  const update = await f.request(`${path}/accounts`, f.owner, { orgSubscriptionAccess: true });
  expect(ops.updateAccounts.output.parse(await update?.json())).toMatchObject({ id, orgSubscriptionAccess: true });
  const event = { type: "wake", idempotencyKey: crypto.randomUUID(), payload: null };
  const send = async () =>
    ops.enqueueEvent.output.parse(await (await f.request(`${path}/events`, f.owner, event))?.json());
  const queued = await send();
  expect(queued.status).toBe("queued");
  expect(await send()).toEqual(queued);
  const archived = await f.request(`${path}/archive`, f.owner, {});
  expect(ops.archive.output.parse(await archived?.json())).toEqual({ id, status: "archived" });
  expect(await send()).toEqual({ id: queued.id, status: "failed" });
});

test("a snapshot change accepts a different case for the same host UUID", async () => {
  const f = await hostFixture();
  const templateId = await f.template(f.base, {
    ...f.base,
    hostId: f.hostId.toUpperCase(),
    snapshotId: f.first.snapshotId,
  });
  const actor = await f.createHost(1, templateId);
  const move = (from: number, to: number) => f.image(actor.id, f.owner, hostMove(templateId, from, to));
  expect((await move(1, 2))?.status).toBe(200);
  expect((await move(2, 1))?.status).toBe(200);
});

test("an offline drain remains a conflict until the host is revoked", async () => {
  const f = await hostFixture();
  const actor = await f.createHost(1);
  const move = () => f.image(actor.id, f.owner, hostMove(f.templateId, 1, 2));
  await f.db.query("update docker_hosts set draining_at=now(),last_seen_at=now()-interval '10 minutes' where id=$1", [
    f.hostId,
  ]);
  const refused = await move();
  expect(refused?.status).toBe(409);
  expect(await refused?.json()).toMatchObject({ error: { code: "conflict" } });
  await f.db.query("update docker_hosts set revoked_at=now() where id=$1", [f.hostId]);
  expect((await move())?.status).toBe(404);
});

test("only the owner can compare and swap a host snapshot, including after the old snapshot is retired", async () => {
  const f = await hostFixture();
  const actor = await f.createHost(2);
  await f.db.query("update durable_agents set docker_volume_initialized=true where id=$1", [actor.id]);
  const move = (from: number, to: number, generation = 0) => hostMove(f.templateId, from, to, generation);
  const apply = (input: object) => f.image(actor.id, f.owner, input);
  const forward = move(2, 3);
  expect((await f.image(actor.id, await f.serviceToken(f.people.admin), forward))?.status).toBe(403);
  expect((await apply(move(1, 3)))?.status).toBe(409);
  expect((await apply(move(2, 3, 1)))?.status).toBe(409);
  const response = await apply(forward);
  expect(response?.status).toBe(200);
  const moved = ops.updateImage.output.parse(await response?.json());
  expect(publishedResponse("durable-agents/{id}/image").parse(moved)).toEqual(moved);
  expect(moved).toMatchObject({ id: actor.id, templateRevision: 3, generation: 0, status: "sleeping" });
  const version = async () => (await f.db.query("select xmin::text from durable_agents where id=$1", [actor.id])).rows;
  const applied = await version();
  await f.db.query("update docker_hosts set last_seen_at=null where id=$1", [f.hostId]);
  expect((await apply(move(3, 2)))?.status).toBe(404);
  const replay = await apply(forward);
  expect(replay?.status).toBe(200);
  expect(await replay?.json()).toEqual(moved);
  expect(await version()).toEqual(applied);
  await f.db.query("update docker_hosts set last_seen_at=now() where id=$1", [f.hostId]);
  await f.db.query("update docker_snapshots set status='failed',image_id=null where id=$1", [f.next.snapshotId]);
  expect((await apply(move(3, 2)))?.status).toBe(200);
  expect((await apply(forward))?.status).toBe(404);
  expect((await apply(move(2, 1)))?.status).toBe(200);
  const saved = (await f.store.read(f.sql, actor))!;
  expect([saved.volumeName, saved.dockerVolumeInitialized, saved.dockerHostId, saved.dockerInstallationId]).toEqual([
    actor.volumeName,
    true,
    f.hostId,
    f.installationId,
  ]);
  expect(await durableSource(f.sql, actor.orgId, actor.ownerId, saved)).toMatchObject({
    revision: 1,
    host: { image: officialSandboxImage() },
  });
});

test("definition opt-in cannot move a host actor, change kept fields or accept a replaced installation", async () => {
  const f = await hostFixture();
  const withSnapshot = { ...f.base, snapshotId: f.first.snapshotId };
  const templateId = await f.template(
    f.base,
    { ...withSnapshot, model: "other-model" },
    { ...withSnapshot, skills: ["review"] },
    { ...f.base, hostId: f.otherHost },
    { ...withSnapshot, variables: [{ key: "REGION", variableId: crypto.randomUUID(), version: 1 }] },
    withSnapshot,
  );
  const actor = await f.createHost(1, templateId);
  const move = (to: number, allowDefinitionChange = true) =>
    f.image(actor.id, f.owner, {
      ...hostMove(templateId, 1, to),
      allowDefinitionChange,
    });
  expect((await move(2, false))?.status).toBe(400);
  expect((await move(3))?.status).toBe(400);
  const crossHost = await move(4);
  expect(crossHost?.status).toBe(400);
  expect(await crossHost?.json()).toMatchObject({ error: { code: "invalid" } });
  expect((await move(5))?.status).toBe(409);
  await f.db.query("update docker_hosts set installation_id=gen_random_uuid() where id=$1", [f.hostId]);
  await expect(durableSource(f.sql, actor.orgId, actor.ownerId, actor)).rejects.toMatchObject({ code: "invalid" });
  expect((await move(6))?.status).toBe(400);
  expect((await f.store.read(f.sql, actor))?.templateRevision).toBe(1);
  await f.db.query("update docker_hosts set installation_id=$2 where id=$1", [f.hostId, f.installationId]);
  expect((await move(2))?.status).toBe(200);
});

test("owner moves a sleeping template actor N to N+1 and back; the next wake launches the new snapshot on the same volume", async () => {
  const f = await setup();
  const actor = await f.create(revision(f.templateId, 1), "template-actor");
  const path = `${ops.create.route.path}/${actor.id}`;
  await f.request(`${path}/events`, f.owner, { idempotencyKey: "settled-event-key", type: "done", payload: 1 });
  await f.db.query("update durable_agent_events set status='acked'");
  await f.db.query("update jobs set state='done' where kind=$1", [DURABLE_WAKE]);
  await f.db.query(
    `insert into durable_agent_alarms(actor_id,org_id,alarm_key,wake_at,payload_enc)
     values($1,$2,'later','2100-01-01T00:00:00Z','\\x00')`,
    [actor.id, actor.orgId],
  );
  const before = await f.row(actor.id);
  const sideEffects = await f.sideRows();
  const move = (from: number, to: number, expectedGeneration = 0) =>
    f.image(actor.id, f.owner, {
      expectedGeneration,
      expected: revision(f.templateId, from),
      target: revision(f.templateId, to),
    });
  const {
    updatedAt: _,
    templateRevision: __,
    ...unchanged
  } = ops.get.output.parse(await (await f.request(path, f.owner))?.json());
  const forward = await move(1, 2);
  expect(forward?.status).toBe(200);
  const moved = ops.updateImage.output.parse(await forward?.json());
  expect(moved).toMatchObject({ ...unchanged, templateRevision: 2 });
  const { updated_at: ___, template_revision: ____, ...stable } = before;
  expect(await f.row(actor.id)).toMatchObject({ ...stable, template_revision: 2 });
  expect(await f.sideRows()).toEqual(sideEffects);

  expect((await move(2, 1))?.status).toBe(200);
  expect((await f.row(actor.id)).template_revision).toBe(1);
  expect((await move(1, 2))?.status).toBe(200);

  const unexpected = async () => {
    throw Error("Unexpected provider, runtime or handoff call.");
  };
  const config = { encryptionKey: key, publicUrl: PUBLIC_URL };
  const external = { modal: { modalTokensFor: unexpected }, runtimeCommands: { call: unexpected } };
  const services = {
    dockerEnabled: false,
    sql: f.sql,
    jobs: f.jobs,
    config,
    ...external,
    runtimeMcp: { async bindLaunch() {} },
  };
  const workers = durableWorkers(services, () => 0);
  const worker = crypto.randomUUID();
  const wake = async (steps: number) => {
    for (let step = 0; step < steps; step++) {
      const job = (await f.jobs.claim(DURABLE_WAKE, worker, 30, 1))!;
      const context = {
        signal: new AbortController().signal,
        canDispatch: async (tx?: unknown) => (await f.jobs.inspect(job, worker, tx as never)) === "dispatch",
        handoffGeneration: unexpected,
      };
      expect(await f.jobs.complete(job, worker, await workers[DURABLE_WAKE].run(job, context))).toBe(true);
    }
  };
  const send = async (idempotencyKey: string) =>
    expect((await f.request(`${path}/events`, f.owner, { idempotencyKey, type: "wake", payload: 2 }))?.status).toBe(
      200,
    );
  const admitted = async (generation: number, snapshot: string, goldenId: string) => {
    const woken = await f.row(actor.id);
    expect(woken).toMatchObject({ status: "waking", generation, volume_name: before.volume_name });
    const launch = (
      await f.db.query<{ payload_enc: Uint8Array<ArrayBuffer>; golden_id: string }>(
        `select j.payload_enc,s.golden_id from jobs j join sandboxes s on s.id=j.sandbox_id
         where j.kind='launch' and s.id=$1`,
        [woken.active_sandbox_id],
      )
    ).rows[0]!;
    expect(launch.golden_id).toBe(goldenId);
    expect(JSON.parse(await decryptSecret(launch.payload_enc, key))).toMatchObject({
      snapshot,
      allocation: {
        source: { kind: "snapshot", ref: `im-${snapshot}` },
        durableVolume: { name: `armada-actor-${actor.id}`, mountPath: "/data/actor" },
      },
      durableActor: { actorId: actor.id, stateDir: "/data/actor", entrypoint: ["/home/user/actor"] },
    });
    return woken.active_sandbox_id as string;
  };
  await send("wake-event-key-0001");
  await wake(2);
  const failedStart = await admitted(1, "snap-a2", f.goldens.a2);

  const context = { signal: new AbortController().signal, canDispatch: async () => false };
  const launch = (await f.jobs.claim("launch", worker, 30, 1))!;
  const failure = await runModalLaunch(f.sql, key, launch, context, unexpected);
  expect(await f.jobs.complete(launch, worker, failure)).toBe(true);
  const cleanup = (await f.jobs.claim("delete", worker, 30, 1))!;
  const exit = await runFailedModalLaunchDelete(f.sql, cleanup, context, unexpected);
  expect(await f.jobs.complete(cleanup, worker, exit)).toBe(true);
  await wake(2);
  const failed = await f.row(actor.id);
  expect(failed).toMatchObject({ status: "error", active_sandbox_id: null, generation: 1, template_revision: 2 });
  expect((await f.db.query("select status from durable_agent_events where status<>'acked'")).rows).toEqual([
    { status: "failed" },
  ]);
  const rollback = await move(2, 1, 1);
  expect(rollback?.status).toBe(200);
  expect(ops.updateImage.output.parse(await rollback?.json())).toMatchObject({ status: "error", templateRevision: 1 });
  const { updated_at: _u, template_revision: _t, ...kept } = failed;
  expect(await f.row(actor.id)).toMatchObject({ ...kept, template_revision: 1 });
  expect(await f.db.query("select count(*)::int as n from jobs where state in ('queued','leased')")).toMatchObject({
    rows: [{ n: 0 }],
  });

  await send("wake-event-key-0002");
  await wake(2);
  expect(await admitted(2, "snap-a1", f.goldens.a1)).not.toBe(failedStart);
});

test("golden actors move between goldens of one Modal app; replays write nothing and concurrent moves admit one", async () => {
  const f = await setup();
  const actor = await f.create({ goldenId: f.goldens.a1 }, "golden-actor");
  const body = (target: string, expected = f.goldens.a1) => ({
    expectedGeneration: 0,
    expected: { goldenId: expected },
    target: { goldenId: target },
  });
  const responses = await Promise.all([
    f.image(actor.id, f.owner, body(f.goldens.a2)),
    f.image(actor.id, f.owner, body(f.goldens.a3)),
  ]);
  expect(responses.map((response) => response?.status).sort()).toEqual([200, 409]);
  const winner = (await f.row(actor.id)).golden_id as string;
  expect([f.goldens.a2, f.goldens.a3]).toContain(winner);

  const settled = await f.row(actor.id);
  const replay = await f.image(actor.id, f.owner, body(winner.toUpperCase()));
  expect(replay?.status).toBe(200);
  expect(ops.updateImage.output.parse(await replay?.json())).toMatchObject({ goldenId: winner, generation: 0 });
  expect(await f.row(actor.id)).toEqual(settled);
  const event = { idempotencyKey: "queued-after-move", type: "wake", payload: null };
  expect((await f.request(`${ops.create.route.path}/${actor.id}/events`, f.owner, event))?.status).toBe(200);
  const busy = await f.row(actor.id);
  expect((await f.image(actor.id, f.owner, body(winner)))?.status).toBe(200);
  expect((await f.image(actor.id, f.owner, body(f.goldens.a1, winner)))?.status).toBe(409);
  expect((await f.image(actor.id, f.owner, { ...body(winner), expectedGeneration: 1 }))?.status).toBe(409);
  expect(await f.row(actor.id)).toEqual(busy);
  await f.db.query("update durable_agent_events set status='acked'");
  expect((await f.image(actor.id, f.owner, body(f.goldens.a1, winner)))?.status).toBe(200);
  expect((await f.row(actor.id)).golden_id).toBe(f.goldens.a1);
});

test("image changes refuse non-owners, busy or changed actors, and incompatible targets without writing", async () => {
  const f = await setup();
  const { goldens, people } = f;
  const templated = await f.create(revision(f.templateId, 1), "template-actor");
  const golden = await f.create({ goldenId: goldens.a1 }, "golden-actor");
  const move = (target: object, overrides: object = {}) => ({
    expectedGeneration: 0,
    expected: revision(f.templateId, 1),
    target,
    ...overrides,
  });
  const goldenMove = (goldenId: string) => ({
    expectedGeneration: 0,
    expected: { goldenId: goldens.a1 },
    target: { goldenId },
  });
  const refusals: [string, string, unknown, number, string][] = [
    ["member", templated.id, move(revision(f.templateId, 2)), 403, "forbidden"],
    ["admin", templated.id, move(revision(f.templateId, 2)), 403, "forbidden"],
    ["other org", templated.id, move(revision(f.templateId, 2)), 404, "not_found"],
    ["owner", templated.id, move(revision(f.templateId, 2), { expectedGeneration: 1 }), 409, "conflict"],
    ["owner", templated.id, move(revision(f.templateId, 2), { expected: revision(f.templateId, 3) }), 409, "conflict"],
    ["owner", templated.id, move(revision(f.otherTemplate, 1)), 400, "invalid"],
    ["owner", templated.id, move({ goldenId: goldens.a2 }), 400, "invalid"],
    ["owner", golden.id, { ...goldenMove(goldens.a2), expected: revision(f.templateId, 1) }, 409, "conflict"],
    ["owner", golden.id, { ...goldenMove(goldens.a2), target: revision(f.templateId, 2) }, 400, "invalid"],
    ["owner", templated.id, move(revision(f.templateId, 4)), 400, "invalid"],
    ["owner", templated.id, move(revision(f.templateId, 5)), 400, "invalid"],
    ["owner", templated.id, move(revision(f.templateId, 6)), 400, "invalid"],
    ["owner", templated.id, move(revision(f.templateId, 99)), 404, "not_found"],
    ["owner", golden.id, goldenMove(goldens.otherApp), 400, "invalid"],
    ["owner", golden.id, goldenMove(goldens.otherEnvironment), 400, "invalid"],
    ["owner", golden.id, goldenMove(goldens.otherWorkspace), 400, "invalid"],
    ["owner", golden.id, goldenMove(goldens.unbuilt), 400, "invalid"],
    ["owner", golden.id, goldenMove(goldens.removed), 404, "not_found"],
    ["owner", golden.id, goldenMove(crypto.randomUUID()), 404, "not_found"],
    ["owner", golden.id, { ...goldenMove(goldens.a2), stateDir: "/data/other" }, 400, "invalid"],
  ];
  const credentials: Record<string, string> = {
    owner: f.owner,
    member: await f.serviceToken(people.member),
    admin: await f.serviceToken(people.admin),
    "other org": await f.serviceToken(people.member, people.otherOrg),
  };
  const before = [await f.row(templated.id), await f.row(golden.id), await f.sideRows()];
  const unchanged = async () =>
    expect([await f.row(templated.id), await f.row(golden.id), await f.sideRows()]).toEqual(before);
  for (const [who, id, body, status, code] of refusals) {
    const response = (await f.image(id, credentials[who]!, body))!;
    const { error } = (await response.json()) as { error?: { code: string } };
    expect([who, body, response.status, error?.code]).toEqual([who, body, status, code]);
  }
  await unchanged();

  const asleep = "Durable agent must be asleep or failed, detached and idle.";
  const refuse = async (message: string) => {
    const response = await f.image(templated.id, f.owner, move(revision(f.templateId, 2)));
    expect([response?.status, await response?.json()]).toEqual([409, { error: { code: "conflict", message } }]);
  };
  const setActor = (fields: string, ...values: unknown[]) =>
    f.db.query(`update durable_agents set ${fields} where id=$1`, [templated.id, ...values]);
  for (const status of ["waking", "running", "draining", "archived"]) {
    await setActor("status=$2", status);
    await refuse(asleep);
  }
  const sandbox = crypto.randomUUID();
  await f.db.query(
    `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status,runtime_transport)
     values($1,'modal','machine',$2,$3,$4,'codex','ready','dialout')`,
    [sandbox, goldens.a1, people.org, people.owner],
  );
  for (const status of ["sleeping", "error"]) {
    await setActor("status=$2,active_sandbox_id=$3", status, sandbox);
    await refuse(asleep);
    await setActor("active_sandbox_id=null");
    const jobId = await f.jobs.enqueue("stop", sandbox, 1, `in-flight-${status}`, null, {
      orgId: people.org,
      maxAttempts: 1,
      deadline: new Date("2100-01-01T00:00:00Z"),
    });
    await refuse(asleep);
    await f.db.query("update jobs set state='done' where id=$1", [jobId]);
    const event = { idempotencyKey: `pending-event-${status}`, type: "wake", payload: null };
    expect((await f.request(`${ops.create.route.path}/${templated.id}/events`, f.owner, event))?.status).toBe(200);
    await refuse(asleep);
    await f.db.query("update durable_agent_events set status='dispatched'");
    await refuse(asleep);
    await f.db.query("update durable_agent_events set status='failed'");
  }
  await f.db.query("update durable_agents set generation=1 where id=$1", [templated.id]);
  await refuse("Durable agent changed.");
});

test("the image write is a generation-fenced compare-and-set that rolls back with its transaction", async () => {
  const f = await setup();
  const actor = await f.create(revision(f.templateId, 1), "template-actor");
  const before = await f.row(actor.id);
  const input = { expectedGeneration: 0, expected: revision(f.templateId, 1), target: revision(f.templateId, 2) };
  const failure = Error("injected failure after the image write");
  await expect(
    f.store.transaction(async (tx) => {
      const locked = (await f.store.read(tx, actor, true))!;
      expect(await changeDurableImage(tx, f.store, locked, input)).toMatchObject({ templateRevision: 2 });
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await f.row(actor.id)).toEqual(before);

  const stale = (await f.store.read(f.sql, actor))!;
  await f.db.query("update durable_agents set generation=1 where id=$1", [actor.id]);
  await expect(
    f.store.transaction((tx) => f.store.updateImage(tx, stale, 0, input.expected, input.target)),
  ).rejects.toMatchObject({ code: "conflict" });
  await f.db.query("update durable_agents set generation=0,template_revision=3 where id=$1", [actor.id]);
  await expect(
    f.store.transaction((tx) => f.store.updateImage(tx, stale, 0, input.expected, input.target)),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await f.row(actor.id)).template_revision).toBe(3);
});

test("with allowDefinitionChange a template actor moves to a revision with added secrets, keeps its volume and rolls back", async () => {
  const f = await setup();
  const secrets = [await ownedSecret(f, "FIRST_TOKEN"), await ownedSecret(f, "SECOND_TOKEN")];
  const templateId = await f.template(f.definition(f.goldens.a1), { ...f.definition(f.goldens.a2), secrets });
  const actor = await f.create(revision(templateId, 1), "secret-actor");
  const before = await f.row(actor.id);
  const sideEffects = await f.sideRows();
  const move = (from: number, to: number, change: object = { allowDefinitionChange: true }) =>
    f.image(actor.id, f.owner, {
      expectedGeneration: 0,
      expected: revision(templateId, from),
      target: revision(templateId, to),
      ...change,
    });
  const onlyGolden = {
    error: { code: "invalid", message: "The target revision may differ from the current revision only in its golden." },
  };
  for (const change of [{}, { allowDefinitionChange: false }]) {
    const refused = await move(1, 2, change);
    expect([refused?.status, await refused?.json()]).toEqual([400, onlyGolden]);
  }
  expect(await f.row(actor.id)).toEqual(before);

  const { updated_at: _, template_revision: __, ...stable } = before;
  const forward = await move(1, 2);
  expect(forward?.status).toBe(200);
  expect(ops.updateImage.output.parse(await forward?.json())).toMatchObject({ id: actor.id, templateRevision: 2 });
  expect(await f.row(actor.id)).toMatchObject({ ...stable, template_revision: 2 });
  expect((await move(2, 1, {}))?.status).toBe(400);
  expect((await move(2, 1))?.status).toBe(200);
  expect(await f.row(actor.id)).toMatchObject({ ...stable, template_revision: 1 });
  expect((await move(1, 2))?.status).toBe(200);
  expect(await f.sideRows()).toEqual(sideEffects);

  expect(await launchAfterWake(f, actor.id, "secret-wake-key-0001")).toMatchObject({
    snapshot: "snap-a2",
    durableActorSecretBindings: secrets,
    allocation: { durableVolume: { name: before.volume_name, mountPath: "/data/actor" } },
    durableActor: { actorId: actor.id, stateDir: "/data/actor", entrypoint: ["/home/user/actor"] },
  });
});

test("allowDefinitionChange keeps every other guard and refuses unusable references or kept fields without writing", async () => {
  const f = await setup();
  const { people, goldens } = f;
  const added = await ownedSecret(f, "ADDED_TOKEN");
  const foreign = await ownedSecret(f, "FOREIGN_TOKEN", people.member);
  const missingVariable = { key: "REGION", variableId: crypto.randomUUID(), version: 1 };
  const base = f.definition(goldens.a1);
  const templateId = await f.template(
    base,
    { ...f.definition(goldens.a2), secrets: [added] },
    { ...f.definition(goldens.a2), secrets: [foreign] },
    { ...f.definition(goldens.a2), variables: [missingVariable] },
    { ...f.definition(goldens.a2), harness: "claude", skills: ["review"] },
    { ...f.definition(goldens.otherApp, { ...binding, appId: "ap-other" }), secrets: [added] },
  );
  const otherTemplate = await f.template({ ...base, secrets: [added] });
  const actor = await f.create(revision(templateId, 1), "guarded-actor");
  const move = (target: object, overrides: object = {}) => ({
    expectedGeneration: 0,
    expected: revision(templateId, 1),
    target,
    allowDefinitionChange: true,
    ...overrides,
  });
  const credentials: Record<string, string> = {
    owner: f.owner,
    member: await f.serviceToken(people.member),
    admin: await f.serviceToken(people.admin),
  };
  const refusals: [string, unknown, number, string, string?][] = [
    ["member", move(revision(templateId, 2)), 403, "forbidden"],
    ["admin", move(revision(templateId, 2)), 403, "forbidden"],
    ["owner", move(revision(templateId, 2), { expectedGeneration: 1 }), 409, "conflict", "Durable agent changed."],
    ["owner", move(revision(otherTemplate, 1)), 400, "invalid"],
    ["owner", move(revision(templateId, 6)), 400, "invalid"],
    ["owner", move(revision(templateId, 3)), 409, "conflict", "Template launch refused: secret_unavailable."],
    ["owner", move(revision(templateId, 4)), 409, "conflict", "Template launch refused: variable_unavailable."],
    [
      "owner",
      move(revision(templateId, 5)),
      400,
      "invalid",
      "The target revision cannot change harness, skills: a durable agent keeps these fields.",
    ],
  ];
  const before = [await f.row(actor.id), await f.sideRows()];
  for (const [who, body, status, code, message] of refusals) {
    const response = (await f.image(actor.id, credentials[who]!, body))!;
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    expect([who, body, response.status, error.code, message && error.message]).toEqual([
      who,
      body,
      status,
      code,
      message,
    ]);
  }
  expect([await f.row(actor.id), await f.sideRows()]).toEqual(before);

  const event = { idempotencyKey: "busy-guarded-event", type: "wake", payload: null };
  expect((await f.request(`${ops.create.route.path}/${actor.id}/events`, f.owner, event))?.status).toBe(200);
  const busy = await f.image(actor.id, f.owner, move(revision(templateId, 2)));
  expect([busy?.status, await busy?.json()]).toEqual([
    409,
    { error: { code: "conflict", message: "Durable agent must be asleep or failed, detached and idle." } },
  ]);
  expect((await f.row(actor.id)).template_revision).toBe(1);
});

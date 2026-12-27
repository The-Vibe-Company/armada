import { expect, test } from "bun:test";
import { durableAgentOperations as ops } from "@armada/core/contract";
import { createSqlVaultStore, createTemplateService, encryptSecret } from "@armada/core/server";
import { createSqlData } from "../src/data.ts";
import { childFailureReason, childKey } from "../src/durable-agents-children.ts";
import { durableRoutes } from "../src/durable-agents-control.ts";
import { durableStore, first, hash, token } from "../src/durable-agents-store.ts";
import { DURABLE_ALARM, DURABLE_WAKE } from "../src/jobs/runner.ts";
import { createJobsStore } from "../src/jobs/store.ts";
import { createOutboundWebhooks, webhookSignature } from "../src/outbound-webhooks.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import { createRuntimeEvents } from "../src/runtime-events.ts";
import { requestSandboxFinish } from "../src/sandbox-finish.ts";
import { enqueueBoatStop, enqueueModalStop } from "../src/sandbox-lifecycle.ts";
import { archivedBoat, runBoatStop } from "./boat-stop.fixture.ts";
import { rowOnlyDatabase } from "./row-only-database.ts";
import { runtimeFixtureGolden } from "./runtime.fixture.ts";
import { runClaimedStop } from "./stop-job.fixture.ts";
import { bunLikeSql, ENCRYPTION_KEY, fakeBoat, harness, PUBLIC_URL } from "./support.ts";

const seeded = rowOnlyDatabase();
test("durable actor handlers scope membership, queue idempotently, and reuse signed org deliveries", async () => {
  const fixture = await seeded();
  const { db, people } = fixture;
  const sql = bunLikeSql(db);
  const { auth, token: serviceToken, admitBoat } = await harness({}, fixture);
  const key = ENCRYPTION_KEY;
  const jobs = createJobsStore(sql, key);
  const templates = createTemplateService(sql, key);
  const route = durableRoutes({
    dockerEnabled: false,
    sql,
    jobs,
    config: { encryptionKey: key },
    templates,
    handlerOptions: { authStore: auth, supabase: { supabaseUrl: "https://example.com", anonKey: "anon" } },
    control: {
      store: createSqlVaultStore(sql),
      encryptionKey: key,
      providerFor: fakeBoat().providerFor,
      admitModalLaunch: admitBoat,
      data: createSqlData(sql),
    },
  });
  const owner = await serviceToken(people.owner);
  const outsider = await serviceToken(people.member, people.otherOrg);
  const sameOrgMember = await serviceToken(people.member);
  const request = (path: string, credential: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    route(
      new Request(PUBLIC_URL + path, {
        headers: { authorization: `Bearer ${credential}` },
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const golden = (
    await db.query<{ id: string }>(
      `insert into goldens
    (org_id,owner_id,name,visibility,provider,modal_workspace,modal_environment,modal_app_id,provider_snapshot_id,config)
    values($1,$2,'actor','org','modal','app:ap-test','main','ap-test','actor-snapshot',(select config from goldens where id=$3)) returning id`,
      [people.org, people.owner, fixture.sharedGoldenId],
    )
  ).rows[0]!.id;
  const { item } = await templates.command({ userId: people.owner, orgs: [{ orgId: people.org }] }, "create", {
    org: people.org,
    name: "child",
    scope: "personal",
    definition: {
      goldenId: fixture.sharedGoldenId,
      provider: "boat",
      harness: "codex",
      modelAccount: { id: fixture.openaiCredentialId, version: 1 },
    },
  });
  const templateId = (item as { id: string }).id;
  const input = {
    externalRef: "actor",
    provider: "modal",
    entrypoint: ["/home/user/actor"],
    goldenId: golden,
    allowedChildTemplates: [templateId],
  };
  const base = ops.create.route.path;
  const accountIds = await db.query<{ id: string; scope: string }>(
    `with outsider as (
       insert into credentials(scope,owner_id,kind,value_enc)
       select 'org',$1,kind,value_enc from credentials where id=$2 returning id
     )
     select id,scope::text from credentials where kind='claude_oauth'
     union all select id,'outside' from outsider`,
    [people.otherOrg, fixture.openaiCredentialId],
  );
  const account = (scope: string) => accountIds.rows.find((row) => row.scope === scope)!.id;
  expect((await request(base, owner, { ...input, provider: "boat" }))?.status).toBe(400);
  const invalidAccounts = ["user", "outside"].map((scope) => ({ modelAccountIds: [account(scope)] }));
  for (const invalid of invalidAccounts) {
    const refused = await request(base, owner, { ...input, ...invalid });
    expect(refused?.status).toBe(400);
    expect(await refused?.json()).toMatchObject({ error: { code: "invalid" } });
  }
  const settings = { orgSubscriptionAccess: true, modelAccountIds: [fixture.openaiCredentialId] };
  const created = await request(base, owner, { ...input, ...settings });
  expect(created?.status).toBe(201);
  const actor = ops.create.output.parse(await created?.json());
  expect(actor).toMatchObject({ allowedChildTemplates: [templateId], ...settings });
  const path = `${base}/${actor.id}`;
  expect((await request(path, outsider))?.status).toBe(404);
  expect(ops.get.output.parse(await (await request(path, sameOrgMember))?.json())).toEqual(actor);
  expect(ops.list.output.parse(await (await request(base, owner))?.json())).toEqual({ agents: [actor] });
  const accountsPath = `${path}/accounts`;
  const picks = { modelAccountIds: [account("org"), fixture.openaiCredentialId] };
  expect((await request(accountsPath, sameOrgMember, picks))?.status).toBe(403);
  for (const invalid of invalidAccounts) {
    const refused = await request(accountsPath, owner, invalid);
    expect(refused?.status).toBe(400);
    expect(await refused?.json()).toMatchObject({ error: { code: "invalid" } });
  }
  const admin = await serviceToken(people.admin);
  const updated = await request(accountsPath, admin, { ...picks, orgSubscriptionAccess: false });
  expect(updated?.status).toBe(200);
  expect(ops.updateAccounts.output.parse(await updated?.json())).toMatchObject({
    ...picks,
    orgSubscriptionAccess: false,
  });
  expect((await request(accountsPath, owner, { orgSubscriptionAccess: true }))?.status).toBe(200);
  expect(await (await request(path, owner))?.json()).toMatchObject({ ...settings, ...picks });
  const event = { idempotencyKey: "event-replay-key", type: "example", payload: { count: 1 } };
  expect((await request(`${path}/events`, sameOrgMember, event))?.status).toBe(403);
  const queued = ops.enqueueEvent.output.parse(await (await request(`${path}/events`, owner, event))?.json());
  expect(await (await request(`${path}/events`, owner, event))?.json()).toEqual(queued);
  expect((await db.query("select id from jobs where kind='durable_wake'")).rows).toHaveLength(1);

  const store = durableStore(sql, key, jobs);
  await store.transaction(async (tx) => store.set(tx, (await store.read(tx, actor, true))!, "running"));
  const bearer = token(key, actor, 0);
  const sibling = ops.create.output.parse(
    await (await request(base, owner, { ...input, externalRef: "sibling" }))?.json(),
  );
  await store.transaction(async (tx) => store.set(tx, (await store.read(tx, sibling, true))!, "running"));
  const badBearer = bearer.replace(actor.id, sibling.id);
  expect((await request(ops.selfEmit.route.path, badBearer, { type: "spoofed", payload: null }))?.status).toBe(401);
  const alarm = { alarmKey: "timer", wakeAt: "2100-01-01T00:00:00Z" };
  const scheduled = ops.selfAlarm.output.parse(await (await request(ops.selfAlarm.route.path, bearer, alarm))?.json());
  const rescheduled = ops.selfAlarm.output.parse(
    await (await request(ops.selfAlarm.route.path, bearer, alarm))?.json(),
  );
  expect(rescheduled.id).not.toBe(scheduled.id);
  expect(await jobs.claim(DURABLE_ALARM, crypto.randomUUID(), 30, 1)).toBeUndefined();
  expect((await request(ops.selfIdle.route.path, bearer, undefined, "POST"))?.status).toBe(409);
  expect(
    (await request(ops.selfSpawnChild.route.path, bearer, { templateId: golden, idempotencyKey: event.idempotencyKey }))
      ?.status,
  ).toBe(403);
  const childRequest = {
    templateId,
    idempotencyKey: "child-replay-key",
    prompt: "Report completion",
    stopOnIdleSeconds: 60,
  };
  const child = ops.selfSpawnChild.output.parse(
    await (await request(ops.selfSpawnChild.route.path, bearer, childRequest))?.json(),
  );
  expect(await (await request(ops.selfSpawnChild.route.path, bearer, childRequest))?.json()).toEqual(child);
  expect(await first(db.query<{ sandbox_id: string }>("select sandbox_id from template_launch_requests"))).toEqual({
    sandbox_id: child.sandboxId,
  });
  expect((await db.query("select idle_stop_seconds from sandboxes where id=$1", [child.sandboxId])).rows).toEqual([
    { idle_stop_seconds: 60 },
  ]);
  expect(
    (await request(ops.selfSpawnChild.route.path, bearer, { ...childRequest, stopOnIdleSeconds: 61 }))?.status,
  ).toBe(409);

  const quotaRequest = async (idempotencyKey: string, receipt: Record<string, string>) => {
    const requestKey = childKey(key, actor, idempotencyKey);
    const digest = hash(
      JSON.stringify({
        id: templateId,
        org: actor.orgId,
        prompt: childRequest.prompt,
        requestKey,
        stopOnIdleSeconds: 60,
      }),
    );
    await db.query(
      `insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id,state,result)
       select org_id,actor_id,$1,$2,template_id,revision_id,manifest,gen_random_uuid(),$3,$4::jsonb
       from template_launch_requests where sandbox_id=$5`,
      [requestKey, digest, receipt.state, JSON.stringify(receipt), child.sandboxId],
    );
    return () => request(ops.selfSpawnChild.route.path, bearer, { ...childRequest, idempotencyKey });
  };
  const failed = { state: "failed", failureCode: "account_low_quota" };
  const refused = await quotaRequest("child-quota-replay", {
    ...failed,
    vaultCode: "account_low_quota",
    message: "Account detail",
  });
  const result = await quotaRequest("child-quota-receipt", failed);
  for (const replay of [refused, refused, result]) {
    const response = await replay();
    expect([response?.status, await response?.json()]).toEqual([
      409,
      { error: { code: "account_low_quota", message: "The child template's model account has insufficient quota." } },
    ]);
  }
  expect(ops.selfSpawnChild.errors).toContain("account_low_quota");
  const pending = await quotaRequest("child-pending-receipt", { ...failed, state: "claimed" });
  expect((await pending())?.status).toBe(503);
  const denied = { state: "failed", failureCode: "no_credentials", id: crypto.randomUUID() };
  const definite = await quotaRequest("child-denied-receipt", denied);
  for (const replay of [definite, definite]) {
    const response = await replay();
    expect([response?.status, await response?.json()]).toMatchObject([422, { error: { code: "start_failed" } }]);
  }
  expect(ops.selfSpawnChild.errors).toContain("start_failed");
  const started = await quotaRequest("child-started-receipt", { ...denied, id: child.sandboxId });
  expect((await started())?.status).toBe(503);
  const undecided = await quotaRequest("child-denied-pending", { ...denied, state: "claimed" });
  expect((await undecided())?.status).toBe(503);

  const secret = "fixture";
  await db.query(
    `insert into outbound_webhook_endpoints(org_id,url,secret_enc)
    values($1,'https://example.com',$3),($2,'https://example.com',$3)`,
    [people.org, people.otherOrg, await encryptSecret(secret, key)],
  );
  expect((await request(ops.selfEmit.route.path, bearer, { type: event.type, payload: event.payload }))?.status).toBe(
    200,
  );
  const claim = await jobs.claim("webhook", crypto.randomUUID(), 30, 1);
  expect(claim).toBeDefined();
  const deliveries: unknown[] = [];
  const hooks = createOutboundWebhooks(sql, key, PUBLIC_URL, {
    send: async (_url, body, headers) => {
      const timestamp = headers["Armada-Webhook-Timestamp"]!;
      expect(headers["Armada-Webhook-Signature"]).toBe(webhookSignature(secret, timestamp, claim!.id, body));
      deliveries.push(JSON.parse(body));
      return 200;
    },
  });
  await hooks.run(claim!, { signal: new AbortController().signal, canDispatch: async () => true });
  expect(deliveries).toEqual([
    expect.objectContaining({ type: "durable.actor.event", orgId: people.org, actorId: actor.id }),
  ]);
  expect((await db.query("select id from outbound_webhook_deliveries")).rows).toHaveLength(1);
  await store.transaction(async (tx) => store.eventStatus(tx, actor, queued.id, "acked"));
  expect(
    ops.selfIdle.output.parse(await (await request(ops.selfIdle.route.path, bearer, undefined, "POST"))?.json()),
  ).toEqual({ status: "draining" });
  const archivePath = `${path}/archive`;
  expect((await request(archivePath, sameOrgMember, undefined, "POST"))?.status).toBe(403);
  const archive = await request(archivePath, admin, undefined, "POST");
  expect(ops.archive.output.parse(await archive?.json())).toEqual({ id: actor.id, status: "archived" });
  expect(await (await request(archivePath, admin, undefined, "POST"))?.json()).toEqual({
    id: actor.id,
    status: "archived",
  });
  expect((await request(ops.selfAlarm.route.path, bearer, alarm))?.status).toBe(401);
  expect(await first(db.query<{ status: string }>("select status from durable_agent_alarms"))).toEqual({
    status: "canceled",
  });
  expect(
    (await db.query("select id from jobs where kind=$1 and idem_key like $2", [DURABLE_WAKE, `%archive:${actor.id}%`]))
      .rows,
  ).toHaveLength(1);
});

test("a failed child's completion reason is a closed code, never native text", () => {
  expect(childFailureReason("usage_limit_exceeded")).toBe("usage_limit_exceeded");
  expect(childFailureReason("turn_start_failed:turn_start")).toBe("turn_start_failed");
  expect(childFailureReason("Plan limit reached for sk-private on project secret")).toBe("harness_failed");
  expect(childFailureReason(undefined)).toBe("harness_failed");
});

test.each(["self-finish", "Boat stop", "Modal stop", "terminal turn then stop", "failed turn then stop"] as const)(
  "a child %s atomically enqueues one signed-parent completion and wake",
  async (trigger) => {
    const { db, people, sharedGoldenId } = await seeded();
    const sql = bunLikeSql(db);
    const key = ENCRYPTION_KEY;
    const store = durableStore(sql, key);
    const jobs = createJobsStore(sql, key);
    const actor = { id: crypto.randomUUID(), orgId: people.org, ownerId: people.owner };
    const child = crypto.randomUUID();
    const templateId = crypto.randomUUID();
    const requestKey = childKey(key, actor, child);
    const provider = trigger === "Modal stop" ? "modal" : "boat";
    const goldenId = provider === "modal" ? await runtimeFixtureGolden(db, people, provider) : sharedGoldenId;
    await db.query(
      `insert into durable_agents(id,org_id,owner_id,external_ref,provider,entrypoint,volume_name,actor_token_hash,allowed_child_templates)
    values($1,$2,$3,'parent','modal','["actor"]','parent-volume',$4,array[$5::uuid])`,
      [actor.id, actor.orgId, people.owner, hash(token(key, actor, 0)), templateId],
    );
    await db.query(
      `insert into sandboxes(id,provider,provider_sandbox_id,golden_id,org_id,owner_id,harness,status,boat_runtime,runtime_transport)
    values($1,$5,'child-provider-id',$2,$3,$4,'codex','ready',$6,$7)`,
      [
        child,
        goldenId,
        people.org,
        people.owner,
        provider,
        provider === "boat",
        provider === "modal" ? "dialout" : null,
      ],
    );
    await db.query(
      `with template as (
      insert into launch_templates(id,org_id,owner_id,scope,name) values($6,$1,$2,'personal','child') returning id
    ), revision as (
      insert into launch_template_revisions(template_id,revision,definition,digest,created_by)
      select id,1,'{}',$3,$2 from template returning id,template_id
    ) insert into template_launch_requests(org_id,actor_id,client_key,digest,template_id,revision_id,manifest,sandbox_id)
      select $1,$2,$4,$3,template_id,id,'{}',$5 from revision`,
      [people.org, people.owner, hash(child), requestKey, child, templateId],
    );
    expect(await store.read(sql, actor)).toMatchObject({ status: "sleeping" });
    const turnFailed = trigger === "failed turn then stop";
    if (trigger === "terminal turn then stop" || turnFailed) {
      const enrolments = createRuntimeEnrolments(sql, key);
      const ticket = await enrolments.issue({ sandboxId: child, ownerId: people.owner, configuration: {} });
      const session = await enrolments.enrol(ticket.enrolmentToken);
      const terminal = {
        id: crypto.randomUUID(),
        promptId: crypto.randomUUID(),
        at: 1,
        kind: "prompt",
        status: turnFailed ? "failed" : "finished",
        text: "done",
        ...(turnFailed ? { reason: "usage_limit_exceeded" } : {}),
      };
      expect(
        await createRuntimeEvents(enrolments, key).append(session.runtimeToken, session.epoch, {
          sandboxId: child,
          generation: session.epoch,
          events: [{ sequence: 1, event: terminal }],
        }),
      ).toEqual({ acknowledgedSequence: 1 });
    }

    if (trigger === "self-finish") {
      await sql.transaction!((tx) => requestSandboxFinish(tx, key, child, people.owner));
    } else {
      await sql.transaction!(async (tx) => {
        const stop = await first(
          tx.query<{ generation: string }>(
            "update sandboxes set status='stopping',stop_requested_at=now() where id=$1 returning lifecycle_generation::text as generation",
            [child],
          ),
        );
        if (provider === "modal") await enqueueModalStop(tx, child, stop!.generation);
        else await enqueueBoatStop(tx, child, stop!.generation);
      });
      if (provider === "modal") {
        const modal = {
          ...fakeBoat().provider,
          id: "modal" as const,
          runtimeStopMachine: async ({ generation }: { generation: number }) => ({
            physical: { machineId: "child-provider-id", generation },
            stopped: true,
            machine: { stop: async () => null },
          }),
        };
        expect((await runClaimedStop(sql, async () => modal)).result.status).toBe("done");
      } else {
        expect(await runBoatStop(sql, archivedBoat())).toBe("done");
      }
    }

    const status = trigger === "self-finish" ? "stopping" : "stopped";
    expect(await first(db.query<{ status: string }>("select status from sandboxes where id=$1", [child]))).toEqual({
      status,
    });
    const { rows: events } = await db.query<{ id: string; payload_enc: Uint8Array<ArrayBuffer> }>(
      "select id, actor_id, idempotency_key, event_type, payload_enc from durable_agent_events",
    );
    expect(events).toEqual([
      expect.objectContaining({
        actor_id: actor.id,
        idempotency_key: hash(`child:${child}`),
        event_type: "child.completed",
      }),
    ]);
    expect(await store.unseal(events[0]!.payload_enc)).toEqual({
      sandboxId: child,
      status: trigger === "terminal turn then stop" ? "finished" : turnFailed ? "failed" : status,
      ...(turnFailed ? { reason: "usage_limit_exceeded" } : {}),
    });
    expect(await jobs.claim(DURABLE_WAKE, crypto.randomUUID(), 30, 8)).toMatchObject({
      payload: { id: actor.id, orgId: actor.orgId, eventId: events[0]!.id },
    });
    expect(await jobs.claim(DURABLE_WAKE, crypto.randomUUID(), 30, 8)).toBeUndefined();
  },
);

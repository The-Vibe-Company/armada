import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@armada/agent-runtime";
import { DelegatedAuthority, encryptSecret, type Sql } from "@armada/core/server";
import { assembleServer } from "../src/modules.ts";
import { ingressRequest, withRequestBodyCeiling } from "../src/request-body-ceiling.ts";
import { createRuntimeEnrolments } from "../src/runtime-enrolment.ts";
import type { ServerServices } from "../src/server-services.ts";
import { rowOnlyConnection } from "./row-only-database.ts";
import { ENCRYPTION_KEY } from "./support.ts";

const connection = rowOnlyConnection();

async function fixture(provider: "boat" | "modal" = "boat") {
  const db = await connection();
  const people = { org: crypto.randomUUID(), owner: crypto.randomUUID(), member: crypto.randomUUID() };
  // Enrolment needs sandbox ownership and membership, not model/provider credentials.
  await db.query("insert into auth.users(id) values($1),($2)", [people.owner, people.member]);
  await db.query("insert into orgs(id,name) values($1,'Runtime enrolment')", [people.org]);
  await db.query("insert into members(org_id,user_id,role) values($1,$2,'member'),($1,$3,'member')", [
    people.org,
    people.owner,
    people.member,
  ]);
  await db.query(
    `insert into goldens(org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,
      modal_workspace,modal_environment,modal_app_id)
    select $1,$2,'enrolment-source','private',p,'master','image',
      case when p='modal' then 'workspace' end,case when p='modal' then 'main' end,case when p='modal' then 'app' end
    from (values ($3::sandbox_provider)) as target(p)`,
    [people.org, people.owner, provider],
  );
  const id = crypto.randomUUID();
  await db.query(
    `insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,boat_runtime,runtime_transport)
   select $1,id,org_id,owner_id,$3::sandbox_provider,'runtime-native','codex','ready',
    $3::sandbox_provider='boat',case when $3::sandbox_provider='modal' then 'dialout' end from goldens
   where owner_id=$2 and visibility='private' limit 1`,
    [id, people.owner, provider],
  );
  const sql: Sql = {
    query: (q, v) => db.query(q, v),
    transaction: (work) => db.transaction((tx) => work({ query: (q, v) => tx.query(q, v) })),
  };
  const service = () => createRuntimeEnrolments(sql, ENCRYPTION_KEY);
  const request = async (path: string, bearer: string, epoch?: string, protocol?: string) => {
    const response = await service().route(
      new Request(`https://armada.example/api/runtime/${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(epoch ? { "x-armada-runtime-epoch": epoch } : {}),
          ...(protocol !== undefined ? { "x-armada-runtime-protocol": protocol } : {}),
        },
      }),
    );
    if (!response) throw Error("missing_runtime_route");
    return response;
  };
  return {
    db,
    sql,
    people,
    id,
    service,
    request,
    issue: (configuration = { marker: "offline-bootstrap" }) =>
      service().issue({ sandboxId: id, ownerId: people.owner, configuration }),
  };
}

test("enrolment tells a runtime with application secrets to skip relay and keeps its command session live", async () => {
  const f = await fixture("modal");
  await f.db.query("update sandboxes set application_secret_tainted=true where id=$1", [f.id]);
  const ticket = await f.issue();
  const response = await f.request("enrol", ticket.enrolmentToken);
  const session = (await response.json()) as { relayDisabled?: boolean; runtimeToken: string; epoch: string };
  expect(session.relayDisabled).toBe(true);
  expect((await f.request("session", session.runtimeToken, session.epoch)).status).toBe(200);
});

// One owner for one-use exchange, durable replay and replacement fencing: real route + SQL migrations.
test("enrolment is single-use across replicas and replacement epochs fence every prior session", async () => {
  const f = await fixture();
  const { enrolmentToken } = await f.issue();
  const before = (
    await f.db.query<{ enrolment_hash: string; configuration_enc: Uint8Array }>(
      "select enrolment_hash,configuration_enc from runtime_enrolments",
    )
  ).rows[0];
  expect(before?.enrolment_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(before?.enrolment_hash).not.toBe(enrolmentToken);
  expect(Buffer.from(before?.configuration_enc ?? []).includes(Buffer.from("offline-bootstrap"))).toBe(false);
  const replies = await Promise.all([f.request("enrol", enrolmentToken), f.request("enrol", enrolmentToken)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
  const response = replies.find((r) => r.status === 200);
  expect(response?.headers.get("cache-control")).toBe("no-store");
  const first = (await response?.json()) as { epoch: string; runtimeToken: string; configuration: unknown };
  expect(first).not.toHaveProperty("relayDisabled");
  expect(first.configuration).toEqual({ marker: "offline-bootstrap" });
  expect(first.epoch).toBe("1");
  const after = (
    await f.db.query<{ enrolment_hash: null; configuration_enc: null; runtime_hash: string }>(
      "select enrolment_hash,configuration_enc,runtime_hash from runtime_enrolments",
    )
  ).rows[0];
  expect(after).toMatchObject({ enrolment_hash: null, configuration_enc: null });
  expect(after?.runtime_hash).not.toBe(first.runtimeToken);
  expect((await f.request("session", first.runtimeToken, first.epoch)).status).toBe(200);
  expect((await f.request("session", first.runtimeToken, "2")).status).toBe(401);
  const secondTicket = await f.issue({ marker: "fresh-on-resume" });
  expect((await f.request("session", first.runtimeToken, first.epoch)).status).toBe(401);
  const second = await f.service().enrol(secondTicket.enrolmentToken);
  expect(second.epoch).toBe("2");
  expect(second.configuration).toEqual({ marker: "fresh-on-resume" });
  expect(second.runtimeToken).not.toBe(first.runtimeToken);
  expect((await f.request("session", second.runtimeToken, first.epoch)).status).toBe(401);
  expect((await f.request("session", second.runtimeToken, second.epoch)).status).toBe(200);
  await expect(f.service().enrol(secondTicket.enrolmentToken)).rejects.toThrow("runtime_enrolment_denied");
  await expect(f.service().issue({ sandboxId: f.id, ownerId: f.people.member, configuration: {} })).rejects.toThrow(
    "runtime_enrolment_denied",
  );
});

test("durable actor enrolment refuses a previously pinned account after it becomes personal", async () => {
  const f = await fixture("modal");
  const account = crypto.randomUUID();
  await f.db.query("insert into credentials(id,scope,owner_id,kind,value_enc) values($1,'org',$2,'openai',$3)", [
    account,
    f.people.org,
    await encryptSecret("fixture-key", ENCRYPTION_KEY),
  ]);
  const issue = () =>
    f.service().issue({
      sandboxId: f.id,
      ownerId: f.people.owner,
      configuration: { marker: "offline-bootstrap", durableActorAccountPins: [{ id: account, version: 1 }] },
    });
  const active = await issue();
  expect((await f.service().enrol(active.enrolmentToken)).configuration).toEqual({ marker: "offline-bootstrap" });
  const pending = await issue();
  await f.db.query("update members set role='admin' where user_id=$1 and org_id=$2", [f.people.owner, f.people.org]);
  await f.db.query("select public.make_model_account_private($1,$2,$3)", [f.people.owner, account, f.people.org]);
  expect((await f.request("enrol", pending.enrolmentToken)).status).toBe(401);
});

test("replacement ticket issue atomically fences a scoped parent's old bearer", async () => {
  const f = await fixture("modal");
  const authority = new DelegatedAuthority(f.sql, async () => {});
  const initial = await f.service().enrol((await f.issue()).enrolmentToken);
  await f.db.query("update sandboxes set visibility='private',access_owner_id=owner_id where id=$1", [f.id]);
  await f.db.query(
    `insert into armada_access_parents(id,kind,org_id,owner_id,sandbox_id,state)
     values($1,'sandbox',$2,$3,$1,'ready')`,
    [f.id, f.people.org, f.people.owner],
  );
  let bearer = "";
  await authority.installEpoch(
    f.id,
    {
      lifecycleGeneration: "1",
      physicalGeneration: initial.epoch,
      async deliver(token) {
        bearer = token;
        return { acknowledged: true };
      },
      async scrub() {
        throw Error("Unexpected delivery failure");
      },
    },
    { scopes: ["worker:stop"], goldenIds: [], credentialIds: [] },
  );
  const admit = () => authority.admit(bearer, { method: "finish" }, async () => true);
  const oldSession = () => f.request("session", initial.runtimeToken, initial.epoch);
  const issueWithFault = (fault: "parent locked" | "ticket write failed") =>
    createRuntimeEnrolments(
      {
        ...f.sql,
        transaction: (work) =>
          f.sql.transaction!((tx) =>
            work({
              async query(statement, values) {
                if (fault === "parent locked" && statement.endsWith("for update skip locked")) return { rows: [] };
                if (fault === "ticket write failed" && statement.startsWith("insert into public.runtime_enrolments"))
                  throw Error(fault);
                return tx.query(statement, values);
              },
            }),
          ),
      },
      ENCRYPTION_KEY,
    ).issue({ sandboxId: f.id, ownerId: f.people.owner, configuration: {} });
  await expect(issueWithFault("parent locked")).rejects.toThrow("runtime_enrolment_denied");
  await expect(admit()).resolves.toBe(true);
  expect((await oldSession()).status).toBe(200);
  await expect(issueWithFault("ticket write failed")).rejects.toThrow("ticket write failed");
  await expect(admit()).resolves.toBe(true);
  expect((await oldSession()).status).toBe(200);

  const ticket = await f.issue();
  expect((await oldSession()).status).toBe(401);
  await expect(admit()).rejects.toThrow("denied");
  const replacement = await f.service().enrol(ticket.enrolmentToken);
  expect(replacement.epoch).toBe("2");
  await expect(admit()).rejects.toThrow("denied");
});

test("enrolment refuses unsupported wire versions without spending the ticket", async () => {
  const f = await fixture();
  const { enrolmentToken } = await f.issue();
  for (const version of [
    String(Math.max(0, PROTOCOL_VERSION - 2)),
    String(PROTOCOL_VERSION + 1),
    `${PROTOCOL_VERSION}.0`,
    "",
  ]) {
    const refusal = await f.request("enrol", enrolmentToken, undefined, version);
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toEqual({ error: "runtime_protocol_unsupported" });
    expect(refusal.headers.get("cache-control")).toBe("no-store");
  }
  expect((await f.request("enrol", "invalid_ticket", undefined, "0")).status).toBe(401);
  const accepted = await f.request("enrol", enrolmentToken, undefined, String(PROTOCOL_VERSION));
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ epoch: "1", configuration: { marker: "offline-bootstrap" } });

  if (PROTOCOL_VERSION > 1) {
    const previous = await f.issue();
    expect((await f.request("enrol", previous.enrolmentToken, undefined, String(PROTOCOL_VERSION - 1))).status).toBe(
      200,
    );
  }
});

test("a live runtime outside the protocol window loses runtime and owner command authority", async () => {
  const f = await fixture();
  const enrolledVersion = Math.max(1, PROTOCOL_VERSION - 1);
  const outsideWindow = PROTOCOL_VERSION > 2 ? PROTOCOL_VERSION - 2 : PROTOCOL_VERSION + 1;
  const { enrolmentToken } = await f.issue();
  const setStoredProtocol = (version: number) =>
    f.db.query("update runtime_enrolments set runtime_protocol_version=$1 where sandbox_id=$2", [version, f.id]);

  await setStoredProtocol(outsideWindow);
  const authority = f.service();
  const { runtimeToken, epoch } = await authority.enrol(enrolmentToken, String(enrolledVersion));
  const ownerEpoch = () => authority.withOwner(f.id, f.people.owner, async (_tx, scope) => scope.epoch);

  expect(await ownerEpoch()).toBe(epoch);
  expect((await f.request("session", runtimeToken, epoch)).status).toBe(200);

  await setStoredProtocol(outsideWindow);
  expect((await f.request("session", runtimeToken, epoch)).status).toBe(401);
  await expect(ownerEpoch()).rejects.toThrow("runtime_enrolment_denied");
});

test("stop, lifecycle replacement and membership removal irreversibly revoke pending and active runtime authority", async () => {
  const f = await fixture();
  for (const change of ["stop", "lifecycle", "member"] as const) {
    const active = await f.service().enrol((await f.issue()).enrolmentToken);
    if (change === "stop") {
      await f.db.query("update sandboxes set status='stopped',stopped_at=now() where id=$1", [f.id]);
      await f.db.query("update sandboxes set status='ready',stopped_at=null where id=$1", [f.id]);
    } else if (change === "lifecycle") {
      await f.db.query("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [f.id]);
    } else {
      await f.db.query("delete from members where org_id=$1 and user_id=$2", [f.people.org, f.people.owner]);
      await f.db.query("insert into members(org_id,user_id,role) values($1,$2,'member')", [
        f.people.org,
        f.people.owner,
      ]);
    }
    expect((await f.request("session", active.runtimeToken, active.epoch)).status).toBe(401);
  }
  const pending = await f.issue();
  await f.db.query("update sandboxes set stop_requested_at=now() where id=$1", [f.id]);
  await f.db.query("update sandboxes set stop_requested_at=null where id=$1", [f.id]);
  await expect(f.service().enrol(pending.enrolmentToken)).rejects.toThrow("runtime_enrolment_denied");
  const expired = await f.issue();
  await f.db.query("update runtime_enrolments set enrolment_expires_at=now()-interval '1 second'");
  expect((await f.request("enrol", expired.enrolmentToken)).status).toBe(401);
  const failed = await f.issue();
  await f.db.query("update sandboxes set status='failed' where id=$1", [f.id]);
  await expect(f.service().enrol(failed.enrolmentToken)).rejects.toThrow("runtime_enrolment_denied");
});

test("runtime bootstrap SQL is service-only and private routes reject ambient/malformed tokens without disclosures", async () => {
  const f = await fixture();
  await f.issue();
  for (const role of ["anon", "authenticated"]) {
    const grants = await f.db.query<{ allowed: boolean }>(
      "select has_table_privilege($1,'public.runtime_enrolments','SELECT') as allowed",
      [role],
    );
    expect(grants.rows[0]?.allowed).toBe(false);
    const writes = await f.db.query<{ allowed: boolean }>(
      "select has_table_privilege($1,'public.runtime_enrolments','INSERT') as allowed",
      [role],
    );
    expect(writes.rows[0]?.allowed).toBe(false);
  }
  const denied = await f.request("enrol", "not-a-runtime-token");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ error: "runtime_enrolment_denied" });
  expect(denied.headers.get("cache-control")).toBe("no-store");
  expect(await f.service().route(new Request("https://armada.example/healthz"))).toBeNull();
  expect((await f.service().route(new Request("https://armada.example/api/runtime/enrol")))?.status).toBe(405);
  let mutation = false;
  await expect(
    f.service().withSession("not-a-runtime-token", "1", async () => {
      mutation = true;
    }),
  ).rejects.toThrow("runtime_enrolment_denied");
  expect(mutation).toBe(false);
});

test("launch-shaped publication cannot carry runtime authority to another generation", async () => {
  const f = await fixture();
  for (const change of ["ordinary", "expired", "jump", "missing-prompt", "stop"]) {
    await f.db.query(
      "update sandboxes set status='starting',stop_requested_at=null,activity_lease_id=$2,activity_until=now()+interval '2 minutes',task_prompt_id=null where id=$1",
      [f.id, crypto.randomUUID()],
    );
    const active = await f.service().enrol((await f.issue()).enrolmentToken);
    if (change === "expired")
      await f.db.query("update sandboxes set activity_until=now()-interval '1 second' where id=$1", [f.id]);
    await f.db.query(
      `update sandboxes set status='running',activity_lease_id=null,activity_until=null,
      lifecycle_generation=lifecycle_generation+$2,task_prompt_id=$3,stop_requested_at=$4 where id=$1`,
      [
        f.id,
        change === "jump" ? 2 : 1,
        change === "missing-prompt" ? null : "accepted",
        change === "stop" ? new Date().toISOString() : null,
      ],
    );
    expect((await f.request("session", active.runtimeToken, active.epoch)).status).toBe(401);
    expect(
      (await f.db.query("select runtime_hash from runtime_enrolments where sandbox_id=$1", [f.id])).rows[0],
    ).toEqual({ runtime_hash: null });
  }
  await f.db.query(
    "update sandboxes set status='starting',stop_requested_at=null,activity_lease_id=$2,activity_until=now()+interval '2 minutes' where id=$1",
    [f.id, crypto.randomUUID()],
  );
  const pending = await f.issue();
  await f.db.query(
    "update sandboxes set status='running',activity_lease_id=null,activity_until=null,lifecycle_generation=lifecycle_generation+1,task_prompt_id='accepted' where id=$1",
    [f.id],
  );
  expect((await f.request("enrol", pending.enrolmentToken)).status).toBe(401);
  expect(
    (await f.db.query("select enrolment_hash,configuration_enc from runtime_enrolments where sandbox_id=$1", [f.id]))
      .rows[0],
  ).toEqual({ enrolment_hash: null, configuration_enc: null });
});

test("a session check waits for the runtime slot before it takes a connection", async () => {
  const f = await fixture();
  const session = await f.service().enrol((await f.issue()).enrolmentToken);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const queries: string[] = [];
  const gated = createRuntimeEnrolments(
    {
      query: (q, v) => {
        queries.push(q);
        return f.sql.query(q, v);
      },
      transaction: () => Promise.reject(Error("a session check opens no transaction")),
    },
    ENCRYPTION_KEY,
    {
      slot: async (work) => {
        entered.resolve();
        await gate.promise;
        return work();
      },
    },
  );
  const response = gated.route(
    new Request("https://armada.example/api/runtime/session", {
      method: "POST",
      headers: { authorization: `Bearer ${session.runtimeToken}`, "x-armada-runtime-epoch": session.epoch },
    }),
  );
  await entered.promise;
  expect(queries).toEqual([]);
  gate.resolve();
  expect((await response)?.status).toBe(200);
  expect(queries).toHaveLength(1);
});

test("mounted enrol POST sets a bounded 20 s idle timeout on the ingress request before async work while exclusions keep defaults", async () => {
  const f = await fixture();
  let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let entered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const gatedSql: Sql = {
    query: (q, v) => f.sql.query(q, v),
    transaction: async (work) => {
      entered?.resolve();
      if (gate) await gate.promise;
      return f.sql.transaction!(work);
    },
  };
  const runtimeEnrolments = createRuntimeEnrolments(gatedSql, ENCRYPTION_KEY);
  const configured: { request: Request; wrapped: boolean; seconds: number }[] = [];
  let currentIngress: Request | undefined;
  const routes = assembleServer({
    env: {},
    sql: gatedSql,
    config: { encryptionKey: ENCRYPTION_KEY, publicUrl: "https://armada.example" },
    runtimeEnrolments,
    modelAuth: {},
    runtimeEvents: { route: async () => null },
    langfuse: { route: () => async () => null },
    runtimeCommands: { route: async () => null },
    delegatedAccess: { scopedToolsRoute: async () => null },
    relayPreview: { route: async () => null },
    outputs: { route: () => async () => null },
    webhooks: { route: () => async () => null },
    mcp: { route: async () => null },
    control: {},
    options: {},
    handlerOptions: { supabase: { supabaseUrl: "https://supabase.test", anonKey: "anon" } },
  } as unknown as ServerServices).mounts((request, seconds) => {
    configured.push({ request: ingressRequest(request), wrapped: request !== currentIngress, seconds });
  });
  const dispatch = (request: Request) => {
    currentIngress = request;
    return withRequestBodyCeiling(request, 1024, async (bounded) => {
      for (const route of routes) {
        const answer = await route(bounded);
        if (answer) return answer;
      }
      return new Response(null, { status: 404 });
    });
  };

  // Initial enrol POST configures the 20 s idle bound before awaiting SQL work.
  const ticket = await f.issue();
  entered = Promise.withResolvers<void>();
  gate = Promise.withResolvers<void>();
  const enrolRequest = new Request("https://armada.example/api/runtime/enrol", {
    method: "POST",
    headers: {
      authorization: `Bearer ${ticket.enrolmentToken}`,
      "x-armada-runtime-protocol": String(PROTOCOL_VERSION),
    },
  });
  const pending = dispatch(enrolRequest);
  let enrolledResponse: Response;
  try {
    await entered.promise;
    expect(configured).toEqual([{ request: enrolRequest, wrapped: false, seconds: 20 }]);
  } finally {
    gate.resolve();
    enrolledResponse = await pending;
  }
  expect(enrolledResponse.status).toBe(200);
  expect(enrolledResponse.headers.get("cache-control")).toBe("no-store");
  const session = (await enrolledResponse.json()) as { runtimeToken: string; epoch: string };
  entered = undefined;
  gate = undefined;

  // Chunked requests wrapped by the body ceiling still resolve to the original ingress Request.
  configured.length = 0;
  const chunkedTicket = await f.issue();
  const chunkedRequest = new Request("https://armada.example/api/runtime/enrol", {
    method: "POST",
    headers: {
      authorization: `Bearer ${chunkedTicket.enrolmentToken}`,
      "x-armada-runtime-protocol": String(PROTOCOL_VERSION),
    },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  const chunkedResponse = await dispatch(chunkedRequest);
  expect(chunkedResponse.status).toBe(200);
  expect(configured).toEqual([{ request: chunkedRequest, wrapped: true, seconds: 20 }]);
  const active = (await chunkedResponse.json()) as { runtimeToken: string; epoch: string };

  // Exclusions and earlier rejection edges never extend the HTTP idle timeout.
  configured.length = 0;
  const sessionCheck = await dispatch(
    new Request("https://armada.example/api/runtime/session", {
      method: "POST",
      headers: {
        authorization: `Bearer ${active.runtimeToken}`,
        "x-armada-runtime-epoch": active.epoch,
      },
    }),
  );
  expect(sessionCheck.status).toBe(200);

  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    const wrongMethod = await dispatch(new Request("https://armada.example/api/runtime/enrol", { method }));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    expect(wrongMethod.headers.get("cache-control")).toBe("no-store");
  }

  expect((await dispatch(new Request("https://armada.example/healthz"))).status).toBe(404);
  expect(
    (await dispatch(new Request("https://armada.example/api/runtime/enrol/extra", { method: "POST" }))).status,
  ).toBe(404);

  for (const headers of [
    {},
    { authorization: "Bearer not-a-runtime-token" },
    { authorization: `Bearer ${session.runtimeToken}` },
  ] as Record<string, string>[]) {
    const refused = await dispatch(
      new Request("https://armada.example/api/runtime/enrol", { method: "POST", headers }),
    );
    expect(refused.status).toBe(401);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(await refused.json()).toEqual({ error: "runtime_enrolment_denied" });
  }

  const oversized = await dispatch(
    new Request("https://armada.example/api/runtime/enrol", {
      method: "POST",
      headers: {
        authorization: `Bearer ${(await f.issue()).enrolmentToken}`,
        "content-length": "2048",
      },
    }),
  );
  expect(oversized.status).toBe(413);
  expect(configured).toEqual([]);
});

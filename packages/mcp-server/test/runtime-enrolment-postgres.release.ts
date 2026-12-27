// This contract must never silently skip in release validation.
if (!process.env.ARMADA_TEST_POSTGRES_URL) throw new Error("ARMADA_TEST_POSTGRES_URL is required");

import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@armada/agent-runtime";
import { sha256Hex } from "@armada/auth";
import { encryptSecret } from "@armada/core/server";
import { SQL } from "bun";
import { resolveDurableActorAccounts } from "../src/durable-agents-accounts.ts";
import { createRuntimeEnrolments, RuntimeEnrolmentDenied } from "../src/runtime-enrolment.ts";
import { sqlOver } from "../src/sql.ts";

// Release validation supplies an already migrated disposable database.
const url = process.env.ARMADA_TEST_POSTGRES_URL ?? "";
const key = Buffer.alloc(32, 9).toString("base64");

function authority(connection: SQL, failOnLockConflict = false) {
  return createRuntimeEnrolments(
    sqlOver({
      unsafe: (q, v) => connection.unsafe(q, v),
      begin: (work) =>
        connection.begin((tx) =>
          work({
            unsafe: (q, v) =>
              tx.unsafe(
                failOnLockConflict && /\bfor (?:no key update|update|key share|share)(?: of \w+)?$/i.test(q)
                  ? `${q} nowait`
                  : q,
                v,
              ),
          }),
        ),
    }),
    key,
  );
}

test("runtime sessions share an owner's membership fence and conflict with role changes and removal", async () => {
  const admin = new SQL(url, { max: 1 });
  const runtime = new SQL(url, { max: 1 });
  const peer = new SQL(url, { max: 1 });
  const owner = crypto.randomUUID();
  const org = crypto.randomUUID();
  const golden = crypto.randomUUID();
  const sandboxes: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
  const service = authority(runtime);
  const other = authority(peer, true);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let held: Promise<void> | undefined;
  let admission: Promise<unknown> | undefined;
  try {
    await admin.unsafe("insert into auth.users(id) values($1)", [owner]);
    await admin.unsafe("insert into orgs(id,name) values($1,'runtime-lock-race')", [org]);
    await admin.unsafe("insert into members(org_id,user_id,role) values($1,$2,'member')", [org, owner]);
    await admin.unsafe(
      "insert into goldens(id,org_id,owner_id,name,visibility,config) values($1,$2,$3,'runtime-lock-race','private','{}')",
      [golden, org, owner],
    );
    const sessions = [];
    for (const sandbox of sandboxes) {
      await admin.unsafe(
        "insert into sandboxes(id,golden_id,org_id,owner_id,boat_id,harness,status) values($1,$2,$3,$4,$5,'codex','ready')",
        [sandbox, golden, org, owner, `race-${sandbox}`],
      );
      const runtimeToken = `armada_runtime_${crypto.randomUUID().replaceAll("-", "").repeat(2)}`;
      await admin.unsafe(
        `insert into runtime_enrolments(sandbox_id,lifecycle_generation,epoch,runtime_hash,runtime_protocol_version)
         select id,lifecycle_generation,1,$2,$3 from sandboxes where id=$1`,
        [sandbox, await sha256Hex(runtimeToken), PROTOCOL_VERSION],
      );
      sessions.push(runtimeToken);
    }
    const [first, second] = sessions;
    if (!first || !second) throw new Error("expected two enrolled runtimes");
    held = service.withSession(first, "1", async () => {
      entered.resolve();
      await finish.promise;
    });
    await Promise.race([entered.promise, held]);
    const admitPeer = () => other.withSession(second, "1", async (_tx, scope) => scope.sandboxId);
    expect(await admitPeer()).toBe(sandboxes[1]);
    finish.resolve();
    await held;

    await admin.begin(async (tx) => {
      await tx.unsafe("savepoint role_edit");
      await tx.unsafe("update members set role='admin' where org_id=$1 and user_id=$2", [org, owner]);
      await expect(admitPeer()).rejects.toMatchObject({ errno: "55P03" });
      await tx.unsafe("rollback to savepoint role_edit");
    });
    const pid = Number((await peer.unsafe("select pg_backend_pid() as pid"))[0].pid);
    await peer.unsafe("set statement_timeout='5s'");
    await admin.unsafe("set statement_timeout='5s'");
    await admin.begin(async (tx) => {
      await tx.unsafe("select user_id from members where org_id=$1 and user_id=$2 for update", [org, owner]);
      admission = authority(peer)
        .withSession(second, "1", async (_tx, scope) => scope.sandboxId)
        .catch((error: unknown) => error);
      let blocked = false;
      for (let attempt = 0; attempt < 1000 && !blocked; attempt++) {
        blocked = (await tx.unsafe("select cardinality(pg_blocking_pids($1))>0 as blocked", [pid]))[0].blocked;
      }
      expect(blocked).toBe(true);
      await tx.unsafe("delete from members where org_id=$1 and user_id=$2", [org, owner]);
    });
    expect(await admission).toBeInstanceOf(RuntimeEnrolmentDenied);
  } finally {
    finish.resolve();
    await Promise.allSettled([held, admission]);
    await admin.unsafe("delete from sandboxes where id in ($1,$2)", sandboxes);
    await admin.unsafe("delete from goldens where id=$1", [golden]);
    await admin.unsafe("delete from members where org_id=$1", [org]);
    await admin.unsafe("delete from mcp_invalidations where org_id=$1", [org]);
    await admin.unsafe("delete from orgs where id=$1", [org]);
    await admin.unsafe("delete from auth.users where id=$1", [owner]);
    await Promise.all([admin.close(), runtime.close(), peer.close()]);
  }
});

for (const change of [
  "unchanged",
  "rotated",
  "revoked",
  "expired",
  "ticket expired",
  "sandbox expired",
  "generation changed",
  "configuration replaced",
  "stop requested",
] as const) {
  test(`durable enrolment waits before locking the sandbox during reservation (${change})`, async () => {
    const writer = new SQL(url, { max: 1 });
    const runtime = new SQL(url, { max: 1 });
    const service = authority(runtime);
    const owner = crypto.randomUUID();
    const org = crypto.randomUUID();
    const golden = crypto.randomUUID();
    const sandbox = crypto.randomUUID();
    const account = crypto.randomUUID();
    let exchange: Promise<number | undefined> | undefined;
    try {
      await writer.unsafe("insert into auth.users(id) values($1)", [owner]);
      await writer.unsafe("insert into orgs(id,name) values($1,'durable-race')", [org]);
      await writer.unsafe("insert into members(org_id,user_id,role) values($1,$2,'member')", [org, owner]);
      await writer.unsafe(
        `insert into goldens(id,org_id,owner_id,name,visibility,provider,provider_sandbox_id,provider_snapshot_id,
          modal_workspace,modal_environment,modal_app_id,config)
          values($1,$2,$3,'durable-race','private','modal','master','image','workspace','main','app','{}')`,
        [golden, org, owner],
      );
      await writer.unsafe(
        `insert into sandboxes(id,golden_id,org_id,owner_id,provider,provider_sandbox_id,harness,status,runtime_transport)
         values($1,$2,$3,$4,'modal',$5,'codex','ready','dialout')`,
        [sandbox, golden, org, owner, `race-${sandbox}`],
      );
      await writer.unsafe(
        `insert into durable_agents(org_id,owner_id,golden_id,external_ref,provider,entrypoint,volume_name,actor_token_hash,
          active_sandbox_id,org_subscription_access,status)
         values($1,$2,$3,'fixture-actor','modal','["/home/user/actor"]',$4,$5,$6,true,'waking')`,
        [org, owner, golden, `race-${sandbox}`, await sha256Hex(sandbox), sandbox],
      );
      await writer.unsafe("insert into credentials(id,scope,owner_id,kind,value_enc) values($1,'org',$2,'openai',$3)", [
        account,
        org,
        await encryptSecret("fixture", key),
      ]);
      const { pins } = await resolveDurableActorAccounts(sqlOver({ unsafe: (q, v) => writer.unsafe(q, v) }), key, org, {
        enabled: true,
        accountIds: [],
      });
      expect(pins).toEqual([{ id: account, version: 1 }]);
      const ticket = await service.issue({
        sandboxId: sandbox,
        ownerId: owner,
        configuration: { durableActorAccountPins: pins },
      });
      const enrol = async () =>
        (
          await service.route(
            new Request("https://armada.example/api/runtime/enrol", {
              method: "POST",
              headers: {
                authorization: `Bearer ${ticket.enrolmentToken}`,
                "x-armada-runtime-protocol": String(PROTOCOL_VERSION),
              },
            }),
          )
        )?.status;
      const pid = Number((await runtime.unsafe("select pg_backend_pid() as pid"))[0].pid);
      await runtime.unsafe("set statement_timeout='5s'");
      let blocked = false;
      let settled = false;
      await writer.begin(async (tx) => {
        await tx.unsafe("select id from credentials where id=$1 for update", [account]);
        exchange = enrol().finally(() => {
          settled = true;
        });
        for (let attempt = 0; attempt < 1000 && !blocked && !settled; attempt++) {
          blocked = (await tx.unsafe("select pg_backend_pid()=any(pg_blocking_pids($1)) as blocked", [pid]))[0].blocked;
        }
        await tx.unsafe("select id from sandboxes where id=$1 for update nowait", [sandbox]);
        if (change === "rotated") {
          const [updated] = await tx.unsafe("update credentials set value_enc=$2 where id=$1 returning version", [
            account,
            await encryptSecret("rotated", key),
          ]);
          expect(updated.version).toBe(2);
        }
        if (change === "revoked") await tx.unsafe("update credentials set status='revoked' where id=$1", [account]);
        if (change === "expired")
          await tx.unsafe("update credentials set expires_at=clock_timestamp() where id=$1", [account]);
        if (change === "generation changed")
          await tx.unsafe("update sandboxes set lifecycle_generation=lifecycle_generation+1 where id=$1", [sandbox]);
        if (change === "sandbox expired")
          await tx.unsafe("update sandboxes set expires_at=clock_timestamp() where id=$1", [sandbox]);
        if (change === "ticket expired")
          await tx.unsafe("update runtime_enrolments set enrolment_expires_at=clock_timestamp() where sandbox_id=$1", [
            sandbox,
          ]);
        if (change === "configuration replaced")
          await tx.unsafe("update runtime_enrolments set configuration_enc=$2 where sandbox_id=$1", [
            sandbox,
            await encryptSecret("{}", key),
          ]);
        if (change === "stop requested")
          await tx.unsafe("update sandboxes set stop_requested_at=clock_timestamp() where id=$1", [sandbox]);
      });
      const success = change === "unchanged";
      expect({ status: await exchange, blocked }).toEqual({ status: success ? 200 : 401, blocked: true });
      if (success) expect(await enrol()).toBe(401);
      const [result] = await writer.unsafe(
        `select epoch::int, runtime_hash is not null as enrolled,
         enrolment_hash=$2 and configuration_enc is not null as pending from runtime_enrolments where sandbox_id=$1`,
        [sandbox, await sha256Hex(ticket.enrolmentToken)],
      );
      expect(result).toMatchObject({
        epoch: success ? 1 : 0,
        enrolled: success,
        pending: !success && change !== "stop requested" && change !== "generation changed",
      });
    } finally {
      await Promise.allSettled([exchange]);
      await writer.unsafe("delete from durable_agents where org_id=$1", [org]);
      await writer.unsafe("delete from credentials where id=$1", [account]);
      await writer.unsafe("delete from sandboxes where id=$1", [sandbox]);
      await writer.unsafe("delete from goldens where id=$1", [golden]);
      await writer.unsafe("delete from members where org_id=$1", [org]);
      await writer.unsafe("delete from mcp_invalidations where org_id=$1", [org]);
      await writer.unsafe("delete from orgs where id=$1", [org]);
      await writer.unsafe("delete from auth.users where id=$1", [owner]);
      await Promise.all([writer.close(), runtime.close()]);
    }
  });
}

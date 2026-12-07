import { beforeEach, expect, test } from "bun:test";
import { migratedDatabase } from "./support/database.ts";

const database = migratedDatabase();
const org = crypto.randomUUID();
const otherOrg = crypto.randomUUID();
const owner = crypto.randomUUID();
const admin = crypto.randomUUID();
const member = crypto.randomUUID();
const outsider = crypto.randomUUID();

const insertAgent = `insert into durable_agents
  (org_id, owner_id, external_ref, volume_name, provider, entrypoint, actor_token_hash)
  values ($1, $2, $3, $4, $5, $6::jsonb, repeat('a', 64)) returning id`;
const insertEvent = `insert into durable_agent_events (actor_id, org_id, idempotency_key, event_type, payload_enc)
  values ($1, $2, 'request-1', 'message', 'ciphertext')`;
const insertAlarm = `insert into durable_agent_alarms (actor_id, org_id, alarm_key, wake_at, payload_enc)
  values ($1, $2, 'tick', '2027-01-01T00:00:00Z', 'ciphertext')`;

let agent: string;
let otherAgent: string;

beforeEach(async () => {
  const db = database();
  await db.query("insert into auth.users (id) values ($1), ($2), ($3), ($4)", [owner, admin, member, outsider]);
  await db.query("insert into orgs (id, name) values ($1, 'First org'), ($2, 'Second org')", [org, otherOrg]);
  await db.query(
    `insert into members (org_id, user_id, role) values
      ($1, $2, 'member'), ($1, $3, 'admin'), ($1, $4, 'member'), ($5, $6, 'admin')`,
    [org, owner, admin, member, otherOrg, outsider],
  );
  await db.exec("set role service_role");
  try {
    agent = (await db.query<{ id: string }>(insertAgent, [org, owner, "worker", "volume-a", "modal", '["run"]']))
      .rows[0]!.id;
    otherAgent = (
      await db.query<{ id: string }>(insertAgent, [otherOrg, outsider, "worker", "volume-b", "modal", '["run"]'])
    ).rows[0]!.id;
  } finally {
    await db.exec("reset role");
  }
});

test("agent metadata is scoped to the signed-in member's organization", async () => {
  const list = () => database().query("select id, status, state_dir from durable_agents");
  const first = await asUser(member, list);
  expect(first.rows).toEqual([{ id: agent, status: "sleeping", state_dir: "/var/lib/armada-state" }]);
  const second = await asUser(outsider, list);
  expect(second.rows).toEqual([{ id: otherAgent, status: "sleeping", state_dir: "/var/lib/armada-state" }]);
});

test("only the owner or an admin in the agent's org can update editable metadata", async () => {
  const db = database();
  const update = () =>
    db.query("update durable_agents set idle_timeout_seconds = idle_timeout_seconds + 1 where id = $1", [agent]);

  expect((await asUser(member, update)).affectedRows).toBe(0);
  expect((await asUser(outsider, update)).affectedRows).toBe(0);
  expect((await asUser(owner, update)).affectedRows).toBe(1);
  expect((await asUser(admin, update)).affectedRows).toBe(1);

  await db.query("delete from members where org_id = $1 and user_id = $2", [org, owner]);
  expect((await asUser(owner, update)).affectedRows).toBe(0);
});

test("the agent owner cannot read token hashes or encrypted payloads", async () => {
  const db = database();
  await db.query(insertEvent, [agent, org]);
  await db.query(insertAlarm, [agent, org]);

  await asUser(owner, async () => {
    for (const query of [
      "select actor_token_hash from durable_agents",
      "select payload_enc from durable_agent_events",
      "select payload_enc from durable_agent_alarms",
    ]) {
      await expect(db.query(query)).rejects.toMatchObject({ code: "42501" });
    }
  });
});

test("anonymous requests cannot list agent metadata", async () => {
  const db = database();
  await db.exec("set role anon");
  try {
    await expect(db.query("select id from durable_agents")).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.exec("reset role");
  }
});

test("an event idempotency key is unique per actor", async () => {
  const db = database();
  await db.query(insertEvent, [agent, org]);
  await expect(db.query(insertEvent, [agent, org])).rejects.toMatchObject({
    code: "23505",
    constraint: "durable_agent_events_actor_id_idempotency_key_key",
  });
  await db.query(insertEvent, [otherAgent, otherOrg]);
});

test("events and alarms must belong to the parent actor's org", async () => {
  const db = database();
  await expect(db.query(insertEvent, [agent, otherOrg])).rejects.toMatchObject({ code: "23503" });
  await expect(db.query(insertAlarm, [agent, otherOrg])).rejects.toMatchObject({ code: "23503" });
});

test("durable agents require Modal", async () => {
  await expect(
    database().query(insertAgent, [org, owner, "wrong-provider", "volume-c", "boat", '["run"]']),
  ).rejects.toMatchObject({ code: "23514", constraint: "durable_agents_provider_check" });
});

test("the entrypoint is a JSON array of strings", async () => {
  for (const entrypoint of ['"run"', '["run", ["nested"]]', '["run", 1]', '["run", null]']) {
    await expect(
      database().query(insertAgent, [org, owner, "wrong-entrypoint", "volume-c", "modal", entrypoint]),
    ).rejects.toMatchObject({ code: "23514", constraint: "durable_agents_entrypoint_check" });
  }
});

async function asUser<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const db = database();
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
  try {
    return await run();
  } finally {
    await db.exec("reset role; reset request.jwt.claim.sub");
  }
}

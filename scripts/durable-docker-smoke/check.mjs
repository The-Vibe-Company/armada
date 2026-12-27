import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { actorServer, deliver } from "./actor.mjs";

function actor(t) {
  const dir = mkdtempSync(join(tmpdir(), "armada-actor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, actorId: "first", image: "image-A" };
}

function step(counter, overrides = {}) {
  return {
    type: "step",
    idempotencyKey: `test-delivery-key-${counter}`,
    payload: { counter, actorId: "first", nonce: "marker", expectedImage: "image-A", ...overrides },
  };
}

test("a redelivery is idempotent and a fresh key cannot repeat or skip a counter", (t) => {
  const a = actor(t);
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(a, { ...step(1), idempotencyKey: "another-delivery-key" }), 409);
  assert.equal(deliver(a, step(3)), 409);
  assert.equal(deliver(a, { ...step(2), idempotencyKey: step(1).idempotencyKey }), 409);
  assert.equal(deliver(a, step(2)), 204);
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(a, step(3)), 204);
});

test("one state directory accepts exactly one actor and nonce", (t) => {
  const a = actor(t);
  const b = { ...a, actorId: "second" };
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(b, step(1, { actorId: b.actorId })), 409);
  assert.equal(deliver(a, step(2, { nonce: "foreign" })), 409);
  assert.equal(deliver(b, step(2)), 409);
  assert.equal(deliver(a, step(2)), 204);
});

test("an image switch requires both the new marker and the prior state", (t) => {
  const a = actor(t);
  const next = step(2, { expectedImage: "image-B" });
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(a, next), 409);
  assert.equal(deliver({ ...a, image: "image-B" }, next), 204);
});

test("the next step confirms both specific rejections through persisted evidence", (t) => {
  const a = actor(t);
  const duplicate = "duplicate-delivery",
    foreign = "foreign-delivery";
  const confirm = { ...step(2, { duplicate, foreign }), type: "confirm" };
  assert.equal(deliver(a, step(1)), 204);
  assert.equal(deliver(a, confirm), 409);
  assert.equal(deliver(a, { ...step(1), idempotencyKey: duplicate }), 409);
  assert.equal(deliver(a, confirm), 409);
  assert.equal(deliver(a, { ...step(2, { nonce: "other" }), idempotencyKey: foreign }), 409);
  assert.equal(deliver(a, { ...step(2, { duplicate: foreign, foreign: duplicate }), type: "confirm" }), 409);
  assert.equal(deliver(a, confirm), 204);
});

test("a missing volume cannot be initialized by a later event", (t) => {
  const a = actor(t);
  assert.throws(() => deliver(a, step(2)), { code: "ENOENT" });
  assert.deepEqual(readdirSync(a.dir), []);
});

test("loopback handler acknowledges committed steps and drains without a response body", async (t) => {
  const server = actorServer(actor(t));
  function send(method, url, data = "") {
    const req = Object.assign(Readable.from([Buffer.from(data)]), { method, url });
    return new Promise((resolve) => {
      server.emit("request", req, { writeHead: (code) => ({ end: (body) => resolve([code, body]) }) });
    });
  }
  assert.deepEqual(await send("GET", "/health"), [204, undefined]);
  assert.deepEqual(await send("POST", "/events", JSON.stringify(step(1))), [204, undefined]);
  assert.deepEqual(await send("POST", "/events", JSON.stringify(step(3))), [409, undefined]);
  assert.deepEqual(await send("POST", "/drain"), [204, undefined]);
});

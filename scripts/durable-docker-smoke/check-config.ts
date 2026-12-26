import assert from "node:assert/strict";
import { configuration, confirmedId } from "./run.ts";

const env = {
  DURABLE_SMOKE_URL: "https://172.17.0.1:8443",
  DURABLE_SMOKE_TOKEN: "fixture",
  DURABLE_SMOKE_ORG: "11111111-1111-4111-8111-111111111111",
  DURABLE_SMOKE_TEMPLATE: "22222222-2222-4222-8222-222222222222",
};
assert.equal(configuration(env).origin, env.DURABLE_SMOKE_URL);
const localLookalikes = ["https://localhost.invalid", "https://172.32.0.1", "https://10.0.0.1.invalid"];
const unsafe = ["", "http://localhost", "https://user@localhost", "https://127.0.0.1/path"];
for (const address of [...localLookalikes, ...unsafe]) {
  assert.throws(() => configuration({ ...env, DURABLE_SMOKE_URL: address }));
}
assert.throws(() => configuration({ ...env, DURABLE_SMOKE_TOKEN: "", ARMADA_TOKEN: "ambient" }));
assert.throws(() => configuration({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
assert.throws(() => configuration({ ...env, BUN_CONFIG_VERBOSE_FETCH: "curl" }));
console.log("PASS Local HTTPS origin and explicit credential checks");

const body = { externalRef: "collision" };
const receipt = (status: number) => Response.json({ ...body, id: env.DURABLE_SMOKE_TEMPLATE }, { status });
for (const status of [400, 403, 409])
  assert.equal(await confirmedId(receipt(status), body, env.DURABLE_SMOKE_ORG), undefined);
for (const status of [200, 201, 408, 503])
  await assert.rejects(confirmedId(receipt(status), body, env.DURABLE_SMOKE_ORG));
console.log("PASS Refusals and ambiguous receipts grant no archive authority");

import assert from "node:assert/strict";
import { configuration } from "./run.ts";

const env = {
  DURABLE_SMOKE_URL: "https://172.17.0.1:8443",
  DURABLE_SMOKE_TOKEN: "fixture",
  DURABLE_SMOKE_ORG: "11111111-1111-4111-8111-111111111111",
  DURABLE_SMOKE_TEMPLATE: "22222222-2222-4222-8222-222222222222",
};
assert.equal(configuration(env).origin, env.DURABLE_SMOKE_URL);
for (const address of [
  "",
  "http://localhost",
  "https://localhost.invalid",
  "https://172.32.0.1",
  "https://10.0.0.1.invalid",
  "https://user@localhost",
  "https://127.0.0.1/path",
]) {
  assert.throws(() => configuration({ ...env, DURABLE_SMOKE_URL: address }));
}
assert.throws(() => configuration({ ...env, DURABLE_SMOKE_TOKEN: "", ARMADA_TOKEN: "ambient" }));
assert.throws(() => configuration({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
assert.throws(() => configuration({ ...env, BUN_CONFIG_VERBOSE_FETCH: "curl" }));
console.log("PASS Local HTTPS origin and explicit credential checks");

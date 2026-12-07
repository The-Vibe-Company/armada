import { expect, test } from "bun:test";
import { claimsOptions } from "./jwks-cache";

function token(alg: string, kid: string) {
  return `${Buffer.from(JSON.stringify({ alg, kid })).toString("base64url")}.e30.signature`;
}

test("concurrent claims share one JWKS request, refresh on key rotation, and expire after ten minutes", async () => {
  const env = { url: "https://rotation.example.test", anonKey: "public" };
  const oldKey = { kty: "EC", kid: "old", key_ops: ["verify"] };
  const newKey = { ...oldKey, kid: "new" };
  const reply = Promise.withResolvers<Response>();
  const requests: string[] = [];
  const fetcher = async (url: string) => {
    requests.push(url);
    return requests.length === 1 ? reply.promise : Response.json({ keys: [newKey] });
  };

  const old = token("ES256", oldKey.kid);
  const newToken = token("ES256", newKey.kid);
  const options = { fetcher, now: 1 };
  const concurrent = Promise.all([claimsOptions(old, env, options), claimsOptions(old, env, options)]);
  expect(requests).toEqual([`${env.url}/auth/v1/.well-known/jwks.json`]);
  reply.resolve(Response.json({ keys: [oldKey] }));
  expect(await concurrent).toEqual([{ jwks: { keys: [oldKey] } }, { jwks: { keys: [oldKey] } }]);
  expect(await claimsOptions(old, env, options)).toEqual({ jwks: { keys: [oldKey] } });
  expect(requests).toHaveLength(1);

  expect(await claimsOptions(newToken, env, options)).toEqual({ jwks: { keys: [newKey] } });
  expect(requests).toHaveLength(2);

  await claimsOptions(newToken, env, { fetcher, now: 600_000 });
  expect(requests).toHaveLength(2);
  await claimsOptions(newToken, env, { fetcher, now: 600_001 });
  expect(requests).toHaveLength(3);
});

test("symmetric and malformed tokens use native auth, as do missing public keys", async () => {
  const env = { url: "https://fallback.example.test", anonKey: "public" };
  const requests: string[] = [];
  const fetcher = async (url: string) => {
    requests.push(url);
    return Response.json({ keys: [] });
  };
  expect(await claimsOptions(token("HS256", "legacy"), env, { fetcher })).toEqual({});
  expect(await claimsOptions("malformed", env, { fetcher })).toEqual({});
  expect(requests).toHaveLength(0);
  expect(await claimsOptions(token("ES256", "unknown"), env, { fetcher })).toEqual({});
  expect(requests).toHaveLength(1);
});

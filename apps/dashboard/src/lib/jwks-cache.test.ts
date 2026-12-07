import { expect, test } from "bun:test";
import { createClient, type JwtPayload } from "@supabase/supabase-js";
import { claimsOptions, verifySessionClaims } from "./jwks-cache";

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
  let requests = 0;
  const fetcher = async () => {
    requests++;
    return Response.json({ keys: [] });
  };
  expect(await claimsOptions(token("HS256", "legacy"), env, { fetcher })).toEqual({});
  expect(await claimsOptions("malformed", env, { fetcher })).toEqual({});
  expect(requests).toBe(0);
  expect(await claimsOptions(token("ES256", "unknown"), env, { fetcher })).toEqual({});
  expect(requests).toBe(1);
});

test("unknown key IDs cannot refill an endpoint during cooldown, including after a failed fetch", async () => {
  const env = { url: "https://cooldown.example.test", anonKey: "public" };
  const other = { ...env, url: "https://other.example.test" };
  const requests: string[] = [];
  const fetcher = async (url: string) => {
    requests.push(url);
    return new Response(null, { status: 503 });
  };

  expect(await claimsOptions(token("ES256", "first"), env, { fetcher, now: 1 })).toEqual({});
  expect(await claimsOptions(token("ES256", "second"), env, { fetcher, now: 30_000 })).toEqual({});
  expect(requests).toHaveLength(1);
  expect(await claimsOptions(token("ES256", "second"), other, { fetcher, now: 30_000 })).toEqual({});
  expect(requests).toHaveLength(2);
  expect(await claimsOptions(token("ES256", "third"), env, { fetcher, now: 30_001 })).toEqual({});
  expect(requests).toHaveLength(3);
});

test("session verification gates unresolved asymmetric keys and still verifies signature and expiry with Supabase", async () => {
  const project = { url: "https://verify.example.test", anonKey: "public" };
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const key = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "known" };
  const requests: string[] = [];
  const fetcher = async () => {
    requests.push("dashboard JWKS");
    return Response.json({ keys: [key] });
  };
  const sdkFetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(new URL(String(input)).pathname);
      return Response.json({ id: "viewer" });
    },
    { preconnect: fetch.preconnect },
  );
  const { auth } = createClient(project.url, project.anonKey, { global: { fetch: sdkFetch } });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims: JwtPayload = {
    sub: "viewer",
    exp: 4_102_444_800,
    iss: `${project.url}/auth/v1`,
    aud: "authenticated",
    iat: 1,
    role: "authenticated",
    aal: "aal1",
    session_id: "session",
  };
  const payload = encode(claims);
  const header = encode({ alg: "ES256", kid: key.kid });
  const sign = async (body: string) =>
    Buffer.from(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, Buffer.from(`${header}.${body}`)),
    ).toString("base64url");
  const signature = await sign(payload);
  const expired = encode({ ...claims, exp: 1 });
  const verify = (jwt: string) => verifySessionClaims(auth, jwt, project, { fetcher, now: 1 });

  expect(await verify(`${header}.${payload}.${signature}`)).toEqual(claims);
  expect(await verify(`${header}.${encode({ ...claims, sub: "other" })}.${signature}`)).toBeNull();
  expect(await verify(`${header}.${expired}.${await sign(expired)}`)).toBeNull();
  for (const alg of ["ES256", "RS384"]) {
    expect(await verify(`${encode({ alg, kid: "missing" })}.${payload}.${signature}`)).toBeNull();
  }
  expect(await verify(`${encode({ alg: "ES256", kid: "another" })}.${payload}.${signature}`)).toBeNull();
  expect(await verify(`${encode({ alg: "ES256", kid: 42 })}.${payload}.${signature}`)).toBeNull();
  const invalidHeader = Buffer.concat([Buffer.from('{"alg":"HS256","text":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  expect(await verify(`${invalidHeader.toString("base64url")}.${payload}.${signature}`)).toBeNull();
  expect(requests).toEqual(["dashboard JWKS", "dashboard JWKS"]);
  expect(await verify(`${encode({ alg: "HS256" })}.${payload}.${signature}`)).toEqual(claims);
  expect(requests).toEqual(["dashboard JWKS", "dashboard JWKS", "/auth/v1/user"]);
});

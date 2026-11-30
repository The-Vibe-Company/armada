import { expect, test } from "bun:test";
import type { AuthIo } from "../src/auth-commands.ts";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";

function harness(fetch: AuthIo["fetch"], opts: { selectedOrg?: string; stdoutIsTTY?: boolean | undefined } = {}) {
  let out = "";
  let err = "";
  const auth: AuthIo = {
    env: { ARMADA_URL: "https://armada.test", ARMADA_TOKEN: "test-token" },
    fetch,
    session: memorySessionStore(),
    preferences: {
      read: async () => opts.selectedOrg,
      write: async () => {},
    },
    out: (s) => (out += s),
    err: (s) => (err += s),
    now: () => new Date(0),
    open: () => {},
  };
  return {
    output: () => ({ out, err }),
    run: (argv: string[]) =>
      run(
        argv,
        { out: auth.out, err: auth.err },
        { auth, ...(opts.stdoutIsTTY !== undefined ? { stdoutIsTTY: opts.stdoutIsTTY } : {}) },
      ),
  };
}

function accountPayload(scope: "org" | "user", name = "primary") {
  return {
    account: {
      id: ACCOUNT_ID,
      name,
      kind: "claude_oauth",
      isDefault: false,
      status: "active",
      version: 2,
      canMakePrivate: scope === "org",
    },
    scope,
    ...(scope === "org" ? { orgId: ORG_ID } : {}),
  };
}

test("account visibility shares a personal account with --org in human mode and sanitizes control chars", async () => {
  const requests: Array<{ path: string; body: unknown }> = [];
  const h = harness(async (input, init) => {
    const req = new Request(String(input), init);
    requests.push({ path: new URL(req.url).pathname, body: await req.json() });
    return Response.json(accountPayload("org", "team\x1b[31m-prod"));
  });

  expect(await h.run(["account", "visibility", ACCOUNT_ID, "org", "--org", "acme"])).toBe(0);
  expect(requests).toEqual([
    { path: "/api/v1/creds/accounts/visibility", body: { id: ACCOUNT_ID, visibility: "org", org: "acme" } },
  ]);
  expect(h.output().out).toBe(`Account team-prod (${ACCOUNT_ID}) is now shared with organization.\n`);
  expect(h.output().out).not.toContain("\x1b[");
  expect(h.output().err).toBe("");
});

test("account visibility makes an org account personal using selected org and --org overrides selected org", async () => {
  const bodies: unknown[] = [];
  const selected = harness(
    async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json(accountPayload("user", "shared-claude"));
    },
    { selectedOrg: ORG_ID },
  );

  expect(await selected.run(["account", "visibility", ACCOUNT_ID, "personal"])).toBe(0);
  expect(selected.output().out).toBe(
    `Account shared-claude (${ACCOUNT_ID}) is now personal. Default selection was cleared.\n`,
  );

  const overridden = harness(
    async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json(accountPayload("org"));
    },
    { selectedOrg: ORG_ID },
  );
  expect(await overridden.run(["account", "visibility", ACCOUNT_ID, "org", "--org", "other-org"])).toBe(0);
  expect(bodies).toEqual([
    { id: ACCOUNT_ID, visibility: "personal", org: ORG_ID },
    { id: ACCOUNT_ID, visibility: "org", org: "other-org" },
  ]);
});

test("account visibility prints clean JSON with --json and when stdout is piped", async () => {
  for (const [argv, scope, stdoutIsTTY] of [
    [["account", "visibility", ACCOUNT_ID, "org", "--org", "acme", "--json"], "org", undefined],
    [["account", "visibility", ACCOUNT_ID, "personal", "--org", ORG_ID], "user", false],
  ] as const) {
    const payload = accountPayload(scope);
    const h = harness(async () => Response.json(payload), { stdoutIsTTY });
    expect(await h.run([...argv])).toBe(0);
    expect(JSON.parse(h.output().out)).toEqual(payload);
    expect(h.output().err).toBe("");
  }
});

test("account visibility refuses missing or blank organization with exit 2 and no requests", async () => {
  for (const argv of [
    ["account", "visibility", ACCOUNT_ID, "org"],
    ["account", "visibility", ACCOUNT_ID, "personal"],
    ["account", "visibility", ACCOUNT_ID, "org", "--org", "   "],
  ]) {
    let called = 0;
    const h = harness(async () => {
      called++;
      return Response.json({});
    });
    expect(await h.run(argv)).toBe(2);
    expect(called).toBe(0);
    expect(h.output().err).toContain("organization");
  }
});

test("account visibility refuses invalid UUIDs, invalid visibility aliases, wrong arity, and unsupported options", async () => {
  const invalidCases: Array<[string[], RegExp]> = [
    [["account", "visibility", "not-a-uuid", "org", "--org", "acme"], /Account ID must be a UUID/],
    [["account", "visibility", ACCOUNT_ID, "private", "--org", "acme"], /'org' or 'personal'/],
    [["account", "visibility", ACCOUNT_ID, "shared", "--org", "acme"], /'org' or 'personal'/],
    [["account", "visibility", ACCOUNT_ID, "user", "--org", "acme"], /'org' or 'personal'/],
    [["account", "visibility", ACCOUNT_ID, "ORG", "--org", "acme"], /'org' or 'personal'/],
    [["account", "visibility", ACCOUNT_ID, "--org", "acme"], /armada account visibility/],
    [["account", "visibility", ACCOUNT_ID, "org", "extra", "--org", "acme"], /armada account visibility/],
    [
      ["account", "visibility", ACCOUNT_ID, "org", "--org", "acme", "--model", "gpt-5"],
      /Unsupported account visibility option/,
    ],
    [
      ["account", "visibility", ACCOUNT_ID, "org", "--org", "acme", "--unlimited"],
      /Unsupported account visibility option/,
    ],
  ];
  for (const [argv, pattern] of invalidCases) {
    let called = 0;
    const h = harness(async () => {
      called++;
      return Response.json({});
    });
    expect(await h.run(argv)).toBe(2);
    expect(called).toBe(0);
    expect(h.output().err).toMatch(pattern);
  }
});

test.each([
  [403, "forbidden", "Only the account owner or an org admin can change visibility."],
  [404, "not_found", "Model account not found."],
  [409, "conflict", "An account with that name already exists in the target scope."],
] as const)(
  "account visibility propagates HTTP %i server errors in human and JSON modes",
  async (status, code, message) => {
    const human = harness(async () => Response.json({ error: { code, message } }, { status }));
    expect(await human.run(["account", "visibility", ACCOUNT_ID, "org", "--org", "acme"])).toBe(1);
    expect(human.output().out).toBe("");
    expect(human.output().err).toContain(message);

    const machine = harness(async () => Response.json({ error: { code, message } }, { status }));
    expect(await machine.run(["account", "visibility", ACCOUNT_ID, "personal", "--org", "acme", "--json"])).toBe(1);
    expect(machine.output().out).toBe("");
    expect(JSON.parse(machine.output().err).error.message).toBe(message);
  },
);

test("account visibility rejects malformed success payloads and serves offline focused help", async () => {
  const bad = harness(async () => Response.json({ ok: true }));
  expect(await bad.run(["account", "visibility", ACCOUNT_ID, "org", "--org", "acme"])).toBe(1);
  expect(bad.output().err).toContain("invalid account visibility response");

  let called = 0;
  const help = harness(async () => {
    called++;
    return Response.json({});
  });
  expect(await help.run(["account", "visibility", "--help"])).toBe(0);
  expect(called).toBe(0);
  expect(help.output().out).toContain("Usage: armada account visibility <account-id> org|personal");
});

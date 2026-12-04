import { expect, test } from "bun:test";
import type { AccountQuotaSnapshot } from "@armada/core/model-quota";
import { accountCommand } from "../src/account-commands.ts";
import { productionAuthIo } from "../src/auth-commands.ts";

const FIXED_NOW = "2026-12-04T12:00:00.000Z";

test("armada account add zai stores a personal or org Z.ai Coding Plan key from --file", async () => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let output = "";
  const auth = productionAuthIo({ out: (text) => (output += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  auth.fetch = (async (url, init) => {
    requests.push({
      path: new URL(String(url)).pathname,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return Response.json({ ok: true });
  }) as typeof fetch;

  const files: Record<string, string> = {
    "/private/zai.key": "fixture_zai_key\n",
    "/private/zai.json": JSON.stringify({ apiKey: "fixture_zai_org_key", models: ["glm-5", "glm-4.7"] }),
  };
  const io = {
    auth,
    readFile: async (path: string) => {
      const text = files[path];
      if (!text) throw new Error("ENOENT");
      return text;
    },
    readStdin: async () => {
      throw new Error("stdin must not be read when --file is given");
    },
  };

  expect(await accountCommand(["add", "zai", "--name", "Z.ai Work", "--file", "/private/zai.key"], io)).toBe(0);
  expect(
    await accountCommand(
      ["add", "zai", "--name", "Team Z.ai", "--org", "acme", "--file", "/private/zai.json", "--json"],
      io,
    ),
  ).toBe(0);

  expect(requests).toEqual([
    {
      path: "/api/v1/creds/accounts/set",
      body: { scope: "user", kind: "zai", value: "fixture_zai_key", name: "Z.ai Work" },
    },
    {
      path: "/api/v1/creds/accounts/set",
      body: {
        scope: "org",
        org: "acme",
        kind: "zai",
        value: JSON.stringify({ apiKey: "fixture_zai_org_key", models: ["glm-5", "glm-4.7"] }),
        name: "Team Z.ai",
      },
    },
  ]);
  expect(output).toContain("Stored zai for you, encrypted. It is never shown again.");
  expect(output).toContain('{"ok":true}');
});

test("armada account ls renders Z.ai Coding Plan 5h and 7d quota windows", async () => {
  const zaiQuota: AccountQuotaSnapshot = {
    source: "zai_quota",
    observedAt: FIXED_NOW,
    windows: [
      {
        id: "five_hour",
        label: "5h limit",
        kind: "five_hour",
        usedPercent: 42.5,
        resetsAt: "2026-12-04T16:30:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "seven_day",
        label: "7d limit",
        kind: "seven_day",
        usedPercent: 18,
        resetsAt: "2026-12-10T00:00:00.000Z",
        windowDurationMins: 10080,
      },
    ],
  };
  const payload = {
    user: [
      {
        id: "acct-zai",
        name: "Z.ai Work",
        kind: "zai",
        status: "active",
        isDefault: true,
        quota: zaiQuota,
      },
    ],
    orgs: [],
  };

  let textOut = "";
  const auth = productionAuthIo({ out: (text) => (textOut += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  auth.now = () => new Date(FIXED_NOW);
  auth.fetch = async () => Response.json(payload);
  const unused = async () => {
    throw new Error("Listing accounts requires no input");
  };

  expect(await accountCommand(["ls"], { auth, readStdin: unused, readFile: unused })).toBe(0);
  const line = textOut.split("\n").find((row) => row.includes("acct-zai")) ?? "";
  expect(line).toContain("  zai  acct-zai  Z.ai Work  active (default)");
  expect(line).toContain("  quota: 5h 42.5% (resets 2026-12-04 16:30 UTC) / 7d 18% (resets 2026-12-10 00:00 UTC)");
  expect(line).not.toContain("USD this month");

  let jsonOut = "";
  const jsonAuth = productionAuthIo({ out: (text) => (jsonOut += text), err: () => {} }, { ARMADA_TOKEN: "test-only" });
  jsonAuth.now = () => new Date(FIXED_NOW);
  jsonAuth.fetch = async () => Response.json(payload);
  expect(await accountCommand(["ls", "--json"], { auth: jsonAuth, readStdin: unused, readFile: unused })).toBe(0);
  expect(JSON.parse(jsonOut)).toEqual(payload);
});

import { expect, test } from "bun:test";
import type { LocalHostIo } from "../src/local-host.ts";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const org = "11111111-1111-4111-8111-111111111111";
const hostId = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const start = Date.parse("2026-11-13T00:00:00Z");
const command = "server-returned-copyable-command";
const summary = {
  id: hostId,
  name: "office",
  state: "online",
  createdAt: new Date(start).toISOString(),
  lastSeenAt: new Date(start).toISOString(),
  revokedAt: null,
  version: "2.27.0",
  protocol: null,
  upgradeRequired: true,
  sandboxes: 3,
};
async function capture(
  args: string[],
  fetcher: (request: Request) => Promise<Response>,
  stdoutIsTTY?: boolean,
  savedOrg: string | undefined = org,
) {
  let out = "",
    err = "",
    now = start,
    slept = 0;
  const code = await run(
    args,
    {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
    {
      ...(stdoutIsTTY === undefined ? {} : { stdoutIsTTY }),
      localHost: new Proxy({} as LocalHostIo, {
        get() {
          throw new Error("Server host commands must avoid local daemon I/O");
        },
      }),
      auth: {
        out: () => {},
        err: () => {},
        env: { ARMADA_TOKEN: "armada_sk_fixture_token" },
        session: memorySessionStore(),
        now: () => new Date(now),
        open: () => {},
        sleep: async (ms) => {
          now += ms;
          slept += ms;
        },
        preferences: { read: async () => savedOrg, write: async () => {} },
        fetch: async (input, init) => fetcher(input instanceof Request ? input : new Request(String(input), init)),
      },
    },
  );
  return { code, out, err, slept };
}
function ticket(expiry = start + 300_000) {
  return { hostId, registrationToken: "a".repeat(64), command, expiresAt: new Date(expiry).toISOString() };
}

test("host add prints the server command once, submits its name and waits for this exact host online", async () => {
  let issued = 0,
    listed = 0;
  const result = await capture(["host", "add", "--name", " office "], async (request) => {
    if (new URL(request.url).pathname.endsWith("register-token")) {
      issued++;
      expect(await request.json()).toEqual({ org, name: "office" });
      return Response.json(ticket());
    }
    listed++;
    expect(await request.json()).toEqual({ org });
    return Response.json({
      placement: true,
      hosts:
        listed === 1
          ? [
              { ...summary, id: other },
              { ...summary, state: "pending" },
            ]
          : [summary],
    });
  });
  expect(result.code).toBe(0);
  expect(issued).toBe(1);
  expect(listed).toBe(2);
  expect(result.slept).toBe(2000);
  expect(result.out.split(command)).toHaveLength(2);
  expect(result.out).toContain(`${hostId} is online`);
  expect(result.out).toContain(
    "Waiting for the machine to connect… (Ctrl-C to stop waiting; the command stays valid until 00:05 UTC)",
  );
  expect(result.out).toContain("Expires: 2026-11-13T00:05:00.000Z");
  expect(result.out).not.toContain("a".repeat(64));
  expect(result.err).toBe("");
});

test("host add pending waits respect token expiry and five-minute limit without reissuing", async () => {
  for (const expiry of [start + 3000, start + 600_000]) {
    let issued = 0;
    const result = await capture(
      ["host", "add"],
      async (request) => {
        if (new URL(request.url).pathname.endsWith("register-token")) {
          issued++;
          return Response.json(ticket(expiry));
        }
        return Response.json({ placement: true, hosts: [{ ...summary, state: "offline" }] });
      },
      true,
    );
    expect(result.code).toBe(1);
    expect(issued).toBe(1);
    expect(result.slept).toBe(Math.min(expiry - start, 300_000));
    expect(result.err).toContain(hostId);
    expect(result.err).toContain("no registration was reissued");
    expect(result.err).not.toContain("command_failed");
  }
  const piped = await capture(["host", "add"], async () => Response.json(ticket()), false);
  expect(piped.code).toBe(0);
  expect(piped.slept).toBe(0);
  expect(JSON.parse(piped.out)).toEqual(ticket());
});

test("host ls accepts a draining host and prints the shared uninstall reason", async () => {
  const result = await capture(["host", "ls"], async () =>
    Response.json({
      placement: true,
      serverVersion: "2.49.6",
      hosts: [{ ...summary, state: "draining", diskFreeBytes: 12_000_000_000, stoppedSandboxBytes: 4_000_000_000 }],
    }),
  );
  expect(result.code).toBe(0);
  expect(result.out).toContain("draining");
  expect(result.out).toContain("draining for uninstall");
  expect(result.out).toContain("stopped sandbox space: 4.00 GB");
});

test("host ls exposes safe metadata as text or JSON and revoke uses host UUID", async () => {
  for (const json of [false, true]) {
    const result = await capture(["host", "ls", ...(json ? ["--json"] : [])], async (request) => {
      expect(new URL(request.url).pathname).toEndWith("/hosts/list");
      expect(await request.json()).toEqual({ org });
      return Response.json({ placement: true, targetVersion: "13.0.0", minimumVersion: "4.0.0", hosts: [summary] });
    });
    expect(result.code).toBe(0);
    if (json) expect(JSON.parse(result.out).hosts[0]).toEqual(summary);
    else
      for (const value of [
        "office",
        "online",
        "2.27.0",
        "3",
        summary.lastSeenAt,
        "Upgrade the Docker host daemon",
        "Target daemon version: 13.0.0",
        "Minimum supported daemon version: 4.0.0",
        "armada host add",
      ])
        expect(result.out).toContain(value);
  }
  const revoked = await capture(["host", "rm", hostId], async (request) => {
    expect(new URL(request.url).pathname).toEndWith("/hosts/revoke");
    expect(await request.json()).toEqual({ org, hostId });
    return Response.json({ revoked: true });
  });
  expect(revoked.code).toBe(0);
  expect(revoked.out).toContain(hostId);
});

test("host add network loss after issue retains host identity without issuing another ticket", async () => {
  let issued = 0;
  const result = await capture(["host", "add"], async (request) => {
    if (new URL(request.url).pathname.endsWith("register-token")) {
      issued++;
      return Response.json(ticket());
    }
    throw Error("offline");
  });
  expect(result.code).not.toBe(0);
  expect(issued).toBe(1);
  expect(result.err).toContain(hostId);
  expect(result.err).toContain("do not issue another registration blindly");
});

test("host add stops waiting when its unused registration disappears without claiming a new host is online", async () => {
  const result = await capture(["host", "add"], async (request) =>
    new URL(request.url).pathname.endsWith("register-token")
      ? Response.json(ticket())
      : Response.json({ placement: true, hosts: [{ ...summary, id: other }] }),
  );
  expect(result.code).toBe(0);
  expect(result.slept).toBe(0);
  expect(result.out).toContain("canceled or expired");
  expect(result.out).not.toContain(`${hostId} is online`);
});

test("host ls with a selector resolves exact names and renders resources, automatic limits and reserved capacity", async () => {
  const resources = {
    machine: { cpus: 8, memoryBytes: 26 * 1024 ** 3 },
    perSandbox: { cpus: 2, memoryBytes: 4 * 1024 ** 3, pids: 4096 },
    capacity: 6,
    mode: "automatic",
  };
  for (const selector of ["office", hostId]) {
    const result = await capture(["host", "ls", selector], async () =>
      Response.json({ placement: true, hosts: [{ ...summary, running: 3, resources }] }),
    );
    expect(result.code).toBe(0);
    for (const text of ["8 CPUs · 26 GiB RAM", "2 CPUs · 4 GiB RAM · 4096 processes (automatic)", "3/6"])
      expect(result.out).toContain(text);
  }
  const unknown = await capture(["host", "ls", "missing"], async () =>
    Response.json({ placement: true, hosts: [summary] }),
  );
  expect(unknown.code).not.toBe(0);
});

test("host limits sends validated partial overrides or an exclusive automatic reset", async () => {
  for (const [flags, patch] of [
    [
      ["--cpus", "1", "--memory", "2g", "--max-sandboxes", "3"],
      { cpus: 1, memoryBytes: 2 * 1024 ** 3, maxSandboxes: 3 },
    ],
    [["--auto"], { auto: true }],
  ] as const) {
    const result = await capture(["host", "limits", hostId, ...flags], async (request) => {
      expect(new URL(request.url).pathname).toEndWith("/hosts/limits");
      expect(await request.json()).toEqual({ org, hostId, ...patch });
      return Response.json({ resources: {} });
    });
    expect(result.code).toBe(0);
  }
  for (const flags of [
    [],
    ["--cpus", "0"],
    ["--memory", "huge"],
    ["--max-sandboxes", "1.5"],
    ["--auto", "--memory", "1g"],
  ]) {
    const result = await capture(["host", "limits", hostId, ...flags], async () => {
      throw Error("must not request");
    });
    expect(result.code).not.toBe(0);
  }
});

test("host retention sends owner-scoped seconds and confirms the saved value", async () => {
  for (const [duration, retentionSeconds] of [
    ["0", 0],
    ["90m", 5400],
    ["7d", 604800],
    ["365d", 31536000],
  ] as const) {
    const result = await capture(["host", "retention", "office", duration, "--json"], async (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/hosts/list")) return Response.json({ placement: true, hosts: [summary] });
      expect(path).toEndWith("/hosts/retention");
      expect(await request.json()).toEqual({ org, hostId, retentionSeconds });
      return Response.json({ retentionSeconds });
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ hostId, retentionSeconds });
  }
  for (const argv of [[hostId], [hostId, "366d"], [hostId, "-1"], [hostId, "1w"], [hostId, "01"]]) {
    const result = await capture(["host", "retention", ...argv], async () => {
      throw Error("must not request");
    });
    expect(result.code).toBe(2);
  }
  const unconfirmed = await capture(["host", "retention", hostId, "1h"], async () => Response.json({}));
  expect(unconfirmed.code).not.toBe(0);
  expect(unconfirmed.err).toContain("did not confirm the retention change");
});

test("host ls with a selector prints reported retention and disk information", async () => {
  const shown = await capture(["host", "ls", hostId], async () =>
    Response.json({
      placement: true,
      hosts: [
        { ...summary, diskFreeBytes: 12345678900, retentionSeconds: 86400, nextCleanupAt: "2026-11-20T00:00:00Z" },
      ],
    }),
  );
  expect(shown.code).toBe(0);
  expect(shown.out).toContain("Docker disk free: 12.35 GB (12345678900 bytes); launch floor: 10 GB");
  expect(shown.out).toContain("Retention: 86400s");
  expect(shown.out).toContain("Next cleanup: 2026-11-20T00:00:00Z");
});

test("host mutation JSON is a single receipt without prose or registration polling", async () => {
  for (const [argv, response, expected] of [
    [["add"], ticket(), ticket()],
    [["rm", hostId], { revoked: true }, { hostId, revoked: true }],
    [["limits", hostId, "--auto"], {}, { hostId, auto: true }],
  ] as const) {
    let calls = 0;
    const result = await capture(["host", ...argv, "--json"], async () => {
      calls++;
      return Response.json(response);
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(expected);
    expect(calls).toBe(1);
    expect(result.slept).toBe(0);
  }
});

test.each(["list", "show", "update", "revoke", "status", "uninstall"])(
  "host %s is unknown and performs no request",
  async (verb) => {
    let requests = 0;
    const result = await capture(["host", verb], async () => {
      requests++;
      return Response.json({});
    });
    expect(result.code).toBe(2);
    expect(result.err).toContain("Unknown host command.");
    expect(requests).toBe(0);
  },
);

test("host does not repeat an unexpected command argument in diagnostics", async () => {
  const value = "a".repeat(64);
  const result = await capture(["host", value], async () => Response.json({}));
  expect(result.code).toBe(2);
  expect(result.err).toContain("Unknown host command.");
  expect(result.out + result.err).not.toContain(value);
});

test("host ls flags an outdated daemon with a supported protocol", async () => {
  const result = await capture(["host", "ls"], async () =>
    Response.json({
      placement: true,
      targetVersion: "12.0.0",
      hosts: [
        { ...summary, version: "11.0.0", protocol: 1, upgradeRequired: false, versionStatus: "outdated" },
        { ...summary, id: other, version: "dev", protocol: 1, upgradeRequired: false, versionStatus: "unknown" },
      ],
    }),
  );
  expect(result.code).toBe(0);
  expect(result.out).toContain("11.0.0");
  expect(result.out).toContain("12.0.0");
  expect(result.out).toMatch(/outdated/i);
  expect(result.out).toContain("dev (unrecognized version)");
  expect(result.out).not.toContain("Upgrade the Docker host daemon");
});

test("host commands resolve organization names and single-org membership", async () => {
  for (const args of [
    ["host", "ls", "--org", "Engineering", "--json"],
    ["host", "ls", "--json"],
  ]) {
    const result = await capture(
      args,
      async (request) => {
        if (new URL(request.url).pathname.endsWith("/org/list"))
          return Response.json({ orgs: [{ id: org, name: "Engineering", role: "member" }] });
        expect(await request.json()).toEqual({ org });
        return Response.json({ placement: true, hosts: [summary] });
      },
      true,
      undefined,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).hosts[0].id).toBe(hostId);
  }
});

test("host protocol errors exit 1 as operational failures", async () => {
  for (const [argv, body] of [
    [["host", "ls"], { placement: true, hosts: [{ id: "bad" }] }],
    [["host", "rm", hostId], { revoked: false }],
    [["host", "add", "--json"], { hostId: "bad" }],
  ] as const) {
    expect((await capture([...argv], async () => Response.json(body))).code).toBe(1);
  }
});

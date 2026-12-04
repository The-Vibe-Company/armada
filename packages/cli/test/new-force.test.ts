import { describe, expect, test } from "bun:test";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const org = "11111111-1111-4111-8111-111111111111";
const host = "22222222-2222-4222-8222-222222222222";
const credential = "33333333-3333-4333-8333-333333333333";
const sandboxId = "44444444-4444-4444-8444-444444444444";
const idempotencyKey = "Force_Launch_Key_0001";

async function runLaunch(argv: string[]) {
  const bodies: Record<string, unknown>[] = [];
  let out = "";
  let err = "";
  const code = await run(
    argv,
    {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
    {
      sandboxFile: { read: async () => undefined, write: async () => undefined },
      auth: {
        out: () => undefined,
        err: () => undefined,
        env: { ARMADA_TOKEN: "armada_sk_fixture_token" },
        session: memorySessionStore(),
        now: () => new Date("2026-12-04T12:00:00.000Z"),
        open: () => undefined,
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          bodies.push((await request.json()) as Record<string, unknown>);
          return Response.json({ sandbox: { id: sandboxId, status: "starting" } });
        },
      },
    },
  );
  return { code, out, err, bodies };
}

describe("armada new --force", () => {
  test("Modal launch sends force: true when --force is passed and omits it otherwise", async () => {
    const base = [
      "new",
      "web",
      "--provider",
      "modal",
      "--agent",
      "codex",
      "--credential-id",
      credential,
      "--org",
      org,
      "--json",
    ];
    const forced = await runLaunch([...base, "--force"]);
    expect(forced.code, forced.err).toBe(0);
    expect(forced.bodies).toHaveLength(1);
    expect(forced.bodies[0]).toMatchObject({ provider: "modal", golden: "web", force: true });

    const normal = await runLaunch(base);
    expect(normal.code, normal.err).toBe(0);
    expect(normal.bodies).toHaveLength(1);
    expect(normal.bodies[0]).not.toHaveProperty("force");
  });

  test("Docker launch sends force: true when --force is passed and omits it otherwise", async () => {
    const base = [
      "new",
      "--provider",
      "docker",
      "--host",
      host,
      "--agent",
      "codex",
      "--credential-id",
      credential,
      "--idempotency-key",
      idempotencyKey,
      "--org",
      org,
      "--json",
    ];
    const forced = await runLaunch([...base, "--force"]);
    expect(forced.code, forced.err).toBe(0);
    expect(forced.bodies).toHaveLength(1);
    expect(forced.bodies[0]).toMatchObject({ provider: "docker", hostId: host, force: true });

    const normal = await runLaunch(base);
    expect(normal.code, normal.err).toBe(0);
    expect(normal.bodies).toHaveLength(1);
    expect(normal.bodies[0]).not.toHaveProperty("force");
  });

  test("--force rejects an explicit value", async () => {
    const result = await runLaunch(["new", "web", "--provider", "modal", "--agent", "codex", "--force=true"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--force takes no value");
    expect(result.bodies).toHaveLength(0);
  });
});

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { SANDBOX_STATUSES as CONTRACT_STATUSES, streamSandboxEvents } from "@armada/core/contract";
import { isSandboxEventId, SANDBOX_EVENT_STREAM_PATH, SANDBOX_STATUSES } from "@armada/core/sandbox-statuses";
import core from "../../../packages/core/package.json";

const APP = join(import.meta.dir, "..");
const SRC = join(APP, "src");
const ROOT = join(APP, "../..");
const CORE = join(ROOT, "packages/core");
const CORE_ENTRY_POINTS = new Map(
  Object.entries(core.exports).map(([name, path]) => [core.name + name.slice(1), join(CORE, path)]),
);
const CLIENT_DIRECTIVE = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*["']use client["']/;
const SERVER_ACTION_DIRECTIVE = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*["']use server["']/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

test("the dashboard imports only browser-safe Armada core entry points", () => {
  const manifest = JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as Record<string, unknown>;
  const declared = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((field) =>
    Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}),
  );
  expect(declared.filter((name) => name.startsWith("@armada/"))).toEqual(["@armada/core"]);
  expect(declared.filter((name) => /^@boatdev\/|modal/.test(name))).toEqual([]);
  expect(readFileSync(join(APP, "next.config.ts"), "utf8")).not.toMatch(/provider-|@boatdev/);
  for (const path of [...files(SRC), ...files(join(APP, "e2e"))]) {
    const source = readFileSync(path, "utf8");
    expect(source).not.toMatch(/@armada\/provider-|@boatdev\/sdk|createBoatProvider/);
    for (const [, specifier] of source.matchAll(/from\s+["'](@armada\/[^"']+)["']/g))
      expect([
        "@armada/core",
        "@armada/core/account-borrows",
        "@armada/core/accounts",
        "@armada/core/contract",
        "@armada/core/docker-host",
        "@armada/core/harnesses",
        "@armada/core/launch-workdir",
        "@armada/core/machine-capabilities",
        "@armada/core/model-quota",
        "@armada/core/relay",
        "@armada/core/sandbox-statuses",
        "@armada/core/zai-coding-plan",
      ]).toContain(specifier);
  }
});

test("no client component reaches the server-only control client", () => {
  const clients = files(SRC).filter((path) => /^\s*["']use client["']/.test(readFileSync(path, "utf8")));
  expect(clients.length).toBeGreaterThan(0);
  for (const path of clients) {
    const source = readFileSync(path, "utf8");
    expect(source).not.toMatch(/@\/lib\/control|lib\/control\.ts|@armada\/core\/server/);
  }
});

test("dashboard client code cannot reach the runtime contract barrel or Zod", () => {
  const sources = new Map(
    [...files(SRC), ...files(join(CORE, "src"))]
      .filter((path) => !/\.test\.tsx?$/.test(path))
      .map((path) => [path, readFileSync(path, "utf8")]),
  );
  const pending = [...sources.keys()].filter(
    (path) => path.startsWith(SRC) && CLIENT_DIRECTIVE.test(sources.get(path)!),
  );
  expect(pending.length).toBeGreaterThan(0);

  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  const visited = new Set<string>();
  const violations = new Set<string>();
  const contract = CORE_ENTRY_POINTS.get("@armada/core/contract");
  for (const path of pending) {
    if (visited.has(path)) continue;
    visited.add(path);
    const source = sources.get(path)!;
    if (SERVER_ACTION_DIRECTIVE.test(source)) continue;

    const transpiler = path.endsWith(".tsx") ? transpilers.tsx : transpilers.ts;
    for (const { path: specifier } of transpiler.scanImports(source)) {
      const target = specifier.startsWith("@/")
        ? join(SRC, specifier.slice(2))
        : specifier.startsWith(".")
          ? join(dirname(path), specifier)
          : CORE_ENTRY_POINTS.get(specifier);
      const resolved =
        target && [target, `${target}.ts`, `${target}.tsx`, join(target, "index.ts")].find((file) => sources.has(file));
      if (/^zod(?:$|\/)/.test(specifier) || resolved === contract) {
        violations.add(`${relative(ROOT, path)} -> ${specifier}`);
      } else if (resolved) {
        pending.push(resolved);
      }
    }
  }

  expect([...violations].sort()).toEqual([]);
});

test("the browser SSE route, statuses, and cursor range match the wire contract", () => {
  expect(SANDBOX_EVENT_STREAM_PATH).toBe(streamSandboxEvents.route.path);
  expect(SANDBOX_STATUSES).toEqual(CONTRACT_STATUSES);
  const cursor = streamSandboxEvents.input.headers["Last-Event-ID"];
  for (const id of [
    "",
    "0",
    "1",
    "01",
    "-1",
    "+1",
    "tail",
    " 1",
    "1\n",
    "1e2",
    "999999999999999999",
    "1000000000000000000",
    "9223372036854775806",
    "9223372036854775807",
    "9223372036854775808",
    "999999999999999999999",
  ]) {
    expect(isSandboxEventId(id)).toBe(cursor.safeParse(id).success);
  }
});

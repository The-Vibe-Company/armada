import { expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { constants } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { RECOVERY_COLLECTOR } from "../src/work-preservation-collector.ts";

function collect(change?: "short" | "growth" | "replacement" | "edit" | "between") {
  const count = 64;
  let opens = 0;
  let closes = 0;
  let bytes = 0;
  let result: unknown;
  const stat = {
    dev: 1,
    ino: 2,
    mode: 0o100755,
    size: 3,
    mtimeMs: 1,
    ctimeMs: 1,
    isSymbolicLink: () => false,
    isFile: () => true,
  };
  const names = Array.from({ length: count }, (_, i) => "file-" + i + "\0").join("");
  const deps: Record<string, unknown> = {
    "node:os": { homedir: () => "/repo" },
    "node:path": path,
    "node:crypto": { ...crypto, publicEncrypt: () => Buffer.alloc(0) },
    "node:child_process": {
      spawnSync: (_cmd: string, args: string[]) => ({
        status: 0,
        stdout: Buffer.from(args.includes("status") ? "dirty" : args.includes("--others") ? names : ""),
      }),
      spawn: () => ({ unref() {} }),
    },
    "node:fs": {
      constants,
      readdirSync: () => [{ name: ".git", isDirectory: () => true }],
      lstatSync: () => stat,
      openSync: () => ++opens,
      fstatSync: () => ({
        ...stat,
        ino: change === "replacement" ? 9 : stat.ino,
        mtimeMs: change === "edit" && bytes ? 2 : 1,
      }),
      readSync(_fd: number, buf: Buffer, offset: number) {
        if (!offset) bytes += buf.length;
        const end = change === "short" ? 2 : change === "growth" ? 4 : 3;
        if (offset >= end) return 0;
        buf[offset] = change === "between" && opens > count ? 1 : 0;
        return 1;
      },
      closeSync: () => closes++,
      mkdirSync() {},
      writeFileSync() {},
    },
  };
  runInNewContext(RECOVERY_COLLECTOR, {
    require: (id: string) => deps[id],
    Buffer,
    process: { execPath: "unused" },
    console: {
      log: (data: string) => {
        result = JSON.parse(data);
      },
    },
  });
  expect(closes).toBe(opens);
  return { count, bytes, opens, result };
}

test("tiny files use file-sized reads for the archive and its verification", () => {
  const { count, bytes, opens, result } = collect();
  expect(result).toMatchObject({ status: "preserved" });
  expect(bytes).toBeLessThanOrEqual(count * 2 * 4);
  expect(opens).toBe(count * 2);
});

test.each(["short", "growth", "replacement", "edit", "between"] as const)(
  "inconsistent file reads fail closed (%s)",
  (change) => {
    expect(collect(change).result).toEqual({ status: "failed", reason: "collector_failed", workAtRisk: true });
  },
);

import { expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { constants } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import * as zlib from "node:zlib";
import { pack } from "tar-stream";
import { decodeGitWork, expandWorkRecovery } from "../src/git-work-archive.ts";
import { WORK_PRESERVATION_GIT_TIMEOUT_OPERATIONS } from "../src/server.ts";
import { gitWorkCollector, RECOVERY_COLLECTOR } from "../src/work-preservation-collector.ts";

const commit = "a".repeat(40);

function collect(
  change?: "short" | "growth" | "replacement" | "edit" | "between" | "alternate" | "nested-link" | "linked-index",
  git?: (
    args: string[],
  ) => string | null | { error?: { code: string }; status?: number | null; signal?: string | null; stdout?: Buffer },
  scoped?: "direct" | "linked" | "metadata" | "outside" | "mixed",
  binary?: Buffer,
) {
  const count = 64;
  let opens = 0;
  let closes = 0;
  let bytes = 0;
  let result: unknown;
  const root = scoped ? "/home/user/selected" : "/repo";
  const view = "/tmp/private-metadata";
  const linked: string[] = [];
  const removed: string[] = [];
  const reads: Record<string, string>[] = [];
  const stat = {
    dev: 1,
    ino: 2,
    mode: 0o100755,
    size: binary?.length ?? 3,
    mtimeMs: 1,
    ctimeMs: 1,
    isSymbolicLink: () => false,
    isFile: () => true,
  };
  const names = Array.from({ length: count }, (_, i) => "file-" + i + "\0").join("");
  const deps: Record<string, unknown> = {
    "node:os": { homedir: () => "/repo" },
    "node:zlib": zlib,
    "node:path": path,
    "node:crypto": { ...crypto, publicEncrypt: () => Buffer.alloc(0) },
    "node:child_process": {
      spawnSync: (_cmd: string, args: string[], options: { env: Record<string, string> }) => {
        if (args.some((arg) => ["status", "diff", "bundle", "ls-files", "rev-list", "for-each-ref"].includes(arg)))
          reads.push(options.env);
        let out: string | null = "";
        const cwd = args.includes("/home/user/clean") ? "/home/user/clean" : root;
        if (args.includes("--show-toplevel")) {
          if (git) {
            const override = git(args);
            if (override !== null && typeof override === "object") return override;
          }
          out = [scoped === "outside" ? "/elsewhere" : cwd, cwd + "/.git", cwd + "/.git", "sha1", ""].join("\n");
        } else if (git) {
          const override = git(args);
          if (override !== null && typeof override === "object") return override;
          out = override;
        } else if (args.includes("--verify")) out = commit;
        else if (args.includes("status") && cwd === root) out = "dirty";
        else if (args.includes("--others")) out = binary ? "asset.bin\0" : names;
        return { status: out === null ? 1 : 0, stdout: Buffer.from(out ?? "") };
      },
      spawn: () => ({ unref() {} }),
    },
    "node:fs": {
      constants,
      readdirSync: () => {
        if (scoped) throw Error("unexpected walk");
        return [{ name: ".git", isDirectory: () => true }];
      },
      realpathSync: (name: string) => (scoped === "linked" ? "/elsewhere" : name),
      lstatSync: (name: string) => {
        if (name.endsWith("/.git"))
          return { isSymbolicLink: () => scoped === "metadata", isDirectory: () => scoped !== "metadata" };
        if (name.endsWith("/objects")) return { isDirectory: () => true };
        if (change === "linked-index" && name.endsWith("/index"))
          return { isDirectory: () => false, isFile: () => false };
        return { ...stat, isDirectory: () => false };
      },
      opendirSync: (name: string) => {
        const info = name.endsWith("/objects");
        const leaf = change === "nested-link" ? "redirected" : "alternates";
        const entry = {
          name: info ? "info" : leaf,
          isDirectory: () => info,
          isFile: () => !info && change === "alternate",
        };
        let available = info || change === "nested-link" || change === "alternate";
        return {
          readSync() {
            if (!available) return null;
            available = false;
            return entry;
          },
          closeSync() {},
        };
      },
      openSync: () => ++opens,
      fstatSync: () => ({
        ...stat,
        ino: change === "replacement" ? 9 : stat.ino,
        mtimeMs: change === "edit" && bytes ? 2 : 1,
      }),
      readSync(_fd: number, buf: Buffer, offset: number) {
        if (binary) return binary.copy(buf, offset, offset);
        if (!offset) bytes += buf.length;
        const end = change === "short" ? 2 : change === "growth" ? 4 : 3;
        if (offset >= end) return 0;
        buf[offset] = change === "between" && opens > count ? 1 : 0;
        return 1;
      },
      closeSync: () => closes++,
      mkdtempSync: () => view,
      symlinkSync(source: string) {
        linked.push(source);
      },
      rmSync(dir: string) {
        removed.push(dir);
      },
      mkdirSync() {},
      writeFileSync() {},
    },
  };
  const directories = scoped === "mixed" ? ["clean", "selected"] : ["selected"];
  runInNewContext(scoped ? gitWorkCollector(directories) : RECOVERY_COLLECTOR, {
    require: (id: string) => deps[id],
    Buffer,
    process: { execPath: "unused", env: { GIT_DIR: "/other", GIT_CONFIG_COUNT: "9", UNRELATED: "unused" } },
    console: {
      log: (data: string) => {
        result = JSON.parse(data);
      },
    },
  });
  expect(closes).toBe(opens);
  return { count, bytes, opens, result, root, linked, removed, reads, view };
}

test.each([undefined, "direct"] as const)("Git metadata must be local and unlinked (%s)", (scope) => {
  for (const defect of ["alternate", "linked-index", "nested-link"] as const) {
    const { result, linked, reads } = collect(defect, undefined, scope);
    expect(result).toMatchObject({ status: "failed", reason: "collector_failed" });
    expect(linked).toEqual([]);
    expect(reads).toEqual([]);
  }
});

test.each([undefined, "direct"] as const)(
  "a late write or local ref invalidates an initially clean checkout (%s)",
  (scope) => {
    for (const changed of ["status", "rev-list", "for-each-ref"]) {
      let seen = false;
      const { result } = collect(
        undefined,
        (args) => {
          if (args.includes("--verify")) return commit;
          if (!args.includes(changed)) return "";
          if (seen) return "changed";
          seen = true;
          return "";
        },
        scope,
      );
      expect(result).toEqual({ status: "failed", reason: "collector_failed", workAtRisk: true });
    }
  },
);

test.each([undefined, "direct"] as const)("Git reads use isolated metadata and discard the view (%s)", (scope) => {
  const { result, root, reads, linked, view, removed } = collect(undefined, undefined, scope);
  expect(result).toMatchObject({ status: "preserved" });
  expect(reads.length).toBeGreaterThan(0);
  expect(
    reads.every(
      (env) =>
        env?.GIT_DIR === view &&
        env.GIT_WORK_TREE === root &&
        env.GIT_CONFIG_GLOBAL === "/dev/null" &&
        env.GIT_CONFIG_NOSYSTEM === "1" &&
        env.GIT_ALLOW_PROTOCOL === "" &&
        !env.GIT_CONFIG_COUNT &&
        !env.UNRELATED,
    ),
  ).toBe(true);
  expect(linked.map((s) => path.relative(root + "/.git", s)).sort()).toEqual([
    "index",
    "info",
    "objects",
    "packed-refs",
    "refs",
    "shallow",
  ]);
  expect(removed).toEqual([view]);
  expect(collect("short", undefined, scope).removed).toEqual([view]);
});

test.each([undefined, "direct"] as const)(
  "unsupported local Git settings block collection before status (%s)",
  (scope) => {
    for (const key of ["filter.large.clean", "filter.custom.process", "core.excludesfile", "extensions.refstorage"]) {
      const { result, reads } = collect(undefined, (args) => (args.includes("config") ? key + "\0" : commit), scope);
      expect(result).toMatchObject({ status: "failed", reason: "collector_failed" });
      expect(reads).toHaveLength(0);
    }
  },
);

test("the private Git read captures a declared checkout without scanning the home", async () => {
  const { result } = collect(
    undefined,
    (args) => {
      if (args.includes("--verify")) return null;
      if (args.includes("status")) return "dirty";
      if (args.includes("--others")) return "a".repeat(120) + "\0";
      return "";
    },
    "direct",
  );
  expect(result).toMatchObject({ status: "preserved" });
  const response = result as { gzip: string; sha256: string; bytes: number };
  const archive = zlib.gunzipSync(Buffer.from(response.gzip, "base64"));
  expect(archive.length).toBe(response.bytes);
  expect(crypto.createHash("sha256").update(archive).digest("hex")).toBe(response.sha256);
  expect(archive.includes("/home/user/selected")).toBe(true);
  const decoded = await decodeGitWork(result, ["selected"]);
  expect(decoded).toEqual({
    storage: "gzip:" + response.gzip,
    bytes: response.bytes,
    sha256: response.sha256,
  });
  expect(await expandWorkRecovery(decoded!.storage)).toBe(archive.toString("base64"));
  expect(await decodeGitWork(result, ["other"])).toBeNull();
  expect(await decodeGitWork(result, ["selected", "missing"])).toBeNull();
});

test("private transport preserves a 700 KiB binary and refuses oversized archives", async () => {
  const noise = crypto
    .createHash("shake256", { outputLength: 720 * 1024 })
    .update("fixture")
    .digest();
  const { result } = collect(undefined, undefined, "direct", noise.subarray(0, 700 * 1024));
  expect(result).toMatchObject({ status: "preserved" });
  expect(await decodeGitWork(result, ["selected"])).not.toBeNull();
  for (const data of [noise, Buffer.alloc(2 * 1024 * 1024)]) {
    expect(collect(undefined, undefined, "direct", data).result).toMatchObject({
      status: "failed",
      reason: "size_limit",
    });
  }
});

test("a mixed capture accounts for every unchanged checkout without requiring empty patches", async () => {
  const { result } = collect(undefined, undefined, "mixed");
  expect(result).toMatchObject({ status: "preserved" });
  expect(await decodeGitWork(result, ["clean", "selected"])).not.toBeNull();
  expect(await decodeGitWork(result, ["selected"])).toBeNull();
  expect(await decodeGitWork(result, ["selected", "other"])).toBeNull();
});

function envelope(data: Buffer) {
  return {
    status: "preserved",
    bytes: data.length,
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    gzip: zlib.gzipSync(data).toString("base64"),
  };
}

async function sample(
  extra?: string | string[],
  {
    bundle = false,
    content = "x",
    patch = "",
    unchanged,
  }: { bundle?: boolean; content?: Buffer | string; patch?: string; unchanged?: string[] } = {},
) {
  const tar = pack();
  for (const name of ["index.patch", "worktree.patch"]) {
    tar.entry({ name: "repo-0/" + name }, name === "index.patch" ? patch : "");
  }
  if (extra) for (const name of [extra].flat()) tar.entry({ name }, content);
  tar.entry(
    { name: "manifest.json" },
    JSON.stringify({
      version: 2,
      unchanged,
      repositories: [{ path: "/home/user/selected", directory: "repo-0", head: null, bundle }],
    }),
  );
  tar.finalize();
  return Buffer.concat(await Array.fromAsync(tar));
}

test("a successful digest cannot publish a malformed or incomplete archive", async () => {
  const valid = await sample("repo-0/untracked/work");
  expect(await decodeGitWork(envelope(valid), ["selected"])).not.toBeNull();
  for (const unchanged of [
    ["/home/user/clean", "/home/user/clean"],
    ["/home/user/selected", "/home/user/clean"],
  ]) {
    const data = await sample("repo-0/untracked/work", { unchanged });
    expect(await decodeGitWork(envelope(data), ["selected", "clean"])).toBeNull();
  }
  for (const entry of [
    "repo-0/index.patch",
    "repo-0/untracked/../outside",
    "repo-0/untracked/.git/config",
    "repo-1/worktree.patch",
    "repo-0/commits.bundle",
    "other",
  ]) {
    expect(await decodeGitWork(envelope(await sample(entry)), ["selected"])).toBeNull();
  }
  for (const data of [
    await sample(),
    await sample(undefined, { bundle: true }),
    await sample(["repo-0/untracked/dir", "repo-0/untracked/dir/child"]),
    await sample(["repo-0/untracked/a", "repo-0/untracked/a"]),
    valid.subarray(0, -512),
    Buffer.concat([valid, valid]),
    Buffer.alloc(4096, 1),
  ]) {
    expect(await decodeGitWork(envelope(data), ["selected"])).toBeNull();
  }
});

test("a recomputed archive digest cannot hide a truncated Git payload", async () => {
  const header = Buffer.from("# v2 git bundle\n" + commit + " HEAD\n\n");
  const pack = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 0x31]), zlib.deflateSync("x")]);
  const checksum = crypto.createHash("sha1").update(pack).digest();
  const decode = async (data: Buffer) =>
    decodeGitWork(envelope(await sample("repo-0/commits.bundle", { bundle: true, content: data })), ["selected"]);
  expect(await decode(Buffer.concat([header, pack, checksum]))).not.toBeNull();
  expect(await decode(header)).toBeNull();
  expect(await decode(Buffer.concat([header, pack, Buffer.alloc(checksum.length)]))).toBeNull();
  expect(await decodeGitWork(envelope(await sample(undefined, { patch: "truncated" })), ["selected"])).toBeNull();
});

test("recovery leaves native archives intact and bounds the encrypted storage format after decryption", async () => {
  const raw = await sample("repo-0/untracked/work");
  const original = raw.toString("base64");
  expect(await expandWorkRecovery(original)).toBe(original);
  const { gzip } = envelope(raw);
  expect(await expandWorkRecovery("gzip:" + gzip)).toBe(original);
  for (const data of ["", "AAAA", gzip + " ", "a".repeat(1024 * 1024), envelope(Buffer.alloc(2 ** 21 + 512)).gzip]) {
    await expect(expandWorkRecovery("gzip:" + data)).rejects.toThrow("invalid_work_archive");
  }
});

test("the private read decoder bounds both encodings and checks integrity", async () => {
  const encoded = envelope(await sample("repo-0/untracked/test"));
  for (const change of [
    { bytes: encoded.bytes - 1 },
    { bytes: 2 ** 21 + 1 },
    { paths: ["other"] },
    { sha256: "0".repeat(64) },
    { gzip: "AAAA" },
    { gzip: encoded.gzip + " " },
    { gzip: "a".repeat(1024 * 1024) },
    { gzip: zlib.gzipSync(Buffer.alloc(2 ** 21 + 1)).toString("base64") },
  ]) {
    expect(await decodeGitWork({ ...encoded, ...change }, ["selected"])).toBeNull();
  }
});

test.each(["linked", "metadata", "outside"] as const)("the private Git read rejects a redirected root (%s)", (kind) => {
  const { result, opens } = collect(undefined, undefined, kind);
  expect(result).toMatchObject({ status: "failed", reason: "collector_failed" });
  expect(opens).toBe(0);
});

test("recovery accepts only unique direct golden directories", () => {
  for (const entry of [
    undefined,
    [],
    [".git"],
    [".."],
    ["a/b"],
    ["/root"],
    ["two", "two"],
    [17],
    Array.from({ length: 17 }, (_, i) => String(i)),
  ])
    expect(() => gitWorkCollector(entry)).toThrow("invalid_request");
});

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

test.each(["--branches", "--tags", "unborn"])("an unpublished commit outside HEAD is bundled (%s)", (ref) => {
  const bundles: string[][] = [];
  const { result } = collect(undefined, (args) => {
    if (args.includes("rev-parse")) return ref === "unborn" ? null : commit;
    if (args.includes("rev-list") && args.includes(ref === "unborn" ? "--branches" : ref)) return "local";
    if (args.includes("bundle")) {
      bundles.push(args.slice(args.indexOf("-") + 1));
      return "packed";
    }
    return "";
  });
  expect(result).toMatchObject({ status: "preserved" });
  expect(bundles).toEqual([[...(ref === "unborn" ? [] : ["HEAD"]), "--branches", "--tags", "--not", "--remotes"]]);
});

test("published history without dirty work requires no bundle", () => {
  expect(collect(undefined, (args) => (args.includes("rev-parse") ? commit : "")).result).toEqual({
    status: "clean",
  });
});

test("a local ref moving during pack invalidates the archive even when HEAD stays put", () => {
  let packed = false;
  const { result } = collect(undefined, (args) => {
    if (args.includes("rev-parse") || args.includes("rev-list")) return commit;
    if (args.includes("for-each-ref")) return packed ? "moved" : "original";
    if (args.includes("bundle")) packed = true;
    return "";
  });
  expect(result).toEqual({ status: "failed", reason: "collector_failed", workAtRisk: true });
});

const timeoutError = { error: { code: "ETIMEDOUT" }, status: null, stdout: Buffer.alloc(0) };

const timeoutOperationCases = [
  ["metadata", false, (args: string[]) => (args.includes("--show-toplevel") ? timeoutError : "")],
  ["config", false, (args: string[]) => (args.includes("config") ? timeoutError : "")],
  ["head", false, (args: string[]) => (args.includes("--verify") ? timeoutError : "")],
  [
    "status",
    false,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("status")) return timeoutError;
      return "";
    },
  ],
  [
    "rev_list",
    false,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("rev-list")) return timeoutError;
      return "";
    },
  ],
  [
    "for_each_ref",
    false,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("for-each-ref")) return timeoutError;
      return "";
    },
  ],
  [
    "unmerged",
    true,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("status")) return "dirty";
      if (args.includes("--unmerged")) return timeoutError;
      return "";
    },
  ],
  [
    "index_diff",
    true,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("status")) return "dirty";
      if (args.includes("diff") && args.includes("--cached")) return timeoutError;
      return "";
    },
  ],
  [
    "worktree_diff",
    true,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("status")) return "dirty";
      if (args.includes("diff") && !args.includes("--cached")) return timeoutError;
      return "";
    },
  ],
  [
    "untracked",
    true,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("status")) return "dirty";
      if (args.includes("--others")) return timeoutError;
      return "";
    },
  ],
  [
    "bundle",
    true,
    (args: string[]) => {
      if (args.includes("--verify")) return commit;
      if (args.includes("rev-list")) return "local";
      if (args.includes("bundle")) return timeoutError;
      return "";
    },
  ],
] as const;

test.each(timeoutOperationCases)(
  "recovery collector classifies ETIMEDOUT by closed Git operation (%s)",
  (operation, workAtRisk, git) => {
    expect(collect(undefined, git).result).toEqual({
      status: "failed",
      reason: "timeout",
      workAtRisk,
      gitTimeoutOperation: operation,
    });
    expect(collect(undefined, git, "direct").result).toEqual({
      status: "failed",
      reason: "timeout",
      workAtRisk,
    });
  },
);

test("recovery collector timeout cases cover every closed operation and omit it on success", () => {
  expect([...timeoutOperationCases.map(([operation]) => operation)].sort()).toEqual(
    [...WORK_PRESERVATION_GIT_TIMEOUT_OPERATIONS].sort(),
  );
  const clean = collect(undefined, (args) => (args.includes("--verify") ? commit : "")).result as Record<
    string,
    unknown
  >;
  expect(clean).toEqual({ status: "clean" });
  expect("gitTimeoutOperation" in clean).toBe(false);
  const preserved = collect().result as Record<string, unknown>;
  expect(preserved).toMatchObject({ status: "preserved" });
  expect("gitTimeoutOperation" in preserved).toBe(false);
});

test("recovery collector retains workAtRisk on a post-confirmation Git timeout and omits the field on non-timeout errors", () => {
  let verifiedHead = 0;
  expect(
    collect(undefined, (args) => {
      if (args.includes("--verify")) return ++verifiedHead > 1 ? timeoutError : commit;
      if (args.includes("status")) return "dirty";
      return "";
    }).result,
  ).toEqual({
    status: "failed",
    reason: "timeout",
    workAtRisk: true,
    gitTimeoutOperation: "head",
  });
  for (const [failure, reason] of [
    [{ error: { code: "EACCES" }, status: null, stdout: Buffer.alloc(0) }, "collector_failed"],
    [{ error: { code: "ENOBUFS" }, status: null, stdout: Buffer.alloc(0) }, "size_limit"],
    [{ status: 1, stdout: Buffer.alloc(0) }, "collector_exit"],
    [{ status: 1, signal: "SIGKILL", stdout: Buffer.alloc(0) }, "collector_signal"],
  ] as const) {
    expect(
      collect(undefined, (args) => {
        if (args.includes("--verify")) return commit;
        if (args.includes("status")) return failure;
        return "";
      }).result,
    ).toEqual({
      status: "failed",
      reason,
      workAtRisk: false,
    });
  }
});

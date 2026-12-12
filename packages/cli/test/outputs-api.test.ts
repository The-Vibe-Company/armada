import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { sandboxOutputOperations } from "@armada/core/contract/sandbox-outputs";
import { run } from "../src/run.ts";
import { memorySessionStore } from "../src/session.ts";

const id = "11111111-1111-4111-8111-111111111111";
const name = "notes #1.bin";
const snapshot = {
  directory: "/home/user/outputs",
  limits: {
    maxFiles: 32,
    maxFileBytes: 32 * 1024 * 1024,
    maxSandboxBytes: 64 * 1024 * 1024,
    maxOrgBytes: 1024 * 1024 * 1024,
  },
  files: [{ name, size: 3, sha256: null, updatedAt: "2026-11-20T00:00:00Z" }],
} satisfies ReturnType<typeof sandboxOutputOperations.listSandboxOutputs.output.parse>;

async function invoke(args: string[], serve: (request: Request) => Response, stdoutIsTTY = false) {
  let out = "";
  let err = "";
  const io = { out: (s: string) => (out += s), err: (s: string) => (err += s) };
  const code = await run(args, io, {
    stdoutIsTTY,
    auth: {
      ...io,
      env: { ARMADA_TOKEN: "fixture", ARMADA_SANDBOX: id },
      session: memorySessionStore(),
      now: () => new Date(0),
      open: () => {},
      fetch: async (url, init) => serve(new Request(String(url), init)),
    },
  });
  return { code, out, err };
}

const work = Buffer.alloc(2048, 63);
const receipt = {
  status: "saved",
  generation: "7",
  recovery_id: "22222222-2222-4222-8222-222222222222",
  bytes: work.length,
  sha256: createHash("sha256").update(work).digest("hex"),
  saved_at: new Date(0).toISOString(),
};

test("work save --after waits once, saves once and prints a usable receipt without archive contents", async () => {
  const calls: string[] = [];
  const bodies: Promise<unknown>[] = [];
  const org = crypto.randomUUID();
  const result = await invoke(["work", "save", "--after", "--timeout", "15", "--org", org], (request) => {
    calls.push(new URL(request.url).pathname);
    bodies.push(request.json());
    return Response.json(calls.length === 1 ? { id, status: "ready", timedOut: false, settled: true } : receipt);
  });
  expect(result.code).toBe(0);
  expect(calls).toEqual(["/api/v1/sandbox/wait", "/api/v1/sandbox/save-work"]);
  expect(await Promise.all(bodies)).toEqual([
    { id, org, timeout_seconds: 15 },
    { id, org },
  ]);
  expect(JSON.parse(result.out)).toEqual({ id, ...receipt });
});

test("an uncertain work save directs the owner to the latest copy without repeating the write", async () => {
  for (const failure of ["disconnect", "invalid receipt", "server failure"]) {
    let calls = 0;
    const result = await invoke(["work", "save", id], () => {
      calls++;
      if (failure === "disconnect") throw Error("private");
      if (failure === "invalid receipt") return Response.json({ status: "saved", archive: "private" });
      return Response.json({ error: "unavailable", details: "private" }, { status: 503 });
    });
    expect(calls).toBe(1);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    const { error } = JSON.parse(result.err);
    expect(error.code).toBe("outcome_unknown");
    expect(error.message).toContain(`armada work download ${id} -o latest.tar`);
    expect(result.err).not.toContain("private");
  }
});

test("a definite work save refusal is distinct from a lost reply", async () => {
  const result = await invoke(["work", "save", id], () =>
    Response.json({ error: "conflict", message: "private" }, { status: 409 }),
  );
  const { error } = JSON.parse(result.err);
  expect(error.code).toBe("conflict");
  expect(error.message).toContain("armada work save --help");
  expect(result.err).not.toContain("private");
});

test("a timeout, a mismatched reply or an unsettled turn never triggers a work save", async () => {
  for (const change of [{ timedOut: true }, { id: crypto.randomUUID() }, { settled: false }, { status: "stopped" }]) {
    const calls: string[] = [];
    const result = await invoke(["work", "save", id, "--after"], (request) => {
      calls.push(new URL(request.url).pathname);
      return Response.json({ id, status: "ready", timedOut: false, settled: true, ...change });
    });
    expect(result.code).not.toBe(0);
    expect(calls).toEqual(["/api/v1/sandbox/wait"]);
  }
});

test("work download verifies an exact receipt and publishes one private file without overwriting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "armada-work-"));
  try {
    const json = join(dir, "receipt.json");
    const path = join(dir, "archive.tar");
    await writeFile(json, JSON.stringify({ id, ...receipt }));
    const bodies: Promise<unknown>[] = [];
    const download = () =>
      invoke(["work", "download", "--receipt", json, "-o", path], (request) => {
        expect(new URL(request.url).pathname).toBe("/api/v1/sandbox/recovery");
        bodies.push(request.json());
        return Response.json({ archive: work.toString("base64") });
      });
    const result = await download();
    expect(result.code).toBe(0);
    expect(await Promise.all(bodies)).toEqual([{ id, recovery_id: receipt.recovery_id }]);
    expect(JSON.parse(result.out)).toEqual({ id, path, bytes: work.length, sha256: receipt.sha256, verified: true });
    expect((await Bun.file(path).arrayBuffer()).byteLength).toBe(work.length);
    expect(Buffer.from(await Bun.file(path).bytes()).equals(work)).toBe(true);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, "keep");
    expect((await download()).code).not.toBe(0);
    expect(await Bun.file(path).text()).toBe("keep");
    expect((await readdir(dir)).sort()).toEqual(["archive.tar", "receipt.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("work download keeps invalid, missing, or mismatched content off disk and out of output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "armada-work-"));
  try {
    const json = join(dir, "receipt.json");
    const path = join(dir, "archive.tar");
    await writeFile(json, JSON.stringify({ id, ...receipt }));
    for (const archive of [null, "invalid-contents", Buffer.alloc(work.length, 71).toString("base64")]) {
      const result = await invoke(["work", "download", id, "--receipt", json, "-o", path], () =>
        Response.json({ archive }),
      );
      expect(result.code).not.toBe(0);
      if (archive) expect(result.out + result.err).not.toContain(archive);
      expect(await readdir(dir)).toEqual(["receipt.json"]);
    }
    let calls = 0;
    for (const args of [
      ["work", "download", crypto.randomUUID(), "--receipt", json, "-o", path],
      ["work", "download", id],
      ["work", "save", "--timeout", "5"],
    ]) {
      expect(
        (
          await invoke(args, () => {
            calls++;
            return Response.json({});
          })
        ).code,
      ).not.toBe(0);
    }
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a clean receipt is never treated as a saved archive", async () => {
  const clean = { status: "clean", generation: "1", previous_recovery_id: receipt.recovery_id };
  const result = await invoke(["work", "save", id], () => Response.json(clean));
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({ id, ...clean });
  const dir = await mkdtemp(join(tmpdir(), "armada-work-"));
  try {
    const file = join(dir, "receipt.json");
    await writeFile(file, result.out);
    let calls = 0;
    const download = await invoke(["work", "download", "--receipt", file, "-o", join(dir, "a.tar")], () => {
      calls++;
      return Response.json({ archive: null });
    });
    expect(download.code).not.toBe(0);
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a latest recovery download makes no receipt verification claim", async () => {
  const dir = await mkdtemp(join(tmpdir(), "armada-work-"));
  try {
    const path = join(dir, "latest.tar");
    const bodies: Promise<unknown>[] = [];
    const result = await invoke(["work", "download", id, "-o", path], (request) => {
      bodies.push(request.json());
      return Response.json({ archive: work.toString("base64") });
    });
    expect(result.code).toBe(0);
    expect(await Promise.all(bodies)).toEqual([{ id }]);
    expect(JSON.parse(result.out)).toEqual({ id, path, bytes: work.length, sha256: receipt.sha256, verified: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outputs lists the saved snapshot of the current sandbox as JSON", async () => {
  const result = await invoke(["outputs"], (request) => {
    expect(request.method).toBe("GET");
    expect(new URL(request.url).pathname).toBe(`/api/v1/sandboxes/${id}/outputs`);
    return Response.json(snapshot);
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual(snapshot);
});

test.each([Uint8Array.of(0, 255, 10), Uint8Array.of()])("outputs saves the exact bytes (%j)", async (bytes) => {
  const dir = await mkdtemp(join(tmpdir(), "armada-outputs-"));
  try {
    const result = await invoke(["outputs", name, "-o", dir], (request) => {
      expect(new URL(request.url).pathname).toBe(`/api/v1/sandboxes/${id}/outputs/notes%20%231.bin`);
      return new Response(bytes.length ? bytes : null, { headers: { "content-length": String(bytes.length) } });
    });
    expect(result.code).toBe(0);
    const path = join(dir, name);
    expect(JSON.parse(result.out)).toEqual({ path });
    expect(await Bun.file(path).bytes()).toEqual(bytes);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outputs rejects an unsafe filename before download", async () => {
  const result = await invoke(["outputs", "../outside"], () => {
    throw new Error("Unexpected request");
  });
  expect(result.code).toBe(2);
  expect(result.err).toContain("Invalid output file name");
});

test("outputs shows the retained snapshot when collection is unavailable", async () => {
  const result = await invoke(
    ["outputs"],
    () => Response.json({ ...snapshot, unavailable: "collector_unsupported" }),
    true,
  );
  expect(result.code).toBe(0);
  expect(result.out).toContain("Output collection is unavailable");
  expect(result.out).toContain(name);
});

test("outputs supports --output alias, rejects conflicting -o/--output, and reports EEXIST clearly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "armada-outputs-alias-"));
  try {
    const first = await invoke(
      ["outputs", name, "--output", dir],
      () => new Response("hi", { headers: { "content-length": "2" } }),
    );
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out)).toEqual({ path: join(dir, name) });

    const duplicate = await invoke(
      ["outputs", name, "--output", dir],
      () => new Response("hi", { headers: { "content-length": "2" } }),
    );
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.err).error).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already exists"),
    });

    const conflict = await invoke(["outputs", name, "-o", dir, "--output", dir], () => {
      throw new Error("Unexpected request");
    });
    expect(conflict.code).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

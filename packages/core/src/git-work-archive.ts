import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { extract } from "tar-stream";
import { z } from "zod";
import { GOLDEN_ROOT, MAX_REPOS } from "./golden-config.ts";
import { PACKED_RECOVERY_LIMIT, RECOVERY_LIMIT } from "./work-preservation-collector.ts";

const manifestSchema = z.strictObject({
  version: z.literal(2),
  unchanged: z
    .array(z.string())
    .min(1)
    .max(MAX_REPOS - 1)
    .optional(),
  repositories: z
    .array(
      z.strictObject({
        path: z.string(),
        directory: z.string(),
        head: z
          .string()
          .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
          .nullable(),
        bundle: z.boolean(),
      }),
    )
    .min(1)
    .max(MAX_REPOS),
});

const inflate = promisify(gunzip);
const gnuLongName = "L".charCodeAt(0);
const gnuLongLink = "K".charCodeAt(0);
const compressedPrefix = "gzip:";
const encodedLimit = 4 * Math.ceil(PACKED_RECOVERY_LIMIT / 3);
const envelope = z.strictObject({
  status: z.literal("preserved"),
  bytes: z.int().min(2048).max(RECOVERY_LIMIT),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  gzip: z.string().min(1).max(encodedLimit),
});

function invalid(): never {
  throw Error("invalid_work_archive");
}

function validateBundleFraming(data: Buffer) {
  const end = data.indexOf("\n\n");
  if (end < 16) invalid();
  const header = data.toString("latin1", 0, end);
  if (!/^# v[23] git bundle\n/.test(header)) invalid();
  const sha256 = header.startsWith("# v3 ") && /^@object-format=sha256$/m.test(header);
  const ref = sha256 ? /^[a-f0-9]{64} (HEAD|refs\/\S+)/m : /^[a-f0-9]{40} (HEAD|refs\/\S+)/m;
  if (!ref.test(header)) invalid();
  const size = sha256 ? 32 : 20;
  const pack = data.subarray(end + 2, -size);
  if (
    pack.length <= 12 ||
    pack.toString("latin1", 0, 4) !== "PACK" ||
    ![2, 3].includes(pack.readUInt32BE(4)) ||
    !pack.readUInt32BE(8) ||
    !createHash(sha256 ? "sha256" : "sha1")
      .update(pack)
      .digest()
      .equals(data.subarray(-size))
  )
    invalid();
}

async function validateArchive(data: Buffer, directories: readonly string[]) {
  if (data.subarray(-1024).some((b) => b !== 0)) invalid();
  const archive = extract();
  const entries = new Set<string>();
  const withWork = new Set<string>();
  let manifest: z.output<typeof manifestSchema> | undefined;
  let end = 0;
  try {
    archive.end(data);
    for await (const entry of archive) {
      const { name, type, size } = entry.header;
      const offset = (entry as typeof entry & { offset?: number }).offset;
      if (
        manifest ||
        offset === undefined ||
        offset < end ||
        size === undefined ||
        size < 0 ||
        !Number.isSafeInteger(size) ||
        (type !== "file" && type !== "symlink") ||
        entries.has(name) ||
        name.length > 4096
      )
        invalid();
      while (end < offset) {
        const flag = data[end + 156];
        if (flag !== gnuLongName && flag !== gnuLongLink) invalid();
        const length = Number.parseInt(data.toString("ascii", end + 124, end + 135), 8);
        if (!Number.isSafeInteger(length) || length < 1 || length > 4097) invalid();
        end += 512 * (1 + Math.ceil(length / 512));
      }
      if (end !== offset) invalid();
      end += 512 * (1 + Math.ceil(size / 512));
      if (end > data.length - 1024) invalid();
      if (name === "manifest.json") {
        if (type !== "file" || size > 16384) invalid();
        manifest = manifestSchema.parse(JSON.parse(data.toString("utf8", offset + 512, offset + 512 + size)));
      } else {
        const untracked = /^repo-\d+\/untracked\//.test(name);
        if (!untracked && !/^repo-\d+\/(?:commits\.bundle|index\.patch|worktree\.patch)$/.test(name)) invalid();
        if (type === "symlink" && (!untracked || size !== 0 || !entry.header.linkname)) invalid();
        if (!untracked) {
          const bytes = data.subarray(offset + 512, offset + 512 + size);
          if (name.endsWith(".bundle")) validateBundleFraming(bytes);
          else if (size && bytes.toString("latin1", 0, 11) !== "diff --git ") invalid();
        }
        for (const part of name.split("/")) {
          if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") invalid();
        }
        if (untracked || size > 0) withWork.add(name.slice(0, name.indexOf("/")));
        entries.add(name);
      }
      entry.resume();
    }
  } finally {
    archive.destroy();
  }
  if (!manifest || end !== data.length - 1024) invalid();
  const sorted = [...entries].map((name) => name.replaceAll("/", "\0")).sort();
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.startsWith(sorted[i - 1] + "\0")) invalid();
  const declared = new Set(directories.map((dir) => GOLDEN_ROOT + "/" + dir));
  if (declared.size !== directories.length || declared.size > MAX_REPOS) invalid();
  for (const path of manifest.unchanged ?? []) if (!declared.delete(path)) invalid();
  const prefixes = new Set<string>();
  for (const [index, repo] of manifest.repositories.entries()) {
    const root = "repo-" + index;
    if (
      repo.directory !== root ||
      !withWork.has(root) ||
      !declared.delete(repo.path) ||
      !entries.has(root + "/index.patch") ||
      !entries.has(root + "/worktree.patch") ||
      repo.bundle !== entries.has(root + "/commits.bundle")
    )
      invalid();
    prefixes.add(root);
  }
  if (declared.size) invalid();
  for (const path of entries) if (!prefixes.has(path.slice(0, path.indexOf("/")))) invalid();
}

async function inflateArchive(gzip: string, maxOutputLength: number) {
  if (!gzip || gzip.length > encodedLimit) invalid();
  const packed = Buffer.from(gzip, "base64");
  if (packed.length > PACKED_RECOVERY_LIMIT || packed.toString("base64") !== gzip) invalid();
  const data = await inflate(packed, { maxOutputLength }).catch(invalid);
  if (data.length < 2048 || data.length > maxOutputLength || data.length % 512) invalid();
  return data;
}

export async function expandWorkRecovery(storage: string) {
  if (!storage.startsWith(compressedPrefix)) return storage;
  const archive = await inflateArchive(storage.slice(compressedPrefix.length), RECOVERY_LIMIT);
  return archive.toString("base64");
}

export async function decodeGitWork(value: unknown, directories: readonly string[]) {
  try {
    const { gzip, bytes, sha256 } = envelope.parse(value);
    const data = await inflateArchive(gzip, bytes);
    if (data.length !== bytes || createHash("sha256").update(data).digest("hex") !== sha256) invalid();
    await validateArchive(data, directories);
    return { storage: compressedPrefix + gzip, bytes, sha256 };
  } catch {
    return null;
  }
}

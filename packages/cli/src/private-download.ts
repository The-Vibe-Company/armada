import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AuthError } from "@armada/auth";

export async function publishDownload(path: string, source: Response | Buffer) {
  const dir = dirname(path);
  let temporaryDir: string | undefined;
  try {
    await mkdir(dir, { recursive: true, ...(Buffer.isBuffer(source) ? { mode: 0o700 } : {}) });
    temporaryDir = await mkdtemp(join(dir, ".armada-output-"));
    const temporaryFile = join(temporaryDir, "download");
    await writeFile(temporaryFile, Buffer.isBuffer(source) ? source : "", { mode: 0o600, flag: "wx" });
    if (source instanceof Response && source.body) await Bun.write(temporaryFile, source);
    await link(temporaryFile, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST")
      throw new AuthError(
        `Output file ${JSON.stringify(path)} already exists. Choose a different destination directory or remove the existing file.`,
        "conflict",
      );
    throw new AuthError("Could not save the sandbox output. Check the destination and retry.", "unavailable");
  } finally {
    if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true });
    if (source instanceof Response && source.body && !source.bodyUsed) await source.body.cancel().catch(() => {});
  }
}

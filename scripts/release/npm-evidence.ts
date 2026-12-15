import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import names from "./npm-packages.json";
import { coordinator, github } from "./readiness.ts";

const targets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const url = "https://github.com/The-Vibe-Company/armada/actions/runs/";
const filename = (name: string, version: string) => `${name.slice(1).replace("/", "-")}-${version}.tgz`;
const checksum = async (path: string) =>
  createHash("sha256")
    .update(await Bun.file(path).bytes())
    .digest("hex");

type Status = { context: string; state: string; target_url: string };
type Artifact = { name: string; digest: string; id: number; expired: boolean };

export function binaryRun(statuses: Status[], publish: string) {
  const stage = (context: string) => {
    const status = statuses.find((item) => item.context === context);
    if (status?.state !== "success" || !status.target_url?.startsWith(url))
      throw new Error(`Missing ${context} evidence.`);
    const id = status.target_url.slice(url.length);
    if (!/^[1-9]\d*$/.test(id)) throw new Error(`Invalid ${context} run ID.`);
    return id;
  };
  if (stage("release/npm") !== publish) throw new Error("The requested run did not publish this version.");
  return stage("release/binaries");
}

export function releaseArtifacts(artifacts: Artifact[], version: string, sha: string) {
  return targets.map((target) => {
    const name = `npm-tarballs-${version}-${sha}-${target}`;
    const matches = artifacts.filter((item) => item.name === name);
    const asset = matches[0];
    if (
      matches.length !== 1 ||
      !asset ||
      asset.expired !== false ||
      !Number.isSafeInteger(asset.id) ||
      asset.id <= 0 ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
    )
      throw new Error(`Expected one unexpired artifact with a digest for ${target}.`);
    return { ...asset, target };
  });
}

export function expectedPackages(manifests: string[], version: string) {
  const expected = new Map<string, string>();
  for (const line of manifests.flatMap((manifest) => manifest.trim().split("\n"))) {
    const match = /^([a-f0-9]{64}) {2}([a-z0-9.-]+\.tgz)$/.exec(line);
    if (!match?.[1] || !match[2] || expected.has(match[2])) throw new Error("Invalid or duplicate checksum entry.");
    expected.set(match[2], match[1]);
  }
  if (expected.size !== names.length) throw new Error("Incomplete npm package set.");
  return names.map((name) => {
    const file = filename(name, version);
    const digest = expected.get(file);
    if (!digest) throw new Error(`Missing manifest entry for ${file}.`);
    return { name, file, digest };
  });
}

async function collect<T>(jobs: Promise<T>[]) {
  const results = await Promise.allSettled(jobs);
  return results.map((item) => {
    if (item.status === "rejected") throw item.reason;
    return item.value;
  });
}

async function verify(version: string, publish: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(publish))
    throw new Error("Usage: bun scripts/release/npm-evidence.ts VERSION PUBLISH_RUN_ID");
  const sha = coordinator(["candidate", publish]);
  if (github(`commits/v${version}`, "--jq", ".sha") !== sha) throw new Error("Release tag differs from candidate.");
  const pages = JSON.parse(github(`commits/${sha}/status?per_page=100`, "--paginate", "--slurp"));
  const source = binaryRun(
    pages.flatMap((page: { statuses: Status[] }) => page.statuses),
    publish,
  );
  if (source !== publish && coordinator(["candidate", source]) !== sha) throw new Error("Wrong binary source.");
  const data = JSON.parse(github(`actions/runs/${source}/artifacts?per_page=100`, "--paginate", "--slurp"));
  const artifacts = releaseArtifacts(
    data.flatMap((page: { artifacts: Artifact[] }) => page.artifacts),
    version,
    sha,
  );
  const dir = mkdtempSync(join(tmpdir(), "armada-published-"));
  try {
    const manifests = await collect(
      artifacts.map(async ({ target, id, digest }) => {
        const archive = join(dir, `${target}.zip`);
        const download = Bun.spawn(["gh", "api", `repos/The-Vibe-Company/armada/actions/artifacts/${id}/zip`], {
          stdout: Bun.file(archive),
          stderr: "ignore",
        });
        if ((await download.exited) !== 0 || `sha256:${await checksum(archive)}` !== digest)
          throw new Error(`Artifact download or checksum failed for ${target}.`);
        const unpack = Bun.spawnSync(["unzip", "-p", archive, `SHA256SUMS-${target}`]);
        if (unpack.exitCode !== 0) throw new Error(`Missing manifest for ${target}.`);
        return unpack.stdout.toString();
      }),
    );
    const packages = expectedPackages(manifests, version);
    const lines = await collect(
      packages.map(async ({ name, file, digest }) => {
        const cwd = join(dir, file);
        mkdirSync(cwd);
        const pack = Bun.spawn(
          [
            "npm",
            "pack",
            `${name}@${version}`,
            "--ignore-scripts",
            "--prefer-online",
            "--logs-max=0",
            "--registry=https://registry.npmjs.org",
          ],
          { cwd, stdout: "ignore", stderr: "ignore" },
        );
        if ((await pack.exited) !== 0) throw new Error(`Registry package unavailable for ${name}@${version}.`);
        if ((await checksum(join(cwd, file))) !== digest)
          throw new Error(`Registry checksum mismatch for ${name}@${version}.`);
        return `| ${name} | ${digest} | match |`;
      }),
    );
    console.log(`[Publication](${url}${publish}) and [binary artifacts](${url}${source}) for ${version} at ${sha}.\n`);
    console.log("| Package | Tested and published SHA-256 | Result |\n| --- | --- | --- |");
    console.log(lines.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await verify(process.argv[2] ?? "", process.argv[3] ?? "");

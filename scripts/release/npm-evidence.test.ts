import { expect, test } from "bun:test";
import { binaryRun, expectedPackages, releaseArtifacts } from "./npm-evidence.ts";
import names from "./npm-packages.json";

const version = "14.23.0";
const sha = "a".repeat(40);
const digest = "f".repeat(64);
const url = "https://github.com/The-Vibe-Company/armada/actions/runs/";

test("recovered publications use the successful source run for the binaries", () => {
  const npm = { context: "release/npm", state: "success", target_url: `${url}12` };
  const binaries = { context: "release/binaries", state: "success", target_url: `${url}11` };
  expect(binaryRun([npm, binaries], "12")).toBe("11");
  expect(() => binaryRun([npm, binaries], "11")).toThrow("did not publish");
  expect(() => binaryRun([npm, { ...binaries, state: "failure" }], "12")).toThrow("release/binaries");
  expect(() => binaryRun([npm, { ...binaries, target_url: "other" }], "12")).toThrow("release/binaries");
});

test("only one digest-bearing platform artifact for the exact release source is accepted", () => {
  const targets = ["linux-x64", "darwin-x64", "linux-arm64", "darwin-arm64"];
  const artifacts = targets.map((target, i) => ({
    name: `npm-tarballs-${version}-${sha}-${target}`,
    digest: `sha256:${digest}`,
    id: i + 1,
    expired: false,
  }));
  expect(releaseArtifacts(artifacts, version, sha).map((artifact) => artifact.target)).toEqual(targets.sort());
  expect(() => releaseArtifacts(artifacts, version, "b".repeat(40))).toThrow();
  expect(() => releaseArtifacts([...artifacts, artifacts[0]!], version, sha)).toThrow();
  for (const change of [{ expired: true }, { digest: "" }, { id: -1 }])
    expect(() => releaseArtifacts([{ ...artifacts[0]!, ...change }, ...artifacts.slice(1)], version, sha)).toThrow();
});

test("the complete manifest set contains each expected package once with its own checksum", () => {
  const entries = names.map((name) => `${digest}  ${name.slice(1).replace("/", "-")}-${version}.tgz`);
  expect(expectedPackages([entries.join("\n")], version).map((item) => item.name)).toEqual(names);
  expect(() => expectedPackages(entries.slice(1), version)).toThrow("Incomplete");
  expect(() => expectedPackages([...entries, entries[0]!], version)).toThrow("duplicate");
  expect(() => expectedPackages(entries, "14.23.1")).toThrow("Missing");
  expect(() => expectedPackages([`${digest}  ../package.tgz`], version)).toThrow("Invalid");
});

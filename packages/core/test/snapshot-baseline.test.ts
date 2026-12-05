import { expect, test } from "bun:test";
import {
  SNAPSHOT_BASELINE_VERSION,
  snapshotBaselineBuilderInstall,
  snapshotBaselineFailure,
  snapshotBaselineFailureMessage,
  snapshotBaselineInstall,
  snapshotBaselineInstallFailure,
  snapshotBaselineVerify,
} from "../src/snapshot-baseline.ts";

test("a baseline failure cannot expose an unrecognized command from the provider", () => {
  expect(
    snapshotBaselineInstallFailure({
      detached: false,
      exitCode: 17,
      stdout: "",
      stderr: "ARMADA_BASELINE_INSTALL_FAILED unrecognized command with private arguments",
      timedOut: false,
      truncated: false,
    }),
  ).toBe("Snapshot baseline installation failed: builder baseline shell (bash or sudo -n bash) exited 17.");
});

test("baseline provisioning reports the protected path component it refused", () => {
  expect(
    snapshotBaselineInstallFailure({
      detached: false,
      exitCode: 86,
      stdout: "",
      stderr: [
        "ARMADA_OUTPUT_COLLECTOR_FAILURE symlink /opt/armada",
        "ARMADA_BASELINE_INSTALL_FAILED install (Bun directory)",
      ].join("\n"),
      timedOut: false,
      truncated: false,
    }),
  ).toBe(
    "Snapshot baseline installation failed: install (Bun directory) exited 86. Failed check: /opt/armada is a symlink.",
  );
});

test("the image baseline fits on a single Dockerfile RUN instruction", () => {
  expect(snapshotBaselineInstall()).not.toContain("\n");
  expect(snapshotBaselineBuilderInstall()).not.toContain("\n");
});

test("baseline v2 installs SHA-256-verified uv for both Linux arches and pinned pnpm", () => {
  expect(SNAPSHOT_BASELINE_VERSION).toBe(2);
  const install = snapshotBaselineInstall();
  expect(install).toContain("npm install -g --no-audit --no-fund pnpm@12.26.0");
  expect(install).not.toContain("--force --no-audit --no-fund pnpm@");
  expect(install).toContain("uv_target=x86_64-unknown-linux-gnu");
  expect(install).toContain("f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9");
  expect(install).toContain("uv_target=aarch64-unknown-linux-gnu");
  expect(install).toContain("0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e");
  expect(install).toContain("https://github.com/astral-sh/uv/releases/download/0.13.13/uv-$uv_target.tar.gz");
  expect(install).toContain("/usr/local/bin/uv");
  expect(install).toContain("/usr/local/bin/uvx");
  expect(
    snapshotBaselineInstallFailure({
      detached: false,
      exitCode: 1,
      stdout: "",
      stderr: "ARMADA_BASELINE_INSTALL_FAILED sha256sum -c (uv archive)",
      timedOut: false,
      truncated: false,
    }),
  ).toBe("Snapshot baseline installation failed: sha256sum -c (uv archive) exited 1.");
  expect(
    snapshotBaselineInstallFailure({
      detached: false,
      exitCode: 1,
      stdout: "",
      stderr: "ARMADA_BASELINE_INSTALL_FAILED npm install (pnpm)",
      timedOut: false,
      truncated: false,
    }),
  ).toBe("Snapshot baseline installation failed: npm install (pnpm) exited 1.");
});

test("baseline v2 verification keys stay within the 32-char DB constraint and report uv/pnpm failures", () => {
  const keys = [...snapshotBaselineVerify.matchAll(/ARMADA_BASELINE_2_FAILED ([^']+)/g)].map((m) => m[1]!);
  expect(keys).toContain("uv");
  expect(keys).toContain("pnpm");
  for (const key of keys) {
    expect(key).toMatch(/^[a-z0-9-]{1,32}$/);
  }
  expect(snapshotBaselineFailure("ARMADA_BASELINE_2_FAILED uv")).toBe("uv");
  expect(snapshotBaselineFailure("ARMADA_BASELINE_2_FAILED pnpm")).toBe("pnpm");
  expect(snapshotBaselineFailure("ARMADA_BASELINE_1_FAILED jq")).toBeUndefined();
  expect(snapshotBaselineFailureMessage("uv")).toBe(
    "Snapshot baseline 2 requires a working uv at the declared version.",
  );
  expect(snapshotBaselineFailureMessage("pnpm")).toBe(
    "Snapshot baseline 2 requires a working pnpm at the declared version.",
  );
});

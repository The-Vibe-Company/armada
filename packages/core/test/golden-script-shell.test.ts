import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependencies } from "../../agent-runtime/package.json";
import { GITHUB_TOKEN_PATTERN, goldenScript, OUTPUT_COLLECTOR_MANAGED_PROBE, withGoldenDirs } from "../src/server.ts";
import { shellQuote } from "../src/shell-quote.ts";

const claudeVersion = dependencies["@anthropic-ai/claude-code"];

/** Pulls one named line-range out of the generated script, by its start and end markers (both included). */
function extract(script: string, startMarker: string, endMarker: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((line) => line.includes(startMarker));
  const end = lines.findIndex((line, index) => index >= start && line.includes(endMarker));
  if (start === -1 || end === -1) throw new Error(`could not find '${startMarker}'..'${endMarker}' in the script`);
  return lines.slice(start, end + 1).join("\n");
}

function fakeBin(dir: string, names: readonly string[]): void {
  mkdirSync(dir, { recursive: true });
  for (const name of new Set([...names, ...(names.includes("npm") ? ["sudo"] : [])])) {
    const path = join(dir, name);
    const body =
      name === "sudo"
        ? '#!/bin/sh\n[ "$1" = -n ] || exit 95\nshift\nexec "$@"\n'
        : name === "npm"
          ? `#!/bin/sh
if [ "$1" = "install" ] && [ "$2" = "--global" ] && [ "$3" = "--prefix" ] && [ "\${5#bun@}" != "$5" ]; then mkdir -p "$4/bin"; printf '#!/bin/sh\necho PINNED\n' > "$4/bin/bun"; chmod +x "$4/bin/bun"; fi
if [ "$1" = install ] && [ "$2" = --global ] && [ "$3" = --prefix ] && [ "$5" = @anthropic-ai/claude-code@${claudeVersion} ]; then mkdir -p "$4/bin"; printf '#!/bin/sh\necho "${claudeVersion} (Claude Code)"\n' > "$4/bin/claude"; chmod +x "$4/bin/claude"; fi
if [ "$1" = install ] && [ "$2" = --global ] && [ "$3" = --prefix ] && [ "$5" = @openai/codex@${dependencies["@openai/codex"]} ]; then mkdir -p "$4/bin"; printf '#!/bin/sh\necho "codex-cli ${dependencies["@openai/codex"]}"\n' > "$4/bin/codex"; chmod +x "$4/bin/codex"; fi
echo "FAKE npm called with: $*"
exit 0
`
          : `#!/bin/sh
echo "FAKE ${name} called with: $*"
exit 0
`;
    writeFileSync(path, body, { mode: 0o755 });
  }
}

test("the inline check shares the exact tightened pattern with the independent scan", () => {
  const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2, branch: "main" }]);
  const script = goldenScript(prepared);
  expect(script).toContain(GITHUB_TOKEN_PATTERN);
  expect(script).not.toContain("gh[suo]_[A-Za-z0-9_-]+");
});

test("real shell: the baseline tolerates a repo with no package.json, pins across repos, and replaces outdated Codex", () => {
  const base = mkdtempSync(join(tmpdir(), "armada-baseline-"));
  try {
    const home = join(base, "home");
    const bin = join(base, "bin");
    mkdirSync(join(home, "nopin"), { recursive: true });
    mkdirSync(join(home, "haspin"), { recursive: true });
    writeFileSync(
      join(home, "haspin", "package.json"),
      JSON.stringify({ packageManager: "bun@9.9.9", devDependencies: { "@playwright/test": "2.0.0" } }),
    );
    fakeBin(bin, ["npm", "curl", "bunx", "bun"]);
    const system = join(home, "system", "bin");
    mkdirSync(system, { recursive: true });
    writeFileSync(join(system, "codex"), "#!/bin/sh\necho codex-cli 0.167.0\n", { mode: 0o755 });

    const prepared = withGoldenDirs([
      { owner: "acme", repo: "nopin", id: 1, installationId: 2, branch: "main" },
      { owner: "acme", repo: "haspin", id: 2, installationId: 2, branch: "main" },
    ]);
    const script = goldenScript(prepared)
      .replace(/\/home\/user/g, home)
      .replaceAll("/usr/local", join(home, "system"));
    const block = extract(script, 'bun_pin=""', "Codex at");

    const result = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", block], {
      env: { PATH: `${bin}:${system}:/usr/bin:/bin`, HOME: home },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("FAKE npm called with: install --global --prefix");
    expect(result.stdout).toContain("bun@9.9.9");
    expect(readlinkSync(join(bin, "bun"))).toBe(join(home, ".bun-npm", "bin", "bun"));
    expect(result.stdout).toContain("@playwright/test@2.0.0");
    expect(result.stdout).toContain(`@anthropic-ai/claude-code@${claudeVersion}`);
    expect(result.stdout).toContain(`@openai/codex@${dependencies["@openai/codex"]}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// Linux CI has passwordless sudo; mount isolation keeps the host installation untouched.
(process.platform === "linux" ? test : test.skip).each([
  ["2.1.322", claudeVersion, true],
  [claudeVersion, claudeVersion, true],
  ["2.1.355", claudeVersion, true],
  ["2.1.322", "2.1.322", false],
])("real shell: Boat absolute Claude pin (%s, installer yields %s, success=%s)", (initial, installed, success) => {
  const base = mkdtempSync(join(tmpdir(), "armada-claude-prefix-"));
  try {
    const local = join(base, "local");
    const bin = join(base, "bin");
    mkdirSync(join(local, "bin"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(local, "bin/claude"), `#!/bin/sh\necho "${initial} (Claude Code)"\n`, { mode: 0o755 });
    // npm fixture installs an executable into the actual requested prefix, not just a log receipt.
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh
set -eu
[ "$1" = install ] && [ "$2" = --global ] && [ "$3" = --prefix ] && [ "$4" = /usr/local ] && [ "$5" = @anthropic-ai/claude-code@${claudeVersion} ] || exit 95
printf '#!/bin/sh\necho "${installed} (Claude Code)"\n' > "$4/bin/claude"
printf 'installed\n' >> "${base}/receipt"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] || exit 95\nshift\nexec "$@"\n', { mode: 0o755 });
    const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2 }]);
    const block = extract(goldenScript(prepared), "armada_phase=harness", "Claude Code at");
    const result = spawnSync(
      "sudo",
      [
        "-n",
        "unshare",
        "--mount",
        "--fork",
        "/bin/bash",
        "-euc",
        'mount --make-rprivate /; mount --bind "$1" /usr/local; export PATH="$2:/usr/bin:/bin"; /bin/bash -euc "$3"; /usr/local/bin/claude --version',
        "fixture",
        local,
        bin,
        block,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(success ? 0 : 96);
    const version = spawnSync(join(local, "bin/claude"), ["--version"], { encoding: "utf8" });
    expect(version.stdout.trim()).toBe(`${installed} (Claude Code)`);
    if (initial === claudeVersion) expect(() => readFileSync(join(base, "receipt"))).toThrow();
    else expect(readFileSync(join(base, "receipt"), "utf8")).toBe("installed\n");
    if (!success) expect(result.stderr).toContain("does not match the managed pin");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** Just the cleanup trap, lifted verbatim out of the real build script, for isolated shell tests. */
function cleanupScript(): string {
  const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2, branch: "main" }]);
  const script = goldenScript(prepared);
  const trap = extract(script, "cleanup_armada_key()", "cleanup_armada_key' EXIT");
  return `set -euo pipefail\n${trap}\n`;
}

test("real shell: cleanup removes only the exact Armada key line and preserves unrelated ones", () => {
  const base = mkdtempSync(join(tmpdir(), "armada-cleanup-"));
  try {
    const home = join(base, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    const key = "ssh-ed25519 AAAAARMADA armada-ephemeral";
    writeFileSync(
      join(home, ".ssh", "authorized_keys"),
      ["ssh-ed25519 AAAABOAT boat-management-key", key, "ssh-ed25519 AAAAOTHER another-key", ""].join("\n"),
    );
    const result = spawnSync("/bin/bash", ["-c", cleanupScript()], {
      env: { PATH: process.env.PATH ?? "", HOME: home, ARMADA_SSH_PUBLIC_KEY: key },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const text = readFileSync(join(home, ".ssh", "authorized_keys"), "utf8");
    expect(text).toContain("boat-management-key");
    expect(text).toContain("another-key");
    expect(text).not.toContain("armada-ephemeral");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("real shell: cleanup removes the file's only line without error", () => {
  const base = mkdtempSync(join(tmpdir(), "armada-cleanup-"));
  try {
    const home = join(base, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    const key = "ssh-ed25519 AAAAARMADA armada-ephemeral";
    writeFileSync(join(home, ".ssh", "authorized_keys"), `${key}\n`);
    const result = spawnSync("/bin/bash", ["-c", cleanupScript()], {
      env: { PATH: process.env.PATH ?? "", HOME: home, ARMADA_SSH_PUBLIC_KEY: key },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("real shell: a genuine cleanup failure fails closed and never overwrites authorized_keys", () => {
  const base = mkdtempSync(join(tmpdir(), "armada-cleanup-"));
  try {
    const home = join(base, "home");
    // authorized_keys is a directory, not a file: grep -F against it is a real I/O error, not "no match".
    mkdirSync(join(home, ".ssh", "authorized_keys"), { recursive: true });
    const key = "ssh-ed25519 AAAAARMADA armada-ephemeral";
    const result = spawnSync("/bin/bash", ["-c", cleanupScript()], {
      env: { PATH: process.env.PATH ?? "", HOME: home, ARMADA_SSH_PUBLIC_KEY: key },
      encoding: "utf8",
    });
    expect(result.status).toBe(96);
    expect(result.stdout).not.toContain(key);
    expect(result.stderr).not.toContain(key);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("clone helper only serves github HTTPS and leaves no token config", () => {
  const token = "ghp_" + "Z".repeat(36);
  const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2, branch: "main" }]);
  const script = goldenScript(prepared);
  const helper = script.match(/export GIT_CONFIG_VALUE_0='([^']+)'/)?.[1];
  expect(helper).toBeDefined();
  const accepted = helper?.includes("protocol=https") && helper.includes("host=github.com");
  const denied = helper?.includes("*) exit 1");
  expect(accepted).toBe(true);
  expect(denied).toBe(true);
  expect(helper).not.toContain(token);
  expect(script).not.toContain("git config --global credential.helper");
  expect(script).toContain("unset GIT_CONFIG_COUNT");
});

test("real shell: pinned Bun replaces an image binary in a non-writable PATH directory", () => {
  const base = mkdtempSync(join(tmpdir(), "armada-baseline-permissions-"));
  const home = join(base, "home");
  const bin = join(base, "bin");
  const system = join(base, "system");
  try {
    mkdirSync(join(home, "web"), { recursive: true });
    writeFileSync(join(home, "web", "package.json"), JSON.stringify({ packageManager: "bun@9.9.9" }));
    fakeBin(bin, ["npm", "bunx", "claude", "codex"]);
    fakeBin(system, ["bun"]);
    // Model the immutable image's PATH directory, not a writable fake binary directory.
    expect(spawnSync("chmod", ["555", system]).status).toBe(0);
    const bashEnv = join(base, "bash-env");
    const events = join(base, "events");
    // The real image resolves Bun at this fixed privileged path. Map only that path
    // to our owned readonly fixture; no process receives a host-system write target.
    writeFileSync(
      bashEnv,
      `command() {
  if [ "$#" -eq 2 ] && [ "$1" = -v ] && [ "$2" = bun ]; then printf '%s\\n' /usr/local/bin/bun;
  else builtin command "$@"; fi
}
ln() {
  if [ "$#" -eq 4 ] && [ "$1" = -sf ] && [ "$2" = -- ] && [ "$3" = "$HOME/.bun-npm/bin/bun" ] && [ "$4" = /usr/local/bin/bun ]; then
    printf 'unprivileged-denied\\n' >> "$ARMADA_TEST_EVENTS"
    return 1
  fi
  case "\${!#}" in /usr/*|/bin/*) return 95 ;; esac
  builtin command ln "$@"
}
`,
      { mode: 0o600 },
    );
    writeFileSync(
      join(bin, "sudo"),
      `#!/bin/sh
set -eu
[ "$#" -eq 6 ] && [ "$1" = -n ] && [ "$2" = ln ] && [ "$3" = -sf ] && [ "$4" = -- ] && [ "$5" = "$HOME/.bun-npm/bin/bun" ] && [ "$6" = /usr/local/bin/bun ] || exit 95
printf 'privileged-replacement\\n' >> "$ARMADA_TEST_EVENTS"
chmod 755 "$ARMADA_TEST_IMAGE_BIN"
/bin/ln -sf -- "$5" "$ARMADA_TEST_IMAGE_BIN/bun"
chmod 555 "$ARMADA_TEST_IMAGE_BIN"
`,
      { mode: 0o700 },
    );
    const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2 }]);
    const block = extract(goldenScript(prepared).replace(/\/home\/user/g, home), 'bun_pin=""', "armada_phase=chromium");
    const result = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", block], {
      env: {
        PATH: `${system}:${bin}:/usr/bin:/bin`,
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        BASH_ENV: bashEnv,
        ARMADA_TEST_EVENTS: events,
        ARMADA_TEST_IMAGE_BIN: system,
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(readFileSync(events, "utf8")).toBe("unprivileged-denied\nprivileged-replacement\n");
    const fresh = spawnSync("/bin/sh", ["-c", "bun"], {
      env: { PATH: `${system}:${bin}:/usr/bin:/bin`, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
      encoding: "utf8",
    });
    expect(fresh.status).toBe(0);
    expect(fresh.stdout).toContain("PINNED");
  } finally {
    spawnSync("chmod", ["755", system]);
    rmSync(base, { recursive: true, force: true });
  }
});

// This shell protocol is the production transport boundary; no real Git, network,
// installation or user credential store participates in these cases.
test.each([
  ["protocol=https\nhost=github.com\nwwwauth[]=Basic realm=GitHub\n\n", true],
  ["protocol=https\nhost=github.com:443\nusername=git\ncapability[]=authtype\n\n", true],
  ["protocol=https\nhost=other.example\nwwwauth[]=Basic realm=GitHub\n\n", false],
  ["protocol=http\nhost=github.com\n\n", false],
  ["protocol=https\nwwwauth[]=Basic realm=GitHub\n\n", false],
])(
  "checkout credential protocol tolerates challenge metadata without widening host access (%j)",
  async (description, accepted) => {
    const { goldenCheckoutScript } = await import("../src/server.ts");
    const script = goldenCheckoutScript([{ owner: "acme", repo: "private", dir: "private", branch: "main" }]);
    const result = spawnSync(
      "/bin/bash",
      [
        "-c",
        `set -euo pipefail
    git() { printf '%s' "$FIXTURE_CREDENTIAL_INPUT" | sh -c "\${GIT_CONFIG_VALUE_0#\\!} get"; }
    ${script}`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          ARMADA_GIT_TOKEN: "synthetic-credential",
          FIXTURE_CREDENTIAL_INPUT: description,
        },
        encoding: "utf8",
      },
    );
    expect(result.status === 0).toBe(accepted);
    expect(result.stdout).toBe(accepted ? "username=x-access-token\npassword=synthetic-credential\n" : "");
  },
);

test.each([
  ["fatal: Authentication failed for https://opaque@example/", "auth_denied"],
  ["fatal: Repository not found. opaque", "repository_not_found"],
  ["fatal: Remote branch missing not found in upstream origin opaque", "branch_missing"],
  ["fatal: unable to access opaque: Could not resolve host", "transport_failed"],
  ["fatal: git-lfs opaque error", "lfs_failed"],
  ["fatal: destination path opaque already exists and is not an empty directory.", "destination_exists"],
  ["fatal: opaque: No space left on device", "storage_failed"],
  ["fatal: arbitrary-opaque-error", "unknown"],
])("clone stderr is reduced to a closed category (%s)", async (stderr, reason) => {
  const { goldenCheckoutScript } = await import("../src/server.ts");
  const script = goldenCheckoutScript([{ owner: "acme", repo: "private", dir: "private", branch: "main" }]);
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
    git() { printf '%s\\n' "$FIXTURE_GIT_STDERR" >&2; return 128; }
    ${script}`,
    ],
    {
      env: { PATH: process.env.PATH ?? "", ARMADA_GIT_TOKEN: "synthetic-credential", FIXTURE_GIT_STDERR: stderr },
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(128);
  expect(result.stderr).toBe(`ARMADA_GIT_FAILURE 1 ${reason}\n`);
  expect(result.stderr).not.toContain("opaque");
  expect(result.stderr).not.toContain("synthetic-credential");
});

test("clone diagnostics finish in repository order and an empty failed checkout gets its own unknown reason", async () => {
  const { goldenCheckoutScript } = await import("../src/server.ts");
  const script = goldenCheckoutScript([
    { owner: "acme", repo: "first", dir: "first", branch: "main" },
    { owner: "acme", repo: "second", dir: "second", branch: "main" },
  ]);
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
    git() { if [ "\${@: -1}" = /home/user/first ]; then printf 'Authentication failed warning opaque\\n' >&2; return 0; fi; return 128; }
    ${script}`,
    ],
    { env: { PATH: process.env.PATH ?? "", ARMADA_GIT_TOKEN: "synthetic-credential" }, encoding: "utf8" },
  );
  expect(result.status).toBe(128);
  expect(result.stderr).toBe("ARMADA_GIT_FAILURE 1 auth_denied\nARMADA_GIT_FAILURE 2 unknown\n");
});

test.each([false, true])(
  "per-repository history overrides checkout default without changing other repositories (shallowDefault=%s)",
  async (shallow) => {
    const { goldenCheckoutScript } = await import("../src/server.ts");
    const script = goldenCheckoutScript(
      [
        { owner: "acme", repo: "default", dir: "default", branch: "main" },
        { owner: "acme", repo: "full", dir: "full", branch: "main", history: "full" },
        { owner: "acme", repo: "short", dir: "short", branch: "main", history: "shallow" },
      ],
      { shallow },
    );
    const result = spawnSync("/bin/bash", ["-c", `set -euo pipefail\ngit() { printf '%s\\n' "$*"; }\n${script}`], {
      env: { PATH: process.env.PATH ?? "", ARMADA_GIT_TOKEN: "fixture_only" },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const invocations = result.stdout
      .trim()
      .split("\n")
      .map((line) => line.split(" "));
    expect(invocations.map((args) => args.includes("--depth=1"))).toEqual([shallow, false, true]);
    expect(invocations.every((args) => args.includes("--single-branch"))).toBe(true);
  },
);

test.each([
  ["the managed collector answers", "probe", 0],
  ["the image already ships the managed Bun", "preinstalled", 0],
  ["the pinned Bun has inherited non-root owners", "inherited-owners", 0],
  ["the pinned Bun has an unprotected parent", "writable-parent", 0],
  ["the pinned Bun parent is searchable only by root", "root-only-parent", 0],
  ["the pinned Bun has a symlinked parent", "symlink-parent", 86],
  ["an incompatible Bun exits 0 without answering", "help", 96],
])("the golden build provisions its own collector Bun and requires the probe answer: %s", (_, mode, status) => {
  const base = mkdtempSync(join(tmpdir(), "golden-collector-"));
  try {
    const bin = join(base, "bin");
    const optRoot = join(base, "opt");
    const opt = join(optRoot, "armada");
    mkdirSync(bin);
    mkdirSync(optRoot);
    // The repository pinned an old Bun first on PATH: it must never become the collector.
    writeFileSync(join(bin, "bun"), "#!/bin/sh\n[ \"$1\" = --version ] && echo 1.0.0 || echo 'Bun CLI help'\n", {
      mode: 0o755,
    });
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1 $2" = "-n --" ] || exit 95\nshift 2\nexec "$@"\n', {
      mode: 0o755,
    });
    // CI runs without root. Keep real fixture modes and virtualize root ownership.
    writeFileSync(
      join(bin, "stat"),
      `#!/bin/sh
case "$4" in
  "${optRoot}"|"${optRoot}"/*)
    mode=$(/usr/bin/stat -c %a -- "$4") || exit $?
    owner=0
    [ ! -f "$4.fixture-owner" ] || owner=$(cat "$4.fixture-owner")
    printf '%s %s\\n' "$owner" "$mode"
    ;;
  *) printf '0 755\\n' ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "install"),
      `#!/bin/bash
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
exec /usr/bin/install "\${args[@]}"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh
[ "$1 $2 $3 $5" = "install --global --prefix bun@1.4.2" ] || exit 95
: > "$HOME/npm-called"
mkdir -p "$4/bin"
printf '#!/bin/sh\\n[ "$1" = --version ] && echo 1.4.2 || echo armada-output-collector-ready\\n' > "$4/bin/bun"
chmod +x "$4/bin/bun"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "chown"), '#!/bin/sh\nrm -f -- "$4.fixture-owner"\n', { mode: 0o755 });
    if (mode === "inherited-owners") {
      mkdirSync(opt);
      writeFileSync(`${optRoot}.fixture-owner`, "1000");
      writeFileSync(`${opt}.fixture-owner`, "1000");
    }
    if (mode === "symlink-parent") symlinkSync(bin, opt);
    if (mode === "preinstalled" || mode === "writable-parent" || mode === "root-only-parent") {
      mkdirSync(join(opt, "runtime-bun"), { recursive: true });
      if (mode === "writable-parent") chmodSync(opt, 0o775);
      if (mode === "root-only-parent") chmodSync(opt, 0o700);
      writeFileSync(
        join(opt, "runtime-bun", "bun"),
        '#!/bin/sh\n[ "$1" = --version ] && echo 1.4.2 || echo armada-output-collector-ready # image\n',
        { mode: 0o755 },
      );
    }
    const prepared = withGoldenDirs([{ owner: "acme", repo: "web", id: 1, installationId: 2 }]);
    const probe = mode !== "help" ? `${opt}/runtime-bun/bun probe` : `${bin}/bun probe`;
    const block = extract(goldenScript(prepared), "armada_phase=output_collector", "probe did not answer")
      .replaceAll("/opt", optRoot)
      .replaceAll(shellQuote(OUTPUT_COLLECTOR_MANAGED_PROBE.replaceAll("/opt", optRoot)), shellQuote(probe))
      .replaceAll("/usr/bin/stat", join(bin, "stat"))
      .replaceAll("/usr/bin/install", join(bin, "install"))
      .replaceAll("/usr/bin/chown", join(bin, "chown"));
    const result = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", `set +e\nIFS=$'\\n\\t'\n${block}`], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: base },
      encoding: "utf8",
    });
    expect(result.status).toBe(status);
    if (mode === "inherited-owners") {
      expect(existsSync(`${optRoot}.fixture-owner`)).toBe(false);
      expect(existsSync(`${opt}.fixture-owner`)).toBe(false);
    }
    if (mode === "symlink-parent") {
      expect(result.stderr).toContain("ARMADA_OUTPUT_COLLECTOR_FAILURE symlink");
      expect(existsSync(join(bin, "runtime-bun"))).toBe(false);
      return;
    }
    if (mode === "writable-parent" || mode === "root-only-parent") expect(statSync(opt).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(opt, "runtime-bun", "bun"), "utf8")).toContain("armada-output-collector-ready");
    expect(existsSync(join(base, "npm-called"))).toBe(
      mode === "probe" || mode === "help" || mode === "inherited-owners",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

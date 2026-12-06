import { MANAGED_BUN, MANAGED_BUN_PROVISION, outputCollectorFailureDetail } from "./managed-bun-path.ts";
import type { ExecResult } from "./provider.ts";
import { shellQuote } from "./shell-quote.ts";

export const SNAPSHOT_BASELINE_VERSION = 2;

const NODE = "22.22.2";
const NPM = "10.9.7";
const PNPM = "12.26.0";
const UV = "0.13.13";
const GIT = "2.52.0";
export const SNAPSHOT_BASELINE_BUN = "1.4.2";

// Debian provides the OS tools and security updates. Explicit overrides keep the
// Modal distribution's existing apt locks for packages already in its contract.
const packages = [
  "python3",
  "python3-venv",
  "python3-pip",
  "gh",
  "build-essential",
  "curl",
  "unzip",
  "jq",
  "ripgrep",
  "ca-certificates",
  "openssh-client",
  "util-linux",
  "xz-utils",
  "perl",
  "libcurl4-openssl-dev",
  "libssl-dev",
  "libexpat1-dev",
  "zlib1g-dev",
] as const;

const installFailure = "ARMADA_BASELINE_INSTALL_FAILED";

const managedBunProvisionLines = [...MANAGED_BUN_PROVISION.split("\n"), "provision_managed_bun_dirs"].map(shellQuote);
const provisionManagedBun = `/bin/sh -c "$(printf '%s\\n' ${managedBunProvisionLines.join(" ")})"`;

function installSteps(apt: string, reportStep = false, cache = false) {
  return [
    ["apt-get update", "apt-get update"],
    [
      "apt-get install",
      `apt-get ${cache ? "-o Dir::Cache::archives=/var/cache/armada-apt " : ""}install -y --no-install-recommends ${apt}`,
    ],
    ["mktemp -d", "work=$(mktemp -d)"],
    [null, "trap 'rm -rf -- \"$work\"' EXIT"],
    ["cd to the temporary directory", 'cd "$work"'],
    [
      "select Node archive for uname -m",
      `case "$(uname -m)" in x86_64) arch=x64; node_sha=88fd1ce767091fd8d4a99fdb2356e98c819f93f3b1f8663853a2dee9b438068a ;; aarch64|arm64) arch=arm64; node_sha=e9e1930fd321a470e29bb68f30318bf58e3ecb4acb4f1533fb19c58328a091fe ;; *) echo "Snapshot baseline: unsupported Node architecture" >&2; ${reportStep ? "false" : "exit 1"} ;; esac`,
    ],
    [
      "curl (Node archive)",
      `curl -fsSL --retry 3 -o node.tar.xz "https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-$arch.tar.xz"`,
    ],
    ["sha256sum -c (Node archive)", `printf '%s  node.tar.xz\\n' "$node_sha" | sha256sum -c -`],
    ["tar (Node archive)", "tar -xJf node.tar.xz --strip-components=1 -C /usr/local"],
    ["npm install (Bun)", `npm install -g --force --no-audit --no-fund bun@${SNAPSHOT_BASELINE_BUN}`],
    [
      "npm install (pnpm)",
      `{ rm -rf /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pn /usr/local/bin/pnpx /usr/local/bin/pnx && npm install -g --no-audit --no-fund pnpm@${PNPM}; }`,
    ],
    ...(cache ? [] : ([["npm cache clean", "npm cache clean --force"]] as [string, string][])),
    ["install (Bun directory)", provisionManagedBun],
    [
      "install (Bun executable)",
      `/usr/bin/install -o root -g root -m 555 -T /usr/local/lib/node_modules/bun/bin/bun.exe ${MANAGED_BUN}`,
    ],
    [
      "select uv archive for uname -m",
      `case "$(uname -m)" in x86_64) uv_target=x86_64-unknown-linux-gnu; uv_sha=f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9 ;; aarch64|arm64) uv_target=aarch64-unknown-linux-gnu; uv_sha=0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e ;; *) echo "Snapshot baseline: unsupported uv architecture" >&2; ${reportStep ? "false" : "exit 1"} ;; esac`,
    ],
    [
      "curl (uv archive)",
      cache
        ? `uv_archive="/var/cache/armada-uv/${UV}-$uv_target.tar.gz"; if ! printf '%s  %s\\n' "$uv_sha" "$uv_archive" | sha256sum -c - >/dev/null 2>&1; then curl -fsSL --retry 3 -o uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV}/uv-$uv_target.tar.gz"; else cp -- "$uv_archive" uv.tar.gz; fi`
        : `curl -fsSL --retry 3 -o uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV}/uv-$uv_target.tar.gz"`,
    ],
    ["sha256sum -c (uv archive)", `printf '%s  uv.tar.gz\\n' "$uv_sha" | sha256sum -c -`],
    ["tar (uv archive)", cache ? 'tar -xzf uv.tar.gz && cp -- uv.tar.gz "$uv_archive"' : "tar -xzf uv.tar.gz"],
    [
      "install (uv executables)",
      `{ /usr/bin/install -o root -g root -m 755 -T "uv-$uv_target/uv" /usr/local/bin/uv && /usr/bin/install -o root -g root -m 755 -T "uv-$uv_target/uvx" /usr/local/bin/uvx; }`,
    ],
    [
      "curl (Git archive)",
      `curl -fsSL --retry 3 -o git.tar.xz 'https://www.kernel.org/pub/software/scm/git/git-${GIT}.tar.xz'`,
    ],
    [
      "sha256sum -c (Git archive)",
      `printf '%s  git.tar.xz\\n' 3cd8fee86f69a949cb610fee8cd9264e6873d07fa58411f6060b3d62729ed7c5 | sha256sum -c -`,
    ],
    ["tar (Git archive)", "tar -xJf git.tar.xz"],
    ["cd to the Git source directory", `cd git-${GIT}`],
    [
      "make install (Git)",
      "make -s -j2 prefix=/usr NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PYTHON=YesPlease INSTALL_SYMLINKS=YesPlease install",
    ],
    ["rm (apt lists)", "rm -rf /var/lib/apt/lists/*"],
  ] satisfies [string | null, string][];
}

export function snapshotBaselineInstall(
  locks: Partial<Record<(typeof packages)[number], string>> = {},
  extraPackages: readonly string[] = [],
): string {
  const apt = [...packages.map((name) => (locks[name] ? `${name}=${locks[name]}` : name)), ...extraPackages]
    .map(shellQuote)
    .join(" ");
  return renderInstall(apt, false);
}

export function snapshotBaselineBuilderInstall() {
  return renderInstall(packages.map(shellQuote).join(" "), true);
}

export const snapshotBaselineCacheMounts = ["apt", "npm", "uv"]
  .map((name) => `--mount=type=cache,target=/var/cache/armada-${name},sharing=locked`)
  .join(" ");

export function snapshotBaselineCachedInstall() {
  return renderInstall(packages.map(shellQuote).join(" "), false, true);
}

function renderInstall(apt: string, reportStep: boolean, cache = false) {
  return [
    "set -eu",
    "export PATH=/usr/local/bin:/usr/bin:/bin DEBIAN_FRONTEND=noninteractive",
    ...(cache ? ["export npm_config_cache=/var/cache/armada-npm"] : []),
    ...installSteps(apt, reportStep, cache).map(([step, command]) =>
      reportStep && step !== null
        ? `${command} || { status=$?; echo ${shellQuote(`${installFailure} ${step}`)} >&2; exit "$status"; }`
        : command,
    ),
  ].join("; ");
}

export function snapshotBaselineInstallFailure(result: ExecResult) {
  if (result.detached) return "Snapshot baseline installation returned a detached command.";
  if (result.timedOut) return "Snapshot baseline installation timed out.";
  const steps = installSteps("").map(([step]) => step);
  const marker = result.stderr.split("\n").findLast((line) => line.startsWith(`${installFailure} `));
  const step = marker?.slice(installFailure.length + 1);
  const command = step && steps.includes(step) ? step : "builder baseline shell (bash or sudo -n bash)";
  const status = Number.isInteger(result.exitCode) ? `exited ${result.exitCode}` : "returned no exit code";
  const failedCheck =
    result.exitCode === 86 && step === "install (Bun directory)"
      ? result.stderr.split("\n").map(outputCollectorFailureDetail).findLast(Boolean)
      : undefined;
  return `Snapshot baseline installation failed: ${command} ${status}.${failedCheck ? ` Failed check: ${failedCheck}.` : ""}`;
}

const checks = {
  python3: `python3 -c 'import sys; assert sys.version_info >= (3, 11)' && /usr/bin/python3 -c 'import sys; assert sys.version_info >= (3, 11)'`,
  "python3-venv": "python3 -c 'import venv, ensurepip'",
  "python3-pip": "python3 -m pip --version",
  uv: `case "$(/usr/local/bin/uv --version)" in 'uv ${UV}'|'uv ${UV} '*) ;; *) false ;; esac && case "$(uv --version)" in 'uv ${UV}'|'uv ${UV} '*) ;; *) false ;; esac && case "$(/usr/local/bin/uvx --version)" in 'uvx ${UV}'|'uvx ${UV} '*) ;; *) false ;; esac && case "$(uvx --version)" in 'uvx ${UV}'|'uvx ${UV} '*) ;; *) false ;; esac`,
  node: `[ "$(node --version)" = 'v${NODE}' ]`,
  npm: `[ "$(npm --version)" = '${NPM}' ]`,
  pnpm: `(cd / && [ "$(/usr/local/bin/pnpm --version)" = '${PNPM}' ] && [ "$(pnpm --version)" = '${PNPM}' ])`,
  // The golden recipe can select a different project Bun on PATH.
  bun: `bun --version && [ "$(${MANAGED_BUN} --version)" = '${SNAPSHOT_BASELINE_BUN}' ]`,
  git: `[ "$(/usr/bin/git --version)" = 'git version ${GIT}' ] && [ "$(git --version)" = 'git version ${GIT}' ]`,
  gh: "/usr/bin/gh --version && gh --version",
  "build-essential": "cc --version && c++ --version && make --version && test -r /usr/include/stdio.h",
  curl: "curl --version",
  unzip: "unzip -v",
  jq: "jq --version",
  ripgrep: "rg --version",
  "ca-certificates": "test -s /etc/ssl/certs/ca-certificates.crt",
  "openssh-client": "ssh -V",
  "util-linux": "flock --version",
};

const failurePrefix = `ARMADA_BASELINE_${SNAPSHOT_BASELINE_VERSION}_FAILED`;
export const snapshotBaselineVerify = Object.entries(checks)
  .map(([tool, check]) => `{ ${check}; } >/dev/null 2>&1 || { echo '${failurePrefix} ${tool}' >&2; exit 1; }`)
  .join("; ");

export type SnapshotBaselineTool = keyof typeof checks;

export function isSnapshotBaselineTool(value: unknown): value is SnapshotBaselineTool {
  return typeof value === "string" && Object.hasOwn(checks, value);
}

export function snapshotBaselineFailure(output: string): SnapshotBaselineTool | undefined {
  for (const line of output.split("\n")) {
    const message = line.replace(/^#\d+ \d+(?:\.\d+)? /, "").trim();
    if (!message.startsWith(`${failurePrefix} `)) continue;
    const tool = message.slice(failurePrefix.length + 1);
    if (isSnapshotBaselineTool(tool)) return tool;
  }
}

export function snapshotBaselineFailureMessage(tool: SnapshotBaselineTool): string {
  return `Snapshot baseline ${SNAPSHOT_BASELINE_VERSION} requires a working ${tool} at the declared version.`;
}

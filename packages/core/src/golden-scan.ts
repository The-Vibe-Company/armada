import { GoldenError } from "./golden-config.ts";
import type { Provider } from "./provider.ts";
import { shellQuote } from "./shell-quote.ts";
import { SKILLPACK_TOKEN_PATTERN } from "./skillpack-token.ts";
import { ARMADA_API_KEY_PATTERN } from "./token-redaction.ts";

/**
 * GitHub's real token shapes: a one- or two-letter type prefix, an underscore, then a long run of
 * base62 characters with no separators (classic PATs `ghp_`, OAuth `gho_`, GitHub App
 * user-to-server `ghu_`, installation `ghs_` and refresh `ghr_` tokens are all `gh[a-z]_` plus 36+
 * such characters; fine-grained PATs are `github_pat_<22 chars>_<59+ chars>`). A short,
 * underscore-separated placeholder such as a test fixture (`ghs_test_secret`,
 * `ghu_caller_access_token`) does not match this: that is deliberate, so a repository that merely
 * mentions a token's shape (this file's own tests, for instance) is not itself flagged.
 */
export const GITHUB_TOKEN_PATTERN = "gh[oprsu]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9]{20,}_[A-Za-z0-9]{36,}";

/**
 * Boat's synchronous command API accepts only 1–600 seconds (SDK CommandRequest).
 * Use its full budget; timeout still fails closed, never snapshots a partial scan.
 */
const TIMEOUT_SECONDS = 600;

export { SKILLPACK_TOKEN_PATTERN } from "./skillpack-token.ts";

/** Where a token could land: the repos' working trees, root's home (some tooling runs as root) and /tmp. */
const SCAN_ROOTS = "/home/user /root /tmp";

// Read Git's batch protocol by byte length so object content cannot impersonate a header.
const scanGitObjects = String.raw`import re
import subprocess
import sys
import threading

pattern = re.compile(sys.argv[1].encode("ascii"))
partial_pat = re.compile(rb"github_pat_[A-Za-z0-9]{20,}(?:_[A-Za-z0-9]{0,35})?\Z")
header_pattern = re.compile(rb"([0-9a-f]{40}|[0-9a-f]{64}) (blob|commit|tag|tree) ([0-9]{1,20})\n")
git = subprocess.Popen(sys.argv[2:], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
git_error = False

def drain_stderr():
    global git_error
    while git.stderr.read(65536):
        git_error = True

drain = threading.Thread(target=drain_stderr)
drain.start()
hit = None
try:
    while header := git.stdout.readline(128):
        record = header_pattern.fullmatch(header)
        if not record:
            raise ValueError("invalid Git batch header")
        sha, kind, size = record.groups()
        remaining = int(size)
        tail = b""
        while remaining:
            count = min(remaining, 65536)
            chunk = git.stdout.read(count)
            if len(chunk) != count:
                raise ValueError("truncated Git object")
            remaining -= count
            if hit is None:
                window = tail + chunk
                if pattern.search(window):
                    hit = (sha, kind)
                else:
                    tail = window[-512:]
                    # Preserve the prefix if a long first segment outlives the overlap.
                    partial = partial_pat.search(window)
                    if partial and partial.start() < len(window) - len(tail):
                        tail = b"github_pat_" + tail
        if git.stdout.read(1) != b"\n":
            raise ValueError("invalid Git batch delimiter")
finally:
    git.stdout.close()
    status = git.wait()
    drain.join()
if status or git_error:
    sys.exit(95)
if hit:
    print(hit[0].decode("ascii"), hit[1].decode("ascii"))
`;

/**
 * The fail-closed check before a golden builder may be snapshotted: no GitHub token anywhere on
 * its disk. Three exit codes, none of which is a bare 0/1 a future caller could misread: `97` is a
 * token found, `95` is the scan itself failing to run (a permission or I/O error, or git refusing
 * to answer), and anything else (a crash) is also treated as a failure. A real error is never
 * confused with "nothing found": `grep` exits 1 for no match and 2+ for a real failure, and only
 * the latter stops the scan itself. The Git batch reader checks framing and Git's own
 * diagnostics and exit code before reporting a result. A root we were never granted any access to at
 * all (the ordinary case for `/root` under the sandbox's own unprivileged user) is skipped, not an
 * error: there is nothing a process with no access to a tree could have put there, or could have
 * hidden from this scan by chmod-ing one file inside a tree we *do* otherwise own. Only filenames
 * and object shas are ever inspected for *presence* of a match (`grep -l`/`-q`); the matched text
 * itself is never printed, logged, or returned.
 */
export function goldenScanScript(extraRoots: readonly string[] = [], repositoryDirs: readonly string[] = []): string {
  validateRepositoryDirs(repositoryDirs);
  if (extraRoots.some((root) => !/^\/[A-Za-z0-9_./-]+$/.test(root)))
    throw new GoldenError("invalid_config", "Invalid scan root.");
  const roots = [SCAN_ROOTS, ...extraRoots].join(" ");
  const script = [
    "set -u",
    // Inert helper code is allowed; workload state and resident brokers are not.
    "for path in /home/user/.armada-helper /root/.armada-helper /home/user/.local/state/armada/helper /root/.local/state/armada/helper /run/armada-helper /tmp/armada-helper /home/user/.armada/github-* /root/.armada/github-*; do",
    '  if [ -e "$path" ] || [ -L "$path" ]; then exit 97; fi',
    "done",
    "for comm in /proc/[0-9]*/comm; do",
    '  [ -r "$comm" ] || continue',
    '  name=$(cat "$comm" 2>/dev/null) || { [ ! -e "$comm" ] && continue; exit 95; }',
    '  case "$name" in armada-helper|armada-broker|armada-github-b*) exit 97 ;; esac',
    "done",
    `pattern='${GITHUB_TOKEN_PATTERN}|${SKILLPACK_TOKEN_PATTERN}|${ARMADA_API_KEY_PATTERN}|armada_gh_[a-f0-9]{64}'`,
    `roots='${roots}'`,
    "scan_repository() {",
    "  repository=0",
    ...repositoryDirs.map(
      (directory, index) =>
        `  case "$1" in "/home/user/${directory}"|"/home/user/${directory}/"*) repository=${index + 1}; return ;; esac`,
    ),
    "}",
    "scan_report_location() {",
    '  scan_repository "$2"',
    '  printf "ARMADA_SCAN_LOCATION %s %s %s %s\\n" "$repository" "$1" "${3:--}" "${4:--}"',
    "}",
    // Classify paths in memory; only fixed labels and counts leave this process.
    "scan_location() {",
    '  case "$1" in',
    "    /root/.prime/*|/home/user/.prime/*) location=image_prime_tooling ;;",
    "    */.git/config) location=git_config ;;",
    "    */.git/objects/*) location=git_storage ;;",
    "    */.git/*) location=git_metadata ;;",
    "    */.git-credentials|*/.config/git/credentials|*/.netrc|*/.config/gh/hosts.yml|*/.npmrc) location=credential_file ;;",
    "    */.bash_history|*/.zsh_history|*/.python_history|*/.node_repl_history|*/.local/share/fish/fish_history) location=shell_history ;;",
    "    */.gitconfig|*/.config/git/config) location=git_global_config ;;",
    "    */.bashrc|*/.profile|*/.bash_profile|*/.bash_login|*/.zshrc|*/.zprofile) location=shell_startup ;;",
    "    */.npm/*|*/.cache/*|*/.bun/install/cache/*) location=package_cache ;;",
    "    */.env|*/.env.*|*/environ|*/environment) location=environment_file ;;",
    "    */.config/*) location=tool_config ;;",
    "    */.local/share/*|*/.local/state/*) location=application_state ;;",
    "    /home/user/*) location=user_home ;;",
    "    /root/*) location=root_home ;;",
    "    /tmp/*) location=temporary ;;",
    "    *) location=other ;;",
    "  esac",
    "}",
    "scan_counts() {",
    "  local surface=$1 path location count located=0",
    "  local -A counts=()",
    "  while IFS= read -r -d '' path; do",
    '    scan_location "$path"',
    '    if [ "$located" -eq 0 ]; then scan_report_location "$surface" "$path"; located=1; fi',
    // For an otherwise unclassified root-home content hit, distinguish GNU grep's binary
    // heuristic from text without emitting file names or bytes. This is diagnostic only:
    // both classes still reject, and a failed classification fails the scan closed.
    '    if [ "$surface" = file_content ] && [ "$location" = root_home ]; then',
    '      LC_ALL=C grep -IqE "$pattern" "$path" 2>/dev/null',
    "      local kind_status=$?",
    '      case "$kind_status" in',
    "        0) location=root_home_text ;;",
    "        1) location=root_home_binary ;;",
    "        *) return 95 ;;",
    "      esac",
    "    fi",
    "    counts[$location]=$(( ${counts[$location]:-0} + 1 ))",
    "  done",
    "  for location in image_prime_tooling git_config git_storage git_metadata credential_file package_cache environment_file shell_history git_global_config shell_startup tool_config application_state user_home root_home root_home_text root_home_binary temporary other; do",
    "    count=${counts[$location]:-0}",
    '    if [ "$count" -gt 0 ]; then printf "ARMADA_SCAN_MATCH %s %s %s\n" "$surface" "$location" "$count"; fi',
    "  done",
    "  return $((97 * located))",
    "}",
    // The working tree and dotfiles (shell history, credential caches, .git/config and its other
    // plain-text metadata: a credential helper or a remote URL can carry a token) across every
    // root. -a forces grep to search binary files too, so a token baked into a compiled artifact
    // is not skipped; .git's own packed objects are covered, decompressed, by the object scan
    // below, so scanning them again here only costs time, never correctness.
    //
    // Only `/home/user` is ours unconditionally; `/root` is included for a builder that happens to
    // run as root, but the ordinary case is a sandbox user with no access to it at all (not even to
    // list it) — grep then exits 2 for "permission denied" on the directory itself, which is not
    // the same as a hidden file inside a root we do own, and must not fail the scan closed: skip a
    // root outright when we cannot even read or search it, the same way a missing one is skipped.
    "scan_roots=()",
    "for root in $roots; do",
    '  [ -d "$root" ] || continue',
    '  [ -r "$root" ] && [ -x "$root" ] || continue',
    '  scan_roots+=("$root")',
    // Paths can themselves leak a token; test NUL-separated names without ever printing one.
    '  find "$root" -print0 2>/dev/null | LC_ALL=C grep -zEa "$pattern" 2>/dev/null | scan_counts path_name',
    '  path_statuses=("${PIPESTATUS[@]}")',
    '  if [ "${path_statuses[0]}" -ne 0 ] || [ "${path_statuses[1]}" -gt 1 ]; then exit 95; fi',
    '  if [ "${path_statuses[2]}" -ne 0 ]; then exit "${path_statuses[2]}"; fi',
    // Skip indexed Git pack bodies only. Names, pack sidecars and orphan files are still scanned.
    '  find "$root" -regextype posix-extended \\( -type d \\( -path /proc -o -path /sys -o -path /dev \\) \\) -prune -o \\( -type f -regex \'.*/\\.git/objects/pack/pack-([a-f0-9]{40}|[a-f0-9]{64})\\.pack\' -exec bash -c \'git_dir=${1%/objects/pack/*}; test ! -e "$git_dir/commondir" && test ! -L "$git_dir/commondir" && test -f "${1%.pack}.idx"\' _ {} \\; \\) -o -type f -print0 2>/dev/null |',
    '    xargs -0r bash -c \'pattern=$1; shift; LC_ALL=C grep -laZE "$pattern" -- "$@" 2>/dev/null; [ "$?" -le 1 ]\' _ "$pattern" | scan_counts file_content',
    '  content_statuses=("${PIPESTATUS[@]}")',
    '  if [ "${content_statuses[0]}" -ne 0 ] || [ "${content_statuses[1]}" -ne 0 ]; then exit 95; fi',
    '  if [ "${content_statuses[2]}" -ne 0 ]; then exit "${content_statuses[2]}"; fi',
    "done",
    // Git history includes reachable and unreachable objects alike: material removed by an
    // amend or reset can remain in loose objects or in a pack with no reference to it.
    // Tree objects also carry names of paths that no longer exist in the working tree. Scan their
    // expanded bytes along with the contents of blobs, commit messages, and annotated tags.
    // The object scan streams expanded bytes in memory and returns only the first matching hash
    // and type after a successful scan. Warnings from Git also fail closed, because corrupt packs
    // can be ignored by Git with an otherwise successful exit status.
    // Looking up an introducing commit is optional diagnostic work after a confirmed hit.
    'for root in "${scan_roots[@]}"; do',
    '  find "$root" \\( -name .git \\( -type d -o -type f \\) -o -name HEAD -type f \\) -print0 2>/dev/null |',
    '  { seen=(); while IFS= read -r -d "" entry; do',
    "    case $entry in",
    "      */.git) repo=${entry%/.git}; gitdir=$entry",
    '        if [ -f "$entry" ]; then',
    "          LC_ALL=C grep -q '^gitdir: ' \"$entry\" 2>/dev/null || continue",
    "          gitdir=$(/usr/bin/git rev-parse --resolve-git-dir \"$entry\" 2>/dev/null && printf .) || exit 95; gitdir=${gitdir%$'\\n.'}",
    "        fi ;;",
    "      */.git/HEAD) continue ;;",
    "      */HEAD) gitdir=${entry%/HEAD}; repo=$gitdir",
    '        [ -d "$gitdir/objects" ] && [ -f "$gitdir/config" ] || continue ;;',
    "    esac",
    '    if [ -d "$gitdir/objects" ] && { [ -e "$gitdir/commondir" ] || [ -L "$gitdir/commondir" ]; }; then exit 95; fi',
    '    gitdir=$(cd -P -- "$gitdir" 2>/dev/null && printf "%s." "$PWD") || exit 95; gitdir=${gitdir%.}',
    '    for scanned in "${seen[@]+"${seen[@]}"}"; do [ "$scanned" != "$gitdir" ] || continue 2; done',
    '    seen+=("$gitdir")',
    `    hit=$(GIT_NO_LAZY_FETCH=1 env -u GIT_COMMON_DIR -u GIT_OBJECT_DIRECTORY /usr/bin/python3 -I -S -c ${shellQuote(scanGitObjects)} "$pattern" /usr/bin/git -c safe.directory="$repo" -C "$repo" --git-dir="$gitdir" cat-file --batch-all-objects --unordered --batch 2>/dev/null) || exit 95`,
    '    [ -n "$hit" ] || continue',
    '    read -r sha kind <<< "$hit"',
    "    commit=-",
    '    if [ "$kind" = commit ]; then commit=$sha; elif [ "$kind" = blob ] && command -v timeout >/dev/null 2>&1; then',
    '      commits=$(GIT_NO_LAZY_FETCH=1 env -u GIT_COMMON_DIR -u GIT_OBJECT_DIRECTORY timeout 1s /usr/bin/git -c safe.directory="$repo" -C "$repo" --git-dir="$gitdir" log --all --reverse --topo-order --format=%H --find-object="$sha" 2>/dev/null)',
    "      if [ \"$?\" -eq 0 ]; then commit=${commits%%$'\\n'*}; fi",
    "    fi",
    '    [[ "$commit" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] || commit=-',
    '    scan_report_location git_object "$repo" "$sha" "$commit"',
    '    printf "ARMADA_SCAN_MATCH git_object git_storage 1\\n"',
    "    exit 97",
    "  done; }",
    '  git_statuses=("${PIPESTATUS[@]}")',
    '  if [ "${git_statuses[1]}" -eq 97 ]; then exit 97; fi',
    '  if [ "${git_statuses[0]}" -ne 0 ] || [ "${git_statuses[1]}" -ne 0 ]; then exit 95; fi',
    "done",
    "exit 0",
  ].join("\n");
  return script;
}

export async function scanGoldenSandbox(
  provider: Provider,
  sandboxId: string,
  context?: { buildId?: string; repositories?: readonly string[] },
): Promise<void> {
  const script = goldenScanScript([], context?.repositories);
  const result = await provider.exec({
    sandboxId,
    // Root-owned image files are part of the snapshot. Non-interactive sudo fails closed when
    // unavailable or unauthorized instead of prompting or silently omitting /root.
    command: `if [ "$(id -u)" -eq 0 ]; then exec bash -c ${shellQuote(script)}; else exec sudo -n bash -c ${shellQuote(script)}; fi`,
    cwd: "/home/user",
    timeoutSeconds: TIMEOUT_SECONDS,
  });
  if (result.detached)
    throw new GoldenError("setup_failed", "The secret scan started in the background.", {
      safeMessage: "The secret scan started in the background.",
    });
  if (result.timedOut)
    throw new GoldenError("setup_failed", "The secret scan timed out.", { safeMessage: "The secret scan timed out." });
  if (result.exitCode === 97) {
    reportScanMatches(result.stdout, context?.buildId);
    const location = safeScanLocation(result.stdout, context?.repositories ?? []);
    const recovery = location?.configuredGitObject
      ? ' If you verified the match is a historical false positive and do not need older commits, set history: "shallow" for this repository in the snapshot config and rebuild.'
      : "";
    const message = location
      ? `Secret scan found token-shaped material: ${location.description}. Remove credentials from repositories and setup before rebuilding; the golden was not saved.${recovery}`
      : "Secret scan found token-shaped material on disk. Remove credentials from repositories and setup before rebuilding; the golden was not saved.";
    throw new GoldenError("setup_failed", message, { safeMessage: message });
  }
  if (result.exitCode !== 0) {
    throw new GoldenError("setup_failed", "The secret scan could not run to completion; the golden was not saved.", {
      safeMessage: "The secret scan could not run to completion; the golden was not saved.",
    });
  }
}

/** Provider output is untrusted. Never log it, a path, or an unmatched diagnostic line. */
function reportScanMatches(stdout: string, buildId?: string): void {
  const correlation = buildId && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(buildId) ? { buildId } : {};
  let reported = false;
  for (const line of stdout.slice(0, 8192).split("\n").slice(0, 64)) {
    const match =
      /^ARMADA_SCAN_MATCH (file_content|path_name|git_object) (image_prime_tooling|git_config|git_storage|git_metadata|credential_file|package_cache|environment_file|shell_history|git_global_config|shell_startup|tool_config|application_state|user_home|root_home|root_home_text|root_home_binary|temporary|other) ([1-9][0-9]{0,8})$/.exec(
        line,
      );
    if (!match) continue;
    const surface = match[1];
    console.error(
      JSON.stringify({
        event: "golden_scan_rejected",
        ...correlation,
        surface,
        locationClass: match[2],
        count: Number(match[3]),
        countUnit:
          surface === "git_object" ? "matching_objects" : surface === "path_name" ? "matching_paths" : "matching_files",
        scope: "first_rejected_scan_step",
      }),
    );
    reported = true;
  }
  if (!reported)
    console.error(JSON.stringify({ event: "golden_scan_rejected", ...correlation, diagnostics: "unavailable" }));
}

function validateRepositoryDirs(directories: readonly string[]): void {
  const token = new RegExp(
    `${GITHUB_TOKEN_PATTERN}|${SKILLPACK_TOKEN_PATTERN}|${ARMADA_API_KEY_PATTERN}|armada_gh_[a-f0-9]{64}`,
  );
  if (
    directories.length > 16 ||
    directories.some((directory) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(directory) || token.test(directory))
  )
    throw new GoldenError("invalid_config", "Invalid repository directory for scan diagnostics.");
}

/** No filenames, provider payloads or matched values are accepted by this closed diagnostic protocol. */
function safeScanLocation(
  stdout: string,
  repositories: readonly string[],
): { description: string; configuredGitObject: boolean } | undefined {
  for (const line of stdout.slice(0, 8192).split("\n").slice(0, 64)) {
    const match =
      /^ARMADA_SCAN_LOCATION (0|[1-9]|1[0-6]) (file_content|path_name|git_object) (-|[a-f0-9]{40}|[a-f0-9]{64}) (-|[a-f0-9]{40}|[a-f0-9]{64})$/.exec(
        line,
      );
    if (!match) continue;
    const index = Number(match[1]);
    if (index !== 0 && index > repositories.length) continue;
    const where = index === 0 ? "outside configured repositories" : `repository ${repositories[index - 1]}`;
    if (match[2] === "git_object") {
      if (match[3] === "-") continue;
      return {
        description: `${where}, git object ${match[3]}${match[4] !== "-" ? `, commit ${match[4]}` : ""}`,
        configuredGitObject: index !== 0,
      };
    }
    if (match[3] !== "-" || match[4] !== "-") continue;
    return {
      description: `${where}, ${match[2] === "file_content" ? "file content" : "path name"}`,
      configuredGitObject: false,
    };
  }
  return undefined;
}

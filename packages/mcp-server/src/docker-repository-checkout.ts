import { type GoldenRepo, pushLedgerInstall } from "@armada/core";

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Prepare explicit Docker repositories before allowing the first prompt. */
export function dockerRepositoryCheckout(repos: readonly GoldenRepo[], root: string): string {
  return [
    "set -euo pipefail",
    "export GIT_TERMINAL_PROMPT=0",
    `checkout_repository() (
  url=$1
  branch=$2
  destination=$3
  git init --quiet -- "$destination"
  cd "$destination"
  git remote add origin "$url"
  # A ref advertisement names the remote default; one fetch then carries both tips (no second clone round).
  default_ref=$(git ls-remote --symref origin HEAD | awk '$1 == "ref:" && $3 == "HEAD" { print $2 }')
  case "$default_ref" in
    refs/heads/?*) ;;
    *) printf '%s\\n' 'Could not resolve the remote default branch.' >&2; exit 1 ;;
  esac
  default_tracking="refs/remotes/origin/\${default_ref#refs/heads/}"
  launch_ref="refs/heads/$branch"
  launch_tracking="refs/remotes/origin/$branch"
  refspecs=("+$default_ref:$default_tracking")
  if [ "$launch_ref" != "$default_ref" ]; then refspecs+=("+$launch_ref:$launch_tracking"); fi
  for depth in 3 32 128 512; do
    filters=()
    # Both tips are already available after the first round. Fetch commit history cheaply.
    if [ "$depth" -gt 3 ]; then filters=(--filter=tree:0); fi
    git fetch --no-tags --depth="$depth" "\${filters[@]}" origin "\${refspecs[@]}"
    if git merge-base "$default_tracking" "$launch_tracking" >/dev/null; then
      git symbolic-ref refs/remotes/origin/HEAD "$default_tracking"
      git switch --quiet --track -c "$branch" "$launch_tracking"
      exit
    fi
  done
  printf '%s\\n' 'Could not establish a merge base with the default branch within 512 commits.' >&2
  exit 1
)`,
    // Pushes of new branches must update origin tracking refs for the push ledger.
    `track_pushes() (
  cd "$1"
  git config --local --replace-all remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  ${pushLedgerInstall}
)`,
    ...repos.flatMap((repo) => {
      const destination = quote(`${root}/${repo.dir}`);
      return [
        `checkout_repository ${quote(repo.url)} ${quote(repo.branch)} ${destination}`,
        `track_pushes ${destination}`,
      ];
    }),
  ].join("\n");
}

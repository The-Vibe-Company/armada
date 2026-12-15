#!/usr/bin/env bash
# Run from the verified tarball directory with the CLI, SDK, then platform tarball filenames.
set -euo pipefail
: "${VERSION:?VERSION is required}" "${DIST_TAG:?DIST_TAG is required}" "${PUBLISH:?PUBLISH is required}"

dry=()
if [ "$PUBLISH" != true ]; then dry=(--dry-run); fi

if [ "$PUBLISH" = true ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### npm publication for $VERSION"
    echo
    echo '| Package | Upload | Registry wait | Attempts | Last registry error | Result |'
    echo '| --- | ---: | ---: | ---: | --- | --- |'
  } >> "$GITHUB_STEP_SUMMARY"
fi

record_package() {
  if [ "$PUBLISH" = true ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '| %s | %s | %s | %s | %s | %s |\n' "$1" "$upload" "$2" "$3" "$4" "$5" >> "$GITHUB_STEP_SUMMARY"
  fi
}

publish_package() {
  local name=$1 tarball=$2
  upload=existing
  if [ "$PUBLISH" = true ] && npm view "$name@$VERSION" version --prefer-online > /dev/null 2>&1; then
    echo "$name@$VERSION is already published."
    return
  fi
  local started=$SECONDS
  if ! npm publish "./$tarball" --access public --tag "$DIST_TAG" --provenance ${dry[@]+"${dry[@]}"}; then
    upload="$((SECONDS - started))s"
    record_package "$name" - - - "upload failed"
    return 1
  fi
  if [ "$PUBLISH" = true ]; then
    upload="$((SECONDS - started))s"
    echo "Published $name@$VERSION in $upload."
  fi
}

main=$1
sdk=$2
shift 2

package_for() {
  local file=${1#the-vibe-company-}
  echo "@the-vibe-company/${file%"-$VERSION.tgz"}"
}

if [ "$PUBLISH" = true ]; then
  wait_seconds=${NPM_PUBLISH_WAIT_SECONDS:-900}
  poll_seconds=${NPM_PUBLISH_POLL_SECONDS:-5}
  if ! [[ "$wait_seconds" =~ ^[0-9]+$ && "$poll_seconds" =~ ^[0-9]+$ ]]; then
    echo "NPM_PUBLISH_WAIT_SECONDS and NPM_PUBLISH_POLL_SECONDS must be integers." >&2
    exit 1
  fi
  wait_seconds=$((10#$wait_seconds))
  poll_seconds=$((10#$poll_seconds))
  if [ "$poll_seconds" -eq 0 ]; then
    echo "NPM_PUBLISH_POLL_SECONDS must be positive." >&2
    exit 1
  fi
  registry_dir=$(mktemp -d)
  trap 'rm -rf "$registry_dir"' EXIT
  wait_for_package() {
    local name=$1 tarball=$2 destination=$3
    local started=$SECONDS waited=0 elapsed remaining fetch_timeout delay
    local attempts=0 details reason last_reason=- last_log=0 result
    mkdir -p "$destination"
    while true; do
      # Each platform gets its own bounded budget. The parallel waits cannot let
      # one slow registry replica consume another platform's availability window.
      elapsed=$((SECONDS - started))
      if [ "$waited" -gt "$elapsed" ]; then elapsed=$waited; fi
      remaining=$((wait_seconds - elapsed))
      fetch_timeout=$((remaining > 0 ? remaining * 1000 : 1))
      attempts=$((attempts + 1))
      if details=$(npm pack "$name@$VERSION" --ignore-scripts --prefer-online --logs-max=0 \
        --fetch-retries=0 --fetch-timeout="$fetch_timeout" --pack-destination "$destination" 2>&1); then
        # Recovery rebuilds can differ from the immutable original release.
        # Compare bytes only when this invocation uploaded the staged tarball.
        result=retrieved
        if [ "$upload" != existing ]; then
          if ! cmp -s "$tarball" "$destination/$(basename "$tarball")"; then
            record_package "$name" "$((SECONDS - started))s" "$attempts" "$last_reason" "byte mismatch"
            echo "Registry tarball for $name@$VERSION differs from the staged artifact." >&2
            return 1
          fi
          result=verified
        fi
        record_package "$name" "$((SECONDS - started))s" "$attempts" "$last_reason" "$result"
        echo "Registry tarball for $name@$VERSION retrieved in $((SECONDS - started))s after the publish or skip."
        return 0
      fi
      reason=unknown
      if [[ "$details" =~ code[[:space:]]+(ETARGET|E404|E401|E403|E429|E5[0-9][0-9]|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EINTEGRITY)($|[[:space:]]) ]]; then
        reason=${BASH_REMATCH[1]}
      fi
      elapsed=$((SECONDS - started))
      if [ "$waited" -gt "$elapsed" ]; then elapsed=$waited; fi
      remaining=$((wait_seconds - elapsed))
      if [ "$remaining" -le 0 ]; then
        record_package "$name" "$((SECONDS - started))s" "$attempts" "$reason" "timed out"
        echo "Timed out waiting for registry tarball $name@$VERSION after $attempts attempts ($reason). Launcher publication refused." >&2
        return 1
      fi
      delay=$poll_seconds
      if [ "$delay" -gt "$remaining" ]; then delay=$remaining; fi
      if [ "$reason" != "$last_reason" ] || ((elapsed - last_log >= 30)); then
        echo "Waiting for registry tarball $name@$VERSION ($reason, attempt $attempts, $remaining seconds remaining)."
        last_reason=$reason
        last_log=$elapsed
      fi
      sleep "$delay"
      waited=$((elapsed + delay))
    done
  }
  # Independent uploads can overlap each other and their registry propagation.
  publish_platform() {
    local name=$1 tarball=$2 destination=$3 upload
    publish_package "$name" "$tarball"
    wait_for_package "$name" "$tarball" "$destination"
  }
  pids=()
  for tarball in "$@"; do
    publish_platform "$(package_for "$tarball")" "$tarball" "$registry_dir/$tarball" &
    pids+=("$!")
  done
  failed=false
  for pid in "${pids[@]}"; do
    if ! wait "$pid"; then failed=true; fi
  done
  if [ "$failed" = true ]; then exit 1; fi
else
  for tarball in "$@"; do
    publish_package "$(package_for "$tarball")" "$tarball"
  done
fi

for tarball in "$main" "$sdk"; do
  name=$(package_for "$tarball")
  publish_package "$name" "$tarball"
  if [ "$upload" = existing ]; then
    record_package "$name" - - - skipped
  else
    record_package "$name" - - - published
  fi
done

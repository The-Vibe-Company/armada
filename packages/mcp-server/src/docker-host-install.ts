import { join } from "node:path";
import { VERSION } from "@armada/core";
import type { Route } from "./http.ts";

/** Public script contains build pins, never tokens. Only the one-use token is accepted in installer argv. */
export function createDockerHostInstallRoute(directory: string | undefined, publicUrl: string): Route {
  return async (request) => {
    const url = new URL(request.url);
    if (!["/install-host.sh", "/api/docker-host/install.json"].includes(url.pathname)) return null;
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const publicOrigin = new URL(publicUrl);
    if (!directory || publicOrigin.protocol !== "https:") return new Response(null, { status: 404 });
    try {
      const data = await Bun.file(join(directory, "docker-host.json")).json();
      const pins: Record<string, string> = {};
      for (const target of ["x64", "arm64", "darwin-x64", "darwin-arm64"]) {
        const digest: unknown = data[target];
        if (digest === undefined && target.startsWith("darwin-")) continue;
        if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid host artifact");
        pins[target] = digest;
      }
      if (url.pathname === "/api/docker-host/install.json")
        return Response.json(
          { version: VERSION, ...pins },
          { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
        );
      // URL.origin is not shell text: encode its bytes before embedding in shell.
      const origin = Buffer.from(publicOrigin.origin).toString("base64");
      return new Response(
        `#!/bin/sh
set -eu
[ "$#" -eq 2 ] && [ "$1" = --token ] || { echo 'Usage: sh -s -- --token ONE_TIME_TOKEN' >&2; exit 1; }
token=$2
set --
case "$token" in *[!a-f0-9]*|'') echo 'Invalid one-time token.' >&2; exit 1 ;; esac
[ "\${#token}" -eq 64 ] || { echo 'Invalid one-time token.' >&2; exit 1; }
umask 077
platform=$(uname -s)
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo 'Unsupported host architecture.' >&2; exit 1 ;;
esac
case "$platform" in
  Linux)
    tools='curl sha256sum base64 flock systemctl loginctl docker'
    decode=-d
    case "$arch" in
      x64) digest=${pins.x64} ;;
      arm64) digest=${pins.arm64} ;;
    esac
    ;;
  Darwin)
    tools='curl shasum base64 docker'
    decode=-D
    case "$arch" in
      x64) digest='${pins["darwin-x64"] ?? ""}' ;;
      arm64) digest='${pins["darwin-arm64"] ?? ""}' ;;
    esac
    [ -n "$digest" ] || { echo "The server has no Docker host artifact for darwin-$arch." >&2; exit 1; }
    ;;
  *) echo 'Linux with systemd or macOS with launchd is required.' >&2; exit 1 ;;
esac
for tool in $tools; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing $tool; install it before adding this Docker host." >&2; exit 1; }
done
if [ "$platform" = Linux ]; then
  systemctl --user show-environment >/dev/null 2>&1 || {
    echo 'A working systemd user session is required. Log in as the user who will run the host service.' >&2; exit 1;
  }
fi
if ! docker info >/dev/null 2>&1; then
  echo 'Docker must be running and usable by this user. Run docker info for details.' >&2; exit 1
fi
if [ "$platform" = Linux ]; then
  loginctl enable-linger || {
    echo 'Ask the administrator to enable linger for this user.' >&2; exit 1;
  }
  [ "$(loginctl show-user "$(id -u)" -p Linger --value)" = yes ] || {
    echo 'Enable reboot persistence with loginctl enable-linger; if denied, ask the administrator to enable linger for this user.' >&2; exit 1;
  }
fi
server=$(printf '%s' '${origin}' | base64 "$decode")
# The CLI and optional global install are pinned to this server release, not latest.
package='@the-vibe-company/armada@${VERSION}'
offer_cli() {
  if command -v bun >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
    echo 'This npm launcher needs Node for the bare armada command. With Bun only, use: bun x --bun '"$package"
    return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    global_command="bun add -g $package"
  else
    global_command="npm install -g $package"
  fi
  if [ -t 1 ] && [ -r /dev/tty ] && ( : </dev/tty ) 2>/dev/null; then
    printf 'Install the armada command on this machine? [y/N] ' >/dev/tty
    answer=n
    IFS= read -r answer </dev/tty || answer=n
    case "$answer" in
      y|Y|yes|YES)
        if command -v bun >/dev/null 2>&1; then
          bun add -g "$package" || echo "Host is installed; global CLI installation failed. Try: $global_command" >&2
        else
          npm install -g "$package" || echo "Host is installed; global CLI installation failed. Try: $global_command" >&2
        fi
        ;;
      *) echo "To install the CLI later: $global_command" ;;
    esac
  else
    echo "To install the CLI later (requires Bun or Node/npm): $global_command"
  fi
}
if command -v bun >/dev/null 2>&1; then
  printf '%s\\n' "$token" | bun x --bun "$package" host install --server "$server"
  unset token
  offer_cli
  exit 0
elif command -v npm >/dev/null 2>&1 && command -v npx >/dev/null 2>&1; then
  printf '%s\\n' "$token" | npx -y "$package" host install --server "$server"
  unset token
  offer_cli
  exit 0
fi
echo 'Bun and npm/npx are unavailable; using the pinned standalone host binary (Node is not required).'
binary="$HOME/.local/bin/armada-docker-host"
refuse_symlinks() {
  for path do
    [ ! -L "$path" ] || { echo 'Refusing a symbolic link in the Docker host installation path.' >&2; exit 1; }
  done
}
refuse_symlinks "$HOME" "$HOME/.local" "$HOME/.local/bin" "$binary"
mkdir -p "$HOME/.local/bin"
tmp=$(mktemp -d "$HOME/.local/bin/.armada-host-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -q --fail --silent --show-error --proto '=https' "$server/api/runtime/artifacts/$digest" -o "$tmp/host"
host_hash() {
  if [ "$platform" = Darwin ]; then shasum -a 256; else sha256sum; fi
}
actual=$(host_hash < "$tmp/host")
[ "\${actual%% *}" = "$digest" ] || { echo 'Docker host artifact digest mismatch.' >&2; exit 1; }
chmod 700 "$tmp/host"

# The verified current daemon can report the origin even for a legacy installation.
instance=
service=armada-docker-host.service
host_cmd() {
  executable=$1
  shift
  if [ -n "$instance" ]; then "$executable" "$@" --instance "$instance"; else "$executable" "$@"; fi
}
target_hash=$(printf '%s' "$server" | host_hash)
target_instance=\${target_hash%% *}
if [ -e "$HOME/.local/bin/armada-docker-host@$target_instance" ]; then
  instance=$target_instance
  binary="$HOME/.local/bin/armada-docker-host@$instance"
  service="armada-docker-host@$instance.service"
elif [ -e "$binary" ]; then
legacy_status=$("$tmp/host" status) || {
  echo "Cannot safely identify the existing Docker host; the new token was not exchanged. Run $binary status before retrying." >&2; exit 1;
}
case "$legacy_status" in
  *'"registered":true'*)
    existing_server=$(printf '%s' "$legacy_status" | sed -n 's/.*"server":"\\([^"]*\\)".*/\\1/p')
    if [ -z "$existing_server" ]; then
      echo "Cannot identify the existing server; the new token was not exchanged. Install Bun or Node/npm, then run: armada host install --server $server" >&2; exit 1
    fi
    if [ "$existing_server" != "$server" ]; then
      instance=$target_instance
      binary="$HOME/.local/bin/armada-docker-host@$instance"
      service="armada-docker-host@$instance.service"
      echo "This machine is already connected to $existing_server. Installing an independent instance for $server."
    fi
    ;;
esac
fi
refuse_symlinks "$binary"
if [ "$platform" = Darwin ]; then
  label="co.thevibecompany.armada-docker-host\${instance:+.$instance}"
  agents="$HOME/Library/LaunchAgents"
  refuse_symlinks "$HOME/Library" "$agents" "$agents/$label.plist"
fi
if [ -e "$binary" ]; then
  [ -f "$binary" ] && [ -x "$binary" ] || { echo 'The host binary path must be an executable file.' >&2; exit 1; }
  status=$(host_cmd "$binary" status) || {
    echo "Could not read the existing registration. State and the new token have been preserved. Run $binary status\${instance:+ --instance $instance} to diagnose it." >&2; exit 1;
  }
  printf 'Existing Docker host: %s\\n' "$status"
  case "$status" in
    *'"registered":true'*)
      host_cmd "$tmp/host" upgrade --server "$server"
      if ! printf '%s\\n' "$token" | host_cmd "$tmp/host" reuse-registration --server "$server"; then
        echo 'This machine is already registered. Could not look up its name; use armada host ls. The unused ticket expires automatically.'
      fi
      unset token
      echo 'Keeping the existing registration. Ctrl-C stops host add waiting if the unused ticket could not be canceled.'
      case "$status" in *'"connected":true'*) echo 'connected'; offer_cli; exit 0 ;; esac
      if [ "$platform" = Linux ]; then
        echo 'Restarting the existing user service and waiting for it to reconnect.'
        systemctl --user restart "$service"
        diagnostic="journalctl --user -u $service"
      else
        # The managed upgrade starts the launchd agent before returning.
        diagnostic="launchctl print gui/$(id -u)/$label"
      fi
      attempt=0
      while [ "$attempt" -lt 60 ]; do
        if host_cmd "$binary" status | grep -q '"connected":true'; then echo 'connected'; offer_cli; exit 0; fi
        attempt=$((attempt + 1))
        sleep 1
      done
      echo "Existing host is still offline. Registration preserved. Check $diagnostic; to replace it safely, run $binary uninstall\${instance:+ --instance $instance}, then paste a fresh command." >&2
      exit 1
      ;;
    *'"registered":false'*) echo 'Replacing the unregistered host binary.' ;;
    *) echo 'Unrecognized host status; registration and token preserved.' >&2; exit 1 ;;
  esac
fi
install -m 700 "$tmp/host" "$binary"
printf '%s\\n' "$token" | host_cmd "$binary" install --server "$server"
unset token
attempt=0
while [ "$attempt" -lt 60 ]; do
  if host_cmd "$binary" status | grep -q '"connected":true'; then echo 'connected'; offer_cli; exit 0; fi
  attempt=$((attempt + 1))
  sleep 1
done
echo "Installed; connection pending. Inspect $binary status\${instance:+ --instance $instance}; do not repeat registration." >&2
exit 1
`,
        {
          headers: {
            "content-type": "text/x-shellscript",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}

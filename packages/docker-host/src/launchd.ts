import { join } from "node:path";

export const launchdLabel = (instance?: string) =>
  instance ? `co.thevibecompany.armada-docker-host.${instance}` : "co.thevibecompany.armada-docker-host";

export function launchdPaths(home: string, name: string, instance?: string) {
  const units = join(home, "Library/LaunchAgents");
  return { units, unit: join(units, `${launchdLabel(instance)}.plist`), logs: join(home, "Library/Logs", name) };
}

function xml(value: string) {
  if ([...value].some((char) => char.charCodeAt(0) < 0x20 || char === "\x7f"))
    throw new Error("Unsupported installation path.");
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function launchdPlist(
  files: { home: string; binary: string; directory: string; logs: string },
  instance?: string,
) {
  const { home, binary, directory, logs } = files;
  const log = xml(join(logs, "daemon.log"));
  const searchPath = [
    join(home, ".docker/bin"),
    join(home, ".orbstack/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin:/bin:/usr/sbin:/sbin",
  ].join(":");
  const strings = [binary, "run", "--state-dir", directory].map((value) => `<string>${xml(value)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>${launchdLabel(instance)}</string>
<key>ProgramArguments</key><array>${strings.join("")}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>ExitTimeOut</key><integer>90</integer>
<key>Umask</key><integer>63</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export function launchctl(
  service: (args: string[]) => Promise<unknown>,
  uid: number | undefined,
  plist: string,
  instance?: string,
) {
  const domain = () => {
    if (uid === undefined) throw new Error("User service command failed; macOS user ID unavailable.");
    return `gui/${uid}`;
  };
  const run = async (...args: string[]) => {
    await service(["launchctl", ...args]);
  };
  const target = () => `${domain()}/${launchdLabel(instance)}`;
  const loaded = () => {
    const name = target();
    return run("print", name).then(
      () => true,
      () => false,
    );
  };
  const stop = async () => {
    if (await loaded()) await run("bootout", target());
  };
  return {
    active: loaded,
    async install() {
      await run("enable", target());
      await run("bootstrap", domain(), plist);
    },
    async start() {
      if (!(await loaded())) {
        await run("enable", target());
        await run("bootstrap", domain(), plist);
      }
      await run("kickstart", target());
    },
    stop,
    async disable() {
      await stop();
      await run("disable", target());
    },
    async reload() {},
  };
}

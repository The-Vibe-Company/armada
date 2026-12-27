import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "@armada/core";
import { createDockerHostInstallRoute } from "../src/docker-host-install.ts";

// The public route is the trust boundary: installer must pin the artifact served by this build.
test("installer publishes platform pins without credentials and refuses missing artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "host-installer-"));
  try {
    const route = createDockerHostInstallRoute(dir, "https://armada.example");
    const request = new Request("http://internal:8080/install-host.sh");
    expect((await route(request))?.status).toBe(503);
    await Bun.write(join(dir, "docker-host.json"), JSON.stringify({ x64: "a".repeat(64), arm64: "b".repeat(64) }));
    const manifest = await route(new Request("https://armada.example/api/docker-host/install.json"));
    expect(await manifest?.json()).toEqual({ version: VERSION, x64: "a".repeat(64), arm64: "b".repeat(64) });
    expect(manifest?.headers.get("cache-control")).toBe("no-store");
    const response = await route(request);
    expect(response?.status).toBe(200);
    const script = await response?.text();
    expect(script).toContain("sha256sum");
    expect(script).toContain("shasum -a 256");
    expect(script).toContain("curl -q --fail --silent --show-error --proto '=https'");
    expect(Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) }).exitCode).toBe(0);

    const pins = {
      x64: "a".repeat(64),
      arm64: "b".repeat(64),
      "darwin-x64": "c".repeat(64),
      "darwin-arm64": "d".repeat(64),
    };
    await Bun.write(join(dir, "docker-host.json"), JSON.stringify(pins));
    expect(await (await route(new Request("https://armada.example/api/docker-host/install.json")))?.json()).toEqual({
      version: VERSION,
      ...pins,
    });
    await Bun.write(join(dir, "docker-host.json"), JSON.stringify({ ...pins, "darwin-arm64": "invalid" }));
    expect((await route(request))?.status).toBe(503);
    expect((await route(new Request(request.url, { method: "POST" })))?.status).toBe(405);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Execute the real POSIX installer with machine tools replaced, no network/service or sleep.
// This boundary owns digest-before-execution, token-on-stdin and connected confirmation.
test("one-line installer verifies bytes, delivers the one-use token privately and confirms a poll", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdir, readFile, writeFile, symlink } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "host-one-click-"));
  try {
    const tools = join(home, "tools");
    await mkdir(tools);
    // Hermetic PATH: do not discover the machine's real npm/npx in no-runtime cases.
    for (const command of [
      "sha256sum",
      "sed",
      "base64",
      "grep",
      "install",
      "mkdir",
      "mktemp",
      "rm",
      "chmod",
      "cat",
      "cp",
      "touch",
      "id",
    ])
      await symlink(`/usr/bin/${command}`, join(tools, command));
    const artifact = join(home, "artifact");
    const host =
      '#!/bin/sh\ncase "$1" in reuse-registration) cat > "$HOME/reuse-input"; echo "This machine is already registered under its existing name: owner-machine" ;; upgrade) exit 0 ;; install) printf \'%s\\n\' "$*" > "$HOME/registration-args"; cat > "$HOME/registration" ;; status) printf \'{"registered":true,"connected":true,"server":"https://armada.example","hostId":"22222222-2222-4222-8222-222222222222"}\\n\' ;; *) exit 1 ;; esac\n';
    await writeFile(artifact, host);
    const digest = createHash("sha256").update(host).digest("hex");
    await Bun.write(join(home, "docker-host.json"), JSON.stringify({ x64: digest, arm64: digest }));
    for (const [name, body] of Object.entries({
      uname: 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
      docker: "exit 0",
      flock: "exit 0",
      sleep: "exit 0",
      systemctl: 'case "$*" in *restart*) touch "$HOME/restarted" ;; esac',
      loginctl: 'case "$1" in show-user) echo yes ;; esac',
      curl: 'for arg do target=$arg; done; case "$target" in *reuse-registration) cat > "$HOME/reuse-header"; echo \'{"hostId":"22222222-2222-4222-8222-222222222222","name":"owner-machine"}\' ;; *) cp "$FIXTURE_ARTIFACT" "$target" ;; esac',
    }))
      await writeFile(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    const route = createDockerHostInstallRoute(home, "https://armada.example");
    let script = await (await route(new Request("http://internal/install-host.sh")))!.text();
    const token = "b".repeat(64);
    const run = (value: string) =>
      Bun.spawnSync(["/bin/sh", "-s", "--", "--token", value], {
        stdin: new TextEncoder().encode(script),
        env: { ...process.env, HOME: home, PATH: tools, FIXTURE_ARTIFACT: artifact },
      });
    expect(run("bad").exitCode).not.toBe(0);
    await rm(join(tools, "flock"));
    const missingFlock = run(token);
    expect(missingFlock.exitCode).not.toBe(0);
    expect(missingFlock.stderr.toString()).toContain("Missing flock");
    await writeFile(join(tools, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await rm(join(tools, "base64"));
    const missingBase64 = run(token);
    expect(missingBase64.exitCode).not.toBe(0);
    expect(missingBase64.stderr.toString()).toContain("Missing base64");
    await symlink("/usr/bin/base64", join(tools, "base64"));
    // Corrupt bytes must not be installed or executed.
    await writeFile(artifact, host + "# corrupt\n");
    expect(run(token).exitCode).not.toBe(0);
    expect(await Bun.file(join(home, "registration")).exists()).toBe(false);
    await writeFile(artifact, host);
    const result = run(token);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("connected");
    expect(result.stdout.toString()).toContain("Node is not required");
    expect(result.stdout.toString()).toContain(`npm install -g @the-vibe-company/armada@${VERSION}`);
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain(token);
    expect((await readFile(join(home, "registration"), "utf8")).trim()).toBe(token);
    // Reusing a healthy registration must not exchange the fresh token.
    const reused = run("c".repeat(64));
    expect(reused.exitCode).toBe(0);
    expect(reused.stdout.toString()).toContain("Keeping the existing registration");
    expect(reused.stdout.toString()).toContain("owner-machine");
    expect(await readFile(join(home, "reuse-input"), "utf8")).toContain("c".repeat(64));
    expect(reused.stdout.toString()).toContain("22222222-2222-4222-8222-222222222222");
    expect((await readFile(join(home, "registration"), "utf8")).trim()).toBe(token);

    // A different origin installs independently without replacing the legacy executable.
    const legacyBytes = await readFile(join(home, ".local/bin/armada-docker-host"), "utf8");
    const originalScript = script;
    const secondOrigin = "https://second.example";
    const secondRoute = createDockerHostInstallRoute(home, secondOrigin);
    script = await (await secondRoute(new Request("http://internal/install-host.sh")))!.text();
    const sideBySide = run("d".repeat(64));
    expect(sideBySide.exitCode).toBe(0);
    const instance = createHash("sha256").update(secondOrigin).digest("hex");
    expect(await Bun.file(join(home, `.local/bin/armada-docker-host@${instance}`)).exists()).toBe(true);
    expect(await readFile(join(home, ".local/bin/armada-docker-host"), "utf8")).toBe(legacyBytes);
    expect(await readFile(join(home, "registration-args"), "utf8")).toContain(`--instance ${instance}`);
    await writeFile(
      join(home, `.local/bin/armada-docker-host@${instance}`),
      `#!/bin/sh\necho '{"registered":true,"connected":false,"server":"${secondOrigin}"}'\n`,
      { mode: 0o700 },
    );
    const offlineMulti = run("d".repeat(64));
    expect(offlineMulti.exitCode).not.toBe(0);
    expect(offlineMulti.stderr.toString()).toContain(`journalctl --user -u armada-docker-host@${instance}.service`);
    expect(offlineMulti.stderr.toString()).toContain(
      `${join(home, `.local/bin/armada-docker-host@${instance}`)} uninstall --instance ${instance}`,
    );
    await rm(join(home, "restarted"), { force: true });
    script = originalScript;
    await writeFile(join(home, "registration"), token);

    // A disconnected registration is restarted, not replaced.
    await writeFile(
      join(home, ".local/bin/armada-docker-host"),
      `#!/bin/sh
if [ -f "$HOME/restarted" ]; then
  echo '{"registered":true,"connected":true}'
else
  echo '{"registered":true,"connected":false,"hostId":"22222222-2222-4222-8222-222222222222"}'
fi
`,
      { mode: 0o700 },
    );
    const restarted = run("e".repeat(64));
    expect(restarted.exitCode).toBe(0);
    expect(restarted.stdout.toString()).toContain("Restarting the existing user service");
    expect((await readFile(join(home, "registration"), "utf8")).trim()).toBe(token);
    // An abandoned download with no registration can be replaced.
    await writeFile(
      join(home, ".local/bin/armada-docker-host"),
      `#!/bin/sh
echo '{"registered":false,"connected":false}'
`,
      { mode: 0o700 },
    );
    const replaced = run("d".repeat(64));
    expect(replaced.exitCode).toBe(0);
    expect(replaced.stdout.toString()).toContain("Replacing the unregistered host binary");
    expect((await readFile(join(home, "registration"), "utf8")).trim()).toBe("d".repeat(64));
    // Package runners receive only the pinned package/command, with the token on stdin.
    const runner = `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/runner-args"
cat > "$HOME/runner-stdin"
`;
    await writeFile(join(tools, "bun"), runner, { mode: 0o700 });
    const viaBun = run("e".repeat(64));
    expect(viaBun.exitCode).toBe(0);
    expect(await readFile(join(home, "runner-args"), "utf8")).toBe(
      `x\n--bun\n@the-vibe-company/armada@${VERSION}\nhost\ninstall\n--server\nhttps://armada.example\n`,
    );
    expect((await readFile(join(home, "runner-stdin"), "utf8")).trim()).toBe("e".repeat(64));
    expect(viaBun.stdout.toString()).toContain(`bun x --bun @the-vibe-company/armada@${VERSION}`);
    expect(viaBun.stdout.toString()).not.toContain(`bun add -g @the-vibe-company/armada@${VERSION}`);
    expect(viaBun.stdout.toString()).not.toContain("Install the armada command on this machine? [y/N]");
    await writeFile(join(tools, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const viaBunWithNode = run("e".repeat(64));
    expect(viaBunWithNode.exitCode).toBe(0);
    expect(viaBunWithNode.stdout.toString()).toContain(`bun add -g @the-vibe-company/armada@${VERSION}`);
    await rm(join(tools, "node"));
    await rm(join(tools, "bun"));
    await writeFile(join(tools, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeFile(join(tools, "npx"), runner, { mode: 0o700 });
    const viaNpx = run("f".repeat(64));
    expect(viaNpx.exitCode).toBe(0);
    expect(await readFile(join(home, "runner-args"), "utf8")).toBe(
      `-y\n@the-vibe-company/armada@${VERSION}\nhost\ninstall\n--server\nhttps://armada.example\n`,
    );
    expect((await readFile(join(home, "runner-stdin"), "utf8")).trim()).toBe("f".repeat(64));
    expect(viaNpx.stdout.toString()).not.toContain("Install the armada command on this machine? [y/N]");

    for (const tool of ["sha256sum", "flock", "loginctl", "systemctl", "base64", "npm", "npx"])
      await rm(join(tools, tool));
    await writeFile(join(tools, "base64"), '#!/bin/sh\n[ "$1" = -D ] && exec /usr/bin/base64 -d\n', { mode: 0o700 });
    await symlink(Bun.which("shasum")!, join(tools, "shasum"));
    await writeFile(join(tools, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac\n', {
      mode: 0o700,
    });
    const missingDarwin = run(token);
    expect(missingDarwin.exitCode).not.toBe(0);
    expect(missingDarwin.stderr.toString()).toContain("no Docker host artifact for darwin-arm64");

    await Bun.write(
      join(home, "docker-host.json"),
      JSON.stringify({ x64: "a".repeat(64), arm64: "b".repeat(64), "darwin-arm64": digest }),
    );
    script = await (await route(new Request("http://internal/install-host.sh")))!.text();
    await rm(join(home, ".local/bin/armada-docker-host"));
    await rm(join(home, "registration"));
    await writeFile(join(tools, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const stoppedDocker = run(token);
    expect(stoppedDocker.exitCode).not.toBe(0);
    expect(stoppedDocker.stderr.toString()).toContain("Docker must be running");
    await writeFile(join(tools, "docker"), '#!/bin/sh\n[ "$1" = info ]\n', { mode: 0o700 });
    await writeFile(artifact, host + "# corrupt\n");
    const tamperedDarwin = run(token);
    expect(tamperedDarwin.exitCode).not.toBe(0);
    expect(tamperedDarwin.stderr.toString()).toContain("digest mismatch");
    expect(await Bun.file(join(home, "registration")).exists()).toBe(false);
    await writeFile(artifact, host);
    await mkdir(join(home, "Library"));
    const agents = join(home, "Library/LaunchAgents");
    await symlink(tools, agents);
    const symlinkedAgent = run(token);
    expect(symlinkedAgent.exitCode).not.toBe(0);
    expect(symlinkedAgent.stderr.toString()).toContain("Refusing a symbolic link");
    expect(await Bun.file(join(home, "registration")).exists()).toBe(false);
    await rm(agents);
    const darwin = run(token);
    expect(darwin.exitCode).toBe(0);
    expect(darwin.stdout.toString()).toContain("connected");
    expect((await readFile(join(home, "registration"), "utf8")).trim()).toBe(token);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

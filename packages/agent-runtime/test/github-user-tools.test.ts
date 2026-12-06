import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubBroker } from "../src/github-broker.ts";
import { githubGitShim, githubToolCommands } from "../src/github-client.ts";
import { installUserGitHubTools, mergeManagedGitConfig } from "../src/github-tools.ts";

test("managed Git config replaces earlier managed keys once and keeps unrelated settings", () => {
  const existing = [
    "# owner settings",
    "[user]",
    "\tname = Old Name",
    "\tsigningKey = ABC",
    "\temail = old@example.invalid",
    '[credential "https://github.com"]',
    "\thelper = stale \\",
    "\t  continued",
    "\tuseHttpPath = false",
    "[core]",
    "\teditor = vi",
  ].join("\n");
  const identity = { name: 'Runtime "Fixture"', email: "runtime@example.invalid" };
  const merged = mergeManagedGitConfig(existing, "!helper 'a b'", identity);
  expect(merged).toBe(
    [
      "# owner settings",
      "[user]",
      "\tsigningKey = ABC",
      "[core]",
      "\teditor = vi",
      "[user]",
      '\tname = "Runtime \\"Fixture\\""',
      '\temail = "runtime@example.invalid"',
      '[credential "https://github.com"]',
      '\thelper = ""',
      "\thelper = \"!helper 'a b'\"",
      "\tuseHttpPath = true",
      "",
    ].join("\n"),
  );
  expect(mergeManagedGitConfig(merged, "!helper 'a b'", identity)).toBe(merged);
  expect(mergeManagedGitConfig(merged, "!helper 'a b'")).toBe(merged);
  expect(() => mergeManagedGitConfig("", "!helper", { name: "a\nb", email: "e" })).toThrow("github_tools_denied");
  expect(mergeManagedGitConfig("[user]\n[odd:section]\n\tname = kept\n", "!h", identity)).toStartWith(
    "[odd:section]\n\tname = kept\n",
  );
});

test("user GitHub tools write every home's Git config atomically and install the Git fast path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "github-user-tools-"));
  const broker = new GitHubBroker(() => {});
  try {
    const listener = await broker.listen(join(directory, "broker"));
    const [first, second, root] = ["first", "second", "runtime/github"].map((name) => join(directory, name));
    await mkdir(first!);
    await mkdir(second!);
    await writeFile(join(first!, ".gitconfig"), "[core]\n\teditor = vi\n", { mode: 0o640 });
    const git = join(directory, "git"),
      gh = join(directory, "gh");
    await writeFile(git, "");
    await writeFile(gh, "");
    await installUserGitHubTools({
      root: root!,
      activation: listener.activation,
      socket: listener.socket,
      git,
      gh,
      homes: [first!, second!, first!],
      identity: { name: "Runtime Fixture", email: "runtime@example.invalid" },
    });
    const commands = githubToolCommands(listener.socket, git, gh, process);
    const expected = mergeManagedGitConfig("", commands.credential, {
      name: "Runtime Fixture",
      email: "runtime@example.invalid",
    });
    expect(await readFile(join(first!, ".gitconfig"), "utf8")).toBe(`[core]\n\teditor = vi\n${expected}`);
    expect(await readFile(join(second!, ".gitconfig"), "utf8")).toBe(expected);
    expect((await stat(join(first!, ".gitconfig"))).mode & 0o777).toBe(0o640);
    expect(await readdir(first!)).toEqual([".gitconfig"]);
    expect(await readFile(join(root!, "bin", "git"), "utf8")).toBe(githubGitShim(commands.git, git));
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the Git shim executes local builtins directly and sends network or unknown commands to the client", () => {
  const shim = githubGitShim("exec runtime-client", "/usr/bin/git");
  expect(shim).toStartWith("#!/bin/sh\n");
  expect(shim).toContain("unset GH_TOKEN GITHUB_TOKEN");
  expect(shim).toContain(`exec '/usr/bin/git' "$@" ;;`);
  expect(shim).toEndWith('\nexec runtime-client "$@"\n');
  const direct = /\n {4}([a-z|-]+)\)\n/.exec(shim)?.[1]?.split("|") ?? [];
  expect(direct).toEqual(expect.arrayContaining(["status", "diff", "log", "commit", "rev-parse"]));
  for (const supervised of ["push", "fetch", "clone", "pull", "credential", "ls-remote", "submodule", "remote"])
    expect(direct).not.toContain(supervised);
});

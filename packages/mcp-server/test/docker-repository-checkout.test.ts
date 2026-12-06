import { expect, test } from "bun:test";
import { dockerRepositoryCheckout } from "../src/docker-repository-checkout.ts";

test("Docker checkout requests both histories and tracks the launch branch only after Git establishes a merge base", () => {
  const script = dockerRepositoryCheckout(
    [{ url: "https://github.com/example/project.git", branch: "feature/review", dir: "checkout" }],
    "/home/user",
  );

  // This is the shell contract sent to the guest. Git itself owns the ancestry calculation.
  expect(script).toContain("git ls-remote --symref origin HEAD");
  expect(script).toContain('launch_ref="refs/heads/$branch"');
  expect(script).toContain(`default_tracking="refs/remotes/origin/\${default_ref#refs/heads/}"`);
  expect(script).toContain('launch_tracking="refs/remotes/origin/$branch"');
  expect(script).toMatch(
    /if git merge-base "\$default_tracking" "\$launch_tracking" >\/dev\/null; then\s+git symbolic-ref [^\n]+\s+git switch --quiet --track -c "\$branch" "\$launch_tracking"/,
  );
  expect(script).toContain('git fetch --no-tags --depth="$depth"');
  expect(script).toContain(
    "checkout_repository 'https://github.com/example/project.git' 'feature/review' '/home/user/checkout'\n" +
      "track_pushes '/home/user/checkout'",
  );
  expect(script).toContain('git config --local core.hooksPath "$own"');
  expect(script).toContain("remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'");
});

test("Docker checkout fetches the default and launch tips in one fetch instead of clone plus fetch", () => {
  const script = dockerRepositoryCheckout(
    [{ url: "https://github.com/example/project.git", branch: "b", dir: "c" }],
    "/r",
  );
  expect(script).not.toContain("git clone");
  expect(script).toContain('git init --quiet -- "$destination"');
  expect(script).toContain('git remote add origin "$url"');
  expect(script).toContain('refspecs=("+$default_ref:$default_tracking")');
  expect(script).toContain(
    'if [ "$launch_ref" != "$default_ref" ]; then refspecs+=("+$launch_ref:$launch_tracking"); fi',
  );
  expect(script.match(/git fetch /g)).toHaveLength(1);
  expect(script).toContain(`origin "\${refspecs[@]}"`);
});

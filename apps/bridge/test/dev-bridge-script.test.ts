import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../dev/scripts/dev-bridge.sh", import.meta.url));
const vendorPath = path.join("vendor", "threema-desktop");
const sharedFiles = [".env", "dev/config/bridge.dev.yaml", "dev/config/registration.yaml"];

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A main checkout and a worktree of it. `ss` and `pnpm` are replaced, so no real bridge is seen or started. */
function withCheckouts(
  run: (context: {
    readonly main: string;
    readonly worktree: string;
    readonly versions: readonly [string, string];
    readonly cloneVendor: (checkout: string, version: string) => void;
    readonly devBridge: (...args: string[]) => { readonly output: string; readonly startedWith: string | undefined };
  }) => void
): void {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dev-bridge-test-")));
  try {
    const [upstream, main, worktree, bin] = ["upstream", "main", "worktree", "bin"].map((n) => path.join(root, n)) as [
      string,
      string,
      string,
      string
    ];
    for (const dir of [upstream, main, bin]) mkdirSync(dir);

    git(upstream, "init", "-q");
    const commit = (content: string): string => {
      writeFileSync(path.join(upstream, "package.json"), content);
      git(upstream, "add", ".");
      git(upstream, "commit", "-qm", "version");
      return git(upstream, "rev-parse", "HEAD");
    };
    const versions = [commit("1"), commit("2")] as const;
    const cloneVendor = (checkout: string, version: string): void => {
      const target = path.join(checkout, vendorPath);
      rmSync(target, { recursive: true, force: true });
      git(root, "clone", "-q", upstream, target);
      git(target, "checkout", "-q", version);
    };

    git(main, "init", "-q");
    git(main, "update-index", "--add", "--cacheinfo", `160000,${versions[0]},vendor/threema-desktop`);
    git(main, "commit", "-qm", "main");
    git(main, "worktree", "add", "-q", worktree);
    cloneVendor(main, versions[0]);
    mkdirSync(path.join(main, "dev", "config"), { recursive: true });
    for (const file of sharedFiles) writeFileSync(path.join(main, file), "");
    mkdirSync(path.join(worktree, vendorPath), { recursive: true }); // like an uninitialized submodule
    mkdirSync(path.join(worktree, "dev", "config"), { recursive: true });
    mkdirSync(path.join(worktree, "apps", "bridge", "node_modules"), { recursive: true });

    writeFileSync(path.join(bin, "ss"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\necho "UPSTREAM_ROOT=[$UPSTREAM_ROOT]"\nexit 1\n', {
      mode: 0o755
    });

    const devBridge = (...args: string[]): { output: string; startedWith: string | undefined } => {
      const log = path.join(root, "bridge.log");
      rmSync(log, { force: true });
      const result = spawnSync("bash", [script, ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BRIDGE_LOG: log, UPSTREAM_ROOT: "/elsewhere" }
      });
      assert.notEqual(result.status, 0); // the replaced pnpm never starts a bridge
      const startedWith = existsSync(log) ? /UPSTREAM_ROOT=\[(.*)\]/.exec(readFileSync(log, "utf8"))?.[1] : undefined;
      return { output: result.stdout + result.stderr, startedWith };
    };
    run({ main, worktree, versions, cloneVendor, devBridge });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("dev-bridge.sh uses the vendor tree of the worktree if it has the version of the main checkout", () => {
  withCheckouts(({ worktree, versions, cloneVendor, devBridge }) => {
    cloneVendor(worktree, versions[0]);
    const buildOutput = path.join(worktree, vendorPath, "apps", "desktop", ".matrix-threema-bridge-runtime-prebuilt");
    mkdirSync(buildOutput, { recursive: true });
    writeFileSync(path.join(buildOutput, "runtime.mjs"), "");
    const result = devBridge("start", worktree);
    assert.equal(result.startedWith, worktree);
    assert.doesNotMatch(result.output, /Warning/);

    writeFileSync(path.join(worktree, vendorPath, "new-migration.sql"), "");
    const changed = devBridge("start", worktree);
    assert.equal(changed.startedWith, worktree);
    assert.match(changed.output, /Warning: .* has changed files:\n.*new-migration\.sql/);
  });
});

void test("dev-bridge.sh uses the vendor tree of the main checkout if the worktree has none", () => {
  withCheckouts(({ main, worktree, devBridge }) => {
    assert.equal(devBridge("start", worktree).startedWith, main);
  });
});

void test("dev-bridge.sh refuses a vendor tree of another version before it changes anything", () => {
  withCheckouts(({ main, worktree, versions, cloneVendor, devBridge }) => {
    const assertRefused = (reason: RegExp): void => {
      for (const command of ["start", "restart"]) {
        const { output, startedWith } = devBridge(command, worktree);
        assert.match(output, reason);
        assert.doesNotMatch(output, /No bridge on port/); // the message of the stop, which must not run
        assert.equal(startedWith, undefined);
        for (const file of sharedFiles) assert.equal(existsSync(path.join(worktree, file)), false);
      }
    };

    cloneVendor(worktree, versions[1]);
    assertRefused(new RegExp(`at ${versions[1]}, but .* has ${versions[0]}`));

    // The version cannot be read, although git would answer with the commit of the worktree.
    rmSync(path.join(worktree, vendorPath, ".git"), { recursive: true });
    assertRefused(/cannot read the version of/);

    // No vendor tree, but the worktree expects another version than the main checkout has.
    rmSync(path.join(worktree, vendorPath), { recursive: true });
    cloneVendor(main, versions[1]);
    assertRefused(new RegExp(`at ${versions[0]}, but .* has ${versions[1]}`));
  });
});

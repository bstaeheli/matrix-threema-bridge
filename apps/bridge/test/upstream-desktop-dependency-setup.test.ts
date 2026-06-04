import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectUpstreamDesktopDependencySetup } from "../src/threema/UpstreamDesktopDependencySetup.js";

void test("reports a safe upstream Desktop dependency setup command and prerequisites", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-dependency-setup-"));

  try {
    await writeDependencySetupFixture(upstreamRoot, {
      nodeVersion: process.versions.node,
      includeLockfile: true,
      includeWasmOutput: true
    });

    const report = await inspectUpstreamDesktopDependencySetup(upstreamRoot);

    assert.equal(report.packageManager, "pnpm@10.23.0");
    assert.equal(report.packageManagerName, "pnpm");
    assert.equal(report.packageManagerVersion, "10.23.0");
    assert.equal(report.expectedNodeVersion, process.versions.node);
    assert.equal(report.nodeVersionMatches, true);
    assert.equal(report.lockfilePresent, true);
    assert.equal(report.npmrcPresent, true);
    assert.equal(report.nvmrcVersion, process.versions.node);
    assert.equal(report.engineStrict, true);
    assert.equal(report.packageManagerStrict, true);
    assert.equal(report.packageManagerStrictVersion, true);
    assert.ok(report.onlyBuiltDependencies.includes("better-sqlcipher"));
    assert.ok(report.buildSensitiveDependencies.includes("argon2"));
    assert.equal(report.wasmBuildOutputPresent, true);
    assert.equal(report.npxExecutableAvailable, report.npxExecutableVersion !== undefined);
    assert.equal(report.packageManagerRunnerAvailable, report.pnpmExecutableMatches || report.npxExecutableAvailable);
    assert.match(report.installCommand ?? "", /^npx --yes pnpm@10\.23\.0 install --dir .+ --frozen-lockfile$/);
    assert.doesNotMatch(report.blockers.join(" "), /pnpm-lock/);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("blocks unsafe upstream dependency installation when the checkout or toolchain is incomplete", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-dependency-setup-blocked-"));

  try {
    await writeDependencySetupFixture(upstreamRoot, {
      nodeVersion: "22.17.0",
      includeLockfile: false,
      includeWasmOutput: false
    });

    const report = await inspectUpstreamDesktopDependencySetup(upstreamRoot);

    assert.equal(report.lockfilePresent, false);
    assert.equal(report.nodeVersionMatches, process.versions.node === "22.17.0");
    assert.match(report.blockers.join(" "), /pnpm-lock\.yaml/);
    if (process.versions.node !== "22.17.0") {
      assert.match(report.blockers.join(" "), /upstream requires 22\.17\.0/);
    }
    if (!report.rustcAvailable || !report.cargoAvailable) {
      assert.match(report.blockers.join(" "), /Rust\/Cargo/);
    }
    assert.equal(report.canAttemptInstall, report.blockers.length === 0);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function writeDependencySetupFixture(
  root: string,
  options: {
    readonly includeLockfile: boolean;
    readonly includeWasmOutput: boolean;
    readonly nodeVersion: string;
  }
): Promise<void> {
  await Promise.all([
    writeFixture(
      root,
      "package.json",
      JSON.stringify(
        {
          packageManager: "pnpm@10.23.0",
          engines: { node: options.nodeVersion }
        },
        null,
        2
      )
    ),
    writeFixture(
      root,
      "pnpm-workspace.yaml",
      [
        "engineStrict: true",
        "packageManagerStrict: true",
        "packageManagerStrictVersion: true",
        "onlyBuiltDependencies:",
        "  - argon2",
        "  - better-sqlcipher",
        "  - esbuild"
      ].join("\n")
    ),
    writeFixture(root, ".npmrc", "engine-strict=true\n"),
    writeFixture(root, ".nvmrc", `${options.nodeVersion}\n`),
    options.includeLockfile ? writeFixture(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n") : Promise.resolve(),
    options.includeWasmOutput
      ? writeFixture(
          root,
          path.join("packages", "libthreema-wasm", "libs", "libthreema", "build", "wasm", "web", "libthreema.js"),
          "export default function init() {}"
        )
      : Promise.resolve()
  ]);
}

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents, "utf8");
}

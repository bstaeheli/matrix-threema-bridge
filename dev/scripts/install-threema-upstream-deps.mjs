#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const upstreamRoot = path.join(repoRoot, "vendor", "threema-desktop");
const packageJsonPath = path.join(upstreamRoot, "package.json");
const workspacePath = path.join(upstreamRoot, "pnpm-workspace.yaml");
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run") || args.has("--check");

if (args.has("--help") || args.has("-h")) {
  console.log(
    `Usage: node dev/scripts/install-threema-upstream-deps.mjs [--check|--dry-run]\n\nValidates the vendored Threema Desktop dependency context and runs the controlled upstream pnpm install when prerequisites are satisfied.`
  );
  process.exit(0);
}

const packageJson = readJson(packageJsonPath);
const packageManager = typeof packageJson.packageManager === "string" ? packageJson.packageManager : undefined;
const [packageManagerName, packageManagerVersion] = parsePackageManager(packageManager);
const expectedNodeVersion =
  packageJson.engines !== null &&
  typeof packageJson.engines === "object" &&
  typeof packageJson.engines.node === "string"
    ? packageJson.engines.node
    : undefined;
const workspaceYaml = readText(workspacePath);
const engineStrict = readYamlBoolean(workspaceYaml, "engineStrict");
// pnpm 11 declares allowed build scripts as an `allowBuilds` map (keys may carry a
// `@<version|url>` suffix); pnpm <= 10 used an `onlyBuiltDependencies` list.
const allowBuilds = readYamlMapEntries(workspaceYaml, "allowBuilds");
const allowedBuildDependencies = [
  ...new Set(
    (allowBuilds.length > 0
      ? allowBuilds.filter(([, value]) => value !== "false").map(([key]) => key)
      : readYamlStringList(workspaceYaml, "onlyBuiltDependencies")
    ).map(stripDependencyVersionSuffix)
  )
].sort();
const command =
  packageManagerName === "pnpm" && packageManagerVersion !== undefined
    ? ["npx", ["--yes", `pnpm@${packageManagerVersion}`, "install", "--dir", upstreamRoot, "--frozen-lockfile"]]
    : undefined;
const blockers = [];

if (packageManagerName !== "pnpm" || packageManagerVersion === undefined) {
  blockers.push(`Unsupported upstream packageManager: ${packageManager ?? "<missing>"}.`);
}
if (!existsSync(path.join(upstreamRoot, "pnpm-lock.yaml"))) {
  blockers.push("Missing vendor/threema-desktop/pnpm-lock.yaml.");
}
if (engineStrict && expectedNodeVersion !== undefined && process.versions.node !== expectedNodeVersion) {
  blockers.push(`Node.js ${expectedNodeVersion} is required, current version is ${process.versions.node}.`);
}
if (!commandAvailable("rustc") || !commandAvailable("cargo")) {
  blockers.push("Rust/Cargo are required for upstream native/WASM dependencies.");
}
if (!commandAvailable("wasm-bindgen")) {
  blockers.push("wasm-bindgen is required for @threema/libthreema-wasm.");
}
if (!commandAvailable("wasm-opt")) {
  blockers.push("wasm-opt from Binaryen is required for @threema/libthreema-wasm.");
}
if (command === undefined) {
  blockers.push("Cannot construct an upstream pnpm install command.");
}

console.log(`Upstream root: ${upstreamRoot}`);
console.log(`Package manager: ${packageManager ?? "<missing>"}`);
console.log(
  `Node.js: ${process.versions.node}${expectedNodeVersion === undefined ? "" : ` (expected ${expectedNodeVersion})`}`
);
console.log(`Engine strict: ${engineStrict}`);
console.log(`Allowed build dependencies: ${allowedBuildDependencies.join(", ") || "<none>"}`);
if (command !== undefined) {
  console.log(`Install command: ${command[0]} ${command[1].map(quoteArg).join(" ")}`);
}

if (blockers.length > 0) {
  console.error("\nCannot install upstream dependencies yet:");
  for (const blocker of blockers) {
    console.error(`- ${blocker}`);
  }
  process.exit(1);
}

if (dryRun) {
  console.log("\nDependency setup prerequisites are satisfied.");
  process.exit(0);
}

const [executable, executableArgs] = command;
const result = spawnSync(executable, executableArgs, {
  cwd: repoRoot,
  shell: false,
  stdio: "inherit",
  windowsHide: true
});

if (result.error !== undefined) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);

function readJson(filePath) {
  return JSON.parse(readText(filePath));
}

function readText(filePath) {
  return readFileSync(filePath, "utf8");
}

function parsePackageManager(packageManager) {
  if (packageManager === undefined) {
    return [undefined, undefined];
  }
  const separatorIndex = packageManager.lastIndexOf("@");
  if (separatorIndex <= 0 || separatorIndex === packageManager.length - 1) {
    return [packageManager, undefined];
  }
  return [packageManager.slice(0, separatorIndex), packageManager.slice(separatorIndex + 1)];
}

function readYamlBoolean(contents, key) {
  const match = contents.match(new RegExp(`^${escapeRegExp(key)}:\\s*(true|false)\\s*$`, "m"));
  return match?.[1] === "true";
}

function readYamlStringList(contents, key) {
  const match = contents.match(new RegExp(`^${escapeRegExp(key)}:\\s*\\n((?:\\s+-\\s+.+\\n?)+)`, "m"));
  if (match === null) {
    return [];
  }
  return match[1]
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^- /, "").trim())
    .filter(Boolean);
}

function readYamlMapEntries(contents, key) {
  const match = contents.match(new RegExp(`^${escapeRegExp(key)}:\\s*\\n((?:[ \\t]+\\S.*\\n?)+)`, "m"));
  if (match === null) {
    return [];
  }
  return match[1]
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(['"]?)(.+?)\1:\s*(.*)$/))
    .filter((entry) => entry !== null)
    .map((entry) => [entry[2], entry[3].trim()]);
}

function stripDependencyVersionSuffix(dependency) {
  const separatorIndex = dependency.indexOf("@", dependency.startsWith("@") ? 1 : 0);
  return separatorIndex <= 0 ? dependency : dependency.slice(0, separatorIndex);
}

function commandAvailable(command) {
  const probe = spawnSync(command, ["--version"], {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true
  });
  return probe.status === 0;
}

function quoteArg(arg) {
  return /\s/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export interface UpstreamDesktopDependencySetupReport {
  readonly upstreamRoot: string;
  readonly packageManager?: string;
  readonly packageManagerName?: string;
  readonly packageManagerVersion?: string;
  readonly expectedNodeVersion?: string;
  readonly actualNodeVersion: string;
  readonly nodeVersionMatches: boolean;
  readonly lockfilePath: string;
  readonly lockfilePresent: boolean;
  readonly nvmrcPath: string;
  readonly nvmrcVersion?: string;
  readonly engineStrict: boolean;
  readonly packageManagerStrict: boolean;
  readonly packageManagerStrictVersion: boolean;
  /**
   * Dependencies whose install scripts upstream allows to run: `allowBuilds` (pnpm 11) with a
   * fallback to the legacy `onlyBuiltDependencies` list (pnpm <= 10).
   */
  readonly allowedBuildDependencies: readonly string[];
  readonly buildSensitiveDependencies: readonly string[];
  readonly pnpmExecutableVersion?: string;
  readonly pnpmExecutableMatches: boolean;
  readonly npxExecutableVersion?: string;
  readonly npxExecutableAvailable: boolean;
  readonly packageManagerRunnerAvailable: boolean;
  readonly rustcAvailable: boolean;
  readonly cargoAvailable: boolean;
  readonly wasmWorkspacePackagePath?: string;
  readonly wasmBuildOutputPresent?: boolean;
  readonly installCommand?: string;
  readonly canAttemptInstall: boolean;
  readonly blockers: readonly string[];
}

export async function inspectUpstreamDesktopDependencySetup(
  upstreamRoot: string
): Promise<UpstreamDesktopDependencySetupReport> {
  const rootPackageJson = await readOptionalJsonRecord(path.join(upstreamRoot, "package.json"));
  const workspaceConfig = await readOptionalYamlRecord(path.join(upstreamRoot, "pnpm-workspace.yaml"));
  const packageManager =
    typeof rootPackageJson.packageManager === "string" ? rootPackageJson.packageManager : undefined;
  const [packageManagerName, packageManagerVersion] = parsePackageManager(packageManager);
  const expectedNodeVersion = readExpectedNodeVersion(rootPackageJson);
  const actualNodeVersion = process.versions.node;
  const lockfilePath = path.join(upstreamRoot, "pnpm-lock.yaml");
  const nvmrcPath = path.join(upstreamRoot, ".nvmrc");
  const lockfilePresent = await fileExists(lockfilePath);
  const nvmrcVersion = await readOptionalTrimmedFile(nvmrcPath);
  const allowedBuildDependencies = [...readAllowedBuildDependencies(workspaceConfig)].sort();
  const buildSensitiveDependencies = allowedBuildDependencies.filter(
    (dependency) =>
      dependency === "argon2" || dependency === "better-sqlcipher" || dependency === "@threema/libthreema-wasm"
  );
  const pnpmExecutableVersion = readCommandVersion("pnpm", ["--version"]);
  const npxExecutableVersion = readCommandVersion("npx", ["--version"]);
  const wasmWorkspacePackagePath = path.join(upstreamRoot, "packages", "libthreema-wasm");
  const wasmBuildOutputPresent = await fileExists(
    path.join(wasmWorkspacePackagePath, "libs", "libthreema", "build", "wasm", "web", "libthreema.js")
  );
  const engineStrict = workspaceConfig.engineStrict === true;
  const packageManagerStrict = workspaceConfig.packageManagerStrict === true;
  const packageManagerStrictVersion = workspaceConfig.packageManagerStrictVersion === true;
  const nodeVersionMatches = expectedNodeVersion === undefined || actualNodeVersion === expectedNodeVersion;
  const pnpmExecutableMatches =
    packageManagerName !== "pnpm" ||
    packageManagerVersion === undefined ||
    pnpmExecutableVersion === packageManagerVersion;
  const npxExecutableAvailable = npxExecutableVersion !== undefined;
  const packageManagerRunnerAvailable = pnpmExecutableMatches || npxExecutableAvailable;
  const rustcAvailable = readCommandVersion("rustc", ["--version"]) !== undefined;
  const cargoAvailable = readCommandVersion("cargo", ["--version"]) !== undefined;
  const installCommand =
    packageManagerName === "pnpm" && packageManagerVersion !== undefined
      ? `npx --yes pnpm@${packageManagerVersion} install --dir ${upstreamRoot} --frozen-lockfile`
      : undefined;
  const blockers = createDependencySetupBlockers({
    actualNodeVersion,
    cargoAvailable,
    engineStrict,
    expectedNodeVersion,
    lockfilePresent,
    packageManager,
    packageManagerName,
    packageManagerStrict,
    packageManagerStrictVersion,
    packageManagerVersion,
    packageManagerRunnerAvailable,
    pnpmExecutableMatches,
    pnpmExecutableVersion,
    rustcAvailable,
    wasmBuildOutputPresent
  });

  return {
    upstreamRoot,
    packageManager,
    packageManagerName,
    packageManagerVersion,
    expectedNodeVersion,
    actualNodeVersion,
    nodeVersionMatches,
    lockfilePath,
    lockfilePresent,
    nvmrcPath,
    nvmrcVersion,
    engineStrict,
    packageManagerStrict,
    packageManagerStrictVersion,
    allowedBuildDependencies,
    buildSensitiveDependencies,
    pnpmExecutableVersion,
    pnpmExecutableMatches,
    npxExecutableVersion,
    npxExecutableAvailable,
    packageManagerRunnerAvailable,
    rustcAvailable,
    cargoAvailable,
    wasmWorkspacePackagePath,
    wasmBuildOutputPresent,
    installCommand,
    canAttemptInstall: blockers.length === 0,
    blockers
  };
}

function createDependencySetupBlockers(options: {
  readonly actualNodeVersion: string;
  readonly cargoAvailable: boolean;
  readonly engineStrict: boolean;
  readonly expectedNodeVersion?: string;
  readonly lockfilePresent: boolean;
  readonly packageManager?: string;
  readonly packageManagerName?: string;
  readonly packageManagerStrict: boolean;
  readonly packageManagerStrictVersion: boolean;
  readonly packageManagerVersion?: string;
  readonly packageManagerRunnerAvailable: boolean;
  readonly pnpmExecutableMatches: boolean;
  readonly pnpmExecutableVersion?: string;
  readonly rustcAvailable: boolean;
  readonly wasmBuildOutputPresent: boolean;
}): readonly string[] {
  const blockers: string[] = [];

  if (options.packageManager === undefined) {
    blockers.push("The upstream packageManager field is missing.");
  } else if (options.packageManagerName !== "pnpm" || options.packageManagerVersion === undefined) {
    blockers.push(`Unsupported upstream package manager declaration: ${options.packageManager}.`);
  }
  if (!options.lockfilePresent) {
    blockers.push("The upstream pnpm-lock.yaml is missing from the vendored checkout.");
  }
  if (
    options.engineStrict &&
    options.expectedNodeVersion !== undefined &&
    options.actualNodeVersion !== options.expectedNodeVersion
  ) {
    blockers.push(
      `The current Node.js version is ${options.actualNodeVersion}, but upstream requires ${options.expectedNodeVersion}.`
    );
  }
  if (
    options.packageManagerStrict &&
    options.packageManagerStrictVersion &&
    options.packageManagerVersion !== undefined &&
    !options.pnpmExecutableMatches &&
    !options.packageManagerRunnerAvailable
  ) {
    const currentVersion = options.pnpmExecutableVersion ?? "not available on PATH";
    blockers.push(
      `The pnpm executable is ${currentVersion}, upstream requires ${options.packageManagerVersion}, and npx is not available to run the required package manager version.`
    );
  }
  if (!options.wasmBuildOutputPresent && (!options.rustcAvailable || !options.cargoAvailable)) {
    blockers.push("The upstream WASM output is missing and Rust/Cargo are not both available to build it.");
  }

  return blockers;
}

/**
 * Reads the package names whose build scripts upstream allows. pnpm 11 uses an `allowBuilds` map
 * whose keys may carry a version or tarball URL suffix (`argon2@https://...`); pnpm <= 10 used an
 * `onlyBuiltDependencies` list. Entries explicitly set to `false` are not allowed.
 */
export function readAllowedBuildDependencies(workspaceConfig: Record<string, unknown>): readonly string[] {
  const allowBuilds = workspaceConfig.allowBuilds;
  const entries =
    allowBuilds !== null && typeof allowBuilds === "object" && !Array.isArray(allowBuilds)
      ? Object.entries(allowBuilds as Record<string, unknown>)
          .filter(([, allowed]) => allowed !== false)
          .map(([key]) => key)
      : readStringArray(workspaceConfig.onlyBuiltDependencies);
  return Array.from(new Set(entries.map(stripDependencyVersionSuffix)));
}

function stripDependencyVersionSuffix(dependency: string): string {
  const separatorIndex = dependency.indexOf("@", dependency.startsWith("@") ? 1 : 0);
  return separatorIndex <= 0 ? dependency : dependency.slice(0, separatorIndex);
}

function readExpectedNodeVersion(packageJson: Record<string, unknown>): string | undefined {
  const engines = asRecord(packageJson.engines);
  return typeof engines.node === "string" ? engines.node : undefined;
}

function parsePackageManager(packageManager: string | undefined): readonly [string | undefined, string | undefined] {
  if (packageManager === undefined) {
    return [undefined, undefined];
  }

  const separatorIndex = packageManager.lastIndexOf("@");
  if (separatorIndex <= 0 || separatorIndex === packageManager.length - 1) {
    return [packageManager, undefined];
  }

  return [packageManager.slice(0, separatorIndex), packageManager.slice(separatorIndex + 1)];
}

function readCommandVersion(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true
  });
  if (result.status !== 0 || result.error !== undefined) {
    return undefined;
  }

  return result.stdout.trim().split(/\s+/).at(-1);
}

async function readOptionalJsonRecord(filePath: string): Promise<Record<string, unknown>> {
  try {
    return asRecord(JSON.parse(await readFile(filePath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function readOptionalYamlRecord(filePath: string): Promise<Record<string, unknown>> {
  try {
    return asRecord(parseYaml(await readFile(filePath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function readOptionalTrimmedFile(filePath: string): Promise<string | undefined> {
  try {
    return (await readFile(filePath, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

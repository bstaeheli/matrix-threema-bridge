import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createDesktopBackendBuildWiring } from "../src/threema/DesktopBackendBuildWiring.js";
import { createHeadlessBackendFactoryAdapterPlan } from "../src/threema/HeadlessBackendFactoryAdapter.js";
import type { DesktopBackendRuntimeLoaderProbeReport } from "../src/threema/DesktopBackendRuntimeLoader.js";
import type { HeadlessBackendFactoryInventory } from "../src/threema/HeadlessBackendFactoryInventory.js";

void test("plans a profile-scoped headless factory adapter boundary", () => {
  const profileDir = path.resolve("profiles", "login-1");
  const plan = createHeadlessBackendFactoryAdapterPlan({
    profileDir,
    oldProfileDir: path.resolve("profiles", "legacy-login-1"),
    buildWiring: createDesktopBackendBuildWiring("upstream"),
    factoryInventory: createCompleteFactoryInventory(),
    factoryRuntimeLoader: createRuntimeLoaderReport({ canTransformEntrypoint: true })
  });

  assert.equal(plan.readyForAdapterImplementation, true);
  assert.equal(plan.runtimeDelegationReady, true);
  assert.equal(plan.profileIsolationReady, true);
  assert.deepEqual(
    plan.members.map((member) => member.member),
    [
      "FactoriesForBackend.hasIdentity",
      "FactoriesForBackend.logging",
      "FactoriesForBackend.keyStorage",
      "FactoriesForBackend.fileStorage",
      "FactoriesForBackend.tempFileStorage",
      "FactoriesForBackend.compressor",
      "FactoriesForBackend.db"
    ]
  );
  assert.equal(
    plan.members.find((member) => member.member === "FactoriesForBackend.keyStorage")?.origin,
    "upstream-desktop"
  );
  assert.deepEqual(
    plan.members.find((member) => member.member === "FactoriesForBackend.keyStorage")?.createsDirectories,
    [path.join(profileDir, "data"), path.resolve("profiles", "legacy-login-1", "data")]
  );
  assert.ok(
    plan.members
      .find((member) => member.member === "FactoriesForBackend.db")
      ?.profileScopedPaths.includes(path.join(profileDir, "data", "threema.sqlite"))
  );
});

void test("blocks factory adapter planning when configured paths escape the profile", () => {
  const buildWiring = createDesktopBackendBuildWiring("upstream");
  const plan = createHeadlessBackendFactoryAdapterPlan({
    profileDir: path.resolve("profiles", "login-1"),
    buildWiring: {
      ...buildWiring,
      importMetaEnv: {
        ...buildWiring.importMetaEnv,
        FILE_STORAGE_PATH: ["..", "escape"]
      }
    },
    factoryInventory: createCompleteFactoryInventory(),
    factoryRuntimeLoader: createRuntimeLoaderReport({ canTransformEntrypoint: true })
  });

  assert.equal(plan.readyForAdapterImplementation, false);
  assert.equal(plan.profileIsolationReady, false);
  assert.match(plan.blockers.join(" "), /unsafe relative path segments/);
  assert.match(plan.blockers.join(" "), /outside the allowed profile roots/);
});

function createCompleteFactoryInventory(): HeadlessBackendFactoryInventory {
  const sources = [
    ["FactoriesForBackend.compressor", "ZlibCompressor"],
    ["FactoriesForBackend.db", "SqliteDatabaseBackend.create"],
    ["FactoriesForBackend.fileStorage", "FileSystemFileStorage"],
    ["FactoriesForBackend.keyStorage", "FileSystemKeyStorage"],
    ["FactoriesForBackend.tempFileStorage", "TempFileSystemFileStorage"]
  ].map(([member, implementation]) => ({
    member,
    implementation,
    sourceFile: path.join("upstream", `${implementation}.ts`),
    wiringFile: path.join("upstream", "apps", "desktop", "src", "worker", "backend", "electron", "index.ts"),
    available: true,
    missingMarkers: [],
    canDelegateWithoutElectronUi: true
  }));

  return {
    sources,
    availableMembers: sources.map((source) => source.member).sort(),
    unavailableMembers: [],
    readyForRuntimeDelegation: true,
    wiringEntrypoint: path.join("upstream", "apps", "desktop", "src", "worker", "backend", "electron", "index.ts")
  };
}

function createRuntimeLoaderReport(
  overrides: Partial<DesktopBackendRuntimeLoaderProbeReport>
): DesktopBackendRuntimeLoaderProbeReport {
  return {
    entrypoint: path.join("upstream", "apps", "desktop", "src", "worker", "backend", "electron", "index.ts"),
    entrypointExists: true,
    canTransformEntrypoint: false,
    aliasImportSpecifiers: [],
    resolvedAliasSpecifiers: [],
    unresolvedAliasSpecifiers: [],
    remainingImportMetaEnvKeys: [],
    diagnostics: [],
    ...overrides
  };
}

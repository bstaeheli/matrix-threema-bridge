import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";
import { ThreemaBackendIntegrationBlockedError } from "../src/threema/ThreemaBridgeClient.js";

test("preflight reports missing upstream files", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "empty-threema-upstream-"));

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });
    const profileDir = path.join(upstreamRoot, "profiles", "login-1");
    const report = await host.preflight({ profileDir });

    assert.equal(report.ready, false);
    assert.equal(report.missingFiles.length, 5);
    assert.equal(report.buildWiring.appliedToRuntimeLoader, false);
    assert.equal(report.blockers.length, 0);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

test("preflight detects the current worker/proxy integration blockers", async () => {
  const upstreamRoot = await createMinimalUpstreamFixture();

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });
    const profileDir = path.join(upstreamRoot, "profiles", "login-1");
    const report = await host.preflight({ profileDir });

    assert.equal(report.missingFiles.length, 0);
    assert.equal(report.missingPatterns.length, 0);
    assert.equal(report.ready, false);
    assert.deepEqual(report.buildWiring.requiredImportMetaEnvKeys, ["BUILD_HASH", "BUILD_VARIANT"]);
    assert.equal(report.buildWiring.missingImportMetaEnvKeys.length, 0);
    assert.equal(report.buildWiring.appliedToRuntimeLoader, true);
    assert.deepEqual(report.buildWiring.runtimeLoader.unresolvedAliasSpecifiers, []);
    assert.deepEqual(report.buildWiring.runtimeLoader.remainingImportMetaEnvKeys, []);
    assert.ok(report.contracts.requiredHeadlessImplementations.includes("BackendInit.electronEndpoint"));
    assert.ok(report.contracts.requiredHeadlessImplementations.includes("FactoriesForBackend.keyStorage"));
    assert.ok(report.serviceReadiness.implementedMembers.includes("FactoriesForBackend.hasIdentity"));
    assert.ok(report.serviceReadiness.implementedMembers.includes("BackendInit.electronEndpoint"));
    assert.ok(report.serviceReadiness.implementedMembers.includes("ServicesForBackendController.endpoint"));
    assert.ok(report.serviceReadiness.pendingMembers.includes("FactoriesForBackend.keyStorage"));
    assert.deepEqual(report.factoryDelegation.availableMembers, [
      "FactoriesForBackend.compressor",
      "FactoriesForBackend.db",
      "FactoriesForBackend.fileStorage",
      "FactoriesForBackend.keyStorage",
      "FactoriesForBackend.tempFileStorage"
    ]);
    assert.equal(report.factoryDelegation.readyForRuntimeDelegation, true);
    assert.equal(report.factoryRuntimeLoader.canTransformEntrypoint, true);
    assert.deepEqual(report.factoryRuntimeLoader.remainingImportMetaEnvKeys, []);
    assert.equal(report.factoryAdapter?.readyForAdapterImplementation, true);
    assert.equal(report.factoryAdapter?.profileIsolationReady, true);
    assert.equal(report.factoryExecutable.canTransformFactoryModule, true);
    assert.equal(report.factoryExecutable.canImportFactoryModule, true);
    assert.deepEqual(report.factoryExecutable.missingExternalDependencySpecifiers, []);
    assert.equal(
      report.factoryAdapter?.members.find((member) => member.member === "FactoriesForBackend.fileStorage")
        ?.profileScopedPaths[0],
      path.join(profileDir, "data", "files")
    );
    assert.equal(report.serviceReadiness.ready, false);
    assert.doesNotMatch(report.blockers.join(" "), /runtime bundler\/loader/);
    assert.match(report.blockers.join(" "), /upstream contract members/);
    assert.match(
      report.serviceReadiness.members.find((member) => member.member === "FactoriesForBackend.keyStorage")
        ?.implementation ?? "",
      /FileSystemKeyStorage/
    );
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

test("loadExistingIdentity reports Backend.createFromKeyStorage blockers", async () => {
  const upstreamRoot = await createMinimalUpstreamFixture();

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });

    await assert.rejects(
      host.loadExistingIdentity({ profileDir: "profiles/login-1", keyStoragePassword: "" }),
      {
        name: ThreemaBackendIntegrationBlockedError.name,
        message: /Factory adapter boundary ready: true/
      }
    );
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function createMinimalUpstreamFixture(): Promise<string> {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-upstream-"));

  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "dom", "backend", "index.ts"),
    [
      "interface BackendInit {",
      "  readonly electronEndpoint: ProxyEndpoint<IFrontendElectronService>;",
      "  readonly systemInfo: SystemInfo;",
      "}",
      "interface FactoriesForBackend {",
      "  readonly hasIdentity: () => boolean;",
      "  readonly keyStorage: () => KeyStorage;",
      "}",
      "class Backend { static async createFromKeyStorage() { return import.meta.env.BUILD_VARIANT; } }"
    ].join("\n")
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "worker", "backend", "backend-worker.ts"),
    [
      'import { Backend } from "~/common/dom/backend";',
      'import { createEndpointService } from "~/common/network/protobuf";',
      "const hash = import.meta.env.BUILD_HASH;",
      "createEndpointService();",
      "const creator = { fromKeyStorage: () => Backend.createFromKeyStorage(hash) };"
    ].join("\n")
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "network", "protobuf", "index.ts"),
    "export function createEndpointService() {}"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "backend.ts"),
    [
      "interface ServicesForBackend { electron: IFrontendElectronService; endpoint: EndpointService; }",
      "interface ServicesForBackendController {",
      "  readonly electron: IFrontendElectronService;",
      "  readonly endpoint: EndpointService;",
      "}"
    ].join("\n")
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "cli", "services.ts"),
    "function createThrowingStubFor() {} export const cliStubServicesForKeyStorage = {};"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "config", "vite.config.ts"),
    "DEPRECATED_KEY_STORAGE_PATH: ['data', 'keystorage.pb3'],\nKEY_STORAGE_PATH: ['data', 'keystorage.bin'],"
  );
  await writeFactoryFixtures(upstreamRoot);

  return upstreamRoot;
}

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

async function writeFactoryFixtures(upstreamRoot: string): Promise<void> {
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "worker", "backend", "electron", "index.ts"),
    [
      "main({",
      "  compressor: () => new ZlibCompressor(),",
      "  db: () => SqliteDatabaseBackend.create(),",
      "  fileStorage: () => new FileSystemFileStorage(),",
      "  keyStorage: () => new FileSystemKeyStorage(),",
      "  tempFileStorage: () => new TempFileSystemFileStorage(),",
      "});"
    ].join("\n")
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "compressor.ts"),
    "export class ZlibCompressor {}"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "db", "sqlite.ts"),
    "export class SqliteDatabaseBackend { static create() {} }"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "file-storage", "system-file-storage.ts"),
    "export class FileSystemFileStorage {}"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "key-storage", "index.ts"),
    "export class FileSystemKeyStorage {}"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "file-storage", "temp-system-file-storage.ts"),
    "export class TempFileSystemFileStorage {}"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "config.ts"),
    "export const STATIC_CONFIG = { FILE_STORAGE_PATH: import.meta.env.FILE_STORAGE_PATH, DATABASE_PATH: import.meta.env.DATABASE_PATH };"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "fs.ts"),
    "export function directoryModeInternalObjectIfPosix() { return {}; }"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "node", "key-storage", "helpers.ts"),
    "export function getIsAnyKeyStorageFilePresent() { return true; } export function getKeyStoragePath(profileDir) { return `${profileDir}/data/keystorage.bin`; }"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "utils", "assert.ts"),
    "export function assert(condition, message) { if (!condition) throw new Error(message); }"
  );
}

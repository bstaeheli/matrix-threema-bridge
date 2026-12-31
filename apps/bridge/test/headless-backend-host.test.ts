import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HeadlessThreemaBackendHost } from "../src/threema/HeadlessThreemaBackendHost.js";
import type { PairingState } from "../src/threema/ThreemaBridgeClient.js";

void test("preflight reports missing upstream files", async () => {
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

void test("preflight detects the current worker/proxy integration blockers", async () => {
  const upstreamRoot = await createMinimalUpstreamFixture();

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });
    const profileDir = path.join(upstreamRoot, "profiles", "login-1");
    const report = await host.preflight({ profileDir });

    assert.equal(report.missingFiles.length, 0);
    assert.equal(report.missingPatterns.length, 0);
    assert.equal(report.ready, true);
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
    assert.ok(report.serviceReadiness.implementedMembers.includes("FactoriesForBackend.keyStorage"));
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
    assert.equal(report.serviceReadiness.ready, true);
    assert.doesNotMatch(report.blockers.join(" "), /runtime bundler\/loader/);
    assert.deepEqual(report.blockers, []);
    assert.match(
      report.serviceReadiness.members.find((member) => member.member === "FactoriesForBackend.keyStorage")
        ?.implementation ?? "",
      /FileSystemKeyStorage/
    );
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("loadExistingIdentity calls Backend.createFromKeyStorage through the headless runtime", async () => {
  const upstreamRoot = await createMinimalUpstreamFixture();

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });

    const result = await host.loadExistingIdentity({ profileDir: "profiles/login-1", keyStoragePassword: "" });
    assert.equal(result.profileDir, "profiles/login-1");
    assert.equal(typeof result.sendTextMessage, "function");
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("startPairing calls Backend.createFromDeviceJoin through the headless runtime", async () => {
  const upstreamRoot = await createMinimalUpstreamFixture();

  try {
    const host = new HeadlessThreemaBackendHost({ upstreamRoot });
    const observedStates: PairingState[] = [];

    const result = await host.startPairing({
      keyStoragePassword: "secret",
      onPairingState: (state) => observedStates.push(state),
      profileDir: "profiles/login-1"
    });

    assert.equal(result.profileDir, "profiles/login-1");
    const handshakeState = observedStates[0];
    assert.equal(handshakeState?.state, "waiting-for-handshake");
    assert.equal(handshakeState?.joinUri, "threema://join-fixture");
    assert.equal(handshakeState?.qrCode.payload, "threema://join-fixture");
    assert.match(handshakeState?.qrCode.svg, /<svg/);
    assert.equal(typeof handshakeState?.qrCode.terminal, "string");
    assert.deepEqual(observedStates[1], {
      state: "nominated",
      rph: [0, 1, 127],
      emojis: [
        { codepoints: ["1F435"], emoji: "🐵" },
        { codepoints: ["1F436"], emoji: "🐶" },
        { codepoints: ["1F463"], emoji: "👣" }
      ]
    });
    assert.deepEqual(result.states, observedStates);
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
      "export class Backend {",
      "  static hasIdentity() { return true; }",
      "  static async createFromKeyStorage(init, factories, services, keyStoragePassword, loadingStateSetup) {",
      "    void import.meta.env.BUILD_VARIANT;",
      "    const { loadingState } = services.endpoint.wrap(loadingStateSetup);",
      "    loadingState.updateState({ state: 'fixture-loaded', passwordLength: keyStoragePassword.length });",
      "    factories.keyStorage({ crypto: {}, electron: {}, logging: services.logging, systemInfo: init.systemInfo }, services.logging.logger('key-storage'));",
      "    const conversations = { getAll: () => ({ get: () => [] }) };",
      "    services.endpoint.exposeProxy({ model: { conversations }, connectionManager: {} }, {});",
      "    return {};",
      "  }",
      "  static async createFromDeviceJoin(init, factories, services, deviceLinkingSetup) {",
      "    void init;",
      "    void factories;",
      "    const { linkingState, userPassword } = services.endpoint.wrap(deviceLinkingSetup);",
      "    await linkingState.updateState({ state: 'waiting-for-handshake', joinUri: 'threema://join-fixture' });",
      "    await linkingState.updateState({ state: 'nominated', rph: new Uint8Array([0, 1, 127]) });",
      "    await userPassword;",
      "    return {};",
      "  }",
      "}"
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
  for (const [file, name] of [
    ["error", "ConnectionClosed"],
    ["file-storage", "FileStorageError"],
    ["network/protocol/task/csp/outgoing-conversation-message", "OutgoingConversationMessageTask"],
    ["network/protocol/task/csp/outgoing-delete-message", "OutgoingDeleteMessageTask"],
    ["network/protocol/task/csp/outgoing-edit-message", "OutgoingEditMessageTask"],
    ["network/protocol/task/csp/outgoing-message-reaction", "OutgoingMessageReactionTask"]
  ] as const) {
    const source = `export class ${name} {}`;
    await writeFixture(upstreamRoot, path.join("apps", "desktop", "src", "common", `${file}.ts`), source);
  }
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "dom", "utils", "endpoint.ts"),
    [
      "export function createEndpointService({ logging }) {",
      "  return {",
      "    createEndpointPair() { const endpoint = {}; return { local: endpoint, remote: endpoint }; },",
      "    exposeProxy(target, endpoint) { endpoint.target = target; },",
      "    wrap(endpoint) { return endpoint.target ?? {}; },",
      "    transfer(value) { return value; },",
      "    logging,",
      "  };",
      "}",
      "export function ensureEndpoint(endpoint) { return endpoint; }"
    ].join("\n")
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "index.ts"),
    "export const TRANSFER_HANDLER = Symbol('endpoint-transfer-handler');"
  );
  await writeFixture(
    upstreamRoot,
    path.join("apps", "desktop", "src", "common", "utils", "endpoint.ts"),
    "export const PROXY_HANDLER = Symbol('proxy-handler');"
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

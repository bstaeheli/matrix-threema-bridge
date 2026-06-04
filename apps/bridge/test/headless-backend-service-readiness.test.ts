import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createExplicitFailureProxy,
  createHeadlessSystemInfo,
  HeadlessBackendUnsupportedOperationError,
  HeadlessCertificatePinRecoveryHandle,
  HeadlessLoadingStateTracker,
  HeadlessLoggerFactory
} from "../src/threema/HeadlessBackendPrimitives.js";
import { assessHeadlessBackendServiceReadiness } from "../src/threema/HeadlessBackendServiceReadiness.js";

void test("tracks loading-state transitions without dropping them", async () => {
  const tracker = new HeadlessLoadingStateTracker();

  await tracker.updateState({ state: "initializing" });
  await tracker.updateState({ reflectionQueueLength: 3, state: "processing-reflection-queue" });

  assert.deepEqual(tracker.currentState, {
    reflectionQueueLength: 3,
    state: "processing-reflection-queue"
  });
  assert.deepEqual(tracker.history, [
    { state: "initializing" },
    { reflectionQueueLength: 3, state: "processing-reflection-queue" }
  ]);
});

void test("certificate pin recovery fails explicitly instead of becoming a no-op", async () => {
  const handle = new HeadlessCertificatePinRecoveryHandle();

  await assert.rejects(handle.recoverCertificatePins(), {
    name: HeadlessBackendUnsupportedOperationError.name,
    message: /must not be silently no-op/
  });
});

void test("creates deterministic headless system information", () => {
  assert.deepEqual(createHeadlessSystemInfo({ arch: "x64", locale: "de-CH", platform: "win32" }), {
    arch: "x64",
    isSafeStorageAvailable: false,
    locale: "de-CH",
    os: "windows"
  });
});

void test("explicit failure proxies surface unsupported frontend calls", () => {
  const electron = createExplicitFailureProxy<{ readonly restartApp: () => void }>("electron");

  assert.throws(() => electron.restartApp(), {
    name: HeadlessBackendUnsupportedOperationError.name,
    message: /electron\.restartApp/
  });
});

void test("headless logger assertions fail loudly", () => {
  const logger = new HeadlessLoggerFactory().logger("test");

  assert.throws(() => logger.assert(false, "missing service"), /Assertion failed: test missing service/);
});

void test("assesses implemented, upstream-factory, and explicit-failure contract readiness", () => {
  const readiness = assessHeadlessBackendServiceReadiness(
    {
      backendInitMembers: ["electronEndpoint"],
      factoryMethods: ["hasIdentity", "keyStorage"],
      frontendServiceMembers: ["electron", "endpoint", "logging", "systemInfo"],
      loadingStateSetupMembers: ["loadingState", "store", "updateState"],
      certificatePinRecoveryMembers: ["recoverCertificatePins"],
      requiredHeadlessImplementations: [
        "BackendInit.electronEndpoint",
        "BackendInit.systemInfo",
        "FactoriesForBackend.hasIdentity",
        "FactoriesForBackend.keyStorage",
        "ServicesForBackendController.electron",
        "ServicesForBackendController.endpoint",
        "ServicesForBackendController.logging",
        "ServicesForBackendController.systemInfo",
        "LoadingStateSetup.loadingState",
        "LoadingStateSetup.store",
        "LoadingStateSetup.updateState",
        "CertificatePinRecoveryHandle.recoverCertificatePins"
      ]
    },
    {
      sources: [
        {
          member: "FactoriesForBackend.keyStorage",
          implementation: "FileSystemKeyStorage",
          sourceFile: "upstream/apps/desktop/src/common/node/key-storage/index.ts",
          wiringFile: "upstream/apps/desktop/src/worker/backend/electron/index.ts",
          available: true,
          missingMarkers: [],
          canDelegateWithoutElectronUi: true
        }
      ],
      availableMembers: ["FactoriesForBackend.keyStorage"],
      unavailableMembers: [],
      readyForRuntimeDelegation: true,
      wiringEntrypoint: "upstream/apps/desktop/src/worker/backend/electron/index.ts"
    }
  );

  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.implementedMembers, [
    "BackendInit.electronEndpoint",
    "BackendInit.systemInfo",
    "CertificatePinRecoveryHandle.recoverCertificatePins",
    "FactoriesForBackend.hasIdentity",
    "LoadingStateSetup.loadingState",
    "LoadingStateSetup.store",
    "LoadingStateSetup.updateState",
    "ServicesForBackendController.electron",
    "ServicesForBackendController.endpoint",
    "ServicesForBackendController.logging",
    "ServicesForBackendController.systemInfo"
  ]);
  assert.ok(readiness.pendingMembers.includes("FactoriesForBackend.keyStorage"));
  assert.ok(readiness.unsafeNoopMembers.includes("CertificatePinRecoveryHandle.recoverCertificatePins"));
  assert.ok(readiness.unsafeNoopMembers.includes("ServicesForBackendController.electron"));
  assert.match(
    readiness.members.find((member) => member.member === "FactoriesForBackend.keyStorage")?.implementation ?? "",
    /FileSystemKeyStorage at upstream\/apps\/desktop\/src\/common\/node\/key-storage\/index\.ts/
  );
});

void test("marks upstream factory members implemented once runtime delegation is executable", () => {
  const readiness = assessHeadlessBackendServiceReadiness(
    {
      backendInitMembers: [],
      factoryMethods: ["keyStorage"],
      frontendServiceMembers: [],
      loadingStateSetupMembers: [],
      certificatePinRecoveryMembers: [],
      requiredHeadlessImplementations: ["FactoriesForBackend.keyStorage"]
    },
    {
      sources: [
        {
          member: "FactoriesForBackend.keyStorage",
          implementation: "FileSystemKeyStorage",
          sourceFile: "upstream/apps/desktop/src/common/node/key-storage/index.ts",
          wiringFile: "upstream/apps/desktop/src/worker/backend/electron/index.ts",
          available: true,
          missingMarkers: [],
          canDelegateWithoutElectronUi: true
        }
      ],
      availableMembers: ["FactoriesForBackend.keyStorage"],
      unavailableMembers: [],
      readyForRuntimeDelegation: true,
      wiringEntrypoint: "upstream/apps/desktop/src/worker/backend/electron/index.ts"
    },
    { upstreamFactoryDelegationReady: true }
  );

  assert.equal(readiness.ready, true);
  assert.deepEqual(readiness.pendingMembers, []);
  assert.deepEqual(readiness.implementedMembers, ["FactoriesForBackend.keyStorage"]);
});

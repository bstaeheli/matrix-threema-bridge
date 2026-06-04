import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  extractReadonlyInterfaceMembers,
  inspectHeadlessBackendContracts
} from "../src/threema/HeadlessBackendContractInventory.js";

void test("extracts readonly members from upstream TypeScript interfaces", () => {
  assert.deepEqual(
    extractReadonlyInterfaceMembers(
      `
        export interface BackendInit {
          readonly electronEndpoint: ProxyEndpoint<IFrontendElectronService>;
          readonly systemInfo: SystemInfo;
        }
      `,
      "BackendInit"
    ),
    ["electronEndpoint", "systemInfo"]
  );
});

void test("inspects headless Backend.createFromKeyStorage contracts", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-contracts-"));

  try {
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "common", "dom", "backend", "index.ts"),
      `
        export interface BackendInit {
          readonly electronEndpoint: ProxyEndpoint<IFrontendElectronService>;
          readonly systemInfo: SystemInfo;
        }
        export interface FactoriesForBackend {
          readonly hasIdentity: () => boolean;
          readonly logging: () => LoggerFactory;
        }
        export interface LoadingStateSetup extends ProxyMarked {
          readonly loadingState: {
            readonly store: WritableStore<LoadingState>;
            readonly updateState: (state: LoadingState) => void;
          } & ProxyMarked;
        }
        export interface CertificatePinRecoveryHandle extends ProxyMarked {
          readonly recoverCertificatePins: (password: string) => Promise<void>;
        }
      `
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "common", "backend.ts"),
      `
        export interface ServicesForBackendController {
          readonly electron: IFrontendElectronService;
          readonly endpoint: EndpointService;
        }
      `
    );

    const report = await inspectHeadlessBackendContracts(upstreamRoot);

    assert.deepEqual(report.backendInitMembers, ["electronEndpoint", "systemInfo"]);
    assert.deepEqual(report.factoryMethods, ["hasIdentity", "logging"]);
    assert.deepEqual(report.frontendServiceMembers, ["electron", "endpoint"]);
    assert.deepEqual(report.loadingStateSetupMembers, ["loadingState", "store", "updateState"]);
    assert.deepEqual(report.certificatePinRecoveryMembers, ["recoverCertificatePins"]);
    assert.ok(report.requiredHeadlessImplementations.includes("FactoriesForBackend.keyStorage") === false);
    assert.ok(report.requiredHeadlessImplementations.includes("BackendInit.electronEndpoint"));
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

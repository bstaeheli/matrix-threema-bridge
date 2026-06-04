import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DesktopBackendRuntimeLoader,
  extractAliasImportSpecifiers
} from "../src/threema/DesktopBackendRuntimeLoader.js";

void test("extracts Desktop alias import specifiers", () => {
  assert.deepEqual(
    extractAliasImportSpecifiers(`
      import { Backend } from "~/common/dom/backend";
      const worker = await import("~/worker/backend/backend-worker");
      import type { ServicesForBackend } from "~/common/backend";
    `),
    ["~/common/backend", "~/common/dom/backend", "~/worker/backend/backend-worker"]
  );
});

void test("probes backend worker entrypoint with Desktop aliases and import.meta.env defines", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-runtime-loader-"));

  try {
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "worker", "backend", "backend-worker.ts"),
      `
        import { Backend } from "~/common/dom/backend";
        import { createEndpointService } from "~/common/network/protobuf";

        const endpoint = createEndpointService();
        const version = import.meta.env.BUILD_VERSION;
        const hash = import.meta.env.BUILD_HASH;
        export const creator = {
          fromKeyStorage: () => Backend.createFromKeyStorage(endpoint, version, hash)
        };
      `
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "common", "dom", "backend", "index.ts"),
      "export class Backend { static createFromKeyStorage() {} }"
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "common", "network", "protobuf", "index.ts"),
      "export function createEndpointService() {}"
    );

    const report = await new DesktopBackendRuntimeLoader({ upstreamRoot }).probe();

    assert.equal(report.entrypointExists, true);
    assert.equal(report.canTransformEntrypoint, true);
    assert.deepEqual(report.aliasImportSpecifiers, ["~/common/dom/backend", "~/common/network/protobuf"]);
    assert.deepEqual(report.unresolvedAliasSpecifiers, []);
    assert.deepEqual(report.remainingImportMetaEnvKeys, []);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("probes factory wiring entrypoint with nested import.meta.env defines", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-loader-"));
  const factoryEntrypoint = path.join(
    upstreamRoot,
    "apps",
    "desktop",
    "src",
    "worker",
    "backend",
    "electron",
    "index.ts"
  );

  try {
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "worker", "backend", "electron", "index.ts"),
      `
        import { main } from "~/worker/backend/backend-worker";
        const logPath = import.meta.env.LOG_PATH.BACKEND_WORKER;
        main({ logging: () => logPath });
      `
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "worker", "backend", "backend-worker.ts"),
      "export function main() {}"
    );

    const report = await new DesktopBackendRuntimeLoader({
      upstreamRoot,
      entrypoint: factoryEntrypoint
    }).probe();

    assert.equal(report.entrypointExists, true);
    assert.equal(report.canTransformEntrypoint, true);
    assert.deepEqual(report.aliasImportSpecifiers, ["~/worker/backend/backend-worker"]);
    assert.deepEqual(report.remainingImportMetaEnvKeys, []);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

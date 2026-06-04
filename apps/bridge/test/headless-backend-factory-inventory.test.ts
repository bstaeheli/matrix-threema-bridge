import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectHeadlessBackendFactoryInventory } from "../src/threema/HeadlessBackendFactoryInventory.js";

void test("finds upstream Desktop factory delegation sources", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-inventory-"));

  try {
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "src", "worker", "backend", "electron", "index.ts"),
      `
        main({
          compressor: () => new ZlibCompressor(),
          db: () => SqliteDatabaseBackend.create(),
          fileStorage: () => new FileSystemFileStorage(),
          keyStorage: () => new FileSystemKeyStorage(),
          tempFileStorage: () => new TempFileSystemFileStorage(),
        });
      `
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

    const inventory = await inspectHeadlessBackendFactoryInventory(upstreamRoot);

    assert.equal(inventory.readyForRuntimeDelegation, true);
    assert.deepEqual(inventory.availableMembers, [
      "FactoriesForBackend.compressor",
      "FactoriesForBackend.db",
      "FactoriesForBackend.fileStorage",
      "FactoriesForBackend.keyStorage",
      "FactoriesForBackend.tempFileStorage"
    ]);
    assert.equal(
      inventory.sources.every((source) => source.canDelegateWithoutElectronUi),
      true
    );
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  HeadlessBackendFactoryRuntimeLoader,
  readBundledUpstreamWorkspacePackageNames,
  resolveUpstreamTsUtilsSource
} from "../src/threema/HeadlessBackendFactoryRuntimeLoader.js";

void test("transforms and imports a bridge-owned virtual factory module against upstream-compatible sources", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot);

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();

    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(report.canImportFactoryModule, true);
    assert.deepEqual(report.unresolvedAliasSpecifiers, []);
    assert.deepEqual(report.remainingImportMetaEnvKeys, []);
    assert.deepEqual(report.missingExternalDependencySpecifiers, []);
    assert.deepEqual(report.externalDependencyStatuses, []);
    assert.ok(report.exportedFactorySymbols.includes("createHeadlessDesktopFactories"));
    assert.ok(report.resolvedAliasSpecifiers.includes("~/common/node/key-storage"));
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("reports missing executable runtime dependencies explicitly", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-missing-dep-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot, {
      compressorSource: `
        import "missing-threema-runtime-package";
        export class ZlibCompressor {}
      `
    });

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();

    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(report.canImportFactoryModule, false);
    assert.deepEqual(report.missingExternalDependencySpecifiers, ["missing-threema-runtime-package"]);
    assert.deepEqual(report.externalDependencyStatuses, [
      {
        specifier: "missing-threema-runtime-package",
        packageName: "missing-threema-runtime-package",
        resolved: false,
        resolvedFrom: [],
        upstreamDependencySection: undefined,
        upstreamDependencyRange: undefined,
        upstreamCatalogVersion: undefined,
        upstreamWorkspacePackagePath: undefined,
        runtimeKind: "javascript",
        buildSensitive: false,
        notes: [
          "Not resolvable from the bridge or vendored upstream node_modules.",
          "Not declared in the upstream Desktop package manifest."
        ]
      }
    ]);
    assert.match(report.diagnostics.join(" "), /Missing runtime dependency/);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("reports upstream dependency manifest context for native and workspace dependencies", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-deps-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot, {
      compressorSource: `
        import "better-sqlcipher";
        import "@threema/libthreema-wasm";
        import "ts-sql-query/Table";
        export class ZlibCompressor {}
      `
    });
    await writeDependencyContextFixture(upstreamRoot);

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();
    const byPackageName = new Map(
      report.externalDependencyStatuses.map((dependency) => [dependency.packageName, dependency])
    );

    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(byPackageName.get("better-sqlcipher")?.runtimeKind, "node-native");
    assert.equal(byPackageName.get("better-sqlcipher")?.buildSensitive, true);
    assert.equal(byPackageName.get("better-sqlcipher")?.upstreamDependencyRange, "threema/better-sqlcipher#test");
    assert.equal(byPackageName.get("@threema/libthreema-wasm")?.runtimeKind, "wasm");
    assert.equal(
      byPackageName.get("@threema/libthreema-wasm")?.upstreamWorkspacePackagePath,
      path.join(upstreamRoot, "packages", "libthreema-wasm")
    );
    assert.equal(byPackageName.get("ts-sql-query")?.upstreamCatalogVersion, "1.67.0");
    assert.match(byPackageName.get("better-sqlcipher")?.notes.join(" ") ?? "", /build-sensitive/);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("imports factory module from the upstream dependency resolution context", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-upstream-context-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot, {
      compressorSource: `
        import "fake-upstream-runtime";
        export class ZlibCompressor {}
      `
    });
    await writeDependencyContextFixture(upstreamRoot, {
      dependencies: { "fake-upstream-runtime": "1.0.0" }
    });
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "node_modules", "fake-upstream-runtime", "package.json"),
      JSON.stringify({ name: "fake-upstream-runtime", version: "1.0.0", type: "module", main: "index.js" }, null, 2)
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "node_modules", "fake-upstream-runtime", "index.js"),
      "export const availableFromUpstreamNodeModules = true;"
    );

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();
    const fakeRuntimeStatus = report.externalDependencyStatuses.find(
      (dependency) => dependency.packageName === "fake-upstream-runtime"
    );

    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(report.canImportFactoryModule, true);
    assert.equal(fakeRuntimeStatus?.resolved, true);
    assert.deepEqual(fakeRuntimeStatus?.resolvedFrom, ["upstream"]);
    assert.deepEqual(report.missingExternalDependencySpecifiers, []);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("treats upstream import-only ESM exports as resolvable", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-import-only-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot, {
      compressorSource: `
        import "fake-import-only-runtime";
        export class ZlibCompressor {}
      `
    });
    await writeDependencyContextFixture(upstreamRoot, {
      dependencies: { "fake-import-only-runtime": "1.0.0" }
    });
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "node_modules", "fake-import-only-runtime", "package.json"),
      JSON.stringify(
        {
          name: "fake-import-only-runtime",
          version: "1.0.0",
          type: "module",
          exports: {
            ".": {
              import: "./index.js"
            }
          }
        },
        null,
        2
      )
    );
    await writeFixture(
      upstreamRoot,
      path.join("apps", "desktop", "node_modules", "fake-import-only-runtime", "index.js"),
      "export const availableFromImportOnlyExport = true;"
    );

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();
    const fakeRuntimeStatus = report.externalDependencyStatuses.find(
      (dependency) => dependency.packageName === "fake-import-only-runtime"
    );

    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(report.canImportFactoryModule, true);
    assert.equal(fakeRuntimeStatus?.resolved, true);
    assert.deepEqual(fakeRuntimeStatus?.resolvedFrom, ["upstream"]);
    assert.deepEqual(report.missingExternalDependencySpecifiers, []);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

void test("bundles upstream workspace packages from source and maps @threema/ts-utils subpaths to src", async () => {
  const upstreamRoot = await mkdtemp(path.join(os.tmpdir(), "threema-factory-runtime-workspace-"));

  try {
    await writeFactoryRuntimeFixture(upstreamRoot, {
      compressorSource: `
        import { tsUtilsValue } from "@threema/ts-utils/meta/value";
        import { protocolValue } from "@threema/protocol/enum";
        export class ZlibCompressor {
          public readonly values = [tsUtilsValue, protocolValue];
        }
      `
    });
    // ts-utils only exports its (absent) tsc build output; the bridge must use src/*.ts instead.
    await writeWorkspacePackageFixture(upstreamRoot, "ts-utils", "@threema/ts-utils", {
      "./*": { types: "./build/*.d.ts", import: "./build/*.js" }
    });
    await writeFixture(
      upstreamRoot,
      path.join("packages", "ts-utils", "src", "meta", "value.ts"),
      'export const tsUtilsValue: string = "ts-utils";'
    );
    await writeWorkspacePackageFixture(upstreamRoot, "protocol", "@threema/protocol", {
      "./enum": "./src/enum/index.ts"
    });
    await writeFixture(
      upstreamRoot,
      path.join("packages", "protocol", "src", "enum", "index.ts"),
      'export const protocolValue: string = "protocol";'
    );
    await writeWorkspacePackageFixture(upstreamRoot, "libthreema-wasm", "@threema/libthreema-wasm", {
      ".": { import: "./index.js" }
    });

    const report = await new HeadlessBackendFactoryRuntimeLoader({ upstreamRoot }).probe();

    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.canTransformFactoryModule, true);
    assert.equal(report.canImportFactoryModule, true);
    assert.deepEqual(report.externalDependencySpecifiers, []);
    assert.deepEqual(Array.from(readBundledUpstreamWorkspacePackageNames(upstreamRoot)).sort(), [
      "@threema/protocol",
      "@threema/ts-utils"
    ]);
    assert.equal(
      resolveUpstreamTsUtilsSource(upstreamRoot, "@threema/ts-utils/meta/value.js"),
      path.join(upstreamRoot, "packages", "ts-utils", "src", "meta", "value.ts")
    );
    assert.equal(resolveUpstreamTsUtilsSource(upstreamRoot, "@threema/ts-utils/../escape"), undefined);
  } finally {
    await rm(upstreamRoot, { recursive: true, force: true });
  }
});

async function writeWorkspacePackageFixture(
  root: string,
  directory: string,
  name: string,
  exports: Record<string, unknown>
): Promise<void> {
  const packageJson = JSON.stringify({ name, version: "0.0.0", type: "module", exports }, null, 2);
  await writeFixture(root, path.join("packages", directory, "package.json"), packageJson);
  // pnpm links workspace packages into the consumer's node_modules.
  const linkPath = path.join(root, "apps", "desktop", "node_modules", ...name.split("/"));
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(path.join(root, "packages", directory), linkPath, "dir");
}

async function writeFactoryRuntimeFixture(
  root: string,
  options: { readonly compressorSource?: string } = {}
): Promise<void> {
  await Promise.all([
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "config.ts"),
      `
        export const STATIC_CONFIG = {
          FILE_STORAGE_PATH: import.meta.env.FILE_STORAGE_PATH,
          DATABASE_PATH: import.meta.env.DATABASE_PATH,
        };
      `
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "compressor.ts"),
      options.compressorSource ?? "export class ZlibCompressor {}"
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "db", "sqlite.ts"),
      `
        export class SqliteDatabaseBackend {
          static create() {
            return {
              runMigrations() {},
              checkIntegrity() {},
            };
          }
        }
      `
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "file-storage", "system-file-storage.ts"),
      "export class FileSystemFileStorage { constructor() {} }"
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "file-storage", "temp-system-file-storage.ts"),
      "export class TempFileSystemFileStorage { constructor() {} }"
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "fs.ts"),
      "export function directoryModeInternalObjectIfPosix() { return {}; }"
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "key-storage", "index.ts"),
      "export class FileSystemKeyStorage { constructor() {} }"
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "node", "key-storage", "helpers.ts"),
      `
        export function getIsAnyKeyStorageFilePresent() { return true; }
        export function getKeyStoragePath(profileDir) { return profileDir + "/data/keystorage.bin"; }
      `
    ),
    writeFixture(
      root,
      path.join("apps", "desktop", "src", "common", "utils", "assert.ts"),
      `
        export function assert(condition, message) {
          if (!condition) throw new Error(message);
        }
      `
    )
  ]);
}

async function writeFixture(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents, "utf8");
}

async function writeDependencyContextFixture(
  root: string,
  options: { readonly dependencies?: Record<string, string> } = {}
): Promise<void> {
  await Promise.all([
    writeFixture(
      root,
      path.join("apps", "desktop", "package.json"),
      JSON.stringify(
        {
          dependencies: {
            "@threema/libthreema-wasm": "workspace:*",
            "better-sqlcipher": "threema/better-sqlcipher#test",
            "ts-sql-query": "catalog:",
            ...options.dependencies
          },
          electron: {
            external: ["better-sqlcipher"]
          }
        },
        null,
        2
      )
    ),
    writeFixture(
      root,
      "pnpm-workspace.yaml",
      ["catalog:", "  ts-sql-query: 1.67.0", "onlyBuiltDependencies:", "  - better-sqlcipher"].join("\n")
    ),
    writeFixture(
      root,
      path.join("packages", "libthreema-wasm", "package.json"),
      JSON.stringify({ name: "@threema/libthreema-wasm" }, null, 2)
    )
  ]);
}

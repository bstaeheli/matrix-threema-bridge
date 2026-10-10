import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { parse as parseYaml } from "yaml";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys,
  type DesktopAliasMapping,
  type DesktopBackendBuildWiring
} from "./DesktopBackendBuildWiring.js";
import { readAllowedBuildDependencies } from "./UpstreamDesktopDependencySetup.js";

export interface HeadlessBackendFactoryRuntimeLoaderOptions {
  readonly upstreamRoot: string;
  readonly buildWiring?: DesktopBackendBuildWiring;
  readonly shouldImportModule?: boolean;
}

export interface HeadlessBackendFactoryRuntimeLoaderReport {
  readonly virtualEntrypoint: string;
  readonly canTransformFactoryModule: boolean;
  readonly canImportFactoryModule: boolean;
  readonly aliasImportSpecifiers: readonly string[];
  readonly resolvedAliasSpecifiers: readonly string[];
  readonly unresolvedAliasSpecifiers: readonly string[];
  readonly externalDependencySpecifiers: readonly string[];
  readonly externalDependencyStatuses: readonly HeadlessBackendExternalDependencyStatus[];
  readonly missingExternalDependencySpecifiers: readonly string[];
  readonly remainingImportMetaEnvKeys: readonly string[];
  readonly exportedFactorySymbols: readonly string[];
  readonly diagnostics: readonly string[];
}

export type HeadlessBackendExternalDependencyRuntimeKind = "javascript" | "node-native" | "wasm";

export interface HeadlessBackendExternalDependencyStatus {
  readonly specifier: string;
  readonly packageName: string;
  readonly resolved: boolean;
  readonly resolvedFrom: readonly ("bridge" | "upstream")[];
  readonly upstreamDependencySection?: string;
  readonly upstreamDependencyRange?: string;
  readonly upstreamCatalogVersion?: string;
  readonly upstreamWorkspacePackagePath?: string;
  readonly runtimeKind: HeadlessBackendExternalDependencyRuntimeKind;
  readonly buildSensitive: boolean;
  readonly notes: readonly string[];
}

const virtualFactoryEntrypoint = "bridge:headless-threema-desktop-factories";
export const factoryExportName = "createHeadlessDesktopFactories";
const nodeBuiltinSpecifiers = new Set([...builtinModules, ...builtinModules.map((moduleName) => `node:${moduleName}`)]);

export class HeadlessBackendFactoryRuntimeLoader {
  readonly #upstreamRoot: string;
  readonly #buildWiring: DesktopBackendBuildWiring;
  readonly #shouldImportModule: boolean;

  public constructor(options: HeadlessBackendFactoryRuntimeLoaderOptions) {
    this.#upstreamRoot = options.upstreamRoot;
    this.#buildWiring = options.buildWiring ?? createDesktopBackendBuildWiring(options.upstreamRoot);
    this.#shouldImportModule = options.shouldImportModule ?? true;
  }

  public async probe(): Promise<HeadlessBackendFactoryRuntimeLoaderReport> {
    const resolvedAliasSpecifiers = new Set<string>();
    const unresolvedAliasSpecifiers = new Set<string>();
    const externalDependencySpecifiers = new Set<string>();
    const virtualSource = createHeadlessDesktopFactoryVirtualSource();
    const aliasImportSpecifiers = extractAliasImportSpecifiers(virtualSource);

    try {
      const result = await build({
        absWorkingDir: this.#upstreamRoot,
        banner: {
          js: 'import { createRequire as __headlessCreateRequire } from "node:module"; const require = __headlessCreateRequire(import.meta.url); const __headlessImportMetaGlob = () => ({});'
        },
        bundle: true,
        define: this.#buildWiring.define,
        entryPoints: [virtualFactoryEntrypoint],
        format: "esm",
        logLevel: "silent",
        platform: "node",
        plugins: [
          createVirtualFactoryModulePlugin(virtualSource),
          createAliasBundlingPlugin(this.#buildWiring.aliases, resolvedAliasSpecifiers, unresolvedAliasSpecifiers),
          createHeadlessExternalDependencyRecorderPlugin(externalDependencySpecifiers, this.#upstreamRoot)
        ],
        sourcemap: false,
        treeShaking: false,
        write: false
      });

      const outputText = result.outputFiles.map((outputFile) => outputFile.text).join("\n");
      const remainingImportMetaEnvKeys = extractImportMetaEnvKeys(outputText);
      const externalDependencies = Array.from(externalDependencySpecifiers).sort();
      const externalDependencyStatuses = await inspectExternalDependencyStatuses(
        externalDependencies,
        this.#upstreamRoot
      );
      const missingExternalDependencies = externalDependencyStatuses
        .filter((dependency) => !dependency.resolved)
        .map((dependency) => dependency.specifier);
      const transformDiagnostics = [
        ...Array.from(unresolvedAliasSpecifiers)
          .sort()
          .map((specifier) => `Unresolved Desktop alias import: ${specifier}`),
        ...remainingImportMetaEnvKeys.map((key) => `Unresolved import.meta.env key after bundling: ${key}`)
      ];
      const canTransformFactoryModule = transformDiagnostics.length === 0;
      const importResult =
        this.#shouldImportModule && canTransformFactoryModule && missingExternalDependencies.length === 0
          ? await tryImportFactoryModule(outputText, this.#upstreamRoot)
          : { canImport: false, exportedSymbols: [], diagnostics: [] };

      return {
        virtualEntrypoint: virtualFactoryEntrypoint,
        canTransformFactoryModule,
        canImportFactoryModule: importResult.canImport,
        aliasImportSpecifiers,
        resolvedAliasSpecifiers: Array.from(resolvedAliasSpecifiers).sort(),
        unresolvedAliasSpecifiers: Array.from(unresolvedAliasSpecifiers).sort(),
        externalDependencySpecifiers: externalDependencies,
        externalDependencyStatuses,
        missingExternalDependencySpecifiers: missingExternalDependencies,
        remainingImportMetaEnvKeys,
        exportedFactorySymbols: importResult.exportedSymbols,
        diagnostics: [
          ...transformDiagnostics,
          ...missingExternalDependencies.map((specifier) => `Missing runtime dependency: ${specifier}`),
          ...importResult.diagnostics
        ]
      };
    } catch (error) {
      return {
        virtualEntrypoint: virtualFactoryEntrypoint,
        canTransformFactoryModule: false,
        canImportFactoryModule: false,
        aliasImportSpecifiers,
        resolvedAliasSpecifiers: Array.from(resolvedAliasSpecifiers).sort(),
        unresolvedAliasSpecifiers: Array.from(unresolvedAliasSpecifiers).sort(),
        externalDependencySpecifiers: Array.from(externalDependencySpecifiers).sort(),
        externalDependencyStatuses: [],
        missingExternalDependencySpecifiers: [],
        remainingImportMetaEnvKeys: [],
        exportedFactorySymbols: [],
        diagnostics: [error instanceof Error ? error.message : String(error)]
      };
    }
  }
}

export function createHeadlessDesktopFactoryVirtualSource(): string {
  return `
    import * as fs from "node:fs";
    import * as path from "node:path";
    import { STATIC_CONFIG } from "~/common/config";
    import { ZlibCompressor } from "~/common/node/compressor";
    import { SqliteDatabaseBackend } from "~/common/node/db/sqlite";
    import { FileSystemFileStorage } from "~/common/node/file-storage/system-file-storage";
    import { TempFileSystemFileStorage } from "~/common/node/file-storage/temp-system-file-storage";
    import { directoryModeInternalObjectIfPosix } from "~/common/node/fs";
    import { FileSystemKeyStorage } from "~/common/node/key-storage";
    import { getIsAnyKeyStorageFilePresent, getKeyStoragePath } from "~/common/node/key-storage/helpers";
    import { assert } from "~/common/utils/assert";

    function resolveProfilePath(appPath, oldProfilePath, loadFromOldProfile, factoryName) {
      const profilePath = loadFromOldProfile === true ? oldProfilePath : appPath;
      assert(profilePath !== undefined, \`Cannot create \${factoryName} from an undefined profile path\`);
      return profilePath;
    }

    export function ${factoryExportName}(options) {
      const { appPath, oldProfilePath, hasIdentity, loggerFactory } = options;
      return {
        hasIdentity: hasIdentity ?? (() => getIsAnyKeyStorageFilePresent(appPath)),
        logging: loggerFactory,
        keyStorage: (services, log, loadFromOldProfile) => {
          const profilePath = resolveProfilePath(appPath, oldProfilePath, loadFromOldProfile, "key storage");
          const keyStoragePath = getKeyStoragePath(profilePath);
          fs.mkdirSync(path.dirname(keyStoragePath), {
            recursive: true,
            ...directoryModeInternalObjectIfPosix(),
          });
          return new FileSystemKeyStorage(services, log, profilePath);
        },
        fileStorage: (services, log, loadFromOldProfile) => {
          const profilePath = resolveProfilePath(appPath, oldProfilePath, loadFromOldProfile, "file storage");
          const fileStoragePath = path.join(profilePath, ...STATIC_CONFIG.FILE_STORAGE_PATH);
          fs.mkdirSync(fileStoragePath, {
            recursive: true,
            ...directoryModeInternalObjectIfPosix(),
          });
          return new FileSystemFileStorage(services, log, fileStoragePath);
        },
        tempFileStorage: (log) => {
          const tempFileStoragePath = path.join(appPath, "temp");
          fs.mkdirSync(tempFileStoragePath, {
            recursive: true,
            ...directoryModeInternalObjectIfPosix(),
          });
          return new TempFileSystemFileStorage(log, tempFileStoragePath);
        },
        compressor: () => new ZlibCompressor(),
        db: (services, log, migrationSupplementaryInformation, key, shouldExist, loadFromOldProfile) => {
          const { config } = services;
          let databasePath;
          if (config.DATABASE_PATH === ":memory:") {
            log.info("Using in-memory database");
            databasePath = ":memory:";
          } else {
            const profilePath = resolveProfilePath(appPath, oldProfilePath, loadFromOldProfile, "database");
            databasePath = path.join(profilePath, ...config.DATABASE_PATH);
            if (!shouldExist) {
              fs.rmSync(databasePath, { force: true });
            }
          }
          const backend = SqliteDatabaseBackend.create(log, migrationSupplementaryInformation, databasePath, key);
          backend.runMigrations();
          backend.checkIntegrity();
          return backend;
        },
      };
    }
  `;
}

function createVirtualFactoryModulePlugin(source: string): Plugin {
  return {
    name: "headless-factory-virtual-module",
    setup(buildContext) {
      buildContext.onResolve({ filter: new RegExp(`^${escapeRegExp(virtualFactoryEntrypoint)}$`) }, () => ({
        path: virtualFactoryEntrypoint,
        namespace: "headless-factory"
      }));
      buildContext.onLoad({ filter: /.*/, namespace: "headless-factory" }, () => ({
        contents: source,
        loader: "ts",
        resolveDir: process.cwd()
      }));
    }
  };
}

function createAliasBundlingPlugin(
  aliases: readonly DesktopAliasMapping[],
  resolvedAliasSpecifiers: Set<string>,
  unresolvedAliasSpecifiers: Set<string>
): Plugin {
  return {
    name: "desktop-backend-alias-bundler",
    setup(buildContext) {
      buildContext.onResolve({ filter: /^~\// }, async (args) => {
        const resolvedPath = await resolveDesktopAliasImport(args.path, aliases);
        if (resolvedPath === undefined) {
          unresolvedAliasSpecifiers.add(args.path);
          return { path: args.path, external: true };
        }

        resolvedAliasSpecifiers.add(args.path);
        return { path: resolvedPath };
      });
    }
  };
}

export function createHeadlessExternalDependencyRecorderPlugin(
  externalDependencySpecifiers: Set<string>,
  upstreamRoot: string
): Plugin {
  const requireFromUpstream = createRequire(pathToFileURL(path.join(getDesktopAppRoot(upstreamRoot), "package.json")));
  const bundledWorkspacePackages = readBundledUpstreamWorkspacePackageNames(upstreamRoot);

  return {
    name: "headless-factory-external-dependencies",
    setup(buildContext) {
      buildContext.onResolve({ filter: /.*/ }, (args) => {
        const markExternal = (externalPath: string): { readonly path: string; readonly external: true } => {
          externalDependencySpecifiers.add(args.path);
          return { path: externalPath, external: true };
        };

        if (args.path.startsWith(".") || path.isAbsolute(args.path) || args.path.startsWith("~/")) {
          return undefined;
        }

        if (nodeBuiltinSpecifiers.has(args.path)) {
          return { path: args.path, external: true };
        }

        const packageName = parsePackageName(args.path);

        // Upstream workspace packages (`@threema/protocol`, `@threema/crypto`, ...) export
        // TypeScript sources that Node cannot import directly, so they are bundled from source.
        // `@threema/ts-utils` only exports its `tsc` build output (`build/*.js`); map its subpath
        // imports to `src/<subpath>.ts` so no separate ts-utils build step is needed.
        if (bundledWorkspacePackages.has(packageName)) {
          if (packageName === upstreamTsUtilsPackageName) {
            const sourcePath = resolveUpstreamTsUtilsSource(upstreamRoot, args.path);
            if (sourcePath === undefined) {
              throw new Error(`Cannot resolve ${args.path} to a @threema/ts-utils source file.`);
            }
            return { path: sourcePath };
          }
          return undefined;
        }
        const resolvedPath = tryRequireResolve(requireFromUpstream, args.path);
        const runtimeKind = classifyDependencyRuntimeKind(packageName);

        if (
          runtimeKind === "javascript" &&
          (shouldBundleJavascriptDependency(args.path, packageName, resolvedPath) ||
            (resolvedPath === undefined && isResolvingFromNodeModules(args.resolveDir)))
        ) {
          return undefined;
        }
        if (runtimeKind === "javascript" && !packageExistsInResolutionContext(requireFromUpstream, packageName)) {
          return markExternal(args.path);
        }
        if (
          runtimeKind === "javascript" &&
          args.path === packageName &&
          packageUsesEsmImportResolution(requireFromUpstream, packageName)
        ) {
          return markExternal(args.path);
        }
        if (resolvedPath !== undefined) {
          return markExternal(resolvedPath);
        }

        return markExternal(args.path);
      });
    }
  };
}

const upstreamTsUtilsPackageName = "@threema/ts-utils";

/** Workspace packages that must stay external (built artifacts loaded at runtime). */
const externalUpstreamWorkspacePackages = new Set(["@threema/libthreema-wasm"]);

/**
 * Names of the upstream `packages/*` workspace packages that are bundled from source. Everything
 * except the WASM package (whose build output is loaded at runtime) is bundled.
 */
export function readBundledUpstreamWorkspacePackageNames(upstreamRoot: string): ReadonlySet<string> {
  const packagesRoot = path.join(upstreamRoot, "packages");
  const names = new Set<string>();
  let entries;
  try {
    entries = readdirSync(packagesRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return names;
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const packageJsonPath = path.join(packagesRoot, entry.name, "package.json");
    if (!existsSync(packageJsonPath)) {
      continue;
    }
    const packageName = asRecord(JSON.parse(readFileSync(packageJsonPath, "utf8"))).name;
    if (typeof packageName === "string" && !externalUpstreamWorkspacePackages.has(packageName)) {
      names.add(packageName);
    }
  }

  return names;
}

/** Resolves `@threema/ts-utils/<subpath>` to `packages/ts-utils/src/<subpath>.ts` (or `index.ts`). */
export function resolveUpstreamTsUtilsSource(upstreamRoot: string, specifier: string): string | undefined {
  const subpath = specifier.slice(upstreamTsUtilsPackageName.length + 1).replace(/\.js$/, "");
  if (subpath.length === 0 || subpath.split("/").includes("..")) {
    return undefined;
  }
  const sourceRoot = path.join(upstreamRoot, "packages", "ts-utils", "src");
  return [path.join(sourceRoot, `${subpath}.ts`), path.join(sourceRoot, subpath, "index.ts")].find((candidate) =>
    existsSync(candidate)
  );
}

function shouldBundleJavascriptDependency(
  specifier: string,
  packageName: string,
  resolvedPath: string | undefined
): boolean {
  return (
    resolvedPath?.endsWith(".json") === true ||
    packageName === "protobufjs" ||
    packageName === "tweetnacl" ||
    specifier.startsWith("@protobufjs/")
  );
}

function isResolvingFromNodeModules(resolveDir: string): boolean {
  return resolveDir.split(path.sep).includes("node_modules");
}

export function extractAliasImportSpecifiers(source: string): readonly string[] {
  const specifiers = new Set<string>();
  const pattern = /(?:from\s+|import\s*\(\s*)["'](~\/[^"']+)["']/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(source)) !== null) {
    const specifier = match[1];
    if (specifier !== undefined) {
      specifiers.add(specifier);
    }
  }

  return Array.from(specifiers).sort();
}

async function resolveDesktopAliasImport(
  specifier: string,
  aliases: readonly DesktopAliasMapping[]
): Promise<string | undefined> {
  const alias = aliases.find((mapping) => specifier === mapping.find || specifier.startsWith(`${mapping.find}/`));
  if (alias === undefined) {
    return undefined;
  }

  const suffix = specifier.slice(alias.find.length).replace(/^\//, "");
  const basePath = suffix.length === 0 ? alias.replacement : path.join(alias.replacement, suffix);
  const extensionAliasCandidates = createExtensionAliasCandidates(basePath);
  const candidates = [
    basePath,
    ...extensionAliasCandidates,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    path.join(basePath, "index.js"),
    path.join(basePath, "index.mjs")
  ];

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function createExtensionAliasCandidates(basePath: string): readonly string[] {
  const extension = path.extname(basePath);
  if (extension !== ".js" && extension !== ".mjs") {
    return [];
  }

  return [`${basePath.slice(0, -extension.length)}.ts`, `${basePath.slice(0, -extension.length)}.tsx`];
}

interface UpstreamDependencyContext {
  readonly desktopDependencies: ReadonlyMap<string, UpstreamDependencyDeclaration>;
  readonly catalogVersions: ReadonlyMap<string, string>;
  readonly workspacePackages: ReadonlyMap<string, string>;
  readonly allowedBuildDependencies: ReadonlySet<string>;
  readonly electronExternalDependencies: ReadonlySet<string>;
}

interface UpstreamDependencyDeclaration {
  readonly section: string;
  readonly range: string;
}

async function inspectExternalDependencyStatuses(
  specifiers: readonly string[],
  upstreamRoot: string
): Promise<readonly HeadlessBackendExternalDependencyStatus[]> {
  const requireFromBridge = createRequire(import.meta.url);
  const requireFromUpstream = createRequire(pathToFileURL(path.join(getDesktopAppRoot(upstreamRoot), "package.json")));
  const upstreamContext = await loadUpstreamDependencyContext(upstreamRoot);

  return specifiers.map((specifier) => {
    const packageName = parsePackageName(specifier);
    const resolvedFrom: ("bridge" | "upstream")[] = [];
    try {
      resolveRuntimeDependency(requireFromBridge, specifier, packageName);
      resolvedFrom.push("bridge");
    } catch (bridgeError) {
      if (!isModuleNotFoundError(bridgeError)) {
        throw bridgeError;
      }
    }

    try {
      resolveRuntimeDependency(requireFromUpstream, specifier, packageName);
      resolvedFrom.push("upstream");
    } catch (upstreamError) {
      if (!isModuleNotFoundError(upstreamError)) {
        throw upstreamError;
      }
    }

    const upstreamDependency = upstreamContext.desktopDependencies.get(packageName);
    const upstreamCatalogVersion =
      upstreamDependency?.range === "catalog:" ? upstreamContext.catalogVersions.get(packageName) : undefined;
    const upstreamWorkspacePackagePath = upstreamContext.workspacePackages.get(packageName);
    const runtimeKind = classifyDependencyRuntimeKind(packageName);
    const buildSensitive =
      runtimeKind !== "javascript" ||
      upstreamContext.allowedBuildDependencies.has(packageName) ||
      upstreamContext.electronExternalDependencies.has(packageName);
    const notes = createDependencyNotes({
      buildSensitive,
      packageName,
      resolved: resolvedFrom.length > 0,
      runtimeKind,
      upstreamCatalogVersion,
      upstreamDependency,
      upstreamWorkspacePackagePath
    });

    return {
      specifier,
      packageName,
      resolved: resolvedFrom.length > 0,
      resolvedFrom,
      upstreamDependencySection: upstreamDependency?.section,
      upstreamDependencyRange: upstreamDependency?.range,
      upstreamCatalogVersion,
      upstreamWorkspacePackagePath,
      runtimeKind,
      buildSensitive,
      notes
    };
  });
}

async function loadUpstreamDependencyContext(upstreamRoot: string): Promise<UpstreamDependencyContext> {
  const workspaceConfig = await readOptionalYamlRecord(path.join(upstreamRoot, "pnpm-workspace.yaml"));
  const desktopPackageJson = await readOptionalJsonRecord(path.join(upstreamRoot, "apps", "desktop", "package.json"));

  return {
    desktopDependencies: readDependencyDeclarations(desktopPackageJson),
    catalogVersions: readStringMap(asRecord(workspaceConfig.catalog)),
    workspacePackages: await readWorkspacePackages(upstreamRoot),
    allowedBuildDependencies: new Set(readAllowedBuildDependencies(workspaceConfig)),
    electronExternalDependencies: new Set(readStringArray(asRecord(desktopPackageJson.electron).external))
  };
}

function readDependencyDeclarations(
  packageJson: Record<string, unknown>
): ReadonlyMap<string, UpstreamDependencyDeclaration> {
  const declarations = new Map<string, UpstreamDependencyDeclaration>();
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

  for (const section of sections) {
    const dependencyMap = readStringMap(asRecord(packageJson[section]));
    for (const [packageName, range] of dependencyMap) {
      if (!declarations.has(packageName)) {
        declarations.set(packageName, { section, range });
      }
    }
  }

  return declarations;
}

async function readWorkspacePackages(upstreamRoot: string): Promise<ReadonlyMap<string, string>> {
  const packagesRoot = path.join(upstreamRoot, "packages");
  const packageMap = new Map<string, string>();

  let entries;
  try {
    entries = await readdir(packagesRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return packageMap;
    }
    throw error;
  }

  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const packagePath = path.join(packagesRoot, entry.name);
        const packageJson = await readOptionalJsonRecord(path.join(packagePath, "package.json"));
        const packageName = typeof packageJson.name === "string" ? packageJson.name : undefined;
        if (packageName !== undefined) {
          packageMap.set(packageName, packagePath);
        }
      })
  );

  return packageMap;
}

function createDependencyNotes(options: {
  readonly buildSensitive: boolean;
  readonly packageName: string;
  readonly resolved: boolean;
  readonly runtimeKind: HeadlessBackendExternalDependencyRuntimeKind;
  readonly upstreamCatalogVersion?: string;
  readonly upstreamDependency?: UpstreamDependencyDeclaration;
  readonly upstreamWorkspacePackagePath?: string;
}): readonly string[] {
  const notes: string[] = [];

  if (!options.resolved) {
    notes.push("Not resolvable from the bridge or vendored upstream node_modules.");
  }
  if (options.upstreamDependency === undefined) {
    notes.push("Not declared in the upstream Desktop package manifest.");
  } else if (options.upstreamDependency.range === "catalog:") {
    notes.push(
      options.upstreamCatalogVersion === undefined
        ? "Declared through the upstream pnpm catalog, but the catalog version was not found."
        : `Declared through the upstream pnpm catalog as ${options.upstreamCatalogVersion}.`
    );
  }
  if (options.upstreamWorkspacePackagePath !== undefined) {
    notes.push(`Workspace package at ${options.upstreamWorkspacePackagePath}.`);
  }
  if (options.runtimeKind === "node-native") {
    notes.push("Requires a Node native build artifact in Threema Desktop packaging.");
  } else if (options.runtimeKind === "wasm") {
    notes.push("Requires the upstream WASM package build output.");
  }
  if (options.buildSensitive) {
    notes.push("Treat as build-sensitive; do not add blindly to the bridge package.");
  }

  return notes;
}

function classifyDependencyRuntimeKind(packageName: string): HeadlessBackendExternalDependencyRuntimeKind {
  if (packageName === "argon2" || packageName === "better-sqlcipher") {
    return "node-native";
  }
  if (packageName === "@threema/libthreema-wasm") {
    return "wasm";
  }
  return "javascript";
}

function parsePackageName(specifier: string): string {
  const segments = specifier.split("/");
  if (specifier.startsWith("@")) {
    return segments.slice(0, 2).join("/");
  }
  return segments[0] ?? specifier;
}

function resolveRuntimeDependency(requireFromContext: NodeJS.Require, specifier: string, packageName: string): void {
  try {
    requireFromContext.resolve(specifier);
  } catch (error) {
    if (isPackagePathNotExportedError(error) && packageExistsInResolutionContext(requireFromContext, packageName)) {
      return;
    }
    throw error;
  }
}

function tryRequireResolve(requireFromContext: NodeJS.Require, specifier: string): string | undefined {
  try {
    return requireFromContext.resolve(specifier);
  } catch (error) {
    if (isModuleNotFoundError(error) || isPackagePathNotExportedError(error)) {
      return undefined;
    }
    throw error;
  }
}

function packageExistsInResolutionContext(requireFromContext: NodeJS.Require, packageName: string): boolean {
  return (requireFromContext.resolve.paths(packageName) ?? []).some((nodeModulesPath) =>
    existsSync(path.join(nodeModulesPath, packageName, "package.json"))
  );
}

function packageUsesEsmImportResolution(requireFromContext: NodeJS.Require, packageName: string): boolean {
  const packageJsonPath = findPackageJsonInResolutionContext(requireFromContext, packageName);
  if (packageJsonPath === undefined) {
    return false;
  }

  const packageJson = asRecord(JSON.parse(readFileSync(packageJsonPath, "utf8")));
  const exports = packageJson.exports;
  return (
    packageJson.type === "module" || typeof packageJson.module === "string" || exportMapContainsImportCondition(exports)
  );
}

function findPackageJsonInResolutionContext(
  requireFromContext: NodeJS.Require,
  packageName: string
): string | undefined {
  return (requireFromContext.resolve.paths(packageName) ?? [])
    .map((nodeModulesPath) => path.join(nodeModulesPath, packageName, "package.json"))
    .find((packageJsonPath) => existsSync(packageJsonPath));
}

function exportMapContainsImportCondition(exports: unknown): boolean {
  if (exports === null || exports === undefined) {
    return false;
  }
  if (typeof exports === "string") {
    return false;
  }
  if (Array.isArray(exports)) {
    return exports.some((item) => exportMapContainsImportCondition(item));
  }
  if (typeof exports !== "object") {
    return false;
  }

  return Object.entries(exports).some(([key, value]) => key === "import" || exportMapContainsImportCondition(value));
}

function isPackagePathNotExportedError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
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

function readStringMap(value: Record<string, unknown>): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const [key, nestedValue] of Object.entries(value)) {
    if (typeof nestedValue === "string") {
      map.set(key, nestedValue);
    }
  }
  return map;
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

async function tryImportFactoryModule(
  outputText: string,
  upstreamRoot: string
): Promise<{
  readonly canImport: boolean;
  readonly exportedSymbols: readonly string[];
  readonly diagnostics: readonly string[];
}> {
  let probeDir: string | undefined;
  try {
    probeDir = await mkdtemp(path.join(getDesktopAppRoot(upstreamRoot), ".matrix-threema-bridge-factory-probe-"));
    const probeFile = path.join(probeDir, "factory-module.mjs");
    await writeFile(probeFile, outputText, "utf8");
    const importedModule = (await import(pathToFileURL(probeFile).href)) as Record<string, unknown>;
    const exportedSymbols = Object.keys(importedModule).sort();
    return {
      canImport: typeof importedModule[factoryExportName] === "function",
      exportedSymbols,
      diagnostics:
        typeof importedModule[factoryExportName] === "function"
          ? []
          : [`Factory module did not export ${factoryExportName}.`]
    };
  } catch (error) {
    return {
      canImport: false,
      exportedSymbols: [],
      diagnostics: [error instanceof Error ? error.message : String(error)]
    };
  } finally {
    if (probeDir !== undefined) {
      await rm(probeDir, { recursive: true, force: true });
    }
  }
}

function getDesktopAppRoot(upstreamRoot: string): string {
  return path.join(upstreamRoot, "apps", "desktop");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

function isModuleNotFoundError(error: unknown): boolean {
  return (
    (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND" ||
    (error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND"
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

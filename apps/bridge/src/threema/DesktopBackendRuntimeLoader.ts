import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { build, type Plugin } from "esbuild";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys,
  type DesktopAliasMapping,
  type DesktopBackendBuildWiring
} from "./DesktopBackendBuildWiring.js";

export interface DesktopBackendRuntimeLoaderOptions {
  readonly upstreamRoot: string;
  readonly entrypoint?: string;
  readonly buildWiring?: DesktopBackendBuildWiring;
}

export interface DesktopBackendRuntimeLoaderProbeReport {
  readonly entrypoint: string;
  readonly entrypointExists: boolean;
  readonly canTransformEntrypoint: boolean;
  readonly aliasImportSpecifiers: readonly string[];
  readonly resolvedAliasSpecifiers: readonly string[];
  readonly unresolvedAliasSpecifiers: readonly string[];
  readonly remainingImportMetaEnvKeys: readonly string[];
  readonly diagnostics: readonly string[];
}

const defaultWorkerEntrypoint = path.join(
  "apps",
  "desktop",
  "src",
  "worker",
  "backend",
  "backend-worker.ts"
);

export class DesktopBackendRuntimeLoader {
  readonly #upstreamRoot: string;
  readonly #entrypoint: string;
  readonly #buildWiring: DesktopBackendBuildWiring;

  public constructor(options: DesktopBackendRuntimeLoaderOptions) {
    this.#upstreamRoot = options.upstreamRoot;
    this.#entrypoint = options.entrypoint ?? path.join(options.upstreamRoot, defaultWorkerEntrypoint);
    this.#buildWiring = options.buildWiring ?? createDesktopBackendBuildWiring(options.upstreamRoot);
  }

  public async probe(): Promise<DesktopBackendRuntimeLoaderProbeReport> {
    if (!(await fileExists(this.#entrypoint))) {
      return {
        entrypoint: this.#entrypoint,
        entrypointExists: false,
        canTransformEntrypoint: false,
        aliasImportSpecifiers: [],
        resolvedAliasSpecifiers: [],
        unresolvedAliasSpecifiers: [],
        remainingImportMetaEnvKeys: [],
        diagnostics: [`Runtime loader entrypoint does not exist: ${this.#entrypoint}`]
      };
    }

    const source = await readFile(this.#entrypoint, "utf8");
    const aliasImportSpecifiers = extractAliasImportSpecifiers(source);
    const resolvedAliasSpecifiers = new Set<string>();
    const unresolvedAliasSpecifiers = new Set<string>();

    try {
      const result = await build({
        absWorkingDir: this.#upstreamRoot,
        banner: { js: "const __headlessImportMetaGlob = () => ({});" },
        bundle: true,
        define: this.#buildWiring.define,
        entryPoints: [this.#entrypoint],
        format: "esm",
        logLevel: "silent",
        platform: "neutral",
        plugins: [
          createAliasExternalizationPlugin(
            this.#buildWiring.aliases,
            resolvedAliasSpecifiers,
            unresolvedAliasSpecifiers
          ),
          externalizeNonRelativeImportsPlugin
        ],
        sourcemap: false,
        treeShaking: false,
        write: false
      });

      const outputText = result.outputFiles.map((outputFile) => outputFile.text).join("\n");
      const remainingImportMetaEnvKeys = extractImportMetaEnvKeys(outputText);
      const unresolvedAliases = Array.from(unresolvedAliasSpecifiers).sort();

      return {
        entrypoint: this.#entrypoint,
        entrypointExists: true,
        canTransformEntrypoint: unresolvedAliases.length === 0 && remainingImportMetaEnvKeys.length === 0,
        aliasImportSpecifiers,
        resolvedAliasSpecifiers: Array.from(resolvedAliasSpecifiers).sort(),
        unresolvedAliasSpecifiers: unresolvedAliases,
        remainingImportMetaEnvKeys,
        diagnostics: []
      };
    } catch (error) {
      return {
        entrypoint: this.#entrypoint,
        entrypointExists: true,
        canTransformEntrypoint: false,
        aliasImportSpecifiers,
        resolvedAliasSpecifiers: Array.from(resolvedAliasSpecifiers).sort(),
        unresolvedAliasSpecifiers: Array.from(unresolvedAliasSpecifiers).sort(),
        remainingImportMetaEnvKeys: [],
        diagnostics: [error instanceof Error ? error.message : String(error)]
      };
    }
  }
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

function createAliasExternalizationPlugin(
  aliases: readonly DesktopAliasMapping[],
  resolvedAliasSpecifiers: Set<string>,
  unresolvedAliasSpecifiers: Set<string>
): Plugin {
  return {
    name: "desktop-backend-alias-externalizer",
    setup(buildContext) {
      buildContext.onResolve({ filter: /^~\// }, async (args) => {
        const resolvedPath = await resolveDesktopAliasImport(args.path, aliases);
        if (resolvedPath === undefined) {
          unresolvedAliasSpecifiers.add(args.path);
          return { path: args.path, external: true };
        }

        resolvedAliasSpecifiers.add(args.path);
        return { path: resolvedPath, external: true };
      });
    }
  };
}

const externalizeNonRelativeImportsPlugin: Plugin = {
  name: "desktop-backend-external-dependencies",
  setup(buildContext) {
    buildContext.onResolve({ filter: /.*/ }, (args) => {
      if (args.path.startsWith(".") || path.isAbsolute(args.path) || args.path.startsWith("~/")) {
        return undefined;
      }

      return { path: args.path, external: true };
    });
  }
};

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

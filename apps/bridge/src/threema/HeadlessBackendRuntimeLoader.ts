import { mkdir, mkdtemp, rename, rm, writeFile, stat } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import type { Logger } from "pino";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys,
  type DesktopAliasMapping,
  type DesktopBackendBuildWiring
} from "./DesktopBackendBuildWiring.js";
import {
  createHeadlessDesktopFactoryVirtualSource,
  createHeadlessExternalDependencyRecorderPlugin,
  factoryExportName
} from "./HeadlessBackendFactoryRuntimeLoader.js";
import type { BackendLoadInput, BackendPairInput } from "./HeadlessThreemaBackendHost.js";
import type { BackfillMessage, LoadedThreemaIdentity, PairingResult, PairingState } from "./ThreemaBridgeClient.js";
import { createPairingQrCode } from "./pairingQrCode.js";
import { rendezvousEmojisForBytes } from "./rendezvousEmoji.js";

export interface HeadlessBackendRuntimeLoaderOptions {
  readonly upstreamRoot: string;
  readonly buildWiring?: DesktopBackendBuildWiring;
  readonly logger?: Logger;
  /**
   * Path to a prebuilt runtime `.mjs` (see `buildRuntimeArtifact`). When set and the file
   * exists, the loader imports it directly instead of re-bundling the vendor source per call.
   * Falls back to an in-place build when unset or missing, so it is purely an optimization.
   */
  readonly prebuiltArtifactPath?: string;
}

/** Stable subdirectory (under the Desktop app root) for the prebuilt runtime artifact. */
const prebuiltRuntimeDirName = ".matrix-threema-bridge-runtime-prebuilt";
const prebuiltRuntimeFileName = "headless-backend-runtime.mjs";

type RuntimeLogLevel = "trace" | "debug" | "info" | "warn" | "error";

/** The virtual runtime entry functions accept a single options object and return a Promise. */
type RuntimeEntryFunction = (options: Record<string, unknown>) => Promise<unknown>;

const runtimeEntrypoint = "headless-backend-runtime";
const runtimeExportName = "loadExistingIdentityWithHeadlessBackend";
const pairingRuntimeExportName = "startPairingWithHeadlessBackend";

export class HeadlessBackendRuntimeLoader {
  readonly #upstreamRoot: string;
  readonly #buildWiring: DesktopBackendBuildWiring;
  readonly #logger: Logger | undefined;
  readonly #prebuiltArtifactPath: string | undefined;

  public constructor(options: HeadlessBackendRuntimeLoaderOptions) {
    this.#upstreamRoot = options.upstreamRoot;
    this.#buildWiring = options.buildWiring ?? createDesktopBackendBuildWiring(options.upstreamRoot);
    this.#logger = options.logger;
    this.#prebuiltArtifactPath = options.prebuiltArtifactPath;
  }

  /**
   * Builds an `onLog` sink for the in-runtime `hlog()` helper from the injected Pino logger.
   * Returns `undefined` when no logger was injected so the runtime keeps using `console.*`
   * (existing tests/standalone behavior is unchanged).
   */
  #createRuntimeLogSink(): ((level: RuntimeLogLevel, args: readonly unknown[]) => void) | undefined {
    const runtimeLog = this.#logger?.child({ component: "threema-runtime" });
    if (runtimeLog === undefined) {
      return undefined;
    }
    const levelMap: Record<RuntimeLogLevel, "debug" | "info" | "warn" | "error"> = {
      trace: "debug",
      debug: "debug",
      info: "info",
      warn: "warn",
      error: "error"
    };
    return (level, args) => {
      const mapped = levelMap[level] ?? "info";
      // All runtime/vendor logging funnels through here, so this is the single point
      // where we strip sensitive identifiers that Pino's path-based `redact` cannot
      // reach because they are embedded in free-text messages (SEC-05).
      const maskedArgs = args.map((arg) => (typeof arg === "string" ? maskRuntimeLogSecrets(arg) : arg));
      const message = maskedArgs.map((arg) => (typeof arg === "string" ? arg : safeStringify(arg))).join(" ");
      runtimeLog[mapped]({ args: maskedArgs }, maskRuntimeLogSecrets(message));
    };
  }

  public async loadExistingIdentity(input: BackendLoadInput): Promise<LoadedThreemaIdentity> {
    const runtime = await this.#importRuntime();
    const loadExistingIdentity = runtime[runtimeExportName] as RuntimeEntryFunction | undefined;
    if (typeof loadExistingIdentity !== "function") {
      throw new Error(`Headless backend runtime did not export ${runtimeExportName}.`);
    }

    const onLog = this.#createRuntimeLogSink();
    const result = (await loadExistingIdentity({
      keyStoragePassword: input.keyStoragePassword,
      profileDir: input.profileDir,
      onIncomingMessage: input.onIncomingMessage,
      onIncomingReaction: input.onIncomingReaction,
      onIncomingReadReceipt: input.onIncomingReadReceipt,
      onConnectionError: input.onConnectionError,
      ...(onLog ? { onLog } : {})
    })) as {
      sendTextMessage?: (identity: string, text: string) => Promise<{ messageId: string }>;
      sendMediaMessage?: (
        identity: string,
        media: {
          readonly type: "image" | "video" | "audio" | "file";
          readonly mimeType: string;
          readonly fileName?: string;
          readonly caption?: string;
          readonly bytes: Buffer;
        }
      ) => Promise<{ messageId: string }>;
      sendGroupTextMessage?: (conversationTag: string, text: string) => Promise<{ messageId: string }>;
      sendGroupMediaMessage?: (
        conversationTag: string,
        media: {
          readonly type: "image" | "video" | "audio" | "file";
          readonly mimeType: string;
          readonly fileName?: string;
          readonly caption?: string;
          readonly bytes: Buffer;
        }
      ) => Promise<{ messageId: string }>;
      sendReaction?: (
        conversationTag: string,
        targetMessageId: string,
        emoji: string,
        action: "apply" | "withdraw"
      ) => Promise<void>;
      markConversationRead?: (conversationTag: string) => Promise<void>;
      backfillMessagesSince?: (sinceMs: number, maxMessages?: number) => Promise<readonly unknown[]>;
      disconnect?: () => Promise<void>;
    };

    return {
      profileDir: input.profileDir,
      disconnect: result.disconnect,
      sendTextMessage: result.sendTextMessage,
      sendMediaMessage: result.sendMediaMessage,
      sendGroupTextMessage: result.sendGroupTextMessage,
      sendGroupMediaMessage: result.sendGroupMediaMessage,
      sendReaction: result.sendReaction,
      markConversationRead: result.markConversationRead,
      backfillMessagesSince: result.backfillMessagesSince
        ? async (sinceMs: number, maxMessages?: number) =>
            (await result.backfillMessagesSince!(sinceMs, maxMessages)) as readonly BackfillMessage[]
        : undefined
    };
  }

  public async startPairing(input: BackendPairInput): Promise<PairingResult> {
    const runtime = await this.#importRuntime();
    const startPairing = runtime[pairingRuntimeExportName] as RuntimeEntryFunction | undefined;
    if (typeof startPairing !== "function") {
      throw new Error(`Headless backend runtime did not export ${pairingRuntimeExportName}.`);
    }

    const states: PairingState[] = [];
    const onLog = this.#createRuntimeLogSink();
    await startPairing({
      keyStoragePassword: input.keyStoragePassword,
      onPairingState: async (state: unknown) => {
        const normalizedState = await normalizePairingState(state);
        states.push(normalizedState);
        await input.onPairingState?.(normalizedState);
      },
      profileDir: input.profileDir,
      ...(onLog ? { onLog } : {})
    });
    return { profileDir: input.profileDir, states };
  }

  /**
   * Build the runtime bundle once to a stable artifact path (under the Desktop app root, where
   * the runtime must live for Node module resolution). Children then import this prebuilt file
   * instead of each re-bundling the vendor source. Returns the artifact path. Writes atomically.
   */
  public async buildRuntimeArtifact(targetPath?: string): Promise<string> {
    const artifactPath = targetPath ?? defaultPrebuiltArtifactPath(this.#upstreamRoot);
    const outputText = await this.#buildRuntimeText();
    await mkdir(path.dirname(artifactPath), { recursive: true });
    const tempPath = `${artifactPath}.tmp-${process.pid}`;
    await writeFile(tempPath, outputText, "utf8");
    await rename(tempPath, artifactPath);
    return artifactPath;
  }

  async #importRuntime(): Promise<Record<string, unknown>> {
    // Fast path: import a prebuilt artifact if one was provided and exists.
    if (this.#prebuiltArtifactPath !== undefined && (await pathExists(this.#prebuiltArtifactPath))) {
      return (await import(pathToFileURL(this.#prebuiltArtifactPath).href)) as Record<string, unknown>;
    }

    const outputText = await this.#buildRuntimeText();
    let probeDir: string | undefined;
    try {
      probeDir = await mkdtemp(path.join(getDesktopAppRoot(this.#upstreamRoot), ".matrix-threema-bridge-runtime-"));
      const runtimeFile = path.join(probeDir, "headless-backend-runtime.mjs");
      await writeFile(runtimeFile, outputText, "utf8");
      return (await import(pathToFileURL(runtimeFile).href)) as Record<string, unknown>;
    } finally {
      if (probeDir !== undefined) {
        await rm(probeDir, { recursive: true, force: true });
      }
    }
  }

  /** Bundle the headless runtime to ESM text via esbuild (no IO beyond reading the vendor source). */
  async #buildRuntimeText(): Promise<string> {
    const resolvedAliasSpecifiers = new Set<string>();
    const unresolvedAliasSpecifiers = new Set<string>();
    const externalDependencySpecifiers = new Set<string>();
    const migrationGlobJs = buildMigrationGlobFunction(this.#upstreamRoot);
    const navigatorShim = `if (typeof self === "undefined") { globalThis.self = globalThis; } if (!self.navigator) { self.navigator = { userAgent: "ThreemaBridge/1.0", onLine: true, language: "en" }; } else if (self.navigator.onLine === undefined) { Object.defineProperty(self.navigator, "onLine", { get() { return true; } }); }`;
    const result = await build({
      absWorkingDir: this.#upstreamRoot,
      banner: {
        js: `import { createRequire as __headlessCreateRequire } from "node:module"; const require = __headlessCreateRequire(import.meta.url); ${navigatorShim}; ${migrationGlobJs}`
      },
      bundle: true,
      define: this.#buildWiring.define,
      entryPoints: [runtimeEntrypoint],
      format: "esm",
      logLevel: "silent",
      platform: "node",
      plugins: [
        createVirtualRuntimeModulePlugin(createVirtualRuntimeSource()),
        createAliasBundlingPlugin(this.#buildWiring.aliases, resolvedAliasSpecifiers, unresolvedAliasSpecifiers),
        createHeadlessExternalDependencyRecorderPlugin(externalDependencySpecifiers, this.#upstreamRoot)
      ],
      sourcemap: false,
      treeShaking: true,
      write: false
    });
    const outputText = result.outputFiles.map((outputFile) => outputFile.text).join("\n");
    const remainingImportMetaEnvKeys = extractImportMetaEnvKeys(outputText);
    if (unresolvedAliasSpecifiers.size > 0) {
      throw new Error(`Unresolved Desktop aliases: ${Array.from(unresolvedAliasSpecifiers).sort().join(", ")}`);
    }
    if (remainingImportMetaEnvKeys.length > 0) {
      throw new Error(`Unresolved import.meta.env keys: ${remainingImportMetaEnvKeys.join(", ")}`);
    }

    return outputText;
  }
}

/** Stable path for the prebuilt runtime artifact (under the Desktop app root). */
export function defaultPrebuiltArtifactPath(upstreamRoot: string): string {
  return path.join(getDesktopAppRoot(upstreamRoot), prebuiltRuntimeDirName, prebuiltRuntimeFileName);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function normalizePairingState(state: unknown): Promise<PairingState> {
  if (!isPairingStateRecord(state)) {
    throw new Error("Received invalid pairing state from headless backend runtime.");
  }

  if (state.state === "waiting-for-handshake") {
    if (!("joinUri" in state) || typeof state.joinUri !== "string") {
      throw new Error("Received waiting-for-handshake pairing state without join URI.");
    }
    return {
      state: "waiting-for-handshake",
      joinUri: state.joinUri,
      qrCode: await createPairingQrCode(state.joinUri)
    };
  }

  if (state.state === "nominated") {
    if (!("rph" in state) || !isIterableNumberState(state.rph)) {
      throw new Error("Received nominated pairing state without rendezvous path hash.");
    }
    const rph = Array.from(state.rph);
    return {
      state: "nominated",
      rph,
      emojis: rendezvousEmojisForBytes(rph)
    };
  }

  return state as PairingState;
}

function isPairingStateRecord(state: unknown): state is { readonly state: string; readonly rph?: unknown } {
  return typeof state === "object" && state !== null && "state" in state;
}

function isIterableNumberState(value: unknown): value is Iterable<number> {
  return value instanceof Uint8Array || Array.isArray(value);
}

// The headless runtime's source text lives in a real, separately-edited file (QUA-05/ARC-02)
// rather than as a giant embedded template literal. It is read as text and fed to esbuild as the
// virtual entry module; the factory-source sentinel is substituted at build time. The file is not
// part of the bridge TS program (it imports the vendor "~/common/*" graph) and is copied into dist
// by the build (see package.json "build"). Path resolves to src/ in dev (tsx) and dist/ in prod.
const headlessRuntimeSourcePath = fileURLToPath(
  new URL("./runtime/headless-backend-runtime.runtime.ts", import.meta.url)
);
const headlessFactorySourcePlaceholder = "/* __HEADLESS_FACTORY_SOURCE__ */";

function createVirtualRuntimeSource(): string {
  const template = readFileSync(headlessRuntimeSourcePath, "utf8");
  if (!template.includes(headlessFactorySourcePlaceholder)) {
    throw new Error(`Headless runtime source is missing the factory placeholder ${headlessFactorySourcePlaceholder}.`);
  }
  // Function replacement so a literal "$" in the factory source is not treated as a $-pattern.
  const source = template.replace(headlessFactorySourcePlaceholder, () => createHeadlessDesktopFactoryVirtualSource());
  // Integrity: the runtime source inlines these export/call names as literals (so the file reads
  // as real code). Assert it still matches the canonical names the loader imports/invokes by, so a
  // rename on either side fails loudly here instead of producing an undefined runtime export.
  for (const exportName of [runtimeExportName, pairingRuntimeExportName]) {
    if (!source.includes(`export async function ${exportName}(`)) {
      throw new Error(`Headless runtime source is missing the expected export ${exportName}.`);
    }
  }
  if (!source.includes(`${factoryExportName}(`)) {
    throw new Error(`Headless runtime source does not call the factory ${factoryExportName}.`);
  }
  return source;
}

function createVirtualRuntimeModulePlugin(source: string): Plugin {
  return {
    name: "headless-backend-runtime-entrypoint",
    setup(buildContext) {
      buildContext.onResolve({ filter: new RegExp(`^${escapeRegExp(runtimeEntrypoint)}$`) }, () => ({
        namespace: "headless-backend-runtime",
        path: runtimeEntrypoint
      }));
      buildContext.onLoad({ filter: /.*/, namespace: "headless-backend-runtime" }, () => ({
        contents: source,
        loader: "ts",
        resolveDir: getDesktopAppRoot(buildContext.initialOptions.absWorkingDir ?? process.cwd())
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
    name: "headless-runtime-alias-bundler",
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

function getDesktopAppRoot(upstreamRoot: string): string {
  return path.join(upstreamRoot, "apps", "desktop");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips sensitive device/identity material from free-text runtime log lines.
 *
 * The bundled headless runtime funnels all of its (and the vendor's) logging through the
 * `onLog` sink, but Pino's `redact` only masks structured field *paths* — it cannot touch
 * identifiers that the runtime embeds directly in message strings (SEC-05). We mask them
 * here, before the text reaches Pino:
 *  - `deviceId=` / `deviceGroupId=` query parameters in blob-mirror URLs (e.g. the
 *    `directBlobDownload: fetching <url>` line, which logs both in full at `info`);
 *  - standalone 64-char hex Device Group IDs (DGID), e.g. the vendor's `… DGID = <hex>` line.
 *
 * A short prefix of the DGID is kept so log lines can still be correlated without revealing
 * the full identifier.
 */
export function maskRuntimeLogSecrets(text: string): string {
  return text
    .replace(/\b(deviceId|deviceGroupId)=[0-9a-fA-F]+/g, "$1=<redacted>")
    .replace(/\b[0-9a-fA-F]{64}\b/g, (hex) => `${hex.slice(0, 6)}…<redacted>`);
}

function safeStringify(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Builds a JavaScript string defining `__headlessImportMetaGlob` that returns
 * the actual Threema Desktop migration SQL files. This replaces the Vite-specific
 * `import.meta.glob('/migrations/*.sql', { eager: true, query: '?raw', import: 'default' })`
 * call that esbuild cannot handle natively.
 */
function buildMigrationGlobFunction(upstreamRoot: string): string {
  const migrationsDir = path.join(upstreamRoot, "apps", "desktop", "src", "migrations");
  let files: string[];
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
  } catch {
    // If migrations dir doesn't exist, fall back to empty
    return "const __headlessImportMetaGlob = () => ({});";
  }

  const entries: string[] = [];
  for (const file of files) {
    const content = readFileSync(path.join(migrationsDir, file), "utf8");
    const key = `/migrations/${file}`;
    entries.push(`${JSON.stringify(key)}: ${JSON.stringify(content)}`);
  }

  return `const __headlessImportMetaGlob = () => ({${entries.join(",")}});`;
}

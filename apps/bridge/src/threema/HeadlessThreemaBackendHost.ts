import { access, constants, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import {
  type IncomingThreemaDeleteEvent,
  type IncomingThreemaEditEvent,
  type IncomingThreemaOwnMessageEvent,
  type IncomingThreemaOwnReactionEvent,
  type IncomingThreemaOwnReadReceiptEvent,
  type IncomingThreemaReactionEvent,
  type IncomingThreemaReadReceiptEvent,
  type LoadedThreemaIdentity,
  type LoadExistingIdentityOptions,
  type PairingResult,
  type StartPairingOptions,
  ThreemaBackendIntegrationBlockedError
} from "./ThreemaBridgeClient.js";
import {
  createDesktopBackendBuildWiring,
  extractImportMetaEnvKeys,
  type DesktopBackendBuildWiring
} from "./DesktopBackendBuildWiring.js";
import {
  DesktopBackendRuntimeLoader,
  type DesktopBackendRuntimeLoaderProbeReport
} from "./DesktopBackendRuntimeLoader.js";
import {
  inspectHeadlessBackendContracts,
  type HeadlessBackendContractInventory
} from "./HeadlessBackendContractInventory.js";
import {
  createHeadlessBackendFactoryAdapterPlan,
  type HeadlessBackendFactoryAdapterPlan
} from "./HeadlessBackendFactoryAdapter.js";
import {
  HeadlessBackendFactoryRuntimeLoader,
  type HeadlessBackendFactoryRuntimeLoaderReport
} from "./HeadlessBackendFactoryRuntimeLoader.js";
import {
  inspectHeadlessBackendFactoryInventory,
  type HeadlessBackendFactoryInventory
} from "./HeadlessBackendFactoryInventory.js";
import {
  assessHeadlessBackendServiceReadiness,
  type HeadlessBackendServiceReadinessReport
} from "./HeadlessBackendServiceReadiness.js";
import { defaultPrebuiltArtifactPath, HeadlessBackendRuntimeLoader } from "./HeadlessBackendRuntimeLoader.js";
import {
  inspectUpstreamDesktopDependencySetup,
  type UpstreamDesktopDependencySetupReport
} from "./UpstreamDesktopDependencySetup.js";

interface RequiredSourcePattern {
  readonly description: string;
  readonly pattern: RegExp;
}

interface RequiredSourceFile {
  readonly path: string;
  readonly description: string;
  readonly patterns: readonly RequiredSourcePattern[];
}

export interface MissingSourcePattern {
  readonly filePath: string;
  readonly description: string;
}

export interface HeadlessBackendPreflightReport {
  readonly ready: boolean;
  readonly upstreamRoot: string;
  readonly checkedFiles: readonly string[];
  readonly missingFiles: readonly string[];
  readonly missingPatterns: readonly MissingSourcePattern[];
  readonly buildWiring: HeadlessBackendBuildWiringReport;
  readonly contracts: HeadlessBackendContractInventory;
  readonly factoryDelegation: HeadlessBackendFactoryInventory;
  readonly factoryRuntimeLoader: DesktopBackendRuntimeLoaderProbeReport;
  readonly factoryAdapter?: HeadlessBackendFactoryAdapterPlan;
  readonly factoryExecutable: HeadlessBackendFactoryRuntimeLoaderReport;
  readonly dependencySetup: UpstreamDesktopDependencySetupReport;
  readonly serviceReadiness: HeadlessBackendServiceReadinessReport;
  readonly blockers: readonly string[];
}

export interface HeadlessBackendBuildWiringReport {
  readonly aliases: readonly string[];
  readonly definedImportMetaEnvKeys: readonly string[];
  readonly requiredImportMetaEnvKeys: readonly string[];
  readonly missingImportMetaEnvKeys: readonly string[];
  readonly appliedToRuntimeLoader: boolean;
  readonly runtimeLoader: DesktopBackendRuntimeLoaderProbeReport;
}

export interface HeadlessThreemaBackendHostOptions {
  readonly upstreamRoot?: string;
  readonly environment?: "sandbox" | "live";
  readonly logger?: Logger;
  /** Optional prebuilt runtime artifact to import instead of re-bundling per load (see WI-9). */
  readonly prebuiltArtifactPath?: string;
  /** The image build already ran the preflight, which writes a probe module into the vendor tree. */
  readonly skipPreflight?: boolean;
}

export interface IncomingThreemaMediaContent {
  readonly type: "image" | "video" | "audio" | "file";
  readonly mimeType: string;
  readonly fileName?: string;
  readonly caption?: string;
  readonly bytes: Buffer;
}

export interface IncomingThreemaMessage {
  readonly senderIdentity?: string;
  readonly senderName?: string;
  /** Raw bytes of the sender's Threema profile picture, if set. */
  readonly senderAvatarBytes?: Uint8Array;
  readonly body?: string;
  /** Present for image/video/audio/file messages; undefined for text-only messages. */
  readonly media?: IncomingThreemaMediaContent;
  /** Set for group messages: the display name of the Threema group. */
  readonly groupName?: string;
  /** All current group members (excluding own identity). Only set for group messages. */
  readonly groupMembers?: readonly { readonly identity: string; readonly name?: string }[];
  /** Raw bytes of the group's admin-defined profile picture. Only set for group messages. */
  readonly groupAvatarBytes?: Uint8Array;
  readonly conversationTag: string;
  readonly messageId: string;
  /** Decimal Threema message id this text message quotes (reply), if any. */
  readonly quotedMessageId?: string;
  readonly receivedAt: Date;
}

export interface BackendLoadInput extends LoadExistingIdentityOptions {
  readonly profileDir: string;
  readonly onIncomingMessage?: (message: IncomingThreemaMessage) => void | Promise<void>;
  readonly onIncomingReaction?: (reaction: IncomingThreemaReactionEvent) => void | Promise<void>;
  readonly onOwnReaction?: (reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>;
  readonly onIncomingEdit?: (edit: IncomingThreemaEditEvent) => void | Promise<void>;
  readonly onIncomingDelete?: (deletion: IncomingThreemaDeleteEvent) => void | Promise<void>;
  readonly onIncomingReadReceipt?: (receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>;
  readonly onOwnReadReceipt?: (receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>;
  /** The owner's own Threema message (phone-sent), for double-puppet mirroring (WP8/#60). */
  readonly onOwnMessage?: (message: IncomingThreemaOwnMessageEvent) => void | Promise<void>;
  readonly onConnectionError?: (error: Error) => void;
  /** Upstream's `ConnectionState`, now and with each change. */
  readonly onConnectionState?: (state: number) => void;
  /** A message of this session could not be sent and is not tried again; `listUnsentMessages` names it. */
  readonly onMessageGivenUp?: () => void;
  /** A new message waits until it is known which old ones are sent again. */
  readonly onUnsentCheckNeeded?: () => void;
  /** An old message is about to be sent again. Resolves once that is saved. */
  readonly onSendingAgain?: (messageId: string) => Promise<void>;
}

export interface BackendPairInput extends StartPairingOptions {
  readonly profileDir: string;
}

export interface HeadlessBackendPreflightOptions {
  readonly profileDir?: string;
  readonly oldProfileDir?: string;
}

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
// Allow override via env var for Docker deployments where vendor sources are at a non-default location.
const defaultUpstreamRoot = process.env.UPSTREAM_ROOT
  ? path.resolve(process.env.UPSTREAM_ROOT, "vendor", "threema-desktop")
  : path.join(workspaceRoot, "vendor", "threema-desktop");

const requiredSourceFiles: readonly RequiredSourceFile[] = [
  {
    path: path.join("apps", "desktop", "src", "common", "dom", "backend", "index.ts"),
    description: "Backend.createFromKeyStorage implementation",
    patterns: [
      { description: "Backend.createFromKeyStorage static method", pattern: /static\s+async\s+createFromKeyStorage/ },
      { description: "FactoriesForBackend contract", pattern: /interface\s+FactoriesForBackend/ },
      { description: "BackendInit contract", pattern: /interface\s+BackendInit/ },
      { description: "Vite import.meta.env dependency", pattern: /import\.meta\.env/ }
    ]
  },
  {
    path: path.join("apps", "desktop", "src", "worker", "backend", "backend-worker.ts"),
    description: "Backend worker proxy entrypoint",
    patterns: [
      { description: "Backend.createFromKeyStorage worker call", pattern: /Backend\.createFromKeyStorage/ },
      { description: "fromKeyStorage proxy method", pattern: /fromKeyStorage/ },
      { description: "worker endpoint service", pattern: /createEndpointService/ }
    ]
  },
  {
    path: path.join("apps", "desktop", "src", "common", "backend.ts"),
    description: "Backend service contract",
    patterns: [
      { description: "ServicesForBackend contract", pattern: /interface\s+ServicesForBackend/ },
      { description: "frontend electron service dependency", pattern: /IFrontendElectronService/ },
      { description: "endpoint service dependency", pattern: /EndpointService/ }
    ]
  },
  {
    path: path.join("apps", "desktop", "src", "cli", "services.ts"),
    description: "Existing CLI service baseline",
    patterns: [
      { description: "CLI key-storage services only", pattern: /cliStubServicesForKeyStorage/ },
      { description: "throwing CLI service stubs", pattern: /createThrowingStubFor/ }
    ]
  },
  {
    path: path.join("apps", "desktop", "config", "vite.config.ts"),
    description: "Desktop build-time constants",
    patterns: [
      {
        description: "current key-storage path constant",
        pattern: /KEY_STORAGE_PATH:\s*\['data',\s*'keystorage\.bin'\]/
      },
      {
        description: "deprecated key-storage path constant",
        pattern: /DEPRECATED_KEY_STORAGE_PATH:\s*\['data',\s*'keystorage\.pb3'\]/
      }
    ]
  }
];

const backendServiceBlockers = [
  "The Desktop CLI currently provides only key-storage helper services, not a complete backend startup host."
] as const;

const emptyContractInventory: HeadlessBackendContractInventory = {
  backendInitMembers: [],
  factoryMethods: [],
  frontendServiceMembers: [],
  loadingStateSetupMembers: [],
  certificatePinRecoveryMembers: [],
  requiredHeadlessImplementations: []
};

const emptyServiceReadiness: HeadlessBackendServiceReadinessReport =
  assessHeadlessBackendServiceReadiness(emptyContractInventory);

const emptyFactoryInventory: HeadlessBackendFactoryInventory = {
  sources: [],
  availableMembers: [],
  unavailableMembers: [],
  readyForRuntimeDelegation: false,
  wiringEntrypoint: ""
};

const emptyRuntimeLoaderReport: DesktopBackendRuntimeLoaderProbeReport = {
  entrypoint: "",
  entrypointExists: false,
  canTransformEntrypoint: false,
  aliasImportSpecifiers: [],
  resolvedAliasSpecifiers: [],
  unresolvedAliasSpecifiers: [],
  remainingImportMetaEnvKeys: [],
  diagnostics: []
};

const emptyFactoryExecutableReport: HeadlessBackendFactoryRuntimeLoaderReport = {
  virtualEntrypoint: "",
  canTransformFactoryModule: false,
  canImportFactoryModule: false,
  aliasImportSpecifiers: [],
  resolvedAliasSpecifiers: [],
  unresolvedAliasSpecifiers: [],
  externalDependencySpecifiers: [],
  externalDependencyStatuses: [],
  missingExternalDependencySpecifiers: [],
  remainingImportMetaEnvKeys: [],
  exportedFactorySymbols: [],
  diagnostics: []
};

const emptyDependencySetupReport: UpstreamDesktopDependencySetupReport = {
  upstreamRoot: "",
  actualNodeVersion: process.versions.node,
  nodeVersionMatches: false,
  lockfilePath: "",
  lockfilePresent: false,
  nvmrcPath: "",
  engineStrict: false,
  packageManagerStrict: false,
  packageManagerStrictVersion: false,
  allowedBuildDependencies: [],
  buildSensitiveDependencies: [],
  pnpmExecutableMatches: false,
  npxExecutableAvailable: false,
  packageManagerRunnerAvailable: false,
  rustcAvailable: false,
  cargoAvailable: false,
  canAttemptInstall: false,
  blockers: []
};

export class HeadlessThreemaBackendHost {
  readonly #upstreamRoot: string;
  readonly #environment: "sandbox" | "live";
  readonly #logger: Logger | undefined;
  readonly #prebuiltArtifactPath: string | undefined;
  readonly #skipPreflight: boolean;

  public constructor(options: HeadlessThreemaBackendHostOptions = {}) {
    this.#upstreamRoot = options.upstreamRoot ?? defaultUpstreamRoot;
    this.#environment = options.environment ?? "sandbox";
    this.#logger = options.logger;
    this.#prebuiltArtifactPath = options.prebuiltArtifactPath;
    this.#skipPreflight = options.skipPreflight ?? false;
  }

  public async preflight(options: HeadlessBackendPreflightOptions = {}): Promise<HeadlessBackendPreflightReport> {
    const checkedFiles: string[] = [];
    const missingFiles: string[] = [];
    const missingPatterns: MissingSourcePattern[] = [];
    const requiredImportMetaEnvKeys = new Set<string>();
    const buildWiring = createDesktopBackendBuildWiring(this.#upstreamRoot, { environment: this.#environment });

    for (const sourceFile of requiredSourceFiles) {
      const filePath = path.join(this.#upstreamRoot, sourceFile.path);
      checkedFiles.push(filePath);

      if (!(await fileExists(filePath))) {
        missingFiles.push(filePath);
        continue;
      }

      const contents = await readFile(filePath, "utf8");
      for (const envKey of extractImportMetaEnvKeys(contents)) {
        requiredImportMetaEnvKeys.add(envKey);
      }

      for (const requiredPattern of sourceFile.patterns) {
        if (!requiredPattern.pattern.test(contents)) {
          missingPatterns.push({
            filePath,
            description: `${sourceFile.description}: ${requiredPattern.description}`
          });
        }
      }
    }

    const runtimeLoaderReport = await new DesktopBackendRuntimeLoader({
      buildWiring,
      upstreamRoot: this.#upstreamRoot
    }).probe();
    const buildWiringReport = createBuildWiringReport(buildWiring, requiredImportMetaEnvKeys, runtimeLoaderReport);
    const contracts =
      missingFiles.length === 0 ? await inspectHeadlessBackendContracts(this.#upstreamRoot) : emptyContractInventory;
    const factoryDelegation =
      missingFiles.length === 0
        ? await inspectHeadlessBackendFactoryInventory(this.#upstreamRoot)
        : emptyFactoryInventory;
    const factoryRuntimeLoader =
      factoryDelegation.wiringEntrypoint.length > 0
        ? await new DesktopBackendRuntimeLoader({
            buildWiring,
            upstreamRoot: this.#upstreamRoot,
            entrypoint: factoryDelegation.wiringEntrypoint
          }).probe()
        : emptyRuntimeLoaderReport;
    const factoryAdapter =
      options.profileDir === undefined || missingFiles.length > 0
        ? undefined
        : createHeadlessBackendFactoryAdapterPlan({
            profileDir: options.profileDir,
            oldProfileDir: options.oldProfileDir,
            buildWiring,
            factoryInventory: factoryDelegation,
            factoryRuntimeLoader
          });
    const factoryExecutable =
      missingFiles.length === 0 && factoryAdapter?.readyForAdapterImplementation === true
        ? await new HeadlessBackendFactoryRuntimeLoader({
            buildWiring,
            upstreamRoot: this.#upstreamRoot
          }).probe()
        : emptyFactoryExecutableReport;
    const dependencySetup =
      missingFiles.length === 0
        ? await inspectUpstreamDesktopDependencySetup(this.#upstreamRoot)
        : emptyDependencySetupReport;
    const upstreamFactoryDelegationReady =
      factoryAdapter?.readyForAdapterImplementation === true && factoryExecutable.canImportFactoryModule;
    const serviceReadiness =
      missingFiles.length === 0
        ? assessHeadlessBackendServiceReadiness(contracts, factoryDelegation, {
            upstreamFactoryDelegationReady
          })
        : emptyServiceReadiness;
    const blockers = createIntegrationBlockers({
      sourceReady: missingFiles.length === 0 && missingPatterns.length === 0,
      buildWiringReport,
      contracts,
      factoryDelegation,
      factoryAdapter,
      factoryExecutable,
      dependencySetup,
      factoryRuntimeLoader,
      serviceReadiness
    });

    return {
      ready:
        missingFiles.length === 0 &&
        missingPatterns.length === 0 &&
        buildWiringReport.missingImportMetaEnvKeys.length === 0 &&
        buildWiringReport.appliedToRuntimeLoader &&
        (factoryAdapter?.readyForAdapterImplementation ?? true) &&
        factoryExecutable.canImportFactoryModule &&
        serviceReadiness.ready &&
        blockers.length === 0,
      upstreamRoot: this.#upstreamRoot,
      checkedFiles,
      missingFiles,
      missingPatterns,
      buildWiring: buildWiringReport,
      contracts,
      factoryDelegation,
      factoryRuntimeLoader,
      factoryAdapter,
      factoryExecutable,
      dependencySetup,
      serviceReadiness,
      blockers
    };
  }

  public async loadExistingIdentity(input: BackendLoadInput): Promise<LoadedThreemaIdentity> {
    const report = this.#skipPreflight ? undefined : await this.preflight({ profileDir: input.profileDir });
    if (report === undefined || report.ready) {
      return await new HeadlessBackendRuntimeLoader({
        buildWiring: createDesktopBackendBuildWiring(this.#upstreamRoot, { environment: this.#environment }),
        upstreamRoot: this.#upstreamRoot,
        logger: this.#logger,
        prebuiltArtifactPath: this.#prebuiltArtifactPath
      }).loadExistingIdentity(input);
    }

    throw new ThreemaBackendIntegrationBlockedError(formatBlockedLoadMessage(report));
  }

  public async startPairing(input: BackendPairInput): Promise<PairingResult> {
    const report = this.#skipPreflight ? undefined : await this.preflight({ profileDir: input.profileDir });
    if (report === undefined || report.ready) {
      return await new HeadlessBackendRuntimeLoader({
        buildWiring: createDesktopBackendBuildWiring(this.#upstreamRoot, { environment: this.#environment }),
        upstreamRoot: this.#upstreamRoot,
        logger: this.#logger,
        prebuiltArtifactPath: this.#prebuiltArtifactPath
      }).startPairing(input);
    }

    throw new ThreemaBackendIntegrationBlockedError(formatBlockedPairingMessage(report));
  }
}

/**
 * Build the headless runtime bundle once to a stable artifact path. The parent calls this at
 * startup so each forked worker can import the prebuilt `.mjs` instead of re-bundling the vendor
 * source (WI-9). Returns the artifact path. This runs esbuild only — it does NOT initialize the
 * WASM backend — so it is safe to call in the parent process (which owns no backend).
 */
export async function prebuildHeadlessRuntimeArtifact(
  options: {
    readonly upstreamRoot?: string;
    readonly environment?: "sandbox" | "live";
    readonly logger?: Logger;
    readonly targetPath?: string;
  } = {}
): Promise<string> {
  const upstreamRoot = options.upstreamRoot ?? defaultUpstreamRoot;
  const loader = new HeadlessBackendRuntimeLoader({
    buildWiring: createDesktopBackendBuildWiring(upstreamRoot, { environment: options.environment ?? "sandbox" }),
    upstreamRoot,
    logger: options.logger
  });
  return await loader.buildRuntimeArtifact(options.targetPath);
}

function imageRuntimeArtifactPath(upstreamRoot: string, environment: "sandbox" | "live"): string {
  return path.join(
    path.dirname(defaultPrebuiltArtifactPath(upstreamRoot)),
    `headless-backend-runtime-${environment}.mjs`
  );
}

/** Image build step: write the artifact that {@link findImageRuntimeArtifact} returns at runtime. */
export async function prebuildImageRuntimeArtifact(
  environment: "sandbox" | "live",
  upstreamRoot = defaultUpstreamRoot
): Promise<string> {
  const targetPath = imageRuntimeArtifactPath(upstreamRoot, environment);
  return await prebuildHeadlessRuntimeArtifact({ upstreamRoot, environment, targetPath });
}

/**
 * The artifact built into the container image (`BRIDGE_PREBUILT_RUNTIME=1`), or undefined when running
 * from source, where the runtime is always bundled fresh. The code in an image never changes, so the
 * artifact cannot be stale. It lives inside the vendor tree: replacing that tree (bind mount,
 * UPSTREAM_ROOT) also hides it, which is an error instead of a silent fallback.
 */
export async function findImageRuntimeArtifact(
  environment: "sandbox" | "live",
  upstreamRoot = defaultUpstreamRoot
): Promise<string | undefined> {
  if (process.env.BRIDGE_PREBUILT_RUNTIME !== "1") {
    return undefined;
  }
  const artifactPath = imageRuntimeArtifactPath(upstreamRoot, environment);
  try {
    await access(artifactPath, constants.R_OK);
  } catch (error) {
    throw new Error(
      `BRIDGE_PREBUILT_RUNTIME is set, but the prebuilt runtime ${artifactPath} is not readable. Rebuild the image.`,
      { cause: error }
    );
  }
  return artifactPath;
}

function formatBlockedLoadMessage(report: HeadlessBackendPreflightReport): string {
  const missingFiles =
    report.missingFiles.length === 0 ? "" : ` Missing upstream files: ${report.missingFiles.join(", ")}.`;
  const missingPatterns =
    report.missingPatterns.length === 0
      ? ""
      : ` Missing expected upstream markers: ${report.missingPatterns
          .map((missingPattern) => `${missingPattern.description} in ${missingPattern.filePath}`)
          .join("; ")}.`;
  const blockers = report.blockers.length === 0 ? "" : ` Blockers: ${report.blockers.join(" ")}`;
  const factoryAdapter =
    report.factoryAdapter === undefined
      ? ""
      : ` Factory adapter boundary ready: ${report.factoryAdapter.readyForAdapterImplementation}.`;
  const missingEnv =
    report.buildWiring.missingImportMetaEnvKeys.length === 0
      ? ""
      : ` Missing import.meta.env definitions: ${report.buildWiring.missingImportMetaEnvKeys.join(", ")}.`;

  return `Cannot load an existing Threema identity via Backend.createFromKeyStorage yet.${missingFiles}${missingPatterns}${missingEnv}${factoryAdapter}${blockers}`;
}

function formatBlockedPairingMessage(report: HeadlessBackendPreflightReport): string {
  return formatBlockedLoadMessage(report).replace(
    "Cannot load an existing Threema identity via Backend.createFromKeyStorage yet.",
    "Cannot start Threema device pairing via Backend.createFromDeviceJoin yet."
  );
}

function createBuildWiringReport(
  buildWiring: DesktopBackendBuildWiring,
  requiredImportMetaEnvKeys: ReadonlySet<string>,
  runtimeLoader: DesktopBackendRuntimeLoaderProbeReport
): HeadlessBackendBuildWiringReport {
  const definedImportMetaEnvKeys = Object.keys(buildWiring.importMetaEnv).sort();
  const definedImportMetaEnvKeySet = new Set(definedImportMetaEnvKeys);
  const requiredKeys = Array.from(requiredImportMetaEnvKeys).sort();
  const missingImportMetaEnvKeys = requiredKeys.filter((key) => !definedImportMetaEnvKeySet.has(key));

  return {
    aliases: buildWiring.aliases.map((alias) => `${alias.find}=${alias.replacement}`),
    definedImportMetaEnvKeys,
    requiredImportMetaEnvKeys: requiredKeys,
    missingImportMetaEnvKeys,
    appliedToRuntimeLoader: missingImportMetaEnvKeys.length === 0 && runtimeLoader.canTransformEntrypoint,
    runtimeLoader
  };
}

function createIntegrationBlockers(options: {
  readonly sourceReady: boolean;
  readonly buildWiringReport: HeadlessBackendBuildWiringReport;
  readonly contracts: HeadlessBackendContractInventory;
  readonly factoryDelegation: HeadlessBackendFactoryInventory;
  readonly factoryAdapter?: HeadlessBackendFactoryAdapterPlan;
  readonly factoryExecutable: HeadlessBackendFactoryRuntimeLoaderReport;
  readonly dependencySetup: UpstreamDesktopDependencySetupReport;
  readonly factoryRuntimeLoader: DesktopBackendRuntimeLoaderProbeReport;
  readonly serviceReadiness: HeadlessBackendServiceReadinessReport;
}): readonly string[] {
  if (!options.sourceReady || options.buildWiringReport.missingImportMetaEnvKeys.length > 0) {
    return [];
  }

  const blockers: string[] = [];
  if (!options.buildWiringReport.appliedToRuntimeLoader) {
    blockers.push(
      "Bridge build wiring models Desktop ~/ aliases and import.meta.env values, but the runtime loader cannot transform the Desktop backend worker entrypoint yet."
    );
  }

  if (!options.serviceReadiness.ready) {
    const factoryStatus = options.factoryDelegation.readyForRuntimeDelegation
      ? `All ${options.factoryDelegation.availableMembers.length} remaining upstream factory implementations were found; factory wiring transformable by runtime loader: ${options.factoryRuntimeLoader.canTransformEntrypoint}.`
      : `${options.factoryDelegation.unavailableMembers.length} upstream factory implementations are missing source or wiring markers.`;
    blockers.push(
      `Existing identity loading is exposed through the Desktop backend worker proxy. ${options.serviceReadiness.implementedMembers.length}/${options.contracts.requiredHeadlessImplementations.length} upstream contract members have bridge-owned coverage; ${options.serviceReadiness.pendingMembers.length} still need safe headless adapters or upstream factory delegation. ${factoryStatus}`
    );
  }
  if (options.factoryAdapter !== undefined && !options.factoryAdapter.readyForAdapterImplementation) {
    blockers.push(
      `The headless factory adapter boundary is not ready for this profile: ${options.factoryAdapter.blockers.join(" ")}`
    );
  }
  if (
    options.factoryAdapter?.readyForAdapterImplementation === true &&
    !options.factoryExecutable.canImportFactoryModule
  ) {
    const missingDependencies =
      options.factoryExecutable.missingExternalDependencySpecifiers.length === 0
        ? ""
        : ` Missing runtime dependencies: ${options.factoryExecutable.missingExternalDependencySpecifiers.join(", ")}.`;
    const buildSensitiveDependencies = options.factoryExecutable.externalDependencyStatuses
      .filter((dependency) => !dependency.resolved && dependency.buildSensitive)
      .map((dependency) => dependency.packageName);
    const buildSensitiveContext =
      buildSensitiveDependencies.length === 0
        ? ""
        : ` Build-sensitive missing packages: ${Array.from(new Set(buildSensitiveDependencies)).sort().join(", ")}.`;
    blockers.push(
      `The headless factory adapter boundary is profile-safe, but the executable factory module is not importable yet.${missingDependencies}${buildSensitiveContext}`
    );
    if (options.dependencySetup.blockers.length > 0) {
      blockers.push(`The upstream dependency setup is not ready: ${options.dependencySetup.blockers.join(" ")}`);
    }
  }
  if (!options.serviceReadiness.ready) {
    blockers.push(...backendServiceBlockers);
  }
  return blockers;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

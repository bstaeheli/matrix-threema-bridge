import path from "node:path";
import type { DesktopBackendBuildWiring } from "./DesktopBackendBuildWiring.js";
import type { DesktopBackendRuntimeLoaderProbeReport } from "./DesktopBackendRuntimeLoader.js";
import type {
  HeadlessBackendFactoryInventory,
  HeadlessBackendFactorySource
} from "./HeadlessBackendFactoryInventory.js";

export type HeadlessFactoryAdapterMemberOrigin = "bridge-owned" | "upstream-desktop";
export type HeadlessFactoryAdapterMemberStatus = "ready" | "blocked";

export interface HeadlessBackendFactoryAdapterPlan {
  readonly profileDir: string;
  readonly oldProfileDir?: string;
  readonly readyForAdapterImplementation: boolean;
  readonly profileIsolationReady: boolean;
  readonly runtimeDelegationReady: boolean;
  readonly members: readonly HeadlessFactoryAdapterMemberPlan[];
  readonly blockers: readonly string[];
}

export interface HeadlessFactoryAdapterMemberPlan {
  readonly member: string;
  readonly origin: HeadlessFactoryAdapterMemberOrigin;
  readonly implementation: string;
  readonly sourceFile?: string;
  readonly wiringFile?: string;
  readonly profileScopedPaths: readonly string[];
  readonly createsDirectories: readonly string[];
  readonly status: HeadlessFactoryAdapterMemberStatus;
  readonly blockers: readonly string[];
}

export interface CreateHeadlessBackendFactoryAdapterPlanOptions {
  readonly profileDir: string;
  readonly oldProfileDir?: string;
  readonly buildWiring: DesktopBackendBuildWiring;
  readonly factoryInventory: HeadlessBackendFactoryInventory;
  readonly factoryRuntimeLoader: DesktopBackendRuntimeLoaderProbeReport;
}

const allFactoryMembers = [
  "FactoriesForBackend.hasIdentity",
  "FactoriesForBackend.logging",
  "FactoriesForBackend.keyStorage",
  "FactoriesForBackend.fileStorage",
  "FactoriesForBackend.tempFileStorage",
  "FactoriesForBackend.compressor",
  "FactoriesForBackend.db"
] as const;

const bridgeOwnedImplementations = new Map<string, string>([
  ["FactoriesForBackend.hasIdentity", "ThreemaDesktopAdapter.hasIdentity"],
  ["FactoriesForBackend.logging", "HeadlessLoggerFactory"]
]);

export function createHeadlessBackendFactoryAdapterPlan(
  options: CreateHeadlessBackendFactoryAdapterPlanOptions
): HeadlessBackendFactoryAdapterPlan {
  const profileDir = path.resolve(options.profileDir);
  const oldProfileDir =
    options.oldProfileDir === undefined ? undefined : path.resolve(options.oldProfileDir);
  const factorySources = new Map(options.factoryInventory.sources.map((source) => [source.member, source]));
  const pathConfig = createFactoryPathConfig(options.buildWiring, profileDir, oldProfileDir);
  const allowedProfileRoots = oldProfileDir === undefined ? [profileDir] : [profileDir, oldProfileDir];
  const members = allFactoryMembers.map((member) =>
    createFactoryMemberPlan(member, factorySources.get(member), pathConfig, allowedProfileRoots)
  );
  const runtimeDelegationReady =
    options.factoryInventory.readyForRuntimeDelegation && options.factoryRuntimeLoader.canTransformEntrypoint;
  const profileIsolationReady = members.every((member) =>
    member.profileScopedPaths.every((scopedPath) => isWithinAnyRoot(allowedProfileRoots, scopedPath))
  );
  const blockers = [
    ...pathConfig.blockers,
    ...members.flatMap((member) => member.blockers),
    ...(runtimeDelegationReady
      ? []
      : [
          `Factory runtime delegation is not ready for ${options.factoryRuntimeLoader.entrypoint}: ${options.factoryRuntimeLoader.diagnostics.join("; ")}`
        ]),
    ...(profileIsolationReady ? [] : ["One or more factory paths escape the allowed Threema profile roots."])
  ];

  return {
    profileDir,
    oldProfileDir,
    readyForAdapterImplementation:
      blockers.length === 0 && members.every((member) => member.status === "ready"),
    profileIsolationReady,
    runtimeDelegationReady,
    members,
    blockers
  };
}

interface FactoryPathConfig {
  readonly keyStoragePath: string;
  readonly deprecatedKeyStoragePath: string;
  readonly oldKeyStoragePath?: string;
  readonly oldDeprecatedKeyStoragePath?: string;
  readonly fileStoragePath: string;
  readonly oldFileStoragePath?: string;
  readonly tempFileStoragePath: string;
  readonly databasePath: string;
  readonly oldDatabasePath?: string;
  readonly blockers: readonly string[];
}

function createFactoryPathConfig(
  buildWiring: DesktopBackendBuildWiring,
  profileDir: string,
  oldProfileDir: string | undefined
): FactoryPathConfig {
  const keyStorageSegments = getRelativePathSegments(buildWiring, "KEY_STORAGE_PATH");
  const deprecatedKeyStorageSegments = getRelativePathSegments(buildWiring, "DEPRECATED_KEY_STORAGE_PATH");
  const fileStorageSegments = getRelativePathSegments(buildWiring, "FILE_STORAGE_PATH");
  const databaseSegments = getRelativePathSegments(buildWiring, "DATABASE_PATH");
  const blockers = [
    ...keyStorageSegments.blockers,
    ...deprecatedKeyStorageSegments.blockers,
    ...fileStorageSegments.blockers,
    ...databaseSegments.blockers
  ];

  return {
    keyStoragePath: path.join(profileDir, ...keyStorageSegments.segments),
    deprecatedKeyStoragePath: path.join(profileDir, ...deprecatedKeyStorageSegments.segments),
    oldKeyStoragePath:
      oldProfileDir === undefined ? undefined : path.join(oldProfileDir, ...keyStorageSegments.segments),
    oldDeprecatedKeyStoragePath:
      oldProfileDir === undefined ? undefined : path.join(oldProfileDir, ...deprecatedKeyStorageSegments.segments),
    fileStoragePath: path.join(profileDir, ...fileStorageSegments.segments),
    oldFileStoragePath:
      oldProfileDir === undefined ? undefined : path.join(oldProfileDir, ...fileStorageSegments.segments),
    tempFileStoragePath: path.join(profileDir, "temp"),
    databasePath: createDatabasePath(profileDir, databaseSegments.segments),
    oldDatabasePath:
      oldProfileDir === undefined ? undefined : createDatabasePath(oldProfileDir, databaseSegments.segments),
    blockers
  };
}

function createFactoryMemberPlan(
  member: string,
  source: HeadlessBackendFactorySource | undefined,
  pathConfig: FactoryPathConfig,
  allowedProfileRoots: readonly string[]
): HeadlessFactoryAdapterMemberPlan {
  const bridgeOwnedImplementation = bridgeOwnedImplementations.get(member);
  if (bridgeOwnedImplementation !== undefined) {
    const profileScopedPaths =
      member === "FactoriesForBackend.hasIdentity"
        ? compact([
            pathConfig.keyStoragePath,
            pathConfig.deprecatedKeyStoragePath,
            pathConfig.oldKeyStoragePath,
            pathConfig.oldDeprecatedKeyStoragePath
          ])
        : [];
    const blockers = createProfilePathBlockers(member, profileScopedPaths, allowedProfileRoots);

    return {
      member,
      origin: "bridge-owned",
      implementation: bridgeOwnedImplementation,
      profileScopedPaths,
      createsDirectories: [],
      status: blockers.length === 0 ? "ready" : "blocked",
      blockers
    };
  }

  const profileScopedPaths = createUpstreamFactoryProfilePaths(member, pathConfig);
  const createsDirectories = createUpstreamFactoryCreatedDirectories(member, pathConfig);
  const sourceBlockers = createSourceBlockers(member, source);
  const profileBlockers = createProfilePathBlockers(member, profileScopedPaths, allowedProfileRoots);
  const blockers = [...sourceBlockers, ...profileBlockers];

  return {
    member,
    origin: "upstream-desktop",
    implementation: source?.implementation ?? "unknown upstream Desktop factory",
    sourceFile: source?.sourceFile,
    wiringFile: source?.wiringFile,
    profileScopedPaths,
    createsDirectories,
    status: blockers.length === 0 ? "ready" : "blocked",
    blockers
  };
}

function createUpstreamFactoryProfilePaths(
  member: string,
  pathConfig: FactoryPathConfig
): readonly string[] {
  switch (member) {
    case "FactoriesForBackend.keyStorage":
      return compact([
        pathConfig.keyStoragePath,
        pathConfig.deprecatedKeyStoragePath,
        pathConfig.oldKeyStoragePath,
        pathConfig.oldDeprecatedKeyStoragePath
      ]);
    case "FactoriesForBackend.fileStorage":
      return compact([pathConfig.fileStoragePath, pathConfig.oldFileStoragePath]);
    case "FactoriesForBackend.tempFileStorage":
      return [pathConfig.tempFileStoragePath];
    case "FactoriesForBackend.db":
      return compact([pathConfig.databasePath, pathConfig.oldDatabasePath]);
    default:
      return [];
  }
}

function createUpstreamFactoryCreatedDirectories(
  member: string,
  pathConfig: FactoryPathConfig
): readonly string[] {
  switch (member) {
    case "FactoriesForBackend.keyStorage":
      return compact([
        path.dirname(pathConfig.keyStoragePath),
        pathConfig.oldKeyStoragePath === undefined ? undefined : path.dirname(pathConfig.oldKeyStoragePath)
      ]);
    case "FactoriesForBackend.fileStorage":
      return compact([pathConfig.fileStoragePath, pathConfig.oldFileStoragePath]);
    case "FactoriesForBackend.tempFileStorage":
      return [pathConfig.tempFileStoragePath];
    default:
      return [];
  }
}

function createSourceBlockers(
  member: string,
  source: HeadlessBackendFactorySource | undefined
): readonly string[] {
  if (source === undefined) {
    return [`${member} has no upstream factory inventory entry.`];
  }

  return [
    ...(source.available ? [] : [`${member} is missing upstream source or wiring markers: ${source.missingMarkers.join(", ")}`]),
    ...(source.canDelegateWithoutElectronUi
      ? []
      : [`${member} still depends on Electron UI and cannot be delegated from a headless adapter.`])
  ];
}

function createProfilePathBlockers(
  member: string,
  profileScopedPaths: readonly string[],
  allowedProfileRoots: readonly string[]
): readonly string[] {
  return profileScopedPaths
    .filter((scopedPath) => !isWithinAnyRoot(allowedProfileRoots, scopedPath))
    .map((scopedPath) => `${member} would access a path outside the allowed profile roots: ${scopedPath}`);
}

function getRelativePathSegments(
  buildWiring: DesktopBackendBuildWiring,
  key: string
): { readonly segments: readonly string[]; readonly blockers: readonly string[] } {
  const value = buildWiring.importMetaEnv[key];
  if (Array.isArray(value) && value.every((segment) => typeof segment === "string")) {
    const unsafeSegments = value.filter((segment) => isUnsafeRelativePathSegment(segment));
    return {
      segments: value,
      blockers:
        unsafeSegments.length === 0
          ? []
          : [`import.meta.env.${key} contains unsafe relative path segments: ${unsafeSegments.join(", ")}`]
    };
  }

  if (key === "DATABASE_PATH" && value === ":memory:") {
    return { segments: [":memory:"], blockers: [] };
  }

  return {
    segments: [],
    blockers: [`import.meta.env.${key} must be a relative path segment array for headless factory planning.`]
  };
}

function createDatabasePath(profileDir: string, segments: readonly string[]): string {
  return segments.length === 1 && segments[0] === ":memory:" ? ":memory:" : path.join(profileDir, ...segments);
}

function isUnsafeRelativePathSegment(segment: string): boolean {
  return segment.length === 0 || segment === "." || segment === ".." || path.isAbsolute(segment);
}

function isWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
  if (candidate === ":memory:") {
    return true;
  }

  return roots.some((root) => isWithinRoot(root, candidate));
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function compact<T>(values: readonly (T | undefined)[]): readonly T[] {
  return values.filter((value): value is T => value !== undefined);
}

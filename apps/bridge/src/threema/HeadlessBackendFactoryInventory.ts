import { access, readFile } from "node:fs/promises";
import path from "node:path";

export interface HeadlessBackendFactorySource {
  readonly member: string;
  readonly implementation: string;
  readonly sourceFile: string;
  readonly wiringFile: string;
  readonly available: boolean;
  readonly missingMarkers: readonly string[];
  readonly canDelegateWithoutElectronUi: boolean;
}

export interface HeadlessBackendFactoryInventory {
  readonly sources: readonly HeadlessBackendFactorySource[];
  readonly availableMembers: readonly string[];
  readonly unavailableMembers: readonly string[];
  readonly readyForRuntimeDelegation: boolean;
  readonly wiringEntrypoint: string;
}

interface RequiredFactorySource {
  readonly member: string;
  readonly implementation: string;
  readonly sourcePath: string;
  readonly sourceMarkers: readonly RegExp[];
  readonly wiringMarkers: readonly RegExp[];
}

const electronWorkerWiringPath = path.join("apps", "desktop", "src", "worker", "backend", "electron", "index.ts");

const requiredFactorySources: readonly RequiredFactorySource[] = [
  {
    member: "FactoriesForBackend.compressor",
    implementation: "ZlibCompressor",
    sourcePath: path.join("apps", "desktop", "src", "common", "node", "compressor.ts"),
    sourceMarkers: [/class\s+ZlibCompressor/],
    wiringMarkers: [/compressor:\s*\(\)\s*=>\s*new\s+ZlibCompressor\(\)/]
  },
  {
    member: "FactoriesForBackend.db",
    implementation: "SqliteDatabaseBackend.create",
    sourcePath: path.join("apps", "desktop", "src", "common", "node", "db", "sqlite.ts"),
    sourceMarkers: [/class\s+SqliteDatabaseBackend/, /static\s+create/],
    wiringMarkers: [/db:\s*\(/, /SqliteDatabaseBackend\.create/]
  },
  {
    member: "FactoriesForBackend.fileStorage",
    implementation: "FileSystemFileStorage",
    sourcePath: path.join("apps", "desktop", "src", "common", "node", "file-storage", "system-file-storage.ts"),
    sourceMarkers: [/class\s+FileSystemFileStorage/],
    wiringMarkers: [/fileStorage:\s*\(/, /new\s+FileSystemFileStorage/]
  },
  {
    member: "FactoriesForBackend.keyStorage",
    implementation: "FileSystemKeyStorage",
    sourcePath: path.join("apps", "desktop", "src", "common", "node", "key-storage", "index.ts"),
    sourceMarkers: [/class\s+FileSystemKeyStorage/],
    wiringMarkers: [/keyStorage:\s*\(/, /new\s+FileSystemKeyStorage/]
  },
  {
    member: "FactoriesForBackend.tempFileStorage",
    implementation: "TempFileSystemFileStorage",
    sourcePath: path.join(
      "apps",
      "desktop",
      "src",
      "common",
      "node",
      "file-storage",
      "temp-system-file-storage.ts"
    ),
    sourceMarkers: [/class\s+TempFileSystemFileStorage/],
    wiringMarkers: [/tempFileStorage:\s*\(/, /new\s+TempFileSystemFileStorage/]
  }
];

export async function inspectHeadlessBackendFactoryInventory(
  upstreamRoot: string
): Promise<HeadlessBackendFactoryInventory> {
  const wiringFile = path.join(upstreamRoot, electronWorkerWiringPath);
  const wiringSource = (await fileExists(wiringFile)) ? await readFile(wiringFile, "utf8") : "";
  const sources = await Promise.all(
    requiredFactorySources.map((source) => inspectFactorySource(upstreamRoot, source, wiringFile, wiringSource))
  );

  return {
    sources,
    availableMembers: sources
      .filter((source) => source.available)
      .map((source) => source.member)
      .sort(),
    unavailableMembers: sources
      .filter((source) => !source.available)
      .map((source) => source.member)
      .sort(),
    readyForRuntimeDelegation: sources.every((source) => source.available),
    wiringEntrypoint: wiringFile
  };
}

async function inspectFactorySource(
  upstreamRoot: string,
  source: RequiredFactorySource,
  wiringFile: string,
  wiringSource: string
): Promise<HeadlessBackendFactorySource> {
  const sourceFile = path.join(upstreamRoot, source.sourcePath);
  const sourceContents = (await fileExists(sourceFile)) ? await readFile(sourceFile, "utf8") : "";
  const missingMarkers = [
    ...missingPatternDescriptions("source", source.sourceMarkers, sourceContents),
    ...missingPatternDescriptions("wiring", source.wiringMarkers, wiringSource)
  ];

  return {
    member: source.member,
    implementation: source.implementation,
    sourceFile,
    wiringFile,
    available: missingMarkers.length === 0,
    missingMarkers,
    canDelegateWithoutElectronUi: true
  };
}

function missingPatternDescriptions(
  kind: "source" | "wiring",
  patterns: readonly RegExp[],
  source: string
): readonly string[] {
  return patterns
    .filter((pattern) => !pattern.test(source))
    .map((pattern) => `${kind} marker ${pattern.toString()}`);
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

import { readFile } from "node:fs/promises";
import path from "node:path";

export interface HeadlessBackendContractInventory {
  readonly backendInitMembers: readonly string[];
  readonly factoryMethods: readonly string[];
  readonly frontendServiceMembers: readonly string[];
  readonly loadingStateSetupMembers: readonly string[];
  readonly certificatePinRecoveryMembers: readonly string[];
  readonly requiredHeadlessImplementations: readonly string[];
}

export async function inspectHeadlessBackendContracts(upstreamRoot: string): Promise<HeadlessBackendContractInventory> {
  const backendSource = await readFile(
    path.join(upstreamRoot, "apps", "desktop", "src", "common", "dom", "backend", "index.ts"),
    "utf8"
  );
  const servicesSource = await readFile(
    path.join(upstreamRoot, "apps", "desktop", "src", "common", "backend.ts"),
    "utf8"
  );

  const backendInitMembers = extractReadonlyInterfaceMembers(backendSource, "BackendInit");
  const factoryMethods = extractReadonlyInterfaceMembers(backendSource, "FactoriesForBackend");
  const frontendServiceMembers = extractReadonlyInterfaceMembers(servicesSource, "ServicesForBackendController");
  const loadingStateSetupMembers = extractReadonlyInterfaceMembers(backendSource, "LoadingStateSetup");
  const certificatePinRecoveryMembers = extractReadonlyInterfaceMembers(
    backendSource,
    "CertificatePinRecoveryHandle"
  );

  return {
    backendInitMembers,
    factoryMethods,
    frontendServiceMembers,
    loadingStateSetupMembers,
    certificatePinRecoveryMembers,
    requiredHeadlessImplementations: [
      ...backendInitMembers.map((member) => `BackendInit.${member}`),
      ...factoryMethods.map((member) => `FactoriesForBackend.${member}`),
      ...frontendServiceMembers.map((member) => `ServicesForBackendController.${member}`),
      ...loadingStateSetupMembers.map((member) => `LoadingStateSetup.${member}`),
      ...certificatePinRecoveryMembers.map((member) => `CertificatePinRecoveryHandle.${member}`)
    ]
  };
}

export function extractReadonlyInterfaceMembers(source: string, interfaceName: string): readonly string[] {
  const body = extractInterfaceBody(source, interfaceName);
  if (body === undefined) {
    return [];
  }

  const members = new Set<string>();
  const memberPattern = /\breadonly\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
  let match: RegExpExecArray | null;

  while ((match = memberPattern.exec(body)) !== null) {
    const member = match[1];
    if (member !== undefined) {
      members.add(member);
    }
  }

  return Array.from(members).sort();
}

function extractInterfaceBody(source: string, interfaceName: string): string | undefined {
  const interfacePattern = new RegExp(`\\binterface\\s+${escapeRegExp(interfaceName)}\\b`);
  const interfaceMatch = interfacePattern.exec(source);
  if (interfaceMatch === null) {
    return undefined;
  }

  const openingBraceIndex = source.indexOf("{", interfaceMatch.index);
  if (openingBraceIndex === -1) {
    return undefined;
  }

  let depth = 0;
  for (let index = openingBraceIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openingBraceIndex + 1, index);
      }
    }
  }

  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

import type { HeadlessBackendContractInventory } from "./HeadlessBackendContractInventory.js";
import type {
  HeadlessBackendFactoryInventory,
  HeadlessBackendFactorySource
} from "./HeadlessBackendFactoryInventory.js";

export type HeadlessBackendMemberReadiness =
  | "implemented"
  | "bridge-adapter-required"
  | "upstream-factory-required"
  | "explicit-failure-required";

export interface HeadlessBackendMemberReadinessReport {
  readonly member: string;
  readonly readiness: HeadlessBackendMemberReadiness;
  readonly implementation: string;
  readonly risk: "low" | "medium" | "high";
}

export interface HeadlessBackendServiceReadinessReport {
  readonly implementedMembers: readonly string[];
  readonly pendingMembers: readonly string[];
  readonly unsafeNoopMembers: readonly string[];
  readonly members: readonly HeadlessBackendMemberReadinessReport[];
  readonly ready: boolean;
}

export interface HeadlessBackendServiceReadinessOptions {
  readonly upstreamFactoryDelegationReady?: boolean;
}

const implementedMembers = new Map<string, Omit<HeadlessBackendMemberReadinessReport, "member">>([
  [
    "BackendInit.electronEndpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry electron endpoint token",
      risk: "medium"
    }
  ],
  [
    "BackendInit.mediaEndpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry media endpoint token",
      risk: "medium"
    }
  ],
  [
    "BackendInit.notificationEndpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry notification endpoint token",
      risk: "medium"
    }
  ],
  [
    "BackendInit.systemDialogEndpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry system-dialog endpoint token",
      risk: "medium"
    }
  ],
  [
    "BackendInit.systemInfo",
    {
      readiness: "implemented",
      implementation: "createHeadlessSystemInfo",
      risk: "low"
    }
  ],
  [
    "BackendInit.webRtcEndpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry WebRTC endpoint token",
      risk: "medium"
    }
  ],
  [
    "FactoriesForBackend.hasIdentity",
    {
      readiness: "implemented",
      implementation: "ThreemaDesktopAdapter.hasIdentity key-storage presence check",
      risk: "low"
    }
  ],
  [
    "FactoriesForBackend.logging",
    {
      readiness: "implemented",
      implementation: "HeadlessLoggerFactory",
      risk: "low"
    }
  ],
  [
    "ServicesForBackendController.endpoint",
    {
      readiness: "implemented",
      implementation: "HeadlessEndpointRegistry",
      risk: "medium"
    }
  ],
  [
    "ServicesForBackendController.logging",
    {
      readiness: "implemented",
      implementation: "HeadlessLoggerFactory",
      risk: "low"
    }
  ],
  [
    "ServicesForBackendController.systemInfo",
    {
      readiness: "implemented",
      implementation: "createHeadlessSystemInfo",
      risk: "low"
    }
  ],
  [
    "LoadingStateSetup.loadingState",
    {
      readiness: "implemented",
      implementation: "HeadlessLoadingStateTracker",
      risk: "low"
    }
  ],
  [
    "LoadingStateSetup.store",
    {
      readiness: "implemented",
      implementation: "HeadlessLoadingStateTracker history/current-state store",
      risk: "low"
    }
  ],
  [
    "LoadingStateSetup.updateState",
    {
      readiness: "implemented",
      implementation: "HeadlessLoadingStateTracker.updateState",
      risk: "low"
    }
  ]
]);

const implementedExplicitFailureMembers = new Map<string, Omit<HeadlessBackendMemberReadinessReport, "member">>([
  [
    "CertificatePinRecoveryHandle.recoverCertificatePins",
    {
      readiness: "implemented",
      implementation: "HeadlessCertificatePinRecoveryHandle explicit failure",
      risk: "low"
    }
  ],
  [
    "ServicesForBackendController.electron",
    {
      readiness: "implemented",
      implementation: "createExplicitFailureProxy('electron')",
      risk: "medium"
    }
  ],
  [
    "ServicesForBackendController.media",
    {
      readiness: "implemented",
      implementation: "createExplicitFailureProxy('media')",
      risk: "medium"
    }
  ],
  [
    "ServicesForBackendController.notification",
    {
      readiness: "implemented",
      implementation: "createExplicitFailureProxy('notification')",
      risk: "medium"
    }
  ],
  [
    "ServicesForBackendController.systemDialog",
    {
      readiness: "implemented",
      implementation: "createExplicitFailureProxy('systemDialog')",
      risk: "medium"
    }
  ],
  [
    "ServicesForBackendController.webRtc",
    {
      readiness: "implemented",
      implementation: "createExplicitFailureProxy('webRtc')",
      risk: "medium"
    }
  ]
]);

const upstreamFactoryMembers = new Set([
  "FactoriesForBackend.compressor",
  "FactoriesForBackend.db",
  "FactoriesForBackend.fileStorage",
  "FactoriesForBackend.keyStorage",
  "FactoriesForBackend.tempFileStorage"
]);

export function assessHeadlessBackendServiceReadiness(
  contracts: HeadlessBackendContractInventory,
  factoryInventory?: HeadlessBackendFactoryInventory,
  options: HeadlessBackendServiceReadinessOptions = {}
): HeadlessBackendServiceReadinessReport {
  const factorySources = new Map(factoryInventory?.sources.map((source) => [source.member, source]));
  const members = contracts.requiredHeadlessImplementations.map((member) =>
    createMemberReadinessReport(member, factorySources, options.upstreamFactoryDelegationReady === true)
  );
  const implemented = members
    .filter((member) => member.readiness === "implemented")
    .map((member) => member.member)
    .sort();
  const pending = members
    .filter((member) => member.readiness !== "implemented")
    .map((member) => member.member)
    .sort();
  const unsafeNoopMembers = members
    .filter(
      (member) =>
        member.readiness === "explicit-failure-required" || implementedExplicitFailureMembers.has(member.member)
    )
    .map((member) => member.member)
    .sort();

  return {
    implementedMembers: implemented,
    pendingMembers: pending,
    unsafeNoopMembers,
    members,
    ready: pending.length === 0
  };
}

function createMemberReadinessReport(
  member: string,
  factorySources: ReadonlyMap<string, HeadlessBackendFactorySource>,
  upstreamFactoryDelegationReady: boolean
): HeadlessBackendMemberReadinessReport {
  const implemented = implementedMembers.get(member);
  if (implemented !== undefined) {
    return { member, ...implemented };
  }

  const explicitFailure = implementedExplicitFailureMembers.get(member);
  if (explicitFailure !== undefined) {
    return { member, ...explicitFailure };
  }

  if (upstreamFactoryMembers.has(member)) {
    const factorySource = factorySources.get(member);
    if (upstreamFactoryDelegationReady && factorySource?.available === true) {
      return {
        member,
        readiness: "implemented",
        implementation: `Headless runtime delegates to upstream ${factorySource.implementation} at ${factorySource.sourceFile}`,
        risk: "high"
      };
    }

    return {
      member,
      readiness: "upstream-factory-required",
      implementation:
        factorySource?.available === true
          ? `requires bridge adapter delegation to upstream ${factorySource.implementation} at ${factorySource.sourceFile}`
          : "requires delegation to the upstream Threema Desktop factory implementation",
      risk: "high"
    };
  }

  return {
    member,
    readiness: "bridge-adapter-required",
    implementation: "requires a bridge-owned headless adapter",
    risk: "medium"
  };
}

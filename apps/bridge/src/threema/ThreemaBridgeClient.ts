export interface ThreemaBridgeClient {
  hasIdentity(): Promise<boolean>;
  loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity>;
}

export interface ThreemaDesktopAdapterOptions {
  readonly profileDir: string;
  readonly backendHost?: {
    loadExistingIdentity(
      options: LoadExistingIdentityOptions & { readonly profileDir: string }
    ): Promise<LoadedThreemaIdentity>;
  };
}

export interface LoadExistingIdentityOptions {
  readonly keyStoragePassword: string;
}

export interface LoadedThreemaIdentity {
  readonly profileDir: string;
}

export class NoThreemaIdentityError extends Error {
  public constructor(profileDir: string) {
    super(`No Threema identity key storage exists in profile: ${profileDir}`);
    this.name = "NoThreemaIdentityError";
  }
}

export class ThreemaBackendIntegrationBlockedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ThreemaBackendIntegrationBlockedError";
  }
}

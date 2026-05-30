import { access } from "node:fs/promises";
import path from "node:path";
import {
  type LoadExistingIdentityOptions,
  NoThreemaIdentityError,
  type SendTextMessageOptions,
  type SentThreemaMessage,
  type StartPairingOptions,
  ThreemaBackendIntegrationBlockedError,
  type ThreemaBridgeClient,
  type ThreemaDesktopAdapterOptions
} from "./ThreemaBridgeClient.js";
import { HeadlessThreemaBackendHost } from "./HeadlessThreemaBackendHost.js";

const keyStoragePaths = [
  ["data", "keystorage.bin"],
  ["data", "keystorage.pb3"]
] as const;

export class ThreemaDesktopAdapter implements ThreemaBridgeClient {
  readonly #profileDir: string;
  readonly #backendHost: NonNullable<ThreemaDesktopAdapterOptions["backendHost"]>;

  public constructor(options: ThreemaDesktopAdapterOptions) {
    this.#profileDir = options.profileDir;
    this.#backendHost = options.backendHost ?? new HeadlessThreemaBackendHost();
  }

  public async hasIdentity(): Promise<boolean> {
    for (const keyStoragePath of keyStoragePaths) {
      if (await fileExists(path.join(this.#profileDir, ...keyStoragePath))) {
        return true;
      }
    }

    return false;
  }

  public async loadExistingIdentity(options: LoadExistingIdentityOptions) {
    if (!(await this.hasIdentity())) {
      throw new NoThreemaIdentityError(this.#profileDir);
    }

    return await this.#backendHost.loadExistingIdentity({ ...options, profileDir: this.#profileDir });
  }

  public async startPairing(options: StartPairingOptions) {
    return await this.#backendHost.startPairing({ ...options, profileDir: this.#profileDir });
  }

  public async sendTextMessage(_options: SendTextMessageOptions): Promise<SentThreemaMessage> {
    throw new ThreemaBackendIntegrationBlockedError("Matrix-to-Threema text sending is not wired yet");
  }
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

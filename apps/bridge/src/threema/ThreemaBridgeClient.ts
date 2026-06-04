export interface ThreemaBridgeClient {
  hasIdentity(): Promise<boolean>;
  loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity>;
  startPairing(options: StartPairingOptions): Promise<PairingResult>;
  sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage>;
  sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage>;
  backfillMessagesSince(sinceMs: number, maxMessages?: number): Promise<readonly BackfillMessage[]>;
  /**
   * Tear the Threema session down: close the connection and disable auto-reconnect. Safe to
   * call when no identity is loaded (no-op). After this the client must be reloaded before it
   * can send again.
   */
  disconnect(): Promise<void>;
}

export interface BackfillMessageMedia {
  readonly type: "image" | "video" | "audio" | "file";
  readonly mimeType: string;
  readonly fileName?: string;
  readonly caption?: string;
  readonly bytes: Buffer;
}

export interface BackfillMessage {
  readonly senderIdentity: string;
  readonly senderName?: string;
  readonly body?: string;
  readonly media?: BackfillMessageMedia;
  readonly groupName?: string;
  readonly conversationTag: string;
  readonly messageId: string;
  readonly receivedAt: Date;
}

export interface IncomingThreemaMessageEvent {
  readonly senderIdentity?: string;
  readonly senderName?: string;
  readonly body?: string;
  readonly media?: BackfillMessageMedia;
  readonly groupName?: string;
  readonly conversationTag: string;
  readonly messageId: string;
}

export interface ThreemaDesktopAdapterOptions {
  readonly profileDir: string;
  readonly ownerMatrixUserId?: string;
  readonly loginId?: string;
  readonly onIncomingMessage?: (message: IncomingThreemaMessageEvent) => void | Promise<void>;
  readonly onConnectionError?: (error: Error) => void;
  readonly backendHost?: {
    loadExistingIdentity(
      options: LoadExistingIdentityOptions & {
        readonly profileDir: string;
        readonly onIncomingMessage?: (message: IncomingThreemaMessageEvent) => void | Promise<void>;
        readonly onConnectionError?: (error: Error) => void;
      }
    ): Promise<LoadedThreemaIdentity>;
    startPairing(options: StartPairingOptions & { readonly profileDir: string }): Promise<PairingResult>;
  };
}

export interface LoadExistingIdentityOptions {
  readonly keyStoragePassword: string;
}

export interface LoadedThreemaIdentity {
  readonly profileDir: string;
  /** Closes the connection and disables auto-reconnect for this loaded identity. */
  readonly disconnect?: () => Promise<void>;
  readonly sendTextMessage?: (recipientIdentity: string, text: string) => Promise<{ messageId: string }>;
  readonly sendMediaMessage?: (
    recipientIdentity: string,
    media: BackfillMessageMedia
  ) => Promise<{ messageId: string }>;
  readonly sendGroupTextMessage?: (conversationTag: string, text: string) => Promise<{ messageId: string }>;
  readonly sendGroupMediaMessage?: (
    conversationTag: string,
    media: BackfillMessageMedia
  ) => Promise<{ messageId: string }>;
  readonly backfillMessagesSince?: (sinceMs: number, maxMessages?: number) => Promise<readonly BackfillMessage[]>;
}

export interface SendTextMessageOptions {
  readonly conversationId: string;
  readonly text: string;
}

export interface SendMediaMessageOptions {
  readonly conversationId: string;
  readonly media: BackfillMessageMedia;
}

export interface SentThreemaMessage {
  readonly threemaMessageId: string;
}

export interface StartPairingOptions {
  readonly keyStoragePassword: string;
  readonly onPairingState?: (state: PairingState) => void | Promise<void>;
}

export interface PairingResult {
  readonly profileDir: string;
  readonly states: readonly PairingState[];
}

export type PairingState =
  | { readonly state: "initializing" }
  | { readonly state: "oppf" }
  | { readonly state: "waiting-for-handshake"; readonly joinUri: string; readonly qrCode: PairingQrCode }
  | { readonly state: "nominated"; readonly rph: readonly number[]; readonly emojis: readonly PairingEmoji[] }
  | { readonly state: "syncing"; readonly phase: "receiving" | "loading" | "encrypting" | "restoring" }
  | { readonly state: "waiting-for-password" }
  | {
      readonly state: "waiting-for-old-profile-password";
      readonly previouslyEnteredPassword?: string;
      readonly type: "default" | "skipped" | "restoring";
    }
  | { readonly state: "restoration-identity-mismatch" }
  | { readonly state: "registered" }
  | { readonly state: "error"; readonly type: unknown; readonly message: string };

export interface PairingEmoji {
  readonly codepoints: readonly string[];
  readonly emoji: string;
}

export interface PairingQrCode {
  readonly payload: string;
  readonly svg: string;
  readonly terminal: string;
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

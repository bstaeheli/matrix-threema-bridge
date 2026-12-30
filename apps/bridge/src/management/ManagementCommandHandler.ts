import type { Logger } from "pino";
import type { DoublePuppetState } from "../matrix/DoublePuppet.js";
import { PairingStoppedError, type PairingState, type ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import type { UserBridgeSessionStatus } from "../session/BridgeSessionManager.js";
import type { ThreemaConnectionStatus } from "../session/ConnectionTracker.js";
import type { UserLoginStatus } from "../storage/user-logins.js";
import { describePairingFailure } from "../userMessage.js";

export interface ManagementCommandEvent {
  readonly roomId: string;
  readonly sender: string;
  readonly body: string;
}

export interface ManagementMessenger {
  sendNotice(roomId: string, body: string): Promise<void>;
  sendImage(roomId: string, image: ManagementImageMessage): Promise<void>;
}

export interface ManagementImageMessage {
  readonly body: string;
  readonly contentType: string;
  readonly data: string;
  readonly textFallback: string;
}

export interface ManagementCommandHandlerOptions {
  readonly commandPrefix: string;
  /** Bridge release version, shown in the status command. Defaults to "dev". */
  readonly bridgeVersion?: string;
  readonly clientForUser: (matrixUserId: string) => Promise<ThreemaBridgeClient>;
  readonly messenger: ManagementMessenger;
  readonly keyStoragePasswordForUser?: (matrixUserId: string) => Promise<string>;
  readonly statusForUser?: (matrixUserId: string) => Promise<ManagementUserStatus | undefined>;
  readonly stopPairingForUser?: (matrixUserId: string) => Promise<boolean>;
  readonly onPairingComplete?: (matrixUserId: string) => Promise<void>;
  readonly unpairUser?: (matrixUserId: string) => Promise<boolean>;
  readonly repairRoomsForUser?: (matrixUserId: string) => Promise<{ repairedCount: number }>;
  /**
   * Reset the portal for the room the command was sent in (#51): drop the portal↔room mapping so the
   * next inbound Threema message provisions a fresh room. Returns false when roomId is not one of the
   * sender's own portal rooms.
   */
  readonly resetPortalForRoom?: (matrixUserId: string, roomId: string) => Promise<boolean>;
  readonly logger?: Pick<Logger, "error">;
}

const SCAN_PATH =
  "Settings → Threema 2.0 for Desktop (Beta) → Add device. On Android, open Settings from the main menu (⋮).";

const INTERRUPTED = "Interrupted, the bridge is reconnecting. You do not have to do anything.";

const CONNECTION_STATUS: Record<ThreemaConnectionStatus | "unknown", string> = {
  connected: "Connected.",
  interrupted: INTERRUPTED,
  failing:
    "The connection keeps failing, so messages can be missing in both directions. If this does not end within a few " +
    "minutes, ask your bridge administrator to restart the bridge. After that, a notice in the chat names the " +
    "messages from Matrix that Threema never confirmed.",
  unknown: "The session is running, but the bridge does not know the state of the connection. Try again in a moment."
};

const DOUBLE_PUPPET_STATUS: Record<DoublePuppetState, string> = {
  enabled: "enabled",
  failed: "enabled, but the homeserver does not let the bridge act as you (see the bridge log)",
  disabled: "disabled (messages, reactions and read receipts from your own phone do not appear in Matrix)"
};

export interface ManagementUserStatus {
  readonly loginStatus: UserLoginStatus;
  readonly sessionStatus: UserBridgeSessionStatus;
  /** Of a running session. Undefined if it is not known. */
  readonly connection?: ThreemaConnectionStatus | undefined;
  /** Why the session ended for good, written for the user. */
  readonly endReason?: string;
  readonly reconnecting?: boolean;
  /** State of double puppeting for this user (#66, #81). Undefined = don't render the line. */
  readonly doublePuppet?: DoublePuppetState;
}

export class ManagementCommandHandler {
  readonly #commandPrefix: string;
  readonly #bridgeVersion: string;
  readonly #clientForUser: (matrixUserId: string) => Promise<ThreemaBridgeClient>;
  readonly #messenger: ManagementMessenger;
  readonly #keyStoragePasswordForUser: (matrixUserId: string) => Promise<string>;
  readonly #statusForUser: (matrixUserId: string) => Promise<ManagementUserStatus | undefined>;
  readonly #stopPairingForUser: (matrixUserId: string) => Promise<boolean>;
  readonly #onPairingComplete: (matrixUserId: string) => Promise<void>;
  readonly #unpairUser: (matrixUserId: string) => Promise<boolean>;
  readonly #repairRoomsForUser: (matrixUserId: string) => Promise<{ repairedCount: number }>;
  readonly #resetPortalForRoom: (matrixUserId: string, roomId: string) => Promise<boolean>;
  readonly #logger: ManagementCommandHandlerOptions["logger"];

  public constructor(options: ManagementCommandHandlerOptions) {
    this.#commandPrefix = options.commandPrefix;
    this.#bridgeVersion = options.bridgeVersion ?? "dev";
    this.#clientForUser = options.clientForUser;
    this.#messenger = options.messenger;
    this.#keyStoragePasswordForUser = options.keyStoragePasswordForUser ?? (() => Promise.resolve(""));
    this.#statusForUser = options.statusForUser ?? (() => Promise.resolve(undefined));
    this.#stopPairingForUser = options.stopPairingForUser ?? (() => Promise.resolve(false));
    this.#onPairingComplete = options.onPairingComplete ?? (() => Promise.resolve());
    this.#unpairUser = options.unpairUser ?? (() => Promise.resolve(false));
    this.#repairRoomsForUser = options.repairRoomsForUser ?? (() => Promise.resolve({ repairedCount: 0 }));
    this.#resetPortalForRoom = options.resetPortalForRoom ?? (() => Promise.resolve(false));
    this.#logger = options.logger;
  }

  public async handle(event: ManagementCommandEvent): Promise<boolean> {
    const command = this.#parseCommand(event.body);
    if (command === undefined) {
      return false;
    }

    if (command === "pair") {
      await this.#startPairing(event);
      return true;
    }

    if (command === "help") {
      await this.#sendHelp(event.roomId);
      return true;
    }

    if (command === "status") {
      await this.#sendStatus(event);
      return true;
    }

    if (command === "stop-pairing") {
      await this.#stopPairing(event);
      return true;
    }

    if (command === "unpair") {
      await this.#unpair(event);
      return true;
    }

    if (command === "repair-rooms") {
      await this.#repairRooms(event);
      return true;
    }

    if (command === "reset-portal") {
      await this.#resetPortal(event);
      return true;
    }

    await this.sendUnknownCommand(event.roomId);
    return true;
  }

  public async sendUnknownCommand(roomId: string): Promise<void> {
    await this.#messenger.sendNotice(roomId, `I don't know this command. Send \`${this.#commandPrefix} help\`.`);
  }

  /** Also true for the prefix alone, which works like `help`. */
  public hasPrefix(body: string): boolean {
    return `${normalize(body).toLowerCase()} `.startsWith(`${this.#commandPrefix.toLowerCase()} `);
  }

  /** The command in `body` as the user has to type it outside the management room. */
  public withPrefix(body: string): string {
    const command = this.#parseCommand(body);
    // Never suggest `unpair` for copying: the text may just start with that word.
    return `${this.#commandPrefix} ${command === undefined || command === "unpair" ? "help" : command}`;
  }

  /** Also true for ordinary text that starts with a command word, so the caller must check the room (#139). */
  public matches(body: string): boolean {
    return this.#parseCommand(body) !== undefined;
  }

  async #sendHelp(roomId: string): Promise<void> {
    await this.#messenger.sendNotice(
      roomId,
      [
        "Threema bridge commands:",
        `${this.#commandPrefix} help - show the available commands`,
        `${this.#commandPrefix} status - show whether Threema is connected, and what to do if not`,
        `${this.#commandPrefix} pair - link your Threema account (shows the QR code)`,
        `${this.#commandPrefix} stop-pairing - stop the linking that is running; an existing link stays`,
        `${this.#commandPrefix} unpair - unlink your Threema account and stop bridging`,
        `${this.#commandPrefix} repair-rooms - bring the bridge bot back into the rooms of your Threema chats`,
        `${this.#commandPrefix} reset-portal - send it in the room of a Threema chat: ends the bridging of this room, ` +
          "and the next message from Threema opens a new one"
      ].join("\n")
    );
  }

  async #sendStatus(event: ManagementCommandEvent): Promise<void> {
    const status = await this.#statusForUser(event.sender);
    await this.#messenger.sendNotice(
      event.roomId,
      [
        `Bridge version: ${this.#bridgeVersion}`,
        `Threema: ${status === undefined ? this.#notLinked() : this.#describeSession(status)}`,
        ...(status?.doublePuppet === undefined
          ? []
          : [`Double puppeting: ${DOUBLE_PUPPET_STATUS[status.doublePuppet]}`])
      ].join("\n")
    );
  }

  #notLinked(): string {
    return `Not linked yet. Send \`${this.#commandPrefix} pair\` to link your Threema account.`;
  }

  /** One sentence for the state, and what to do if it is not connected. */
  #describeSession({ loginStatus, sessionStatus, connection, endReason, reconnecting }: ManagementUserStatus): string {
    if (sessionStatus === "running") return CONNECTION_STATUS[connection ?? "unknown"];
    if (endReason !== undefined) return `Stopped. ${endReason}`;
    if (reconnecting === true) return INTERRUPTED;
    if (sessionStatus === "starting") return "Still starting, please wait a moment.";
    if (loginStatus === "created" || loginStatus === "pairing") return this.#notLinked();
    // After a restart, only the login status tells that the session ended for good.
    if (loginStatus === "error") {
      return `Stopped. Threema ended this session. Send \`${this.#commandPrefix} pair\` to link it again.`;
    }
    return "Stopped. Ask your bridge administrator: the bridge log has the reason.";
  }

  async #stopPairing(event: ManagementCommandEvent): Promise<void> {
    if (await this.#stopPairingForUser(event.sender)) {
      await this.#messenger.sendNotice(event.roomId, "Threema pairing was stopped.");
      return;
    }

    await this.#messenger.sendNotice(event.roomId, "No Threema pairing is running, or it is already being completed.");
  }

  async #unpair(event: ManagementCommandEvent): Promise<void> {
    if (await this.#unpairUser(event.sender)) {
      await this.#messenger.sendNotice(
        event.roomId,
        "✅ Threema session removed. If the Threema app on your phone still lists this bridge as a linked device, " +
          "remove it there too: a phone can link only two computers. " +
          `You can pair again with \`${this.#commandPrefix} pair\`.`
      );
      return;
    }

    await this.#messenger.sendNotice(event.roomId, "No Threema account is linked, so there is nothing to remove.");
  }

  async #resetPortal(event: ManagementCommandEvent): Promise<void> {
    const wasReset = await this.#resetPortalForRoom(event.sender, event.roomId);
    await this.#messenger.sendNotice(
      event.roomId,
      wasReset
        ? "✅ Portal reset. This room is no longer bridged — the next message from this contact will open a fresh room."
        : `Run \`${this.#commandPrefix} reset-portal\` inside one of your own portal rooms to reset it.`
    );
  }

  async #repairRooms(event: ManagementCommandEvent): Promise<void> {
    const { repairedCount } = await this.#repairRoomsForUser(event.sender);
    await this.#messenger.sendNotice(
      event.roomId,
      repairedCount > 0
        ? `✅ Repaired ${repairedCount} portal room(s) and ensured the bridge bot is present.`
        : "No portal rooms found to repair."
    );
  }

  async #startPairing(event: ManagementCommandEvent): Promise<void> {
    const client = await this.#clientForUser(event.sender);
    await this.#messenger.sendNotice(
      event.roomId,
      `Starting Threema pairing. Scan the QR code in the Threema app on your phone: ${SCAN_PATH}`
    );

    let qrCodeShown = false;
    let transferring = false;
    let failedState: Extract<PairingState, { state: "error" }> | undefined;
    try {
      await client.startPairing({
        keyStoragePassword: await this.#keyStoragePasswordForUser(event.sender),
        onPairingState: async (state) => {
          if (state.state === "error") {
            failedState = state; // reported once, below: startPairing() fails right after this
            return;
          }
          qrCodeShown ||= state.state === "waiting-for-handshake";
          if (state.state === "syncing" && !transferring) {
            transferring = true;
            await this.#messenger.sendNotice(event.roomId, "Phone connected, transferring data…");
          }
          await this.#sendPairingState(event.roomId, state);
        }
      });
    } catch (error) {
      if (error instanceof PairingStoppedError) return; // reported by stop-pairing or unpair
      this.#logger?.error({ err: error, matrixUserId: event.sender }, "Threema pairing failed");
      const commandPrefix = this.#commandPrefix;
      const reason = describePairingFailure({ error, state: failedState, qrCodeShown, commandPrefix });
      await this.#messenger.sendNotice(event.roomId, `❌ ${reason}`);
      return;
    }

    try {
      await this.#onPairingComplete(event.sender);
    } catch (error) {
      this.#logger?.error({ err: error, matrixUserId: event.sender }, "Could not start the session after the pairing");
      await this.#reportFailedStart(event);
      return;
    }
    await this.#messenger.sendNotice(event.roomId, "✅ Threema pairing successful! Session is now active.");
  }

  /** The pairing itself worked, so the user must not think that they have to repeat it. */
  async #reportFailedStart({ roomId, sender }: ManagementCommandEvent): Promise<void> {
    const command = `\`${this.#commandPrefix} status\``;
    let text = `❌ Your Threema account is linked, but the session did not start. Send ${command} to see why.`;
    try {
      const status = await this.#statusForUser(sender);
      if (status === undefined) return; // unpaired meanwhile
      if (status.reconnecting === true) {
        text =
          "✅ Your Threema account is linked. The session did not start at the first attempt, and the bridge tries it " +
          `again on its own. You do not have to pair again. Send ${command} to see when it is connected.`;
      }
    } catch (error) {
      this.#logger?.error({ err: error, matrixUserId: sender }, "Could not read the status after the pairing");
    }
    await this.#messenger.sendNotice(roomId, text);
  }

  async #sendPairingState(roomId: string, state: PairingState): Promise<void> {
    if (state.state === "waiting-for-handshake") {
      await this.#messenger.sendImage(roomId, {
        body: "Threema pairing QR code.svg",
        contentType: "image/svg+xml",
        data: state.qrCode.svg,
        textFallback: `Scan this QR code in the Threema app on your phone: ${SCAN_PATH}`
      });
      return;
    }

    if (state.state === "nominated") {
      const displayEmojis = state.emojis
        .slice(0, 3)
        .map((emoji) => emoji.emoji)
        .join(" ");
      await this.#messenger.sendNotice(roomId, `Select the matching emoji set on the phone: ${displayEmojis}`);
    }
  }

  #parseCommand(body: string): string | undefined {
    const normalized = normalize(body);
    if (this.hasPrefix(body)) {
      const command = normalized
        .slice(this.#commandPrefix.length + 1)
        .split(" ")[0]!
        .toLowerCase();
      return command === "" ? "help" : command;
    }

    // Only in management rooms, see matches()
    const bare = normalized.split(" ")[0]?.toLowerCase();
    if (bare !== undefined && this.#knownCommands.has(bare)) {
      return bare;
    }

    return undefined;
  }

  readonly #knownCommands = new Set([
    "pair",
    "help",
    "status",
    "stop-pairing",
    "unpair",
    "repair-rooms",
    "reset-portal"
  ]);
}

function normalize(body: string): string {
  return body.trim().replace(/\s+/g, " ");
}

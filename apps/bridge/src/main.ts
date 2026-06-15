import { access, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pino, { type Logger } from "pino";
import { ZodError } from "zod";
import { createAllowedUserMatcher, loadConfig, type BridgeConfig } from "./config.js";
import { BOT_AVATAR_CONTENT_TYPE, BOT_AVATAR_FILENAME, BOT_AVATAR_PNG, BOT_DISPLAY_NAME } from "./botProfile.js";
import { ManagementCommandHandler } from "./management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "./matrix/AppServiceTextMessageRouter.js";
import {
  isBridgeGhostUser,
  MatrixAppServiceMessenger,
  MatrixAppServiceRoomService,
  MatrixAppServiceRuntime
} from "./matrix/MatrixAppServiceRuntime.js";
import { createMatrixAppServiceRegistrationYaml } from "./matrix/MatrixAppServiceRegistration.js";
import { MembershipCache, runMatrixAppServiceBridge } from "./matrix/MatrixAppServiceBridgeServer.js";
import { ThreemaIncomingTextRouter } from "./matrix/ThreemaIncomingTextRouter.js";
import { SpaceManager } from "./matrix/SpaceManager.js";
import { ManagementRoomManager } from "./matrix/ManagementRoomManager.js";
import { BridgeSessionManager } from "./session/BridgeSessionManager.js";
import { GracefulShutdown } from "./session/GracefulShutdown.js";
import { PostgresBridgeDatabase } from "./storage/PostgresBridgeDatabase.js";
import { SqlBridgeEventStore } from "./storage/SqlBridgeEventStore.js";
import { SqlReactionStore } from "./storage/SqlReactionStore.js";
import { SqliteBridgeDatabase } from "./storage/SqliteBridgeDatabase.js";
import { SqlPortalStore } from "./storage/SqlPortalStore.js";
import { SqlRemoteUserStore } from "./storage/SqlRemoteUserStore.js";
import { SqlUserLoginStore } from "./storage/SqlUserLoginStore.js";
import { createGhostMatrixUserId } from "./storage/remote-users.js";
import type { SqlExecutor } from "./storage/sql.js";
import type { ThreemaBridgeClient } from "./threema/ThreemaBridgeClient.js";
import { prebuildHeadlessRuntimeArtifact } from "./threema/HeadlessThreemaBackendHost.js";
import { ChildWorkerClient } from "./worker/ChildWorkerClient.js";
import { ReconnectSupervisor } from "./session/ReconnectSupervisor.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const defaultConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml");
const exampleConfigPath = path.join(workspaceRoot, "dev", "config", "bridge.dev.yaml.example");

// Bridge release version, injected at image build time via the BRIDGE_VERSION
// build-arg/env. Falls back to "dev" for local runs. This is the bridge's own
// version and is intentionally separate from the Threema client BUILD_VERSION.
const BRIDGE_VERSION = process.env.BRIDGE_VERSION ?? "dev";

function createLogger(level = "info") {
  return pino({
    level,
    serializers: {
      err: pino.stdSerializers.err
    },
    redact: {
      paths: [
        "database.uri",
        "config.database.uri",
        "appservice.asToken",
        "appservice.hsToken",
        "appservice.as_token",
        "appservice.hs_token",
        "config.appservice.as_token",
        "config.appservice.hs_token",
        "joinUri",
        "qrCode.payload",
        "qrCode.svg",
        "qrCode.terminal"
      ],
      remove: true
    }
  });
}

async function resolveConfigPath(): Promise<string> {
  if (process.env.BRIDGE_CONFIG !== undefined) {
    return process.env.BRIDGE_CONFIG;
  }

  try {
    await access(defaultConfigPath);
    return defaultConfigPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return exampleConfigPath;
}

function hasArgument(name: string): boolean {
  return process.argv.includes(name);
}

async function openDatabase(
  config: BridgeConfig,
  logger: Logger
): Promise<SqlExecutor & { close(): void | Promise<void>; migrate(): Promise<void> }> {
  if (config.database.type === "sqlite") {
    return await SqliteBridgeDatabase.open(config.database.uri);
  }
  return await PostgresBridgeDatabase.connect({ connectionString: config.database.uri, logger });
}

async function main(): Promise<void> {
  const configPath = await resolveConfigPath();
  const bootstrapLogger = createLogger();

  try {
    const config = await loadConfig(configPath);
    const logger = createLogger(config.logging.level);

    // --generate-registration: write AppService registration YAML and exit
    if (hasArgument("--generate-registration")) {
      const registrationYaml = createMatrixAppServiceRegistrationYaml({
        id: config.appservice.id,
        homeserverToken: config.appservice.hs_token,
        appserviceToken: config.appservice.as_token,
        senderLocalpart: config.appservice.sender_localpart,
        homeserverDomain: config.homeserver.domain,
        url: config.appservice.address,
        // Enable ephemeral m.receipt delivery so Matrix read receipts can reach Threema.
        pushEphemeral: config.bridge.features.read_receipts
      });
      const registrationPath = path.resolve(workspaceRoot, config.appservice.registration);
      await writeFile(registrationPath, registrationYaml, "utf8");
      logger.info({ registrationPath }, "AppService registration file written");
      return;
    }

    // Default mode: serve as AppService bridge
    logger.info(
      {
        version: BRIDGE_VERSION,
        configPath,
        homeserverDomain: config.homeserver.domain,
        appservicePort: config.appservice.port,
        threemaEnvironment: config.threema.environment,
        databaseType: config.database.type
      },
      "Matrix-Threema bridge starting"
    );

    // --- Key-storage password (fail-fast) ---
    // This secret encrypts every user's Threema key storage at rest. An empty
    // value would leave identities effectively unencrypted, so refuse to start
    // rather than silently degrade security.
    const keyStoragePassword = process.env.THREEMA_KEY_STORAGE_PASSWORD ?? "";
    if (keyStoragePassword === "") {
      bootstrapLogger.error(
        "THREEMA_KEY_STORAGE_PASSWORD is not set. Refusing to start: an empty key-storage password leaves Threema identities unencrypted at rest."
      );
      process.exitCode = 1;
      return;
    }

    // --- Database ---
    const database = await openDatabase(config, logger);
    await database.migrate();
    logger.info("Database migrated");

    // --- Stores ---
    const userLoginStore = new SqlUserLoginStore({
      executor: database,
      profileRoot: config.profiles_dir
    });
    const portalStore = new SqlPortalStore({ executor: database });
    const remoteUserStore = new SqlRemoteUserStore({
      executor: database,
      homeserverDomain: config.homeserver.domain
    });
    const eventStore = new SqlBridgeEventStore({ executor: database, dialect: config.database.type });
    const reactionStore = new SqlReactionStore({ executor: database, dialect: config.database.type });

    // --- Session Manager ---
    // The Threema backend runs in a forked child process per login (one backend
    // per OS process is a hard vendor constraint — see ARC-08). The parent owns
    // no backend; clientFactory builds a ChildWorkerClient that forks the worker
    // and proxies over IPC.

    // The incoming text router is created after the deferred intent provider,
    // but the clientFactory closure only uses it at runtime (after bridge start).
    let incomingText: ThreemaIncomingTextRouter;

    // reconnectSupervisor re-forks a login's session child with exponential
    // backoff on connection loss. Forward-referenced by the clientFactory
    // closure (used only at runtime); assigned right after sessionManager.
    let reconnectSupervisor: ReconnectSupervisor;

    const clientFactory = (login: {
      profileDir: string;
      ownerMatrixUserId: string;
      loginId: string;
    }): ThreemaBridgeClient =>
      new ChildWorkerClient({
        loginId: login.loginId,
        profileDir: login.profileDir,
        environment: config.threema.environment,
        tlsPinning: config.threema.tls_pinning,
        logger,
        onIncomingMessage: (message) => {
          if (message.senderIdentity === undefined) {
            return;
          }
          const isGroup = message.conversationTag.startsWith("group-");
          if (message.media !== undefined) {
            if (isGroup && message.groupName !== undefined) {
              logger.info(
                {
                  loginId: login.loginId,
                  from: message.senderIdentity,
                  tag: message.conversationTag,
                  mimeType: message.media.mimeType
                },
                "Routing incoming Threema group media to Matrix"
              );
              void incomingText
                .routeIncomingGroupMedia({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaMessageId: message.messageId,
                  threemaConversationId: message.conversationTag,
                  senderThreemaIdentity: message.senderIdentity,
                  senderName: message.senderName,
                  senderAvatarBytes: message.senderAvatarBytes,
                  groupName: message.groupName,
                  groupMembers: message.groupMembers,
                  groupAvatarBytes: message.groupAvatarBytes,
                  media: message.media
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to route incoming Threema group media to Matrix"
                  );
                });
            } else if (!isGroup) {
              logger.info(
                {
                  loginId: login.loginId,
                  from: message.senderIdentity,
                  tag: message.conversationTag,
                  mimeType: message.media.mimeType
                },
                "Routing incoming Threema media to Matrix"
              );
              void incomingText
                .routeIncomingMedia({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaMessageId: message.messageId,
                  threemaConversationId: message.conversationTag,
                  senderThreemaIdentity: message.senderIdentity,
                  senderName: message.senderName,
                  senderAvatarBytes: message.senderAvatarBytes,
                  media: message.media
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to route incoming Threema media to Matrix"
                  );
                });
            }
          } else if (message.body !== undefined) {
            if (isGroup && message.groupName !== undefined) {
              logger.info(
                { loginId: login.loginId, from: message.senderIdentity, tag: message.conversationTag },
                "Routing incoming Threema group text to Matrix"
              );
              void incomingText
                .routeIncomingGroupText({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaMessageId: message.messageId,
                  threemaConversationId: message.conversationTag,
                  senderThreemaIdentity: message.senderIdentity,
                  senderName: message.senderName,
                  senderAvatarBytes: message.senderAvatarBytes,
                  groupName: message.groupName,
                  groupMembers: message.groupMembers,
                  groupAvatarBytes: message.groupAvatarBytes,
                  text: message.body
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to route incoming Threema group text to Matrix"
                  );
                });
            } else if (!isGroup) {
              logger.info(
                { loginId: login.loginId, from: message.senderIdentity, tag: message.conversationTag },
                "Routing incoming Threema text to Matrix"
              );
              void incomingText
                .routeIncomingText({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaMessageId: message.messageId,
                  threemaConversationId: message.conversationTag,
                  senderThreemaIdentity: message.senderIdentity,
                  senderName: message.senderName,
                  senderAvatarBytes: message.senderAvatarBytes,
                  text: message.body
                })
                .catch((error) => {
                  logger.error({ err: error, login: login.loginId }, "Failed to route incoming Threema text to Matrix");
                });
            }
          } else {
            logger.warn(
              {
                loginId: login.loginId,
                messageId: message.messageId,
                tag: message.conversationTag,
                from: message.senderIdentity,
                hasBody: message.body !== undefined,
                hasMedia: message.media !== undefined
              },
              "Incoming Threema message dropped (no media, no body)"
            );
          }
        },
        onIncomingReaction: config.bridge.features.reactions
          ? (reaction) => {
              logger.info(
                {
                  loginId: login.loginId,
                  from: reaction.senderIdentity,
                  tag: reaction.conversationTag,
                  action: reaction.action
                },
                "Routing incoming Threema reaction to Matrix"
              );
              void incomingText
                .routeIncomingReaction({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaConversationId: reaction.conversationTag,
                  senderThreemaIdentity: reaction.senderIdentity,
                  targetThreemaMessageId: reaction.targetMessageId,
                  emoji: reaction.emoji,
                  action: reaction.action
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to route incoming Threema reaction to Matrix"
                  );
                });
            }
          : undefined,
        onIncomingReadReceipt: config.bridge.features.read_receipts
          ? (receipt) => {
              void incomingText
                .routeIncomingReadReceipt({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaConversationId: receipt.conversationTag,
                  threemaMessageId: receipt.messageId
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to route incoming Threema read receipt to Matrix"
                  );
                });
            }
          : undefined,
        onConnectionError: (error) => {
          logger.warn({ err: error, loginId: login.loginId }, "Threema connection error — scheduling reconnect");
          reconnectSupervisor.notifyConnectionLost({
            ownerMatrixUserId: login.ownerMatrixUserId,
            loginId: login.loginId
          });
        }
      });

    const sessionManager = new BridgeSessionManager({
      logins: userLoginStore,
      clientFactory,
      keyStoragePasswordForLogin: () => Promise.resolve(keyStoragePassword)
    });

    reconnectSupervisor = new ReconnectSupervisor({
      reconnect: async ({ ownerMatrixUserId, loginId }) => {
        await sessionManager.reconnectSession(ownerMatrixUserId, loginId);
      },
      logger
    });

    // --- Matrix Bot identity ---
    const botUserId = `@${config.appservice.sender_localpart}:${config.homeserver.domain}`;
    const isAllowedUser = createAllowedUserMatcher(config.bridge.allowed_users);
    const isGhostUser = (matrixUserId: string) => isBridgeGhostUser(config.homeserver.domain, matrixUserId);

    // --- Placeholder intent provider (real intents come from bridge lib) ---
    // We'll use the bridge's getIntent after it starts, but we need the runtime before run()
    // So we use a deferred approach.
    let bridgeInstance: Awaited<ReturnType<typeof runMatrixAppServiceBridge>> | undefined;

    const deferredIntentProvider = {
      getIntent(matrixUserId?: string) {
        if (bridgeInstance === undefined) {
          throw new Error("Bridge not yet started");
        }
        const intent = matrixUserId === undefined ? bridgeInstance.getIntent() : bridgeInstance.getIntent(matrixUserId);
        return {
          async sendEvent(roomId: string, eventType: string, content: Record<string, unknown>) {
            await intent.ensureRegistered();
            return await intent.sendEvent(roomId, eventType, content);
          },
          async createRoom(options: {
            invite: readonly string[];
            is_direct?: boolean;
            preset: string;
            name: string;
            creation_content?: Record<string, unknown>;
            power_level_content_override?: Record<string, unknown>;
          }) {
            await intent.ensureRegistered();
            return await intent.createRoom({
              createAsClient: true,
              options: {
                invite: [...options.invite],
                ...(options.is_direct !== undefined && { is_direct: options.is_direct }),
                preset: options.preset,
                name: options.name,
                ...(options.creation_content !== undefined && { creation_content: options.creation_content }),
                ...(options.power_level_content_override !== undefined && {
                  power_level_content_override: options.power_level_content_override
                })
              }
            });
          },
          async uploadContent(data: string | Buffer, opts: { name: string; type: string }) {
            await intent.ensureRegistered();
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
            const uploaded = await intent.uploadContent(buf, {
              name: opts.name,
              type: opts.type
            });
            return { content_uri: uploaded };
          },
          async register() {
            // Force a real /register call. The bot's (sender_localpart) intent
            // is otherwise assumed pre-registered and never actually creates the
            // user/profile row, which makes later profile writes fail.
            await intent.ensureRegistered(true);
          },
          async setDisplayName(displayName: string) {
            await intent.ensureRegistered();
            await intent.setDisplayName(displayName);
          },
          async setAvatarUrl(url: string) {
            await intent.ensureRegistered();
            await intent.setAvatarUrl(url);
          },
          async getProfileInfo() {
            await intent.ensureRegistered();
            return await intent.getProfileInfo(intent.userId);
          },
          async setRoomName(roomId: string, name: string) {
            await intent.ensureRegistered();
            await intent.sendStateEvent(roomId, "m.room.name", "", { name });
          },
          async setRoomAvatar(roomId: string, avatarUrl: string, extraContent?: Readonly<Record<string, unknown>>) {
            await intent.ensureRegistered();
            // sendStateEvent instead of intent.setRoomAvatar so extraContent (avatar hash) survives.
            // An empty avatarUrl removes the avatar: per spec the url key is omitted then.
            const content = avatarUrl === "" ? { ...extraContent } : { url: avatarUrl, ...extraContent };
            await intent.sendStateEvent(roomId, "m.room.avatar", "", content);
          },
          async getRoomAvatarContent(roomId: string) {
            await intent.ensureRegistered();
            try {
              return (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(roomId, "m.room.avatar", "")) as
                | Record<string, unknown>
                | undefined;
            } catch {
              return undefined; // no avatar set yet
            }
          },
          async getRoomStateContent(roomId: string, eventType: string, stateKey: string) {
            await intent.ensureRegistered();
            try {
              return (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(roomId, eventType, stateKey)) as
                | Record<string, unknown>
                | undefined;
            } catch {
              return undefined; // state not set / not readable
            }
          },
          async getJoinedMembers(roomId: string) {
            await intent.ensureRegistered();
            try {
              return await intent.botSdkIntent.underlyingClient.getJoinedRoomMembers(roomId);
            } catch {
              return []; // not in the room / unreadable
            }
          },
          async invite(roomId: string, target: string) {
            await intent.ensureRegistered();
            await intent.invite(roomId, target);
          },
          async kick(roomId: string, target: string) {
            await intent.ensureRegistered();
            await intent.kick(roomId, target);
          },
          async join(roomIdOrAlias: string) {
            await intent.ensureRegistered();
            await intent.join(roomIdOrAlias);
          },
          async leave(roomId: string) {
            await intent.ensureRegistered();
            await intent.leave(roomId);
          },
          async getRoomMembership(roomId: string, userId: string) {
            await intent.ensureRegistered();
            try {
              const member = (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(
                roomId,
                "m.room.member",
                userId
              )) as { membership?: string } | undefined;
              return member?.membership;
            } catch {
              return undefined; // not in the room / no state yet — caller decides what to do
            }
          },
          async redactEvent(roomId: string, eventId: string) {
            await intent.ensureRegistered();
            await intent.botSdkIntent.underlyingClient.redactEvent(roomId, eventId);
          },
          async sendReadReceipt(roomId: string, eventId: string) {
            await intent.ensureRegistered();
            await intent.sendReadReceipt(roomId, eventId);
          },
          async sendRoomState(
            roomId: string,
            eventType: string,
            stateKey: string,
            content: Readonly<Record<string, unknown>>
          ) {
            await intent.ensureRegistered();
            await intent.sendStateEvent(roomId, eventType, stateKey, content);
          }
        };
      }
    };

    const messenger = new MatrixAppServiceMessenger({ intents: deferredIntentProvider, botUserId });
    const roomService = new MatrixAppServiceRoomService({
      intents: deferredIntentProvider,
      botMatrixUserId: botUserId
    });

    const spaceManager = new SpaceManager({
      logins: userLoginStore,
      rooms: roomService,
      homeserverDomain: config.homeserver.domain,
      enabled: config.spaces.enabled,
      nameTemplate: config.spaces.name_template
    });

    // --- Management room provisioning (#43) ---
    const managementRoomManager = new ManagementRoomManager({
      logins: userLoginStore,
      rooms: roomService,
      messenger,
      resolveDefaultLoginId: async (ownerMatrixUserId) =>
        (await sessionManager.getOrCreateDefaultLogin(ownerMatrixUserId)).loginId,
      roomName: config.bridge.management_room_text.name,
      welcomeText: config.bridge.management_room_text.welcome,
      onManagementRoomReady: ({ ownerMatrixUserId, loginId }) =>
        spaceManager.ensureManagementRoomInSpace({ ownerMatrixUserId, loginId })
    });

    // --- Incoming text router (assigned to the closure variable used by clientFactory) ---
    incomingText = new ThreemaIncomingTextRouter({
      portals: portalStore,
      remoteUsers: remoteUserStore,
      matrixRooms: roomService,
      events: eventStore,
      reactions: reactionStore,
      displaynameTemplate: config.bridge.displayname_template,
      spaces: spaceManager
    });

    // --- Management Commands ---
    const managementCommands = new ManagementCommandHandler({
      commandPrefix: config.bridge.command_prefix,
      bridgeVersion: BRIDGE_VERSION,
      clientForUser: async (matrixUserId) => {
        const login = await sessionManager.getOrCreateDefaultLogin(matrixUserId);
        return await sessionManager.getClient(matrixUserId, login.loginId);
      },
      messenger,
      keyStoragePasswordForUser: () => Promise.resolve(keyStoragePassword),
      statusForUser: async (matrixUserId) => {
        const status = await sessionManager.getStatus(matrixUserId);
        if (status === undefined) return undefined;
        return {
          loginId: status.loginId,
          loginStatus: status.loginStatus,
          sessionStatus: status.sessionStatus,
          lastError: status.lastError
        };
      },
      onPairingComplete: async (matrixUserId) => {
        const snapshot = await sessionManager.completePairing(matrixUserId);
        logger.info({ loginId: snapshot.loginId, matrixUserId }, "Pairing completed, session started");
      },
      unpairUser: async (matrixUserId) => {
        return await sessionManager.unpairUser(matrixUserId);
      },
      repairRoomsForUser: async (matrixUserId) => {
        const logins = await userLoginStore.listUserLogins(matrixUserId);
        let repairedCount = 0;
        for (const login of logins) {
          const portals = await portalStore.listPortalsForLogin(login.ownerMatrixUserId, login.loginId);
          for (const portal of portals) {
            try {
              if (bridgeInstance === undefined) continue;
              const inviterGhostUserId = ghostUserIdForConversation(
                portal.threemaConversationId,
                config.homeserver.domain
              );
              if (inviterGhostUserId === undefined) {
                logger.warn(
                  { roomId: portal.matrixRoomId, threemaConversationId: portal.threemaConversationId },
                  "repair-rooms: could not determine inviter ghost user for portal"
                );
                continue;
              }

              const botIntent = bridgeInstance.getIntent();
              const ghostIntent = bridgeInstance.getIntent(inviterGhostUserId);
              await botIntent.ensureRegistered();
              await ghostIntent.ensureRegistered();

              let inviteError: unknown;
              try {
                await ghostIntent.invite(portal.matrixRoomId, botUserId);
              } catch (error) {
                inviteError = error;
              }

              try {
                await botIntent.join(portal.matrixRoomId);
              } catch (error) {
                throw inviteError ?? error;
              }

              // Back-fill bot power so it can write m.space.parent in older portals (#44).
              await roomService.ensureBotPowerInRoom(portal.matrixRoomId, inviterGhostUserId).catch(() => {});
              repairedCount++;
            } catch (err) {
              logger.warn({ err, roomId: portal.matrixRoomId }, "repair-rooms: failed to join room");
            }
          }
        }

        return { repairedCount };
      },
      resetPortalForRoom: async (matrixUserId, roomId) => {
        const portal = await portalStore.getPortalByMatrixRoomId(roomId);
        if (portal === undefined || portal.ownerMatrixUserId !== matrixUserId) {
          return false;
        }
        await portalStore.deletePortal(portal.ownerMatrixUserId, portal.loginId, portal.threemaConversationId);
        logger.info(
          { roomId, loginId: portal.loginId, threemaConversationId: portal.threemaConversationId },
          "reset-portal: dropped portal mapping; next inbound message will provision a fresh room"
        );
        return true;
      }
    });

    // --- Outgoing text router ---
    const outgoingText = new AppServiceTextMessageRouter({
      portals: portalStore,
      clients: sessionManager,
      events: eventStore,
      reactions: reactionStore,
      downloadMatrixContent: async (mxcUrl) => {
        if (bridgeInstance === undefined) {
          throw new Error("Matrix bridge is not running yet");
        }
        const intent = bridgeInstance.getIntent();
        await intent.ensureRegistered();
        return await intent.botSdkIntent.underlyingClient.downloadContent(mxcUrl);
      }
    });

    // --- AppService Runtime ---
    const runtime = new MatrixAppServiceRuntime({
      botUserId,
      isAllowedUser,
      isGhostUser,
      managementCommands,
      outgoingText,
      failureMessenger: messenger,
      features: {
        reactions: config.bridge.features.reactions,
        readReceipts: config.bridge.features.read_receipts
      },
      managementRooms: managementRoomManager
    });

    // --- Start AppService Bridge ---
    const registrationPath = path.resolve(workspaceRoot, config.appservice.registration);

    const membershipCache = new MembershipCache();
    bridgeInstance = await runMatrixAppServiceBridge({
      registration: registrationPath,
      homeserverUrl: config.homeserver.address,
      domain: config.homeserver.domain,
      runtime,
      port: config.appservice.port,
      hostname: config.appservice.hostname,
      isBridgeManagedUser: (userId) => isGhostUser(userId) || userId === botUserId,
      botUserId,
      membershipCache
    });

    logger.info(
      { port: config.appservice.port, hostname: config.appservice.hostname },
      "AppService bridge HTTP listener started"
    );

    // --- Pre-warm the appservice-bridge membership cache ---
    // Intent._ensureJoined issues a raw AS /join the first time each (room, ghost) pair acts
    // after a restart (the cache starts empty). That redundant join rewrites m.room.member
    // without displayname/avatar — clients render it as "changed their display name" noise.
    // Seed every joined ghost/bot membership from homeserver state instead (best-effort).
    try {
      const botClient = bridgeInstance.getIntent(botUserId).botSdkIntent.underlyingClient;
      const joinedRooms = await botClient.getJoinedRooms();
      let seededMembers = 0;
      for (const roomId of joinedRooms) {
        try {
          const members = await botClient.getJoinedRoomMembers(roomId);
          for (const userId of members) {
            if (isGhostUser(userId) || userId === botUserId) {
              membershipCache.setMemberEntry(roomId, userId, "join", {});
              seededMembers += 1;
            }
          }
        } catch {
          // Best-effort per room — a single unreadable room must not block startup.
        }
      }
      logger.info({ rooms: joinedRooms.length, members: seededMembers }, "Pre-warmed AppService membership cache");
    } catch (error) {
      logger.warn({ err: error }, "Could not pre-warm AppService membership cache");
    }

    // --- Health endpoint ---
    bridgeInstance.addAppServicePath({
      method: "GET",
      path: "/health",
      authenticate: false,
      handler: (_req, res) => {
        // Unauthenticated liveness probe: do not disclose the version here.
        res.status(200).json({ ok: true });
      }
    });

    // --- Ensure management bot profile (display name + avatar) ---
    // Applied on every startup so existing installs pick up the bundled avatar
    // and name on their next restart/upgrade — no operator action required.
    // Idempotent and leak-free: we read the current profile first and only
    // write when something is missing or changed, so the bundled icon is
    // uploaded at most once (not on every restart). Best-effort: a transient
    // homeserver hiccup here must not prevent the bridge from starting.
    try {
      const botIntent = deferredIntentProvider.getIntent(botUserId);
      const desiredDisplayName = config.appservice.bot_displayname ?? BOT_DISPLAY_NAME;

      // Force-register the bot first. Unlike ghost users, the AS sender is
      // assumed pre-registered, so its user/profile row is never created — and
      // a profile write against a missing row fails (Synapse even 500s on it).
      await botIntent.register();

      // Read the current profile so we only write what's missing/changed. A
      // homeserver returns 404 when the bot has no profile row yet (fresh
      // install — the common case): treat that as an empty profile and fall
      // through to set both fields, rather than aborting the whole step.
      let currentProfile: { readonly displayname?: string; readonly avatar_url?: string } = {};
      try {
        currentProfile = await botIntent.getProfileInfo();
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode !== 404) throw error;
      }

      if (currentProfile.displayname !== desiredDisplayName) {
        await botIntent.setDisplayName(desiredDisplayName);
        logger.info({ displayName: desiredDisplayName }, "Set management bot display name");
      }

      if (config.appservice.bot_avatar !== undefined) {
        // Explicit mxc:// override: apply only when it differs from the current avatar.
        if (currentProfile.avatar_url !== config.appservice.bot_avatar) {
          await botIntent.setAvatarUrl(config.appservice.bot_avatar);
          logger.info({ avatarUrl: config.appservice.bot_avatar }, "Set management bot avatar (configured)");
        }
      } else if (!currentProfile.avatar_url) {
        // No override and no avatar yet: upload the bundled Threema icon once.
        const uploaded = await botIntent.uploadContent(BOT_AVATAR_PNG, {
          name: BOT_AVATAR_FILENAME,
          type: BOT_AVATAR_CONTENT_TYPE
        });
        await botIntent.setAvatarUrl(uploaded.content_uri);
        logger.info({ avatarUrl: uploaded.content_uri }, "Set management bot avatar (bundled)");
      }
    } catch (error) {
      logger.warn({ err: error }, "Failed to set management bot profile (continuing without it)");
    }

    // --- Prebuild the headless runtime artifact once (WI-9) ---
    // Each forked worker then imports this prebuilt .mjs instead of re-bundling the vendor
    // source. Best-effort: on failure, workers fall back to building per-process. Children
    // inherit BRIDGE_RUNTIME_ARTIFACT via the forked env (ChildWorkerClient spreads process.env).
    let runtimeArtifactDir: string | undefined;
    try {
      const artifactPath = await prebuildHeadlessRuntimeArtifact({
        environment: config.threema.environment,
        logger
      });
      process.env.BRIDGE_RUNTIME_ARTIFACT = artifactPath;
      runtimeArtifactDir = path.dirname(artifactPath);
      logger.info({ artifactPath }, "Prebuilt headless runtime artifact for workers");
    } catch (error) {
      logger.warn({ err: error }, "Failed to prebuild runtime artifact; workers will build per-process");
    }

    // --- Restore stored sessions ---
    const restoredSessions = await sessionManager.startStoredSessions();
    const running = restoredSessions.filter((s) => s.sessionStatus === "running");
    const failed = restoredSessions.filter((s) => s.sessionStatus === "error");
    if (running.length > 0) {
      logger.info({ count: running.length }, "Restored stored Threema sessions");
    }
    for (const f of failed) {
      logger.error({ loginId: f.loginId, error: f.lastError }, "Failed to restore Threema session");
    }

    // --- Backfill: file each login's pre-existing portals into its personal space (#27) ---
    // Lazy space creation only catches portals created from now on; this pass adopts portals
    // that already existed (e.g. from before the feature shipped) into the space on boot. The
    // own Threema ID was persisted by startStoredSessions above, so the space gets named
    // correctly. Idempotent: SpaceManager reuses a persisted space_room_id and dedups children.
    if (config.spaces.enabled) {
      for (const session of running) {
        void (async () => {
          const portals = await portalStore.listPortalsForLogin(session.ownerMatrixUserId, session.loginId);
          for (const portal of portals) {
            // Back-fill bot power so the m.space.parent write below can succeed in older portals
            // where the bot is still PL 0 (#44). The portal's creator ghost re-keys the levels.
            const ghostUserId = ghostUserIdForConversation(portal.threemaConversationId, config.homeserver.domain);
            if (ghostUserId !== undefined) {
              await roomService.ensureBotPowerInRoom(portal.matrixRoomId, ghostUserId).catch(() => {});
            }
            await spaceManager
              .ensurePortalInSpace({
                ownerMatrixUserId: session.ownerMatrixUserId,
                loginId: session.loginId,
                portalRoomId: portal.matrixRoomId
              })
              .catch(() => {});
          }
        })().catch(() => {});
      }
    }

    // --- Ensure each running login has an unencrypted management room (#43) ---
    // New users get one via the invite flow; this pass gives already-paired users (whose original
    // chat with the bot may be encrypted and unreadable) a usable bridge-owned room on boot.
    // Idempotent: ManagementRoomManager reuses a persisted, still-usable management_room_id.
    for (const session of running) {
      void managementRoomManager
        .ensureManagementRoom({ ownerMatrixUserId: session.ownerMatrixUserId, loginId: session.loginId })
        .catch((err) => logger.warn({ err, loginId: session.loginId }, "Failed to ensure management room"));
    }

    // --- Backfill offline messages for running sessions ---
    for (const session of running) {
      void (async () => {
        try {
          const client = await sessionManager.getClient(session.ownerMatrixUserId, session.loginId);
          const anchor = await eventStore.getLatestEventTimestamp(session.ownerMatrixUserId, session.loginId);
          // Default backfill window: 7 days if no prior events exist
          const sinceMs = anchor?.getTime() ?? Date.now() - 7 * 24 * 3600 * 1000;
          const messages = await client.backfillMessagesSince(sinceMs);
          if (messages.length === 0) return;
          logger.info({ loginId: session.loginId, count: messages.length }, "Backfilling offline Threema messages");
          let bridged = 0;
          for (const msg of messages) {
            if (msg.senderIdentity === undefined) continue;
            if (await eventStore.hasEventForThreemaMessage(session.ownerMatrixUserId, session.loginId, msg.messageId))
              continue;
            const isGroup = msg.conversationTag.startsWith("group-");
            try {
              if (msg.media !== undefined) {
                if (isGroup && msg.groupName !== undefined) {
                  await incomingText.routeIncomingGroupMedia({
                    ownerMatrixUserId: session.ownerMatrixUserId,
                    loginId: session.loginId,
                    threemaMessageId: msg.messageId,
                    threemaConversationId: msg.conversationTag,
                    senderThreemaIdentity: msg.senderIdentity,
                    senderName: msg.senderName,
                    senderAvatarBytes: msg.senderAvatarBytes,
                    groupName: msg.groupName,
                    groupMembers: msg.groupMembers,
                    groupAvatarBytes: msg.groupAvatarBytes,
                    media: msg.media
                  });
                } else if (!isGroup) {
                  await incomingText.routeIncomingMedia({
                    ownerMatrixUserId: session.ownerMatrixUserId,
                    loginId: session.loginId,
                    threemaMessageId: msg.messageId,
                    threemaConversationId: msg.conversationTag,
                    senderThreemaIdentity: msg.senderIdentity,
                    senderName: msg.senderName,
                    senderAvatarBytes: msg.senderAvatarBytes,
                    media: msg.media
                  });
                }
              } else if (msg.body !== undefined) {
                if (isGroup && msg.groupName !== undefined) {
                  await incomingText.routeIncomingGroupText({
                    ownerMatrixUserId: session.ownerMatrixUserId,
                    loginId: session.loginId,
                    threemaMessageId: msg.messageId,
                    threemaConversationId: msg.conversationTag,
                    senderThreemaIdentity: msg.senderIdentity,
                    senderName: msg.senderName,
                    senderAvatarBytes: msg.senderAvatarBytes,
                    groupName: msg.groupName,
                    groupMembers: msg.groupMembers,
                    groupAvatarBytes: msg.groupAvatarBytes,
                    text: msg.body
                  });
                } else if (!isGroup) {
                  await incomingText.routeIncomingText({
                    ownerMatrixUserId: session.ownerMatrixUserId,
                    loginId: session.loginId,
                    threemaMessageId: msg.messageId,
                    threemaConversationId: msg.conversationTag,
                    senderThreemaIdentity: msg.senderIdentity,
                    senderName: msg.senderName,
                    senderAvatarBytes: msg.senderAvatarBytes,
                    text: msg.body
                  });
                }
              }
              bridged++;
            } catch (err) {
              logger.error({ err, loginId: session.loginId, messageId: msg.messageId }, "Backfill routing failed");
            }
          }
          logger.info({ loginId: session.loginId, bridged, total: messages.length }, "Backfill complete");
        } catch (err) {
          logger.error({ err, loginId: session.loginId }, "Backfill failed");
        }
      })();
    }

    // --- Graceful shutdown ---
    // Tasks run in reverse add-order (see GracefulShutdown.run), so add them so that the
    // Matrix HTTP listener closes first (stop accepting new events), then the Threema sessions
    // disconnect cleanly, then the database closes.
    const shutdown = new GracefulShutdown();
    shutdown.addTask({
      name: "cleanup-runtime-artifact",
      run: async () => {
        if (runtimeArtifactDir !== undefined) {
          await rm(runtimeArtifactDir, { recursive: true, force: true });
        }
      }
    });
    shutdown.addTask({
      name: "close-database",
      run: async () => {
        await database.close();
      }
    });
    shutdown.addTask({
      name: "stop-threema-sessions",
      run: async () => {
        // Cancel pending reconnects first so none fires mid-teardown.
        reconnectSupervisor.cancelAll();
        await sessionManager.stopAllSessions();
      }
    });
    shutdown.addTask({
      name: "close-matrix-listener",
      run: async () => {
        await bridgeInstance?.close();
      }
    });

    const handleShutdownSignal = async (signal: string) => {
      logger.info({ signal }, "Shutdown signal received");
      const results = await shutdown.run();
      for (const result of results) {
        if (result.ok) {
          logger.debug({ task: result.taskName }, "Shutdown task completed");
        } else {
          logger.error({ task: result.taskName, error: result.error }, "Shutdown task failed");
        }
      }
      process.exit(0);
    };

    process.on("SIGTERM", () => {
      void handleShutdownSignal("SIGTERM");
    });
    process.on("SIGINT", () => {
      void handleShutdownSignal("SIGINT");
    });
    process.on("SIGABRT", () => {
      bootstrapLogger.fatal("Process received SIGABRT (WASM abort?)");
      process.exit(134);
    });
    process.on("uncaughtException", (err) => {
      bootstrapLogger.fatal({ err }, "Uncaught exception");
      process.exit(1);
    });
    process.on("unhandledRejection", (reason) => {
      // Non-fatal by design: known Threema connection rejections (Duplicate connection, device
      // limit, …) are handled and deregistered per session inside the headless runtime. This
      // global handler only logs genuinely unexpected rejections — killing the process here
      // would tear down every user's session for a single stray rejection.
      bootstrapLogger.error({ reason }, "Unhandled rejection in main process");
    });
    process.on("exit", (code) => {
      bootstrapLogger.info({ code }, "Process exiting");
    });

    logger.info("Matrix-Threema bridge is running");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      bootstrapLogger.error(
        { configPath },
        "Bridge config file not found. Copy dev/config/bridge.dev.yaml.example to dev/config/bridge.dev.yaml first."
      );
      process.exitCode = 1;
      return;
    }

    if (error instanceof ZodError) {
      bootstrapLogger.error({ issues: error.issues, configPath }, "Bridge config validation failed");
      process.exitCode = 1;
      return;
    }

    bootstrapLogger.error({ err: error }, "Bridge startup failed");
    process.exitCode = 1;
  }
}

/**
 * Derive the Matrix ghost user id of the portal "owner" ghost from a stored threema_conversation_id
 * (`contact-<ID>` → that contact; `group-<CREATOR>-<suffix>` → the group creator). This ghost is the
 * portal room's creator/admin (PL 100), so it is the intent that can re-key power levels. Returns
 * undefined for unrecognised ids.
 */
function ghostUserIdForConversation(threemaConversationId: string, homeserverDomain: string): string | undefined {
  if (threemaConversationId.startsWith("contact-")) {
    return createGhostMatrixUserId(threemaConversationId.slice("contact-".length), homeserverDomain);
  }
  if (threemaConversationId.startsWith("group-")) {
    const creatorIdentity = threemaConversationId.slice("group-".length).split("-", 1)[0];
    return creatorIdentity === undefined || creatorIdentity === ""
      ? undefined
      : createGhostMatrixUserId(creatorIdentity, homeserverDomain);
  }
  return undefined;
}

await main();

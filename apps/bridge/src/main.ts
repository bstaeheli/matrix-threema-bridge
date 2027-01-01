import path from "node:path";
import process from "node:process";
import { writeFile } from "node:fs/promises";
import { ZodError } from "zod";
import { createAllowedUserMatcher, loadConfig } from "./config.js";
import { createLogger } from "./logging.js";
import { whenHomeserverReachable } from "./startup/homeserverCheck.js";
import {
  workspaceRoot,
  BRIDGE_VERSION,
  resolveConfigPath,
  missingConfigHint,
  hasArgument,
  openDatabase
} from "./bootstrap.js";
import { askHomeserver, HomeserverWatch } from "./matrix/HomeserverWatch.js";
import { forwardLibraryLog } from "./matrix/libraryLog.js";
import { createMatrixAppServiceRegistrationYaml, loadRegistration } from "./matrix/MatrixAppServiceRegistration.js";
import {
  isBridgeGhostUser,
  MatrixAppServiceMessenger,
  MatrixAppServiceRoomService,
  MatrixAppServiceRuntime
} from "./matrix/MatrixAppServiceRuntime.js";
import { MembershipCache, runMatrixAppServiceBridge } from "./matrix/MatrixAppServiceBridgeServer.js";
import { ThreemaIncomingTextRouter } from "./matrix/ThreemaIncomingTextRouter.js";
import { SpaceManager } from "./matrix/SpaceManager.js";
import { ManagementRoomManager } from "./matrix/ManagementRoomManager.js";
import { createDeferredIntentProvider } from "./matrix/createDeferredIntentProvider.js";
import type { BridgeInstance } from "./matrix/createDeferredIntentProvider.js";
import { ManagementCommandHandler } from "./management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "./matrix/AppServiceTextMessageRouter.js";
import { TransactionGate } from "./matrix/TransactionGate.js";
import { downloadMatrixThumbnail } from "./matrix/matrixThumbnail.js";
import { DoublePuppetService } from "./matrix/DoublePuppet.js";
import { BridgeSessionManager } from "./session/BridgeSessionManager.js";
import { ReconnectSupervisor, type ReconnectTarget } from "./session/ReconnectSupervisor.js";
import { sendConnectionFailingNotice, sendSessionDownNotice } from "./session/sessionNotice.js";
import { endRefusedSession, reportFailedStart, type SessionRefusal } from "./session/sessionRefusal.js";
import { unpairLogin } from "./session/unpairLogin.js";
import { UnsentMessages } from "./session/unsentMessages.js";
import { ContactMessageDelivery } from "./session/ContactMessageDelivery.js";
import { OwnEventQueue } from "./session/OwnEventQueue.js";
import { createClientFactory } from "./session/liveDispatch.js";
import { registerShutdownHandlers } from "./session/shutdown.js";
import { SqlBridgeEventStore } from "./storage/SqlBridgeEventStore.js";
import { SqlBridgeStateStore } from "./storage/SqlBridgeStateStore.js";
import { SqlContactChangeStore } from "./storage/SqlContactChangeStore.js";
import { SqlReactionStore } from "./storage/SqlReactionStore.js";
import { SqlPortalStore } from "./storage/SqlPortalStore.js";
import { SqlRemoteUserStore } from "./storage/SqlRemoteUserStore.js";
import { SqlUserLoginStore } from "./storage/SqlUserLoginStore.js";
import { ghostUserIdForConversation } from "./storage/remote-users.js";
import { findImageRuntimeArtifact, prebuildHeadlessRuntimeArtifact } from "./threema/HeadlessThreemaBackendHost.js";
import { describeProcessUser } from "./threema/profileDirectory.js";
import { prewarmMembershipCache, ensureBotProfile } from "./startup/bootSideEffects.js";
import { checkBridgeReachable, isTokenAccepted } from "./startup/registrationCheck.js";
import { listenError, StartupError } from "./startup/StartupError.js";
import { backfillPortalsIntoSpaces, ensureManagementRoomsForRunning } from "./startup/backfill.js";

async function main(): Promise<void> {
  const configPath = resolveConfigPath();
  const bootstrapLogger = createLogger();

  try {
    const config = await loadConfig(configPath, (keys) => {
      bootstrapLogger.warn(
        `Unknown keys in the config, check the spelling: ${keys.join(", ")}. The bridge ignores them.`
      );
    });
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
      // It contains both tokens. The mode applies only to a new file; an existing one keeps its own.
      await writeFile(registrationPath, registrationYaml, { encoding: "utf8", mode: 0o600 });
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

    if ((config.bridge.allowed_users ?? []).length === 0) {
      logger.warn(
        "bridge.allowed_users is missing or empty in the config, so nobody may use the bridge. " +
          `Add Matrix users, for example "@*:${config.homeserver.domain}", and restart the bridge.`
      );
    }

    // The workers inherit it. Not debug: the log of the Threema backend is only checked for secrets down to info.
    process.env.BRIDGE_LOG_LEVEL ??= /^(debug|trace)$/.test(config.logging.level) ? "info" : config.logging.level;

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

    const imageRuntimeArtifact = await findImageRuntimeArtifact(config.threema.environment);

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
    const bridgeStateStore = new SqlBridgeStateStore({ executor: database });

    // --- Double puppeting (#26) ---
    // Messages, reactions, reads and joins as the owner, with the as_token of the
    // double-puppet appservice. Opt-in; every failure degrades to single-puppet behavior.
    const botUserId = `@${config.appservice.sender_localpart}:${config.homeserver.domain}`;
    const notifyOwner = async (ownerMatrixUserId: string, body: string) => {
      await messenger.sendNotice(await managementRoomManager.ensureManagementRoom({ ownerMatrixUserId }), body);
    };
    const doublePuppet = new DoublePuppetService({
      enabled: config.double_puppet.enabled,
      botUserId,
      asToken: config.double_puppet.as_token,
      homeserverUrl: config.homeserver.address,
      state: bridgeStateStore,
      logger,
      notifyOwner,
      getRoomEntry: (ownerMatrixUserId, roomId) =>
        deferredIntentProvider.getIntent(botUserId).getRoomEntry(roomId, ownerMatrixUserId)
    });
    void doublePuppet.removeStoredTokens();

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

    const homeserver = new HomeserverWatch({
      ask: () => askHomeserver(config.homeserver.address, registration.getAppServiceToken() ?? ""),
      logger
    });

    const contactMessages = new ContactMessageDelivery({
      getIncomingText: () => incomingText,
      eventStore,
      bridgeState: bridgeStateStore,
      changes: new SqlContactChangeStore({ executor: database }),
      sendsOwnMessages: config.double_puppet.enabled,
      logger,
      notifyOwner,
      homeserver
    });

    const getMatrixEvent = async (roomId: string, eventId: string) => {
      if (bridgeInstance === undefined) throw new Error("Matrix bridge is not running yet");
      return await bridgeInstance.getIntent().botSdkIntent.underlyingClient.getRawEvent(roomId, eventId);
    };

    const unsentMessages = new UnsentMessages({
      events: eventStore,
      portals: portalStore,
      bridgeState: bridgeStateStore,
      getEvent: getMatrixEvent,
      getEdits: async (roomId, eventId) => {
        if (bridgeInstance === undefined) throw new Error("Matrix bridge is not running yet");
        const path = `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(eventId)}/m.replace`;
        return (await bridgeInstance
          .getIntent()
          .botSdkIntent.underlyingClient.doRequest("GET", path, { dir: "b", limit: 50 })) as unknown;
      },
      getManagementRoom: (login) => managementRoomManager.ensureManagementRoom(login),
      sendNotice: (roomId, body, transactionId) => messenger.sendNotice(roomId, body, transactionId),
      logger
    });

    const ownEvents = new OwnEventQueue({ logger, notifyOwner, homeserver });

    const onSessionRefused = (target: ReconnectTarget, refusal: SessionRefusal): void => {
      void endRefusedSession({
        target,
        refusal,
        reconnectSupervisor,
        sessionManager,
        managementRooms: managementRoomManager,
        messenger,
        commandPrefix: config.bridge.command_prefix,
        logger
      });
    };

    const clientFactory = createClientFactory({
      config,
      logger,
      getIncomingText: () => incomingText,
      contactMessages,
      ownEvents,
      getReconnectSupervisor: () => reconnectSupervisor,
      onSessionFailed: (loginId, reason) => sessionManager.failSession(loginId, reason),
      onSessionRefused,
      onConnectionFailing: (target) => {
        void sendConnectionFailingNotice(
          { target, sessionManager, managementRooms: managementRoomManager, messenger, logger },
          "⚠️ The connection to Threema keeps failing, so messages can be missing in both directions. The bridge " +
            "keeps trying. If this does not end, ask your bridge administrator to restart the bridge. " +
            `Send \`${config.bridge.command_prefix} status\` to see whether it works again.`
        );
      },
      onMessageGivenUp: (loginId) => unsentMessages.onMessageGivenUp(loginId),
      onUnsentCheckNeeded: (loginId) => unsentMessages.onCheckNeeded(loginId),
      onSendingAgain: (loginId, messageId) => unsentMessages.onSendingAgain(loginId, messageId)
    });

    const sessionManager: BridgeSessionManager = new BridgeSessionManager({
      logins: userLoginStore,
      clientFactory,
      logger,
      keyStoragePasswordForLogin: () => Promise.resolve(keyStoragePassword),
      onSessionStarting: async (login) => {
        const startDelivery = await contactMessages.onSessionStarting(login);
        return (client) => {
          const stopSendingAgain = unsentMessages.start(login, client);
          const stopDelivery = startDelivery(client);
          return async () => {
            stopSendingAgain();
            await stopDelivery();
          };
        };
      },
      onStartFailed: (target, error) => reportFailedStart(target, error, { reconnectSupervisor, onSessionRefused })
    });

    reconnectSupervisor = new ReconnectSupervisor({
      reconnect: async ({ ownerMatrixUserId, loginId }) => {
        await sessionManager.reconnectSession(ownerMatrixUserId, loginId);
      },
      onGiveUp: (target) => {
        void sendSessionDownNotice(
          { target, sessionManager, managementRooms: managementRoomManager, messenger, logger },
          "⚠️ Threema session stopped. Reconnecting failed too many times, so the bridge does not try it again. " +
            "Ask your bridge administrator to restart the bridge. You do not have to pair again."
        );
      },
      logger
    });

    // --- Matrix Bot identity ---
    const isAllowedUser = createAllowedUserMatcher(config.bridge.allowed_users);
    const isGhostUser = (matrixUserId: string) => isBridgeGhostUser(config.homeserver.domain, matrixUserId);

    // --- Placeholder intent provider (real intents come from bridge lib) ---
    // We'll use the bridge's getIntent after it starts, but we need the runtime before run()
    // So we use a deferred approach.
    let bridgeInstance: BridgeInstance | undefined;

    const deferredIntentProvider = createDeferredIntentProvider(() => bridgeInstance);

    const messenger = new MatrixAppServiceMessenger({ intents: deferredIntentProvider, botUserId });
    const roomService = new MatrixAppServiceRoomService({
      intents: deferredIntentProvider,
      botMatrixUserId: botUserId,
      doublePuppet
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
      logger,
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
      spaces: spaceManager,
      doublePuppet,
      logger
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
      logger,
      keyStoragePasswordForUser: () => Promise.resolve(keyStoragePassword),
      statusForUser: async (matrixUserId) => {
        const status = await sessionManager.getStatus(matrixUserId);
        if (status === undefined) return undefined;
        return {
          loginStatus: status.loginStatus,
          sessionStatus: status.sessionStatus,
          connection: status.connection,
          endReason: status.endReason,
          reconnecting: reconnectSupervisor.isReconnecting(status.loginId),
          doublePuppet: await doublePuppet.stateFor(matrixUserId)
        };
      },
      stopPairingForUser: (matrixUserId) => sessionManager.stopPairing(matrixUserId),
      onPairingComplete: async (matrixUserId) => {
        const { loginId } = await sessionManager.getOrCreateDefaultLogin(matrixUserId);
        await reconnectSupervisor.startInstead({ ownerMatrixUserId: matrixUserId, loginId }, () =>
          sessionManager.completePairing(matrixUserId, loginId)
        );
        logger.info({ loginId, matrixUserId }, "Pairing completed, session started");
      },
      unpairUser: async (matrixUserId) => {
        return await unpairLogin(matrixUserId, { sessionManager, reconnectSupervisor });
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

              // Only a missing bot needs the invite: a ghost that is not in the room would join it for that (#109).
              const botJoined = (await roomService.getJoinedMembers(portal.matrixRoomId)).includes(botUserId);
              let inviteError: unknown;
              try {
                if (!botJoined) await ghostIntent.invite(portal.matrixRoomId, botUserId);
              } catch (error) {
                inviteError = error;
              }

              try {
                await botIntent.join(portal.matrixRoomId);
              } catch (error) {
                throw inviteError ?? error;
              }

              // Back-fill bot power so it can write m.space.parent in older portals (#44).
              await roomService.elevateBotInRoom(portal.matrixRoomId, isGhostUser).catch(() => {});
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
        await runtime.endPortal(portal);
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
      getMirroredMarker: (ownerMatrixUserId, roomId, eventId) =>
        doublePuppet.getMirroredMarker(ownerMatrixUserId, roomId, eventId),
      holdReadReceipt: (login, conversationId) => contactMessages.holdReadReceipt(login, conversationId),
      ownThreemaIdentity: async (loginId) => (await userLoginStore.getUserLogin(loginId))?.ownThreemaIdentity,
      downloadMatrixContent: async (mxcUrl) => {
        if (bridgeInstance === undefined) {
          throw new Error("Matrix bridge is not running yet");
        }
        const intent = bridgeInstance.getIntent();
        await intent.ensureRegistered();
        return await intent.botSdkIntent.underlyingClient.downloadContent(mxcUrl);
      },
      downloadMatrixThumbnail: async (mxcUrl, timeoutMs) => {
        if (bridgeInstance === undefined) {
          throw new Error("Matrix bridge is not running yet");
        }
        const intent = bridgeInstance.getIntent();
        await intent.ensureRegistered();
        return await downloadMatrixThumbnail(intent.botSdkIntent.underlyingClient, mxcUrl, timeoutMs);
      },
      logger
    });

    // --- AppService Runtime ---
    const runtime: MatrixAppServiceRuntime = new MatrixAppServiceRuntime({
      botUserId,
      isAllowedUser,
      isGhostUser,
      managementCommands,
      outgoingText,
      failureMessenger: messenger,
      getEvent: getMatrixEvent,
      features: {
        reactions: config.bridge.features.reactions,
        readReceipts: config.bridge.features.read_receipts
      },
      managementRooms: managementRoomManager,
      bridgeState: bridgeStateStore,
      logger,
      isMirroredReadReceipt: (matrixUserId, eventId) => doublePuppet.isMirroredReadReceipt(matrixUserId, eventId)
    });

    // --- Worker environment ---
    // Complete before the listener starts: a command can fork a worker from then on.
    // The workers show this in the Threema app's list of linked devices.
    process.env.BRIDGE_HOMESERVER_NAME = config.homeserver.domain;

    // --- Prebuild the headless runtime artifact once (WI-9) ---
    // Each forked worker then imports this prebuilt .mjs instead of re-bundling the vendor
    // source. Best-effort: on failure, workers fall back to building per-process. Children
    // inherit BRIDGE_RUNTIME_ARTIFACT via the forked env (ChildWorkerClient spreads process.env).
    // The container image brings its own artifact, so nothing is written (or removed) there.
    let runtimeArtifactDir: string | undefined;
    try {
      const artifactPath =
        imageRuntimeArtifact ??
        (await prebuildHeadlessRuntimeArtifact({ environment: config.threema.environment, logger }));
      process.env.BRIDGE_RUNTIME_ARTIFACT = artifactPath;
      runtimeArtifactDir = imageRuntimeArtifact === undefined ? path.dirname(artifactPath) : undefined;
      logger.info({ artifactPath }, "Prebuilt headless runtime artifact for workers");
    } catch (error) {
      logger.warn({ err: error }, "Failed to prebuild runtime artifact; workers will build per-process");
    }

    // --- Graceful shutdown, handling of unexpected errors ---
    // Before the listener and the sessions, so that it also covers their start.
    const transactionGate = new TransactionGate();
    registerShutdownHandlers({
      logger,
      bootstrapLogger,
      getBridgeInstance: () => bridgeInstance,
      transactionGate,
      runtime,
      database,
      sessionManager,
      reconnectSupervisor,
      ownEvents,
      runtimeArtifactDir: () => runtimeArtifactDir
    });

    // --- Start AppService Bridge ---
    const registration = await loadRegistration(path.resolve(workspaceRoot, config.appservice.registration));

    let homeserverReachable = false;
    forwardLibraryLog({
      logger,
      secrets: [
        registration.getAppServiceToken(),
        registration.getHomeserverToken(),
        config.appservice.as_token,
        config.appservice.hs_token,
        config.double_puppet.as_token
      ],
      isHomeserverReachable: () => homeserverReachable
    });

    const membershipCache = new MembershipCache();
    bridgeInstance = await runMatrixAppServiceBridge({
      registration,
      homeserverUrl: config.homeserver.address,
      domain: config.homeserver.domain,
      runtime,
      port: config.appservice.port,
      hostname: config.appservice.hostname,
      isBridgeManagedUser: (userId) => isGhostUser(userId) || userId === botUserId,
      botUserId,
      membershipCache,
      transactionGate,
      logger
    }).catch((error: unknown) => {
      throw listenError(error, config.appservice) ?? error;
    });

    logger.info(
      { port: config.appservice.port, hostname: config.appservice.hostname },
      "AppService bridge HTTP listener started"
    );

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

    // --- Pre-warm the membership cache, ensure the management bot profile (display name + avatar) ---
    const startedBridge = bridgeInstance;
    await whenHomeserverReachable({
      address: config.homeserver.address,
      inContainer: process.env.BRIDGE_PREBUILT_RUNTIME === "1",
      logger,
      run: async () => {
        homeserverReachable = true;
        const check = {
          homeserverUrl: config.homeserver.address,
          homeserverDomain: config.homeserver.domain,
          registration,
          botUserId,
          logger
        };
        if (!(await isTokenAccepted(check))) return;
        void checkBridgeReachable(check);
        await prewarmMembershipCache({
          bridgeInstance: startedBridge,
          membershipCache,
          isGhostUser,
          botUserId,
          logger
        });
        await ensureBotProfile({ intentProvider: deferredIntentProvider, config, botUserId, logger });
      }
    });

    // --- Restore stored sessions ---
    // Each session start also kicks off that login's offline-message backfill (onSessionStarting).
    const storedLogins = (await userLoginStore.listUserLogins()).filter((login) => login.status === "paired");
    logger.info(
      { count: storedLogins.length },
      "Loading the stored Threema sessions, accepting Matrix events afterwards"
    );
    const restoredSessions = await sessionManager.startStoredSessions(() => {
      if (transactionGate.open()) logger.info("Accepting Matrix events");
    });
    if (!transactionGate.open()) return; // the bridge is stopping
    const running = restoredSessions.filter((s) => s.sessionStatus === "running");
    if (running.length > 0) {
      logger.info({ count: running.length }, "Restored stored Threema sessions");
    }

    // --- Backfill: file each login's pre-existing portals into its personal space (#27) ---
    // Lazy space creation only catches portals created from now on; this pass adopts portals
    // that already existed (e.g. from before the feature shipped) into the space on boot. The
    // own Threema ID was persisted by startStoredSessions above, so the space gets named
    // correctly. Idempotent: SpaceManager reuses a persisted space_room_id and dedups children.
    if (config.spaces.enabled) {
      for (const session of running) {
        void backfillPortalsIntoSpaces({
          session,
          portalStore,
          roomService,
          spaceManager,
          homeserverDomain: config.homeserver.domain,
          logger
        }).catch(() => {});
      }
    }

    // --- Ensure each running login has an unencrypted management room (#43) ---
    // New users get one via the invite flow; this pass gives already-paired users (whose original
    // chat with the bot may be encrypted and unreadable) a usable bridge-owned room on boot.
    // Idempotent: ManagementRoomManager reuses a persisted, still-usable management_room_id.
    for (const session of running) {
      void ensureManagementRoomsForRunning({ session, managementRoomManager, logger }).catch(() => {});
    }

    logger.info("Matrix-Threema bridge is running");
  } catch (error) {
    const { code, path: errorPath } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" && errorPath === configPath) {
      bootstrapLogger.error({ configPath }, `Bridge config file not found. ${missingConfigHint()}`);
      process.exitCode = 1;
      return;
    }

    if (error instanceof ZodError) {
      bootstrapLogger.error({ issues: error.issues, configPath }, "Bridge config validation failed");
      process.exitCode = 1;
      return;
    }

    if (error instanceof StartupError) {
      bootstrapLogger.error(error.message);
      process.exit(1);
    }

    const hint =
      code === "EACCES" ? `: no permission${describeProcessUser()}, check the owner of the path in the error` : "";
    bootstrapLogger.error({ err: error }, `Bridge startup failed${hint}`);
    // Not only the exit code: a listener that already runs would refuse the homeserver's events for good.
    process.exit(1);
  }
}

await main();

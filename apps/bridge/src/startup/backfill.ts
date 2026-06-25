import type { Logger } from "pino";
import type { ThreemaIncomingTextRouter } from "../matrix/ThreemaIncomingTextRouter.js";
import type { SpaceManager } from "../matrix/SpaceManager.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import type { MatrixAppServiceRoomService } from "../matrix/MatrixAppServiceRuntime.js";
import type { BridgeSessionManager, UserBridgeSessionSnapshot } from "../session/BridgeSessionManager.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { PortalStore } from "../storage/portals.js";
import { ghostUserIdForConversation } from "../storage/remote-users.js";
import { dispatchIncomingThreemaMessage } from "../session/liveDispatch.js";

export async function backfillOfflineMessages(args: {
  session: UserBridgeSessionSnapshot;
  sessionManager: BridgeSessionManager;
  eventStore: BridgeEventStore;
  incomingText: ThreemaIncomingTextRouter;
  logger: Logger;
}): Promise<void> {
  const { session, sessionManager, eventStore, incomingText, logger } = args;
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
      try {
        await dispatchIncomingThreemaMessage({
          incomingText,
          ownerMatrixUserId: session.ownerMatrixUserId,
          loginId: session.loginId,
          // BackfillMessage and IncomingThreemaMessageEvent share the same shape for the fields we use.
          // senderIdentity is guaranteed non-undefined here (checked above).
          message: {
            senderIdentity: msg.senderIdentity,
            senderName: msg.senderName,
            senderAvatarBytes: msg.senderAvatarBytes,
            body: msg.body,
            media: msg.media,
            groupName: msg.groupName,
            groupMembers: msg.groupMembers,
            groupAvatarBytes: msg.groupAvatarBytes,
            conversationTag: msg.conversationTag,
            messageId: msg.messageId
          }
        });
        bridged++;
      } catch (err) {
        logger.error({ err, loginId: session.loginId, messageId: msg.messageId }, "Backfill routing failed");
      }
    }
    logger.info({ loginId: session.loginId, bridged, total: messages.length }, "Backfill complete");
  } catch (err) {
    logger.error({ err, loginId: session.loginId }, "Backfill failed");
  }
}

export async function backfillPortalsIntoSpaces(args: {
  session: UserBridgeSessionSnapshot;
  portalStore: PortalStore;
  roomService: MatrixAppServiceRoomService;
  spaceManager: SpaceManager;
  homeserverDomain: string;
  logger: Logger;
}): Promise<void> {
  const { session, portalStore, roomService, spaceManager, homeserverDomain } = args;
  const portals = await portalStore.listPortalsForLogin(session.ownerMatrixUserId, session.loginId);
  for (const portal of portals) {
    // Back-fill bot power so the m.space.parent write below can succeed in older portals
    // where the bot is still PL 0 (#44). The portal's creator ghost re-keys the levels.
    const ghostUserId = ghostUserIdForConversation(portal.threemaConversationId, homeserverDomain);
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
}

export async function ensureManagementRoomsForRunning(args: {
  session: UserBridgeSessionSnapshot;
  managementRoomManager: ManagementRoomManager;
  logger: Logger;
}): Promise<void> {
  const { session, managementRoomManager, logger } = args;
  await managementRoomManager
    .ensureManagementRoom({ ownerMatrixUserId: session.ownerMatrixUserId, loginId: session.loginId })
    .catch((err) => logger.warn({ err, loginId: session.loginId }, "Failed to ensure management room"));
}

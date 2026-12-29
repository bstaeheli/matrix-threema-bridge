import type { Logger } from "pino";
import type { SpaceManager } from "../matrix/SpaceManager.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import { isBridgeGhostUser, type MatrixAppServiceRoomService } from "../matrix/MatrixAppServiceRuntime.js";
import type { UserBridgeSessionSnapshot } from "../session/BridgeSessionManager.js";
import type { PortalStore } from "../storage/portals.js";

export async function backfillPortalsIntoSpaces(args: {
  session: UserBridgeSessionSnapshot;
  portalStore: PortalStore;
  roomService: MatrixAppServiceRoomService;
  spaceManager: SpaceManager;
  homeserverDomain: string;
  logger: Logger;
}): Promise<void> {
  const { session, portalStore, roomService, spaceManager, homeserverDomain, logger } = args;
  const portals = await portalStore.listPortalsForLogin(session.ownerMatrixUserId, session.loginId);
  for (const portal of portals) {
    // Back-fill bot power so the m.space.parent write below can succeed in older portals
    // where the bot is still PL 0 (#44).
    const isAdmin = await roomService
      .elevateBotInRoom(portal.matrixRoomId, (userId) => isBridgeGhostUser(homeserverDomain, userId))
      .catch(() => false);
    if (!isAdmin) {
      logger.info(
        { roomId: portal.matrixRoomId },
        "Bridge bot stays without admin rights: it is not in the portal, or no joined ghost can grant them"
      );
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

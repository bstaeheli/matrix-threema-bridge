import type { Logger } from "pino";
import type { BridgeConfig } from "../config.js";
import { BOT_AVATAR_CONTENT_TYPE, BOT_AVATAR_FILENAME, BOT_AVATAR_PNG, BOT_DISPLAY_NAME } from "../botProfile.js";
import type { MembershipCache } from "../matrix/MatrixAppServiceBridgeServer.js";
import type { BridgeInstance } from "../matrix/createDeferredIntentProvider.js";
import type { createDeferredIntentProvider } from "../matrix/createDeferredIntentProvider.js";
import { responseOf } from "../matrix/homeserverErrors.js";

type IntentProvider = ReturnType<typeof createDeferredIntentProvider>;

export async function prewarmMembershipCache(args: {
  bridgeInstance: BridgeInstance;
  membershipCache: MembershipCache;
  isGhostUser: (userId: string) => boolean;
  botUserId: string;
  logger: Logger;
}): Promise<void> {
  const { bridgeInstance, membershipCache, isGhostUser, botUserId, logger } = args;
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
}

export async function ensureBotProfile(args: {
  intentProvider: IntentProvider;
  config: BridgeConfig;
  botUserId: string;
  logger: Logger;
}): Promise<void> {
  const { intentProvider, config, botUserId, logger } = args;
  try {
    const botIntent = intentProvider.getIntent(botUserId);
    const desiredDisplayName = config.appservice.bot_displayname ?? BOT_DISPLAY_NAME;

    // Force-register the bot first. Unlike ghost users, the AS sender is
    // assumed pre-registered, so its user/profile row is never created — and
    // a profile write against a missing row fails (Synapse even 500s on it).
    await botIntent.register();

    // Read the current profile so we only write what's missing/changed. A
    // homeserver returns 404 when the bot has no profile row yet (fresh
    // install — the common case): treat that as an empty profile and fall
    // through to set both fields, rather than aborting the whole step. A 404 without a Matrix error code is
    // from a proxy, and the bot may have a picture that was set by hand.
    let currentProfile: { readonly displayname?: string; readonly avatar_url?: string } = {};
    try {
      currentProfile = await botIntent.getProfileInfo();
    } catch (error) {
      const { status, errcode } = responseOf(error);
      if (status !== 404 || errcode === undefined) throw error;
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
}

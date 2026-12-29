import type { Logger } from "pino";
import type { BridgeConfig } from "../config.js";
import type { ThreemaIncomingTextRouter } from "../matrix/ThreemaIncomingTextRouter.js";
import type { ReconnectSupervisor, ReconnectTarget } from "./ReconnectSupervisor.js";
import { SessionRefusedError, type SessionRefusal } from "./sessionRefusal.js";
import type { ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import { ChildWorkerClient } from "../worker/ChildWorkerClient.js";
import type { IncomingThreemaMessageEvent } from "../threema/ThreemaBridgeClient.js";

export type { IncomingThreemaMessageEvent };

/**
 * Shared 4-way routing function for incoming Threema messages.
 * Routes media/text × group/direct to the correct incomingText method.
 * Pure routing — no per-message info logs. Callers log before dispatching.
 * The "no media, no body" warn branch is included here.
 */
export async function dispatchIncomingThreemaMessage(args: {
  incomingText: ThreemaIncomingTextRouter;
  ownerMatrixUserId: string;
  loginId: string;
  message: IncomingThreemaMessageEvent;
}): Promise<void> {
  const { incomingText, ownerMatrixUserId, loginId, message } = args;
  const isGroup = message.conversationTag.startsWith("group-");

  if (message.media !== undefined) {
    if (isGroup && message.groupName !== undefined) {
      await incomingText.routeIncomingGroupMedia({
        ownerMatrixUserId,
        loginId,
        threemaMessageId: message.messageId,
        threemaConversationId: message.conversationTag,
        senderThreemaIdentity: message.senderIdentity!,
        senderName: message.senderName,
        senderAvatarBytes: message.senderAvatarBytes,
        groupName: message.groupName,
        groupMembers: message.groupMembers,
        groupAvatarBytes: message.groupAvatarBytes,
        media: message.media
      });
    } else if (!isGroup) {
      await incomingText.routeIncomingMedia({
        ownerMatrixUserId,
        loginId,
        threemaMessageId: message.messageId,
        threemaConversationId: message.conversationTag,
        senderThreemaIdentity: message.senderIdentity!,
        senderName: message.senderName,
        senderAvatarBytes: message.senderAvatarBytes,
        media: message.media
      });
    }
  } else if (message.body !== undefined) {
    if (isGroup && message.groupName !== undefined) {
      await incomingText.routeIncomingGroupText({
        ownerMatrixUserId,
        loginId,
        threemaMessageId: message.messageId,
        threemaConversationId: message.conversationTag,
        senderThreemaIdentity: message.senderIdentity!,
        senderName: message.senderName,
        senderAvatarBytes: message.senderAvatarBytes,
        groupName: message.groupName,
        groupMembers: message.groupMembers,
        groupAvatarBytes: message.groupAvatarBytes,
        text: message.body,
        quotedThreemaMessageId: message.quotedMessageId
      });
    } else if (!isGroup) {
      await incomingText.routeIncomingText({
        ownerMatrixUserId,
        loginId,
        threemaMessageId: message.messageId,
        threemaConversationId: message.conversationTag,
        senderThreemaIdentity: message.senderIdentity!,
        senderName: message.senderName,
        senderAvatarBytes: message.senderAvatarBytes,
        text: message.body,
        quotedThreemaMessageId: message.quotedMessageId
      });
    }
  }
  // No media, no body: caller is responsible for logging the warn (live callback does it below).
}

export function createClientFactory(deps: {
  config: BridgeConfig;
  logger: Logger;
  getIncomingText: () => ThreemaIncomingTextRouter;
  getReconnectSupervisor: () => ReconnectSupervisor;
  onSessionFailed: (loginId: string, reason: string) => void;
  onSessionRefused: (target: ReconnectTarget, refusal: SessionRefusal) => void;
}): (login: { profileDir: string; ownerMatrixUserId: string; loginId: string }) => ThreemaBridgeClient {
  const { config, logger, getIncomingText, getReconnectSupervisor } = deps;

  return (login) =>
    new ChildWorkerClient({
      loginId: login.loginId,
      profileDir: login.profileDir,
      environment: config.threema.environment,
      tlsPinning: config.threema.tls_pinning,
      startupTimeoutMs: config.threema.worker_startup_timeout_seconds * 1000,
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
            void dispatchIncomingThreemaMessage({
              incomingText: getIncomingText(),
              ownerMatrixUserId: login.ownerMatrixUserId,
              loginId: login.loginId,
              message
            }).catch((error) => {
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
            void dispatchIncomingThreemaMessage({
              incomingText: getIncomingText(),
              ownerMatrixUserId: login.ownerMatrixUserId,
              loginId: login.loginId,
              message
            }).catch((error) => {
              logger.error({ err: error, login: login.loginId }, "Failed to route incoming Threema media to Matrix");
            });
          }
        } else if (message.body !== undefined) {
          if (isGroup && message.groupName !== undefined) {
            logger.info(
              { loginId: login.loginId, from: message.senderIdentity, tag: message.conversationTag },
              "Routing incoming Threema group text to Matrix"
            );
            void dispatchIncomingThreemaMessage({
              incomingText: getIncomingText(),
              ownerMatrixUserId: login.ownerMatrixUserId,
              loginId: login.loginId,
              message
            }).catch((error) => {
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
            void dispatchIncomingThreemaMessage({
              incomingText: getIncomingText(),
              ownerMatrixUserId: login.ownerMatrixUserId,
              loginId: login.loginId,
              message
            }).catch((error) => {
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
      // Own-event mirroring (double puppeting, #22/#23): only wired when the feature is enabled,
      // so disabled deployments never even receive the IPC callbacks' dispatches.
      onOwnReaction:
        config.double_puppet.enabled && config.bridge.features.reactions
          ? (reaction) => {
              logger.info(
                { loginId: login.loginId, tag: reaction.conversationTag, action: reaction.action },
                "Mirroring own Threema reaction to Matrix as owner"
              );
              void getIncomingText()
                .routeOwnReaction({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaConversationId: reaction.conversationTag,
                  senderThreemaIdentity: reaction.senderIdentity,
                  targetThreemaMessageId: reaction.targetMessageId,
                  emoji: reaction.emoji,
                  action: reaction.action
                })
                .catch((error) => {
                  logger.error({ err: error, login: login.loginId }, "Failed to mirror own Threema reaction to Matrix");
                });
            }
          : undefined,
      onOwnReadReceipt:
        config.double_puppet.enabled && config.bridge.features.read_receipts
          ? (receipt) => {
              void getIncomingText()
                .routeOwnReadReceipt({
                  ownerMatrixUserId: login.ownerMatrixUserId,
                  loginId: login.loginId,
                  threemaConversationId: receipt.conversationTag,
                  threemaMessageId: receipt.messageId
                })
                .catch((error) => {
                  logger.error(
                    { err: error, login: login.loginId },
                    "Failed to mirror own Threema read receipt to Matrix"
                  );
                });
            }
          : undefined,
      // Own-message mirroring (double puppeting, WP8/#60): gated only on double_puppet.enabled — no
      // separate feature flag (ponytail), matching the plan's explicit "no new feature flag" call.
      onOwnMessage: config.double_puppet.enabled
        ? (message) => {
            logger.info(
              { loginId: login.loginId, tag: message.conversationTag, hasMedia: message.media !== undefined },
              "Mirroring own Threema message to Matrix as owner"
            );
            void getIncomingText()
              .routeOwnMessage({
                ownerMatrixUserId: login.ownerMatrixUserId,
                loginId: login.loginId,
                threemaMessageId: message.messageId,
                threemaConversationId: message.conversationTag,
                body: message.body,
                media: message.media,
                quotedThreemaMessageId: message.quotedMessageId
              })
              .catch((error) => {
                logger.error({ err: error, login: login.loginId }, "Failed to mirror own Threema message to Matrix");
              });
          }
        : undefined,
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
            void getIncomingText()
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
      onIncomingEdit: (edit) => {
        logger.info(
          { loginId: login.loginId, from: edit.senderIdentity, tag: edit.conversationTag },
          "Routing incoming Threema edit to Matrix"
        );
        void getIncomingText()
          .routeIncomingEdit({
            ownerMatrixUserId: login.ownerMatrixUserId,
            loginId: login.loginId,
            threemaConversationId: edit.conversationTag,
            senderThreemaIdentity: edit.senderIdentity,
            targetThreemaMessageId: edit.targetMessageId,
            newText: edit.newText,
            media: edit.media
          })
          .catch((error) => {
            logger.error({ err: error, login: login.loginId }, "Failed to route incoming Threema edit to Matrix");
          });
      },
      onIncomingDelete: (deletion) => {
        logger.info(
          {
            loginId: login.loginId,
            from: deletion.senderIdentity,
            tag: deletion.conversationTag,
            targetMessageId: deletion.targetMessageId
          },
          "Routing incoming Threema delete to Matrix"
        );
        void getIncomingText()
          .routeIncomingDelete({
            ownerMatrixUserId: login.ownerMatrixUserId,
            loginId: login.loginId,
            threemaConversationId: deletion.conversationTag,
            senderThreemaIdentity: deletion.senderIdentity,
            targetThreemaMessageId: deletion.targetMessageId
          })
          .catch((error) => {
            logger.error({ err: error, login: login.loginId }, "Failed to route incoming Threema delete to Matrix");
          });
      },
      onIncomingReadReceipt: config.bridge.features.read_receipts
        ? (receipt) => {
            void getIncomingText()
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
      commandPrefix: config.bridge.command_prefix,
      onConnectionError: (error) => {
        const target = { ownerMatrixUserId: login.ownerMatrixUserId, loginId: login.loginId };
        if (error instanceof SessionRefusedError) {
          deps.onSessionRefused(target, error.refusal);
          return;
        }
        logger.warn({ err: error, loginId: login.loginId }, "Threema connection error — scheduling reconnect");
        deps.onSessionFailed(login.loginId, error.message);
        getReconnectSupervisor().notifyConnectionLost(target);
      }
    });
}

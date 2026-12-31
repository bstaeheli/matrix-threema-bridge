import type { Bridge, Intent } from "matrix-appservice-bridge";
import type { RoomEntry } from "./DoublePuppet.js";
import { responseOf, wasRefused } from "./homeserverErrors.js";

// BridgeInstance is the resolved return type of runMatrixAppServiceBridge.
export type BridgeInstance = Bridge;

/** Whatever the homeserver answers, the room is replaced like after any other 403. */
function cannotJoin(reason: unknown): Error {
  return Object.assign(new Error("The user cannot join the room", { cause: reason }), {
    errcode: "M_FORBIDDEN",
    statusCode: 403
  });
}

/**
 * If joining fails, the library throws an error without the reason. Join once more to learn it: a room that
 * does not exist any more, or does not accept the user, is replaced after a 403, but not during an outage.
 */
async function withJoinReason<T>(intent: Intent, roomId: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (responseOf(err).errcode !== undefined) throw wasRefused(err) ? cannotJoin(err) : err;
    try {
      await intent.botSdkIntent.underlyingClient.joinRoom(roomId);
    } catch (reason) {
      throw wasRefused(reason) ? cannotJoin(reason) : reason;
    }
    throw err; // joined now, so the next attempt can work
  }
}

/**
 * After any failure, the library looks at the power of the user, and may then complain about that, also if the
 * homeserver did not answer. So send the state once more without it to learn the reason.
 */
async function sendState(intent: Intent, roomId: string, type: string, content: object): Promise<void> {
  try {
    await intent.sendStateEvent(roomId, type, "", content as Record<string, unknown>);
  } catch (err) {
    if (responseOf(err).errcode !== undefined) throw err;
    await intent.botSdkIntent.underlyingClient.sendStateEvent(roomId, type, "", content);
  }
}

export function createDeferredIntentProvider(getBridge: () => BridgeInstance | undefined) {
  return {
    getIntent(matrixUserId?: string) {
      const bridgeInstance = getBridge();
      if (bridgeInstance === undefined) {
        throw new Error("Bridge not yet started");
      }
      const intent = matrixUserId === undefined ? bridgeInstance.getIntent() : bridgeInstance.getIntent(matrixUserId);
      return {
        async sendEvent(roomId: string, eventType: string, content: Record<string, unknown>, transactionId?: string) {
          await intent.ensureRegistered();
          if (transactionId === undefined) return await intent.sendEvent(roomId, eventType, content);
          // The library always makes up a transaction ID of its own, so send this one directly.
          await withJoinReason(intent, roomId, () => intent.join(roomId));
          const path = [roomId, "send", eventType, transactionId].map(encodeURIComponent).join("/");
          const { underlyingClient } = intent.botSdkIntent;
          const send = async () =>
            (await underlyingClient.doRequest("PUT", `/_matrix/client/v3/rooms/${path}`, null, content)) as {
              event_id: string;
            };
          try {
            return await send();
          } catch (err) {
            if ((err as { errcode?: string }).errcode !== "M_FORBIDDEN") throw err;
          }
          // Refused, so nothing was sent. The user may have been removed from the room without the library knowing.
          await withJoinReason(intent, roomId, async () => {
            try {
              await underlyingClient.joinRoom(roomId);
            } catch (err) {
              if (!wasRefused(err)) throw err;
              await bridgeInstance.getIntent().invite(roomId, intent.userId);
              await underlyingClient.joinRoom(roomId);
            }
          });
          return await send();
        },
        async getJoinedRooms() {
          await intent.ensureRegistered();
          return await intent.botSdkIntent.underlyingClient.getJoinedRooms();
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
        async ensureRegistered() {
          await intent.ensureRegistered();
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
          await sendState(intent, roomId, "m.room.name", { name });
        },
        async setRoomAvatar(roomId: string, avatarUrl: string, extraContent?: Readonly<Record<string, unknown>>) {
          await intent.ensureRegistered();
          // sendState instead of intent.setRoomAvatar so extraContent (avatar hash) survives.
          // An empty avatarUrl removes the avatar: per spec the url key is omitted then.
          const content = avatarUrl === "" ? { ...extraContent } : { url: avatarUrl, ...extraContent };
          await sendState(intent, roomId, "m.room.avatar", content);
        },
        async getRoomAvatarContent(roomId: string) {
          await intent.ensureRegistered();
          try {
            return (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(roomId, "m.room.avatar", "")) as
              Record<string, unknown> | undefined;
          } catch (err) {
            if (!wasRefused(err)) throw err;
            return undefined; // no avatar set yet
          }
        },
        async getRoomStateContent(roomId: string, eventType: string, stateKey: string) {
          await intent.ensureRegistered();
          try {
            return (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(roomId, eventType, stateKey)) as
              Record<string, unknown> | undefined;
          } catch (err) {
            // Without an answer of the homeserver nothing is known: a room looked for may still be there.
            if (!wasRefused(err)) throw err;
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
          await withJoinReason(intent, roomIdOrAlias, () => intent.join(roomIdOrAlias));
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
          } catch (err) {
            const { errcode } = err as { errcode?: string };
            // Not in the room / no state yet: the caller decides what to do.
            if (errcode === "M_FORBIDDEN" || errcode === "M_NOT_FOUND") return undefined;
            throw new Error(`Could not read a room membership (${errcode ?? "homeserver not reachable"})`, {
              cause: err
            });
          }
        },
        /**
         * "invited" only if nothing happened since then: the invitation replaced no other membership. Fails if there
         * is no answer; "out" if it cannot be told for another reason.
         */
        async getRoomEntry(roomId: string, userId: string): Promise<RoomEntry> {
          await intent.ensureRegistered();
          try {
            // The room can be so new that this user is not in it yet either.
            await withJoinReason(intent, roomId, () => intent.join(roomId));
            const path = [roomId, "state", "m.room.member", userId].map(encodeURIComponent).join("/");
            const { content, unsigned } = (await intent.botSdkIntent.underlyingClient.doRequest(
              "GET",
              `/_matrix/client/v3/rooms/${path}`,
              { format: "event" }
            )) as {
              readonly content?: { readonly membership?: unknown };
              readonly unsigned?: { readonly replaces_state?: unknown; readonly prev_content?: unknown };
            };
            if (content?.membership === "join") return "joined";
            const isFirstInvitation =
              content?.membership === "invite" &&
              unsigned !== undefined &&
              unsigned.replaces_state === undefined &&
              unsigned.prev_content === undefined;
            return isFirstInvitation ? "invited" : "out";
          } catch (err) {
            if (wasRefused(err)) return "out";
            throw err;
          }
        },
        async getEventContent(roomId: string, eventId: string) {
          await intent.ensureRegistered();
          const event = await intent.botSdkIntent.underlyingClient.getEvent(roomId, eventId);
          return event.content as Record<string, unknown>;
        },
        async redactEvent(roomId: string, eventId: string) {
          await intent.ensureRegistered();
          await intent.botSdkIntent.underlyingClient.redactEvent(roomId, eventId);
        },
        async getEdits(roomId: string, eventId: string) {
          await intent.ensureRegistered();
          const path = `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(eventId)}/m.replace`;
          const edits: { event_id: string; sender: string }[] = [];
          let from: string | undefined;
          do {
            const page = (await intent.botSdkIntent.underlyingClient.doRequest("GET", path, {
              limit: 100,
              ...(from !== undefined && { from })
            })) as { chunk: { event_id: string; sender: string }[]; next_batch?: string };
            edits.push(...page.chunk);
            from = page.next_batch;
          } while (from !== undefined);
          return edits;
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
}

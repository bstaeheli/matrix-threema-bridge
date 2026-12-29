import type { Bridge } from "matrix-appservice-bridge";

// BridgeInstance is the resolved return type of runMatrixAppServiceBridge.
export type BridgeInstance = Bridge;

export function createDeferredIntentProvider(getBridge: () => BridgeInstance | undefined) {
  return {
    getIntent(matrixUserId?: string) {
      const bridgeInstance = getBridge();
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
              Record<string, unknown> | undefined;
          } catch {
            return undefined; // no avatar set yet
          }
        },
        async getRoomStateContent(roomId: string, eventType: string, stateKey: string) {
          await intent.ensureRegistered();
          try {
            return (await intent.botSdkIntent.underlyingClient.getRoomStateEvent(roomId, eventType, stateKey)) as
              Record<string, unknown> | undefined;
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
          } catch (err) {
            const { errcode } = err as { errcode?: string };
            // Not in the room / no state yet: the caller decides what to do.
            if (errcode === "M_FORBIDDEN" || errcode === "M_NOT_FOUND") return undefined;
            throw new Error(`Could not read a room membership (${errcode ?? "homeserver not reachable"})`, {
              cause: err
            });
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

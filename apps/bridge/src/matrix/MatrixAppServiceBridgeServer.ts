import {
  Bridge,
  MembershipCache,
  type BridgeOpts,
  type ReadReceiptEvent,
  type Request as MatrixBridgeRequest,
  type WeakEvent
} from "matrix-appservice-bridge";

export { MembershipCache };
import type { Logger } from "pino";
import { isExpectedRefusal, toError } from "../userMessage.js";
import { mirroredMarkerFrom } from "./DoublePuppet.js";
import type { TransactionGate } from "./TransactionGate.js";
import type {
  MatrixAppServiceReadReceipt,
  MatrixAppServiceRuntime,
  MatrixAppServiceMessageEvent
} from "./MatrixAppServiceRuntime.js";

export interface MatrixAppServiceBridgeServerOptions {
  readonly registration: BridgeOpts["registration"];
  readonly homeserverUrl: string;
  readonly domain: string;
  readonly runtime: MatrixAppServiceRuntime;
  /** Returns true if userId is a bridge-managed user (ghost or bot) that should be auto-joined. */
  readonly isBridgeManagedUser?: (userId: string) => boolean;
  /** The bridge bot's Matrix user id — invites targeting it are routed to management-room handling. */
  readonly botUserId?: string;
}

export function createMatrixAppServiceBridgeOptions(options: MatrixAppServiceBridgeServerOptions): BridgeOpts {
  return {
    registration: options.registration,
    homeserverUrl: options.homeserverUrl,
    domain: options.domain,
    disableStores: true,
    suppressEcho: true,
    queue: {
      type: "per_room",
      perRequest: true
    },
    controller: {
      onEvent: (request) => {
        const event = request.getData();

        const runtimeEvent = toRuntimeEvent(event);
        if (runtimeEvent === undefined) {
          request.resolve("ignored unsupported Matrix event");
          return;
        }

        void request.outcomeFrom(options.runtime.handleMatrixEvent(runtimeEvent));
      }
    }
  };
}

export function createMatrixAppServiceBridge(options: MatrixAppServiceBridgeServerOptions): Bridge {
  return new Bridge(createMatrixAppServiceBridgeOptions(options));
}

export async function runMatrixAppServiceBridge(
  options: MatrixAppServiceBridgeServerOptions & {
    readonly port: number;
    readonly hostname?: string;
    /**
     * Injectable membership cache so the caller can pre-warm it (e.g. from /joined_members at
     * startup). matrix-appservice-bridge's Intent._ensureJoined issues a raw AS /join the first
     * time each (room, user) pair acts when this cache is cold; a redundant join rewrites
     * m.room.member without displayname/avatar, which clients render as profile-change noise.
     */
    readonly membershipCache?: MembershipCache;
    /** Holds back the homeserver's events until it is opened. Without it they are accepted at once. */
    readonly transactionGate?: TransactionGate;
    readonly logger?: Pick<Logger, "info" | "warn" | "error">;
  }
): Promise<Bridge> {
  // The request must not fail: nobody handles that, and it would look like an unexpected error (#150).
  const settle = <T extends { readonly type: string }>(
    request: MatrixBridgeRequest<T>,
    work: Promise<unknown>
  ): void => {
    const { type, room_id: roomId }: { readonly type: string; readonly room_id?: string } = request.getData();
    void request.outcomeFrom(
      work.catch((error: unknown) => {
        if (isExpectedRefusal(error)) {
          options.logger?.warn({ reason: error.message, type, roomId }, "Refused an event from Matrix");
          return;
        }
        const err = toError(error);
        const level = err.name === "MessageNotSentError" ? "info" : "error"; // expected, and the user has an answer
        options.logger?.[level]({ err, type, roomId }, "Could not handle an event from Matrix");
      })
    );
  };

  // We need the bridge reference for auto-join, but the bridge needs the controller.
  // Solution: use a deferred reference in the controller closure.
  let bridgeRef: Bridge | undefined;

  const bridgeOpts: BridgeOpts = {
    registration: options.registration,
    homeserverUrl: options.homeserverUrl,
    domain: options.domain,
    disableStores: true,
    suppressEcho: true,
    // The library would look up the sender of the original first, and meanwhile let later events pass the edit. The
    // router only accepts edits of the portal's owner, and Threema only edits of own messages.
    eventValidation: {},
    ...(options.membershipCache !== undefined ? { membershipCache: options.membershipCache } : {}),
    queue: {
      type: "per_room",
      perRequest: true
    },
    controller: {
      onEvent: (request) => {
        const event = request.getData();

        // Auto-join rooms when a bridge-managed user (ghost or bot) is invited.
        // Do NOT auto-join real Matrix users — they must accept invites themselves.
        if (event.type === "m.room.member" && event.content["membership"] === "invite" && bridgeRef !== undefined) {
          const target = event.state_key;
          // A real user inviting the bot → management-room handling (#43): a ghost-sourced invite
          // (e.g. a portal the ghost just created) is bridge-internal and still auto-joins below.
          if (
            target !== undefined &&
            options.botUserId !== undefined &&
            target === options.botUserId &&
            !(options.isBridgeManagedUser?.(event.sender) ?? false)
          ) {
            settle(
              request,
              options.runtime.handleBotInvite({
                roomId: event.room_id,
                inviter: event.sender,
                isEncryptedHint: inviteRoomStateHasEncryption(event)
              })
            );
            return;
          }
          if (target !== undefined && (options.isBridgeManagedUser?.(target) ?? true)) {
            settle(request, bridgeRef.getIntent(target).join(event.room_id));
            return;
          }
        }

        // Encryption was turned on in a room → the bridge can no longer read it (#43, #151). Only the state event
        // needs the power for that, anybody can send another event of this type.
        if (event.type === "m.room.encryption" && event.state_key === "") {
          settle(request, options.runtime.handleRoomEncryption({ roomId: event.room_id }));
          return;
        }

        if (event.type === "m.room.encrypted") {
          settle(request, options.runtime.handleEncryptedMessage({ roomId: event.room_id, sender: event.sender }));
          return;
        }

        const runtimeEvent = toRuntimeEvent(event);
        if (runtimeEvent === undefined) {
          request.resolve("ignored unsupported Matrix event");
          return;
        }

        settle(request, options.runtime.handleMatrixEvent(runtimeEvent));
      },
      onEphemeralEvent: (request) => {
        const event = request.getData();
        if (event.type !== "m.receipt") {
          request.resolve("ignored non-receipt ephemeral event");
          return;
        }
        const receipts = toReadReceipts(event);
        if (receipts.length === 0) {
          request.resolve("no read receipts in event");
          return;
        }
        settle(request, Promise.all(receipts.map((receipt) => options.runtime.handleReadReceipt(receipt))));
      }
    }
  };

  const bridge = new Bridge(bridgeOpts);
  await bridge.run(options.port, undefined, options.hostname);
  options.transactionGate?.guard(bridge.appService); // no request can come in before this line
  bridgeRef = bridge;
  // The homeserver calls this if the bridge asks it to, see checkBridgeReachable. A wrong hs_token gets a 403.
  bridge.addAppServicePath({
    method: "POST",
    path: "/_matrix/app/v1/ping",
    handler: (_request, response) => void response.status(200).json({})
  });

  // Ensure the bot user exists in Synapse
  await bridge.getIntent().ensureRegistered();

  return bridge;
}

/**
 * Detect whether the room behind an invite is already encrypted, from the stripped state the
 * homeserver bundles into the invite (`unsigned.invite_room_state`). When a client creates an
 * encrypted DM it includes `m.room.encryption` there, letting the bot decline without joining.
 */
function inviteRoomStateHasEncryption(event: WeakEvent): boolean {
  const unsigned = (event as { unsigned?: { invite_room_state?: unknown } }).unsigned;
  const stripped = unsigned?.invite_room_state;
  if (!Array.isArray(stripped)) return false;
  return stripped.some((state) => (state as { type?: unknown })?.type === "m.room.encryption");
}

export function toRuntimeEvent(event: WeakEvent): MatrixAppServiceMessageEvent | undefined {
  if (event.type !== "m.room.message" && event.type !== "m.reaction" && event.type !== "m.room.redaction") {
    return undefined;
  }

  return {
    eventId: event.event_id,
    roomId: event.room_id,
    sender: event.sender,
    type: event.type,
    sentAtMs: event.origin_server_ts,
    content: {
      msgtype: typeof event.content["msgtype"] === "string" ? event.content["msgtype"] : undefined,
      body: typeof event.content["body"] === "string" ? event.content["body"] : undefined,
      url: typeof event.content["url"] === "string" ? event.content["url"] : undefined,
      filename: typeof event.content["filename"] === "string" ? event.content["filename"] : undefined,
      info: isMatrixMediaInfo(event.content["info"]) ? event.content["info"] : undefined,
      relatesTo: toRelatesTo(event.content["m.relates_to"]),
      newContentBody: newContentBodyFrom(event.content["m.new_content"]),
      mirrored: mirroredMarkerFrom(event.content)
    },
    redacts: typeof event["redacts"] === "string" ? event["redacts"] : redactsFromContent(event.content["redacts"])
  };
}

/** Extract the plain-text `body` from an edit's `m.new_content`, if present. */
function newContentBodyFrom(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const body = (value as Record<string, unknown>)["body"];
  return typeof body === "string" ? body : undefined;
}

export function toRelatesTo(
  value: unknown
): NonNullable<MatrixAppServiceMessageEvent["content"]["relatesTo"]> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  // Rich replies nest the target under m.relates_to → m.in_reply_to → event_id (no rel_type).
  const inReplyTo = v["m.in_reply_to"];
  const inReplyToEventId =
    typeof inReplyTo === "object" &&
    inReplyTo !== null &&
    typeof (inReplyTo as Record<string, unknown>)["event_id"] === "string"
      ? ((inReplyTo as Record<string, unknown>)["event_id"] as string)
      : undefined;
  return {
    rel_type: typeof v["rel_type"] === "string" ? v["rel_type"] : undefined,
    event_id: typeof v["event_id"] === "string" ? v["event_id"] : undefined,
    key: typeof v["key"] === "string" ? v["key"] : undefined,
    inReplyToEventId
  };
}

function redactsFromContent(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Extract per-user read receipts from an ephemeral `m.receipt` event. Shape:
 * `{ content: { [eventId]: { "m.read": { [userId]: { ts } } } }, room_id }`. Threema can only
 * mark "read up to here" at the conversation level, so there is one receipt per user, with all
 * events that the user read.
 */
export function toReadReceipts(event: ReadReceiptEvent): readonly MatrixAppServiceReadReceipt[] {
  const eventIdsByUser = new Map<string, string[]>();
  const content = event.content as Record<string, unknown>;
  for (const [eventId, perEvent] of Object.entries(content)) {
    if (typeof perEvent !== "object" || perEvent === null) continue;
    const read = (perEvent as Record<string, unknown>)["m.read"];
    if (typeof read !== "object" || read === null) continue;
    for (const userId of Object.keys(read)) {
      eventIdsByUser.set(userId, [...(eventIdsByUser.get(userId) ?? []), eventId]);
    }
  }
  return [...eventIdsByUser].map(([sender, eventIds]) => ({ roomId: event.room_id, sender, eventIds }));
}

function isMatrixMediaInfo(value: unknown): value is NonNullable<MatrixAppServiceMessageEvent["content"]["info"]> {
  return typeof value === "object" && value !== null;
}

export type MatrixAppServiceBridgeRequest = MatrixBridgeRequest<WeakEvent>;

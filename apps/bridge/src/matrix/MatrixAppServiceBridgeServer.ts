import {
  Bridge,
  MembershipCache,
  type BridgeOpts,
  type ReadReceiptEvent,
  type Request as MatrixBridgeRequest,
  type WeakEvent
} from "matrix-appservice-bridge";

export { MembershipCache };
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
  }
): Promise<Bridge> {
  // We need the bridge reference for auto-join, but the bridge needs the controller.
  // Solution: use a deferred reference in the controller closure.
  let bridgeRef: Bridge | undefined;

  const bridgeOpts: BridgeOpts = {
    registration: options.registration,
    homeserverUrl: options.homeserverUrl,
    domain: options.domain,
    disableStores: true,
    suppressEcho: true,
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
          if (target !== undefined && (options.isBridgeManagedUser?.(target) ?? true)) {
            void request.outcomeFrom(bridgeRef.getIntent(target).join(event.room_id));
            return;
          }
        }

        const runtimeEvent = toRuntimeEvent(event);
        if (runtimeEvent === undefined) {
          request.resolve("ignored unsupported Matrix event");
          return;
        }

        void request.outcomeFrom(options.runtime.handleMatrixEvent(runtimeEvent));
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
        void request.outcomeFrom(Promise.all(receipts.map((receipt) => options.runtime.handleReadReceipt(receipt))));
      }
    }
  };

  const bridge = new Bridge(bridgeOpts);
  await bridge.run(options.port, undefined, options.hostname);
  bridgeRef = bridge;

  // Ensure the bot user exists in Synapse
  await bridge.getIntent().ensureRegistered();

  return bridge;
}

function toRuntimeEvent(event: WeakEvent): MatrixAppServiceMessageEvent | undefined {
  if (event.type !== "m.room.message" && event.type !== "m.reaction" && event.type !== "m.room.redaction") {
    return undefined;
  }

  return {
    eventId: event.event_id,
    roomId: event.room_id,
    sender: event.sender,
    type: event.type,
    content: {
      msgtype: typeof event.content["msgtype"] === "string" ? event.content["msgtype"] : undefined,
      body: typeof event.content["body"] === "string" ? event.content["body"] : undefined,
      url: typeof event.content["url"] === "string" ? event.content["url"] : undefined,
      filename: typeof event.content["filename"] === "string" ? event.content["filename"] : undefined,
      info: isMatrixMediaInfo(event.content["info"]) ? event.content["info"] : undefined,
      relatesTo: toRelatesTo(event.content["m.relates_to"])
    },
    redacts: typeof event["redacts"] === "string" ? event["redacts"] : redactsFromContent(event.content["redacts"])
  };
}

function toRelatesTo(value: unknown): NonNullable<MatrixAppServiceMessageEvent["content"]["relatesTo"]> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  return {
    rel_type: typeof v["rel_type"] === "string" ? v["rel_type"] : undefined,
    event_id: typeof v["event_id"] === "string" ? v["event_id"] : undefined,
    key: typeof v["key"] === "string" ? v["key"] : undefined
  };
}

function redactsFromContent(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Extract per-user read receipts from an ephemeral `m.receipt` event. Shape:
 * `{ content: { [eventId]: { "m.read": { [userId]: { ts } } } }, room_id }`. Threema can only
 * mark "read up to here" at the conversation level, so we collapse to the set of users who read
 * anything in the room (the specific event id is not needed).
 */
function toReadReceipts(event: ReadReceiptEvent): readonly MatrixAppServiceReadReceipt[] {
  const seen = new Set<string>();
  const receipts: MatrixAppServiceReadReceipt[] = [];
  const content = event.content as Record<string, unknown>;
  for (const perEvent of Object.values(content)) {
    if (typeof perEvent !== "object" || perEvent === null) continue;
    const read = (perEvent as Record<string, unknown>)["m.read"];
    if (typeof read !== "object" || read === null) continue;
    for (const userId of Object.keys(read)) {
      if (seen.has(userId)) continue;
      seen.add(userId);
      receipts.push({ roomId: event.room_id, sender: userId });
    }
  }
  return receipts;
}

function isMatrixMediaInfo(value: unknown): value is NonNullable<MatrixAppServiceMessageEvent["content"]["info"]> {
  return typeof value === "object" && value !== null;
}

export type MatrixAppServiceBridgeRequest = MatrixBridgeRequest<WeakEvent>;

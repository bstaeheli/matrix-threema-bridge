import {
  Bridge,
  type BridgeOpts,
  type Request as MatrixBridgeRequest,
  type WeakEvent
} from "matrix-appservice-bridge";
import type { MatrixAppServiceRuntime, MatrixAppServiceMessageEvent } from "./MatrixAppServiceRuntime.js";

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

        request.outcomeFrom(options.runtime.handleMatrixEvent(runtimeEvent));
      }
    }
  };
}

export function createMatrixAppServiceBridge(options: MatrixAppServiceBridgeServerOptions): Bridge {
  return new Bridge(createMatrixAppServiceBridgeOptions(options));
}

export async function runMatrixAppServiceBridge(options: MatrixAppServiceBridgeServerOptions & {
  readonly port: number;
  readonly hostname?: string;
}): Promise<Bridge> {
  // We need the bridge reference for auto-join, but the bridge needs the controller.
  // Solution: use a deferred reference in the controller closure.
  let bridgeRef: Bridge | undefined;

  const bridgeOpts: BridgeOpts = {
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

        // Auto-join rooms when a bridge-managed user (ghost or bot) is invited.
        // Do NOT auto-join real Matrix users — they must accept invites themselves.
        if (event.type === "m.room.member" && event.content["membership"] === "invite" && bridgeRef !== undefined) {
          const target = event.state_key as string | undefined;
          if (target !== undefined && (options.isBridgeManagedUser?.(target) ?? true)) {
            request.outcomeFrom(bridgeRef.getIntent(target).join(event.room_id));
            return;
          }
        }

        const runtimeEvent = toRuntimeEvent(event);
        if (runtimeEvent === undefined) {
          request.resolve("ignored unsupported Matrix event");
          return;
        }

        request.outcomeFrom(options.runtime.handleMatrixEvent(runtimeEvent));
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
  if (event.type !== "m.room.message") {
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
      info: isMatrixMediaInfo(event.content["info"]) ? event.content["info"] : undefined
    }
  };
}

function isMatrixMediaInfo(value: unknown): value is NonNullable<MatrixAppServiceMessageEvent["content"]["info"]> {
  return typeof value === "object" && value !== null;
}

export type MatrixAppServiceBridgeRequest = MatrixBridgeRequest<WeakEvent>;

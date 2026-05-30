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
        const event = toRuntimeEvent(request.getData());
        if (event === undefined) {
          request.resolve("ignored unsupported Matrix event");
          return;
        }

        request.outcomeFrom(options.runtime.handleMatrixEvent(event));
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
  const bridge = createMatrixAppServiceBridge(options);
  await bridge.run(options.port, undefined, options.hostname);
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
      body: typeof event.content["body"] === "string" ? event.content["body"] : undefined
    }
  };
}

export type MatrixAppServiceBridgeRequest = MatrixBridgeRequest<WeakEvent>;

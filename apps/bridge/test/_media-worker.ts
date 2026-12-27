/** Forked by media-ipc.test.ts: the real worker dispatcher around a client that echoes what it received. */
import type { SendMediaMessageOptions, ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";
import type { ParentToChildMessage } from "../src/worker/ipc-protocol.js";
import { createWorkerDispatcher } from "../src/worker/worker.js";

const client = {
  sendMediaMessage: ({ media }: SendMediaMessageOptions) =>
    Promise.resolve({
      threemaMessageId: JSON.stringify({
        bytes: Buffer.from(media.bytes).toString("hex"),
        isByteArray: media.thumbnail?.bytes instanceof Uint8Array,
        thumbnail: media.thumbnail && Buffer.from(media.thumbnail.bytes).toString("hex"),
        thumbnailMimeType: media.thumbnail?.mimeType,
        dimensions: media.dimensions
      })
    }),
  disconnect: () => Promise.resolve()
} as unknown as ThreemaBridgeClient;

const dispatcher = createWorkerDispatcher({ client, send: (message) => process.send?.(message) });
process.on("message", (message) => void dispatcher.handleCommand(message as ParentToChildMessage));
process.send?.({ kind: "event", type: "ready" });

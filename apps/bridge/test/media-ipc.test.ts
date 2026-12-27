import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ChildWorkerClient, resolveWorkerForkTarget, type ChildHandle } from "../src/worker/ChildWorkerClient.js";
import { jpegBytes } from "./_image-fixtures.js";

void test("image, thumbnail bytes and dimensions survive the IPC boundary to a real child process", async () => {
  const client = new ChildWorkerClient({
    loginId: "test-login",
    profileDir: "/fake/profile",
    // Same fork options as defaultSpawnChild, with a fake Threema client behind the real dispatcher.
    spawnChild: ({ env }) =>
      fork(fileURLToPath(new URL("./_media-worker.ts", import.meta.url)), [], {
        serialization: "advanced",
        execArgv: resolveWorkerForkTarget(import.meta.url).execArgv,
        env
      }) as unknown as ChildHandle
  });
  await client.loadExistingIdentity({ keyStoragePassword: "pw" });

  try {
    const bytes = jpegBytes(2400, 1600);
    const thumbnail = jpegBytes(512, 341);
    const { threemaMessageId } = await client.sendMediaMessage({
      conversationId: "contact-TESTID01",
      media: {
        type: "image",
        mimeType: "image/jpeg",
        bytes,
        thumbnail: { mimeType: "image/jpeg", bytes: thumbnail },
        dimensions: { width: 2400, height: 1600 }
      }
    });
    assert.deepEqual(JSON.parse(threemaMessageId), {
      bytes: bytes.toString("hex"),
      isByteArray: true,
      thumbnail: thumbnail.toString("hex"),
      thumbnailMimeType: "image/jpeg",
      dimensions: { width: 2400, height: 1600 }
    });
  } finally {
    await client.disconnect();
  }
});

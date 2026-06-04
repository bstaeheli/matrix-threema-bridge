import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ThreemaDesktopAdapter } from "../src/threema/ThreemaDesktopAdapter.js";
import {
  NoThreemaIdentityError,
  type PairingQrCode,
  ThreemaBackendIntegrationBlockedError
} from "../src/threema/ThreemaBridgeClient.js";

const fixtureQrCode: PairingQrCode = {
  payload: "threema://join-fixture",
  svg: "<svg />",
  terminal: "terminal qr"
};

void test("returns false when no Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), false);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("returns true when current Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), true);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("returns true when deprecated Threema key storage exists in the profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.pb3"), "");

    const adapter = new ThreemaDesktopAdapter({ profileDir });

    assert.equal(await adapter.hasIdentity(), true);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("rejects loading an existing identity when no key storage exists", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const adapter = new ThreemaDesktopAdapter({ profileDir });

    await assert.rejects(adapter.loadExistingIdentity({ keyStoragePassword: "" }), NoThreemaIdentityError);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("reports the exact upstream blocker for loading an existing identity", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));
  let loadAttemptProfileDir: string | undefined;

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity(options) {
          loadAttemptProfileDir = options.profileDir;
          return Promise.reject(new ThreemaBackendIntegrationBlockedError("Backend.createFromKeyStorage is not wired"));
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await assert.rejects(adapter.loadExistingIdentity({ keyStoragePassword: "" }), {
      name: ThreemaBackendIntegrationBlockedError.name,
      message: /Backend\.createFromKeyStorage/
    });
    assert.equal(loadAttemptProfileDir, profileDir);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("starts pairing through the headless backend host", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));
  let pairingAttemptProfileDir: string | undefined;

  try {
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity() {
          return Promise.reject(new Error("not used"));
        },
        async startPairing(options) {
          pairingAttemptProfileDir = options.profileDir;
          await options.onPairingState?.({
            state: "waiting-for-handshake",
            joinUri: "threema://join-fixture",
            qrCode: fixtureQrCode
          });
          return {
            profileDir: options.profileDir,
            states: [{ state: "waiting-for-handshake", joinUri: "threema://join-fixture", qrCode: fixtureQrCode }]
          };
        }
      }
    });

    const observedStates: unknown[] = [];
    assert.deepEqual(
      await adapter.startPairing({ keyStoragePassword: "", onPairingState: (state) => observedStates.push(state) }),
      {
        profileDir,
        states: [{ state: "waiting-for-handshake", joinUri: "threema://join-fixture", qrCode: fixtureQrCode }]
      }
    );
    assert.equal(pairingAttemptProfileDir, profileDir);
    assert.deepEqual(observedStates, [
      { state: "waiting-for-handshake", joinUri: "threema://join-fixture", qrCode: fixtureQrCode }
    ]);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("sendTextMessage delegates to loaded identity and extracts identity from conversation ID", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const sentMessages: Array<{ identity: string; text: string }> = [];
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity() {
          return Promise.resolve({
            profileDir,
            sendTextMessage: (recipientIdentity: string, text: string) => {
              sentMessages.push({ identity: recipientIdentity, text });
              return Promise.resolve({ messageId: "msg-123" });
            }
          });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    // Before loading identity, sendTextMessage throws
    await assert.rejects(
      adapter.sendTextMessage({ conversationId: "contact-ABCD1234", text: "hello" }),
      /Cannot send.*not loaded/
    );

    // After loading identity
    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    const result = await adapter.sendTextMessage({ conversationId: "contact-ABCD1234", text: "hello" });

    assert.equal(result.threemaMessageId, "msg-123");
    assert.deepEqual(sentMessages, [{ identity: "ABCD1234", text: "hello" }]);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("disconnect tears down the loaded identity and blocks further sends until reloaded", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    let disconnectCalls = 0;
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity() {
          return Promise.resolve({
            profileDir,
            sendTextMessage: () => Promise.resolve({ messageId: "msg-1" }),
            disconnect: () => {
              disconnectCalls += 1;
              return Promise.resolve();
            }
          });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    await adapter.disconnect();

    assert.equal(disconnectCalls, 1);
    // After disconnect the loaded identity is cleared, so sending fails until a fresh load.
    await assert.rejects(
      adapter.sendTextMessage({ conversationId: "contact-ABCD1234", text: "hi" }),
      ThreemaBackendIntegrationBlockedError
    );

    // disconnect is idempotent / safe with no loaded identity.
    await adapter.disconnect();
    assert.equal(disconnectCalls, 1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("incoming message callback is passed through to backend host", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    let capturedCallback: unknown;
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      onIncomingMessage: () => {},
      backendHost: {
        loadExistingIdentity(options) {
          capturedCallback = options.onIncomingMessage;
          return Promise.resolve({ profileDir });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    assert.equal(typeof capturedCallback, "function");
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("sendTextMessage routes group conversations to sendGroupTextMessage", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const sentGroupTexts: Array<{ tag: string; text: string }> = [];
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity() {
          return Promise.resolve({
            profileDir,
            sendTextMessage: () => Promise.reject(new Error("should not be called for groups")),
            sendGroupTextMessage: (conversationTag: string, text: string) => {
              sentGroupTexts.push({ tag: conversationTag, text });
              return Promise.resolve({ messageId: "grp-msg-1" });
            }
          });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    const result = await adapter.sendTextMessage({
      conversationId: "group-OWNER001-ab12cd34ef567890",
      text: "Hello group!"
    });

    assert.equal(result.threemaMessageId, "grp-msg-1");
    assert.deepEqual(sentGroupTexts, [{ tag: "group-OWNER001-ab12cd34ef567890", text: "Hello group!" }]);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("sendMediaMessage routes group conversations to sendGroupMediaMessage", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const sentGroupMedia: Array<{ tag: string; fileName: string | undefined }> = [];
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      backendHost: {
        loadExistingIdentity() {
          return Promise.resolve({
            profileDir,
            sendMediaMessage: () => Promise.reject(new Error("should not be called for groups")),
            sendGroupMediaMessage: (conversationTag: string, media: { fileName?: string }) => {
              sentGroupMedia.push({ tag: conversationTag, fileName: media.fileName });
              return Promise.resolve({ messageId: "grp-media-1" });
            }
          });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    const result = await adapter.sendMediaMessage({
      conversationId: "group-ABCD1234-1122334455667788",
      media: { type: "image", mimeType: "image/jpeg", fileName: "photo.jpg", bytes: Buffer.from("fake") }
    });

    assert.equal(result.threemaMessageId, "grp-media-1");
    assert.deepEqual(sentGroupMedia, [{ tag: "group-ABCD1234-1122334455667788", fileName: "photo.jpg" }]);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

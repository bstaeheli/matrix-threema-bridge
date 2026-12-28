import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ThreemaDesktopAdapter } from "../src/threema/ThreemaDesktopAdapter.js";
import {
  type IncomingThreemaOwnMessageEvent,
  type IncomingThreemaOwnReactionEvent,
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

// Profile files that belong to another uid look like this to the bridge. Root ignores file modes.
void test(
  "pairing refuses to replace an existing profile it cannot read",
  { skip: process.getuid?.() === 0 },
  async () => {
    const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));
    const keyStorage = path.join(profileDir, "data", "keystorage.bin");
    let pairingStarted = false;

    try {
      await mkdir(path.dirname(keyStorage));
      await writeFile(keyStorage, "key storage");
      const adapter = new ThreemaDesktopAdapter({
        profileDir,
        backendHost: {
          loadExistingIdentity: () => Promise.reject(new Error("not used")),
          startPairing: (options) => {
            pairingStarted = true;
            return Promise.resolve({ profileDir: options.profileDir, states: [] });
          }
        }
      });

      for (const unreadable of [keyStorage, path.dirname(keyStorage), profileDir]) {
        await chmod(unreadable, 0o000);
        await assert.rejects(
          adapter.startPairing({ keyStoragePassword: "" }),
          /No access to the existing Threema profile/
        );
        await chmod(unreadable, 0o700);
      }
      assert.equal(pairingStarted, false);
      assert.equal(await readFile(keyStorage, "utf8"), "key storage");

      await adapter.startPairing({ keyStoragePassword: "" });
      assert.equal(pairingStarted, true);
    } finally {
      await rm(profileDir, { recursive: true, force: true });
    }
  }
);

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

/** Adapter wired with the own-reaction seam and a fake backend host capturing runtime callbacks. */
async function createOwnReactionFixture(profileDir: string) {
  await mkdir(path.join(profileDir, "data"), { recursive: true });
  await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

  const forwardedOwnReactions: IncomingThreemaOwnReactionEvent[] = [];
  const forwardedRemoteReactions: unknown[] = [];
  let runtimeOnOwnReaction: ((reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>) | undefined;
  let runtimeOnIncomingReaction: unknown;
  const adapter = new ThreemaDesktopAdapter({
    profileDir,
    onOwnReaction: (reaction) => {
      forwardedOwnReactions.push(reaction);
    },
    onIncomingReaction: (reaction) => {
      forwardedRemoteReactions.push(reaction);
    },
    backendHost: {
      loadExistingIdentity(options) {
        runtimeOnOwnReaction = options.onOwnReaction;
        runtimeOnIncomingReaction = options.onIncomingReaction;
        return Promise.resolve({
          profileDir,
          sendReaction: () => Promise.resolve()
        });
      },
      startPairing() {
        return Promise.reject(new Error("not used"));
      }
    }
  });
  await adapter.loadExistingIdentity({ keyStoragePassword: "" });

  return {
    adapter,
    forwardedOwnReactions,
    forwardedRemoteReactions,
    emitOwnReaction: (reaction: IncomingThreemaOwnReactionEvent) => runtimeOnOwnReaction!(reaction),
    runtimeOnIncomingReaction: () => runtimeOnIncomingReaction
  };
}

void test("own-reaction echo of a bridge-sent reaction is swallowed once, then forwarded again", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnReactionFixture(profileDir);

    await fixture.adapter.sendReaction({
      conversationId: "contact-ABCD1234",
      targetMessageId: "42",
      emoji: "👍",
      action: "apply"
    });

    // The runtime reflects the bridge-sent reaction back as an own reaction — swallowed.
    await fixture.emitOwnReaction({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "42",
      senderIdentity: "MYOWNID1",
      emoji: "👍",
      action: "apply"
    });
    assert.deepEqual(fixture.forwardedOwnReactions, []);

    // Consume-once: the same own reaction observed again (e.g. re-applied on the phone) forwards.
    await fixture.emitOwnReaction({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "42",
      senderIdentity: "MYOWNID1",
      emoji: "👍",
      action: "apply"
    });
    assert.equal(fixture.forwardedOwnReactions.length, 1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("genuine own phone reaction (no pending bridge send) is forwarded", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnReactionFixture(profileDir);

    await fixture.emitOwnReaction({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "7",
      senderIdentity: "MYOWNID1",
      emoji: "❤",
      action: "apply"
    });

    assert.equal(fixture.forwardedOwnReactions.length, 1);
    assert.deepEqual(fixture.forwardedOwnReactions[0], {
      conversationTag: "contact-ABCD1234",
      targetMessageId: "7",
      senderIdentity: "MYOWNID1",
      emoji: "❤",
      action: "apply"
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("withdraw echo of a bridge-sent withdraw is swallowed; unrelated withdraw forwards", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnReactionFixture(profileDir);

    await fixture.adapter.sendReaction({
      conversationId: "contact-ABCD1234",
      targetMessageId: "42",
      emoji: "👍",
      action: "withdraw"
    });

    // Echo of the withdraw — swallowed.
    await fixture.emitOwnReaction({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "42",
      senderIdentity: "MYOWNID1",
      emoji: "👍",
      action: "withdraw"
    });
    assert.deepEqual(fixture.forwardedOwnReactions, []);

    // A different key (apply, not withdraw) is a genuine phone reaction — forwarded.
    await fixture.emitOwnReaction({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "42",
      senderIdentity: "MYOWNID1",
      emoji: "👍",
      action: "apply"
    });
    assert.equal(fixture.forwardedOwnReactions.length, 1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("remote reaction callback is passed through to the backend host unchanged", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnReactionFixture(profileDir);
    // The remote path keeps the plain pass-through (no tracker wrapping).
    assert.equal(typeof fixture.runtimeOnIncomingReaction(), "function");
    await (fixture.runtimeOnIncomingReaction() as (reaction: unknown) => void | Promise<void>)({
      conversationTag: "contact-ABCD1234",
      targetMessageId: "9",
      senderIdentity: "REMOTE01",
      emoji: "👍",
      action: "apply"
    });
    assert.equal(fixture.forwardedRemoteReactions.length, 1);
    assert.deepEqual(fixture.forwardedOwnReactions, []);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("own read receipt callback is passed through to the backend host unchanged", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

    const onOwnReadReceipt = () => {};
    let capturedCallback: unknown;
    const adapter = new ThreemaDesktopAdapter({
      profileDir,
      onOwnReadReceipt,
      backendHost: {
        loadExistingIdentity(options) {
          capturedCallback = options.onOwnReadReceipt;
          return Promise.resolve({ profileDir });
        },
        startPairing() {
          return Promise.reject(new Error("not used"));
        }
      }
    });

    await adapter.loadExistingIdentity({ keyStoragePassword: "" });
    // Plain pass-through — no wrapping (unlike own reactions, reads need no echo tracker).
    assert.equal(capturedCallback, onOwnReadReceipt);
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

/** Adapter wired with the own-message seam and a fake backend host capturing runtime callbacks. */
async function createOwnMessageFixture(profileDir: string) {
  await mkdir(path.join(profileDir, "data"), { recursive: true });
  await writeFile(path.join(profileDir, "data", "keystorage.bin"), "");

  const forwardedOwnMessages: IncomingThreemaOwnMessageEvent[] = [];
  let runtimeOnOwnMessage: ((message: IncomingThreemaOwnMessageEvent) => void | Promise<void>) | undefined;
  let nextMessageId = 1;
  const adapter = new ThreemaDesktopAdapter({
    profileDir,
    onOwnMessage: (message) => {
      forwardedOwnMessages.push(message);
    },
    backendHost: {
      loadExistingIdentity(options) {
        runtimeOnOwnMessage = options.onOwnMessage;
        return Promise.resolve({
          profileDir,
          sendTextMessage: () => Promise.resolve({ messageId: `own-msg-${nextMessageId++}` }),
          sendMediaMessage: () => Promise.resolve({ messageId: `own-msg-${nextMessageId++}` }),
          sendGroupTextMessage: () => Promise.resolve({ messageId: `own-msg-${nextMessageId++}` }),
          sendGroupMediaMessage: () => Promise.resolve({ messageId: `own-msg-${nextMessageId++}` })
        });
      },
      startPairing() {
        return Promise.reject(new Error("not used"));
      }
    }
  });
  await adapter.loadExistingIdentity({ keyStoragePassword: "" });

  return {
    adapter,
    forwardedOwnMessages,
    emitOwnMessage: (message: IncomingThreemaOwnMessageEvent) => runtimeOnOwnMessage!(message)
  };
}

void test("own-message echo of a bridge-sent text send is swallowed once, then forwarded again", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnMessageFixture(profileDir);

    const sent = await fixture.adapter.sendTextMessage({
      conversationId: "contact-ABCD1234",
      text: "sent from Matrix"
    });

    // The runtime reflects the bridge-sent message back as an own message — swallowed.
    await fixture.emitOwnMessage({
      conversationTag: "contact-ABCD1234",
      messageId: sent.threemaMessageId,
      body: "sent from Matrix"
    });
    assert.deepEqual(fixture.forwardedOwnMessages, []);

    // Consume-once: the same message id observed again is treated as a genuine phone message.
    await fixture.emitOwnMessage({
      conversationTag: "contact-ABCD1234",
      messageId: sent.threemaMessageId,
      body: "sent from Matrix"
    });
    assert.equal(fixture.forwardedOwnMessages.length, 1);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("own-message echo is swallowed via the content key even when the threemaMessageId differs (reflection race, #60)", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnMessageFixture(profileDir);

    await fixture.adapter.sendTextMessage({ conversationId: "contact-ABCD1234", text: "race me" });

    // The content key is registered BEFORE the send resolves, so the reflection is swallowed even if
    // its message id never matched the (post-send) threemaMessageId-keyed entry — the bug that leaked
    // Matrix-origin sends back into Matrix as phantom own messages.
    await fixture.emitOwnMessage({ conversationTag: "contact-ABCD1234", messageId: "unseen-id-999", body: "race me" });
    assert.deepEqual(fixture.forwardedOwnMessages, []);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("genuine own phone message (no pending bridge send) is forwarded", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnMessageFixture(profileDir);

    await fixture.emitOwnMessage({
      conversationTag: "contact-ABCD1234",
      messageId: "phone-typed-1",
      body: "typed on my phone"
    });

    assert.equal(fixture.forwardedOwnMessages.length, 1);
    assert.deepEqual(fixture.forwardedOwnMessages[0], {
      conversationTag: "contact-ABCD1234",
      messageId: "phone-typed-1",
      body: "typed on my phone"
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("own-message echo of a bridge-sent media send is swallowed", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnMessageFixture(profileDir);

    const sent = await fixture.adapter.sendMediaMessage({
      conversationId: "contact-ABCD1234",
      media: { type: "image", mimeType: "image/jpeg", bytes: Buffer.from("fake") }
    });

    await fixture.emitOwnMessage({ conversationTag: "contact-ABCD1234", messageId: sent.threemaMessageId });
    assert.deepEqual(fixture.forwardedOwnMessages, []);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

void test("own-message echo of a bridge-sent group send is swallowed; genuine group phone message forwards", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "bridge-profile-"));

  try {
    const fixture = await createOwnMessageFixture(profileDir);
    const tag = "group-OWNER001-ab12cd34ef567890";

    const sent = await fixture.adapter.sendTextMessage({ conversationId: tag, text: "group send from Matrix" });
    await fixture.emitOwnMessage({
      conversationTag: tag,
      messageId: sent.threemaMessageId,
      body: "group send from Matrix"
    });
    assert.deepEqual(fixture.forwardedOwnMessages, []);

    await fixture.emitOwnMessage({
      conversationTag: tag,
      messageId: "phone-group-1",
      body: "typed in the group on my phone"
    });
    assert.equal(fixture.forwardedOwnMessages.length, 1);
    assert.equal(fixture.forwardedOwnMessages[0]?.messageId, "phone-group-1");
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});
